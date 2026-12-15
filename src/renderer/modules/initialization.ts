/**
 * Application initialization module
 * Main entry point that sets up all event listeners and initializes the application
 */

import { TOOL_WINDOW_CHANNELS } from "../../common/ipc/channels";
import { logCheckpoint, logError, logInfo, logWarn } from "../../common/logger";
import { normalizeTelemetryConsent, shouldPromptForTelemetryConsent } from "../../common/telemetryConsent";
import { ToolBoxEvent } from "../../common/types";
import {
    DEFAULT_CATEGORY_COLOR_THICKNESS,
    DEFAULT_ENVIRONMENT_COLOR_THICKNESS,
    DEFAULT_NOTIFICATION_DURATION,
    DEFAULT_SHOW_CATEGORY_COLOR,
    DEFAULT_SHOW_ENVIRONMENT_COLOR,
    DEFAULT_TERMINAL_FONT,
} from "../constants";
import { markRendererInitialized } from "../utils/initializationState";
import { setupAutoUpdateListeners } from "./autoUpdateManagement";
import { initializeBrowserWindowModals } from "./browserWindowModals";
import {
    clearConnectionDropdownFilters,
    exportConnections,
    handleReauthentication,
    importConnections,
    initializeAddConnectionModalBridge,
    loadSidebarConnections,
    openAddConnectionModal,
    updateFooterConnection,
} from "./connectionManagement";
import { openConsentReviewTab } from "./consent/consentReviewManagement";
import { initializeDataverseHeaderConsentModal } from "./consent/dataverseHeaderConsentModal";
import { initializeNativeWorkerConsentModal } from "./consent/nativeWorkerConsentModal";
import { openSentryConsentModal } from "./consent/sentryConsentModal";
import { initializeGlobalSearch } from "./globalSearchManagement";
import { initializeExtensions, loadExtensions } from "./extensionsManagement";
import { updateMcpActivityStatus } from "./mcpServerStatus";
import { loadHomepageData, setupHomepageActions } from "./homepageManagement";
import { clearMarketplaceDropdownFilters, handleProtocolInstallToolRequest, loadMarketplace, loadToolsLibrary } from "./marketplaceManagement";
import { openAgentInvocationLogsTab } from "./mcpManagement";
import { closeModal, openModal } from "./modalManagement";
import { initNotificationHistoryPanel, setDefaultNotificationDuration, showPPTBNotification } from "./notifications";
import { applyPreviewFeaturesVisibility, normalizePreviewFeatureFlags } from "./previewFeatureManagement";
import { openReportConcernModal } from "./reportConcernModal";
import { applyRendererSentryConsent } from "./sentryRuntime";
import { openSettingsTab } from "./settingsManagement";
import { applySidebarHoverSettings, initializeSidebarHoverExpand, switchSidebar } from "./sidebarManagement";
import { handleTerminalClosed, handleTerminalCommandCompleted, handleTerminalCreated, handleTerminalError, handleTerminalOutput, setupTerminalPanel } from "./terminalManagement";
import { applyDebugMenuVisibility, applyTerminalFont, applyTheme } from "./themeManagement";
import { initializeTitlebar } from "./titlebarManagement";
import { openToolIdeasModal } from "./toolIdeasModal";
import { openIdeasTab } from "./ideasManagement";
import {
    applyAppearanceSettings,
    closeAllTools,
    initializeCalleeToolListeners,
    initializeInvocationBanner,
    initializeInvocationConnectionsPrompt,
    initializeTabScrollButtons,
    initSplitLayout,
    launchTool,
    restoreSession,
    setupKeyboardShortcuts,
    showHomePage,
} from "./toolManagement";
import { clearInstalledToolsDropdownFilters, dismissBulkUpdateStatus, loadSidebarTools, retryFailedToolUpdatesFromSidebar, updateAllToolsFromSidebar } from "./toolsSidebarManagement";

/**
 * Initialize the application
 * Sets up all event listeners, loads initial data, and restores session
 */
