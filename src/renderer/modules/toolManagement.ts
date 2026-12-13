/**
 * Tool management module
 * Handles tool launching, tabs, sessions, and lifecycle
 */

import type { ConnectionIds, ConnectionTarget } from "../../common/connectionSlots";
import { resolveConnectionRequirements as resolveConnectionSlots, connectionSlotFeatures, hasRequiredConnectionAssignments } from "../../common/connectionSlots";
import { connectionProductLabel } from "../../common/connectionProduct";
import { assertConnectionCompatible, resolveSupportedConnectionTypes } from "../../common/connectionCompatibility";
import { logError, logInfo, logWarn } from "../../common/logger";
import type { Connection } from "../../common/types/connection";
import type { DataverseUser } from "../../common/types/dataverse";
import { getCspConsentDelta, getNormalizedCspDomains } from "../../common/utils/cspConsent";
import {
    DEFAULT_CATEGORY_COLOR_THICKNESS,
    DEFAULT_ENVIRONMENT_COLOR_THICKNESS,
    DEFAULT_SHOW_CATEGORY_COLOR,
    DEFAULT_SHOW_ENVIRONMENT_COLOR,
    MAX_COLOR_BORDER_THICKNESS,
    MIN_COLOR_BORDER_THICKNESS,
} from "../constants";
import type { OpenTool, SessionData } from "../types/index";
import { getConnectionSlotSquarePresentation, getEmptyConnectionSlotPresentation } from "../utils/connectionSlotStatus";
import { getConnectionPickerApiRequirements } from "../utils/connectionApis";
import { authenticateRestoredSlots, copyConnectionSlots, revalidateSavedConnectionSlots } from "../utils/sessionConnectionSlots";
import { getUnsupportedRequirement, getUnsupportedToolMessage } from "../utils/toolCompatibility";
import { openSelectConnectionModal, openSelectMultiConnectionModal } from "./connectionManagement";
import { openCspExceptionModal } from "./consent/cspExceptionModal";
import { hideHomePage, showHomePage as showDynamicHomePage } from "./homepageManagement";

// Constants
const TAB_SCROLL_AMOUNT = 200; // Pixels to scroll when clicking scroll buttons
const SCROLL_TOLERANCE = 1; // Tolerance for rounding errors when checking scroll position
const MIDDLE_MOUSE_BUTTON = 1; // Mouse button code for middle button

export interface LaunchToolOptions {
    source?: string;
    connectionIds?: ConnectionIds;
    primaryConnectionId?: string | null;
    secondaryConnectionId?: string | null;
    /** Prefill data to pass to the tool on launch (inter-tool launch context). */
    prefillData?: Record<string, unknown>;
    /** The instanceId of the tool initiating this launch (for inter-tool return data). */
    callerInstanceId?: string;
}

// Tool state - now keyed by instanceId instead of toolId to support multiple instances
const openTools = new Map<string, OpenTool>();
let activeToolId: string | null = null; // Now stores instanceId
let draggedTab: HTMLElement | null = null;
let hasWarnedAboutMissingContextMenuHandler = false;

// Appearance settings - cached values used when rendering borders
let _showCategoryColor = DEFAULT_SHOW_CATEGORY_COLOR;
let _showEnvironmentColor = DEFAULT_SHOW_ENVIRONMENT_COLOR;
let _categoryColorThickness = DEFAULT_CATEGORY_COLOR_THICKNESS;
let _environmentColorThickness = DEFAULT_ENVIRONMENT_COLOR_THICKNESS;

function clampThickness(value: number): number {
    return Math.min(MAX_COLOR_BORDER_THICKNESS, Math.max(MIN_COLOR_BORDER_THICKNESS, value));
}

/**
 * Apply appearance settings for color indicators.
 * Caches the values and immediately refreshes any visible borders.
 */
export function applyAppearanceSettings(showCategoryColor: boolean, showEnvironmentColor: boolean, categoryColorThickness: number, environmentColorThickness: number): void {
    _showCategoryColor = showCategoryColor;
    _showEnvironmentColor = showEnvironmentColor;
    _categoryColorThickness = clampThickness(categoryColorThickness);
    _environmentColorThickness = clampThickness(environmentColorThickness);

    // Refresh the active tool's borders to reflect new settings immediately
    updateActiveToolConnectionStatus().catch((err) => {
        logError(err instanceof Error ? err : new Error(String(err)));
    });
}

// Detail tab state - maps tabId to render callback for tool detail tabs
const detailTabs = new Map<string, (panel: HTMLElement) => void>();

// Close guards - async callbacks that can cancel a tab close (return false to prevent)
const closeGuards = new Map<string, () => Promise<boolean>>();

/**
 * Register a close guard for a tab. The guard is called before the tab closes;
 * returning false cancels the close (e.g., to prompt about unsaved changes).
 */
export function registerCloseGuard(instanceId: string, guard: () => Promise<boolean>): void {
    closeGuards.set(instanceId, guard);
}

/**
 * Remove a previously registered close guard.
 */
export function unregisterCloseGuard(instanceId: string): void {
    closeGuards.delete(instanceId);
}

function canCloseTab(instanceId: string): boolean {
    const openTool = openTools.get(instanceId);
    if (!openTool) {
        return false;
    }

    return openTool.isDetailTab || !openTool.isPinned;
}

function getClosableTabIds(excludedInstanceId?: string): string[] {
    return Array.from(openTools.keys()).filter((instanceId) => instanceId !== excludedInstanceId && canCloseTab(instanceId));
}

async function closeTabs(instanceIds: string[]): Promise<void> {
    for (const instanceId of instanceIds) {
        if (openTools.has(instanceId)) {
            await closeTool(instanceId);
        }
    }
}

async function closeOtherTabs(instanceId: string): Promise<void> {
    await closeTabs(getClosableTabIds(instanceId));
}

function canManageToolTab(instanceId: string): boolean {
    const openTool = openTools.get(instanceId);
    return Boolean(openTool && !openTool.isDetailTab && openTool.toolId);
}

async function duplicateToolTab(instanceId: string, promptForNewConnection: boolean = false): Promise<void> {
    const openTool = openTools.get(instanceId);
    if (!openTool || openTool.isDetailTab || !openTool.toolId) {
        return;
    }

    const launchOptions: LaunchToolOptions | undefined = promptForNewConnection
        ? undefined
        : {
              connectionIds: copyConnectionSlots(openTool),
              primaryConnectionId: openTool.connectionId,
              secondaryConnectionId: openTool.secondaryConnectionId,
          };

    await launchTool(openTool.toolId, launchOptions);
}

async function changeToolConnectionForInstance(instanceId: string): Promise<void> {
    const targetTool = openTools.get(instanceId);
    if (!targetTool || targetTool.isDetailTab) {
        return;
    }

    const connectionSlots = resolveConnectionSlots(targetTool.tool.features);
    try {
        const requirePowerPlatformApi = getConnectionPickerApiRequirements(targetTool.tool.features);
        if (connectionSlots.max > 1) {
            const result = await openSelectMultiConnectionModal(
                {
                    minConnections: connectionSlots.min,
                    maxConnections: connectionSlots.max,
                    toolName: targetTool.tool.name,
                    initialConnectionIds: targetTool.connectionIds ?? [targetTool.connectionId, targetTool.secondaryConnectionId],
                    connectionTypes: resolveSupportedConnectionTypes(targetTool.tool.features),
                    slots: connectionSlots.explicit ? connectionSlots.slots : undefined,
                },
                requirePowerPlatformApi,
            );
            await setToolConnectionSlots(instanceId, result.connectionIds);
            for (const [index, user] of result.impersonationUsers.entries()) {
                await applyImpersonationSelection(instanceId, index, user);
            }

            const connections = await window.toolboxAPI.connections.getAll();
            const connectionDetails =
                result.connectionIds
                    .map((id) => connections.find((item: Connection) => item.id === id)?.name)
                    .filter((name): name is string => Boolean(name))
                    .join(", ") || "the selected connection";
            window.toolboxAPI.utils.showNotification({
                title: "Connections Set",
                body: `${targetTool.tool.name} is now connected to ${connectionDetails}.`,
                type: "success",
            });
        } else if (connectionSlots.max === 1) {
            const {
                connectionId: selectedConnectionId,
                impersonationUser,
                cleared,
            } = await openSelectConnectionModal(
                targetTool.connectionId,
                targetTool.tool.name,
                requirePowerPlatformApi,
                connectionSlots.explicit && !connectionSlots.slots[0].required,
                connectionSlots.slots[0].connectionTypes,
                connectionSlots.explicit ? connectionSlots.slots[0].label : undefined,
            );
            if (cleared) {
                await setToolConnectionSlots(instanceId, [null]);
                return;
            }

            if (!selectedConnectionId) {
                return;
            }

            await setToolConnection(instanceId, selectedConnectionId);
            await applyImpersonationSelection(instanceId, "primary", impersonationUser);

            const connections = await window.toolboxAPI.connections.getAll();
            const connection = connections.find((item: Connection) => item.id === selectedConnectionId);
            window.toolboxAPI.utils.showNotification({
                title: "Connection Set",
                body: `${targetTool.tool.name} is now connected to ${connection?.name || "the selected connection"}.`,
                type: "success",
            });
        }
    } catch (error) {
        logError("Connection selection cancelled or failed", error);
    }
}

async function showTabContextMenu(instanceId: string, clientX: number, clientY: number): Promise<void> {
    const canManageTab = canManageToolTab(instanceId);
    const canCloseCurrent = canCloseTab(instanceId);
    const closableOtherTabIds = getClosableTabIds(instanceId);
    const closableTabIds = getClosableTabIds();
    // "Split Right" is available when there is at least one OTHER regular open tab
    const canSplitRight = canManageTab && Array.from(openTools.values()).some((t) => t.instanceId !== instanceId && !t.isDetailTab);
    // "Move to Right/Left Pane" based on current split state and which pane this tab is in
    const currentPane = isSplitActive ? getTabCurrentPane(instanceId) : null;
    const canMoveToRight = isSplitActive && currentPane === "left" && canManageTab;
    const canMoveToLeft = isSplitActive && currentPane === "right" && canManageTab;
    const toolFeatures = openTools.get(instanceId)?.tool?.features;
    const connectionRange = resolveConnectionSlots(toolFeatures);
    const connectionActionLabel = connectionRange.max > 1 ? "Manage Connections…" : "Change Connection";
    let action: string | null = null;
    try {
        action = await window.toolboxAPI.utils.showContextMenu({
            x: clientX,
            y: clientY,
            items: [
                { id: "close-current", label: "Close Tab", enabled: canCloseCurrent },
                { id: "close-others", label: "Close Other Tabs", enabled: closableOtherTabIds.length > 0 },
                { id: "close-all", label: "Close All Tabs", enabled: closableTabIds.length > 0 },
                { type: "separator" },
                { id: "split-right", label: "Split Right", enabled: canSplitRight && !isSplitActive },
                { id: "move-to-right", label: "Move to Right Pane", enabled: canMoveToRight },
                { id: "move-to-left", label: "Move to Left Pane", enabled: canMoveToLeft },
                { type: "separator" },
                { id: "duplicate-tab", label: "Duplicate Tab", enabled: canManageTab },
                { id: "duplicate-tab-new-connection", label: "Duplicate Tab with New Connection", enabled: canManageTab },
                { id: "change-connection", label: connectionActionLabel, enabled: canManageTab && connectionRange.max > 0 },
            ],
        });
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logWarn("Native context menu is unavailable", { error: message });

        if (!hasWarnedAboutMissingContextMenuHandler && message.includes("show-context-menu")) {
            hasWarnedAboutMissingContextMenuHandler = true;
            await window.toolboxAPI.utils.showNotification({
                title: "Restart Required",
                body: "The native tab context menu was added in the main process. Restart the app to load the new handler.",
                type: "warning",
            });
        }
        return;
    }

    if (!action) {
        return;
    }

    if (action === "split-right") {
        await splitRight(instanceId);
        return;
    }

    if (action === "move-to-right") {
        await window.toolboxAPI.splitLayout.moveToPane(instanceId, "right").catch(() => {});
        return;
    }

    if (action === "move-to-left") {
        await window.toolboxAPI.splitLayout.moveToPane(instanceId, "left").catch(() => {});
        return;
    }

    if (action === "duplicate-tab") {
        await duplicateToolTab(instanceId);
        return;
    }

    if (action === "duplicate-tab-new-connection") {
        await duplicateToolTab(instanceId, true);
        return;
    }

    if (action === "change-connection") {
        await changeToolConnectionForInstance(instanceId);
        return;
    }

    if (action === "close-current") {
        await closeTool(instanceId);
        return;
    }

    if (action === "close-others") {
        await closeOtherTabs(instanceId);
        return;
    }

    if (action === "close-all") {
        await closeTabs(getClosableTabIds());
    }
}

