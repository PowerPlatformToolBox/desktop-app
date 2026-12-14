import { BrowserView, BrowserWindow, dialog, ipcMain, shell } from "electron";
import * as path from "path";
import { ConnectionIds, ConnectionTarget, legacyConnectionIds, normalizeConnectionTarget, resolveConnectionRequirements } from "../../common/connectionSlots";
import { assertConnectionCompatible, validateConnectionAssignments } from "../../common/connectionCompatibility";
import { EVENT_CHANNELS, TOOL_WINDOW_CHANNELS } from "../../common/ipc/channels";
import { logError, logInfo, logWarn } from "../../common/logger";
import { addConnectionSlotsBreadcrumb, captureException } from "../../common/sentryHelper";
import { assertDataverseConnection, LastUsedToolConnectionInfo, ProviderAuthenticateToolContext, Tool, type ToolFeatures } from "../../common/types";
import type { DataverseUser } from "../../common/types/dataverse";
import { ToolBoxEvent } from "../../common/types/events";
import type { LoadedToolIdentity } from "../utils/nativeWorkerIdentity";
import { BrowserviewProtocolManager } from "./browserviewProtocolManager";
import { ConnectionsManager } from "./connectionsManager";
import { SettingsManager } from "./settingsManager";
import { SplitLayoutManager } from "./splitLayoutManager";
import { TerminalManager } from "./terminalManager";
import { ToolFileSystemAccessManager } from "./toolFileSystemAccessManager";
import { ToolManager } from "./toolsManager";

interface InvocationContextMetadata {
    source?: "tool" | "mcp";
    mode?: "one-way" | "two-way";
    correlationId?: string;
    timeoutMs?: number;
    expectsResponse?: boolean;
}

/**
 * ToolWindowManager
 *
 * Manages BrowserView instances for each tool, providing true process isolation
 * and independent webPreferences per tool.
 *
 * Key Features:
 * - Each tool runs in its own BrowserView (separate renderer process)
 * - No CSP inheritance from parent window
 * - Direct IPC communication (no postMessage complexity)
 * - Full control over webPreferences including CORS bypass
 * - Clean tool switching by showing/hiding BrowserViews
 */
export class ToolWindowManager {
    private connectionChangedHandler?: (webContentsId: number) => void;

    setConnectionChangedHandler(handler: (webContentsId: number) => void): void {
        this.connectionChangedHandler = handler;
    }
    private mainWindow: BrowserWindow;
    private browserviewProtocolManager: BrowserviewProtocolManager;
    private connectionsManager: ConnectionsManager;
    private settingsManager: SettingsManager;
    private toolManager: ToolManager;
    private terminalManager: TerminalManager;
    private toolFilesystemAccessManager: ToolFileSystemAccessManager;
    /**
     * Maps tool instanceId (NOT toolId) to BrowserView.
     *
     * Key semantics:
     * - The key is the unique tool instanceId (format: toolId-timestamp-random).
     * - This allows multiple instances of the same toolId to have separate BrowserViews.
     *
     * Naming note:
     * - The property name is `toolViews` for historical reasons, but it is actually
     *   keyed by instanceId, not toolId.
     * - A future refactor may rename this to `instanceViews`; such a change would be
     *   cosmetic only and must be done consistently across all usages.
     */
    private toolViews: Map</* instanceId: string */ string, BrowserView> = new Map();
    private toolConnectionInfo: Map<string, { connectionIds: ConnectionIds; impersonatedUsers: Array<DataverseUser | null> }> = new Map();
    private toolConnectionFeatures = new Map<string, ToolFeatures | undefined>();
    /** Maps instanceId → tool display name (used for the "Return to [CallerToolName]" banner). */
    private toolInstanceNames: Map<string, string> = new Map();
    private loadedToolIdentities = new Map<string, LoadedToolIdentity>();
    /**
     * Pending invocation contexts – created when one tool launches another with prefill data.
     * The entry is keyed by the *callee* instanceId and holds:
     *  - the prefill data passed by the caller
     *  - the caller's instanceId so we can forward the return value
     *  - resolve/reject callbacks for the Promise returned to the caller tool
     *  - resolved flag to prevent double-resolution (e.g. when auto-close calls closeTool after resolveInvocation)
     */
    private pendingInvocations: Map<
        string, // calleeInstanceId
        {
            callerInstanceId: string;
            prefillData: Record<string, unknown>;
            resolve: (data: unknown) => void;
            reject: (reason: unknown) => void;
            resolved: boolean;
            /** When true the caller does not expect return data; banner shows a "nothing returned" warning. */
            noReturn?: boolean;
            invocationContext?: InvocationContextMetadata;
        }
    > = new Map();
    /**
     * Pending requests for connection selection shown to the user via the main renderer.
     * Keyed by requestId; resolved by PROVIDE_INVOCATION_CONNECTIONS from the renderer.
     */
    private pendingConnectionPrompts: Map<
        string, // requestId
        {
            resolve: (connectionIds: ConnectionIds) => void;
            reject: (reason: Error) => void;
        }
    > = new Map();
    /**
     * Tracks the one active callee per caller (one-at-a-time enforcement).
     * Maps callerInstanceId → calleeInstanceId.
     * The reverse lookup (calleeInstanceId → callerInstanceId) is obtained directly
     * from pendingInvocations, which already stores callerInstanceId per callee entry.
     */
    private activeCallees: Map<string, string> = new Map();
    private preventCloseTools: Set<string> = new Set();
    // NOTE: Despite the name, this stores the active tool *instanceId* (not the toolId).
    // The property name is retained for backward compatibility; prefer `instanceId` terminology elsewhere.
    private activeToolId: string | null = null;
    private boundsUpdatePending: boolean = false;
    private frameScheduled = false;
    /** Optional split layout manager — injected after construction via setSplitLayoutManager(). */
    private splitLayoutManager: SplitLayoutManager | null = null;
    private boundsResponseListener: (event: Electron.IpcMainEvent, bounds: { x: number; y: number; width: number; height: number }) => void;
    private terminalVisibilityListener: () => void;
    private bannerVisibilityListener: () => void;
    private sidebarLayoutListener: () => void;
    private refreshBoundsListener: () => void;
    private focusListener: () => void;
    private showListener: () => void;
    private rendererInitializedListener: () => void;
    private onActiveToolChanged: ((activeToolId: string | null) => void) | null = null;
    private onToolLaunched: ((instanceId: string, tool: Tool) => void | Promise<void>) | null = null;
    private onOwnerDisposing: ((owner: { toolId: string; instanceId: string }) => Promise<void>) | null = null;
    private ownerDisposals = new Map<string, Promise<void>>();

    setOnOwnerDisposing(callback: (owner: { toolId: string; instanceId: string }) => Promise<void>): void {
        this.onOwnerDisposing = callback;
    }

    private async disposeToolOwner(instanceId: string): Promise<void> {
        const pending = this.ownerDisposals.get(instanceId);
        if (pending) return pending;
        const identity = this.loadedToolIdentities.get(instanceId);
        if (!identity) return;
        const disposal = Promise.resolve(this.onOwnerDisposing?.({ toolId: identity.toolId, instanceId }));
        this.ownerDisposals.set(instanceId, disposal);
        try {
            await disposal;
        } finally {
            this.ownerDisposals.delete(instanceId);
        }
    }

    private async drainToolOwners(): Promise<void> {
        await Promise.all([...this.loadedToolIdentities.keys()].map((instanceId) => this.disposeToolOwner(instanceId)));
    }

    constructor(
        mainWindow: BrowserWindow,
        browserviewProtocolManager: BrowserviewProtocolManager,
        connectionsManager: ConnectionsManager,
        settingsManager: SettingsManager,
        toolManager: ToolManager,
        terminalManager: TerminalManager,
        toolFilesystemAccessManager: ToolFileSystemAccessManager,
    ) {
        this.mainWindow = mainWindow;
        this.browserviewProtocolManager = browserviewProtocolManager;
        this.connectionsManager = connectionsManager;
        this.settingsManager = settingsManager;
        this.toolManager = toolManager;
        this.terminalManager = terminalManager;
        this.toolFilesystemAccessManager = toolFilesystemAccessManager;

        this.boundsResponseListener = (event, bounds) => {
            if (bounds && bounds.width > 0 && bounds.height > 0) {
                // getBoundingClientRect() returns CSS pixels. When the main window is
                // zoomed via setZoomLevel(), the CSS viewport shrinks so reported
                // values are smaller than the logical pixels that setBounds() needs.
                // Multiply by the current zoom factor to convert CSS px → logical px.
                const zoomFactor = this.mainWindow.webContents.getZoomFactor();
                this.applyToolViewBounds({
                    x: Math.round(bounds.x * zoomFactor),
                    y: Math.round(bounds.y * zoomFactor),
                    width: Math.round(bounds.width * zoomFactor),
                    height: Math.round(bounds.height * zoomFactor),
                });
            } else {
                this.boundsUpdatePending = false;
            }
        };

        this.refreshBoundsListener = () => this.scheduleBoundsUpdate();
        this.focusListener = () => {
            this.refreshBoundsListener();
            setTimeout(() => this.refreshBoundsListener(), 120);
        };
        this.showListener = () => {
            this.refreshBoundsListener();
            setTimeout(() => this.refreshBoundsListener(), 120);
        };
        this.terminalVisibilityListener = () => {
            this.scheduleBoundsUpdate();
        };
        this.bannerVisibilityListener = () => {
            this.scheduleBoundsUpdate();
        };
        this.sidebarLayoutListener = () => {
            this.scheduleBoundsUpdate();
            setTimeout(() => this.scheduleBoundsUpdate(), 140);
            setTimeout(() => this.scheduleBoundsUpdate(), 280);
        };
        this.rendererInitializedListener = () => {
            logInfo("[ToolWindowManager] Renderer initialized signal received – cleaning up stale tool views.");
            if (this.onOwnerDisposing)
                void this.drainToolOwners()
                    .then(() => this.closeAllToolViews())
                    .catch((error) => logError("[ToolWindowManager] Worker cleanup failed", error));
            else this.closeAllToolViews();
        };
        this.setupIpcHandlers();
    }