export async function initializeApplication(): Promise<void> {
    try {
        // Signal the main process that the renderer is starting fresh so it can clean up
        // any stale BrowserViews left over from a previous session (e.g. after a force-reload).
        // This must be the very first IPC call so the cleanup happens before session restore.
        window.api.send(TOOL_WINDOW_CHANNELS.RENDERER_INITIALIZED);
        initializeTitlebar();

        // Register toolbox event listeners (connection/tool updates, terminal output, etc.) as early
        // as possible. The main process can start emitting events (e.g. connection provider registration
        // completing) as soon as the app is ready, which can race ahead of renderer initialization; events
        // sent before this listener is registered are lost (ipcRenderer does not replay missed messages).
        setupToolboxEventListeners();

        initializeBrowserWindowModals();
        window.api.on("open-suggest-tool-modal", () => {
            openToolIdeasModal().catch((error) => logError(error instanceof Error ? error : new Error(String(error))));
        });
        initializeDataverseHeaderConsentModal();
        initializeNativeWorkerConsentModal();
        const initialSettings = await window.toolboxAPI.getUserSettings();
        applyTheme(initialSettings.theme);
        await applyRendererSentryConsent(normalizeTelemetryConsent(initialSettings.sentryTelemetryConsent), initialSettings.installId ?? initialSettings.machineId);

        if (shouldPromptForTelemetryConsent(initialSettings.sentryTelemetryConsent)) {
            const consentChoice = await openSentryConsentModal({
                appVersion: await window.toolboxAPI.getAppVersion().catch(() => "unknown"),
                platform: typeof process !== "undefined" ? process.platform : "unknown",
                arch: typeof process !== "undefined" ? process.arch : "unknown",
            });

            if (consentChoice !== null) {
                await window.toolboxAPI.updateUserSettings({ sentryTelemetryConsent: consentChoice });
                const updatedSettings = await window.toolboxAPI.getUserSettings();
                await applyRendererSentryConsent(consentChoice, updatedSettings.installId ?? updatedSettings.machineId);
            }
        }

        logCheckpoint("Renderer initialization started");
        initializeAddConnectionModalBridge();

        // Register the tool panel bounds listener early so it is available when tools are
        // launched during session restore (restoreSession runs below).  Previously this was
        // called after restoreSession which meant the main process could not get correct
        // BrowserView bounds during session restore, causing tools to fill the whole window.
        setupToolPanelBoundsListener();

        // Set up the split-pane divider and listen for state changes from the main process
        initSplitLayout();

        // Set up Activity Bar navigation
        setupActivityBar();
        initializeExtensions();

        // Set up toolbar buttons
        setupToolbarButtons();

        // Set up sidebar buttons
        setupSidebarButtons();

        // Set up inline search clear buttons
        setupSidebarSearchClearButtons();

        // Set up debug section buttons
        setupDebugSection();

        // Set up settings change listeners
        setupSettingsListeners();

        // Set up home screen action buttons
        setupHomeScreenButtons();

        // Set up modal close buttons
        setupModalButtons();

        // Set up auto-update listeners
        setupAutoUpdateListeners();

        // Set up application event listeners
        setupApplicationEventListeners();

        // Set up keyboard shortcuts
        setupKeyboardShortcuts();

        // Set up homepage actions
        setupHomepageActions();

        // Set up global search command palette
        initializeGlobalSearch();

        // Set up notification history panel (bell icon in footer) early so the click
        // handler is registered before any async operations that might delay init.
        initNotificationHistoryPanel();

        // Load and apply theme settings on startup
        await loadInitialSettings();
        logCheckpoint("Initial settings loaded");

        // Load tools library from registry
        await loadToolsLibrary().catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
        logCheckpoint("Tools library loaded");

        // Load initial sidebar content (tools by default)
        await loadSidebarTools();

        await loadMarketplace();

        // Load connections in sidebar immediately (was previously delayed until events)
        await loadSidebarConnections().catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
        logCheckpoint("Connections loaded");

        // Update footer connection info
        // Update footer connection status
        // Note: Footer shows active tool's connection, not a global connection
        await updateFooterConnection();

        // Load homepage data
        await loadHomepageData().catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
        logCheckpoint("Homepage data loaded");

        // Restore previous session
        await restoreSession().catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
        logCheckpoint("Session restored");

        // Set up IPC listeners for authentication dialogs
        setupAuthenticationListeners();

        // Set up filter dropdown toggles for VSCode-style UI
        setupFilterDropdownToggles();

        // Set up terminal toggle button
        setupTerminalPanel();

        // Set up periodic token expiry checking for active tool connections
        setupTokenExpiryCheck();

        markRendererInitialized();
        logCheckpoint("Renderer initialization completed successfully");
    } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)));
        // Show error to user using a proper error modal
        const errorMessage = (error as Error).message || "Unknown error occurred";
        const errorElement = document.createElement("div");
        errorElement.style.cssText = `
            position: fixed;
            top: 50%;
            left: 50%;
            transform: translate(-50%, -50%);
            background: var(--error-bg, #d13438);
            color: var(--error-fg, #ffffff);
            padding: 24px;
            border-radius: 8px;
            box-shadow: 0 4px 12px rgba(0,0,0,0.3);
            z-index: 10000;
            max-width: 500px;
            text-align: center;
        `;

        // Create title
        const title = document.createElement("h3");
        title.style.cssText = "margin: 0 0 12px 0; font-size: 18px;";
        title.textContent = "Application Initialization Failed";

        // Create message paragraph
        const messagePara = document.createElement("p");
        messagePara.style.cssText = "margin: 0 0 16px 0;";
        messagePara.textContent = errorMessage;

        // Create reload button
        const reloadBtn = document.createElement("button");
        reloadBtn.id = "reload-btn";
        reloadBtn.style.cssText = `
            background: #ffffff;
            color: #d13438;
            border: none;
            padding: 8px 16px;
            border-radius: 4px;
            cursor: pointer;
            font-size: 14px;
        `;
        reloadBtn.textContent = "Reload Application";
        reloadBtn.addEventListener("click", () => {
            window.location.reload();
        });

        errorElement.appendChild(title);
        errorElement.appendChild(messagePara);
        errorElement.appendChild(reloadBtn);
        document.body.appendChild(errorElement);
    }
}