function attachTabContextMenu(tab: HTMLElement, instanceId: string): void {
    tab.addEventListener("contextmenu", (event) => {
        event.preventDefault();
        event.stopPropagation();
        void showTabContextMenu(instanceId, event.clientX, event.clientY);
    });
}

/**
 * Check if a connection token is expired
 * @param tokenExpiry ISO date string of token expiry
 * @returns true if token is expired, false otherwise
 */
function isTokenExpired(tokenExpiry: string | undefined): boolean {
    if (!tokenExpiry) return false;

    const expiryDate = new Date(tokenExpiry);
    // Check if date is valid (invalid dates result in NaN)
    if (isNaN(expiryDate.getTime())) return false;

    const now = new Date();
    return expiryDate.getTime() <= now.getTime();
}

/**
 * Generate a unique instance ID for a tool
 */
function generateInstanceId(toolId: string): string {
    // Generate a simple unique ID using timestamp and random number
    const timestamp = Date.now().toString(36);
    const randomPart = Math.random().toString(36).substring(2, 9);
    return `${toolId}-${timestamp}-${randomPart}`;
}

/**
 * Get all open tools
 */
export function getOpenTools(): Map<string, OpenTool> {
    return openTools;
}

/**
 * Get active tool ID
 */
export function getActiveToolId(): string | null {
    return activeToolId;
}

/**
 * Update UI button visibility based on number of open tabs
 */
export function updateToolbarButtonVisibility(): void {
    // No special buttons to show/hide currently
    // Keeping this function for future toolbar features
}

/**
 * Launch a tool by ID
 */
export async function launchTool(toolId: string, options?: LaunchToolOptions): Promise<void> {
    try {
        logInfo("Launching tool:", { toolId });

        // Generate a unique instance ID for this tool launch
        const instanceId = generateInstanceId(toolId);
        logInfo("Generated instance ID:", { instanceId });
        // Load the tool first to check if it requires multi-connection
        const tool = await window.toolboxAPI.getTool(toolId);
        if (!tool) {
            window.toolboxAPI.utils.showNotification({
                title: "Tool Launch Failed",
                body: `Tool ${toolId} not found`,
                type: "error",
            });
            return;
        }

        // Check if tool is supported by current ToolBox version
        if (tool.isSupported === false) {
            const versionInfo = await window.toolboxAPI.getVersionCompatibilityInfo().catch((error) => {
                logWarn("Failed to retrieve version compatibility info for unsupported tool message", {
                    error: error instanceof Error ? error.message : String(error),
                    toolId,
                });
                return null;
            });

            const unsupportedRequirement = getUnsupportedRequirement(tool, versionInfo);
            window.toolboxAPI.utils.showNotification({
                title: "Tool Not Supported",
                body: getUnsupportedToolMessage(tool.name, unsupportedRequirement),
                type: "warning",
            });
            return;
        }

        // Determine multi-connection mode
        const connectionSlots = resolveConnectionSlots(tool.features);

        const resolveConnectionId = async (connectionId: string | null, slotIndex: number): Promise<string | null> => {
            if (!connectionId) {
                return null;
            }

            let connection: Connection | null;
            try {
                connection = await window.toolboxAPI.connections.getById(connectionId);
            } catch (error) {
                logWarn(`Failed to resolve connection ${connectionId}`, { error: error instanceof Error ? error.message : String(error) });
                return null;
            }
            if (connection) {
                try {
                    assertConnectionCompatible(connection, connectionSlotFeatures(tool.features, slotIndex));
                } catch (error) {
                    if (!connectionSlots.explicit) throw error;
                    return null;
                }
            }
            return connection ? connection.id : null;
        };

        const requestedConnectionIds = options?.connectionIds ?? [options?.primaryConnectionId ?? null, options?.secondaryConnectionId ?? null];
        let connectionIds: ConnectionIds = await Promise.all(requestedConnectionIds.slice(0, connectionSlots.max).map((connectionId, index) => resolveConnectionId(connectionId, index)));
        while (connectionIds.length < (connectionSlots.explicit ? connectionSlots.max : connectionSlots.min)) connectionIds.push(null);
        let primaryConnectionId: string | null = connectionIds[0] ?? null;
        let secondaryConnectionId: string | null = connectionIds[1] ?? null;
        let impersonationUsers: Array<DataverseUser | null> = [];

        if (connectionSlots.max === 0) {
            logInfo("Tool does not require a connection to launch; skipping connection selection.", { toolId });
        } else if (connectionSlots.max > 1 || (connectionSlots.explicit && connectionSlots.min === 0)) {
            const selectedIds = connectionIds.slice(0, connectionSlots.max);
            if (!hasRequiredConnectionAssignments(tool.features, selectedIds) || selectedIds.every((connectionId) => !connectionId)) {
                try {
                    const result = await openSelectMultiConnectionModal(
                        {
                            minConnections: connectionSlots.min,
                            maxConnections: connectionSlots.max,
                            toolName: tool.name,
                            initialConnectionIds: selectedIds,
                            connectionTypes: resolveSupportedConnectionTypes(tool.features),
                            slots: connectionSlots.explicit ? connectionSlots.slots : undefined,
                        },
                        getConnectionPickerApiRequirements(tool.features),
                    );
                    connectionIds = result.connectionIds.slice(0, connectionSlots.max);
                    primaryConnectionId = connectionIds[0] ?? null;
                    secondaryConnectionId = connectionIds[1] ?? null;
                    impersonationUsers = result.impersonationUsers;
                    logInfo("Tool connections selected", { toolId, connectionCount: connectionIds.filter(Boolean).length });

                    if (!hasRequiredConnectionAssignments(tool.features, connectionIds)) {
                        throw new Error(`At least ${connectionSlots.min} connections are required`);
                    }
                } catch (error) {
                    logInfo("Multi-connection selection cancelled:", { error });
                    window.toolboxAPI.utils.showNotification({
                        title: "Tool Launch Cancelled",
                        body: `This tool requires ${connectionSlots.min} connections. Please select the required connections to continue.`,
                        type: "info",
                    });
                    return;
                }
            }
        } else {
            if (!primaryConnectionId) {
                // Regular single-connection flow - prompt if no stored connection
                logInfo("Showing connection selection modal for new instance...");
                try {
                    const { connectionId: selectedConnectionId, impersonationUser } = await openSelectConnectionModal(
                        null,
                        tool.name,
                        getConnectionPickerApiRequirements(tool.features),
                        false,
                        connectionSlots.slots[0].connectionTypes,
                        connectionSlots.explicit ? connectionSlots.slots[0].label : undefined,
                    );
                    logInfo("Connection established. Continuing with tool launch...");
                    if (selectedConnectionId) {
                        primaryConnectionId = selectedConnectionId;
                        connectionIds = [selectedConnectionId];
                        impersonationUsers[0] = impersonationUser;
                    } else {
                        throw new Error("No connection was selected");
                    }
                } catch (error) {
                    logInfo("Connection selection cancelled:", { error });
                    window.toolboxAPI.utils.showNotification({
                        title: "Tool Launch Cancelled",
                        body: "A connection is required to use this tool. Please connect to an environment to continue.",
                        type: "info",
                    });
                    return;
                }
            }
        }

        // Check if tool requires CSP exceptions
        if (tool.cspExceptions && Object.keys(tool.cspExceptions).length > 0) {
            // Check if consent has been granted
            const hasConsent = await window.toolboxAPI.hasCspConsent(tool.id);

            if (!hasConsent) {
                // Show consent dialog using BrowserWindow modal framework
                let approvedOptionalDomains: string[] | null = null;
                try {
                    approvedOptionalDomains = await openCspExceptionModal(tool);
                } catch (error) {
                    logInfo("CSP consent modal closed without selection:", { error });
                    approvedOptionalDomains = null;
                }

                if (approvedOptionalDomains === null) {
                    // User declined or closed, don't load the tool
                    window.toolboxAPI.utils.showNotification({
                        title: "Tool Launch Cancelled",
                        body: `You declined the security permissions for ${tool.name}. The tool cannot be loaded without these permissions.`,
                        type: "warning",
                    });
                    return;
                }

                const normalizedDomains = getNormalizedCspDomains(tool.cspExceptions);
                await window.toolboxAPI.grantCspConsent(tool.id, normalizedDomains.required, approvedOptionalDomains, normalizedDomains.optional);
            } else {
                // Consent already exists — check whether the tool has new permissions since last consent.
                const allConsents = await window.toolboxAPI.getCspConsents();
                const existingConsent = allConsents[tool.id];

                const consentDelta = getCspConsentDelta(tool.cspExceptions, existingConsent);
                const { currentRequired, currentOptional, previousRequired, approvedOptional, newRequired, newOptional, retainedSeenOptional, removedRequired, removedOptional } = consentDelta;

                if (newRequired.length > 0 || newOptional.length > 0) {
                    // New permissions detected — re-trigger consent modal with context.
                    let approvedNewOptional: string[] | null = null;
                    try {
                        approvedNewOptional = await openCspExceptionModal(tool, {
                            previouslyApprovedRequired: previousRequired,
                            previouslyApprovedOptional: approvedOptional,
                            newRequired,
                            newOptional,
                        });
                    } catch (error) {
                        logInfo("CSP re-consent modal closed without selection:", { error });
                        approvedNewOptional = null;
                    }

                    if (approvedNewOptional === null) {
                        // User declined the new permissions — keep the existing consent unchanged and cancel launch.
                        window.toolboxAPI.utils.showNotification({
                            title: "Tool Launch Cancelled",
                            body: `You declined the new security permissions for ${tool.name}. The tool cannot be loaded without these permissions.`,
                            type: "warning",
                        });
                        return;
                    }

                    const updatedRequired = currentRequired;
                    const updatedOptional = [...new Set([...approvedOptional, ...approvedNewOptional])].sort();
                    const updatedSeenOptional = currentOptional;
                    await window.toolboxAPI.grantCspConsent(tool.id, updatedRequired, updatedOptional, updatedSeenOptional);
                } else if (
                    removedRequired.length > 0 ||
                    removedOptional.length > 0 ||
                    approvedOptional.length !== (existingConsent?.optional ?? []).length ||
                    retainedSeenOptional.length !== (existingConsent?.seenOptional ?? existingConsent?.optional ?? []).length
                ) {
                    // Tool update removed one or more previously stored exceptions — silently prune stale consent state.
                    await window.toolboxAPI.grantCspConsent(tool.id, currentRequired, approvedOptional, retainedSeenOptional);
                }
            }
        }

        // Hide all views (including home view)
        document.querySelectorAll(".view").forEach((view) => {
            view.classList.remove("active");
            (view as HTMLElement).style.display = "none";
        });

        // Hide homepage explicitly
        hideHomePage();

        // Show tool panel
        const toolPanel = document.getElementById("tool-panel");
        if (toolPanel) {
            toolPanel.style.display = "flex";
        }

        // Launch the tool using BrowserView via IPC with the instance ID and connection IDs
        // The backend ToolWindowManager will create a BrowserView and load the tool
        if (options?.callerInstanceId) {
            // Intentionally fire-and-forget so the callee tool can open immediately while invocation result resolves later.
            void window.toolboxAPI
                .launchToolWithContext(options.callerInstanceId, instanceId, tool, primaryConnectionId, secondaryConnectionId ?? null, options.prefillData ?? {}, undefined, connectionIds)
                .catch(async (error) => {
                    const errorMessage = error instanceof Error ? error.message : String(error);
                    logError("Inter-tool invocation launch failed", { instanceId, error: errorMessage });
                    void window.toolboxAPI.utils.showNotification({
                        title: "Tool Launch Failed",
                        body: `Failed to launch ${tool.name}: ${errorMessage}`,
                        type: "error",
                    });
                    try {
                        await closeTool(instanceId);
                    } catch (closeError) {
                        logError("Failed to close tool after invocation launch failure", { instanceId, error: closeError instanceof Error ? closeError.message : String(closeError) });
                    }
                });
        } else {
            const launched = await window.toolboxAPI.launchToolWindow(instanceId, tool, primaryConnectionId, secondaryConnectionId, connectionIds);
            if (!launched) {
                window.toolboxAPI.utils.showNotification({
                    title: "Tool Launch Failed",
                    body: `Failed to launch ${tool.name}`,
                    type: "error",
                });
                return;
            }
        }

        logInfo(`[Tool Launch] Tool window created via BrowserView: ${instanceId}`);

        // Count how many instances of this tool are already open
        const existingInstances = Array.from(openTools.values()).filter((t) => t.toolId === toolId);
        const instanceNumber = existingInstances.length + 1;

        // Store the open tool with instance information
        openTools.set(instanceId, {
            instanceId: instanceId,
            toolId: toolId,
            tool: tool,
            isPinned: false,
            connectionIds,
            connectionId: primaryConnectionId,
            secondaryConnectionId: secondaryConnectionId,
        });

        // Create and add tab with instance number if multiple instances exist
        // Tab is appended synchronously; connection subtext is populated asynchronously
        createTab(instanceId, tool, instanceNumber);

        for (const [index, user] of impersonationUsers.entries()) {
            if (user) await applyImpersonationSelection(instanceId, index, user);
        }

        // Switch to the new tab (this will also call backend to show the BrowserView)
        switchToTool(instanceId);

        // Update toolbar buttons
        updateToolbarButtonVisibility();

        // Save session after launching
        saveSession();

        logInfo("Tool launched successfully:", { toolName: tool.name, instanceNumber: instanceNumber });
    } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)));
        window.toolboxAPI.utils.showNotification({
            title: "Tool Launch Error",
            body: `Failed to launch tool: ${error}`,
            type: "error",
        });
    }
}