    /**
     * Remove IPC handlers to allow clean re-registration
     * This is called before setupIpcHandlers to prevent duplicate registration errors
     */
    private removeIpcHandlers(): void {
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.LAUNCH);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.LAUNCH_WITH_CONTEXT);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.SWITCH);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.CLOSE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.GET_ACTIVE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.GET_OPEN_TOOLS);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTION);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.HIDE_ALL);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.RETURN_INVOCATION_DATA);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.FIND_TOOLS_BY_CAPABILITY);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.PREVENT_CLOSE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.RELEASE_PREVENT_CLOSE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.GET_IMPERSONATION);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.SET_IMPERSONATION);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.RESET_IMPERSONATION);
    }

    /**
     * Setup IPC handlers for tool window management
     */
    private setupIpcHandlers(): void {
        // Remove existing handlers first to prevent duplicate registration errors
        // This is necessary on macOS where the app doesn't quit when windows are closed
        this.removeIpcHandlers();

        // Launch tool (create BrowserView and load tool)
        // Now accepts instanceId instead of toolId, plus connection IDs
        ipcMain.handle(
            TOOL_WINDOW_CHANNELS.LAUNCH,
            async (event, instanceId: string, tool: Tool, primaryConnectionId: string | null, secondaryConnectionId?: string | null, connectionIds?: ConnectionIds) => {
                return this.launchTool(instanceId, tool, primaryConnectionId, secondaryConnectionId, undefined, connectionIds);
            },
        );

        // Launch a tool with inter-tool context (called by a tool's preload bridge)
        // The caller passes its own instanceId, the target tool, connection IDs, and prefill data.
        // Returns a Promise that resolves when the callee calls returnInvocationData.
        ipcMain.handle(
            TOOL_WINDOW_CHANNELS.LAUNCH_WITH_CONTEXT,
            async (
                event,
                callerInstanceId: string,
                calleeInstanceId: string,
                tool: Tool,
                primaryConnectionId: string | null,
                secondaryConnectionId: string | null,
                prefillData: Record<string, unknown>,
                noReturn?: boolean,
                connectionIds?: ConnectionIds,
            ) => {
                if (this.getInstanceIdByWebContents(event.sender.id) !== callerInstanceId) {
                    throw new Error("Invocation caller does not match the sending tool instance");
                }

                return this.launchToolWithContext(callerInstanceId, calleeInstanceId, tool, primaryConnectionId, secondaryConnectionId, prefillData, noReturn, undefined, connectionIds);
            },
        );

        // Receive the connection IDs selected by the user via the multi-connection modal
        // (in response to an INVOCATION_PROMPT_CONNECTIONS push to the main renderer).
        ipcMain.handle(
            TOOL_WINDOW_CHANNELS.PROVIDE_INVOCATION_CONNECTIONS,
            async (_event, requestId: string, result: { connectionIds?: ConnectionIds; primaryConnectionId?: string | null; secondaryConnectionId?: string | null } | null) => {
                const prompt = this.pendingConnectionPrompts.get(requestId);
                if (!prompt) return;
                this.pendingConnectionPrompts.delete(requestId);
                if (result) {
                    prompt.resolve(result.connectionIds ?? legacyConnectionIds(result.primaryConnectionId, result.secondaryConnectionId));
                } else {
                    prompt.reject(new Error("Connection selection cancelled"));
                }
            },
        );

        // Handle data returned by a callee tool back to its caller.
        // calleeInstanceId is provided by callee tools calling returnData() directly.
        // When the banner's "Return to Caller" button is clicked, no calleeInstanceId is
        // passed — the main process falls back to the currently active tool (activeToolId).
        // The banner is only visible while its callee is the active tool (switchToTool hides
        // the banner whenever the active tool changes to a non-callee), so activeToolId is
        // always the correct callee when the Return button is clicked. A guard on
        // pendingInvocations defends against any residual race conditions.
        ipcMain.handle(TOOL_WINDOW_CHANNELS.RETURN_INVOCATION_DATA, async (event, calleeInstanceId: string | null, returnData: unknown) => {
            const effectiveCalleeId = calleeInstanceId ?? this.activeToolId;
            if (!effectiveCalleeId) {
                logWarn("[ToolWindowManager] RETURN_INVOCATION_DATA: no callee instance ID and no active tool");
                return;
            }
            if (!this.pendingInvocations.has(effectiveCalleeId)) {
                logWarn(`[ToolWindowManager] RETURN_INVOCATION_DATA: ${effectiveCalleeId} has no pending invocation — ignoring`);
                return;
            }
            return this.resolveInvocation(effectiveCalleeId, returnData);
        });

        // Switch to a different tool
        ipcMain.handle(TOOL_WINDOW_CHANNELS.SWITCH, async (event, instanceId: string) => {
            return this.switchToTool(instanceId);
        });

        // Close a tool
        ipcMain.handle(TOOL_WINDOW_CHANNELS.CLOSE, async (event, instanceId: string) => {
            return this.closeTool(instanceId);
        });
        ipcMain.handle(TOOL_WINDOW_CHANNELS.PREVENT_CLOSE, async (event) => {
            const instanceId = this.getInstanceIdByWebContents(event.sender.id);
            if (!instanceId) {
                return false;
            }

            this.preventCloseTools.add(instanceId);
            return true;
        });
        ipcMain.handle(TOOL_WINDOW_CHANNELS.RELEASE_PREVENT_CLOSE, async (event) => {
            const instanceId = this.getInstanceIdByWebContents(event.sender.id);
            if (!instanceId) {
                return false;
            }

            this.preventCloseTools.delete(instanceId);
            return true;
        });

        // Get active instance ID (activeToolId variable now stores instanceId values)
        ipcMain.handle(TOOL_WINDOW_CHANNELS.GET_ACTIVE, async () => {
            return this.activeToolId;
        });

        // Get all open tool IDs (now returns instanceIds)
        ipcMain.handle(TOOL_WINDOW_CHANNELS.GET_OPEN_TOOLS, async () => {
            return Array.from(this.toolViews.keys());
        });

        // Update tool connection
        ipcMain.handle(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTION, async (event, instanceId: string, primaryConnectionId: string | null, secondaryConnectionId?: string | null) => {
            return this.updateToolConnection(instanceId, primaryConnectionId, secondaryConnectionId);
        });
        ipcMain.handle(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTIONS, async (_event, instanceId: string, connectionIds: ConnectionIds) => this.updateToolConnections(instanceId, connectionIds));
        ipcMain.handle(TOOL_WINDOW_CHANNELS.GET_IMPERSONATION, (_event, instanceId: string, connectionTarget?: ConnectionTarget) => this.getImpersonation(instanceId, connectionTarget));
        ipcMain.handle(TOOL_WINDOW_CHANNELS.SET_IMPERSONATION, (_event, instanceId: string, user: DataverseUser, connectionTarget?: ConnectionTarget) =>
            this.setImpersonation(instanceId, user, connectionTarget),
        );
        ipcMain.handle(TOOL_WINDOW_CHANNELS.RESET_IMPERSONATION, (_event, instanceId: string, connectionTarget?: ConnectionTarget) => this.resetImpersonation(instanceId, connectionTarget));

        // Hide all tool windows (used when showing tool detail tabs)
        ipcMain.handle(TOOL_WINDOW_CHANNELS.HIDE_ALL, async () => {
            this.mainWindow.setBrowserView(null);
            this.activeToolId = null;
            this.invokeActiveToolChangedCallback();
            this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false });
            return true;
        });

        // Find installed tools that declare a given capability tag
        ipcMain.handle(TOOL_WINDOW_CHANNELS.FIND_TOOLS_BY_CAPABILITY, async (_event, tag: string) => {
            const allTools = this.toolManager.getAllTools();
            return allTools.filter((t) => Array.isArray(t.capabilities) && t.capabilities.includes(tag));
        });

        // Restore renderer-provided bounds flow
        ipcMain.on("get-tool-panel-bounds-response", this.boundsResponseListener);

        // Handle renderer re-initialization (e.g. after Cmd+Shift+R reload).
        // When the renderer sends this signal it is starting fresh, so any stale
        // BrowserViews from the previous session must be destroyed before new ones
        // are created by the incoming session restore.
        ipcMain.on(TOOL_WINDOW_CHANNELS.RENDERER_INITIALIZED, this.rendererInitializedListener);

        // Update tool window bounds on common window state changes
        this.mainWindow.on("resize", this.refreshBoundsListener);
        this.mainWindow.on("move", this.refreshBoundsListener);
        this.mainWindow.on("maximize", this.refreshBoundsListener);
        this.mainWindow.on("unmaximize", this.refreshBoundsListener);
        this.mainWindow.on("enter-full-screen", this.refreshBoundsListener);
        this.mainWindow.on("leave-full-screen", this.refreshBoundsListener);
        // macOS app switching restores correct render; emulate by refreshing on focus/show
        this.mainWindow.on("focus", this.focusListener);
        this.mainWindow.on("show", this.showListener);

        // Handle terminal panel visibility changes
        // When terminal is shown/hidden, we need to adjust BrowserView bounds
        ipcMain.on("terminal-visibility-changed", this.terminalVisibilityListener);
        ipcMain.on("invocation-banner-visibility-changed", this.bannerVisibilityListener);
        ipcMain.on("impersonation-banner-visibility-changed", this.bannerVisibilityListener);
        ipcMain.on("sidebar-layout-changed", this.sidebarLayoutListener);

        // Periodic frame scheduling helper
        // Ensures multiple rapid events coalesce into one bounds request per frame
    }

    /**
     * Launch a tool in a new BrowserView
     * Now uses instanceId instead of toolId to support multiple instances
     * @param instanceId Unique instance identifier (format: toolId-timestamp-random)
     * @param tool Tool configuration
     * @param primaryConnectionId Primary connection ID for this instance (passed from frontend)
     * @param secondaryConnectionId Secondary connection ID for multi-connection tools (optional)
     */
    async launchTool(
        instanceId: string,
        tool: Tool,
        primaryConnectionId: string | null,
        secondaryConnectionId: string | null = null,
        prefillData?: Record<string, unknown>,
        connectionIds?: ConnectionIds,
    ): Promise<boolean> {
        let launchingView: BrowserView | null = null;
        try {
            const connectionSlots = resolveConnectionRequirements(tool.features);
            const aliasIds = legacyConnectionIds(primaryConnectionId, secondaryConnectionId);
            const requestedIds = connectionIds ?? (connectionSlots.explicit && aliasIds.slice(connectionSlots.max).some(Boolean) ? aliasIds : aliasIds.slice(0, connectionSlots.max));
            const resolvedConnectionIds = this.validateConnectionCompatibility(connectionSlots.explicit ? requestedIds : requestedIds.slice(0, connectionSlots.max), tool.features);
            primaryConnectionId = resolvedConnectionIds[0] ?? null;
            secondaryConnectionId = resolvedConnectionIds[1] ?? null;
            addConnectionSlotsBreadcrumb(connectionSlots.min, connectionSlots.max, resolvedConnectionIds.filter(Boolean).length);
            logInfo("[ToolWindowManager] Tool launch started", {
                instanceId,
                toolId: tool.id,
                hasPrimaryConnection: primaryConnectionId !== null,
                hasSecondaryConnection: secondaryConnectionId !== null,
                hasPrefillData: prefillData !== undefined && Object.keys(prefillData).length > 0,
            });

            // Extract actual toolId from instanceId (format: toolId-timestamp-random)
            const toolId = instanceId.split("-").slice(0, -2).join("-");

            // Check if this specific instance is already open (shouldn't happen, but safety check)
            if (this.toolViews.has(instanceId)) {
                await this.switchToTool(instanceId);
                return true;
            }

            const sourcePath = this.browserviewProtocolManager.getToolBaseDirectory(tool);
            const loadedIdentity: LoadedToolIdentity = Object.freeze({
                toolId: tool.id,
                toolName: tool.name,
                toolVersion: tool.version,
                sourcePath: sourcePath ? path.resolve(sourcePath) : null,
            });

            // Create BrowserView for the tool
            const toolView = new BrowserView({
                webPreferences: {
                    preload: path.join(__dirname, "toolPreloadBridge.js"),
                    contextIsolation: true,
                    nodeIntegration: false,
                    // Disable Electron sandbox for this BrowserView preload so CommonJS require works.
                    // If stronger isolation is needed later, switch to bundling preload without runtime require.
                    sandbox: false,
                    // Disable web security to bypass CORS for external API calls
                    // CSP is still enforced via meta tags in tool HTML
                    webSecurity: false,
                    // Allow tools to load external resources
                    allowRunningInsecureContent: false,
                },
            });
            launchingView = toolView;
            this.toolViews.set(instanceId, toolView);
            this.loadedToolIdentities.set(instanceId, loadedIdentity);
            this.toolInstanceNames.set(instanceId, tool.name);
            this.toolConnectionFeatures.set(instanceId, tool.features);
            this.toolConnectionInfo.set(instanceId, {
                connectionIds: resolvedConnectionIds,
                impersonatedUsers: resolvedConnectionIds.map(() => null),
            });
            toolView.webContents.on("destroyed", async () => {
                if (this.toolViews.get(instanceId) !== toolView) return;
                const cleanup = this.disposeToolOwner(instanceId);
                this.finalizeToolClose(instanceId, toolView);
                try {
                    await cleanup;
                } catch (error) {
                    logError("[ToolWindowManager] Worker cleanup failed", error);
                }
            });

            toolView.webContents.on("render-process-gone", async () => {
                await this.closeTool(instanceId, { force: true });
            });
            let initialNavigationStarted = false;
            toolView.webContents.on("did-start-navigation", async (_event, _url, isInPlace, isMainFrame) => {
                if (isInPlace || !isMainFrame) return;
                if (!initialNavigationStarted) {
                    initialNavigationStarted = true;
                    return;
                }
                const cleanup = this.disposeToolOwner(instanceId);
                this.loadedToolIdentities.delete(instanceId);
                try {
                    await cleanup;
                } catch (error) {
                    logError("[ToolWindowManager] Worker navigation cleanup failed", error);
                }
            });
            toolView.webContents.on("will-redirect", async (event, _url, _isInPlace, isMainFrame) => {
                if (!isMainFrame || !this.onOwnerDisposing) return;
                event.preventDefault();
                const cleanup = this.disposeToolOwner(instanceId);
                this.loadedToolIdentities.delete(instanceId);
                try {
                    await cleanup;
                } catch (error) {
                    logError("[ToolWindowManager] Worker redirect cleanup failed", error);
                }
            });

            // Get tool URL from custom protocol using the base toolId
            const toolUrl = this.browserviewProtocolManager.buildToolUrl(toolId);
            logInfo(`[ToolWindowManager] Loading tool from: ${toolUrl}`);

            // Register event handlers BEFORE loading the tool URL so they are active
            // from the very first navigation onward.

            // Intercept mailto: navigation attempts from the tool.
            // Electron BrowserViews do not open mailto: links automatically; we must handle them here.
            // Only open the link if the user has previously granted mailto consent for this tool.
            toolView.webContents.on("will-navigate", (event, url) => {
                if (url.length >= 7 && url.slice(0, 7).toLowerCase() === "mailto:") {
                    event.preventDefault();
                    if (this.toolHasMailtoConsent(toolId)) {
                        this.openMailtoLink(url);
                    } else {
                        logWarn("[ToolWindowManager] Blocked mailto: navigation — tool has no mailto consent", { toolId });
                    }
                } else if (this.onOwnerDisposing) {
                    event.preventDefault();
                    void this.disposeToolOwner(instanceId)
                        .then(async () => {
                            this.loadedToolIdentities.delete(instanceId);
                            if (!toolView.webContents.isDestroyed()) await toolView.webContents.loadURL(url);
                        })
                        .catch((error) => logError("[ToolWindowManager] Worker navigation cleanup failed", error));
                }
            });

            // Deny all new-window requests from tools.
            // Handle mailto: links with a consent check (similar to the will-navigate handler above,
            // but for window.open() calls rather than anchor-tag navigation).
            toolView.webContents.setWindowOpenHandler(({ url }) => {
                if (url.length >= 7 && url.slice(0, 7).toLowerCase() === "mailto:") {
                    if (this.toolHasMailtoConsent(toolId)) {
                        this.openMailtoLink(url);
                    } else {
                        logWarn("[ToolWindowManager] Blocked mailto: window.open — tool has no mailto consent", { toolId });
                    }
                }
                return { action: "deny" };
            });

            // Load the tool
            await toolView.webContents.loadURL(toolUrl);
            if (toolView.webContents.isDestroyed() || this.toolViews.get(instanceId) !== toolView) {
                throw new Error("Tool instance closed while loading");
            }

            // Apply current zoom level so the new tool matches the main window zoom
            toolView.webContents.setZoomLevel(this.mainWindow.webContents.getZoomLevel());

            // Get connection information for this tool instance
            // Connections are passed from frontend (per-instance), not retrieved from settings
            let connectionUrl: string | null = null;
            let secondaryConnectionUrl: string | null = null;
            const connectionUrls: Array<string | null> = resolvedConnectionIds.map(() => null);
            const connectionDetails: Array<LastUsedToolConnectionInfo | null> = resolvedConnectionIds.map(() => null);

            let primaryConnectionDetails: LastUsedToolConnectionInfo | undefined;
            let secondaryConnectionDetails: LastUsedToolConnectionInfo | undefined;

            for (const [index, connectionId] of resolvedConnectionIds.entries()) {
                if (!connectionId) continue;
                const connection = this.connectionsManager.getConnectionById(connectionId);
                const details: LastUsedToolConnectionInfo = connection ? { id: connection.id, name: connection.name, environment: connection.environment, url: connection.url } : { id: connectionId };
                connectionDetails[index] = details;
                if (connection) connectionUrls[index] = connection.url;
                if (index === 0) {
                    primaryConnectionDetails = details;
                    connectionUrl = connection?.url ?? null;
                } else if (index === 1) {
                    secondaryConnectionDetails = details;
                    secondaryConnectionUrl = connection?.url ?? null;
                }
            }

            // Send tool context immediately (don't wait for did-finish-load)
            // The preload script will receive this before the tool code runs
            const pending = this.pendingInvocations.get(instanceId);
            const toolContext = {
                toolId: tool.id,
                instanceId,
                toolName: tool.name,
                version: tool.version,
                connectionUrl: connectionUrl,
                connectionId: primaryConnectionId,
                secondaryConnectionUrl: secondaryConnectionUrl,
                secondaryConnectionId: secondaryConnectionId,
                connectionIds: resolvedConnectionIds,
                connectionUrls,
                // Inter-tool launch context (only present when launched by another tool)
                ...(pending
                    ? {
                          callerInstanceId: pending.callerInstanceId,
                          prefillData: pending.prefillData,
                          invocationContext: pending.invocationContext,
                      }
                    : {}),
                ...(prefillData && !pending ? { prefillData } : {}),
            };
            toolView.webContents.send("toolbox:context", toolContext);
            logInfo(`[ToolWindowManager] Sent tool context for ${instanceId} with connection: ${connectionUrl ? "yes" : "no"}, secondary: ${secondaryConnectionUrl ? "yes" : "no"}`);

            // Show this tool instance
            await this.switchToTool(instanceId);

            // Track tool usage for analytics (async, don't wait for completion)
            this.toolManager.trackToolUsage(toolId).catch((error) => {
                logError("[ToolWindowManager] Failed to track tool usage asynchronously", error);
            });

            // Add to recently used tools list
            this.settingsManager.addLastUsedTool({
                toolId,
                connections: connectionDetails,
                primaryConnection: primaryConnectionDetails,
                secondaryConnection: secondaryConnectionDetails,
            });

            if (this.onToolLaunched) {
                void Promise.resolve(this.onToolLaunched(instanceId, tool)).catch((error) => {
                    logError("[ToolWindowManager] Tool launch callback failed", error);
                });
            }

            logInfo(`[ToolWindowManager] Tool instance launched successfully: ${instanceId}`);
            return true;
        } catch (error) {
            if (launchingView && this.toolViews.get(instanceId) === launchingView) {
                await this.closeTool(instanceId, { force: true });
            }
            logError(`[ToolWindowManager] Error launching tool instance ${instanceId}`, error);
            captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: {
                    operation: "launchTool",
                    tool_id: tool.id,
                },
                extra: {
                    instanceId,
                    hasPrimaryConnection: primaryConnectionId !== null,
                    hasSecondaryConnection: secondaryConnectionId !== null,
                    hasPrefillData: prefillData !== undefined && Object.keys(prefillData).length > 0,
                },
            });

            return false;
        }
    }

    /**
     * Launch a tool with inter-tool invocation context.
     *
     * Called when Tool A wants to launch Tool B with prefill data and (optionally) receive
     * a return value when Tool B calls returnInvocationData().
     *
     * One-at-a-time enforcement: rejects if the caller already has an active callee.
     * FXS connection auto-inheritance: when primaryConnectionId is null, the caller's
     * active FXS connection is inherited automatically.
     * Multi-connection: when the callee tool requires a secondary connection that was not
     * provided, the user is prompted via the PPTB renderer before the tool is launched.
     *
     * @param callerInstanceId The instanceId of the tool initiating the launch
     * @param calleeInstanceId The instanceId to use for the new tool window
     * @param tool The tool manifest to launch
     * @param primaryConnectionId Primary connection for the callee (null = auto-inherit from caller)
     * @param secondaryConnectionId Secondary connection for the callee (optional)
     * @param prefillData Arbitrary data to pre-populate the callee's state
     * @param noReturn When true, the caller does not expect return data; banner is suppressed for the callee
     * @returns A Promise that resolves with the data returned by the callee, or null if the callee closes without returning data
     */
    async launchToolWithContext(
        callerInstanceId: string,
        calleeInstanceId: string,
        tool: Tool,
        primaryConnectionId: string | null,
        secondaryConnectionId: string | null,
        prefillData: Record<string, unknown>,
        noReturn?: boolean,
        invocationContext?: InvocationContextMetadata,
        connectionIds?: ConnectionIds,
    ): Promise<unknown> {
        const invocationLogContext = {
            callerInstanceId,
            calleeInstanceId,
            targetToolId: tool.id,
            mode: noReturn ? "one-way" : "two-way",
            source: invocationContext?.source ?? "tool",
            correlationId: invocationContext?.correlationId,
            hasPrimaryConnectionOverride: primaryConnectionId !== null,
            hasSecondaryConnectionOverride: secondaryConnectionId !== null,
            hasPrefillData: Object.keys(prefillData).length > 0,
        };

        logInfo("[ToolWindowManager] Inter-tool invocation requested", invocationLogContext);

        // One-at-a-time enforcement
        if (this.activeCallees.has(callerInstanceId)) {
            const error = new Error("A callee invocation is already in progress");
            logError("[ToolWindowManager] Inter-tool invocation rejected", { ...invocationLogContext, error: error.message });
            captureException(error, {
                tags: { operation: "launchToolWithContext", tool_id: tool.id, failure_stage: "validation" },
                extra: invocationLogContext,
            });
            throw error;
        }

        // Use caller's primary connection when none is specified
        const inheritedConnectionIds = this.toolConnectionInfo.get(callerInstanceId)?.connectionIds ?? [];
        let effectiveConnectionIds = connectionIds ? [...connectionIds] : [...inheritedConnectionIds];
        while (effectiveConnectionIds.length < 2) effectiveConnectionIds.push(null);
        effectiveConnectionIds[0] = primaryConnectionId ?? effectiveConnectionIds[0] ?? null;
        effectiveConnectionIds[1] = secondaryConnectionId ?? effectiveConnectionIds[1] ?? null;
        const connectionSlots = resolveConnectionRequirements(tool.features);
        // Inheritance may include more slots than the callee declares. Explicit overrides may not.
        if (connectionSlots.explicit && ((connectionIds && connectionIds.length > connectionSlots.max) || (connectionSlots.max < 2 && secondaryConnectionId))) {
            throw new Error(`Tool accepts at most ${connectionSlots.max} connection slots.`);
        }
        effectiveConnectionIds = this.validateConnectionCompatibility(effectiveConnectionIds.slice(0, connectionSlots.max), tool.features, false);
        while (effectiveConnectionIds.length < connectionSlots.min) effectiveConnectionIds.push(null);
        const missingRequiredSlots = connectionSlots.slots.some((slot, index) => slot.required && !effectiveConnectionIds[index]);
        const hasInheritedConnection = effectiveConnectionIds.slice(0, connectionSlots.max).some(Boolean);

        if (connectionSlots.max > 0 && (missingRequiredSlots || (!connectionSlots.explicit && !hasInheritedConnection))) {
            const requestId = `invocation-conn-${callerInstanceId}-${Date.now()}`;
            try {
                logInfo("[ToolWindowManager] Inter-tool invocation awaiting connection selection", invocationLogContext);
                effectiveConnectionIds = await this.promptForInvocationConnections(requestId, tool.name, connectionSlots.min, connectionSlots.max, effectiveConnectionIds, tool.features);
            } catch (err) {
                const error = new Error(`Connection selection cancelled: ${err instanceof Error ? err.message : String(err)}`);
                logError("[ToolWindowManager] Inter-tool invocation connection selection failed", { ...invocationLogContext, error: error.message });
                captureException(error, {
                    tags: { operation: "launchToolWithContext", tool_id: tool.id, failure_stage: "connection_selection" },
                    extra: invocationLogContext,
                });
                throw error;
            }
        }

        effectiveConnectionIds = this.validateConnectionCompatibility(effectiveConnectionIds, tool.features);

        return new Promise((resolve, reject) => {
            this.pendingInvocations.set(calleeInstanceId, {
                callerInstanceId,
                prefillData,
                resolve,
                reject,
                resolved: false,
                noReturn: noReturn ?? false,
                invocationContext,
            });
            this.activeCallees.set(callerInstanceId, calleeInstanceId);
            logInfo("[ToolWindowManager] Inter-tool invocation launching target", {
                ...invocationLogContext,
                resolvedSlotCount: connectionSlots.max,
                filledSlotCount: effectiveConnectionIds.filter(Boolean).length,
            });

            this.launchTool(calleeInstanceId, tool, effectiveConnectionIds[0] ?? null, effectiveConnectionIds[1] ?? null, prefillData, effectiveConnectionIds)
                .then((launched) => {
                    if (!launched) {
                        this.pendingInvocations.delete(calleeInstanceId);
                        this.activeCallees.delete(callerInstanceId);
                        const error = new Error(`Failed to launch tool instance ${calleeInstanceId}`);
                        logError("[ToolWindowManager] Inter-tool invocation target launch failed", { ...invocationLogContext, error: error.message });
                        reject(error);
                        return;
                    }
                    logInfo("[ToolWindowManager] Inter-tool invocation target launched", invocationLogContext);
                    // Notify the renderer to create a tab for the callee so it appears as a
                    // separate instance (its own tab) rather than replacing the caller's view.
                    this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.CALLEE_TOOL_OPENED, {
                        calleeInstanceId,
                        callerInstanceId,
                        tool,
                        primaryConnectionId: effectiveConnectionIds[0] ?? null,
                        secondaryConnectionId: effectiveConnectionIds[1] ?? null,
                        connectionIds: effectiveConnectionIds,
                    });
                })
                .catch((error) => {
                    this.pendingInvocations.delete(calleeInstanceId);
                    this.activeCallees.delete(callerInstanceId);
                    const launchError = error instanceof Error ? error : new Error(String(error));
                    logError("[ToolWindowManager] Inter-tool invocation target launch rejected", { ...invocationLogContext, error: launchError.message });
                    captureException(launchError, {
                        tags: { operation: "launchToolWithContext", tool_id: tool.id, failure_stage: "target_launch" },
                        extra: invocationLogContext,
                    });
                    reject(launchError);
                });
        });
    }

    /**
     * Ask the main renderer to show the multi-connection selector for an invoked callee tool.
     *
     * Returns a Promise that resolves with the selected connection IDs once the user confirms,
     * or rejects if the user cancels the dialog.
     */
    private promptForInvocationConnections(
        requestId: string,
        toolName: string,
        minConnections: number,
        maxConnections: number,
        inheritedConnectionIds: ConnectionIds,
        features?: ToolFeatures,
    ): Promise<ConnectionIds> {
        return new Promise((resolve, reject) => {
            this.pendingConnectionPrompts.set(requestId, { resolve, reject });
            this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_PROMPT_CONNECTIONS, {
                requestId,
                toolName,
                minConnections,
                maxConnections,
                inheritedConnectionIds,
                features,
            });
        });
    }

    /**
     * Called by the callee tool's preload bridge when it is ready to return data to its caller.
     *
     * Resolves the pending Promise created in launchToolWithContext and notifies the
     * caller tool via IPC so it can continue its workflow. After delivering the result,
     * the callee window is automatically closed.
     *
     * Accepts null as a valid payload (banner early-return path).
     *
     * @param calleeInstanceId The instanceId of the tool returning data
     * @param returnData The data to hand back to the caller (null for early-return via banner)
     */
    resolveInvocation(calleeInstanceId: string, returnData: unknown): void {
        const pending = this.pendingInvocations.get(calleeInstanceId);
        if (!pending) {
            logWarn(`[ToolWindowManager] resolveInvocation: no pending invocation for ${calleeInstanceId}`);
            return;
        }

        if (pending.resolved) {
            logWarn(`[ToolWindowManager] resolveInvocation: already resolved for ${calleeInstanceId}`);
            return;
        }

        pending.resolved = true;
        this.pendingInvocations.delete(calleeInstanceId);
        this.activeCallees.delete(pending.callerInstanceId);

        // Notify the caller tool (if it is still open) via an IPC push
        const callerView = this.toolViews.get(pending.callerInstanceId);
        if (callerView && !callerView.webContents.isDestroyed()) {
            callerView.webContents.send("toolbox:invocation-result", {
                calleeInstanceId,
                returnData,
            });
        }

        // Resolve the JS Promise held by launchToolWithContext
        pending.resolve(returnData);

        // Auto-close the callee window now that the result has been delivered.
        // After the BrowserView is destroyed, notify the renderer to remove the callee
        // tab and switch back to the caller.
        const callerInstanceId = pending.callerInstanceId;
        this.closeTool(calleeInstanceId)
            .then(() => {
                this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.CALLEE_TOOL_CLOSED, {
                    calleeInstanceId,
                    callerInstanceId,
                });
            })
            .catch((err) => {
                logWarn(`[ToolWindowManager] Auto-close of callee ${calleeInstanceId} failed`, err);
            });
    }

    async switchToTool(instanceId: string): Promise<boolean> {
        try {
            const toolView = this.toolViews.get(instanceId);
            if (!toolView) {
                logError(`[ToolWindowManager] Tool instance not found: ${instanceId}`);
                return false;
            }

            // ── Split-mode handling ───────────────────────────────────────────────────
            // When split is active, all tool switches are handled here regardless of
            // whether the instance is already in a pane or is a brand-new tool.
            if (this.splitLayoutManager?.isActive) {
                const pane = this.splitLayoutManager.getPaneForInstance(instanceId);
                if (pane) {
                    // Already in a pane — make it the visible (active) tool for that pane
                    this.splitLayoutManager.setActiveInPane(pane, instanceId);
                } else {
                    // New tool not yet in any pane — route to the focused pane
                    this.splitLayoutManager.addToolToFocusedPane(instanceId);
                }

                this.activeToolId = instanceId;
                this.invokeActiveToolChangedCallback();

                const invocationEntryS = this.pendingInvocations.get(instanceId);
                if (invocationEntryS) {
                    const callerToolNameS = this.toolInstanceNames.get(invocationEntryS.callerInstanceId) ?? "Caller";
                    if (invocationEntryS.noReturn) {
                        this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false });
                    } else {
                        this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: true, callerToolName: callerToolNameS });
                    }
                } else {
                    this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false });
                }

                logInfo(`[ToolWindowManager] Split mode: ${pane ? "active in " + pane + " pane" : "added to focused pane"} → ${instanceId}`);
                this.scheduleBoundsUpdate();
                return true;
            }

            // Hide current tool if any
            if (this.activeToolId && this.activeToolId !== instanceId) {
                const currentView = this.toolViews.get(this.activeToolId);
                if (currentView && this.mainWindow.getBrowserView() === currentView) {
                    // Don't remove, just hide by setting another view
                }
            }

            // Show the new tool instance
            this.mainWindow.setBrowserView(toolView);
            // Enable auto-resize for robust behavior on window changes
            try {
                (toolView as any).setAutoResize?.({ width: true, height: true });
            } catch (err) {
                logWarn(`[ToolWindowManager] Error enabling auto-resize for tool view ${instanceId}`, err);
            }
            this.activeToolId = instanceId;
            this.invokeActiveToolChangedCallback();

            // Push banner state to the renderer: show the "Return to [CallerToolName]" banner
            // if this tool was launched by another tool, otherwise hide it.
            const invocationEntry = this.pendingInvocations.get(instanceId);
            if (invocationEntry) {
                const callerToolName = this.toolInstanceNames.get(invocationEntry.callerInstanceId) ?? "Caller";
                // noReturn invocations do not show a banner — the caller does not expect data back
                if (invocationEntry.noReturn) {
                    this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false });
                } else {
                    this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, {
                        visible: true,
                        callerToolName,
                    });
                }
            } else {
                this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false });
            }

            logInfo(`[ToolWindowManager] Switched to tool instance: ${instanceId}, requesting bounds...`);

            // Request bounds update from renderer
            this.scheduleBoundsUpdate();

            return true;
        } catch (error) {
            logError(`[ToolWindowManager] Error switching to tool instance ${instanceId}`, error);
            return false;
        }
    }

    /**
     * Close a tool (destroy its BrowserView)
     * @param instanceId The instance identifier to close
     */
    async closeTool(instanceId: string, options?: { force?: boolean }): Promise<boolean> {
        try {
            const toolView = this.toolViews.get(instanceId);
            if (!toolView) {
                return false;
            }

            if (!options?.force && this.preventCloseTools.has(instanceId)) {
                const toolName = this.toolInstanceNames.get(instanceId) ?? "this tool";
                const response = dialog.showMessageBoxSync(this.mainWindow, {
                    type: "warning",
                    title: "Tool closure blocked",
                    message: `${toolName} is preventing closure.`,
                    detail: "This tool needs to complete an operation. Are you sure you want to close it?",
                    buttons: ["Cancel", "Ignore && Close"],
                    normalizeAccessKeys: true,
                    defaultId: 0,
                    cancelId: 0,
                    noLink: true,
                });
                if (response !== 1) {
                    return false;
                }
            }

            await this.disposeToolOwner(instanceId);
            this.finalizeToolClose(instanceId, toolView);
            return true;
        } catch (error) {
            logError(`[ToolWindowManager] Error closing tool instance ${instanceId}`, error);

            return false;
        }
    }

    private finalizeToolClose(instanceId: string, toolView: BrowserView): void {
        if (this.toolViews.get(instanceId) !== toolView) return;
        this.toolViews.delete(instanceId);
        this.loadedToolIdentities.delete(instanceId);
        this.toolConnectionInfo.delete(instanceId);
        this.toolConnectionFeatures.delete(instanceId);
        this.toolInstanceNames.delete(instanceId);
        this.preventCloseTools.delete(instanceId);
        const runCleanup = (action: () => void): void => {
            try {
                action();
            } catch (error) {
                logError(`[ToolWindowManager] Tool closure cleanup failed: ${instanceId}`, error);
            }
        };
        if (this.activeToolId === instanceId) {
            this.activeToolId = null;
            runCleanup(() => this.mainWindow.setBrowserView(null));
            runCleanup(() => this.invokeActiveToolChangedCallback());
        }
        runCleanup(() => this.mainWindow.removeBrowserView(toolView));
        for (const [calleeInstanceId, pending] of this.pendingInvocations) {
            if (calleeInstanceId !== instanceId && pending.callerInstanceId !== instanceId) continue;
            this.pendingInvocations.delete(calleeInstanceId);
            this.activeCallees.delete(pending.callerInstanceId);
            if (!pending.resolved) {
                pending.resolved = true;
                pending.resolve(null);
                const callerView = this.toolViews.get(pending.callerInstanceId);
                if (callerView && !callerView.webContents.isDestroyed()) {
                    runCleanup(() => callerView.webContents.send("toolbox:invocation-result", { calleeInstanceId, returnData: null }));
                }
            }
        }
        this.activeCallees.delete(instanceId);
        if (this.activeToolId === null) {
            runCleanup(() => this.mainWindow.webContents.send(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, { visible: false }));
        }
        runCleanup(() => this.terminalManager.closeToolInstanceTerminals(instanceId));
        runCleanup(() => this.toolFilesystemAccessManager.revokeAllAccess(instanceId));
        runCleanup(() => this.splitLayoutManager?.handleToolClosed(instanceId));
        if (!toolView.webContents.isDestroyed()) {
            runCleanup(() => {
                // @ts-expect-error - destroy method exists but might not be in types
                toolView.webContents.destroy();
            });
        }
        logInfo(`[ToolWindowManager] Tool instance closed: ${instanceId}`);
    }

    /**
     * Get the primary connectionId for a tool instance by its WebContents
     * This is used by IPC handlers to determine which connection to use
     * @param webContentsId The ID of the WebContents making the request
     * @returns The connectionId or null if not found
     */
    getConnectionIdByWebContents(webContentsId: number, connectionTarget: ConnectionTarget = "primary"): string | null {
        const targetIndex = normalizeConnectionTarget(connectionTarget);
        // Find the instance that owns this WebContents
        for (const [instanceId, toolView] of this.toolViews.entries()) {
            if (toolView.webContents.id === webContentsId) {
                const connectionInfo = this.toolConnectionInfo.get(instanceId);
                return connectionInfo?.connectionIds[targetIndex] ?? null;
            }
        }
        return null;
    }

    /**
     * Identity of the tool instance currently assigned this connection, for connection providers
     * that want to log or restrict access per tool. If several open tool instances share the
     * connection, the first match is returned; callers should treat this as best-effort.
     */
    getProviderToolContextByConnectionId(connectionId: string): ProviderAuthenticateToolContext | null {
        for (const [instanceId, connectionInfo] of this.toolConnectionInfo.entries()) {
            if (!connectionInfo.connectionIds.includes(connectionId)) continue;
            const identity = this.loadedToolIdentities.get(instanceId);
            if (!identity) continue;
            return { toolId: identity.toolId, toolName: identity.toolName, toolVersion: identity.toolVersion, instanceId };
        }
        return null;
    }

    getConnectionDeletionBlocker(connectionId: string): string | null {
        const usingToolNames = Array.from(this.toolConnectionInfo.entries())
            .filter(([, connectionInfo]) => connectionInfo.connectionIds.includes(connectionId))
            .map(([instanceId]) => this.toolInstanceNames.get(instanceId) ?? instanceId);
        const uniqueToolNames = Array.from(new Set(usingToolNames));
        if (uniqueToolNames.length === 0) return null;
        return `Cannot delete this connection because it is assigned to open tools: ${uniqueToolNames.join(", ")}. Close those tools or remove the connection from them first.`;
    }

    async removeUnavailableConnections(connectionIds: ReadonlySet<string>): Promise<void> {
        for (const [instanceId, info] of this.toolConnectionInfo.entries()) {
            if (!info.connectionIds.some((id) => id !== null && connectionIds.has(id))) continue;
            this.applyToolConnections(
                instanceId,
                info.connectionIds.map((id) => (id && connectionIds.has(id) ? null : id)),
            );
        }
    }

    async removeExtensionConnections(extensionId: string): Promise<void> {
        const prefix = `ext:${extensionId}/`;
        const ids = new Set<string>();
        for (const info of this.toolConnectionInfo.values()) {
            for (const id of info.connectionIds) {
                if (id?.startsWith(prefix)) ids.add(id);
            }
        }
        await this.removeUnavailableConnections(ids);
    }

    getImpersonatedUserByWebContents(webContentsId: number, connectionTarget: ConnectionTarget = "primary"): DataverseUser | null {
        const targetIndex = normalizeConnectionTarget(connectionTarget);
        for (const [instanceId, toolView] of this.toolViews.entries()) {
            if (toolView.webContents.id === webContentsId) return this.toolConnectionInfo.get(instanceId)?.impersonatedUsers[targetIndex] ?? null;
        }
        return null;
    }

    getImpersonation(instanceId: string, connectionTarget: ConnectionTarget = "primary"): { user: DataverseUser | null } {
        const targetIndex = normalizeConnectionTarget(connectionTarget);
        return { user: this.toolConnectionInfo.get(instanceId)?.impersonatedUsers[targetIndex] ?? null };
    }

    getPrimaryConnectionIdByInstance(instanceId: string): string | null {
        return this.toolConnectionInfo.get(instanceId)?.connectionIds[0] ?? null;
    }

    setImpersonation(instanceId: string, user: DataverseUser, connectionTarget: ConnectionTarget = "primary"): void {
        const info = this.toolConnectionInfo.get(instanceId);
        const targetIndex = normalizeConnectionTarget(connectionTarget);
        const connectionId = info?.connectionIds[targetIndex];
        if (!info || !connectionId) throw new Error(`The tool has no ${connectionTarget} connection.`);
        const connection = this.connectionsManager.getConnectionById(connectionId);
        if (!connection) throw new Error("Connection not found.");
        assertDataverseConnection(connection);
        if (!user || !user.azureactivedirectoryobjectid || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(user.azureactivedirectoryobjectid))
            throw new Error("Selected Dataverse user has no valid Azure AD object ID.");
        info.impersonatedUsers[targetIndex] = user;
    }

    resetImpersonation(instanceId: string, connectionTarget: ConnectionTarget = "primary"): void {
        const info = this.toolConnectionInfo.get(instanceId);
        if (info) info.impersonatedUsers[normalizeConnectionTarget(connectionTarget)] = null;
    }

    /**
     * Get the secondary connectionId for a tool instance by its WebContents
     * This is used by multi-connection tools
     * @param webContentsId The ID of the WebContents making the request
     * @returns The secondary connectionId or null if not found
     */
    getSecondaryConnectionIdByWebContents(webContentsId: number): string | null {
        return this.getConnectionIdByWebContents(webContentsId, "secondary");
    }

    /**
     * Get the instanceId for a tool instance by its WebContents
     * This is used for per-instance operations like filesystem access control
     * @param webContentsId The ID of the WebContents making the request
     * @returns The instanceId or null if no live tool owns the sender
     */
    getInstanceIdByWebContents(webContentsId: number): string | null {
        // Find the instance that owns this WebContents
        for (const [instanceId, toolView] of this.toolViews.entries()) {
            if (toolView.webContents.id === webContentsId && !toolView.webContents.isDestroyed()) {
                return instanceId;
            }
        }
        return null;
    }

    /**
     * Get the toolId for a tool instance by its WebContents
     * This is used for tool-scoped operations
     * @param webContentsId The ID of the WebContents making the request
     * @returns The toolId or null if not found (null means it's from main window, not a tool)
     */
    getToolIdByWebContents(webContentsId: number): string | null {
        const instanceId = this.getInstanceIdByWebContents(webContentsId);
        if (!instanceId) {
            return null;
        }
        // Extract toolId from instanceId (format: toolId-timestamp-random)
        return instanceId.split("-").slice(0, -2).join("-");
    }

    getToolIdentityByWebContents(webContentsId: number): { toolId: string; toolName: string } | null {
        const instanceId = this.getInstanceIdByWebContents(webContentsId);
        if (!instanceId) return null;
        return {
            toolId: instanceId.split("-").slice(0, -2).join("-"),
            toolName: this.toolInstanceNames.get(instanceId) ?? "Unknown tool",
        };
    }

    getLoadedToolIdentityByWebContents(webContentsId: number): LoadedToolIdentity | null {
        const instanceId = this.getInstanceIdByWebContents(webContentsId);
        if (!instanceId || this.toolViews.get(instanceId)?.webContents.isDestroyed()) return null;
        return this.loadedToolIdentities.get(instanceId) ?? null;
    }

    /**
     * Check whether a tool has been granted mailto consent.
     * The sentinel domain "mailto:" must appear in the tool's stored required or optional consent domains.
     */
    private toolHasMailtoConsent(toolId: string): boolean {
        const approvedRequired = this.settingsManager.getApprovedRequiredDomains(toolId);
        const approvedOptional = this.settingsManager.getApprovedOptionalDomains(toolId);
        return approvedRequired.includes("mailto:") || approvedOptional.includes("mailto:");
    }

    /**
     * Safely open a mailto: URL in the user's default email client.
     * Validates the URL scheme and enforces a maximum length to prevent abuse.
     */
    private openMailtoLink(url: string): void {
        // Enforce a maximum URL length to prevent abuse with overly long mailto strings.
        const MAX_MAILTO_LENGTH = 2000;
        if (url.length > MAX_MAILTO_LENGTH) {
            logWarn("[ToolWindowManager] Blocked mailto: link — URL exceeds maximum allowed length", { length: url.length });
            return;
        }

        // Re-verify the scheme via URL parsing to guard against scheme-confusion attacks.
        let parsed: URL;
        try {
            parsed = new URL(url);
        } catch {
            // At this point we know the URL starts with "mailto:" (checked by the caller)
            // but URL parsing still failed (e.g. malformed recipient). Log the scheme only — not
            // the full URL — to avoid capturing email addresses or body text as PII.
            logWarn("[ToolWindowManager] Blocked mailto: link — URL failed to parse (scheme: mailto:)");
            return;
        }

        if (parsed.protocol !== "mailto:") {
            logWarn("[ToolWindowManager] Blocked link — unexpected protocol after mailto: check", { protocol: parsed.protocol });
            return;
        }

        shell.openExternal(url).catch((err) => {
            logError("[ToolWindowManager] Failed to open mailto link", err);
        });
    }

    /**
     * Apply the given zoom level to every open tool BrowserView.
     * Called from the View menu zoom handlers so that all tool windows stay
     * in sync with the main window zoom level.
     * @param zoomLevel Electron zoom level (0 = 100%, 1 ≈ 120%, -1 ≈ 83%)
     */
    applyZoomLevelToAllTools(zoomLevel: number): void {
        for (const [, toolView] of this.toolViews) {
            if (!toolView.webContents.isDestroyed()) {
                toolView.webContents.setZoomLevel(zoomLevel);
            }
        }
        // Re-query the renderer for tool panel bounds after zoom so the
        // BrowserView is correctly positioned in the new CSS coordinate space.
        this.scheduleBoundsUpdate();
    }

    /**
     * Update the bounds of the active tool view to match the tool panel area
     * Bounds are calculated dynamically based on actual DOM element positions
     */
    private scheduleBoundsUpdate(): void {
        if (this.frameScheduled) return;
        this.frameScheduled = true;
        setTimeout(() => {
            this.frameScheduled = false;
            this.updateToolViewBounds();
        }, 16);
    }

    private updateToolViewBounds(): void {
        if (!this.activeToolId || this.boundsUpdatePending) return;
        const toolView = this.toolViews.get(this.activeToolId);
        if (!toolView) return;

        try {
            this.boundsUpdatePending = true;
            this.mainWindow.webContents.send("get-tool-panel-bounds-request");
            // Fallback: apply safe content bounds if renderer doesn't respond quickly
            const fallbackTimer = setTimeout(() => {
                try {
                    const content = this.mainWindow.getContentBounds();
                    const safeBounds = {
                        x: 0,
                        y: 0,
                        width: Math.max(1, content.width),
                        height: Math.max(1, content.height),
                    };
                    // Clamp again via apply for consistency
                    this.applyToolViewBounds(safeBounds);
                    // Encourage tool content to reflow
                    toolView.webContents.executeJavaScript("try{window.dispatchEvent(new Event('resize'));}catch(e){}", true).catch(() => {});
                } catch (err) {
                    logError("[ToolWindowManager] Error in fallback bounds update", err);
                } finally {
                    this.boundsUpdatePending = false;
                }
            }, 300);

            // Cancel fallback if we receive the proper bounds
            (ipcMain as any).once?.("get-tool-panel-bounds-response", () => {
                clearTimeout(fallbackTimer);
            });
        } catch (error) {
            this.boundsUpdatePending = false;
        }
    }

    /**
     * Apply the bounds to the active tool view
     */
    private applyToolViewBounds(bounds: { x: number; y: number; width: number; height: number }): void {
        // ── Split-mode: delegate entirely to SplitLayoutManager ──────────────────
        if (this.splitLayoutManager?.isActive) {
            this.splitLayoutManager.applyLayout(bounds);
            this.boundsUpdatePending = false;
            return;
        }

        if (!this.activeToolId) return;

        const toolView = this.toolViews.get(this.activeToolId);
        if (!toolView) return;

        try {
            // Clamp to window content to avoid out-of-bounds
            const content = this.mainWindow.getContentBounds();
            const clamped = {
                x: Math.max(0, Math.min(bounds.x, content.width - 1)),
                y: Math.max(0, Math.min(bounds.y, content.height - 1)),
                width: Math.max(1, Math.min(bounds.width, Math.max(1, content.width - Math.max(0, bounds.x)))),
                height: Math.max(1, Math.min(bounds.height, Math.max(1, content.height - Math.max(0, bounds.y)))),
            };
            toolView.setBounds(clamped);
            this.boundsUpdatePending = false;
        } catch (error) {
            logError("[ToolWindowManager] Error applying tool view bounds", error);
        }
    }

    /**
     * Destroy all open BrowserViews and reset tool state without touching IPC/window listeners.
     * Called when the renderer re-initialises (e.g. after a force-reload) so that stale views
     * from the previous session are cleaned up before the new session creates fresh ones.
     */
    private closeAllToolViews(): void {
        try {
            this.mainWindow.setBrowserView(null);
        } catch (error) {
            logError("[ToolWindowManager] Error clearing active BrowserView during closeAllToolViews", error);
        }

        this.activeToolId = null;
        this.boundsUpdatePending = false;
        this.frameScheduled = false;
        this.invokeActiveToolChangedCallback();

        for (const [instanceId, toolView] of this.toolViews) {
            this.finalizeToolClose(instanceId, toolView);
        }

        this.toolViews.clear();
        this.loadedToolIdentities.clear();
        this.toolConnectionInfo.clear();
        this.toolConnectionFeatures.clear();
        this.preventCloseTools.clear();
        logInfo("[ToolWindowManager] All stale tool views closed and state reset.");
    }

    /**
     * Send tool context to a tool via IPC
     */
    private async sendToolContext(toolId: string, tool: Tool): Promise<void> {
        const toolView = this.toolViews.get(toolId);
        if (!toolView) return;

        try {
            // Get active connection (this will be available via IPC call in the tool)
            // We just send basic tool info, tools can query connection via API
            const toolContext = {
                toolId: tool.id,
                toolName: tool.name,
                version: tool.version,
            };

            // Send to tool via IPC
            toolView.webContents.send("toolbox:context", toolContext);
        } catch (error) {
            logError(`[ToolWindowManager] Error sending context to tool ${toolId}`, error);
        }
    }

    /**
     * Update tool connection context
     * Sends updated connection information to a specific tool instance
     */
    async updateToolConnection(instanceId: string, primaryConnectionId: string | null, secondaryConnectionId?: string | null): Promise<void> {
        const currentConnectionIds = this.toolConnectionInfo.get(instanceId)?.connectionIds ?? [];
        const connectionIds = [...currentConnectionIds];
        connectionIds[0] = primaryConnectionId;
        if (secondaryConnectionId !== undefined) connectionIds[1] = secondaryConnectionId;
        await this.updateToolConnections(instanceId, connectionIds);
    }

    async updateToolConnections(instanceId: string, connectionIds: ConnectionIds): Promise<void> {
        const toolView = this.toolViews.get(instanceId);
        if (!toolView || toolView.webContents.isDestroyed()) {
            logWarn(`[ToolWindowManager] Tool instance ${instanceId} not found or destroyed`);
            return;
        }

        const features = this.toolConnectionFeatures.get(instanceId);
        const requirements = resolveConnectionRequirements(features);
        // Match count/range launch bounds; explicit contracts reject excess slots.
        connectionIds = this.validateConnectionCompatibility(requirements.explicit ? connectionIds : connectionIds.slice(0, requirements.max), features);
        this.applyToolConnections(instanceId, connectionIds);
    }

    private applyToolConnections(instanceId: string, connectionIds: ConnectionIds): void {
        const toolView = this.toolViews.get(instanceId);
        if (!toolView || toolView.webContents.isDestroyed()) return;

        const previous = this.toolConnectionInfo.get(instanceId);
        if (previous?.connectionIds.length !== connectionIds.length || previous?.connectionIds.some((id, index) => id !== connectionIds[index])) {
            this.connectionChangedHandler?.(toolView.webContents.id);
        }
        const impersonatedUsers = [...(previous?.impersonatedUsers ?? [])];
        connectionIds.forEach((connectionId, index) => {
            if (previous?.connectionIds[index] !== connectionId) impersonatedUsers[index] = null;
        });
        this.toolConnectionInfo.set(instanceId, {
            connectionIds: [...connectionIds],
            impersonatedUsers: connectionIds.map((_, index) => impersonatedUsers[index] ?? null),
        });

        const connectionUrls: Array<string | null> = connectionIds.map((connectionId) => {
            if (!connectionId) return null;
            return this.connectionsManager.getConnectionById(connectionId)?.url ?? null;
        });
        const primaryConnectionId = connectionIds[0] ?? null;
        const secondaryConnectionId = connectionIds[1] ?? null;
        const connectionUrl = connectionUrls[0] ?? null;
        const secondaryConnectionUrl = connectionUrls[1] ?? null;

        const updatedContext = {
            connectionUrl,
            connectionId: primaryConnectionId,
            secondaryConnectionUrl,
            secondaryConnectionId,
            connectionIds: [...connectionIds],
            connectionUrls,
        };

        toolView.webContents.send("toolbox:context", updatedContext);

        const eventPayload = {
            event: ToolBoxEvent.CONNECTION_UPDATED,
            data: { id: primaryConnectionId },
            timestamp: new Date().toISOString(),
        };
        toolView.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, eventPayload);

        logInfo(`[ToolWindowManager] Updated connections for tool instance ${instanceId}: count=${connectionIds.length}`);
    }

    private getConnectionInfoByWebContents(webContentsId: number): { connectionIds: ConnectionIds; impersonatedUsers: Array<DataverseUser | null> } | null {
        for (const [instanceId, toolView] of this.toolViews.entries()) {
            if (toolView.webContents.id === webContentsId) return this.toolConnectionInfo.get(instanceId) ?? null;
        }
        return null;
    }

    private validateConnectionCompatibility(connectionIds: ConnectionIds, features?: ToolFeatures, complete = true): ConnectionIds {
        if (resolveConnectionRequirements(features).explicit) {
            return validateConnectionAssignments(connectionIds, features, (id) => this.connectionsManager.getConnectionById(id), complete);
        }
        for (const connectionId of connectionIds) {
            if (!connectionId) continue;
            const connection = this.connectionsManager.getConnectionById(connectionId);
            if (!connection) throw new Error(`Connection '${connectionId}' not found.`);
            assertConnectionCompatible(connection, features);
        }
        return connectionIds;
    }

    /**
     * Cleanup all tool views
     */
    destroy(): void {
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.LAUNCH);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.LAUNCH_WITH_CONTEXT);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.SWITCH);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.CLOSE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.GET_ACTIVE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.GET_OPEN_TOOLS);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTION);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.RETURN_INVOCATION_DATA);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.FIND_TOOLS_BY_CAPABILITY);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.PREVENT_CLOSE);
        ipcMain.removeHandler(TOOL_WINDOW_CHANNELS.RELEASE_PREVENT_CLOSE);

        if (this.boundsResponseListener) ipcMain.removeListener("get-tool-panel-bounds-response", this.boundsResponseListener);
        if (this.terminalVisibilityListener) ipcMain.removeListener("terminal-visibility-changed", this.terminalVisibilityListener);
        if (this.bannerVisibilityListener) ipcMain.removeListener("invocation-banner-visibility-changed", this.bannerVisibilityListener);
        if (this.bannerVisibilityListener) ipcMain.removeListener("impersonation-banner-visibility-changed", this.bannerVisibilityListener);
        if (this.sidebarLayoutListener) ipcMain.removeListener("sidebar-layout-changed", this.sidebarLayoutListener);
        if (this.rendererInitializedListener) ipcMain.removeListener(TOOL_WINDOW_CHANNELS.RENDERER_INITIALIZED, this.rendererInitializedListener);

        if (this.refreshBoundsListener) {
            this.mainWindow.removeListener("resize", this.refreshBoundsListener);
            this.mainWindow.removeListener("move", this.refreshBoundsListener);
            this.mainWindow.removeListener("maximize", this.refreshBoundsListener);
            this.mainWindow.removeListener("unmaximize", this.refreshBoundsListener);
            this.mainWindow.removeListener("enter-full-screen", this.refreshBoundsListener);
            this.mainWindow.removeListener("leave-full-screen", this.refreshBoundsListener);
        }

        if (this.focusListener) {
            this.mainWindow.removeListener("focus", this.focusListener);
        }
        if (this.showListener) {
            this.mainWindow.removeListener("show", this.showListener);
        }

        if (this.onOwnerDisposing)
            void this.drainToolOwners()
                .then(() => this.closeAllToolViews())
                .catch((error) => logError("[ToolWindowManager] Worker cleanup failed", error));
        else this.closeAllToolViews();
    }

    hasPreventCloseTools(): boolean {
        return this.preventCloseTools.size > 0;
    }

    confirmAppCloseIfPrevented(parentWindow?: BrowserWindow): boolean {
        if (!this.hasPreventCloseTools()) {
            return true;
        }

        const toolNames = Array.from(this.preventCloseTools)
            .map((instanceId) => this.toolInstanceNames.get(instanceId))
            .filter((name): name is string => Boolean(name));
        const response = dialog.showMessageBoxSync(parentWindow ?? this.mainWindow, {
            type: "warning",
            title: "App closure blocked",
            message: "One or more tools are preventing app closure.",
            detail: `${toolNames.length > 0 ? `Tools: ${toolNames.join(", ")}.\n\n` : ""}Close anyway?`,
            buttons: ["Cancel", "Ignore && Close"],
            normalizeAccessKeys: true,
            defaultId: 0,
            cancelId: 0,
            noLink: true,
        });

        return response === 1;
    }

    /**
     * Forward an event to all open tool windows
     */
    forwardEventToTools(eventPayload: any): void {
        for (const [toolId, toolView] of this.toolViews) {
            try {
                if (toolView.webContents && !toolView.webContents.isDestroyed()) {
                    toolView.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, eventPayload);
                }
            } catch (error) {
                logError(`[ToolWindowManager] Error forwarding event to tool ${toolId}`, error);
            }
        }
    }

    /**
     * Get connection ID for a tool (from settings)
     */
    getToolConnectionId(toolId: string): string | null {
        return this.settingsManager.getToolConnection(toolId);
    }

    /**
     * Open DevTools for the active tool BrowserView
     * Returns true if DevTools were opened, false if no active tool
     */
    openDevToolsForActiveTool(): boolean {
        if (!this.activeToolId) {
            logWarn("[ToolWindowManager] No active tool to open DevTools for");
            return false;
        }

        const toolView = this.toolViews.get(this.activeToolId);
        if (!toolView || !toolView.webContents || toolView.webContents.isDestroyed()) {
            logWarn(`[ToolWindowManager] Tool view not found or destroyed: ${this.activeToolId}`);
            return false;
        }

        try {
            toolView.webContents.openDevTools({ mode: "detach" });
            logInfo(`[ToolWindowManager] Opened DevTools for tool: ${this.activeToolId}`);
            return true;
        } catch (error) {
            logError(`[ToolWindowManager] Error opening DevTools for tool ${this.activeToolId}`, error);
            return false;
        }
    }

    /**
     * Set a callback to be invoked when the active tool changes
     * @param callback Function to call with the new active tool ID (null if no tool is active). Pass null/undefined to clear the callback.
     */
    setOnActiveToolChanged(callback: ((activeToolId: string | null) => void) | null | undefined): void {
        if (callback !== null && callback !== undefined && typeof callback !== "function") {
            logWarn("[ToolWindowManager] setOnActiveToolChanged called with non-function callback");
            return;
        }

        this.onActiveToolChanged = callback ?? null;
    }

    setOnToolLaunched(callback: ((instanceId: string, tool: Tool) => void | Promise<void>) | null | undefined): void {
        if (callback !== null && callback !== undefined && typeof callback !== "function") {
            logWarn("[ToolWindowManager] setOnToolLaunched called with non-function callback");
            return;
        }

        this.onToolLaunched = callback ?? null;
    }

    /**
     * Invoke the active tool changed callback
     */
    private invokeActiveToolChangedCallback(): void {
        if (this.onActiveToolChanged) {
            this.onActiveToolChanged(this.activeToolId);
        }
    }

    /**
     * Get the active tool ID
     */
    getActiveToolId(): string | null {
        return this.activeToolId;
    }

    /**
     * Expose the internal BrowserView map so SplitLayoutManager can reference the same
     * instance without duplicating state.  Callers must not mutate the map directly.
     */
    getToolViews(): Map<string, BrowserView> {
        return this.toolViews;
    }

    /**
     * Wire up the SplitLayoutManager.  Must be called after construction so that the
     * shared toolViews reference is already stable.
     */
    setSplitLayoutManager(manager: SplitLayoutManager): void {
        this.splitLayoutManager = manager;
    }

    /**
     * Get the bounds of the active tool's BrowserView
     * @returns The bounds of the active tool's BrowserView, or null if no tool is active
     */
    getActiveToolBounds(): { x: number; y: number; width: number; height: number } | null {
        if (!this.activeToolId) {
            return null;
        }

        const toolView = this.toolViews.get(this.activeToolId);
        if (!toolView) {
            return null;
        }

        try {
            return toolView.getBounds();
        } catch (error) {
            // Normalize error and capture with full context
            const normalizedError = error instanceof Error ? error : new Error(String(error));
            logError(normalizedError);
            return null;
        }
    }

    /**
     * Get the active tool's repository URL
     * @returns The repository URL of the currently active tool, or null if no tool is active or no repository is defined
     */
    getActiveToolRepositoryUrl(): string | null {
        if (!this.activeToolId) {
            return null;
        }

        // Extract toolId from instanceId (format: toolId-timestamp-random)
        const toolId = this.activeToolId.split("-").slice(0, -2).join("-");
        const tool = this.toolManager.getTool(toolId);

        return tool?.repository || null;
    }
}