/**
 * Set up Activity Bar navigation
 */
function setupActivityBar(): void {
    document.getElementById("ideas-activity-btn")?.addEventListener("click", () => {
        openIdeasTab().catch((error) => logError(error instanceof Error ? error : new Error(String(error))));
    });
    const activityItems = document.querySelectorAll(".activity-item");
    activityItems.forEach((item) => {
        item.addEventListener("click", () => {
            const sidebar = item.getAttribute("data-sidebar");
            if (sidebar) {
                switchSidebar(sidebar);
            }
        });
    });

    // Hover-to-expand listeners (inactive until the "Expand Sidebar on Hover" setting is on)
    initializeSidebarHoverExpand();

    // Settings button opens a tab instead of a sidebar panel
    const settingsActivityBtn = document.getElementById("settings-activity-btn");
    if (settingsActivityBtn) {
        settingsActivityBtn.addEventListener("click", () => {
            openSettingsTab().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    // Consent review button opens a tab instead of a sidebar panel
    const consentReviewActivityBtn = document.getElementById("consent-review-activity-btn");
    if (consentReviewActivityBtn) {
        consentReviewActivityBtn.addEventListener("click", () => {
            openConsentReviewTab().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    // Agent invocation logs button opens a tab
    const agentInvocationLogsBtn = document.getElementById("mcp-btn");
    if (agentInvocationLogsBtn) {
        agentInvocationLogsBtn.addEventListener("click", () => {
            openAgentInvocationLogsTab().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }
}

/**
 * Set up toolbar buttons
 */
function setupToolbarButtons(): void {
    const closeAllToolsBtn = document.getElementById("close-all-tools");
    if (closeAllToolsBtn) {
        closeAllToolsBtn.addEventListener("click", async () => {
            await closeAllTools();
        });
    }

    // Initialize tab scroll buttons
    initializeTabScrollButtons();

    // Initialize shell-level "Return to [CallerToolName]" banner for inter-tool invocations
    initializeInvocationBanner();

    // Handle multi-connection prompts triggered by invoked callee tools that require
    // a secondary connection not present on the caller (e.g. FXS "Send To" → DMS)
    initializeInvocationConnectionsPrompt();

    // Create/remove tabs for callee tools launched via inter-tool invocation so they
    // open in their own tab instead of replacing the caller's view.
    initializeCalleeToolListeners();
}

/**
 * Set up sidebar buttons
 */
function setupSidebarButtons(): void {
    const marketplaceSuggestToolButton = document.getElementById("marketplace-suggest-tool-btn");
    if (marketplaceSuggestToolButton) {
        marketplaceSuggestToolButton.addEventListener("click", () => {
            openToolIdeasModal().catch((error) => logError(error instanceof Error ? error : new Error(String(error))));
        });
    }

    // Sidebar update all tools button
    const sidebarUpdateAllToolsBtn = document.getElementById("sidebar-update-all-tools-btn");
    if (sidebarUpdateAllToolsBtn) {
        sidebarUpdateAllToolsBtn.addEventListener("click", () => {
            updateAllToolsFromSidebar().catch((error) => {
                logError(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }
    document.getElementById("sidebar-bulk-update-retry")?.addEventListener("click", () => {
        retryFailedToolUpdatesFromSidebar().catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
    });
    document.getElementById("sidebar-bulk-update-dismiss")?.addEventListener("click", dismissBulkUpdateStatus);

    // Sidebar add connection button
    const sidebarAddConnectionBtn = document.getElementById("sidebar-add-connection-btn");
    if (sidebarAddConnectionBtn) {
        sidebarAddConnectionBtn.addEventListener("click", () => {
            openAddConnectionModal().catch((error) => {
                logError(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }

    // Sidebar import connections button
    const sidebarImportConnectionsBtn = document.getElementById("sidebar-import-connections-btn");
    if (sidebarImportConnectionsBtn) {
        sidebarImportConnectionsBtn.addEventListener("click", () => {
            importConnections().catch((error) => {
                logError(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }

    // Sidebar export connections button
    const sidebarExportConnectionsBtn = document.getElementById("sidebar-export-connections-btn");
    if (sidebarExportConnectionsBtn) {
        sidebarExportConnectionsBtn.addEventListener("click", () => {
            exportConnections().catch((error) => {
                logError(error instanceof Error ? error : new Error(String(error)));
            });
        });
    }

    // Footer change connection button
    const footerChangeConnectionBtn = document.getElementById("footer-change-connection-btn");
    if (footerChangeConnectionBtn) {
        footerChangeConnectionBtn.addEventListener("click", () => {
            openModal("connection-select-modal");
        });
    }

    // Main footer connection status - click to open connection selector for active tool
    const connectionStatus = document.getElementById("connection-status");
    if (connectionStatus) {
        connectionStatus.addEventListener("click", async () => {
            // Import the function dynamically to avoid circular dependencies
            const { openToolConnectionModal } = await import("./toolManagement");
            await openToolConnectionModal();
        });
    }
}

/**
 * Set up clear buttons for sidebar search inputs
 * Binds click handlers so clear buttons reset and refocus their target inputs
 */
function setupSidebarSearchClearButtons(): void {
    const clearButtons = document.querySelectorAll<HTMLButtonElement>(".search-clear-btn");

    clearButtons.forEach((button) => {
        const boundButton = button as HTMLButtonElement & { _pptbBound?: boolean };
        if (boundButton._pptbBound) {
            return;
        }

        boundButton._pptbBound = true;
        button.addEventListener("click", () => {
            const targetId = button.dataset.clearTarget;
            if (!targetId) {
                return;
            }

            const input = document.getElementById(targetId) as HTMLInputElement | null;
            if (!input) {
                return;
            }

            if (!input.value) {
                input.focus();
                return;
            }

            input.value = "";
            input.dispatchEvent(new Event("input", { bubbles: true }));
            input.focus();
        });
    });
}

/**
 * Set up debug section buttons
 */
function setupDebugSection(): void {
    const sidebarBrowseLocalToolBtn = document.getElementById("sidebar-browse-local-tool-btn");
    const sidebarLocalToolPathInput = document.getElementById("sidebar-local-tool-path") as HTMLInputElement;

    if (sidebarBrowseLocalToolBtn) {
        sidebarBrowseLocalToolBtn.addEventListener("click", async () => {
            try {
                const selectedPath = await window.toolboxAPI.openDirectoryPicker();
                if (selectedPath && sidebarLocalToolPathInput) {
                    sidebarLocalToolPathInput.value = selectedPath;
                }
            } catch (error) {
                await window.toolboxAPI.utils.showNotification({
                    title: "Directory Selection Failed",
                    body: `Failed to select directory: ${(error as Error).message}`,
                    type: "error",
                });
            }
        });
    }

    const sidebarLoadLocalToolBtn = document.getElementById("sidebar-load-local-tool-btn");
    if (sidebarLoadLocalToolBtn) {
        sidebarLoadLocalToolBtn.addEventListener("click", async () => {
            if (!sidebarLocalToolPathInput) return;

            const localPath = sidebarLocalToolPathInput.value.trim();
            if (!localPath) {
                await window.toolboxAPI.utils.showNotification({
                    title: "Invalid Path",
                    body: "Please select a tool directory first.",
                    type: "error",
                });
                return;
            }

            sidebarLoadLocalToolBtn.textContent = "Loading...";
            sidebarLoadLocalToolBtn.setAttribute("disabled", "true");

            try {
                const tool = await window.toolboxAPI.loadLocalTool(localPath);

                await window.toolboxAPI.utils.showNotification({
                    title: "Tool Loaded",
                    body: `${tool.name} has been loaded successfully from local directory.`,
                    type: "success",
                });

                sidebarLocalToolPathInput.value = "";
                await loadSidebarTools();
                switchSidebar("tools");
            } catch (error) {
                await window.toolboxAPI.utils.showNotification({
                    title: "Load Failed",
                    body: `Failed to load tool: ${(error as Error).message}`,
                    type: "error",
                    duration: 0,
                });
            } finally {
                sidebarLoadLocalToolBtn.textContent = "Load Tool";
                sidebarLoadLocalToolBtn.removeAttribute("disabled");
            }
        });
    }

    const sidebarInstallPackageBtn = document.getElementById("sidebar-install-package-btn");
    if (sidebarInstallPackageBtn) {
        sidebarInstallPackageBtn.addEventListener("click", async () => {
            const packageNameInput = document.getElementById("sidebar-package-name-input") as HTMLInputElement;
            if (!packageNameInput) return;

            const packageName = packageNameInput.value.trim();
            if (!packageName) {
                await window.toolboxAPI.utils.showNotification({
                    title: "Invalid Package Name",
                    body: "Please enter a valid npm package name.",
                    type: "error",
                });
                return;
            }

            sidebarInstallPackageBtn.textContent = "Installing...";
            sidebarInstallPackageBtn.setAttribute("disabled", "true");

            try {
                const tool = await window.toolboxAPI.installTool(packageName);

                await window.toolboxAPI.utils.showNotification({
                    title: "Tool Installed",
                    body: `${tool.name || packageName} has been installed successfully.`,
                    type: "success",
                });

                packageNameInput.value = "";
                await loadSidebarTools();
                switchSidebar("tools");
            } catch (error) {
                await window.toolboxAPI.utils.showNotification({
                    title: "Installation Failed",
                    body: `Failed to install ${packageName}: ${(error as Error).message}`,
                    type: "error",
                });
            } finally {
                sidebarInstallPackageBtn.textContent = "Install Package";
                sidebarInstallPackageBtn.removeAttribute("disabled");
            }
        });
    }

    // Allow Enter key to trigger install in the package name input
    const packageNameInput = document.getElementById("sidebar-package-name-input");
    if (packageNameInput) {
        packageNameInput.addEventListener("keypress", (event) => {
            if (event.key === "Enter") {
                event.preventDefault();
                sidebarInstallPackageBtn?.click();
            }
        });
    }
}

/**
 * Set up settings change listeners
 * Note: Settings UI is now rendered dynamically in the settings tab.
 * Per-element listeners are wired in renderSettingsContent (settingsManagement.ts).
 */
function setupSettingsListeners(): void {
    // Settings UI is now rendered dynamically in the settings tab.
    // Per-element listeners are wired in renderSettingsContent (settingsManagement.ts).
}

/**
 * Set up home screen action buttons
 */
function setupHomeScreenButtons(): void {
    const links = [
        { id: "sponsor-btn", url: "https://github.com/sponsors/PowerPlatformToolBox" },
        { id: "github-btn", url: "https://github.com/PowerPlatformToolBox/desktop-app" },
        { id: "bugs-features-btn", url: "https://github.com/PowerPlatformToolBox/desktop-app/issues" },
        { id: "create-tool-btn", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/TOOL_DEV.md" },
        { id: "docs-link", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/README.md" },
        { id: "tool-dev-guide-link", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/TOOL_DEV.md" },
        { id: "architecture-link", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/ARCHITECTURE.md" },
        { id: "contributing-link", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/CONTRIBUTING.md" },
    ];

    links.forEach(({ id, url }) => {
        const element = document.getElementById(id);
        if (element) {
            element.addEventListener("click", (e) => {
                e.preventDefault();
                window.toolboxAPI.openExternal(url);
            });
        }
    });
}

/**
 * Set up modal buttons
 */
function setupModalButtons(): void {
    // Tool settings modal
    const closeToolSettingsModal = document.getElementById("close-tool-settings-modal");
    if (closeToolSettingsModal) {
        closeToolSettingsModal.addEventListener("click", () => closeModal("tool-settings-modal"));
    }

    const cancelToolSettingsBtn = document.getElementById("cancel-tool-settings-btn");
    if (cancelToolSettingsBtn) {
        cancelToolSettingsBtn.addEventListener("click", () => closeModal("tool-settings-modal"));
    }

    // Device code modal
    const closeDeviceCodeBtn = document.getElementById("close-device-code-btn");
    if (closeDeviceCodeBtn) {
        closeDeviceCodeBtn.addEventListener("click", async () => {
            closeModal("device-code-modal");
            await loadSidebarConnections();
        });
    }

    // Authentication error modal
    const closeAuthErrorModal = document.getElementById("close-auth-error-modal");
    if (closeAuthErrorModal) {
        closeAuthErrorModal.addEventListener("click", () => closeModal("auth-error-modal"));
    }

    const closeAuthErrorBtn = document.getElementById("close-auth-error-btn");
    if (closeAuthErrorBtn) {
        closeAuthErrorBtn.addEventListener("click", () => closeModal("auth-error-modal"));
    }
}

/**
 * Set up application event listeners
 */
function setupApplicationEventListeners(): void {
    setupMcpServerStatusIndicator();

    // Home page listener
    window.toolboxAPI.onShowHomePage(() => {
        showHomePage();
    });

    // Settings tab listener (triggered from menu or keyboard shortcut)
    window.toolboxAPI.onOpenSettings(() => {
        openSettingsTab().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    });

    // Troubleshooting modal listener
    window.api.on("open-troubleshooting-modal", async () => {
        const { openTroubleshootingModal } = await import("./troubleshootingManagement");
        const currentTheme = await window.toolboxAPI.utils.getCurrentTheme();
        const isDarkTheme = currentTheme === "dark";
        await openTroubleshootingModal(isDarkTheme);
    });

    // Report a Concern modal listener (triggered from the app menu for the active tool)
    window.api.on("open-report-concern-modal", async (...args: unknown[]) => {
        // The IPC event sends (event, data), so data is the second argument
        const info = args[1] as { toolId: string; toolName: string; toolVersion: string } | undefined;
        if (!info?.toolId || info.toolId === "none") return;
        await openReportConcernModal({ id: info.toolId, name: info.toolName, version: info.toolVersion === "unknown" ? undefined : info.toolVersion }, "app-menu").catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
    });

    // About dialog listener
    window.toolboxAPI.onShowAbout(async (info) => {
        const { openAboutModal } = await import("./aboutManagement");
        const currentTheme = await window.toolboxAPI.utils.getCurrentTheme();
        const isDarkTheme = currentTheme === "dark";
        await openAboutModal({ ...info, isDarkTheme });
    });

    // Tool update event listeners
    window.toolboxAPI.onToolUpdateStarted(() => {
        logInfo("Tool update started, reloading tools...");
        loadSidebarTools().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    });

    window.toolboxAPI.onToolUpdateCompleted(() => {
        logInfo("Tool update completed, reloading tools...");
        loadSidebarTools().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    });

    // Protocol deep link handler
    window.toolboxAPI.onProtocolInstallToolRequest((params: { toolId: string; toolName: string }) => {
        handleProtocolInstallToolRequest(params).catch((error) => {
            logError(error instanceof Error ? error : new Error(String(error)));
        });
    });
}

function setupMcpServerStatusIndicator(): void {
    let hasReceivedStatusEvent = false;

    window.toolboxAPI.events.on((_event, payload) => {
        if (!payload || typeof payload !== "object") {
            return;
        }

        const eventPayload = payload as { event?: unknown; data?: { status?: unknown; error?: unknown } };
        if (eventPayload.event !== ToolBoxEvent.MCP_SERVER_STATUS_CHANGED) {
            return;
        }

        const status = eventPayload.data?.status;
        if (status !== "starting" && status !== "running" && status !== "stopped" && status !== "error") {
            return;
        }

        hasReceivedStatusEvent = true;
        updateMcpActivityStatus(status, typeof eventPayload.data?.error === "string" ? eventPayload.data.error : undefined);
    });

    void window.toolboxAPI.mcpServer
        .getDetails()
        .then((details) => {
            if (!hasReceivedStatusEvent) {
                updateMcpActivityStatus(details.status, details.error);
            }
        })
        .catch((error) => {
            logError("Failed to load MCP server status", error);
            if (!hasReceivedStatusEvent) {
                updateMcpActivityStatus("error");
            }
        });
}

/**
 * Load initial settings and apply them
 */
async function loadInitialSettings(): Promise<void> {
    const settings = await window.toolboxAPI.getUserSettings();
    applyTheme(settings.theme);
    applyTerminalFont(settings.terminalFont || DEFAULT_TERMINAL_FONT);
    applyDebugMenuVisibility(settings.showDebugMenu ?? false);
    applyPreviewFeaturesVisibility(normalizePreviewFeatureFlags(settings));
    setDefaultNotificationDuration(settings.notificationDuration ?? DEFAULT_NOTIFICATION_DURATION);
    applyAppearanceSettings(
        settings.showCategoryColor ?? DEFAULT_SHOW_CATEGORY_COLOR,
        settings.showEnvironmentColor ?? DEFAULT_SHOW_ENVIRONMENT_COLOR,
        settings.categoryColorThickness ?? DEFAULT_CATEGORY_COLOR_THICKNESS,
        settings.environmentColorThickness ?? DEFAULT_ENVIRONMENT_COLOR_THICKNESS,
    );
    applySidebarHoverSettings(settings.expandSidebarOnHover ?? false, settings.sidebarHoverCollapseDelay);
}

/**
 * Set up authentication listeners
 */
function setupAuthenticationListeners(): void {
    window.toolboxAPI.onShowDeviceCodeDialog((message: string) => {
        const messageElement = document.getElementById("device-code-message");
        if (messageElement) {
            const urlRegex = /https:\/\/[a-zA-Z0-9-._~:/?#[\]@!$&'()*+,;=%]+/g;
            messageElement.innerHTML = message.replace(urlRegex, (url) => `<a href="${url}" target="_blank">${url}</a>`);
        }
        openModal("device-code-modal");
    });

    window.toolboxAPI.onCloseDeviceCodeDialog(() => {
        closeModal("device-code-modal");
    });

    window.toolboxAPI.onShowAuthErrorDialog((message: string) => {
        const messageElement = document.getElementById("auth-error-message");
        if (messageElement) {
            messageElement.textContent = message;
        }
        openModal("auth-error-modal");
    });

    window.toolboxAPI.onTokenExpired(async (data: { connectionId: string; connectionName: string }) => {
        logInfo("Token expired for connection:", data);

        showPPTBNotification({
            title: "Connection Token Expired",
            body: `Your connection to "${data.connectionName}" has expired.`,
            type: "warning",
            duration: 30000,
            actions: [
                {
                    label: "Re-authenticate",
                    callback: async () => {
                        await handleReauthentication(data.connectionId);
                    },
                },
            ],
        });

        await loadSidebarConnections();
        await updateFooterConnection();
    });
}

/**
 * Set up toolbox event listeners
 */
function setupToolboxEventListeners(): void {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    window.toolboxAPI.events.on((event: any, payload: any) => {
        logInfo("ToolBox Event:", { payload });
        if (payload.event === ToolBoxEvent.CONNECTION_UPDATED && payload.data?.providerId) void loadExtensions();

        if (payload.event === "menu:launch-tool") {
            const toolId = typeof payload.data?.toolId === "string" ? payload.data.toolId : null;
            if (toolId) {
                void launchTool(toolId, {
                    source: payload.data?.source,
                    primaryConnectionId: payload.data?.primaryConnectionId ?? null,
                    secondaryConnectionId: payload.data?.secondaryConnectionId ?? null,
                });
            } else {
                logWarn("Menu launch event missing toolId", { payload });
            }
            return;
        }

        if (payload.event === "menu:show-whats-new") {
            const versionOverride = typeof payload.data?.version === "string" ? payload.data.version : undefined;
            import("./whatsNewManagement")
                .then(({ openWhatsNewTab }) => openWhatsNewTab(versionOverride))
                .catch((err) => {
                    logError(err instanceof Error ? err : new Error(String(err)));
                });
            return;
        }

        // Handle notifications
        if (payload.event === "notification:shown") {
            const notificationData = payload.data as { title: string; body: string; type?: string; duration?: number };
            showPPTBNotification({
                title: notificationData.title,
                body: notificationData.body,
                type: notificationData.type || "info",
                duration: notificationData.duration,
            });
        }

        // Reload connections when connection events occur
        if (payload.event === "connection:created" || payload.event === "connection:updated" || payload.event === "connection:deleted") {
            logInfo("Connection event detected, reloading connections...");
            loadSidebarConnections().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
            // Update active tool connection status to reflect changes
            import("./toolManagement").then(({ updateActiveToolConnectionStatus }) => {
                updateActiveToolConnectionStatus().catch((err) => {
                    logError(err instanceof Error ? err : new Error(String(err)));
                });
            });
        }

        // Reload tools when tool events occur
        if (payload.event === "tool:loaded" || payload.event === "tool:unloaded") {
            logInfo("Tool event detected, reloading tools...");
            loadSidebarTools().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
        }

        // Handle terminal events
        if (payload.event === "terminal:created") {
            handleTerminalCreated(payload.data);
        } else if (payload.event === "terminal:closed") {
            handleTerminalClosed(payload.data);
        } else if (payload.event === "terminal:output") {
            handleTerminalOutput(payload.data);
        } else if (payload.event === "terminal:command:completed") {
            handleTerminalCommandCompleted(payload.data);
        } else if (payload.event === "terminal:error") {
            handleTerminalError(payload.data);
        }
    });
}

/**
 * Set up tool panel bounds listener
 */
function setupToolPanelBoundsListener(): void {
    window.api.on("get-tool-panel-bounds-request", () => {
        const toolPanelContent = document.getElementById("tool-panel-content");

        if (toolPanelContent) {
            const rect = toolPanelContent.getBoundingClientRect();
            let adjustedY = Math.round(rect.top);
            let adjustedHeight = Math.round(rect.height);

            // If the invocation banner is visible it floats over the content area via
            // position:absolute, but Electron BrowserViews are native OS views that CSS
            // cannot push around.  Shrink the BrowserView bounds from the top so the
            // tool content starts below the banner and is never hidden behind it.
            const invocationBanner = document.getElementById("invocation-banner");
            if (invocationBanner && invocationBanner.style.display !== "none") {
                const bannerHeight = Math.round(invocationBanner.getBoundingClientRect().height);
                adjustedY += bannerHeight;
                adjustedHeight = Math.max(1, adjustedHeight - bannerHeight);
            }

            // Same treatment for the impersonation banner (stacks below the invocation banner if both are visible).
            const impersonationBanner = document.getElementById("impersonation-banner");
            if (impersonationBanner && impersonationBanner.style.display !== "none") {
                const bannerHeight = Math.round(impersonationBanner.getBoundingClientRect().height);
                adjustedY += bannerHeight;
                adjustedHeight = Math.max(1, adjustedHeight - bannerHeight);
            }

            const bounds = {
                x: Math.round(rect.left),
                y: adjustedY,
                width: Math.round(rect.width),
                height: adjustedHeight,
            };

            logInfo("[Renderer] Sending tool panel bounds:", bounds);
            window.api.send("get-tool-panel-bounds-response", bounds);
        } else {
            logWarn("[Renderer] Tool panel content element not found");
        }
    });
}

/**
 * Setup filter dropdown toggle buttons for VSCode-style UI
 */
function setupFilterDropdownToggles(): void {
    // Tools filter dropdown
    const toolsFilterBtn = document.getElementById("tools-filter-btn");
    const toolsFilterDropdown = document.getElementById("tools-filter-dropdown");

    if (toolsFilterBtn && toolsFilterDropdown) {
        toolsFilterBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const isVisible = toolsFilterDropdown.style.display === "block";
            // Close all other dropdowns
            document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
                (dropdown as HTMLElement).style.display = "none";
            });
            document.querySelectorAll(".search-filter-btn").forEach((btn) => {
                btn.classList.remove("active");
            });
            // Toggle current dropdown
            toolsFilterDropdown.style.display = isVisible ? "none" : "block";
            toolsFilterBtn.classList.toggle("active", !isVisible);
        });
    }

    // Tools filter clear button
    const toolsFilterClearBtn = document.getElementById("tools-filter-clear-btn");
    if (toolsFilterClearBtn) {
        toolsFilterClearBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            clearInstalledToolsDropdownFilters();
        });
    }

    // Connections filter dropdown
    const connectionsFilterBtn = document.getElementById("connections-filter-btn");
    const connectionsFilterDropdown = document.getElementById("connections-filter-dropdown");

    if (connectionsFilterBtn && connectionsFilterDropdown) {
        connectionsFilterBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const isVisible = connectionsFilterDropdown.style.display === "block";
            // Close all other dropdowns
            document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
                (dropdown as HTMLElement).style.display = "none";
            });
            document.querySelectorAll(".search-filter-btn").forEach((btn) => {
                btn.classList.remove("active");
            });
            // Toggle current dropdown
            connectionsFilterDropdown.style.display = isVisible ? "none" : "block";
            connectionsFilterBtn.classList.toggle("active", !isVisible);
        });
    }

    // Connections filter clear button
    const connectionsFilterClearBtn = document.getElementById("connections-filter-clear-btn");
    if (connectionsFilterClearBtn) {
        connectionsFilterClearBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            clearConnectionDropdownFilters();
        });
    }

    // Marketplace filter dropdown
    const marketplaceFilterBtn = document.getElementById("marketplace-filter-btn");
    const marketplaceFilterDropdown = document.getElementById("marketplace-filter-dropdown");

    if (marketplaceFilterBtn && marketplaceFilterDropdown) {
        marketplaceFilterBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            const isVisible = marketplaceFilterDropdown.style.display === "block";
            // Close all other dropdowns
            document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
                (dropdown as HTMLElement).style.display = "none";
            });
            document.querySelectorAll(".search-filter-btn").forEach((btn) => {
                btn.classList.remove("active");
            });
            // Toggle current dropdown
            marketplaceFilterDropdown.style.display = isVisible ? "none" : "block";
            marketplaceFilterBtn.classList.toggle("active", !isVisible);
        });
    }

    // Marketplace filter clear button
    const marketplaceFilterClearBtn = document.getElementById("marketplace-filter-clear-btn");
    if (marketplaceFilterClearBtn) {
        marketplaceFilterClearBtn.addEventListener("click", (e) => {
            e.stopPropagation();
            clearMarketplaceDropdownFilters();
        });
    }

    // Close dropdowns when clicking outside
    document.addEventListener("click", (e) => {
        const target = e.target as HTMLElement;
        if (!target.closest(".filter-dropdown") && !target.closest(".search-filter-btn") && !target.closest(".filter-clear-btn")) {
            document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
                (dropdown as HTMLElement).style.display = "none";
            });
            document.querySelectorAll(".search-filter-btn").forEach((btn) => {
                btn.classList.remove("active");
            });
        }
    });

    // Prevent dropdown from closing when clicking inside
    document.querySelectorAll(".filter-dropdown").forEach((dropdown) => {
        dropdown.addEventListener("click", (e) => {
            e.stopPropagation();
        });
    });
}

// Store the interval ID for potential cleanup
// Note: This interval runs for the lifetime of the application, so cleanup is not currently needed
// eslint-disable-next-line @typescript-eslint/no-unused-vars
let tokenExpiryCheckInterval: NodeJS.Timeout | null = null;

/**
 * Set up periodic token expiry checking for active tool connections
 * Checks every minute if the active tool's connection token has expired
 */
function setupTokenExpiryCheck(): void {
    // Check immediately on setup
    void checkActiveToolTokenExpiry();

    // Then check every 60 seconds
    // Note: This interval runs for the lifetime of the application
    tokenExpiryCheckInterval = setInterval(() => {
        void checkActiveToolTokenExpiry();
    }, 60000); // Check every minute
}

/**
 * Check if the active tool's connection token has expired and update the footer
 */
async function checkActiveToolTokenExpiry(): Promise<void> {
    try {
        // Import updateActiveToolConnectionStatus to refresh the footer status
        const { updateActiveToolConnectionStatus } = await import("./toolManagement");
        await updateActiveToolConnectionStatus();
    } catch (error) {
        // Silently fail - this is a background check
        logInfo("Token expiry check failed:", { error });
    }
}