/**
 * Create a tab for a tool instance
 */
export function createTab(instanceId: string, tool: any, instanceNumber: number = 1): void {
    const toolTabs = document.getElementById("tool-tabs");
    if (!toolTabs) return;

    const tab = document.createElement("div");
    tab.className = "tool-tab";
    tab.id = `tool-tab-${instanceId}`;
    tab.setAttribute("data-instance-id", instanceId);
    tab.setAttribute("draggable", "true");

    const name = document.createElement("span");
    name.className = "tool-tab-name";
    // Show instance number if multiple instances exist
    const displayName = instanceNumber > 1 ? `${tool.name} (${instanceNumber})` : tool.name;
    name.textContent = displayName;
    name.title = displayName;

    // Create a container for the name and subtext
    const nameContainer = document.createElement("div");
    nameContainer.className = "tool-tab-name-container";
    const titleRow = document.createElement("div");
    titleRow.className = "tool-tab-title-row";
    titleRow.appendChild(name);
    nameContainer.appendChild(titleRow);

    // Impersonation badge spans the full tab height (both rows) so it stands out from other tabs
    const impersonationIcon = document.createElement("span");
    impersonationIcon.className = "tool-tab-impersonation";
    impersonationIcon.setAttribute("aria-hidden", "true");
    impersonationIcon.title = "Dataverse impersonation active";
    const impersonationIconImg = document.createElement("img");
    const isDarkThemeForImpersonation = document.body.classList.contains("dark-theme");
    impersonationIconImg.src = isDarkThemeForImpersonation ? "icons/dark/impersonate.svg" : "icons/light/impersonate.svg";
    impersonationIconImg.alt = "";
    impersonationIcon.appendChild(impersonationIconImg);
    impersonationIcon.style.display = "none";

    const pinBtn = document.createElement("button");
    pinBtn.className = "tool-tab-pin";
    pinBtn.title = "Pin tab";

    // Create pin icon
    const pinIcon = document.createElement("img");
    const isDarkTheme = document.body.classList.contains("dark-theme");
    pinIcon.src = isDarkTheme ? "icons/dark/pin.svg" : "icons/light/pin.svg";
    pinIcon.alt = "Pin";
    pinBtn.appendChild(pinIcon);

    pinBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        togglePinTab(instanceId);
    });

    const closeBtn = document.createElement("button");
    closeBtn.className = "tool-tab-close";
    closeBtn.textContent = "×";
    closeBtn.title = "Close";

    closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void closeTool(instanceId);
    });

    tab.addEventListener("click", () => {
        switchToTool(instanceId);
    });

    // Middle-click to close tab
    tab.addEventListener("mousedown", (e) => {
        if (e.button === MIDDLE_MOUSE_BUTTON) {
            e.preventDefault();
            e.stopPropagation();

            // Check if tab is pinned before closing
            const openTool = openTools.get(instanceId);
            if (openTool?.isPinned) {
                window.toolboxAPI.utils.showNotification({
                    title: "Cannot Close Pinned Tab",
                    body: "Unpin the tab before closing it",
                    type: "warning",
                });
                return;
            }

            void closeTool(instanceId);
        }
    });

    // Drag and drop events
    tab.addEventListener("dragstart", (e) => handleDragStart(e, tab));
    tab.addEventListener("dragover", (e) => handleDragOver(e, tab));
    tab.addEventListener("drop", (e) => handleDrop(e));
    tab.addEventListener("dragend", (e) => handleDragEnd(e, tab));
    attachTabContextMenu(tab, instanceId);

    tab.appendChild(impersonationIcon);
    tab.appendChild(nameContainer);
    tab.appendChild(pinBtn);
    tab.appendChild(closeBtn);
    toolTabs.appendChild(tab);

    void updateTabConnectionSubtext(instanceId);
    void updateTabImpersonationIndicator(instanceId);

    // Update scroll button visibility after adding tab
    updateTabScrollButtons();
}

/**
 * Apply an impersonation selection made in a connection modal to a launched tool instance,
 * setting or clearing it depending on whether a user was picked.
 */
async function applyImpersonationSelection(instanceId: string, connectionTarget: ConnectionTarget, user: DataverseUser | null): Promise<void> {
    try {
        if (user) {
            await window.toolboxAPI.setToolImpersonation(instanceId, user, connectionTarget);
        } else {
            await window.toolboxAPI.resetToolImpersonation(instanceId, connectionTarget);
        }
        await updateTabImpersonationIndicator(instanceId);
    } catch (error) {
        logError(`Failed to apply ${connectionTarget} Dataverse impersonation`, error);
        window.toolboxAPI.utils.showNotification({ title: "Dataverse Impersonation", body: error instanceof Error ? error.message : String(error), type: "error" });
    }
}

/**
 * Fetch the combined primary/secondary impersonation state for a tool instance.
 */
async function getImpersonationStatus(instanceId: string): Promise<{ isActive: boolean; summary: string }> {
    const openTool = openTools.get(instanceId);
    const [primaryImpersonation, secondaryImpersonation] = await Promise.all([
        window.toolboxAPI.getToolImpersonation(instanceId, "primary"),
        openTool?.secondaryConnectionId ? window.toolboxAPI.getToolImpersonation(instanceId, "secondary") : Promise.resolve({ user: null }),
    ]);
    const labels = [
        primaryImpersonation.user ? `Primary: ${primaryImpersonation.user.fullname}` : null,
        secondaryImpersonation.user ? `Secondary: ${secondaryImpersonation.user.fullname}` : null,
    ].filter((label): label is string => Boolean(label));
    return { isActive: labels.length > 0, summary: labels.join(", ") };
}

async function updateTabImpersonationIndicator(instanceId: string): Promise<void> {
    const tab = document.getElementById(`tool-tab-${instanceId}`);
    const indicator = tab?.querySelector<HTMLElement>(".tool-tab-impersonation");
    if (!indicator) return;

    try {
        const { isActive, summary } = await getImpersonationStatus(instanceId);
        indicator.style.display = isActive ? "inline-flex" : "none";
        indicator.title = isActive ? `Dataverse impersonation active - ${summary}` : "";
        indicator.setAttribute("aria-label", isActive ? `Dataverse impersonation active - ${summary}` : "");
    } catch (error) {
        logWarn("Failed to update tab impersonation indicator", { instanceId, error: error instanceof Error ? error.message : String(error) });
    }

    if (instanceId === activeToolId) {
        void updateImpersonationBanner(instanceId);
    }
}

/**
 * Show/hide the impersonation banner above the active tool's content, stacking below the
 * inter-tool invocation banner (if visible). Notifies the main process so it can shrink the
 * BrowserView bounds to make room, mirroring the invocation banner's approach.
 */
async function updateImpersonationBanner(instanceId: string | null): Promise<void> {
    const banner = document.getElementById("impersonation-banner");
    const bannerText = document.getElementById("impersonation-banner-text");
    if (!banner) return;

    const wasVisible = banner.style.display !== "none";

    if (!instanceId) {
        banner.style.display = "none";
        if (wasVisible) window.api.send("impersonation-banner-visibility-changed");
        return;
    }

    try {
        const { isActive, summary } = await getImpersonationStatus(instanceId);
        if (bannerText) bannerText.textContent = isActive ? `Dataverse impersonation active - ${summary}` : "";

        const invocationBanner = document.getElementById("invocation-banner");
        const invocationVisible = Boolean(invocationBanner && invocationBanner.style.display !== "none");
        banner.style.top = invocationVisible ? `${Math.round(invocationBanner!.getBoundingClientRect().height)}px` : "0";
        banner.style.display = isActive ? "flex" : "none";

        if (isActive !== wasVisible) window.api.send("impersonation-banner-visibility-changed");
    } catch (error) {
        logWarn("Failed to update impersonation banner", { instanceId, error: error instanceof Error ? error.message : String(error) });
    }
}

async function updateTabConnectionSubtext(instanceId: string): Promise<void> {
    const tab = document.getElementById(`tool-tab-${instanceId}`);
    const nameContainer = tab?.querySelector(".tool-tab-name-container");
    const openTool = openTools.get(instanceId);

    if (!(nameContainer instanceof HTMLElement)) {
        return;
    }

    const existingSubtext = nameContainer.querySelector(".tool-tab-subtext");
    existingSubtext?.remove();

    if (!openTool || openTool.isDetailTab) {
        return;
    }

    try {
        const connectionIds = openTool.connectionIds ?? [openTool.connectionId, openTool.secondaryConnectionId];
        const connectionNames = (await Promise.all(connectionIds.map((connectionId) => (connectionId ? window.toolboxAPI.connections.getById(connectionId) : Promise.resolve(null))))).map(
            (connection) => (connection ? `${connection.name} · ${connectionProductLabel(connection.connectionType)}` : null),
        );
        const assignedNames = connectionNames.filter((name): name is string => Boolean(name));
        const firstNames = assignedNames.slice(0, 2);
        let connectionSubtext = firstNames.join(" / ");
        if (assignedNames.length > 2) connectionSubtext += ` (+${assignedNames.length - 2} more)`;

        if (!connectionSubtext) {
            return;
        }

        const subtext = document.createElement("span");
        subtext.className = "tool-tab-subtext";
        subtext.textContent = connectionSubtext;
        subtext.title = assignedNames.join(" / ");
        nameContainer.appendChild(subtext);
    } catch (error) {
        const normalizedError = error instanceof Error ? error.message : String(error);
        logWarn("Failed to refresh connection names for tab:", { error: normalizedError, instanceId });
    }
}

/**
 * Open a a local page like tool details, settings, or other internal pages as a tab (shows content as a tab instead of a modal dialog)
 * @param tabId Unique identifier for the tab (e.g., "tool-detail-{toolId}")
 * @param displayName Name shown on the tab
 * @param renderContent Callback that populates the detail panel with content
 * @param tabLabelSuffix Text appended to the display name for the tab label and tooltip. Defaults to " - Details" to visually distinguish detail tabs from regular tool tabs.
 */
export async function openLocalPageAsTab(tabId: string, displayName: string, renderContent: (panel: HTMLElement) => void, tabLabelSuffix = " - Details"): Promise<void> {
    // If this tool's detail tab is already open, just switch to it
    if (openTools.has(tabId)) {
        // Refresh content in case install state changed
        detailTabs.set(tabId, renderContent);
        const detailPanel = document.getElementById("tool-detail-content-panel");
        if (detailPanel) {
            detailPanel.removeAttribute("data-tab-id");
        }
        await switchToTool(tabId);
        return;
    }

    // Store the render callback
    detailTabs.set(tabId, renderContent);

    // Create the tab element
    const toolTabs = document.getElementById("tool-tabs");
    if (!toolTabs) return;

    const tab = document.createElement("div");
    tab.className = "tool-tab tool-detail-tab";
    tab.id = `tool-tab-${tabId}`;
    tab.setAttribute("data-instance-id", tabId);
    tab.setAttribute("draggable", "false");

    const name = document.createElement("span");
    name.className = "tool-tab-name";
    name.textContent = `${displayName}${tabLabelSuffix}`;
    name.title = `${displayName}${tabLabelSuffix}`;
    tab.appendChild(name);

    const closeBtn = document.createElement("button");
    closeBtn.className = "tool-tab-close";
    closeBtn.textContent = "×";
    closeBtn.title = "Close";
    closeBtn.addEventListener("click", (e) => {
        e.stopPropagation();
        void closeTool(tabId);
    });
    tab.appendChild(closeBtn);

    tab.addEventListener("click", () => {
        switchToTool(tabId);
    });

    // Middle-click to close
    tab.addEventListener("mousedown", (e) => {
        if (e.button === MIDDLE_MOUSE_BUTTON) {
            e.preventDefault();
            e.stopPropagation();
            void closeTool(tabId);
        }
    });

    attachTabContextMenu(tab, tabId);

    toolTabs.appendChild(tab);

    // Register as an open tool entry (detail tab variant)
    openTools.set(tabId, {
        instanceId: tabId,
        toolId: "",
        tool: { name: displayName },
        isPinned: false,
        connectionIds: [],
        connectionId: null,
        secondaryConnectionId: null,
        isDetailTab: true,
    });

    // Ensure tool panel is visible
    hideHomePage();
    const toolPanel = document.getElementById("tool-panel");
    if (toolPanel) {
        toolPanel.style.display = "flex";
    }

    // Switch to the new detail tab
    await switchToTool(tabId);

    updateTabScrollButtons();
}

/**
 * Get the current display name for a tool tab instance
 */
export function getToolInstanceDisplayName(instanceId: string): string | null {
    const tab = document.getElementById(`tool-tab-${instanceId}`);
    if (!tab) return null;
    const nameElement = tab.querySelector(".tool-tab-name");
    return nameElement?.textContent ?? null;
}

/**
 * Switch to a tool tab
 */
export async function switchToTool(instanceId: string): Promise<void> {
    if (!openTools.has(instanceId)) return;

    // Normal single view mode
    activeToolId = instanceId;

    // Update tab active states
    document.querySelectorAll(".tool-tab").forEach((tab) => {
        tab.classList.remove("active");
        // Also remove environment classes from all tabs
        tab.classList.remove("env-dev", "env-test", "env-uat", "env-production");
    });
    const activeTab = document.getElementById(`tool-tab-${instanceId}`);
    if (activeTab) {
        activeTab.classList.add("active");
    }

    const openTool = openTools.get(instanceId);

    // Handle tool detail tabs (no BrowserView - content is rendered inline)
    if (openTool?.isDetailTab) {
        // Hide any active BrowserView
        window.toolboxAPI.hideToolWindows().catch((error: any) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });

        // Hide the BrowserView placeholder so detail panel gets full space
        const toolPanelContent = document.getElementById("tool-panel-content");
        if (toolPanelContent) {
            toolPanelContent.style.display = "none";
        }

        // Show detail panel and populate with this tab's content
        const detailPanel = document.getElementById("tool-detail-content-panel");
        if (detailPanel) {
            const currentTabId = detailPanel.getAttribute("data-tab-id");
            if (currentTabId !== instanceId) {
                const renderContent = detailTabs.get(instanceId);
                if (renderContent) {
                    detailPanel.innerHTML = "";
                    renderContent(detailPanel);
                    detailPanel.setAttribute("data-tab-id", instanceId);
                }
            }
            detailPanel.style.display = "flex";
        }

        void updateImpersonationBanner(null);
        await updateActiveToolConnectionStatus();
        return;
    }

    // Regular tool tab: restore tool-panel-content, hide detail panel, show BrowserView
    const toolPanelContent = document.getElementById("tool-panel-content");
    if (toolPanelContent) {
        toolPanelContent.style.display = "";
    }
    const detailPanel = document.getElementById("tool-detail-content-panel");
    if (detailPanel) {
        detailPanel.style.display = "none";
    }

    // Use IPC to switch the BrowserView in the backend
    // The ToolWindowManager will show the appropriate BrowserView
    window.toolboxAPI.switchToolWindow(instanceId).catch((error: any) => {
        logError(error instanceof Error ? error : new Error(String(error)));
    });

    // Update connection status display based on this tool's connection
    void updateImpersonationBanner(instanceId);
    await updateActiveToolConnectionStatus();
}

/**
 * Close a tool
 */
export async function closeTool(instanceId: string): Promise<void> {
    const openTool = openTools.get(instanceId);
    if (!openTool) return;

    // Run close guard if registered for this tab
    const guard = closeGuards.get(instanceId);
    if (guard) {
        const canClose = await guard();
        if (!canClose) return;
    }

    // Check if tab is pinned (only for real tool instances, not detail tabs)
    if (!openTool.isDetailTab && openTool.isPinned) {
        window.toolboxAPI.utils.showNotification({
            title: "Cannot Close Pinned Tab",
            body: "Unpin the tab before closing it",
            type: "warning",
        });
        return;
    }

    if (!openTool.isDetailTab) {
        // Real tool: close the tool window via IPC first.
        // If main process blocks closure (PreventClose + user cancel), keep UI tab open.
        const closed = await window.toolboxAPI.closeToolWindow(instanceId);
        if (!closed) {
            return;
        }
    }

    // Remove tab
    const tab = document.getElementById(`tool-tab-${instanceId}`);
    if (tab) {
        tab.remove();
    }

    // Clean up close guard
    closeGuards.delete(instanceId);

    if (openTool.isDetailTab) {
        // Detail tab: clean up render callback and hide detail panel if active
        detailTabs.delete(instanceId);
        if (activeToolId === instanceId) {
            const detailPanel = document.getElementById("tool-detail-content-panel");
            if (detailPanel) {
                detailPanel.style.display = "none";
                detailPanel.removeAttribute("data-tab-id");
            }
            // Restore tool-panel-content visibility for when a real tool is shown next
            const toolPanelContent = document.getElementById("tool-panel-content");
            if (toolPanelContent) {
                toolPanelContent.style.display = "";
            }
        }
    }

    // Remove from open tools
    openTools.delete(instanceId);

    // Update toolbar buttons
    updateToolbarButtonVisibility();

    // Update scroll buttons visibility
    updateTabScrollButtons();

    // Save session after closing
    saveSession();

    // If this was the active tool, switch to another tool or close the panel
    if (activeToolId === instanceId) {
        if (openTools.size > 0) {
            // Switch to the last tool in the list
            const lastInstanceId = Array.from(openTools.keys())[openTools.size - 1];
            switchToTool(lastInstanceId);
        } else {
            // No more tools open, hide the tool panel and show home view
            const toolPanel = document.getElementById("tool-panel");
            const homeView = document.getElementById("home-view");
            if (toolPanel) {
                toolPanel.style.display = "none";
            }
            if (homeView) {
                homeView.style.display = "block";
            }
            showHomePage();
            activeToolId = null;
            void updateImpersonationBanner(null);
            await updateActiveToolConnectionStatus();
        }
    }
}

/**
 * Close all tools
 */
export async function closeAllTools(): Promise<void> {
    if (!window.confirm("Are you sure you want to close all open tabs and tools?")) {
        return;
    }

    // Close all tools
    const toolIds = Array.from(openTools.keys());
    for (const toolId of toolIds) {
        await closeTool(toolId);
    }
}

/**
 * Toggle pin state for a tab
 */
export function togglePinTab(instanceId: string): void {
    const openTool = openTools.get(instanceId);
    if (!openTool) return;

    openTool.isPinned = !openTool.isPinned;

    const tab = document.getElementById(`tool-tab-${instanceId}`);
    if (tab) {
        const isDarkTheme = document.body.classList.contains("dark-theme");
        const pinBtn = tab.querySelector(".tool-tab-pin img") as HTMLImageElement;

        if (openTool.isPinned) {
            tab.classList.add("pinned");
            if (pinBtn) {
                pinBtn.src = isDarkTheme ? "icons/dark/pin-filled.svg" : "icons/light/pin-filled.svg";
            }
        } else {
            tab.classList.remove("pinned");
            if (pinBtn) {
                pinBtn.src = isDarkTheme ? "icons/dark/pin.svg" : "icons/light/pin.svg";
            }
        }
    }

    saveSession();
}

/**
 * Drag and drop handlers for tab reordering
 */
function handleDragStart(e: DragEvent, tab: HTMLElement): void {
    draggedTab = tab;
    tab.classList.add("dragging");
    if (e.dataTransfer) {
        e.dataTransfer.effectAllowed = "move";
        e.dataTransfer.setData("text/html", tab.innerHTML);
    }
}

function handleDragOver(e: DragEvent, tab: HTMLElement): false {
    if (e.preventDefault) {
        e.preventDefault();
    }
    if (e.dataTransfer) {
        e.dataTransfer.dropEffect = "move";
    }

    if (draggedTab && tab !== draggedTab) {
        const draggedParent = draggedTab.parentElement;
        const targetParent = tab.parentElement;

        if (draggedParent && targetParent && draggedParent !== targetParent) {
            // Cross-pane drag — highlight target container but don't move DOM yet
            tab.classList.add("over");
        } else if (targetParent) {
            // Same-pane reorder
            const tabs = Array.from(targetParent.children);
            const draggedIndex = tabs.indexOf(draggedTab);
            const targetIndex = tabs.indexOf(tab);

            if (draggedIndex < targetIndex) {
                targetParent.insertBefore(draggedTab, tab.nextSibling);
            } else {
                targetParent.insertBefore(draggedTab, tab);
            }
        }
    }

    return false;
}

function handleDrop(e: DragEvent): false {
    if (e.stopPropagation) {
        e.stopPropagation();
    }

    if (draggedTab && isSplitActive) {
        const draggedParent = draggedTab.parentElement;
        // Find the tool-tabs container the drop occurred in (may be the tab's parent)
        const dropTarget = e.currentTarget as HTMLElement;
        const targetContainer = dropTarget.closest(".tool-tabs") as HTMLElement | null;
        if (draggedParent && targetContainer && draggedParent !== targetContainer) {
            const targetIsRight = targetContainer.id === "right-tool-tabs";
            const targetPane: "left" | "right" = targetIsRight ? "right" : "left";
            const instanceId = draggedTab.getAttribute("data-instance-id");
            if (instanceId) {
                void window.toolboxAPI.splitLayout.moveToPane(instanceId, targetPane).catch(() => {});
            }
        }
    }

    return false;
}

function handleDragEnd(e: DragEvent, tab: HTMLElement): void {
    tab.classList.remove("dragging");
    document.querySelectorAll(".tool-tab").forEach((t) => {
        t.classList.remove("over");
    });
}

/**
 * Save session to local storage
 */
export function saveSession(): void {
    const session: SessionData = {
        openTools: Array.from(openTools.entries())
            .filter(([, tool]) => !tool.isDetailTab)
            .map(([instanceId, tool]) => ({
                instanceId,
                toolId: tool.toolId,
                isPinned: tool.isPinned,
                connectionIds: copyConnectionSlots(tool),
                connectionId: tool.connectionId,
                secondaryConnectionId: tool.secondaryConnectionId,
            })),
        activeToolId: activeToolId && openTools.get(activeToolId)?.isDetailTab ? null : activeToolId,
    };
    localStorage.setItem("toolbox-session", JSON.stringify(session));
}

/**
 * Restore session from local storage
 */
export async function restoreSession(): Promise<void> {
    // Check if the user has disabled session restore
    const settings = await window.toolboxAPI.getUserSettings();
    if (settings.restoreSessionOnStartup === false) {
        return;
    }

    const sessionData = localStorage.getItem("toolbox-session");
    if (!sessionData) return;

    try {
        const session = JSON.parse(sessionData) as SessionData;
        if (session.openTools && Array.isArray(session.openTools)) {
            // Note: We can't restore exact instanceIds since they're timestamp-based
            // Instead, we launch the tools fresh, which creates new instances.
            // Saved connection IDs are passed so the tool opens without prompting
            // when authentication can be restored silently.
            for (const toolInfo of session.openTools) {
                const savedTool = await window.toolboxAPI.getTool(toolInfo.toolId);
                if (!savedTool) continue;
                // Attempt silent re-authentication for each saved connection.
                // If the token is still valid it will be reused directly.
                // If it can be refreshed (client-secret, username/password, stored
                // refresh token) that will happen automatically.
                // If silent auth fails (e.g. MSAL in-memory cache cleared after
                // restart and token expired), pass null so launchTool shows the
                // appropriate connection modal (single or multi, with tool name).
                const compatibleIds = await revalidateSavedConnectionSlots(copyConnectionSlots(toolInfo), savedTool.features, (id) => window.toolboxAPI.connections.getById(id));
                const connectionIds = await authenticateRestoredSlots(
                    compatibleIds,
                    async (connectionId) => {
                        const connection = await window.toolboxAPI.connections.getById(connectionId);
                        if (!connection) throw new Error("Saved connection no longer exists.");
                        await window.toolboxAPI.connections.authenticate(connectionId);
                    },
                    (slotIndex, authError) => {
                        logWarn("Connection authentication failed on session restore", {
                            toolId: toolInfo.toolId,
                            slotIndex,
                            error: authError instanceof Error ? authError.message : String(authError),
                        });
                    },
                );

                await launchTool(toolInfo.toolId, {
                    connectionIds,
                    primaryConnectionId: connectionIds[0] ?? null,
                    secondaryConnectionId: connectionIds[1] ?? null,
                });
            }
            // Note: activeToolId won't match since we have new instanceIds
        }
    } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)));
    }
}

/**
 * Set connection for a tool
 */
export async function setToolConnection(instanceId: string, connectionId: string | null): Promise<void> {
    const tool = openTools.get(instanceId);
    if (!tool) return;
    const connectionIds = [...(tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId])];
    connectionIds[0] = connectionId;
    await setToolConnectionSlots(instanceId, connectionIds);
    logInfo(`Tool instance ${instanceId} (toolId: ${tool.toolId}) connection set to:`, { connectionId });
}

async function setToolConnectionSlots(instanceId: string, connectionIds: ConnectionIds): Promise<void> {
    const tool = openTools.get(instanceId);
    if (!tool) return;
    const normalizedConnectionIds = [...connectionIds];
    const previousConnectionIds = tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId];
    const clearedSlots = new Set(tool.clearedConnectionSlots ?? []);
    const maxConnections = resolveConnectionSlots(tool.tool.features).max;
    for (let slotIndex = 1; slotIndex < maxConnections; slotIndex++) {
        if (normalizedConnectionIds[slotIndex]) {
            clearedSlots.delete(slotIndex);
        } else if (previousConnectionIds[slotIndex]) {
            clearedSlots.add(slotIndex);
        }
    }
    await window.toolboxAPI.updateToolConnections(instanceId, normalizedConnectionIds);
    await window.toolboxAPI.setToolConnectionSlots(tool.toolId, normalizedConnectionIds);

    tool.connectionIds = normalizedConnectionIds;
    tool.clearedConnectionSlots = Array.from(clearedSlots);
    tool.connectionId = normalizedConnectionIds[0] ?? null;
    tool.secondaryConnectionId = normalizedConnectionIds[1] ?? null;
    await updateTabConnectionSubtext(instanceId);
    saveSession();
    if (activeToolId === instanceId) await updateActiveToolConnectionStatus();
}

/**
 * Show home page
 */
export function showHomePage(): void {
    showDynamicHomePage();
}

/**
 * Setup keyboard shortcuts for tool navigation
 */
export function setupKeyboardShortcuts(): void {
    document.addEventListener("keydown", (e) => {
        // Ctrl+Tab - Switch to next tab
        if (e.ctrlKey && e.key === "Tab") {
            e.preventDefault();
            const toolIds = Array.from(openTools.keys());
            if (toolIds.length === 0) return;

            const currentIndex = activeToolId ? toolIds.indexOf(activeToolId) : -1;
            const nextIndex = (currentIndex + 1) % toolIds.length;
            switchToTool(toolIds[nextIndex]);
        }

        // Ctrl+W - Close current tab
        if (e.ctrlKey && e.key === "w") {
            e.preventDefault();
            if (activeToolId) {
                void closeTool(activeToolId);
            }
        }

        // Ctrl+Shift+Tab - Switch to previous tab
        if (e.ctrlKey && e.shiftKey && e.key === "Tab") {
            e.preventDefault();
            const toolIds = Array.from(openTools.keys());
            if (toolIds.length === 0) return;

            const currentIndex = activeToolId ? toolIds.indexOf(activeToolId) : -1;
            const prevIndex = currentIndex <= 0 ? toolIds.length - 1 : currentIndex - 1;
            switchToTool(toolIds[prevIndex]);
        }
    });
}

/**
 * Update sidebar and footer connection status based on active tool's connection
 */
export async function updateActiveToolConnectionStatus(): Promise<void> {
    const statusElement = document.getElementById("connection-status");
    const slotSquaresElement = document.getElementById("connection-slot-squares");
    if (!statusElement) return;

    if (slotSquaresElement) slotSquaresElement.replaceChildren();

    const activeTool = activeToolId ? openTools.get(activeToolId) : undefined;
    if (!activeTool || activeTool.isDetailTab || document.getElementById("home-view")?.classList.contains("active")) {
        statusElement.hidden = true;
        statusElement.textContent = "";
        statusElement.className = "connection-status";
        statusElement.style.color = "";
        statusElement.style.backgroundColor = "";
        // Clear tool panel border
        updateToolPanelBorder(null);
        return;
    }

    const slots = resolveConnectionSlots(activeTool.tool.features);
    statusElement.hidden = slots.max === 0;
    if (slots.max === 0) {
        statusElement.textContent = "";
        statusElement.className = "connection-status";
        statusElement.style.color = "";
        statusElement.style.backgroundColor = "";
        updateToolPanelBorder(null);
        return;
    }

    const connections = await window.toolboxAPI.connections.getAll();
    if (openTools.get(activeToolId ?? "") !== activeTool || document.getElementById("home-view")?.classList.contains("active")) return;
    const toolConnectionId = activeTool.connectionId;
    const toolConnection = toolConnectionId ? connections.find((connection: Connection) => connection.id === toolConnectionId) : null;
    const toolConnectionSlots = activeTool.connectionIds ?? [activeTool.connectionId, activeTool.secondaryConnectionId];
    if (slotSquaresElement) renderConnectionSlotSquares(slotSquaresElement, activeTool, toolConnectionSlots, connections);

    if (!toolConnection) {
        statusElement.textContent = slots.explicit ? `${slots.slots[0].label}: Not selected` : `${activeTool.tool.name} is not connected`;
        statusElement.className = "connection-status";
        statusElement.style.color = "";
        statusElement.style.backgroundColor = "";
        updateToolPanelBorder(null);
        return;
    }

    const isExpired = isTokenExpired(toolConnection.tokenExpiry);
    const connectionSummary = `${toolConnection.name} · ${connectionProductLabel(toolConnection.connectionType)}`;
    const envClass = `env-${toolConnection.environment.toLowerCase()}`;
    if (slots.max > 1) {
        statusElement.textContent = `${slots.explicit ? slots.slots[0].label : "Primary"}: ${connectionSummary} (${toolConnection.environment})${isExpired ? " ⚠ (Token Expired)" : ""}`;
    } else {
        statusElement.textContent = `${slots.explicit ? slots.slots[0].label : activeTool.tool.name} is connected to: ${connectionSummary}${isExpired ? " ⚠ (Token Expired)" : ""}`;
    }
    if (isExpired) {
        statusElement.className = `connection-status expired ${envClass}`;
        statusElement.style.color = "";
        statusElement.style.backgroundColor = "";
    } else if (toolConnection.environmentColor && /^#[0-9A-Fa-f]{6}$/.test(toolConnection.environmentColor)) {
        statusElement.className = "connection-status connected";
        statusElement.style.color = toolConnection.environmentColor;
        statusElement.style.backgroundColor = `${toolConnection.environmentColor}1a`;
    } else {
        statusElement.className = `connection-status connected ${envClass}`;
        statusElement.style.color = "";
        statusElement.style.backgroundColor = "";
    }

    const secondaryConnection = activeTool.secondaryConnectionId ? connections.find((connection: Connection) => connection.id === activeTool.secondaryConnectionId) : null;
    updateToolPanelBorder(
        toolConnection.environment,
        secondaryConnection?.environment ?? null,
        toolConnection.environmentColor,
        secondaryConnection?.environmentColor ?? null,
        toolConnection.categoryColor,
        secondaryConnection?.categoryColor ?? null,
    );
}

function renderConnectionSlotSquares(container: HTMLElement, tool: OpenTool, connectionIds: Array<string | null>, connections: Connection[]): void {
    container.replaceChildren();
    const requirements = resolveConnectionSlots(tool.tool.features);
    const maxConnections = requirements.max;
    const clearedSlots = new Set(tool.clearedConnectionSlots ?? []);
    for (let slotIndex = 1; slotIndex < maxConnections; slotIndex++) {
        const connectionId = connectionIds[slotIndex] ?? null;
        if (!connectionId) {
            const presentation = getEmptyConnectionSlotPresentation(slotIndex, clearedSlots.has(slotIndex));
            const square = document.createElement("button");
            square.type = "button";
            square.className = presentation.className;
            square.dataset.slotIndex = String(slotIndex);
            square.textContent = presentation.label;
            square.setAttribute("aria-label", presentation.ariaLabel);
            square.title = presentation.title;
            square.disabled = presentation.disabled;
            if (!square.disabled) square.addEventListener("click", () => void openConnectionSlotPicker(tool.instanceId, slotIndex));
            container.appendChild(square);
            continue;
        }

        const connection = connections.find((candidate) => candidate.id === connectionId);
        if (!connection) {
            const presentation = getEmptyConnectionSlotPresentation(slotIndex, true);
            const square = document.createElement("button");
            square.type = "button";
            square.className = presentation.className;
            square.dataset.slotIndex = String(slotIndex);
            square.textContent = presentation.label;
            square.setAttribute("aria-label", presentation.ariaLabel);
            square.title = presentation.title;
            square.disabled = true;
            container.appendChild(square);
            continue;
        }

        const isExpired = isTokenExpired(connection.tokenExpiry);
        const presentation = getConnectionSlotSquarePresentation(slotIndex, connection, isExpired);
        const square = document.createElement("button");
        square.type = "button";
        square.className = presentation.className;
        square.dataset.slotIndex = String(slotIndex);
        square.textContent = presentation.label;
        square.style.backgroundColor = presentation.environmentColor ? `${presentation.environmentColor}33` : `var(--env-badge-${presentation.environmentToken}-bg)`;
        square.style.borderColor = presentation.environmentColor ?? `var(--env-badge-${presentation.environmentToken})`;
        square.style.color = presentation.environmentColor ?? `var(--env-badge-${presentation.environmentToken})`;

        const impersonationIndicator = window.toolboxAPI
            .getToolImpersonation(tool.instanceId, slotIndex)
            .then(({ user }) => (user ? `, impersonating ${user.fullname}` : ""))
            .catch(() => "");
        const description = `${presentation.title} · ${connectionProductLabel(connection.connectionType)}${requirements.explicit ? ` · ${requirements.slots[slotIndex].label}` : ""}`;
        square.setAttribute("aria-label", description);
        square.title = description;

        void impersonationIndicator.then((summary) => {
            if (!summary) return;
            square.setAttribute("aria-label", `${square.getAttribute("aria-label")}${summary}`);
            square.title = `${square.title}${summary}`;
            const icon = document.createElement("img");
            icon.className = "connection-slot-square-impersonation";
            icon.src = document.body.classList.contains("dark-theme") ? "icons/dark/impersonate.svg" : "icons/light/impersonate.svg";
            icon.alt = "";
            icon.setAttribute("aria-hidden", "true");
            square.appendChild(icon);
        });

        square.addEventListener("click", () => void openConnectionSlotPicker(tool.instanceId, slotIndex));
        square.addEventListener("contextmenu", (event) => {
            event.preventDefault();
            void showConnectionSlotContextMenu(tool.instanceId, slotIndex, event.clientX, event.clientY);
        });
        container.appendChild(square);
    }

    if (container.dataset.keyboardNavigationBound !== "true") {
        container.dataset.keyboardNavigationBound = "true";
        container.addEventListener("keydown", (event) => {
            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
            const buttons = Array.from(container.querySelectorAll<HTMLButtonElement>(".connection-slot-square"));
            if (buttons.length < 2) return;
            event.preventDefault();
            const currentIndex = buttons.indexOf(document.activeElement as HTMLButtonElement);
            const nextIndex = event.key === "ArrowRight" ? (currentIndex + 1) % buttons.length : (currentIndex - 1 + buttons.length) % buttons.length;
            buttons[nextIndex].focus();
        });
    }
}

async function openConnectionSlotPicker(instanceId: string, slotIndex: number): Promise<void> {
    const tool = openTools.get(instanceId);
    if (!tool || slotIndex <= 0) return;

    try {
        const { openSelectConnectionModal } = await import("./connectionManagement");
        const connectionIds = [...(tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId])];
        const currentConnectionId = connectionIds[slotIndex] ?? null;
        const requirements = resolveConnectionSlots(tool.tool.features);
        const slot = requirements.slots[slotIndex];
        const result = await openSelectConnectionModal(
            currentConnectionId,
            tool.tool.name,
            getConnectionPickerApiRequirements(tool.tool.features),
            Boolean(currentConnectionId) && (!requirements.explicit || !slot.required),
            slot.connectionTypes,
            requirements.explicit ? slot.label : undefined,
        );
        if (result.cleared) {
            connectionIds[slotIndex] = null;
            await setToolConnectionSlots(instanceId, connectionIds);
            await applyImpersonationSelection(instanceId, slotIndex, null);
        } else if (result.connectionId) {
            connectionIds[slotIndex] = result.connectionId;
            await setToolConnectionSlots(instanceId, connectionIds);
            await applyImpersonationSelection(instanceId, slotIndex, result.impersonationUser);
        }
    } catch (error) {
        logInfo("Connection slot picker cancelled", { instanceId, slotIndex, error: error instanceof Error ? error.message : String(error) });
    }
}

async function showConnectionSlotContextMenu(instanceId: string, slotIndex: number, x: number, y: number): Promise<void> {
    const tool = openTools.get(instanceId);
    if (!tool || slotIndex <= 0) return;
    const connectionIds = tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId];
    const connection = connectionIds[slotIndex] ? await window.toolboxAPI.connections.getById(connectionIds[slotIndex]!) : null;
    const impersonation = await window.toolboxAPI.getToolImpersonation(instanceId, slotIndex).catch(() => ({ user: null }));
    const action = await window.toolboxAPI.utils.showContextMenu({
        x,
        y,
        items: [
            { id: "change", label: "Change Connection" },
            {
                id: "clear",
                label: "Clear Connection",
                enabled: Boolean(connectionIds[slotIndex]) && (!resolveConnectionSlots(tool.tool.features).explicit || !resolveConnectionSlots(tool.tool.features).slots[slotIndex].required),
            },
            { type: "separator" },
            { id: "impersonate", label: impersonation.user ? "Change Impersonated User…" : "Impersonate…", enabled: Boolean(connection) && connection?.connectionType !== "financeOperations" },
            { id: "reset-impersonation", label: "Stop Impersonating", enabled: Boolean(impersonation.user) },
        ],
    });

    if (action === "change") {
        await openConnectionSlotPicker(instanceId, slotIndex);
    } else if (action === "clear") {
        const updatedConnectionIds = [...(tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId])];
        updatedConnectionIds[slotIndex] = null;
        await setToolConnectionSlots(instanceId, updatedConnectionIds);
        await applyImpersonationSelection(instanceId, slotIndex, null);
    } else if (action === "impersonate" && connectionIds[slotIndex]) {
        const { openImpersonationUserPicker } = await import("./connectionManagement");
        const user = await openImpersonationUserPicker(connectionIds[slotIndex]!, `Connection ${slotIndex + 1}`);
        await applyImpersonationSelection(instanceId, slotIndex, user);
    } else if (action === "reset-impersonation") {
        await applyImpersonationSelection(instanceId, slotIndex, null);
    }
}

/**
 * Resolve the CSS-variable-based border color for a given environment type.
 * Used as a fallback when no custom environmentColor is set on a connection.
 */
function getEnvBorderColor(environment: string): string {
    const styles = getComputedStyle(document.documentElement);
    const varMap: Record<string, string> = {
        dev: "--env-border-dev",
        test: "--env-border-test",
        uat: "--env-border-uat",
        production: "--env-border-prod",
    };
    const cssVar = varMap[environment.toLowerCase()] || "--env-border-dev";
    return styles.getPropertyValue(cssVar).trim() || "#8a8886";
}

/**
 * Update the tool panel border and tab highlight based on the connection environment
 * @param environment The connection environment (Dev, Test, UAT, Production) or null to clear
 */
function updateToolPanelBorder(
    environment: string | null,
    secondaryEnvironment?: string | null,
    environmentColor?: string | null,
    secondaryEnvironmentColor?: string | null,
    categoryColor?: string | null,
    secondaryCategoryColor?: string | null,
): void {
    const envThickness = _environmentColorThickness;
    const catThickness = _categoryColorThickness;

    const toolPanelWrapper = document.getElementById("tool-panel-content-wrapper");
    if (toolPanelWrapper) {
        // Remove all environment classes from panel
        const classesToRemove = Array.from(toolPanelWrapper.classList).filter((cls) => cls.startsWith("env-") || cls.startsWith("multi-env-"));
        classesToRemove.forEach((cls) => toolPanelWrapper.classList.remove(cls));
        // Reset inline styles
        toolPanelWrapper.style.border = "";
        toolPanelWrapper.style.borderImage = "";

        if (_showEnvironmentColor) {
            // Add the appropriate class or inline style based on environment(s)
            if (environment && secondaryEnvironment) {
                const primaryColor = environmentColor && /^#[0-9A-Fa-f]{6}$/.test(environmentColor) ? environmentColor : null;
                const secColor = secondaryEnvironmentColor && /^#[0-9A-Fa-f]{6}$/.test(secondaryEnvironmentColor) ? secondaryEnvironmentColor : null;
                if (primaryColor || secColor) {
                    // At least one connection has a custom color — use inline gradient border
                    const leftColor = primaryColor || getEnvBorderColor(environment);
                    const rightColor = secColor || getEnvBorderColor(secondaryEnvironment);
                    toolPanelWrapper.style.border = `${envThickness}px solid transparent`;
                    toolPanelWrapper.style.borderImage = `linear-gradient(to right, ${leftColor} 50%, ${rightColor} 50%) 1`;
                } else {
                    const primaryEnvClass = environment.toLowerCase();
                    const secondaryEnvClass = secondaryEnvironment.toLowerCase();
                    if (primaryEnvClass === secondaryEnvClass) {
                        toolPanelWrapper.classList.add(`env-${primaryEnvClass}`);
                    } else {
                        const multiEnvClass = `multi-env-${primaryEnvClass}-${secondaryEnvClass}`;
                        toolPanelWrapper.classList.add(multiEnvClass);
                    }
                    toolPanelWrapper.style.setProperty("--env-border-thickness", `${envThickness}px`);
                }
            } else if (environment) {
                if (environmentColor && /^#[0-9A-Fa-f]{6}$/.test(environmentColor)) {
                    toolPanelWrapper.style.border = `${envThickness}px solid ${environmentColor}`;
                } else {
                    const envClass = `env-${environment.toLowerCase()}`;
                    toolPanelWrapper.classList.add(envClass);
                    toolPanelWrapper.style.setProperty("--env-border-thickness", `${envThickness}px`);
                }
            }
        }
    }

    // Update the active tab highlight based solely on category color(s).
    // If no category color is set the tab shows no color indicator (no env-class fallback).
    if (activeToolId) {
        const activeTab = document.getElementById(`tool-tab-${activeToolId}`);
        if (activeTab) {
            // Remove all environment classes from tab
            activeTab.classList.remove("env-dev", "env-test", "env-uat", "env-production");
            // Reset inline styles (including any previous border-image gradient)
            activeTab.style.borderBottom = "";
            activeTab.style.removeProperty("border-image");

            if (_showCategoryColor) {
                const primaryCatColor = categoryColor && /^#[0-9A-Fa-f]{6}$/.test(categoryColor) ? categoryColor : null;
                const secondaryCatColor = secondaryCategoryColor && /^#[0-9A-Fa-f]{6}$/.test(secondaryCategoryColor) ? secondaryCategoryColor : null;

                if (primaryCatColor && secondaryCatColor && primaryCatColor !== secondaryCatColor) {
                    // Dual connection with two different category colors — split gradient on bottom border
                    activeTab.style.borderBottom = `${catThickness}px solid transparent`;
                    activeTab.style.setProperty("border-image", `linear-gradient(to right, ${primaryCatColor} 50%, ${secondaryCatColor} 50%) 0 0 1 0 / 0 0 ${catThickness}px 0`);
                } else {
                    const singleColor = primaryCatColor || secondaryCatColor;
                    if (singleColor) {
                        activeTab.style.borderBottom = `${catThickness}px solid ${singleColor}`;
                    }
                    // If no category color is present, leave the tab with no color indicator
                }
            }
        }
    }
}

/**
 * Show context menu for tool tab
 * @deprecated Currently unused, may be implemented in the future
 */
// async function showToolTabContextMenu(toolId: string, x: number, y: number): Promise<void> {
//     // Remove any existing context menu
//     const existingMenu = document.getElementById("tool-tab-context-menu");
//     if (existingMenu) {
//         existingMenu.remove();
//     }

//     const menu = document.createElement("div");
//     menu.id = "tool-tab-context-menu";
//     menu.className = "context-menu";
//     menu.style.position = "fixed";
//     menu.style.left = `${x}px`;
//     menu.style.top = `${y}px`;
//     menu.style.zIndex = "10000";

//     // Get available connections
//     const connections = await window.toolboxAPI.connections.getAll();
//     const currentTool = openTools.get(toolId);
//     const currentConnectionId = currentTool?.connectionId;

//     let menuHtml = `<div class="context-menu-header">Connection for ${currentTool?.tool.name || "Tool"}</div>`;
//     // Add "Use Global Connection" option
//     menuHtml += `
//         <div class="context-menu-item ${!currentConnectionId ? "active" : ""}" data-action="use-global">
//             <span>✓ Use Global Connection</span>
//         </div>
//     `;

//     // Add separator
//     if (connections.length > 0) {
//         menuHtml += `<div class="context-menu-separator"></div>`;
//         menuHtml += `<div class="context-menu-header">Tool-Specific Connection</div>`;
//     }

//     // Add connection options
//     if (connections.length === 0) {
//         menuHtml += `<div class="context-menu-item disabled">No connections available</div>`;
//     } else {
//         connections.forEach((conn: any) => {
//             const isActive = conn.id === currentConnectionId;
//             menuHtml += `
//                 <div class="context-menu-item ${isActive ? "active" : ""}" data-action="set-connection" data-connection-id="${conn.id}">
//                     <span>${isActive ? "✓ " : ""}${conn.name} (${conn.environment})</span>
//                 </div>
//             `;
//         });
//     }

//     menu.innerHTML = menuHtml;
//     document.body.appendChild(menu);

//     // Add event listeners to menu items
//     menu.querySelectorAll(".context-menu-item:not(.disabled)").forEach((item) => {
//         item.addEventListener("click", async (e) => {
//             const target = e.currentTarget as HTMLElement;
//             const action = target.getAttribute("data-action");
//             if (action === "use-global") {
//                 await setToolConnection(toolId, null);
//             } else if (action === "set-connection") {
//                 const connectionId = target.getAttribute("data-connection-id");
//                 if (connectionId) {
//                     await setToolConnection(toolId, connectionId);
//                 }
//             }
//             menu.remove();
//         });
//     });

//     // Close menu when clicking outside
//     const closeMenu = (e: MouseEvent) => {
//         if (!menu.contains(e.target as Node)) {
//             menu.remove();
//             document.removeEventListener("click", closeMenu);
//         }
//     };
//     // Add click listener after a small delay to prevent immediate closing
//     setTimeout(() => {
//         document.addEventListener("click", closeMenu);
//     }, 100);
// }

/**
 * Open connection selection modal for the active tool using the BrowserWindow modal framework
 * This modal allows selecting a connection to associate with the active tool
 */
export async function openToolConnectionModal(): Promise<void> {
    if (!activeToolId) {
        window.toolboxAPI.utils.showNotification({
            title: "No Active Tool",
            body: "Please select a tool first before changing its connection.",
            type: "warning",
        });
        return;
    }

    const activeTool = openTools.get(activeToolId);
    if (!activeTool) return;

    await changeToolConnectionForInstance(activeTool.instanceId);
}

/**
 * Set secondary connection for a tool
 */
export async function setToolSecondaryConnection(instanceId: string, connectionId: string | null): Promise<void> {
    const tool = openTools.get(instanceId);
    if (!tool) return;

    const connectionIds = [...(tool.connectionIds ?? [tool.connectionId, tool.secondaryConnectionId])];
    connectionIds[1] = connectionId;
    await setToolConnectionSlots(instanceId, connectionIds);

    logInfo(`Tool instance ${instanceId} secondary connection set to:`, { connectionId });
}

/**
 * Open connection selection modal for changing the secondary connection of the active tool
 * This modal allows selecting a secondary connection to associate with the active tool
 */
export async function openToolSecondaryConnectionModal(): Promise<void> {
    if (!activeToolId) {
        window.toolboxAPI.utils.showNotification({
            title: "No Active Tool",
            body: "Please select a tool first before changing its secondary connection.",
            type: "warning",
        });
        return;
    }

    const activeTool = openTools.get(activeToolId);
    if (!activeTool) return;

    // Check if tool supports multi-connection
    const multiConnectionMode = activeTool.tool.features?.multiConnection || "none";
    const hasMultiConnection = multiConnectionMode === "required" || multiConnectionMode === "optional";
    if (!hasMultiConnection) {
        window.toolboxAPI.utils.showNotification({
            title: "Not Supported",
            body: "This tool does not support multiple connections.",
            type: "warning",
        });
        return;
    }

    try {
        // Use the existing selectConnection modal but with tool-specific behavior
        // Import connectionManagement functions dynamically
        const { openSelectConnectionModal } = await import("./connectionManagement");

        // Open the modal and pass the tool's current secondary connection ID to highlight it
        const {
            connectionId: selectedConnectionId,
            impersonationUser,
            cleared,
        } = await openSelectConnectionModal(
            activeTool.secondaryConnectionId,
            activeTool.tool?.name,
            getConnectionPickerApiRequirements(activeTool.tool.features),
            Boolean(activeTool.secondaryConnectionId) && (!resolveConnectionSlots(activeTool.tool.features).explicit || !resolveConnectionSlots(activeTool.tool.features).slots[1].required),
            connectionSlotFeatures(activeTool.tool.features, 1).connectionTypes,
            resolveConnectionSlots(activeTool.tool.features).explicit ? resolveConnectionSlots(activeTool.tool.features).slots[1].label : undefined,
        );

        if (cleared && activeToolId) {
            await setToolSecondaryConnection(activeToolId, null);
            await applyImpersonationSelection(activeToolId, "secondary", null);
            window.toolboxAPI.utils.showNotification({
                title: "Secondary Connection Cleared",
                body: `${activeTool.tool.name} secondary connection has been cleared.`,
                type: "success",
            });
            return;
        }

        // After modal closes with a successful connection, update the tool's secondary connection
        if (selectedConnectionId && activeToolId) {
            await setToolSecondaryConnection(activeToolId, selectedConnectionId);
            await applyImpersonationSelection(activeToolId, "secondary", impersonationUser);

            // Get connection from all connections list
            const connections = await window.toolboxAPI.connections.getAll();
            const connection = connections.find((c: Connection) => c.id === selectedConnectionId);
            window.toolboxAPI.utils.showNotification({
                title: "Secondary Connection Set",
                body: `${activeTool.tool.name} secondary connection is now connected to ${connection?.name || "the selected connection"}.`,
                type: "success",
            });
        }
    } catch (error) {
        // User cancelled or error occurred
        logError("Secondary connection selection cancelled or failed", error);
    }
}

/**
 * Update tab scroll button visibility based on overflow
 */
export function updateTabScrollButtons(): void {
    const toolTabs = document.getElementById("tool-tabs");
    const scrollLeftBtn = document.getElementById("scroll-tabs-left");
    const scrollRightBtn = document.getElementById("scroll-tabs-right");

    if (!toolTabs || !scrollLeftBtn || !scrollRightBtn) return;

    // Check if tabs overflow their container
    const hasOverflow = toolTabs.scrollWidth > toolTabs.clientWidth;

    if (hasOverflow) {
        scrollLeftBtn.classList.add("visible");
        scrollRightBtn.classList.add("visible");

        // Update button disabled states based on scroll position
        updateScrollButtonStates();
    } else {
        scrollLeftBtn.classList.remove("visible");
        scrollRightBtn.classList.remove("visible");
    }
}

/**
 * Update scroll button disabled states based on current scroll position
 */
function updateScrollButtonStates(): void {
    const toolTabs = document.getElementById("tool-tabs");
    const scrollLeftBtn = document.getElementById("scroll-tabs-left") as HTMLButtonElement;
    const scrollRightBtn = document.getElementById("scroll-tabs-right") as HTMLButtonElement;

    if (!toolTabs || !scrollLeftBtn || !scrollRightBtn) return;

    // Check if we're at the start or end of scrolling
    const isAtStart = toolTabs.scrollLeft <= 0;
    const isAtEnd = toolTabs.scrollLeft + toolTabs.clientWidth >= toolTabs.scrollWidth - SCROLL_TOLERANCE;

    scrollLeftBtn.disabled = isAtStart;
    scrollRightBtn.disabled = isAtEnd;
}

/**
 * Initialize tab scroll button handlers
 */
export function initializeTabScrollButtons(): void {
    const toolTabs = document.getElementById("tool-tabs");
    const scrollLeftBtn = document.getElementById("scroll-tabs-left");
    const scrollRightBtn = document.getElementById("scroll-tabs-right");

    if (!toolTabs || !scrollLeftBtn || !scrollRightBtn) return;

    // Scroll left button
    scrollLeftBtn.addEventListener("click", () => {
        toolTabs.scrollBy({ left: -TAB_SCROLL_AMOUNT, behavior: "smooth" });
    });

    // Scroll right button
    scrollRightBtn.addEventListener("click", () => {
        toolTabs.scrollBy({ left: TAB_SCROLL_AMOUNT, behavior: "smooth" });
    });

    // Update button states when scrolling
    toolTabs.addEventListener("scroll", () => {
        updateScrollButtonStates();
    });

    // Update button visibility on window resize
    window.addEventListener("resize", () => {
        updateTabScrollButtons();
    });

    // Initial update
    updateTabScrollButtons();
}

/**
 * Initialise the shell-level invocation banner shown above tool content when a callee tool is active.
 *
 * The main process pushes INVOCATION_BANNER_STATE whenever the active tool changes.
 * - visible: true  → show the banner with the caller's display name
 * - visible: false → hide the banner
 *
 * The banner is only shown when the invocation was launched without `noReturn: true`.
 * For one-way "Send To" flows (`noReturn: true`) no banner is shown.
 *
 * The banner text reads "Launched from [CallerToolName]" and the return button reads
 * "Return to [CallerToolName]".
 *
 * Clicking "Return to …" triggers RETURN_INVOCATION_DATA with a null payload (banner early-return path):
 *   - The active invocation resolves with null on the caller side
 *   - PPTB auto-closes the callee window
 *
 * Clicking "✕" (dismiss) hides the banner for the session but does NOT cancel the invocation.
 */
export function initializeInvocationBanner(): void {
    const banner = document.getElementById("invocation-banner");
    const bannerText = document.getElementById("invocation-banner-text");
    const returnBtn = document.getElementById("invocation-banner-return");
    const dismissBtn = document.getElementById("invocation-banner-dismiss");

    if (!banner || !bannerText || !returnBtn || !dismissBtn) return;

    // Listen for banner state pushes from the main process
    window.toolboxAPI.onInvocationBannerState((state) => {
        if (state.visible && state.callerToolName) {
            bannerText.textContent = `Launched from ${state.callerToolName}`;
            returnBtn.textContent = `Return to ${state.callerToolName}`;
            banner.style.display = "flex";
        } else {
            banner.style.display = "none";
        }
        // Notify the main process so it can re-request BrowserView bounds that
        // account for the banner height (or restore full-height when hidden).
        window.api.send("invocation-banner-visibility-changed");
    });

    // "Return" button: trigger banner early-return path
    returnBtn.addEventListener("click", () => {
        void window.toolboxAPI.returnToCallerBanner();
        banner.style.display = "none";
    });

    // "Dismiss" button: hide banner only — does NOT end the invocation.
    // After hiding, notify the main process to restore full-height BrowserView bounds.
    dismissBtn.addEventListener("click", () => {
        banner.style.display = "none";
        window.api.send("invocation-banner-visibility-changed");
    });
}

/**
 * Listen for invocation connection prompts from the main process.
 *
 * When an invoked callee tool requires a secondary connection that was not inherited from
 * the caller (e.g. DMS requires both primary + secondary but FXS only has primary), the
 * main process sends INVOCATION_PROMPT_CONNECTIONS. This handler shows the
 * multi-connection selector and returns the chosen IDs back to the main process via
 * PROVIDE_INVOCATION_CONNECTIONS.
 */
export function initializeInvocationConnectionsPrompt(): void {
    window.toolboxAPI.onInvocationConnectionsPrompt(async ({ requestId, toolName, minConnections, maxConnections, inheritedConnectionIds, features }) => {
        try {
            const result = await openSelectMultiConnectionModal(
                {
                    minConnections,
                    maxConnections,
                    toolName,
                    initialConnectionIds: inheritedConnectionIds,
                    connectionTypes: resolveSupportedConnectionTypes(features),
                    slots: resolveConnectionSlots(features).explicit ? resolveConnectionSlots(features).slots : undefined,
                },
                getConnectionPickerApiRequirements(features),
            );
            const connectionIds = [...result.connectionIds];
            if (!resolveConnectionSlots(features).explicit && !connectionIds[0] && inheritedConnectionIds[0]) connectionIds[0] = inheritedConnectionIds[0];
            await window.toolboxAPI.provideInvocationConnections(requestId, {
                connectionIds,
                primaryConnectionId: connectionIds[0] ?? null,
                secondaryConnectionId: connectionIds[1] ?? null,
            });
        } catch (err) {
            // User cancelled or modal failed – notify main process so it can reject the launch
            logWarn(`[invocationConnectionsPrompt] Connection modal cancelled or failed: ${err instanceof Error ? err.message : String(err)}`);
            await window.toolboxAPI.provideInvocationConnections(requestId, null);
        }
    });
}

/**
 * Listen for callee tool lifecycle events pushed by the main process when a tool is
 * launched via inter-tool invocation (invocation.launchTool()).
 *
 * CALLEE_TOOL_OPENED: the callee BrowserView was successfully created. The renderer
 *   registers a new entry in openTools and creates a dedicated tab so the callee
 *   appears as its own independent instance rather than replacing the caller's tab.
 *
 * CALLEE_TOOL_CLOSED: the callee was auto-closed by the main process after it returned
 *   data (resolveInvocation path). The renderer removes the callee tab and switches
 *   back to the caller tool.
 */
export function initializeCalleeToolListeners(): void {
    window.toolboxAPI.onCalleeToolOpened(({ calleeInstanceId, tool, connectionIds, primaryConnectionId, secondaryConnectionId }) => {
        // Ensure the tool panel is visible (it may already be open via the caller, but
        // guard against edge cases where the caller launched without the panel shown).
        hideHomePage();
        const toolPanel = document.getElementById("tool-panel");
        if (toolPanel) {
            toolPanel.style.display = "flex";
        }

        // Avoid double-registration if the event fires more than once.
        if (openTools.has(calleeInstanceId)) {
            return;
        }

        // Determine the instance number for the display name.
        const existingInstances = Array.from(openTools.values()).filter((t) => !t.isDetailTab && t.toolId === tool.id);
        const instanceNumber = existingInstances.length + 1;

        // Register the callee in the open-tools map so all tab management
        // functions (close, pin, context menu, session save, etc.) work correctly.
        openTools.set(calleeInstanceId, {
            instanceId: calleeInstanceId,
            toolId: tool.id,
            tool: tool,
            isPinned: false,
            connectionIds: connectionIds ?? [primaryConnectionId, secondaryConnectionId],
            connectionId: primaryConnectionId,
            secondaryConnectionId: secondaryConnectionId,
        });

        // Create the visual tab for the callee.
        createTab(calleeInstanceId, tool, instanceNumber);

        // Set the callee as the active tab in the renderer (the main process has already
        // switched the BrowserView — we only update renderer state here to stay in sync).
        activeToolId = calleeInstanceId;
        document.querySelectorAll(".tool-tab").forEach((tab) => {
            tab.classList.remove("active");
        });
        const calleeTab = document.getElementById(`tool-tab-${calleeInstanceId}`);
        if (calleeTab) {
            calleeTab.classList.add("active");
        }

        updateToolbarButtonVisibility();
        updateTabScrollButtons();
        saveSession();

        // Refresh the connection status strip for the newly active callee tab.
        updateActiveToolConnectionStatus().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    });

    window.toolboxAPI.onCalleeToolClosed(({ calleeInstanceId, callerInstanceId }) => {
        // Remove the callee tab element from the DOM.
        const calleeTab = document.getElementById(`tool-tab-${calleeInstanceId}`);
        if (calleeTab) {
            calleeTab.remove();
        }

        // Clean up any registered close guard for this instance.
        closeGuards.delete(calleeInstanceId);

        // Remove from the open-tools map.
        openTools.delete(calleeInstanceId);

        updateToolbarButtonVisibility();
        updateTabScrollButtons();
        saveSession();

        // Switch back to the caller tool if it is still open, otherwise fall back to
        // the most-recently-opened tool, or show the home page when no tools remain.
        if (openTools.has(callerInstanceId)) {
            void switchToTool(callerInstanceId);
        } else if (openTools.size > 0) {
            const lastInstanceId = Array.from(openTools.keys())[openTools.size - 1];
            void switchToTool(lastInstanceId);
        } else {
            activeToolId = null;
            void updateImpersonationBanner(null);
            const toolPanel = document.getElementById("tool-panel");
            if (toolPanel) {
                toolPanel.style.display = "none";
            }
            showHomePage();
        }
    });
}

// ─── Split Layout ─────────────────────────────────────────────────────────────

/** Half-width of the visible divider gap (matches SPLIT_DIVIDER_WIDTH / 2 in main process). */
const SPLIT_HALF_DIVIDER_PX = 2;

// ── Renderer-side split state mirror ──────────────────────────────────────────
// Updated on every STATE_CHANGED event from the main process.
let splitLeftGroup: string[] = [];
let splitRightGroup: string[] = [];
let isSplitActive = false;

/** Return which pane the given instanceId is currently in, or null if not in split. */
function getTabCurrentPane(instanceId: string): "left" | "right" | null {
    if (!isSplitActive) return null;
    if (splitLeftGroup.includes(instanceId)) return "left";
    if (splitRightGroup.includes(instanceId)) return "right";
    return null;
}

/**
 * Activate split-right for the given tab.
 * The current active tab becomes the left pane; instanceId moves to the right pane.
 */
async function splitRight(instanceId: string): Promise<void> {
    const openTool = openTools.get(instanceId);
    if (!openTool || openTool.isDetailTab) return;

    // Choose the left pane: prefer the currently active tab, otherwise any other regular tool
    let leftInstanceId: string | null = null;

    if (activeToolId && activeToolId !== instanceId) {
        const leftTool = openTools.get(activeToolId);
        if (leftTool && !leftTool.isDetailTab) {
            leftInstanceId = activeToolId;
        }
    }

    if (!leftInstanceId) {
        for (const [id, tool] of openTools) {
            if (id !== instanceId && !tool.isDetailTab) {
                leftInstanceId = id;
                break;
            }
        }
    }

    if (!leftInstanceId) {
        await window.toolboxAPI.utils.showNotification({
            title: "Split Right",
            body: "Open at least two tools before splitting the view.",
            type: "info",
        });
        return;
    }

    await window.toolboxAPI.switchToolWindow(leftInstanceId).catch(() => {});
    const success = await window.toolboxAPI.splitLayout.activate(leftInstanceId, instanceId);
    if (!success) {
        logWarn("splitRight: main process declined split activation");
    }
}

/** Update the content-area divider position and the tab-bar widths. */
function updateSplitDividerPosition(ratio: number): void {
    const divider = document.getElementById("split-pane-divider") as HTMLElement | null;
    if (divider) {
        divider.style.left = `calc(${ratio * 100}% - ${SPLIT_HALF_DIVIDER_PX}px)`;
    }
    // Keep tab-bar proportions in sync with the content-area divider
    const header = document.getElementById("tool-panel-header") as HTMLElement | null;
    if (header) {
        header.style.setProperty("--split-left-basis", `${ratio * 100}%`);
    }
}

/**
 * Reconcile tab DOM elements between the two tab bars based on the latest split state.
 * Tabs in leftGroup go to #tool-tabs; tabs in rightGroup go to #right-tool-tabs.
 * Tabs not in either group (shouldn't normally happen) stay in #tool-tabs.
 */
function reconcileTabBars(state: { leftGroup: string[]; rightGroup: string[]; activeLeftInstanceId: string | null; activeRightInstanceId: string | null }): void {
    const leftBar = document.getElementById("tool-tabs") as HTMLElement | null;
    const rightBar = document.getElementById("right-tool-tabs") as HTMLElement | null;
    if (!leftBar || !rightBar) return;

    // Move right-group tabs to the right bar
    for (const instanceId of state.rightGroup) {
        const tab = document.getElementById(`tool-tab-${instanceId}`);
        if (tab && tab.parentElement !== rightBar) {
            rightBar.appendChild(tab);
        }
    }

    // Move left-group tabs (and any stray tabs not in right group) to the left bar
    for (const instanceId of state.leftGroup) {
        const tab = document.getElementById(`tool-tab-${instanceId}`);
        if (tab && tab.parentElement !== leftBar) {
            leftBar.appendChild(tab);
        }
    }

    // Apply active states in each bar
    leftBar.querySelectorAll<HTMLElement>(".tool-tab").forEach((tab) => {
        const id = tab.getAttribute("data-instance-id");
        tab.classList.toggle("active", id === state.activeLeftInstanceId);
    });
    rightBar.querySelectorAll<HTMLElement>(".tool-tab").forEach((tab) => {
        const id = tab.getAttribute("data-instance-id");
        tab.classList.toggle("active", id === state.activeRightInstanceId);
    });
}

/** Move all tabs from the right bar back to the left bar (called on split deactivation). */
function mergeTabBarsToLeft(): void {
    const leftBar = document.getElementById("tool-tabs") as HTMLElement | null;
    const rightBar = document.getElementById("right-tool-tabs") as HTMLElement | null;
    if (!leftBar || !rightBar) return;

    Array.from(rightBar.children).forEach((tab) => leftBar.appendChild(tab));
}

/** Show or hide the right tab bar and separator. */
function setRightTabBarVisible(visible: boolean): void {
    const rightContainer = document.getElementById("right-tabs-container") as HTMLElement | null;
    const separator = document.getElementById("split-tabs-bar-divider") as HTMLElement | null;
    const header = document.getElementById("tool-panel-header") as HTMLElement | null;
    if (rightContainer) rightContainer.style.display = visible ? "flex" : "none";
    if (separator) separator.style.display = visible ? "flex" : "none";
    if (header) header.classList.toggle("split-active", visible);
}

/** Set up drop-zone handlers on a tab bar container for cross-pane DnD. */
function setupTabBarDropZone(container: HTMLElement, targetPane: "left" | "right"): void {
    container.addEventListener("dragover", (e) => {
        if (!isSplitActive || !draggedTab) return;
        const draggedParent = draggedTab.parentElement;
        const dropBar = container.querySelector(".tool-tabs") as HTMLElement | null;
        if (draggedParent && dropBar && draggedParent !== dropBar) {
            e.preventDefault();
            if (e.dataTransfer) e.dataTransfer.dropEffect = "move";
            container.classList.add("drag-over-pane");
        }
    });
    container.addEventListener("dragleave", () => {
        container.classList.remove("drag-over-pane");
    });
    container.addEventListener("drop", (e) => {
        container.classList.remove("drag-over-pane");
        if (!isSplitActive || !draggedTab) return;
        const dropBar = container.querySelector(".tool-tabs") as HTMLElement | null;
        if (draggedTab.parentElement !== dropBar) {
            e.stopPropagation();
            const instanceId = draggedTab.getAttribute("data-instance-id");
            if (instanceId) {
                void window.toolboxAPI.splitLayout.moveToPane(instanceId, targetPane).catch(() => {});
            }
        }
    });
}

/** Handle a split STATE_CHANGED event pushed by the main process. */
function onSplitStateChanged(state: import("../../common/types/api").SplitLayoutState): void {
    const wasActive = isSplitActive;

    isSplitActive = state.isActive;
    splitLeftGroup = state.leftGroup;
    splitRightGroup = state.rightGroup;

    const divider = document.getElementById("split-pane-divider") as HTMLElement | null;

    if (state.isActive) {
        // Show/update split UI
        if (divider) divider.style.display = "block";
        setRightTabBarVisible(true);
        updateSplitDividerPosition(state.ratio);
        reconcileTabBars(state);
    } else {
        // Tear down split UI
        if (divider) divider.style.display = "none";
        setRightTabBarVisible(false);
        mergeTabBarsToLeft();

        // When split is deactivated by the main process (e.g. last tab in a pane closed
        // or moved), activate the surviving tool.
        if (wasActive) {
            // The surviving active tool is whichever was left: prefer focused pane's active.
            // At deactivation time our local state is already zeroed, so look at open tools.
            const survivingId =
                (state.activeLeftInstanceId && openTools.has(state.activeLeftInstanceId) ? state.activeLeftInstanceId : null) ??
                (state.activeRightInstanceId && openTools.has(state.activeRightInstanceId) ? state.activeRightInstanceId : null) ??
                (openTools.size > 0 ? Array.from(openTools.keys())[openTools.size - 1] : null);
            if (survivingId) {
                void switchToTool(survivingId);
            }
        }
    }
}

/**
 * Set up the split-pane divider drag behaviour, drop zones on both tab bars,
 * and subscribe to STATE_CHANGED from the main process.
 * Called once during application initialisation.
 */
export function initSplitLayout(): void {
    const divider = document.getElementById("split-pane-divider") as HTMLElement | null;
    if (divider) {
        setupDividerDrag(divider);
    }

    // Set up cross-pane drag-and-drop on both tab bar containers
    const leftContainer = document.getElementById("left-tabs-container") as HTMLElement | null;
    const rightContainer = document.getElementById("right-tabs-container") as HTMLElement | null;
    if (leftContainer) setupTabBarDropZone(leftContainer, "left");
    if (rightContainer) setupTabBarDropZone(rightContainer, "right");

    // Subscribe to state changes pushed by the main process
    window.toolboxAPI.splitLayout.onStateChanged((state) => {
        onSplitStateChanged(state);
    });
}

function setupDividerDrag(divider: HTMLElement): void {
    let isDragging = false;
    let lastSentRatio = -1;

    divider.addEventListener("mousedown", (e) => {
        e.preventDefault();
        isDragging = true;
        divider.classList.add("dragging");

        const onMouseMove = (e: MouseEvent) => {
            if (!isDragging) return;
            const content = document.getElementById("tool-panel-content");
            if (!content) return;
            const rect = content.getBoundingClientRect();
            const newRatio = Math.max(0.15, Math.min(0.85, (e.clientX - rect.left) / rect.width));

            // Update divider and tab bar positions immediately for smooth feedback
            updateSplitDividerPosition(newRatio);

            // Throttle IPC calls — only send when ratio changed meaningfully
            if (Math.abs(newRatio - lastSentRatio) > 0.002) {
                lastSentRatio = newRatio;
                window.toolboxAPI.splitLayout.setRatio(newRatio).catch(() => {});
            }
        };

        const onMouseUp = (e: MouseEvent) => {
            if (!isDragging) return;
            isDragging = false;
            divider.classList.remove("dragging");

            // Persist the final position
            const content = document.getElementById("tool-panel-content");
            if (content) {
                const rect = content.getBoundingClientRect();
                const finalRatio = Math.max(0.15, Math.min(0.85, (e.clientX - rect.left) / rect.width));
                window.toolboxAPI.splitLayout.setRatio(finalRatio).catch(() => {});
            }

            document.removeEventListener("mousemove", onMouseMove);
            document.removeEventListener("mouseup", onMouseUp);
        };

        document.addEventListener("mousemove", onMouseMove);
        document.addEventListener("mouseup", onMouseUp);
    });
}
