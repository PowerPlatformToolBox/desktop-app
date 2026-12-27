import { spawn } from "child_process";
import { app, BrowserWindow, dialog, ipcMain, IpcMainInvokeEvent, Menu, MenuItemConstructorOptions, nativeTheme, screen, shell } from "electron";
import * as fs from "fs";
import { createWriteStream } from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import type { ConnectionTarget } from "../common/connectionSlots";
import { normalizeConnectionTarget, resolveConnectionSlots } from "../common/connectionSlots";
import {
    AGENT_INVOCATION_CHANNELS,
    AZURE_CHANNELS,
    CONNECTION_CHANNELS,
    DATAVERSE_CHANNELS,
    DATAVERSE_HEADER_CONSENT_CHANNELS,
    EVENT_CHANNELS,
    EXTENSION_CHANNELS,
    FILESYSTEM_CHANNELS,
    MCP_SERVER_CHANNELS,
    MODAL_WINDOW_CHANNELS,
    NATIVE_WORKER_CONSENT_CHANNELS,
    POWERPLATFORM_CHANNELS,
    SETTINGS_CHANNELS,
    TERMINAL_CHANNELS,
    TOOL_CHANNELS,
    TOOL_IDEA_CHANNELS,
    TOOL_REPORT_CHANNELS,
    UPDATE_CHANNELS,
    UTIL_CHANNELS,
    WORKER_CHANNELS,
} from "../common/ipc/channels";
import { logCheckpoint, logError, logInfo, logWarn } from "../common/logger";
import { validateIdeaSubmission } from "../common/utils/ideas";
import { captureException, captureMessage, logInfo as logSentryInfo, recordSentryTelemetryDisabled } from "../common/sentryHelper";
import type { DataverseHeaderConsentDecision } from "../common/types";
import {
    AttributeMetadataType,
    DataverseBatchRequest,
    EntityRelatedMetadataPath,
    isExternalConnectionId,
    LastUsedToolEntry,
    LastUsedToolUpdate,
    MarketplaceSource,
    MetadataOperationOptions,
    ModalWindowMessagePayload,
    ModalWindowOptions,
    NativeContextMenuRequest,
    NativeWorkerConsentDecision,
    TelemetryConsentChoice,
    ToolBoxEvent,
    ToolConcernReportSubmission,
    ToolIdeaSubmission,
} from "../common/types";
import { AuthManager } from "./managers/authManager";
import { AzureApiManager } from "./managers/azureApiManager";
import { azureError, isAzureError, type AzureAPI, type AzureResult } from "../common/azureApi";
import { resolveToolApis } from "../../packages/validation/src/apiFeatures";
import { AutoUpdateManager } from "./managers/autoUpdateManager";
import { BrowserManager } from "./managers/browserManager";
import { BrowserviewProtocolManager } from "./managers/browserviewProtocolManager";
import { ConnectionsManager } from "./managers/connectionsManager";
import { ConnectionProviderManager } from "./managers/connectionProviderManager";
import { createUtilityProcessProviderFactory } from "./managers/connectionProviderProcess";
import { ConnectionProviderPromptManager } from "./managers/connectionProviderPromptManager";
import { ExtensionManager } from "./managers/extensionManager";
import { ExtensionCatalogManager } from "./managers/extensionCatalog";
import { DataverseHeaderConsentManager } from "./managers/dataverseHeaderConsentManager";
import { DataverseManager } from "./managers/dataverseManager";
import { DotNetDiscoveryManager } from "./managers/dotnetDiscoveryManager";
import { InstallIdManager } from "./managers/installIdManager";
import { ModalWindowManager } from "./managers/modalWindowManager";
import { NativeWorkerConsentManager } from "./managers/nativeWorkerConsentManager";
import { NotificationHistoryWindowManager, NotificationWindowManager } from "./managers/notificationWindowManager";
import { PowerPlatformManager, type PowerPlatformCategory } from "./managers/powerplatformManager";
import type { PowerPlatformMethod, PowerPlatformRawOptions } from "../common/powerplatformApi";
import { ProtocolHandlerManager } from "./managers/protocolHandlerManager";
import { applyProxyEnvironmentBootstrap, ProxyManager } from "./managers/proxyManager";
import { SettingsManager } from "./managers/settingsManager";
import { SplitLayoutManager } from "./managers/splitLayoutManager";
import { TerminalManager } from "./managers/terminalManager";
import { ToolBoxUtilityManager } from "./managers/toolboxUtilityManager";
import { ToolFileSystemAccessManager } from "./managers/toolFileSystemAccessManager";
import { ToolManager } from "./managers/toolsManager";
import { ToolWindowManager } from "./managers/toolWindowManager";
import { TrayManager } from "./managers/trayManager";
import { VersionManager } from "./managers/versionManager";
import { WorkerBrokerManager } from "./managers/workerBrokerManager";
import { clearLogEntries, readLogEntries } from "./mcp/agentInvocationLogger";
import { McpServerManager } from "./mcp/mcpServer";
import { applyMainSentryConsent } from "./sentryRuntime";
import { ActiveToolInfo, buildToolBoxFeedbackUrl, buildToolFeedbackUrl, getEnvironmentDiagnostics, resolveActiveToolInfo } from "./utils";
import { ToolInstallationCoordinator } from "./utils/appWorkerLifecycle";
import { mergeDataverseHeaders } from "./utils/dataverseBatch";
import { authorizeFilesystemCaller } from "./utils/filesystemAuthorization";
import { nativeWorkerSourceFingerprint, resolveNativeWorkerIdentity } from "./utils/nativeWorkerIdentity";
import { readToolIconSvg } from "./utils/toolIcon";
import { WorkerQuitCoordinator } from "./utils/workerQuit";
import { registerWorkerToolIpcHandlers } from "./utils/workerToolIpc";
import { resolveToolConnectionForRequest } from "./utils/connectionTarget";
import { MainWindowStateTracker, resolveMainWindowState } from "./utils/mainWindowState";

// Proxy environment variables must be set before any HTTP-capable manager is instantiated.
// This bootstrap reads persisted settings and applies proxy env vars early in process startup.
applyProxyEnvironmentBootstrap();

// Constants
const MENU_CREATION_DEBOUNCE_MS = 150; // Debounce delay for menu recreation during rapid tool switches

// Favicon proxy allowlist: only fetch favicons from these known provider domains and their redirect targets.
const FAVICON_ALLOWED_HOSTS = new Set<string>(["www.google.com"]);
const FAVICON_ALLOWED_HOST_SUFFIXES = [".gstatic.com"];
const FAVICON_MAX_BYTES = 65536; // 64 KB — more than enough for any favicon
const OPEN_EXTERNAL_ALLOWED_PROTOCOLS = new Set<string>(["https:", "http:", "mailto:"]);
const OPEN_IN_CONNECTION_BROWSER_ALLOWED_PROTOCOLS = new Set<string>(["https:", "http:"]);

function isExpectedAutoUpdateUnavailableError(errorMessage: string): boolean {
    const normalized = errorMessage.toLowerCase();
    return normalized.includes("only available in packaged releases") || normalized.includes("updater metadata is missing") || normalized.includes("only supported for the windows nsis");
}

const isFaviconAllowedHost = (hostname: string): boolean => {
    if (FAVICON_ALLOWED_HOSTS.has(hostname)) return true;
    return FAVICON_ALLOWED_HOST_SUFFIXES.some((suffix) => hostname.endsWith(suffix));
};

class ToolBoxApp {
    private mainWindow: BrowserWindow | null = null;
    private settingsManager: SettingsManager;
    private proxyManager: ProxyManager;
    private installIdManager: InstallIdManager;
    private connectionsManager: ConnectionsManager;
    private connectionProviderManager: ConnectionProviderManager;
    private extensionManager: ExtensionManager;
    private connectionProviderPromptManager: ConnectionProviderPromptManager;
    private toolManager: ToolManager;
    private browserviewProtocolManager: BrowserviewProtocolManager;
    private protocolHandlerManager: ProtocolHandlerManager;
    private toolWindowManager: ToolWindowManager | null = null;
    private splitLayoutManager: SplitLayoutManager | null = null;
    private notificationWindowManager: NotificationWindowManager | null = null;
    private notificationHistoryWindowManager: NotificationHistoryWindowManager | null = null;
    private modalWindowManager: ModalWindowManager | null = null;
    private trayManager: TrayManager | null = null;
    private api: ToolBoxUtilityManager;
    private autoUpdateManager: AutoUpdateManager;
    private browserManager: BrowserManager;
    private authManager: AuthManager;
    private terminalManager: TerminalManager;
    private dataverseManager: DataverseManager;
    private dataverseHeaderConsentManager: DataverseHeaderConsentManager;
    private nativeWorkerConsentManager: NativeWorkerConsentManager;
    private workerBrokerManager: WorkerBrokerManager;
    private powerPlatformManager: PowerPlatformManager;
    private azureApiManager: AzureApiManager;
    private azureOwners = new Set<number>();
    private toolFilesystemAccessManager: ToolFileSystemAccessManager;
    private mcpServerManager: McpServerManager;
    private tokenExpiryCheckInterval: NodeJS.Timeout | null = null;
    private notifiedExpiredTokens: Set<string> = new Set(); // Track notified expired tokens
    private menuCreationTimeout: NodeJS.Timeout | null = null; // Debounce timer for menu recreation
    private isQuitting = false; // True once the user explicitly quits (e.g. tray "Quit" or Cmd+Q)
    private hasConfirmedPreventCloseForQuit = false;
    private quitCoordinator: WorkerQuitCoordinator | null = null;
    private shouldFocusAfterWindowCreation = false; // Tracks a relaunch request before main window exists
    private mcpAutoStartInProgress = false;

    /**
     * Resolve the application icon for the current release channel.
     * Returns the insider icon path when `PPTB_CHANNEL=insider` and the file
     * exists; otherwise falls back to the standard stable icon.
     */
    static resolveAppIcon(): string {
        const channel = process.env.PPTB_CHANNEL ?? "stable";
        if (channel === "insider") {
            const insiderPath = path.join(__dirname, "../../icons/insider/icon.png");
            if (fs.existsSync(insiderPath)) {
                return insiderPath;
            }
        }
        return path.join(__dirname, "../../icons/icon.png");
    }

    constructor() {
        logCheckpoint("ToolBoxApp constructor started");

        try {
            this.settingsManager = new SettingsManager();
            this.settingsManager.updateUserSettings({
                previousAppOpenedAt: this.settingsManager.getUserSettings().lastAppOpenedAt ?? new Date().toISOString(),
                lastAppOpenedAt: new Date().toISOString(),
            });
            this.proxyManager = new ProxyManager(this.settingsManager);
            this.installIdManager = new InstallIdManager(this.settingsManager);
            const initialSentryConsent = this.settingsManager.getSentryTelemetryConsent();
            const initialInstallId = initialSentryConsent === "yes" || initialSentryConsent === "no" ? this.installIdManager.getInstallId() : undefined;
            void applyMainSentryConsent(initialSentryConsent, initialInstallId).then((initialized) => {
                if (initialized) void this.trackSentryReleaseLifecycle(initialSentryConsent);
            });

            this.connectionsManager = new ConnectionsManager();
            this.settingsManager.reconcileToolConnectionSlots(new Set(this.connectionsManager.getConnections().map((connection) => connection.id)));
            this.api = new ToolBoxUtilityManager();
            // Pass Supabase credentials and Azure Blob base URL from environment variables
            const testToolsDirectory = process.env.PPTB_TEST_MODE === "1" ? process.env.PPTB_TEST_TOOLS_DIRECTORY : undefined;
            this.toolManager = new ToolManager(
                testToolsDirectory || path.join(app.getPath("userData"), "tools"),
                process.env.SUPABASE_URL,
                process.env.SUPABASE_ANON_KEY,
                this.installIdManager,
                process.env.AZURE_BLOB_BASE_URL,
                this.settingsManager,
                this.proxyManager,
            );
            this.browserviewProtocolManager = new BrowserviewProtocolManager(this.toolManager, this.settingsManager);
            this.nativeWorkerConsentManager = new NativeWorkerConsentManager(
                this.settingsManager,
                () => this.mainWindow?.webContents ?? null,
                (sender, workerId) => {
                    const instanceId = this.toolWindowManager?.getInstanceIdByWebContents(sender.id);
                    if (!instanceId || sender === this.mainWindow?.webContents || this.toolWindowManager?.getToolViews().get(instanceId)?.webContents !== sender) return null;
                    const identity = this.toolWindowManager?.getLoadedToolIdentityByWebContents(sender.id);
                    if (!identity) return null;
                    const tool = this.toolManager.getTool(identity.toolId);
                    const manifest = this.toolManager.getInstalledManifestSync(identity.toolId);
                    const toolPath = tool?.localPath ?? manifest?.installPath;
                    return resolveNativeWorkerIdentity(identity, tool, toolPath, workerId, app.isPackaged, process.env, process.env.PPTB_DEVELOPER_BUILD === "1");
                },
            );
            this.workerBrokerManager = new WorkerBrokerManager({
                consent: this.nativeWorkerConsentManager,
                discovery: new DotNetDiscoveryManager(),
                preparationRoot: path.join(app.getPath("userData"), "native-workers"),
                agentForUrl: (url) => this.proxyManager.getAgentForUrl(url),
                feedAuth: async (feedUrl): Promise<Record<string, string> | null> => {
                    const feed = this.settingsManager.getNuGetFeeds().find((candidate) => candidate.url === feedUrl);
                    if (!feed) return null;
                    if (!feed.auth) return {};
                    if (feed.auth.type === "entra") {
                        // Worker preparation runs during an interactive launch (after the consent dialog), so a browser sign-in is acceptable.
                        const token = await this.authManager.acquireNuGetFeedToken(feed.id, feed.auth, { interactive: true });
                        return { Authorization: `Bearer ${token}` };
                    }
                    const password = this.settingsManager.decryptNuGetFeedPassword(feed);
                    if (!password) return {};
                    return { Authorization: `Basic ${Buffer.from(`${feed.auth.username ?? ""}:${password}`).toString("base64")}` };
                },
                resolve: (sender, workerId) => {
                    const instanceId = this.toolWindowManager?.getInstanceIdByWebContents(sender.id);
                    if (!instanceId || sender === this.mainWindow?.webContents || this.toolWindowManager?.getToolViews().get(instanceId)?.webContents !== sender) return null;
                    const loaded = this.toolWindowManager?.getLoadedToolIdentityByWebContents(sender.id);
                    if (!loaded) return null;
                    const tool = this.toolManager.getTool(loaded.toolId);
                    const manifest = this.toolManager.getInstalledManifestSync(loaded.toolId);
                    const identity = resolveNativeWorkerIdentity(
                        loaded,
                        tool,
                        tool?.localPath ?? manifest?.installPath,
                        workerId,
                        app.isPackaged,
                        process.env,
                        process.env.PPTB_DEVELOPER_BUILD === "1",
                    );
                    if (!identity) return null;
                    return { owner: { toolId: loaded.toolId, instanceId }, identity, sourceFingerprint: nativeWorkerSourceFingerprint(loaded) };
                },
                onStartupFailure: (code, error) => {
                    const message = error instanceof Error && error.message ? error.message : `Native worker startup failed: ${code}`;
                    logError(`Native worker startup failed: ${code}`, error);
                    captureException(error instanceof Error ? error : new Error(message), {
                        tags: { component: "native_worker", failure_code: code },
                        extra: {
                            failure_code: code,
                            ...(error && typeof error === "object" && "details" in error && typeof error.details === "string" ? { details: error.details } : {}),
                        },
                    });
                },
                onError: (error) => logError("Native worker cleanup failed", error),
            });
            this.protocolHandlerManager = new ProtocolHandlerManager();
            this.autoUpdateManager = new AutoUpdateManager();
            this.browserManager = new BrowserManager();
            this.authManager = new AuthManager(this.browserManager, this.proxyManager);
            const marketplaceTokenProvider = async (source: MarketplaceSource, options: { interactive: boolean; tenantId?: string }): Promise<string> => {
                if (!source.auth) throw new Error("This marketplace source does not use Microsoft Entra authentication.");
                return this.authManager.acquireMarketplaceToken(source.id, source.auth, options);
            };
            this.toolManager.setMarketplaceTokenProvider(marketplaceTokenProvider);
            this.connectionProviderPromptManager = new ConnectionProviderPromptManager(() => this.modalWindowManager?.getVisibleModalWindow() ?? this.mainWindow, this.settingsManager);
            this.connectionProviderManager = new ConnectionProviderManager({
                processFactory: createUtilityProcessProviderFactory(),
                acquireEntraToken: async (providerId, request) => {
                    const result = await this.authManager.acquireEntraTokenForProvider(providerId, request);
                    return { accessToken: result.accessToken, expiresOn: result.expiresOn.toISOString(), username: result.username };
                },
                prompt: (providerName, request) => this.connectionProviderPromptManager.prompt(providerName, request),
            });
            this.extensionManager = new ExtensionManager(
                path.join(app.getPath("userData"), "extensions"),
                this.connectionProviderManager,
                new ExtensionCatalogManager(
                    () => this.settingsManager.getMarketplaceSources(),
                    this.proxyManager.createProxyAwareFetch(),
                    {
                        url: process.env.SUPABASE_URL || "",
                        key: process.env.SUPABASE_ANON_KEY || "",
                        appVersion: app.getVersion(),
                    },
                    marketplaceTokenProvider,
                ),
                () => this.proxyManager.getProxyEnvironmentVariables(),
            );
            this.connectionsManager.setExternalConnectionSource(this.connectionProviderManager);
            this.connectionsManager.setToolContextResolver((connectionId) => this.toolWindowManager?.getProviderToolContextByConnectionId(connectionId) ?? null);
            this.terminalManager = new TerminalManager();
            this.dataverseManager = new DataverseManager(this.connectionsManager, this.authManager, this.proxyManager);
            this.dataverseHeaderConsentManager = new DataverseHeaderConsentManager(
                this.settingsManager,
                () => this.mainWindow?.webContents ?? null,
                (webContentsId) => this.toolWindowManager?.getToolIdentityByWebContents(webContentsId) ?? null,
            );
            this.powerPlatformManager = new PowerPlatformManager(this.connectionsManager, this.authManager, this.proxyManager);
            this.azureApiManager = new AzureApiManager(this.connectionsManager, this.authManager, this.proxyManager, (owner, event) => {
                for (const view of this.toolWindowManager?.getToolViews().values() ?? []) {
                    if (view.webContents.id === owner && !view.webContents.isDestroyed()) view.webContents.send(AZURE_CHANNELS.CHANGED, event);
                }
            });
            this.connectionsManager.onAuthenticationChanged((id, resetClient) => {
                this.azureApiManager.invalidate(id);
                if (resetClient) this.authManager.invalidateConnection(id);
            });
            this.toolFilesystemAccessManager = new ToolFileSystemAccessManager();
            this.mcpServerManager = new McpServerManager(7339, "127.0.0.1", this.settingsManager, this.toolManager.getRegistryManager(), this.toolManager);
            this.mcpServerManager.setConnectionAuthManagers(this.connectionsManager, this.authManager, this.proxyManager);
            this.mcpServerManager.setAzureApiManager(this.azureApiManager);
            this.proxyManager.setCredentialPromptHandler((authInfo) => this.promptForProxyCredentials(authInfo.host || "proxy", authInfo.port));
            this.proxyManager.setFailureNotifier((notice) => {
                this.api.showNotification({
                    title: notice.title,
                    body: notice.message,
                    type: "error",
                    duration: 15000,
                });
            });
            this.mcpServerManager.setStatusChangeHandler((status, error) => {
                if (this.mainWindow && !this.mainWindow.isDestroyed()) {
                    this.mainWindow.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, {
                        event: ToolBoxEvent.MCP_SERVER_STATUS_CHANGED,
                        data: { status, error },
                        timestamp: new Date().toISOString(),
                    });
                }
                if (status !== "starting") {
                    this.trayManager?.refreshContextMenu();
                }
            });
            this.mcpServerManager.setJobChangeHandler((jobId) => {
                if (this.mainWindow) {
                    this.mainWindow.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, {
                        event: ToolBoxEvent.MCP_HEADLESS_JOB_UPDATED,
                        data: { jobId },
                        timestamp: new Date().toISOString(),
                    });
                }
            });
            this.trayManager = new TrayManager(
                () => this.mainWindow,
                () => this.createWindow(),
                () => this.mcpServerManager.isRunning(),
                async () => {
                    if (this.mcpServerManager.isRunning()) {
                        await this.mcpServerManager.stop();

                        // If the app is currently hidden to tray and MCP has just been
                        // stopped, there is no background workload left to keep alive.
                        // Quit so we only remain in background while MCP is running.
                        if (this.mainWindow && !this.mainWindow.isVisible()) {
                            app.quit();
                        }

                        return;
                    }

                    await this.mcpServerManager.start();
                },
            );

            this.setupEventListeners();
            this.setupIpcHandlers();

            logCheckpoint("ToolBoxApp constructor completed");
        } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            logError(err);
            throw error;
        }
    }

    /**
     * Set up event listeners
     */
    private setupEventListeners(): void {
        app.on("login", (event, _webContents, _request, authInfo, callback) => {
            if (!authInfo.isProxy) {
                return;
            }

            event.preventDefault();
            void this.proxyManager
                .handleProxyAuthChallenge(authInfo, callback)
                .then((handled) => {
                    if (!handled) {
                        callback("", "");
                    }
                })
                .catch((error) => {
                    logError(error instanceof Error ? error : new Error(String(error)));
                    callback("", "");
                });
        });

        // Listen to tool manager events
        this.toolManager.on("tool:loaded", (tool) => {
            this.api.emitEvent(ToolBoxEvent.TOOL_LOADED, tool);
        });

        this.connectionProviderManager.on("connections-changed", (providerId: string, removedIds: string[] = []) => {
            this.connectionsManager.removeExternalConnectionOverlays(new Set(removedIds));
            this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { providerId, connectionsRefreshed: true });
        });

        this.toolManager.on("tool:unloaded", (tool) => {
            this.api.emitEvent(ToolBoxEvent.TOOL_UNLOADED, tool);
        });

        // Listen to tool update events
        this.toolManager.on("tool:update-started", (toolId) => {
            if (this.mainWindow) {
                this.mainWindow.webContents.send(EVENT_CHANNELS.TOOL_UPDATE_STARTED, toolId);
            }
        });

        this.toolManager.on("tool:update-completed", (toolId) => {
            if (this.mainWindow) {
                this.mainWindow.webContents.send(EVENT_CHANNELS.TOOL_UPDATE_COMPLETED, toolId);
            }
        });

        // Forward ALL ToolBox events to renderer process
        const eventTypes = [
            ToolBoxEvent.TOOL_LOADED,
            ToolBoxEvent.TOOL_UNLOADED,
            ToolBoxEvent.CONNECTION_CREATED,
            ToolBoxEvent.CONNECTION_UPDATED,
            ToolBoxEvent.CONNECTION_DELETED,
            ToolBoxEvent.SETTINGS_UPDATED,
            ToolBoxEvent.NOTIFICATION_SHOWN,
            ToolBoxEvent.TERMINAL_CREATED,
            ToolBoxEvent.TERMINAL_CLOSED,
            ToolBoxEvent.TERMINAL_OUTPUT,
            ToolBoxEvent.TERMINAL_COMMAND_COMPLETED,
            ToolBoxEvent.TERMINAL_ERROR,
        ];

        eventTypes.forEach((eventType) => {
            this.api.on(eventType, (payload) => {
                // Forward to main renderer window
                if (this.mainWindow) {
                    this.mainWindow.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, payload);
                }
                // Forward to all tool windows
                if (this.toolWindowManager) {
                    this.toolWindowManager.forwardEventToTools(payload);
                }
            });
        });

        // Listen to terminal manager events
        this.terminalManager.on("terminal:created", (terminal) => {
            this.api.emitEvent(ToolBoxEvent.TERMINAL_CREATED, terminal);
        });

        this.terminalManager.on("terminal:closed", (data) => {
            this.api.emitEvent(ToolBoxEvent.TERMINAL_CLOSED, data);
        });

        this.terminalManager.on("terminal:output", (data) => {
            this.api.emitEvent(ToolBoxEvent.TERMINAL_OUTPUT, data);
        });

        this.terminalManager.on("terminal:command:completed", (result) => {
            this.api.emitEvent(ToolBoxEvent.TERMINAL_COMMAND_COMPLETED, result);
        });

        this.terminalManager.on("terminal:error", (data) => {
            this.api.emitEvent(ToolBoxEvent.TERMINAL_ERROR, data);
        });

        // Listen to auto-update events
        this.autoUpdateManager.on("update-available", (info) => {
            this.api.showNotification({
                title: "Update Available",
                body: `Version ${info.version} is available for download.`,
                type: "info",
            });
        });

        this.autoUpdateManager.on("update-downloaded", (info) => {
            // Record that an auto-update is pending installation so we can auto-open
            // the What's New tab after the next restart into the new version.
            this.settingsManager.setSetting("pendingWhatsNewVersion", info.version);
            this.api.showNotification({
                title: "Update Ready",
                body: `Version ${info.version} has been downloaded and will be installed on restart.`,
                type: "success",
            });
        });

        this.autoUpdateManager.on("update-error", (error) => {
            if (error?.message && isExpectedAutoUpdateUnavailableError(error.message)) {
                logInfo(`[AutoUpdate] Suppressing expected update-unavailable notification: ${error.message}`);
                return;
            }

            this.api.showNotification({
                title: "Update Error",
                body: `Failed to check for updates: ${error.message}`,
                type: "error",
            });
        });
    }

    /**
     * Remove all IPC handlers to allow clean re-registration
     * This is called before setupIpcHandlers to prevent duplicate registration errors
     */
    private removeIpcHandlers(): void {
        // Settings handlers
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_USER_SETTINGS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.UPDATE_USER_SETTINGS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_SETTING);
        ipcMain.removeHandler(SETTINGS_CHANNELS.SET_SETTING);
        ipcMain.removeHandler(SETTINGS_CHANNELS.ADD_FAVORITE_TOOL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.REMOVE_FAVORITE_TOOL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_FAVORITE_TOOLS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.IS_FAVORITE_TOOL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.TOGGLE_FAVORITE_TOOL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_MCP_ACCESS_TOKEN);

        // Connection handlers
        ipcMain.removeHandler(CONNECTION_CHANNELS.ADD_CONNECTION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.UPDATE_CONNECTION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.DELETE_CONNECTION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.GET_CONNECTIONS);
        ipcMain.removeHandler(CONNECTION_CHANNELS.GET_CONNECTION_BY_ID);
        ipcMain.removeHandler(CONNECTION_CHANNELS.GET_CATEGORIES);
        ipcMain.removeHandler(CONNECTION_CHANNELS.SET_ACTIVE_CONNECTION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.TEST_CONNECTION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.IS_TOKEN_EXPIRED);
        ipcMain.removeHandler(CONNECTION_CHANNELS.REFRESH_TOKEN);
        ipcMain.removeHandler(CONNECTION_CHANNELS.CHECK_BROWSER_INSTALLED);
        ipcMain.removeHandler(CONNECTION_CHANNELS.GET_BROWSER_PROFILES);
        ipcMain.removeHandler(CONNECTION_CHANNELS.CONFIGURE_APP_REGISTRATION);
        ipcMain.removeHandler(CONNECTION_CHANNELS.EXPORT_CONNECTIONS);
        ipcMain.removeHandler(CONNECTION_CHANNELS.IMPORT_CONNECTIONS);
        ipcMain.removeHandler(CONNECTION_CHANNELS.GET_CONNECTION_PROVIDERS);
        ipcMain.removeHandler(CONNECTION_CHANNELS.REFRESH_CONNECTION_PROVIDERS);

        // Tool handlers
        ipcMain.removeHandler(TOOL_CHANNELS.GET_ALL_TOOLS);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.RESOLVE_INVOCATION_TARGET);
        ipcMain.removeHandler(TOOL_CHANNELS.LOAD_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.UNLOAD_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.INSTALL_TOOL_FROM_REGISTRY);
        ipcMain.removeHandler(TOOL_CHANNELS.FETCH_REGISTRY_TOOLS);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_REGISTRY_ISSUES);
        ipcMain.removeHandler(TOOL_CHANNELS.SIGN_IN_MARKETPLACE_SOURCE);
        ipcMain.removeHandler(TOOL_CHANNELS.FETCH_COMMUNITY_LINKS);
        ipcMain.removeHandler(TOOL_CHANNELS.FETCH_SPONSORS);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_KNOWN_CAPABILITY_TAGS);
        ipcMain.removeHandler(TOOL_CHANNELS.CHECK_TOOL_UPDATES);
        ipcMain.removeHandler(TOOL_CHANNELS.UPDATE_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.IS_TOOL_UPDATING);
        ipcMain.removeHandler(TOOL_CHANNELS.INSTALL_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.UNINSTALL_TOOL);
        ipcMain.removeHandler(TOOL_CHANNELS.LOAD_LOCAL_TOOL);
        for (const channel of Object.values(EXTENSION_CHANNELS)) ipcMain.removeHandler(channel);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_LOCAL_TOOL_WEBVIEW_HTML);
        ipcMain.removeHandler(TOOL_CHANNELS.OPEN_DIRECTORY_PICKER);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_TOOL_WEBVIEW_HTML);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_TOOL_ICON_SVG);
        ipcMain.removeHandler(TOOL_CHANNELS.GET_TOOL_CONTEXT);
        ipcMain.removeHandler(WORKER_CHANNELS.START);
        ipcMain.removeHandler(WORKER_CHANNELS.SEND);
        ipcMain.removeHandler(WORKER_CHANNELS.STOP);

        // Tool settings handlers
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_TOOL_SETTINGS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.UPDATE_TOOL_SETTINGS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.TOOL_SETTINGS_GET_ALL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.TOOL_SETTINGS_GET);
        ipcMain.removeHandler(SETTINGS_CHANNELS.TOOL_SETTINGS_SET);
        ipcMain.removeHandler(SETTINGS_CHANNELS.TOOL_SETTINGS_SET_ALL);

        // CSP consent handlers
        ipcMain.removeHandler(SETTINGS_CHANNELS.HAS_CSP_CONSENT);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GRANT_CSP_CONSENT);
        ipcMain.removeHandler(SETTINGS_CHANNELS.REVOKE_CSP_CONSENT);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_CSP_CONSENTS);

        // Tool-Connection mapping handlers
        ipcMain.removeHandler(SETTINGS_CHANNELS.SET_TOOL_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_TOOL_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_ALL_TOOL_CONNECTIONS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.SET_TOOL_SECONDARY_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_TOOL_SECONDARY_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.REMOVE_TOOL_SECONDARY_CONNECTION);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_ALL_TOOL_SECONDARY_CONNECTIONS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.SET_TOOL_CONNECTION_SLOTS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_TOOL_CONNECTION_SLOTS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION_SLOTS);

        // Recently used tools
        ipcMain.removeHandler(SETTINGS_CHANNELS.ADD_LAST_USED_TOOL);
        ipcMain.removeHandler(SETTINGS_CHANNELS.GET_LAST_USED_TOOLS);
        ipcMain.removeHandler(SETTINGS_CHANNELS.CLEAR_LAST_USED_TOOLS);

        // Webview protocol handler
        ipcMain.removeHandler(TOOL_CHANNELS.GET_TOOL_WEBVIEW_URL);

        // Notification and utility handlers
        ipcMain.removeHandler(UTIL_CHANNELS.SHOW_NOTIFICATION);
        ipcMain.removeHandler(UTIL_CHANNELS.SHOW_CONTEXT_MENU);
        ipcMain.removeHandler(UTIL_CHANNELS.SHOW_MODAL_WINDOW);
        ipcMain.removeHandler(UTIL_CHANNELS.CLOSE_MODAL_WINDOW);
        ipcMain.removeHandler(UTIL_CHANNELS.SEND_MODAL_MESSAGE);
        ipcMain.removeHandler(UTIL_CHANNELS.COPY_TO_CLIPBOARD);
        ipcMain.removeHandler(UTIL_CHANNELS.GET_CURRENT_THEME);
        ipcMain.removeHandler(UTIL_CHANNELS.GET_EVENT_HISTORY);
        ipcMain.removeHandler(UTIL_CHANNELS.FETCH_FAVICON);
        ipcMain.removeHandler(UTIL_CHANNELS.OPEN_EXTERNAL);
        ipcMain.removeHandler(UTIL_CHANNELS.OPEN_IN_CONNECTION_BROWSER);
        ipcMain.removeHandler(UTIL_CHANNELS.RESTART_APP);
        ipcMain.removeHandler(UTIL_CHANNELS.TEST_PROXY_CONNECTION);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_MINIMIZE);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_TOGGLE_MAXIMIZE);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_CLOSE);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_IS_MAXIMIZED);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_IS_FULL_SCREEN);
        ipcMain.removeHandler(UTIL_CHANNELS.WINDOW_OPEN_MENU);

        // Filesystem handlers
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.READ_TEXT);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.READ_BINARY);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.EXISTS);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.STAT);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.READ_DIRECTORY);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.WRITE_TEXT);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.CREATE_DIRECTORY);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.SAVE_FILE);
        ipcMain.removeHandler(FILESYSTEM_CHANNELS.SELECT_PATH);

        // Modal window internal channels
        ipcMain.removeHandler(MODAL_WINDOW_CHANNELS.CLOSE);

        // Tool concern report handlers
        ipcMain.removeHandler(TOOL_REPORT_CHANNELS.SUBMIT_CONCERN);
        ipcMain.removeHandler(TOOL_REPORT_CHANNELS.HAS_REPORTED_CONCERN);

        // Terminal handlers
        ipcMain.removeHandler(TERMINAL_CHANNELS.CREATE_TERMINAL);
        ipcMain.removeHandler(TERMINAL_CHANNELS.EXECUTE_COMMAND);
        ipcMain.removeHandler(TERMINAL_CHANNELS.CLOSE_TERMINAL);
        ipcMain.removeHandler(TERMINAL_CHANNELS.GET_TERMINAL);
        ipcMain.removeHandler(TERMINAL_CHANNELS.GET_TOOL_TERMINALS);
        ipcMain.removeHandler(TERMINAL_CHANNELS.GET_ALL_TERMINALS);
        ipcMain.removeHandler(TERMINAL_CHANNELS.SET_VISIBILITY);

        // Auto-update handlers
        ipcMain.removeHandler(UPDATE_CHANNELS.CHECK_FOR_UPDATES);
        ipcMain.removeHandler(UPDATE_CHANNELS.DOWNLOAD_UPDATE);
        ipcMain.removeHandler(UPDATE_CHANNELS.QUIT_AND_INSTALL);
        ipcMain.removeHandler(UPDATE_CHANNELS.GET_APP_VERSION);
        ipcMain.removeHandler(UPDATE_CHANNELS.GET_VERSION_COMPATIBILITY_INFO);

        // Dataverse handlers
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.RETRIEVE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.RETRIEVE_MULTIPLE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.EXECUTE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.FETCH_XML_QUERY);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_ENTITY_METADATA);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_ALL_ENTITIES_METADATA);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_ENTITY_RELATED_METADATA);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_SOLUTIONS);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.QUERY_DATA);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_MULTIPLE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_MULTIPLE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.PUBLISH_CUSTOMIZATIONS);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_ENTITY_SET_NAME);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.ASSOCIATE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DISASSOCIATE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DEPLOY_SOLUTION);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_IMPORT_JOB_STATUS);
        // Metadata operations
        ipcMain.removeHandler(DATAVERSE_CHANNELS.BUILD_LABEL);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.GET_ATTRIBUTE_ODATA_TYPE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_ENTITY_DEFINITION);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_ENTITY_DEFINITION);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE_ENTITY_DEFINITION);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_ATTRIBUTE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_ATTRIBUTE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE_ATTRIBUTE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_POLYMORPHIC_LOOKUP_ATTRIBUTE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_RELATIONSHIP);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_RELATIONSHIP);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE_RELATIONSHIP);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.CREATE_GLOBAL_OPTION_SET);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_GLOBAL_OPTION_SET);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE_GLOBAL_OPTION_SET);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.INSERT_OPTION_VALUE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.UPDATE_OPTION_VALUE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.DELETE_OPTION_VALUE);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.ORDER_OPTION);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.EXECUTE_BATCH);
        ipcMain.removeHandler(DATAVERSE_CHANNELS.EXECUTE_TRANSACTION);
        ipcMain.removeHandler(DATAVERSE_HEADER_CONSENT_CHANNELS.RESPOND);
        ipcMain.removeHandler(DATAVERSE_HEADER_CONSENT_CHANNELS.GET_ALL);
        ipcMain.removeHandler(DATAVERSE_HEADER_CONSENT_CHANNELS.REVOKE);
        ipcMain.removeHandler(NATIVE_WORKER_CONSENT_CHANNELS.GET_ALL);
        ipcMain.removeHandler(NATIVE_WORKER_CONSENT_CHANNELS.REVOKE);
        ipcMain.removeHandler(NATIVE_WORKER_CONSENT_CHANNELS.RESPOND);

        // Power Platform handlers
        ipcMain.removeHandler(POWERPLATFORM_CHANNELS.REQUEST);
        ipcMain.removeHandler(POWERPLATFORM_CHANNELS.REQUEST_RAW);
        ipcMain.removeHandler(AZURE_CHANNELS.INVOKE);
        ipcMain.removeHandler(AZURE_CHANNELS.CANCEL);

        // Agent invocation logging handlers
        ipcMain.removeHandler(AGENT_INVOCATION_CHANNELS.GET_LOGS);
        ipcMain.removeHandler(AGENT_INVOCATION_CHANNELS.CLEAR_LOGS);
        // MCP server handlers
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.GET_DETAILS);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.GET_CLIENT_CONFIG_STATUSES);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.GET_JOB_STATUS);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.CLEAR_LOGS);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.GET_JOB_STATUS);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.CLEAR_LOGS);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.START);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.STOP);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.CONFIGURE_CLAUDE_DESKTOP);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.CONFIGURE_VSCODE);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.DISCONNECT_CLAUDE_DESKTOP);
        ipcMain.removeHandler(MCP_SERVER_CHANNELS.DISCONNECT_VSCODE);
    }

    /**
     * Set up IPC handlers for communication with renderer
     */
    private parseAndValidateExternalUrl(url: unknown, allowedProtocols: Set<string>, operation: "openExternal" | "openInConnectionBrowser"): URL | null {
        if (typeof url !== "string") {
            logWarn(`Blocked ${operation} call with non-string url`, { urlType: typeof url });
            return null;
        }

        let parsedUrl: URL;
        try {
            parsedUrl = new URL(url);
        } catch {
            logWarn(`Blocked ${operation} call with invalid url`, { url });
            return null;
        }

        if (!allowedProtocols.has(parsedUrl.protocol)) {
            logWarn(`Blocked ${operation} call with disallowed protocol`, { url, protocol: parsedUrl.protocol });
            return null;
        }

        return parsedUrl;
    }

    private async withDataverseRequest<T>(
        event: IpcMainInvokeEvent,
        operation: string,
        connectionTarget: ConnectionTarget | undefined,
        additionalHeaders: Record<string, string> | undefined,
        callback: (connectionId: string) => Promise<T>,
    ): Promise<T> {
        const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, operation, additionalHeaders);
        const connectionId = resolveToolConnectionForRequest(this.toolWindowManager, event.sender.id, connectionTarget);
        return this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => callback(connectionId));
    }

    private getMetadataConsentHeaders(options?: MetadataOperationOptions, additionalHeaders?: Record<string, string>): Record<string, string> {
        const optionHeaders: Record<string, string> = {};
        if (options?.solutionUniqueName) optionHeaders["MSCRM.SolutionUniqueName"] = options.solutionUniqueName;
        if (options?.mergeLabels !== undefined) optionHeaders["MSCRM.MergeLabels"] = String(options.mergeLabels);
        if (options?.consistencyStrong) optionHeaders.Consistency = "Strong";
        return mergeDataverseHeaders(optionHeaders, additionalHeaders);
    }

    private setupIpcHandlers(): void {
        // Remove existing handlers first to prevent duplicate registration errors
        // This is necessary on macOS where the app doesn't quit when windows are closed
        this.removeIpcHandlers();
        registerWorkerToolIpcHandlers(ipcMain, this.workerBrokerManager);

        ipcMain.handle(UTIL_CHANNELS.WINDOW_MINIMIZE, (event) => {
            BrowserWindow.fromWebContents(event.sender)?.minimize();
        });

        ipcMain.handle(UTIL_CHANNELS.WINDOW_TOGGLE_MAXIMIZE, (event) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            if (!window) return false;

            if (window.isMaximized()) {
                window.unmaximize();
            } else {
                window.maximize();
            }

            return window.isMaximized();
        });

        ipcMain.handle(UTIL_CHANNELS.WINDOW_CLOSE, (event) => {
            BrowserWindow.fromWebContents(event.sender)?.close();
        });

        ipcMain.handle(UTIL_CHANNELS.WINDOW_IS_MAXIMIZED, (event) => {
            return BrowserWindow.fromWebContents(event.sender)?.isMaximized() ?? false;
        });

        ipcMain.handle(UTIL_CHANNELS.WINDOW_IS_FULL_SCREEN, (event) => {
            return BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false;
        });

        ipcMain.handle(UTIL_CHANNELS.WINDOW_OPEN_MENU, (event, menuLabel: string, x: number, y: number) => {
            const window = BrowserWindow.fromWebContents(event.sender);
            const menu = Menu.getApplicationMenu();
            const menuItem = menu?.items.find((item) => item.label === menuLabel);
            if (!window || !menuItem?.submenu) return;

            menuItem.submenu.popup({ window, x, y });
        });

        // Settings handlers
        ipcMain.handle(SETTINGS_CHANNELS.GET_USER_SETTINGS, () => {
            return this.settingsManager.getUserSettings();
        });

        ipcMain.handle(SETTINGS_CHANNELS.UPDATE_USER_SETTINGS, async (_, settings) => {
            this.settingsManager.updateUserSettings(settings);
            if (Object.prototype.hasOwnProperty.call(settings, "proxy")) {
                this.proxyManager.applyProxyEnvironment();
            }
            if (Object.prototype.hasOwnProperty.call(settings, "sentryTelemetryConsent")) {
                const currentSentryConsent = this.settingsManager.getSentryTelemetryConsent();
                const sentryInitialized = await applyMainSentryConsent(
                    currentSentryConsent,
                    currentSentryConsent === "yes" || currentSentryConsent === "no" ? this.installIdManager.getInstallId() : undefined,
                );
                if (sentryInitialized) await this.trackSentryReleaseLifecycle(currentSentryConsent);
            }
            this.api.emitEvent(ToolBoxEvent.SETTINGS_UPDATED, settings);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_SETTING, (event, key) => {
            return this.settingsManager.getSetting(key);
        });

        ipcMain.handle(SETTINGS_CHANNELS.SET_SETTING, async (event, key, value) => {
            this.settingsManager.setSetting(key, value);
            if (key === "proxy") {
                this.proxyManager.applyProxyEnvironment();
            }
            if (key === "sentryTelemetryConsent") {
                const currentSentryConsent = this.settingsManager.getSentryTelemetryConsent();
                const sentryInitialized = await applyMainSentryConsent(
                    currentSentryConsent,
                    currentSentryConsent === "yes" || currentSentryConsent === "no" ? this.installIdManager.getInstallId() : undefined,
                );
                if (sentryInitialized) await this.trackSentryReleaseLifecycle(currentSentryConsent);
            }
        });

        // MCP access token handler
        ipcMain.handle(SETTINGS_CHANNELS.GET_MCP_ACCESS_TOKEN, () => {
            return this.settingsManager.getMcpAccessToken();
        });

        // Favorite tools
        ipcMain.handle(SETTINGS_CHANNELS.ADD_FAVORITE_TOOL, (_, toolId) => {
            return this.settingsManager.addFavoriteTool(toolId);
        });

        // Agent invocation logs (main UI only)
        ipcMain.handle(AGENT_INVOCATION_CHANNELS.GET_LOGS, () => {
            const persistedLogs = readLogEntries();
            const persistedCorrelationIds = new Set(persistedLogs.flatMap((entry) => (entry.correlationId ? [entry.correlationId] : [])));
            const activeLogs = this.mcpServerManager
                .getActiveJobs()
                .filter((job) => !persistedCorrelationIds.has(job.jobId))
                .map((job) => ({
                    timestamp: job.createdAt,
                    toolId: job.toolId,
                    toolName: job.toolName,
                    connectionId: null,
                    prefillSummary: "",
                    outcome: "in-progress" as const,
                    correlationId: job.jobId,
                }));

            return [...activeLogs, ...persistedLogs].sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        });

        ipcMain.handle(AGENT_INVOCATION_CHANNELS.CLEAR_LOGS, () => {
            clearLogEntries();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.GET_DETAILS, () => {
            return this.mcpServerManager.getServerDetails();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.GET_CLIENT_CONFIG_STATUSES, async () => {
            return await this.mcpServerManager.getClientConfigStatuses();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.GET_JOB_STATUS, (_, jobId: string) => {
            return this.mcpServerManager.getJobStatus(jobId);
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.CLEAR_LOGS, () => {
            clearLogEntries();
            this.mcpServerManager.clearLogs();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.START, async () => {
            await this.mcpServerManager.start();
            this.trayManager?.refreshContextMenu();
            return this.mcpServerManager.getServerDetails();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.STOP, async () => {
            await this.mcpServerManager.stop();
            this.trayManager?.refreshContextMenu();
            return this.mcpServerManager.getServerDetails();
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.CONFIGURE_CLAUDE_DESKTOP, async () => {
            const result = await this.mcpServerManager.configureClient("claude-desktop");
            this.trayManager?.refreshContextMenu();
            return result;
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.CONFIGURE_VSCODE, async () => {
            const result = await this.mcpServerManager.configureClient("vscode");
            this.trayManager?.refreshContextMenu();
            return result;
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.DISCONNECT_CLAUDE_DESKTOP, async () => {
            return await this.mcpServerManager.disconnectClient("claude-desktop");
        });

        ipcMain.handle(MCP_SERVER_CHANNELS.DISCONNECT_VSCODE, async () => {
            return await this.mcpServerManager.disconnectClient("vscode");
        });

        ipcMain.handle(SETTINGS_CHANNELS.REMOVE_FAVORITE_TOOL, (_, toolId) => {
            return this.settingsManager.removeFavoriteTool(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_FAVORITE_TOOLS, () => {
            return this.settingsManager.getFavoriteTools();
        });

        ipcMain.handle(SETTINGS_CHANNELS.IS_FAVORITE_TOOL, (_, toolId) => {
            return this.settingsManager.isFavoriteTool(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.TOGGLE_FAVORITE_TOOL, (_, toolId) => {
            return this.settingsManager.toggleFavoriteTool(toolId);
        });

        // Connection handlers
        ipcMain.handle(CONNECTION_CHANNELS.ADD_CONNECTION, (_, connection) => {
            this.connectionsManager.addConnection(connection);
            this.api.emitEvent(ToolBoxEvent.CONNECTION_CREATED, connection);
        });

        ipcMain.handle(CONNECTION_CHANNELS.UPDATE_CONNECTION, (_, id, updates) => {
            this.connectionsManager.updateConnection(id, updates);
            this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id, updates });
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_CONNECTION_DELETE_BLOCKER, (_, id) => {
            return this.toolWindowManager?.getConnectionDeletionBlocker(id) ?? null;
        });

        ipcMain.handle(CONNECTION_CHANNELS.DELETE_CONNECTION, (_, id) => {
            if (isExternalConnectionId(id)) throw new Error("Connections provided by extensions cannot be deleted.");
            const deletionBlocker = this.toolWindowManager?.getConnectionDeletionBlocker(id) ?? null;
            if (deletionBlocker) throw new Error(deletionBlocker);
            this.connectionsManager.deleteConnection(id);
            this.settingsManager.removeConnectionFromToolSlots(id);
            this.api.emitEvent(ToolBoxEvent.CONNECTION_DELETED, { id });
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_CONNECTIONS, () => {
            return this.connectionsManager.getConnections();
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_CONNECTION_BY_ID, (event, connectionId: string) => {
            return this.connectionsManager.getConnectionById(connectionId);
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_CATEGORIES, () => {
            const connections = this.connectionsManager.getLocalConnections();
            const categoryMap = new Map<string, string | undefined>();
            for (const conn of connections) {
                if (conn.category && !categoryMap.has(conn.category)) {
                    categoryMap.set(conn.category, conn.categoryColor);
                }
            }
            return Array.from(categoryMap.entries())
                .map(([name, color]) => ({ name, color }))
                .sort((a, b) => a.name.localeCompare(b.name));
        });

        ipcMain.handle(CONNECTION_CHANNELS.SET_ACTIVE_CONNECTION, async (_, id) => {
            const connection = this.connectionsManager.getConnectionById(id);
            if (!connection) {
                throw new Error("Connection not found");
            }

            // Extension-provided connections always go through the provider's authentication flow when opened
            if (connection.authenticationType === "external") {
                logInfo(`[ConnectionAuth] Authenticating extension-provided connection: ${connection.name} (${id})`);
                try {
                    await this.connectionsManager.authenticateExternalConnection(id, "connect");
                } catch (error) {
                    throw new Error(`Authentication failed: ${(error as Error).message}`);
                }
                this.notifiedExpiredTokens.clear();
                this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id, isActive: true });
                return;
            }

            // Determine authentication strategy based on token state
            // Similar to DataverseManager, we proactively refresh tokens expiring within 5 minutes
            let tokenState: "valid" | "needs-refresh" | "needs-auth" = "needs-auth";

            if (connection.accessToken && connection.tokenExpiry) {
                const expiryDate = new Date(connection.tokenExpiry);

                // Validate date parsing
                if (isNaN(expiryDate.getTime())) {
                    logInfo(`[ConnectionAuth] Invalid token expiry date for connection: ${connection.name} (${id})`);
                    tokenState = "needs-auth";
                } else {
                    const now = new Date();
                    const timeUntilExpiry = expiryDate.getTime() - now.getTime();

                    // Token is valid if it won't expire in the next 5 minutes (300,000ms)
                    if (timeUntilExpiry > 5 * 60 * 1000) {
                        tokenState = "valid";
                    } else {
                        // Token is expired or expiring soon - needs refresh
                        tokenState = "needs-refresh";
                    }
                }
            } else if (connection.refreshToken) {
                // No access token but has refresh token - try to refresh
                tokenState = "needs-refresh";
            }

            // Handle valid token - reuse it
            if (tokenState === "valid") {
                // Connection has a valid token with sufficient time remaining, no need to re-authenticate
                // Just update the lastUsedAt timestamp
                this.connectionsManager.updateConnection(id, {
                    lastUsedAt: new Date().toISOString(),
                });

                logInfo(`[ConnectionAuth] Reusing valid token for connection: ${connection.name} (${id})`);

                // Emit event to notify that connection is active
                this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id, isActive: true });
                return;
            }

            // Handle token refresh - attempt to refresh expired/expiring token
            if (tokenState === "needs-refresh") {
                logInfo(`[ConnectionAuth] Token expired or expiring soon, attempting refresh for connection: ${connection.name} (${id})`);
                try {
                    let authResult: { accessToken: string; refreshToken?: string; expiresOn: Date; msalAccountId?: string };

                    // Use appropriate refresh strategy based on auth type
                    if (connection.authenticationType === "interactive" && connection.msalAccountId) {
                        // MSAL silent acquisition for modern interactive connections
                        authResult = await this.authManager.acquireTokenSilently(connection);
                    } else if (connection.authenticationType === "clientSecret") {
                        // ConfidentialClientApplication for client secret (automatic caching)
                        authResult = await this.authManager.authenticateClientSecret(connection);
                    } else if (connection.refreshToken) {
                        // Manual refresh for username/password and legacy interactive
                        authResult = await this.authManager.refreshAccessToken(connection, connection.refreshToken);
                    } else {
                        // No refresh method available, fall through to full authentication
                        throw new Error("No refresh method available");
                    }

                    // Update the connection with new tokens
                    this.connectionsManager.updateConnectionTokens(id, {
                        accessToken: authResult.accessToken,
                        refreshToken: authResult.refreshToken,
                        expiresOn: authResult.expiresOn,
                        msalAccountId: authResult.msalAccountId,
                    });

                    // Clear notification tracking since token is refreshed
                    this.notifiedExpiredTokens.clear();

                    logInfo(`[ConnectionAuth] Token refreshed successfully for connection: ${connection.name} (${id})`);

                    this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id, isActive: true });
                    return;
                } catch (error) {
                    // Token refresh failed, fall through to full authentication
                    logInfo(`[ConnectionAuth] Token refresh failed, proceeding with full authentication: ${(error as Error).message}`);
                }
            }

            // No valid token exists or refresh failed, proceed with full authentication
            logInfo(`[ConnectionAuth] Authenticating connection: ${connection.name} (${id})`);

            // Authenticate based on the authentication type
            try {
                let authResult: { accessToken: string; refreshToken?: string; expiresOn: Date; msalAccountId?: string; environmentTenantId?: string };

                switch (connection.authenticationType) {
                    case "interactive":
                        authResult = await this.authManager.authenticateInteractive(connection);
                        break;
                    case "clientSecret":
                        authResult = await this.authManager.authenticateClientSecret(connection);
                        break;
                    case "usernamePassword":
                        authResult = await this.authManager.authenticateUsernamePassword(connection);
                        break;
                    case "connectionString":
                        // Connection string should have been parsed to its actual auth type
                        // This shouldn't happen, but handle it gracefully
                        throw new Error("Connection string must be parsed before authentication. Please edit the connection to set a specific authentication type.");
                    default:
                        throw new Error("Invalid authentication type");
                }

                // Set the connection with tokens (msalAccountId will be set for interactive auth)
                this.connectionsManager.updateConnectionTokens(id, {
                    accessToken: authResult.accessToken,
                    refreshToken: authResult.refreshToken,
                    expiresOn: authResult.expiresOn,
                    msalAccountId: authResult.msalAccountId,
                });
                if (authResult.environmentTenantId) {
                    this.connectionsManager.updateConnection(id, { tenantId: authResult.environmentTenantId }, { preserveAuthentication: true });
                }

                // Clear notification tracking since we have a new active connection
                this.notifiedExpiredTokens.clear();

                this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id, isActive: true });
            } catch (error) {
                throw new Error(`Authentication failed: ${(error as Error).message}`);
            }
        });

        // Test connection handler
        ipcMain.handle(CONNECTION_CHANNELS.TEST_CONNECTION, async (_, connection) => {
            try {
                await this.authManager.testConnection(connection);
                return { success: true };
            } catch (error) {
                return { success: false, error: (error as Error).message };
            }
        });
        // Check if connection token is expired
        ipcMain.handle(CONNECTION_CHANNELS.IS_TOKEN_EXPIRED, (_, connectionId) => {
            return this.connectionsManager.isConnectionTokenExpired(connectionId);
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_CONNECTION_PROVIDERS, () => {
            return this.connectionProviderManager.getProviders();
        });

        ipcMain.handle(CONNECTION_CHANNELS.REFRESH_CONNECTION_PROVIDERS, async () => {
            await this.connectionProviderManager.refreshConnections();
            return this.connectionProviderManager.getProviders();
        });

        const requireMainWindow = (event: IpcMainInvokeEvent): void => {
            if (event.sender !== this.mainWindow?.webContents || event.sender.isDestroyed()) throw new Error("Extension management requires the trusted main window");
        };
        ipcMain.handle(EXTENSION_CHANNELS.LIST, (event) => {
            requireMainWindow(event);
            return this.extensionManager.list();
        });
        ipcMain.handle(EXTENSION_CHANNELS.LOAD_LOCAL, async (event, rootPath: string) => {
            requireMainWindow(event);
            if (typeof rootPath !== "string") throw new Error("Invalid extension path");
            return this.extensionManager.loadLocal(rootPath);
        });
        ipcMain.handle(EXTENSION_CHANNELS.RELOAD, async (event, id: string) => {
            requireMainWindow(event);
            if (typeof id !== "string") throw new Error("Invalid extension ID");
            await this.extensionManager.reload(id);
        });
        ipcMain.handle(EXTENSION_CHANNELS.UNLOAD, async (event, id: string) => {
            requireMainWindow(event);
            if (typeof id !== "string") throw new Error("Invalid extension ID");
            await this.extensionManager.unload(id, async () => {
                this.connectionsManager.removeExtensionConnectionOverlays(id);
                await this.toolWindowManager?.removeExtensionConnections(id);
                this.settingsManager.removeExtensionConnectionSlots(id);
                this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { providerId: id, connectionsRefreshed: true });
            });
        });
        ipcMain.handle(EXTENSION_CHANNELS.REFRESH_PROVIDER, async (event, id: string) => {
            requireMainWindow(event);
            if (typeof id !== "string" || !this.connectionProviderManager.getProviders().some((provider) => provider.id === id)) throw new Error("Provider not found");
            await this.connectionProviderManager.refreshConnections(id);
        });
        ipcMain.handle(EXTENSION_CHANNELS.CATALOG, async (event) => {
            requireMainWindow(event);
            return this.extensionManager.catalogEntries();
        });
        ipcMain.handle(EXTENSION_CHANNELS.INSTALL, async (event, sourceId: string, id: string, version: string) => {
            requireMainWindow(event);
            if (typeof sourceId !== "string" || typeof id !== "string" || typeof version !== "string" || !version) throw new Error("Invalid extension catalog identity");
            return this.extensionManager.installFromCatalog(sourceId, id, version);
        });
        ipcMain.handle(EXTENSION_CHANNELS.INSTALL_NPM, async (event, spec: string) => {
            requireMainWindow(event);
            if (typeof spec !== "string") throw new Error("Invalid npm package name");
            return this.extensionManager.installNpm(spec);
        });
        ipcMain.handle(EXTENSION_CHANNELS.UPDATE, async (event, id: string) => {
            requireMainWindow(event);
            if (typeof id !== "string") throw new Error("Invalid extension ID");
            return this.extensionManager.update(id);
        });

        // Re-authenticate connection (refresh token flow)
        ipcMain.handle(CONNECTION_CHANNELS.REFRESH_TOKEN, async (_, connectionId) => {
            const connection = this.connectionsManager.getConnectionById(connectionId);
            if (!connection) {
                throw new Error("Connection not found");
            }

            try {
                // Extension-provided connections are refreshed by their provider
                if (connection.authenticationType === "external") {
                    await this.connectionsManager.authenticateExternalConnection(connectionId, "refresh");
                    this.notifiedExpiredTokens.clear();
                    this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id: connectionId, tokenRefreshed: true });
                    return { success: true };
                }

                // Use MSAL silent acquisition for interactive auth with MSAL account
                if (connection.authenticationType === "interactive" && connection.msalAccountId) {
                    const tokenResult = await this.authManager.acquireTokenSilently(connection);

                    // Update connection with new token
                    this.connectionsManager.updateConnectionTokens(connectionId, {
                        accessToken: tokenResult.accessToken,
                        refreshToken: connection.refreshToken, // Keep existing refresh token
                        expiresOn: tokenResult.expiresOn,
                    });

                    // Clear notification tracking for this connection since token is refreshed
                    this.notifiedExpiredTokens.clear();

                    this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id: connectionId, tokenRefreshed: true });

                    return { success: true };
                }

                // For client secret, use MSAL ConfidentialClientApplication (automatic token caching)
                if (connection.authenticationType === "clientSecret") {
                    const authResult = await this.authManager.authenticateClientSecret(connection);

                    // Update connection with new token
                    this.connectionsManager.updateConnectionTokens(connectionId, {
                        accessToken: authResult.accessToken,
                        refreshToken: undefined, // Client credentials don't use refresh tokens
                        expiresOn: authResult.expiresOn,
                    });

                    // Clear notification tracking for this connection since token is refreshed
                    this.notifiedExpiredTokens.clear();

                    this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id: connectionId, tokenRefreshed: true });

                    return { success: true };
                }

                // For username/password with MSAL account ID, use silent token acquisition
                if (connection.authenticationType === "usernamePassword" && connection.msalAccountId) {
                    const tokenResult = await this.authManager.acquireTokenSilently(connection);

                    // Update connection with new token
                    this.connectionsManager.updateConnectionTokens(connectionId, {
                        accessToken: tokenResult.accessToken,
                        refreshToken: undefined, // MSAL handles refresh internally
                        expiresOn: tokenResult.expiresOn,
                        msalAccountId: connection.msalAccountId,
                    });

                    // Clear notification tracking for this connection since token is refreshed
                    this.notifiedExpiredTokens.clear();

                    this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id: connectionId, tokenRefreshed: true });

                    return { success: true };
                }

                // For legacy username/password and interactive without MSAL, use manual refresh with refresh token
                if (!connection.refreshToken) {
                    throw new Error(`No refresh token available for '${connection.name}'. Please reconnect.`);
                }

                const authResult = await this.authManager.refreshAccessToken(connection, connection.refreshToken);

                // Update the connection with new tokens
                this.connectionsManager.updateConnectionTokens(connectionId, {
                    accessToken: authResult.accessToken,
                    refreshToken: authResult.refreshToken,
                    expiresOn: authResult.expiresOn,
                });

                // Clear notification tracking for this connection since token is refreshed
                this.notifiedExpiredTokens.clear();

                this.api.emitEvent(ToolBoxEvent.CONNECTION_UPDATED, { id: connectionId, tokenRefreshed: true });

                return { success: true };
            } catch (error) {
                const errorMessage = `Failed to refresh token for connection '${connection.name}': ${(error as Error).message}`;
                logError(error instanceof Error ? error : new Error(String(error)));
                throw new Error(errorMessage);
            }
        });

        // Browser detection handlers
        ipcMain.handle(CONNECTION_CHANNELS.CHECK_BROWSER_INSTALLED, (_, browserType: string) => {
            return this.browserManager.isBrowserInstalled(browserType);
        });

        ipcMain.handle(CONNECTION_CHANNELS.GET_BROWSER_PROFILES, (_, browserType: string) => {
            return this.browserManager.getBrowserProfiles(browserType);
        });

        ipcMain.handle(CONNECTION_CHANNELS.CONFIGURE_APP_REGISTRATION, async (_, requestRaw: unknown) => {
            let clientId = "";
            let includePowerPlatformPermissions = true;
            let generateOnly = false;

            if (typeof requestRaw === "string") {
                clientId = requestRaw.trim();
            } else if (requestRaw && typeof requestRaw === "object") {
                const request = requestRaw as { clientId?: unknown; includePowerPlatformPermissions?: unknown; generateOnly?: unknown };
                clientId = typeof request.clientId === "string" ? request.clientId.trim() : "";
                includePowerPlatformPermissions = request.includePowerPlatformPermissions === true;
                generateOnly = request.generateOnly === true;
            }

            if (!clientId) {
                return {
                    success: false,
                    message: "Client ID is required before app registration can be configured.",
                    script: this.buildConfigureAppRegistrationScript("[your-client-id]", includePowerPlatformPermissions),
                };
            }

            if (!/^[0-9a-fA-F-]{32,36}$/.test(clientId)) {
                return {
                    success: false,
                    message: "Client ID format is invalid. Provide a valid Entra application (client) ID.",
                    script: this.buildConfigureAppRegistrationScript(clientId, includePowerPlatformPermissions),
                };
            }

            const script = this.buildConfigureAppRegistrationScript(clientId, includePowerPlatformPermissions);
            if (generateOnly) {
                return {
                    success: true,
                    message: "App registration script generated successfully.",
                    script,
                };
            }

            const result = await this.executePowerShellScript(script);

            if (result.success) {
                return {
                    success: true,
                    message: "App registration was configured successfully.",
                    script,
                };
            }

            return {
                success: false,
                message: result.errorMessage,
                script,
                stdout: result.stdout,
                stderr: result.stderr,
            };
        });

        // Export connections handler
        ipcMain.handle(CONNECTION_CHANNELS.EXPORT_CONNECTIONS, (_, ids?: string[]) => {
            return this.connectionsManager.exportConnections(ids);
        });

        // Import connections handler
        ipcMain.handle(CONNECTION_CHANNELS.IMPORT_CONNECTIONS, (_, data: unknown) => {
            return this.connectionsManager.importConnections(data);
        });

        // Tool handlers
        ipcMain.handle(TOOL_CHANNELS.GET_ALL_TOOLS, () => {
            return this.toolManager.getAllTools();
        });

        ipcMain.handle(TOOL_CHANNELS.GET_TOOL, (_, toolId: string) => {
            return this.toolManager.getTool(toolId);
        });

        ipcMain.handle(TOOL_CHANNELS.RESOLVE_INVOCATION_TARGET, (event, targetIdentifier: string, callerInstanceId: string) => {
            try {
                if (!this.toolWindowManager || this.toolWindowManager.getInstanceIdByWebContents(event.sender.id) !== callerInstanceId) {
                    throw new Error("Invocation caller does not match the sending tool instance");
                }

                const tool = this.toolManager.resolveInvocationTarget(targetIdentifier);
                const logContext = { callerInstanceId, targetIdentifier, resolvedToolId: tool?.id };
                if (tool) {
                    logInfo("[ToolInvocation] Target tool resolved", logContext);
                } else {
                    logWarn("[ToolInvocation] Target tool was not found", logContext);
                    captureMessage("Inter-tool invocation target was not found", "warning", {
                        tags: { operation: "resolveInvocationTarget", failure_stage: "target_resolution" },
                        extra: logContext,
                    });
                    this.api.showNotification({
                        title: "Tool Not Found",
                        body: "The requested tool is not installed or available.",
                        type: "warning",
                    });
                }
                return tool;
            } catch (error) {
                const lookupError = error instanceof Error ? error : new Error(String(error));
                const logContext = { callerInstanceId, targetIdentifier };
                logError("[ToolInvocation] Target tool lookup failed", { ...logContext, error: lookupError.message });
                captureException(lookupError, {
                    tags: { operation: "resolveInvocationTarget", failure_stage: "target_resolution" },
                    extra: logContext,
                });
                this.api.showNotification({
                    title: "Tool Lookup Failed",
                    body: "Failed to resolve the requested tool.",
                    type: "error",
                });
                throw error;
            }
        });

        ipcMain.handle(TOOL_CHANNELS.LOAD_TOOL, async (_, packageName) => {
            return await this.toolManager.loadTool(packageName);
        });

        ipcMain.handle(TOOL_CHANNELS.UNLOAD_TOOL, (_, toolId) => {
            this.toolManager.unloadTool(toolId);
        });

        // Registry-based tool installation (new primary method)
        const installations = new ToolInstallationCoordinator({
            mainSender: () => this.mainWindow?.webContents,
            installed: () =>
                this.toolManager.getAllTools().map((tool) => ({
                    id: tool.id,
                    npmPackageName: tool.npmPackageName ?? this.toolManager.getInstalledManifestSync(tool.id)?.packageName,
                })),
            registry: () => this.toolManager.fetchAvailableTools(),
            mutate: (toolId, action) => this.workerBrokerManager.withToolMutation(toolId, action),
        });
        ipcMain.handle(TOOL_CHANNELS.INSTALL_TOOL_FROM_REGISTRY, async (event, toolId) => {
            return installations.install(event.sender, toolId, "registry", async (canonicalId) => {
                const manifest = await this.toolManager.installToolFromRegistry(canonicalId);
                const tool = await this.toolManager.loadTool(manifest.id);
                this.settingsManager.addInstalledTool(manifest.id);
                return { manifest, tool };
            });
        });

        // Fetch available tools from registry (throws when every enabled marketplace source fails)
        ipcMain.handle(TOOL_CHANNELS.FETCH_REGISTRY_TOOLS, async (_, options?: { forceRefresh?: boolean }) => {
            return await this.toolManager.fetchAvailableTools({ forceRefresh: options?.forceRefresh === true });
        });

        // Failed or degraded marketplace sources from the last successful registry fetch
        ipcMain.handle(TOOL_CHANNELS.GET_REGISTRY_ISSUES, () => {
            return this.toolManager.getRegistryManager().getRegistryIssues();
        });

        // Interactive Microsoft Entra sign-in for an authenticated private marketplace source
        ipcMain.handle(TOOL_CHANNELS.SIGN_IN_MARKETPLACE_SOURCE, async (event, sourceId: string) => {
            if (event.sender !== this.mainWindow?.webContents) throw new Error("Marketplace sign-in is only available to the main window.");
            const source = this.settingsManager.getMarketplaceSources().find((candidate) => candidate.id === sourceId);
            if (!source?.auth) throw new Error("This marketplace source does not use Microsoft Entra authentication.");
            await this.authManager.acquireMarketplaceToken(source.id, source.auth, { interactive: true });
        });

        // Fetch community resource links from Supabase (returns null on failure; renderer falls back to bundled data)
        ipcMain.handle(TOOL_CHANNELS.FETCH_COMMUNITY_LINKS, async () => {
            return await this.toolManager.fetchCommunityLinks();
        });

        ipcMain.handle(TOOL_CHANNELS.FETCH_SPONSORS, async () => {
            try {
                const response = await fetch("https://www.powerplatformtoolbox.com/api/sponsors", { signal: AbortSignal.timeout(15000) });
                if (!response.ok) {
                    throw new Error(`Failed to fetch sponsors: ${response.status} ${response.statusText}`);
                }
                return await response.json();
            } catch (error) {
                logError("Failed to fetch homepage sponsors", error);
                throw error;
            }
        });

        // Fetch known capability tags from Supabase (with built-in fallback)
        ipcMain.handle(TOOL_CHANNELS.GET_KNOWN_CAPABILITY_TAGS, async () => {
            return await this.toolManager.getKnownCapabilityTags();
        });

        // Check for tool updates
        ipcMain.handle(TOOL_CHANNELS.CHECK_TOOL_UPDATES, async (_, toolId) => {
            // DEV MOCK: randomly flag ~50% of tools as having an update available
            if (process.env.NODE_ENV === "development" && process.env.MOCK_UPDATES === "true") {
                const hasMockUpdate = Math.random() < 0.5;
                if (hasMockUpdate) {
                    return { hasUpdate: true, latestVersion: "99.0.0" };
                }
                return { hasUpdate: false };
            }
            return await this.toolManager.checkForUpdates(toolId);
        });

        // Update a tool to the latest version
        ipcMain.handle(TOOL_CHANNELS.UPDATE_TOOL, async (event, toolId) => {
            if (event.sender !== this.mainWindow?.webContents || event.sender.isDestroyed()) throw new Error("Tool mutation requires the trusted main window");
            const manifest = await this.workerBrokerManager.withToolMutation(toolId, async () => {
                // Stop any connection provider processes this tool contributed before its directory gets
                // replaced; otherwise a still-running provider process (cwd locked to the old directory on
                // Windows) can make the rename/overwrite fail with EBUSY/EPERM. `tool:loaded` re-registers
                // providers from the new directory once the update finishes loading the tool.
                await this.connectionProviderManager.unregisterExtension(toolId);
                return this.toolManager.updateTool(toolId);
            });
            const maxConnections = resolveConnectionSlots(manifest.features).max;
            if (this.settingsManager.limitToolConnectionSlots(toolId, maxConnections)) {
                this.api.showNotification({
                    title: "Connection Assignments Updated",
                    body: `${manifest.name} now supports at most ${maxConnections} connections. Assignments above that limit were removed.`,
                    type: "warning",
                });
            }
            return manifest;
        });

        // Check if a tool is currently updating
        ipcMain.handle(TOOL_CHANNELS.IS_TOOL_UPDATING, (_, toolId) => {
            return this.toolManager.isToolUpdating(toolId);
        });

        // Check whether a beta (pre-release) npm package version is available
        ipcMain.handle(TOOL_CHANNELS.CHECK_BETA_PACKAGE, async (_, npmPackageName: string) => {
            return await this.toolManager.checkBetaPackage(npmPackageName);
        });

        // Install the beta (pre-release) npm package for a registry tool
        ipcMain.handle(TOOL_CHANNELS.INSTALL_PRERELEASE_TOOL, async (event, npmPackageName: string) => {
            return installations.install(event.sender, npmPackageName, "npm", async (canonicalPackage) => {
                const tool = await this.toolManager.installPrereleaseToolFromNpm(canonicalPackage);
                this.settingsManager.addInstalledTool(tool.id);
                return tool;
            });
        });

        // Submit (or update) this install's star rating/comment for a tool
        ipcMain.handle(TOOL_CHANNELS.SUBMIT_TOOL_RATING, async (_, toolId: string, rating: number, comment?: string, toolVersion?: string) => {
            if (typeof toolId !== "string" || !toolId) {
                throw new Error("A tool is required to submit a review.");
            }
            if (!Number.isInteger(rating) || rating < 1 || rating > 5) {
                throw new Error("Rating must be an integer between 1 and 5");
            }
            const trimmedComment = typeof comment === "string" ? comment.trim().slice(0, 500) : undefined;
            const aggregate = await this.toolManager.submitToolRating(toolId, rating, trimmedComment || undefined, toolVersion);
            this.settingsManager.setMyToolRating(toolId, rating, trimmedComment || undefined);
            return aggregate;
        });

        // Resolve installation state (and installed version) used to gate reviews
        ipcMain.handle(TOOL_CHANNELS.GET_TOOL_REVIEW_CONTEXT, (_, toolId: string) => {
            return this.toolManager.getToolReviewContext(toolId);
        });

        // Get this install's previously submitted rating/comment for a tool, if any
        ipcMain.handle(TOOL_CHANNELS.GET_MY_TOOL_RATING, (_, toolId: string) => {
            return this.settingsManager.getMyToolRating(toolId) ?? null;
        });

        // Submit a "Report a Concern" for a tool (spam, unsafe code, community-values violations, etc.)
        ipcMain.handle(TOOL_REPORT_CHANNELS.SUBMIT_CONCERN, async (_, report: ToolConcernReportSubmission) => {
            const result = await this.toolManager.submitConcernReport(report);
            if (result.success) {
                this.settingsManager.addReportedToolConcern(report.toolId);
            }
            return result;
        });

        // Check whether this install has already reported a concern for a tool
        ipcMain.handle(TOOL_REPORT_CHANNELS.HAS_REPORTED_CONCERN, (_, toolId: string) => {
            return this.settingsManager.hasReportedToolConcern(toolId);
        });

        ipcMain.handle(TOOL_IDEA_CHANNELS.FETCH, async () => {
            return this.toolManager.fetchToolIdeas();
        });

        ipcMain.handle(TOOL_IDEA_CHANNELS.SUBMIT, async (_, idea: ToolIdeaSubmission) => {
            await this.toolManager.submitToolIdea(validateIdeaSubmission(idea));
        });

        ipcMain.handle(TOOL_IDEA_CHANNELS.UPVOTE, async (_, ideaId: string) => {
            return this.toolManager.upvoteToolIdea(ideaId);
        });

        ipcMain.handle(TOOL_IDEA_CHANNELS.REMOVE_VOTE, async (_, ideaId: string) => {
            return this.toolManager.removeToolIdeaVote(ideaId);
        });

        // Debug mode only - npm-based installation for tool developers
        ipcMain.handle(TOOL_CHANNELS.INSTALL_TOOL, async (event, packageName) => {
            return installations.install(event.sender, packageName, "npm", async (canonicalPackage) => {
                await this.toolManager.installToolForDebug(packageName);
                const tool = await this.toolManager.loadNpmTool(canonicalPackage);
                this.settingsManager.addInstalledTool(tool.id);
                return tool;
            });
        });

        ipcMain.handle(TOOL_CHANNELS.UNINSTALL_TOOL, async (event, packageName) => {
            if (event.sender !== this.mainWindow?.webContents || event.sender.isDestroyed()) throw new Error("Tool mutation requires the trusted main window");
            const tool = this.toolManager.resolveInvocationTarget(packageName);
            if (!tool) throw new Error("Tool uninstall target was not found");
            const targetId = tool.id;
            await this.workerBrokerManager.withToolMutation(targetId, async () => {
                // Stop any connection provider processes this tool contributed, and wait for them to actually
                // exit, before deleting its directory. Otherwise, on Windows, the provider process's cwd keeps
                // the directory locked and removal fails with EBUSY/EPERM.
                await this.connectionProviderManager.unregisterExtension(targetId);
                await this.toolManager.uninstallTool(targetId);
                this.settingsManager.removeInstalledTool(packageName);
                if (targetId !== packageName) this.settingsManager.removeInstalledTool(targetId);
            });
        });

        // Local tool development - load tool from local directory
        ipcMain.handle(TOOL_CHANNELS.LOAD_LOCAL_TOOL, async (_, localPath) => {
            const tool = await this.toolManager.loadLocalTool(localPath);
            return tool;
        });

        ipcMain.handle(TOOL_CHANNELS.GET_LOCAL_TOOL_WEBVIEW_HTML, (_, localPath) => {
            return this.toolManager.getLocalToolWebviewHtml(localPath);
        });

        ipcMain.handle(TOOL_CHANNELS.OPEN_DIRECTORY_PICKER, async () => {
            if (!this.mainWindow) {
                throw new Error("Main window not available");
            }

            const result = await dialog.showOpenDialog(this.mainWindow, {
                properties: ["openDirectory"],
                title: "Select Tool Directory",
                message: "Select the root directory of your tool (containing package.json)",
            });

            if (result.canceled || result.filePaths.length === 0) {
                return null;
            }

            return result.filePaths[0];
        });

        ipcMain.handle(TOOL_CHANNELS.GET_TOOL_WEBVIEW_HTML, (_, packageName) => {
            return this.toolManager.getToolWebviewHtml(packageName);
        });

        // Bundled tool icon SVG markup, so the renderer can show colour icons as images and
        // monochrome (currentColor) icons as theme masks. A mask on a pptb-webview:// URL is a
        // cross-origin load, which fails for that scheme. URLs (marketplace icons) return null.
        ipcMain.handle(TOOL_CHANNELS.GET_TOOL_ICON_SVG, (_, toolId: unknown, iconPath: unknown) => {
            if (typeof toolId !== "string" || typeof iconPath !== "string" || !iconPath) return null;
            try {
                const tool = this.toolManager.getAllTools().find((t) => t.id === toolId);
                const toolBaseDir = tool ? this.browserviewProtocolManager.getToolBaseDirectory(tool) : null;
                return toolBaseDir ? readToolIconSvg(toolBaseDir, iconPath) : null;
            } catch (error) {
                logWarn(`[ToolIcon] Could not load icon for ${toolId}: ${(error as Error).message}`);
                return null;
            }
        });

        ipcMain.handle(TOOL_CHANNELS.GET_TOOL_CONTEXT, (_, packageName, connectionUrl) => {
            return this.toolManager.getToolContext(packageName, connectionUrl);
        });

        // Tool settings handlers
        ipcMain.handle(SETTINGS_CHANNELS.GET_TOOL_SETTINGS, (_, toolId) => {
            return this.settingsManager.getToolSettings(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.UPDATE_TOOL_SETTINGS, (_, toolId, settings) => {
            this.settingsManager.updateToolSettings(toolId, settings);
        });

        // Context-aware tool settings handlers (for toolboxAPI)
        ipcMain.handle(SETTINGS_CHANNELS.TOOL_SETTINGS_GET_ALL, (_, toolId) => {
            return this.settingsManager.getToolSettings(toolId) || {};
        });

        ipcMain.handle(SETTINGS_CHANNELS.TOOL_SETTINGS_GET, (_, toolId, key) => {
            const settings = this.settingsManager.getToolSettings(toolId);
            return settings ? settings[key] : undefined;
        });

        ipcMain.handle(SETTINGS_CHANNELS.TOOL_SETTINGS_SET, (_, toolId, key, value) => {
            const settings = this.settingsManager.getToolSettings(toolId) || {};
            settings[key] = value;
            this.settingsManager.updateToolSettings(toolId, settings);
        });

        ipcMain.handle(SETTINGS_CHANNELS.TOOL_SETTINGS_SET_ALL, (_, toolId, settings) => {
            this.settingsManager.updateToolSettings(toolId, settings);
        });

        // CSP consent handlers
        ipcMain.handle(SETTINGS_CHANNELS.HAS_CSP_CONSENT, (_, toolId) => {
            return this.settingsManager.hasCspConsent(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GRANT_CSP_CONSENT, (_, toolId, requiredDomains?: string[], approvedOptionalDomains?: string[], seenOptionalDomains?: string[]) => {
            this.settingsManager.grantCspConsent(toolId, requiredDomains, approvedOptionalDomains, seenOptionalDomains);
        });

        ipcMain.handle(SETTINGS_CHANNELS.REVOKE_CSP_CONSENT, (_, toolId) => {
            this.settingsManager.revokeCspConsent(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_CSP_CONSENTS, () => {
            return this.settingsManager.getCspConsents();
        });

        ipcMain.handle(DATAVERSE_HEADER_CONSENT_CHANNELS.GET_ALL, (event) => {
            if (event.sender.id !== this.mainWindow?.webContents.id) throw new Error("Dataverse consent history is restricted to the main application");
            return this.settingsManager.getDataverseHeaderConsents();
        });

        ipcMain.handle(NATIVE_WORKER_CONSENT_CHANNELS.GET_ALL, (event) => {
            if (event.sender !== this.mainWindow?.webContents) throw new Error("Native worker consent is restricted to the main application");
            return this.nativeWorkerConsentManager.getAll(event.sender);
        });
        ipcMain.handle(NATIVE_WORKER_CONSENT_CHANNELS.REVOKE, (event, fingerprint: string) => {
            if (event.sender !== this.mainWindow?.webContents) throw new Error("Native worker consent is restricted to the main application");
            this.nativeWorkerConsentManager.revoke(event.sender, fingerprint);
        });
        ipcMain.handle(NATIVE_WORKER_CONSENT_CHANNELS.RESPOND, (event, requestId: string, decision: NativeWorkerConsentDecision) => {
            if (event.sender !== this.mainWindow?.webContents) throw new Error("Native worker consent is restricted to the main application");
            return this.nativeWorkerConsentManager.respond(event.sender, requestId, decision);
        });

        ipcMain.handle(DATAVERSE_HEADER_CONSENT_CHANNELS.REVOKE, (event, toolId: string) => {
            if (event.sender.id !== this.mainWindow?.webContents.id) throw new Error("Dataverse consent revocation is restricted to the main application");
            this.settingsManager.revokeDataverseHeaderConsent(toolId);
        });

        ipcMain.handle(DATAVERSE_HEADER_CONSENT_CHANNELS.RESPOND, (event, requestId: string, decision: DataverseHeaderConsentDecision) => {
            if (event.sender.id !== this.mainWindow?.webContents.id) throw new Error("Dataverse consent responses are restricted to the main application");
            return this.dataverseHeaderConsentManager.respond(requestId, decision);
        });

        // Tool-Connection mapping handlers
        ipcMain.handle(SETTINGS_CHANNELS.SET_TOOL_CONNECTION, (_, toolId, connectionId) => {
            this.settingsManager.setToolConnection(toolId, connectionId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_TOOL_CONNECTION, (_, toolId) => {
            return this.settingsManager.getToolConnection(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION, (_, toolId) => {
            this.settingsManager.removeToolConnection(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_ALL_TOOL_CONNECTIONS, () => {
            return this.settingsManager.getAllToolConnections();
        });

        // Tool secondary connection management
        ipcMain.handle(SETTINGS_CHANNELS.SET_TOOL_SECONDARY_CONNECTION, (_, toolId: string, connectionId: string) => {
            this.settingsManager.setToolSecondaryConnection(toolId, connectionId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_TOOL_SECONDARY_CONNECTION, (_, toolId: string) => {
            return this.settingsManager.getToolSecondaryConnection(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.REMOVE_TOOL_SECONDARY_CONNECTION, (_, toolId: string) => {
            this.settingsManager.removeToolSecondaryConnection(toolId);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_ALL_TOOL_SECONDARY_CONNECTIONS, () => {
            return this.settingsManager.getAllToolSecondaryConnections();
        });

        ipcMain.handle(SETTINGS_CHANNELS.SET_TOOL_CONNECTION_SLOTS, (_, toolId: string, connectionIds: Array<string | null>) => {
            this.settingsManager.setToolConnectionSlots(toolId, connectionIds);
        });
        ipcMain.handle(SETTINGS_CHANNELS.GET_TOOL_CONNECTION_SLOTS, (_, toolId: string) => this.settingsManager.getToolConnectionSlots(toolId));
        ipcMain.handle(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION_SLOTS, (_, toolId: string) => this.settingsManager.removeToolConnectionSlots(toolId));

        // Recently used tools
        ipcMain.handle(SETTINGS_CHANNELS.ADD_LAST_USED_TOOL, (_, payload: LastUsedToolUpdate | string) => {
            if (typeof payload === "string") {
                this.settingsManager.addLastUsedTool({ toolId: payload });
                return;
            }

            this.settingsManager.addLastUsedTool(payload);
        });

        ipcMain.handle(SETTINGS_CHANNELS.GET_LAST_USED_TOOLS, () => {
            return this.settingsManager.getLastUsedTools();
        });

        ipcMain.handle(SETTINGS_CHANNELS.CLEAR_LAST_USED_TOOLS, () => {
            this.settingsManager.clearLastUsedTools();
        });

        // Webview protocol handler
        ipcMain.handle(TOOL_CHANNELS.GET_TOOL_WEBVIEW_URL, (_, toolId) => {
            return this.browserviewProtocolManager.buildToolUrl(toolId);
        });

        // Notification handler
        ipcMain.handle(UTIL_CHANNELS.SHOW_NOTIFICATION, (_, options) => {
            this.api.showNotification(options);
        });

        ipcMain.handle(UTIL_CHANNELS.SHOW_CONTEXT_MENU, async (event, request: NativeContextMenuRequest) => {
            const window = BrowserWindow.fromWebContents(event.sender) || this.mainWindow;
            if (!window || !request || !Array.isArray(request.items) || request.items.length === 0) {
                return null;
            }

            return await new Promise<string | null>((resolve) => {
                let settled = false;
                const settle = (value: string | null) => {
                    if (settled) {
                        return;
                    }
                    settled = true;
                    resolve(value);
                };

                const template: MenuItemConstructorOptions[] = request.items.map((item) => {
                    if (item.type === "separator") {
                        return { type: "separator" };
                    }

                    return {
                        label: item.label || "",
                        enabled: item.enabled !== false,
                        click: () => settle(item.id),
                    };
                });

                const menu = Menu.buildFromTemplate(template);
                const popupOptions: Electron.PopupOptions = {
                    window,
                    callback: () => settle(null),
                };

                menu.popup(popupOptions);
            });
        });

        // BrowserWindow modal handlers
        ipcMain.handle(UTIL_CHANNELS.SHOW_MODAL_WINDOW, (_, options: ModalWindowOptions) => {
            this.modalWindowManager?.showModal(options);
        });

        ipcMain.handle(UTIL_CHANNELS.CLOSE_MODAL_WINDOW, () => {
            this.modalWindowManager?.hideModal();
        });

        ipcMain.handle(UTIL_CHANNELS.SEND_MODAL_MESSAGE, (_, payload: ModalWindowMessagePayload) => {
            this.modalWindowManager?.sendMessageToModal(payload);
        });

        ipcMain.handle(UTIL_CHANNELS.RESTART_APP, () => {
            if (!this.quitCoordinator) throw new Error("Application shutdown is not ready");
            this.quitCoordinator.restart(() => app.relaunch());
        });

        // Clipboard handler
        ipcMain.handle(UTIL_CHANNELS.COPY_TO_CLIPBOARD, (_, text) => {
            this.api.copyToClipboard(text);
        });

        // Get current theme handler
        ipcMain.handle(UTIL_CHANNELS.GET_CURRENT_THEME, () => {
            const settings = this.settingsManager.getUserSettings();
            const theme = settings.theme || "system";

            // Resolve "system" to actual theme based on OS preference
            if (theme === "system") {
                return nativeTheme.shouldUseDarkColors ? "dark" : "light";
            }

            return theme;
        });

        // Troubleshooting handlers
        ipcMain.handle(UTIL_CHANNELS.CHECK_SUPABASE_CONNECTIVITY, async () => {
            return await this.checkSupabaseConnectivity();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_REGISTRY_FILE, async () => {
            return await this.checkRegistryFile();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_USER_SETTINGS, async () => {
            return await this.checkUserSettings();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_TOOL_SETTINGS, async () => {
            return await this.checkToolSettings();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_CONNECTIONS, async () => {
            return await this.checkConnections();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_TOOL_DOWNLOAD, async () => {
            return await this.checkToolDownload();
        });

        ipcMain.handle(UTIL_CHANNELS.CHECK_INTERNET_CONNECTIVITY, async () => {
            return await this.checkInternetConnectivity();
        });

        ipcMain.handle(UTIL_CHANNELS.TEST_PROXY_CONNECTION, async (_, settings) => {
            return await this.proxyManager.testConnection(settings);
        });

        // Event history handler
        ipcMain.handle(UTIL_CHANNELS.GET_EVENT_HISTORY, (_, limit) => {
            return this.api.getEventHistory(limit);
        });

        // Favicon proxy: fetch a favicon URL server-side and return a base64 data URI.
        // Follows up to 5 https: redirects (Google favicon service uses a 302 to gstatic.com).
        // This bypasses renderer CSP restrictions on external image sources.
        // Only requests to the known favicon provider domains (and their redirect targets) are allowed.
        ipcMain.handle(UTIL_CHANNELS.FETCH_FAVICON, async (_, url: unknown): Promise<string | null> => {
            if (typeof url !== "string") {
                logWarn("[Favicon] Rejected: url is not a string");
                return null;
            }

            const fetchWithRedirects = async (targetUrl: string, hopsLeft: number): Promise<string | null> => {
                let parsedUrl: URL;
                try {
                    parsedUrl = new URL(targetUrl);
                } catch (e) {
                    logWarn(`[Favicon] Rejected: invalid URL — ${(e as Error).message}`);
                    return null;
                }

                if (parsedUrl.protocol !== "https:") {
                    logWarn(`[Favicon] Rejected: non-https URL protocol "${parsedUrl.protocol}"`);
                    return null;
                }

                if (!isFaviconAllowedHost(parsedUrl.hostname)) {
                    logWarn("[Favicon] Rejected: hostname not in favicon provider allowlist");
                    return null;
                }

                const https = await import("https");
                return new Promise<string | null>((resolve) => {
                    const req = https.get(parsedUrl.toString(), { timeout: 5000, agent: this.proxyManager.getAgentForUrl(parsedUrl.toString()) }, (res) => {
                        const status = res.statusCode ?? 0;
                        const contentType = res.headers["content-type"] ?? "image/png";

                        // Follow redirects
                        if ((status === 301 || status === 302 || status === 303 || status === 307 || status === 308) && res.headers["location"]) {
                            res.resume();
                            if (hopsLeft <= 0) {
                                logWarn("[Favicon] Too many redirects, giving up");
                                resolve(null);
                                return;
                            }
                            const next = new URL(res.headers["location"], parsedUrl).toString();
                            resolve(fetchWithRedirects(next, hopsLeft - 1));
                            return;
                        }

                        if (status !== 200) {
                            logWarn(`[Favicon] Non-200 status ${status}`);
                            res.resume();
                            resolve(null);
                            return;
                        }

                        const chunks: Buffer[] = [];
                        let totalBytes = 0;
                        let limitExceeded = false;
                        res.on("data", (chunk: Buffer) => {
                            if (limitExceeded) return;
                            totalBytes += chunk.length;
                            if (totalBytes > FAVICON_MAX_BYTES) {
                                limitExceeded = true;
                                logWarn(`[Favicon] Response exceeded max size (${FAVICON_MAX_BYTES} bytes), aborting`);
                                req.destroy();
                                resolve(null);
                                return;
                            }
                            chunks.push(chunk);
                        });
                        res.on("end", () => {
                            if (limitExceeded) return;
                            const buffer = Buffer.concat(chunks);
                            const mimeType = contentType.split(";")[0].trim() || "image/png";
                            resolve(`data:${mimeType};base64,${buffer.toString("base64")}`);
                        });
                        res.on("error", (e) => {
                            logWarn(`[Favicon] Response stream error: ${e.message}`);
                            resolve(null);
                        });
                    });

                    req.on("error", (e) => {
                        logWarn(`[Favicon] Request error: ${e.message}`);
                        resolve(null);
                    });
                    req.on("timeout", () => {
                        logWarn("[Favicon] Request timed out");
                        req.destroy();
                        resolve(null);
                    });
                });
            };

            try {
                return await fetchWithRedirects(url, 5);
            } catch (e) {
                logError(e instanceof Error ? e : new Error(`[Favicon] Unexpected error: ${String(e)}`));
                return null;
            }
        });

        // Open external URL handler
        ipcMain.handle(UTIL_CHANNELS.OPEN_EXTERNAL, async (_, url: unknown) => {
            const parsedUrl = this.parseAndValidateExternalUrl(url, OPEN_EXTERNAL_ALLOWED_PROTOCOLS, "openExternal");
            if (!parsedUrl) {
                return;
            }

            await shell.openExternal(parsedUrl.toString());
        });

        // Open URL in the browser/profile associated with the tool's connection
        ipcMain.handle(UTIL_CHANNELS.OPEN_IN_CONNECTION_BROWSER, async (event, url: unknown, connectionTarget?: unknown) => {
            const parsedUrl = this.parseAndValidateExternalUrl(url, OPEN_IN_CONNECTION_BROWSER_ALLOWED_PROTOCOLS, "openInConnectionBrowser");
            if (!parsedUrl) {
                return;
            }

            let normalizedConnectionTarget: ConnectionTarget = "primary";
            try {
                if (connectionTarget !== undefined) {
                    if (connectionTarget !== "primary" && connectionTarget !== "secondary" && typeof connectionTarget !== "number") {
                        throw new RangeError("Invalid target type");
                    }
                    normalizedConnectionTarget = connectionTarget as ConnectionTarget;
                    normalizeConnectionTarget(normalizedConnectionTarget);
                }
            } catch {
                logWarn("Blocked openInConnectionBrowser call with invalid connectionTarget", { connectionTarget });
                return;
            }

            const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, normalizedConnectionTarget);

            const connection = connectionId ? this.connectionsManager.getConnectionById(connectionId) : null;

            if (connection) {
                await this.browserManager.openBrowserWithProfile(parsedUrl.toString(), connection);
            } else {
                // No connection found (e.g. called from main window or tool has no connection) — fall back to default browser
                await shell.openExternal(parsedUrl.toString());
            }
        });

        // Filesystem handlers with access control
        ipcMain.handle(FILESYSTEM_CHANNELS.READ_TEXT, async (event, filePath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, filePath);

            const { readText } = await import("./utils/filesystem.js");
            return await readText(filePath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.READ_BINARY, async (event, filePath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, filePath);

            const { readBinary } = await import("./utils/filesystem.js");
            return await readBinary(filePath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.EXISTS, async (event, filePath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, filePath);

            const { exists } = await import("./utils/filesystem.js");
            return await exists(filePath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.STAT, async (event, filePath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, filePath);

            const { stat } = await import("./utils/filesystem.js");
            return await stat(filePath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.READ_DIRECTORY, async (event, dirPath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, dirPath);

            const { readDirectory } = await import("./utils/filesystem.js");
            return await readDirectory(dirPath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.WRITE_TEXT, async (event, filePath: string, content: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, filePath);

            const { writeText } = await import("./utils/filesystem.js");
            return await writeText(filePath, content);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.CREATE_DIRECTORY, async (event, dirPath: string) => {
            authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager, dirPath);

            const { createDirectory } = await import("./utils/filesystem.js");
            return await createDirectory(dirPath);
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.SAVE_FILE, async (event, defaultPath: string, content: string | Buffer, filters?: Array<{ name: string; extensions: string[] }>) => {
            const instanceId = authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager);
            const { saveFile } = await import("./utils/filesystem.js");
            const selectedPath = await saveFile(defaultPath, content, filters, this.mainWindow ?? undefined);

            // Grant access to the selected path if a tool called this and user selected a file
            if (selectedPath) {
                if (authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager) !== instanceId) {
                    throw new Error("Filesystem caller changed while selecting a path");
                }
                if (instanceId) {
                    this.toolFilesystemAccessManager.grantAccess(instanceId, selectedPath);
                }
            }

            return selectedPath;
        });

        ipcMain.handle(FILESYSTEM_CHANNELS.SELECT_PATH, async (event, options) => {
            const instanceId = authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager);
            const { selectPath } = await import("./utils/filesystem.js");
            const selectedPath = await selectPath(options, this.mainWindow ?? undefined);

            // Grant access to the selected path if a tool called this and user selected something
            if (selectedPath) {
                if (authorizeFilesystemCaller(event.sender, this.mainWindow?.webContents, this.toolWindowManager, this.toolFilesystemAccessManager) !== instanceId) {
                    throw new Error("Filesystem caller changed while selecting a path");
                }
                if (instanceId) {
                    this.toolFilesystemAccessManager.grantAccess(instanceId, selectedPath);
                }
            }

            return selectedPath;
        });

        // Modal BrowserWindow internal channels (modal preload -> main)
        ipcMain.handle(MODAL_WINDOW_CHANNELS.CLOSE, () => {
            this.modalWindowManager?.hideModal();
        });

        ipcMain.on(MODAL_WINDOW_CHANNELS.MESSAGE, (_, payload) => {
            if (this.mainWindow) {
                this.mainWindow.webContents.send(EVENT_CHANNELS.MODAL_WINDOW_MESSAGE, payload);
            }
        });

        // Terminal handlers
        ipcMain.handle(TERMINAL_CHANNELS.CREATE_TERMINAL, async (_, toolId, instanceId, options) => {
            return await this.terminalManager.createTerminal(toolId, instanceId ?? null, options);
        });

        ipcMain.handle(TERMINAL_CHANNELS.EXECUTE_COMMAND, async (_, terminalId, command) => {
            return await this.terminalManager.executeCommand(terminalId, command);
        });

        ipcMain.handle(TERMINAL_CHANNELS.CLOSE_TERMINAL, (_, terminalId) => {
            this.terminalManager.closeTerminal(terminalId);
        });

        ipcMain.handle(TERMINAL_CHANNELS.GET_TERMINAL, (_, terminalId) => {
            return this.terminalManager.getTerminal(terminalId);
        });

        ipcMain.handle(TERMINAL_CHANNELS.GET_TOOL_TERMINALS, (_, toolId, instanceId) => {
            return this.terminalManager.getToolTerminals(toolId, instanceId ?? null);
        });

        ipcMain.handle(TERMINAL_CHANNELS.GET_ALL_TERMINALS, () => {
            return this.terminalManager.getAllTerminals();
        });

        ipcMain.handle(TERMINAL_CHANNELS.SET_VISIBILITY, (_, terminalId, visible) => {
            this.terminalManager.setTerminalVisibility(terminalId, visible);
        });

        // Auto-update handlers
        ipcMain.handle(UPDATE_CHANNELS.CHECK_FOR_UPDATES, async () => {
            await this.autoUpdateManager.checkForUpdates();
        });

        ipcMain.handle(UPDATE_CHANNELS.DOWNLOAD_UPDATE, async () => {
            await this.autoUpdateManager.downloadUpdate();
        });

        ipcMain.handle(UPDATE_CHANNELS.QUIT_AND_INSTALL, () => {
            if (!this.quitCoordinator) throw new Error("Application shutdown is not ready");
            this.quitCoordinator.installUpdate(() => this.autoUpdateManager.quitAndInstall());
        });

        ipcMain.handle(UPDATE_CHANNELS.GET_APP_VERSION, () => {
            return this.autoUpdateManager.getCurrentVersion();
        });

        ipcMain.handle(UPDATE_CHANNELS.GET_VERSION_COMPATIBILITY_INFO, () => {
            return {
                appVersion: this.autoUpdateManager.getCurrentVersion(),
                minSupportedApiVersion: VersionManager.getMinSupportedApiVersion(),
            };
        });

        const azureEnvelope = async <T>(work: () => T | Promise<T>): Promise<AzureResult<T>> => {
            try {
                return { ok: true, value: await work() };
            } catch (error) {
                if (!isAzureError(error)) logWarn("Azure IPC operation rejected");
                return { ok: false, error: isAzureError(error) ? error : azureError("invalidRequest", "The Azure operation was rejected. Check the connection and request parameters.") };
            }
        };
        const azureCaller = (event: IpcMainInvokeEvent) => {
            const instanceId = this.toolWindowManager?.getInstanceIdByWebContents(event.sender.id);
            const identity = this.toolWindowManager?.getLoadedToolIdentityByWebContents(event.sender.id);
            if (!instanceId || !identity || event.senderFrame !== event.sender.mainFrame || this.toolWindowManager?.getToolViews().get(instanceId)?.webContents !== event.sender) {
                throw azureError("capabilityDenied", "Only an active tool's main frame may access Azure APIs.");
            }
            const tool = this.toolManager.getTool(identity.toolId);
            if (!tool || tool.version !== identity.toolVersion || !identity.sourcePath) throw azureError("capabilityDenied", "Reload the tool after changing its installed version.");
            const manifestPath = path.join(identity.sourcePath, "package.json");
            if (fs.statSync(manifestPath).size > 1024 * 1024) throw azureError("capabilityDenied", "Tool manifest exceeds the size limit.");
            const manifest: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
            if (!manifest || typeof manifest !== "object" || !("version" in manifest) || manifest.version !== identity.toolVersion)
                throw azureError("capabilityDenied", "Reload the tool after changing its manifest.");
            const features = "features" in manifest ? manifest.features : undefined;
            const resolved = resolveToolApis(features);
            if (resolved.errors.length) throw azureError("capabilityDenied", "Invalid or conflicting API declarations. Fix the tool manifest and reload.");
            const permissions: AzureAPI.Permissions = {
                ...(resolved.apis.arm ? { arm: true } : {}),
                ...(resolved.apis.graph ? { graph: resolved.apis.graph.scopes } : {}),
            };
            if (!this.azureOwners.has(event.sender.id)) {
                this.azureOwners.add(event.sender.id);
                event.sender.once("destroyed", () => {
                    this.azureApiManager.disposeOwner(event.sender.id);
                    this.azureOwners.delete(event.sender.id);
                });
            }
            return { tool, identity, permissions };
        };
        ipcMain.handle(AZURE_CHANNELS.CANCEL, (event, requestId: unknown) =>
            azureEnvelope(() => {
                azureCaller(event);
                this.azureApiManager.cancel(event.sender.id, requestId);
            }),
        );
        ipcMain.handle(AZURE_CHANNELS.INVOKE, (event, action: unknown, resource: unknown, payload: unknown, options?: AzureAPI.Options) =>
            azureEnvelope(async () => {
                const { tool, identity, permissions } = azureCaller(event);
                if (options !== undefined && (!options || typeof options !== "object" || Array.isArray(options))) throw azureError("invalidRequest", "Invalid request options.");
                const target = normalizeConnectionTarget(options?.connectionTarget === undefined ? "primary" : options.connectionTarget);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, target);
                if (!connectionId) throw azureError("notConnected", "Connect this tool to a Dataverse environment first.");
                return this.azureApiManager.invoke(
                    {
                        owner: event.sender.id,
                        connectionId,
                        permissions,
                        isCurrent: () =>
                            !event.sender.isDestroyed() &&
                            this.toolWindowManager?.getLoadedToolIdentityByWebContents(event.sender.id) === identity &&
                            this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, target) === connectionId,
                        approve: async (apiResource, scopes) => {
                            const result = await dialog.showMessageBox(this.mainWindow!, {
                                type: "question",
                                title: "Allow read-only API access?",
                                message: `${tool.name} requests ${apiResource === "arm" ? "Azure Resource Manager" : "Microsoft Graph"} access.`,
                                detail: `Connection: ${this.connectionsManager.getConnectionById(connectionId)?.name ?? connectionId}\nPermissions: ${scopes.join(", ")}\n\nPPTB will proxy read-only requests without exposing tokens. Application authentication uses the registration's granted application permissions. Approval lasts for this tool session.`,
                                buttons: ["Cancel", "Allow"],
                                defaultId: 0,
                                cancelId: 0,
                                noLink: true,
                            });
                            return result.response === 1;
                        },
                    },
                    action,
                    resource,
                    payload,
                    options,
                );
            }),
        );

        // Power Platform API handlers
        ipcMain.handle(
            POWERPLATFORM_CHANNELS.REQUEST_RAW,
            async (
                event,
                category: PowerPlatformCategory,
                method: PowerPlatformMethod,
                path = "",
                body?: unknown,
                headers?: Record<string, string>,
                connectionTarget?: ConnectionTarget,
                options?: PowerPlatformRawOptions,
            ) => {
                const connectionId = resolveToolConnectionForRequest(this.toolWindowManager, event.sender.id, connectionTarget);
                return this.powerPlatformManager.requestRaw(connectionId, category, method, path, body, headers, options);
            },
        );
        ipcMain.handle(
            POWERPLATFORM_CHANNELS.REQUEST,
            async (
                event,
                category:
                    | "Analytics"
                    | "AppManagement"
                    | "Authorization"
                    | "Connectivity"
                    | "CopilotStudio"
                    | "Dynamics"
                    | "EnvironmentManagement"
                    | "Governance"
                    | "Licensing"
                    | "PowerApps"
                    | "PowerAutomate"
                    | "PowerPages"
                    | "ResourceQuery"
                    | "UserManagement"
                    | "WorkflowAgents",
                method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
                relativePath = "",
                body?: unknown,
                customHeaders?: Record<string, string>,
                connectionTarget?: ConnectionTarget,
            ) => {
                try {
                    const connectionId = resolveToolConnectionForRequest(this.toolWindowManager, event.sender.id, connectionTarget);

                    return await this.powerPlatformManager.request(connectionId, category, method, relativePath, body, customHeaders);
                } catch (error) {
                    throw new Error(`Power Platform request failed: ${(error as Error).message}`);
                }
            },
        );

        // Dataverse API handlers
        // All handlers automatically get the connectionId from the calling tool's WebContents
        // For multi-connection tools, an optional connectionTarget parameter can be passed to specify "primary" or "secondary"
        ipcMain.handle(DATAVERSE_CHANNELS.GET_SYSTEM_USERS, async (event, connectionTarget?: ConnectionTarget) => {
            return this.withDataverseRequest(event, "Get system users", connectionTarget, undefined, async (connectionId) => {
                const result = await this.dataverseManager.getSystemUsers(connectionId);
                return result.value;
            });
        });
        // Used by the connection-selection modals to populate the "Impersonate as..." picker before a tool instance exists.
        ipcMain.handle(DATAVERSE_CHANNELS.GET_SYSTEM_USERS_BY_CONNECTION, async (_event, connectionId: string) => {
            const result = await this.dataverseManager.getSystemUsers(connectionId);
            return result.value;
        });
        ipcMain.handle(DATAVERSE_CHANNELS.SEARCH_SYSTEM_USERS_BY_CONNECTION, async (_event, connectionId: string, search?: string, nextLink?: string) => {
            return this.dataverseManager.searchSystemUsers(connectionId, search, nextLink);
        });
        ipcMain.handle(DATAVERSE_CHANNELS.EXECUTE_BATCH, async (event, requests: DataverseBatchRequest[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approved = await this.dataverseHeaderConsentManager.authorizeBatch(event.sender, "Execute batch", requests, false, additionalHeaders);
                return await this.withDataverseRequest(event, "Execute batch", connectionTarget, undefined, (connectionId) =>
                    this.dataverseManager.executeBatch(connectionId, [...approved.requests], approved.additionalHeaders),
                );
            } catch (error) {
                throw new Error(`Dataverse executeBatch failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.EXECUTE_TRANSACTION, async (event, requests: DataverseBatchRequest[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approved = await this.dataverseHeaderConsentManager.authorizeBatch(event.sender, "Execute transaction", requests, true, additionalHeaders);
                return await this.withDataverseRequest(event, "Execute transaction", connectionTarget, undefined, (connectionId) =>
                    this.dataverseManager.executeTransaction(connectionId, [...approved.requests], approved.additionalHeaders),
                );
            } catch (error) {
                throw new Error(`Dataverse executeTransaction failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE,
            async (event, entityLogicalName: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create record", additionalHeaders);
                    // Get the connectionId based on connectionTarget (defaults to primary)
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.create(connectionId, entityLogicalName, record)),
                    );
                } catch (error) {
                    throw new Error(`Dataverse create failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.RETRIEVE,
            async (event, entityLogicalName: string, id: string, columns?: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Retrieve record", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.retrieve(connectionId, entityLogicalName, id, columns)),
                    );
                } catch (error) {
                    throw new Error(`Dataverse retrieve failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE,
            async (event, entityLogicalName: string, id: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update record", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.update(connectionId, entityLogicalName, id, record)),
                    );
                    return { success: true };
                } catch (error) {
                    throw new Error(`Dataverse update failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.DELETE, async (event, entityLogicalName: string, id: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete record", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                await this.dataverseManager.withImpersonation(callerObjectId, () =>
                    this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.delete(connectionId, entityLogicalName, id)),
                );
                return { success: true };
            } catch (error) {
                throw new Error(`Dataverse delete failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.RETRIEVE_MULTIPLE, async (event, fetchXml: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Retrieve multiple records", additionalHeaders);
                const connectionId = resolveToolConnectionForRequest(this.toolWindowManager, event.sender.id, connectionTarget);
                return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                    this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.retrieveMultiple(connectionId, fetchXml)),
                );
            } catch (error) {
                throw new Error(`Dataverse retrieveMultiple failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.EXECUTE,
            async (
                event,
                request: {
                    entityName?: string;
                    entityId?: string;
                    operationName: string;
                    operationType: "action" | "function";
                    parameters?: Record<string, unknown>;
                },
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Execute operation", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.execute(connectionId, request)),
                    );
                } catch (error) {
                    throw new Error(`Dataverse execute failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.FETCH_XML_QUERY, async (event, fetchXml: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Run FetchXML query", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                    this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.fetchXmlQuery(connectionId, fetchXml)),
                );
            } catch (error) {
                throw new Error(`Dataverse fetchXmlQuery failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.GET_ENTITY_METADATA,
            async (event, entityLogicalName: string, searchByLogicalName: boolean, selectColumns?: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get entity metadata", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.getEntityMetadata(connectionId, entityLogicalName, searchByLogicalName, selectColumns),
                    );
                } catch (error) {
                    throw new Error(`Dataverse getEntityMetadata failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.GET_ALL_ENTITIES_METADATA, async (event, selectColumns?: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get all entity metadata", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.getAllEntitiesMetadata(connectionId, selectColumns));
            } catch (error) {
                throw new Error(`Dataverse getAllEntitiesMetadata failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.GET_ENTITY_RELATED_METADATA,
            async (
                event,
                entityLogicalName: string,
                relatedPath: EntityRelatedMetadataPath,
                selectColumns?: string[],
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get related entity metadata", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.getEntityRelatedMetadata(connectionId, entityLogicalName, relatedPath, selectColumns),
                    );
                } catch (error) {
                    throw new Error(`Dataverse getEntityRelatedMetadata failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.GET_SOLUTIONS, async (event, selectColumns: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get solutions", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.getSolutions(connectionId, selectColumns));
            } catch (error) {
                throw new Error(`Dataverse getSolutions failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.QUERY_DATA, async (event, odataQuery: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Query data", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                    this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.queryData(connectionId, odataQuery)),
                );
            } catch (error) {
                throw new Error(`Dataverse queryData failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.PUBLISH_CUSTOMIZATIONS, async (event, tableLogicalName?: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Publish customizations", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);

                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.publishCustomizations(connectionId, tableLogicalName));
                return { success: true };
            } catch (error) {
                throw new Error(`Dataverse publishCustomizations failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_MULTIPLE,
            async (event, entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create multiple records", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.createMultiple(connectionId, entityLogicalName, records)),
                    );
                } catch (error) {
                    throw new Error(`Dataverse createMultiple failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE_MULTIPLE,
            async (event, entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update multiple records", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.updateMultiple(connectionId, entityLogicalName, records)),
                    );
                } catch (error) {
                    throw new Error(`Dataverse updateMultiple failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.GET_ENTITY_SET_NAME, (event, entityLogicalName: string) => {
            try {
                return this.dataverseManager.getEntitySetName(entityLogicalName);
            } catch (error) {
                throw new Error(`Dataverse getEntitySetName failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(
            DATAVERSE_CHANNELS.ASSOCIATE,
            async (
                event,
                primaryEntityName: string,
                primaryEntityId: string,
                relationshipName: string,
                relatedEntityName: string,
                relatedEntityId: string,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Associate records", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                            this.dataverseManager.associate(connectionId, primaryEntityName, primaryEntityId, relationshipName, relatedEntityName, relatedEntityId),
                        ),
                    );
                } catch (error) {
                    throw new Error(`Dataverse associate failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.DISASSOCIATE,
            async (
                event,
                primaryEntityName: string,
                primaryEntityId: string,
                relationshipName: string,
                relatedEntityId: string,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const callerObjectId = this.toolWindowManager?.getImpersonatedUserByWebContents(event.sender.id, connectionTarget)?.azureactivedirectoryobjectid ?? null;
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Disassociate records", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withImpersonation(callerObjectId, () =>
                        this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                            this.dataverseManager.disassociate(connectionId, primaryEntityName, primaryEntityId, relationshipName, relatedEntityId),
                        ),
                    );
                } catch (error) {
                    throw new Error(`Dataverse disassociate failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.DEPLOY_SOLUTION,
            async (
                event,
                base64SolutionContent: string | ArrayBuffer | ArrayBufferView,
                options?: {
                    importJobId?: string;
                    publishWorkflows?: boolean;
                    overwriteUnmanagedCustomizations?: boolean;
                    skipProductUpdateDependencies?: boolean;
                    convertToManaged?: boolean;
                },
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Deploy solution", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deploySolution(connectionId, base64SolutionContent, options));
                } catch (error) {
                    throw new Error(`Dataverse deploySolution failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.GET_IMPORT_JOB_STATUS, async (event, importJobId: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get import job status", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.getImportJobStatus(connectionId, importJobId));
            } catch (error) {
                throw new Error(`Dataverse getImportJobStatus failed: ${(error as Error).message}`);
            }
        });

        // Get CSDL document endpoint
        ipcMain.handle(DATAVERSE_CHANNELS.GET_CSDL_DOCUMENT, async (event, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Get CSDL document", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.getCSDLDocument(connectionId));
            } catch (error) {
                throw new Error(`Get CSDL document failed: ${(error as Error).message}`);
            }
        });

        // Dataverse Metadata Helper Utilities
        ipcMain.handle(DATAVERSE_CHANNELS.BUILD_LABEL, async (event, text: string, languageCode?: number) => {
            try {
                return this.dataverseManager.buildLabel(text, languageCode);
            } catch (error) {
                throw new Error(`Build label failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.GET_ATTRIBUTE_ODATA_TYPE, async (event, attributeType: string) => {
            try {
                // Validate attributeType is a valid enum value
                const validTypes = Object.values(AttributeMetadataType);
                if (!validTypes.includes(attributeType as AttributeMetadataType)) {
                    throw new Error(`Invalid attribute type: "${attributeType}". Valid types are: ${validTypes.join(", ")}`);
                }
                return this.dataverseManager.getAttributeODataType(attributeType as AttributeMetadataType);
            } catch (error) {
                throw new Error(`Get attribute OData type failed: ${(error as Error).message}`);
            }
        });

        // Entity (Table) Metadata CRUD Operations
        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_ENTITY_DEFINITION,
            async (event, entityDefinition: Record<string, unknown>, options?: MetadataOperationOptions, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create entity definition", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.createEntityDefinition(connectionId, entityDefinition, options));
                } catch (error) {
                    throw new Error(`Create entity definition failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE_ENTITY_DEFINITION,
            async (
                event,
                entityIdentifier: string,
                entityDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update entity definition", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.updateEntityDefinition(connectionId, entityIdentifier, entityDefinition, options));
                    return { success: true };
                } catch (error) {
                    throw new Error(`Update entity definition failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.DELETE_ENTITY_DEFINITION, async (event, entityIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete entity definition", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deleteEntityDefinition(connectionId, entityIdentifier));
                return { success: true };
            } catch (error) {
                throw new Error(`Delete entity definition failed: ${(error as Error).message}`);
            }
        });

        // Attribute (Column) Metadata CRUD Operations
        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_ATTRIBUTE,
            async (
                event,
                entityLogicalName: string,
                attributeDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create attribute", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.createAttribute(connectionId, entityLogicalName, attributeDefinition, options),
                    );
                } catch (error) {
                    throw new Error(`Create attribute failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE_ATTRIBUTE,
            async (
                event,
                entityLogicalName: string,
                attributeIdentifier: string,
                attributeDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update attribute", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.updateAttribute(connectionId, entityLogicalName, attributeIdentifier, attributeDefinition, options),
                    );
                    return { success: true };
                } catch (error) {
                    throw new Error(`Update attribute failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.DELETE_ATTRIBUTE,
            async (event, entityLogicalName: string, attributeIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete attribute", additionalHeaders);
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deleteAttribute(connectionId, entityLogicalName, attributeIdentifier));
                    return { success: true };
                } catch (error) {
                    throw new Error(`Delete attribute failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_POLYMORPHIC_LOOKUP_ATTRIBUTE,
            async (
                event,
                entityLogicalName: string,
                attributeDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create polymorphic lookup", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.createPolymorphicLookupAttribute(connectionId, entityLogicalName, attributeDefinition, options),
                    );
                } catch (error) {
                    throw new Error(`Create polymorphic lookup attribute failed: ${(error as Error).message}`);
                }
            },
        );

        // Relationship Metadata CRUD Operations
        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_RELATIONSHIP,
            async (event, relationshipDefinition: Record<string, unknown>, options?: MetadataOperationOptions, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create relationship", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.createRelationship(connectionId, relationshipDefinition, options));
                } catch (error) {
                    throw new Error(`Create relationship failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE_RELATIONSHIP,
            async (
                event,
                relationshipIdentifier: string,
                relationshipDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update relationship", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.updateRelationship(connectionId, relationshipIdentifier, relationshipDefinition, options),
                    );
                    return { success: true };
                } catch (error) {
                    throw new Error(`Update relationship failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.DELETE_RELATIONSHIP, async (event, relationshipIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete relationship", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deleteRelationship(connectionId, relationshipIdentifier));
                return { success: true };
            } catch (error) {
                throw new Error(`Delete relationship failed: ${(error as Error).message}`);
            }
        });

        // Global Option Set (Choice) CRUD Operations
        ipcMain.handle(
            DATAVERSE_CHANNELS.CREATE_GLOBAL_OPTION_SET,
            async (event, optionSetDefinition: Record<string, unknown>, options?: MetadataOperationOptions, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Create global option set", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.createGlobalOptionSet(connectionId, optionSetDefinition, options));
                } catch (error) {
                    throw new Error(`Create global option set failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(
            DATAVERSE_CHANNELS.UPDATE_GLOBAL_OPTION_SET,
            async (
                event,
                optionSetIdentifier: string,
                optionSetDefinition: Record<string, unknown>,
                options?: MetadataOperationOptions,
                connectionTarget?: ConnectionTarget,
                additionalHeaders?: Record<string, string>,
            ) => {
                try {
                    const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update global option set", this.getMetadataConsentHeaders(options, additionalHeaders));
                    const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                    if (!connectionId) {
                        const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                        throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                    }
                    await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () =>
                        this.dataverseManager.updateGlobalOptionSet(connectionId, optionSetIdentifier, optionSetDefinition, options),
                    );
                    return { success: true };
                } catch (error) {
                    throw new Error(`Update global option set failed: ${(error as Error).message}`);
                }
            },
        );

        ipcMain.handle(DATAVERSE_CHANNELS.DELETE_GLOBAL_OPTION_SET, async (event, optionSetIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete global option set", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deleteGlobalOptionSet(connectionId, optionSetIdentifier));
                return { success: true };
            } catch (error) {
                throw new Error(`Delete global option set failed: ${(error as Error).message}`);
            }
        });

        // Option Value Modification Actions
        ipcMain.handle(DATAVERSE_CHANNELS.INSERT_OPTION_VALUE, async (event, params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Insert option value", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.insertOptionValue(connectionId, params));
            } catch (error) {
                throw new Error(`Insert option value failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.UPDATE_OPTION_VALUE, async (event, params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Update option value", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.updateOptionValue(connectionId, params));
            } catch (error) {
                throw new Error(`Update option value failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.DELETE_OPTION_VALUE, async (event, params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Delete option value", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.deleteOptionValue(connectionId, params));
            } catch (error) {
                throw new Error(`Delete option value failed: ${(error as Error).message}`);
            }
        });

        ipcMain.handle(DATAVERSE_CHANNELS.ORDER_OPTION, async (event, params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => {
            try {
                const approvedHeaders = await this.dataverseHeaderConsentManager.authorize(event.sender, "Order option values", additionalHeaders);
                const connectionId = this.toolWindowManager?.getConnectionIdByWebContents(event.sender.id, connectionTarget);
                if (!connectionId) {
                    const targetMsg = connectionTarget === "secondary" ? "secondary connection" : typeof connectionTarget === "number" ? `connection slot ${connectionTarget + 1}` : "connection";
                    throw new Error(`No ${targetMsg} found for this tool instance. Please ensure the tool is connected to an environment.`);
                }
                return await this.dataverseManager.withAdditionalHeaders(approvedHeaders, () => this.dataverseManager.orderOption(connectionId, params));
            } catch (error) {
                throw new Error(`Order option failed: ${(error as Error).message}`);
            }
        });
    }

    private buildConfigureAppRegistrationScript(clientId: string, includePowerPlatformPermissions: boolean): string {
        const safeClientId = clientId.replace(/'/g, "''");
        const requiredPermissions = ["Connectivity.Connections.Read", "EnvironmentManagement.Environments.Read", "PowerApps.Apps.Read", "PowerAutomate.Flows.Read", "ResourceQuery.Resources.Read"];

        const permissionsArray = requiredPermissions.map((permission) => `    '${permission}'`).join("\n");

        const scriptLines = [
            "$ErrorActionPreference = 'Stop'",
            `$clientId = '${safeClientId}'`,
            '$requiredRedirectUris = @("msal${clientId}://auth", "http://localhost")',
            "",
            "if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Authentication)) {",
            "    Install-Module Microsoft.Graph.Authentication -Scope CurrentUser -Force -AllowClobber",
            "}",
            "if (-not (Get-Module -ListAvailable -Name Microsoft.Graph.Applications)) {",
            "    Install-Module Microsoft.Graph.Applications -Scope CurrentUser -Force -AllowClobber",
            "}",
            "Import-Module Microsoft.Graph.Authentication",
            "Import-Module Microsoft.Graph.Applications",
            "Connect-MgGraph -Scopes 'Application.ReadWrite.All' -NoWelcome",
            "",
            "$app = Get-MgApplication -Filter \"appId eq '$clientId'\"",
            "if (-not $app) { throw \"Application with Client ID '$clientId' was not found.\" }",
            "",
            "$existingPublicRedirectUris = @()",
            "if ($app.PublicClient -and $app.PublicClient.RedirectUris) { $existingPublicRedirectUris = @($app.PublicClient.RedirectUris) }",
            "foreach ($requiredRedirectUri in $requiredRedirectUris) {",
            "    if ($existingPublicRedirectUris -notcontains $requiredRedirectUri) {",
            "        $existingPublicRedirectUris += $requiredRedirectUri",
            "    }",
            "}",
        ];

        if (includePowerPlatformPermissions) {
            scriptLines.push(
                "$requiredPermissions = @(",
                permissionsArray,
                ")",
                "",
                "$powerPlatformSp = Get-MgServicePrincipal -Filter \"displayName eq 'Power Platform API'\"",
                'if (-not $powerPlatformSp) { throw "Power Platform API service principal was not found in this tenant." }',
                "",
                "$resourceAccess = @()",
                "foreach ($permissionName in $requiredPermissions) {",
                "    $scope = $powerPlatformSp.Oauth2PermissionScopes | Where-Object { $_.Value -eq $permissionName } | Select-Object -First 1",
                "    if (-not $scope) { throw \"Permission '$permissionName' was not found on Power Platform API service principal.\" }",
                "    $resourceAccess += @{ Id = $scope.Id; Type = 'Scope' }",
                "}",
                "",
                "$existingRequired = @()",
                "if ($app.RequiredResourceAccess) {",
                "    foreach ($item in $app.RequiredResourceAccess) {",
                "        $existingRequired += @{ ResourceAppId = $item.ResourceAppId; ResourceAccess = @($item.ResourceAccess | ForEach-Object { @{ Id = $_.Id; Type = $_.Type } }) }",
                "    }",
                "}",
                "",
                "$existingPowerPlatform = $existingRequired | Where-Object { $_.ResourceAppId -eq $powerPlatformSp.AppId } | Select-Object -First 1",
                "if ($existingPowerPlatform) {",
                "    $existingIds = @($existingPowerPlatform.ResourceAccess | ForEach-Object { $_.Id.ToString() })",
                "    foreach ($entry in $resourceAccess) {",
                "        if ($existingIds -notcontains $entry.Id.ToString()) {",
                "            $existingPowerPlatform.ResourceAccess += $entry",
                "        }",
                "    }",
                "} else {",
                "    $existingRequired += @{ ResourceAppId = $powerPlatformSp.AppId; ResourceAccess = $resourceAccess }",
                "}",
                "",
                "Update-MgApplication -ApplicationId $app.Id -PublicClient @{ RedirectUris = $existingPublicRedirectUris } -RequiredResourceAccess $existingRequired",
            );
        } else {
            scriptLines.push("Update-MgApplication -ApplicationId $app.Id -PublicClient @{ RedirectUris = $existingPublicRedirectUris }");
        }

        scriptLines.push("Disconnect-MgGraph | Out-Null", "Write-Host 'App registration updated successfully.'");
        return scriptLines.join("\n");
    }

    private executePowerShellScript(script: string): Promise<{ success: boolean; errorMessage: string; stdout: string; stderr: string }> {
        return new Promise((resolve) => {
            const psArgs = ["-NoLogo", "-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", script];
            const process = spawn("pwsh", psArgs, { windowsHide: true });

            let stdout = "";
            let stderr = "";

            process.stdout.on("data", (chunk: Buffer) => {
                stdout += chunk.toString();
            });

            process.stderr.on("data", (chunk: Buffer) => {
                stderr += chunk.toString();
            });

            process.on("error", (error) => {
                resolve({
                    success: false,
                    errorMessage: `Failed to launch PowerShell: ${error.message}`,
                    stdout,
                    stderr,
                });
            });

            process.on("close", (exitCode) => {
                if (exitCode === 0) {
                    resolve({
                        success: true,
                        errorMessage: "",
                        stdout,
                        stderr,
                    });
                    return;
                }

                const errorMessage = stderr.trim() || stdout.trim() || "PowerShell script failed to execute.";
                resolve({
                    success: false,
                    errorMessage,
                    stdout,
                    stderr,
                });
            });
        });
    }
    /**
     * Create application menu
     */
    private createMenu(): void {
        const isMac = process.platform === "darwin";
        const isToolOpened = this.toolWindowManager?.getActiveToolId() !== null;
        const favoriteTools = (this.settingsManager.getFavoriteTools() || []).slice(0, 5);
        const recentTools = (this.settingsManager.getLastUsedTools() || []).slice(-10).reverse();
        const favoriteSubmenuItems = this.buildFavoriteToolShortcutMenuItems(favoriteTools);
        const recentSubmenuItems = this.buildRecentToolShortcutMenuItems(recentTools);

        const fileSubmenu: MenuItemConstructorOptions[] = [
            {
                label: "Open Recent",
                submenu: recentSubmenuItems.length > 0 ? recentSubmenuItems : [{ label: "No recent tools", enabled: false }],
            },
            {
                label: "Open Favorite",
                submenu: favoriteSubmenuItems.length > 0 ? favoriteSubmenuItems : [{ label: "No favorite tools", enabled: false }],
            },
            { type: "separator" },
            isMac ? { role: "close" } : { role: "quit" },
        ];

        const template: any[] = [
            // App menu (macOS only)
            ...(isMac
                ? [
                      {
                          label: "Power Platform ToolBox",
                          submenu: [
                              { role: "services" },
                              { type: "separator" },
                              { label: "Hide Power Platform ToolBox", role: "hide" },
                              { role: "hideOthers" },
                              { role: "unhide" },
                              { type: "separator" },
                              { label: "Quit Power Platform ToolBox", role: "quit" },
                          ],
                      },
                  ]
                : []),

            // File menu
            {
                label: "File",
                submenu: fileSubmenu,
            },

            // Edit menu
            {
                label: "Edit",
                submenu: [
                    { role: "undo" },
                    { role: "redo" },
                    { type: "separator" },
                    { role: "cut" },
                    { role: "copy" },
                    { role: "paste" },
                    ...(isMac
                        ? [
                              { role: "pasteAndMatchStyle" },
                              { role: "delete" },
                              { role: "selectAll" },
                              { type: "separator" },
                              {
                                  label: "Speech",
                                  submenu: [{ role: "startSpeaking" }, { role: "stopSpeaking" }],
                              },
                          ]
                        : [{ role: "delete" }, { type: "separator" }, { role: "selectAll" }]),
                ],
            },

            // View menu
            {
                label: "View",
                submenu: [
                    { role: "reload" },
                    { role: "forceReload" },
                    { type: "separator" },
                    {
                        label: "Show Home Page",
                        accelerator: isMac ? "Command+H" : "Ctrl+H",
                        click: () => {
                            if (this.mainWindow) {
                                this.mainWindow.webContents.send(EVENT_CHANNELS.SHOW_HOME_PAGE);
                            }
                        },
                    },
                    {
                        label: "Settings",
                        accelerator: isMac ? "Command+," : "Ctrl+,",
                        click: () => {
                            if (this.mainWindow) {
                                this.mainWindow.webContents.send(EVENT_CHANNELS.OPEN_SETTINGS);
                            }
                        },
                    },
                    { type: "separator" },
                    {
                        label: "Actual Size",
                        accelerator: isMac ? "Command+0" : "Ctrl+0",
                        click: () => {
                            this.mainWindow?.webContents.setZoomLevel(0);
                            this.toolWindowManager?.applyZoomLevelToAllTools(0);
                        },
                    },
                    {
                        label: "Zoom In",
                        accelerator: isMac ? "Command+Plus" : "Ctrl+Plus",
                        click: () => {
                            const newLevel = (this.mainWindow?.webContents.getZoomLevel() ?? 0) + 0.5;
                            this.mainWindow?.webContents.setZoomLevel(newLevel);
                            this.toolWindowManager?.applyZoomLevelToAllTools(newLevel);
                        },
                    },
                    {
                        label: "Zoom Out",
                        accelerator: isMac ? "Command+-" : "Ctrl+-",
                        click: () => {
                            const newLevel = (this.mainWindow?.webContents.getZoomLevel() ?? 0) - 0.5;
                            this.mainWindow?.webContents.setZoomLevel(newLevel);
                            this.toolWindowManager?.applyZoomLevelToAllTools(newLevel);
                        },
                    },
                    { type: "separator" },
                    { role: "togglefullscreen" },
                ],
            },

            // Window menu
            {
                label: "Window",
                submenu: [
                    { role: "minimize" },
                    { role: "zoom", label: "Maximize Window" },
                    ...(isMac ? [{ type: "separator" }, { role: "front" }, { type: "separator" }, { role: "window" }] : [{ role: "close" }]),
                ],
            },

            // Help menu
            {
                role: "help",
                submenu: [
                    {
                        label: "Troubleshooting",
                        click: () => {
                            this.showTroubleshootingModal();
                        },
                    },
                    {
                        label: "What's New",
                        click: () => {
                            this.sendWhatsNewRequest("menu");
                        },
                    },
                    { type: "separator" },
                    {
                        label: "Learn More",
                        click: async () => {
                            await shell.openExternal("https://www.powerplatformtoolbox.com/");
                        },
                    },
                    {
                        label: "Documentation",
                        click: async () => {
                            await shell.openExternal("https://docs.powerplatformtoolbox.com/");
                        },
                    },
                    {
                        label: "Join our Discord community!",
                        click: async () => {
                            await shell.openExternal("https://discord.gg/efwAu9sXyJ");
                        },
                    },
                    {
                        label: "Share an idea",
                        click: () => {
                            this.mainWindow?.webContents.send("open-suggest-tool-modal");
                        },
                    },
                    { type: "separator" },
                    ...(isToolOpened
                        ? [
                              {
                                  label: "Tool Feedback",
                                  accelerator: isMac ? "Alt+Command+F" : "Ctrl+Shift+F",
                                  click: async () => {
                                      const repositoryUrl = this.toolWindowManager?.getActiveToolRepositoryUrl();
                                      if (repositoryUrl) {
                                          await shell.openExternal(buildToolFeedbackUrl(repositoryUrl, this.getActiveToolInfo()));
                                      } else {
                                          const result = await dialog.showMessageBox(this.mainWindow!, {
                                              type: "info",
                                              title: "Tool Feedback",
                                              message: "The tool creator has not provided specific support links for this tool.",
                                              detail: "To share feedback or raise concerns, you can join the Power Platform ToolBox community Discord directly.",
                                              buttons: ["Open Discord", "Close"],
                                              defaultId: 0,
                                              cancelId: 1,
                                          });
                                          if (result.response === 0) {
                                              await shell.openExternal("https://discord.gg/efwAu9sXyJ");
                                          }
                                      }
                                  },
                              },
                              {
                                  label: "Report a Concern",
                                  click: async () => {
                                      const activeToolInfo = this.getActiveToolInfo();
                                      if (!this.mainWindow || activeToolInfo.toolId === "none") {
                                          await dialog.showMessageBox(this.mainWindow!, {
                                              type: "info",
                                              title: "Report a Concern",
                                              message: "No tool is currently open to report.",
                                              buttons: ["OK"],
                                          });
                                          return;
                                      }
                                      this.mainWindow.webContents.send("open-report-concern-modal", activeToolInfo);
                                  },
                              },
                              {
                                  label: "Toggle Tool DevTools",
                                  accelerator: isMac ? "Alt+Command+T" : "Ctrl+Shift+T",
                                  click: () => {
                                      if (this.toolWindowManager) {
                                          const opened = this.toolWindowManager.openDevToolsForActiveTool();
                                          if (!opened) {
                                              // Show notification if no active tool
                                              dialog.showMessageBox(this.mainWindow!, {
                                                  type: "info",
                                                  title: "No Active Tool",
                                                  message: "No tool is currently open. Please open a tool first to access its DevTools.",
                                                  buttons: ["OK"],
                                              });
                                          }
                                      }
                                  },
                              },
                              { type: "separator" },
                          ]
                        : []),
                    {
                        label: "ToolBox Feedback",
                        click: async () => {
                            await shell.openExternal(buildToolBoxFeedbackUrl(this.getActiveToolInfo()));
                        },
                    },
                    {
                        label: "Toggle ToolBox DevTools",
                        accelerator: isMac ? "Alt+Command+I" : "Ctrl+Shift+I",
                        click: () => {
                            if (this.mainWindow) {
                                this.mainWindow.webContents.toggleDevTools();
                            }
                        },
                    },
                    { type: "separator" },
                    {
                        label: `About`,
                        click: () => {
                            this.showAboutDialog();
                        },
                    },
                ],
            },
        ];

        const menu = Menu.buildFromTemplate(template);
        Menu.setApplicationMenu(menu);
    }

    private buildFavoriteToolShortcutMenuItems(toolIds: string[]): MenuItemConstructorOptions[] {
        if (!toolIds || toolIds.length === 0) {
            return [];
        }

        return toolIds.map((toolId) => {
            const tool = this.toolManager.getTool(toolId);
            const manifest = tool ? null : this.toolManager.getInstalledManifestSync(toolId);
            const label = tool?.name || manifest?.name || toolId;
            const enabled = Boolean(tool || manifest);

            return {
                label,
                enabled,
                click: () => this.sendToolLaunchRequest(toolId, "favorite"),
            };
        });
    }

    private buildRecentToolShortcutMenuItems(entries: LastUsedToolEntry[]): MenuItemConstructorOptions[] {
        if (!entries || entries.length === 0) {
            return [];
        }

        return entries.map((entry) => {
            const tool = this.toolManager.getTool(entry.toolId);
            const manifest = tool ? null : this.toolManager.getInstalledManifestSync(entry.toolId);
            const baseLabel = tool?.name || manifest?.name || entry.toolId;
            const connectionLabel = entry.primaryConnection?.name || entry.primaryConnection?.url || entry.primaryConnection?.id || null;
            const label = connectionLabel ? `${baseLabel} (${connectionLabel})` : baseLabel;
            const enabled = Boolean(tool || manifest);

            return {
                label,
                enabled,
                click: () =>
                    this.sendToolLaunchRequest(entry.toolId, "recent", {
                        primaryConnectionId: entry.primaryConnection?.id ?? null,
                        secondaryConnectionId: entry.secondaryConnection?.id ?? null,
                    }),
            };
        });
    }

    private sendToolLaunchRequest(toolId: string, source: "recent" | "favorite", connectionContext?: { primaryConnectionId?: string | null; secondaryConnectionId?: string | null }): void {
        if (!this.mainWindow) {
            return;
        }

        const payload = {
            event: "menu:launch-tool",
            data: {
                toolId,
                source,
                primaryConnectionId: connectionContext?.primaryConnectionId ?? null,
                secondaryConnectionId: connectionContext?.secondaryConnectionId ?? null,
            },
            timestamp: new Date().toISOString(),
        };

        this.mainWindow.webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, payload);
    }

    private sendWhatsNewRequest(source: "menu" | "auto-update", version?: string): void {
        if (!this.mainWindow) {
            return;
        }

        const payload = {
            event: "menu:show-whats-new",
            data: {
                source,
                ...(version ? { version } : {}),
            },
            timestamp: new Date().toISOString(),
        };

        const webContents = this.mainWindow.webContents;
        const deliver = (): void => {
            if (!webContents.isDestroyed()) {
                webContents.send(EVENT_CHANNELS.TOOLBOX_EVENT, payload);
            }
        };

        if (webContents.isLoading()) {
            webContents.once("did-finish-load", deliver);
        } else {
            deliver();
        }
    }

    /**
     * Debounced menu creation to prevent excessive menu recreation during rapid tool switches.
     * This method cancels any pending menu recreation and schedules a new one after a short delay.
     */
    private debouncedCreateMenu(): void {
        // Clear any existing timeout
        if (this.menuCreationTimeout) {
            clearTimeout(this.menuCreationTimeout);
        }

        // Schedule menu creation after a short delay
        this.menuCreationTimeout = setTimeout(() => {
            this.createMenu();
            this.menuCreationTimeout = null;
        }, MENU_CREATION_DEBOUNCE_MS);
    }

    /**
     * Stop periodic token expiry checks
     */
    private stopTokenExpiryChecks(): void {
        if (this.tokenExpiryCheckInterval) {
            clearInterval(this.tokenExpiryCheckInterval);
            this.tokenExpiryCheckInterval = null;
        }
    }

    /**
     * Bring the main window to the foreground, creating it when needed.
     * Used when the app is already running in the tray and receives a re-launch.
     */
    private showAndFocusMainWindow(): void {
        if (!this.mainWindow) {
            this.createWindow();
            return;
        }

        if (this.mainWindow.isMinimized()) {
            this.mainWindow.restore();
        }

        this.mainWindow.show();
        this.mainWindow.focus();
    }

    private async trackSentryReleaseLifecycle(consent: TelemetryConsentChoice | null): Promise<void> {
        if (consent !== "yes" && consent !== "no") return;
        const release = app.getVersion();
        const previousRelease = this.settingsManager.getSetting("sentryLastTrackedRelease");
        const releaseAction = previousRelease ? (previousRelease === release ? "consent_changed" : "update") : "install";
        const installId = this.installIdManager.getInstallId();

        if (consent === "no") {
            const lastDisabledRelease = this.settingsManager.getSetting("sentryLastDisabledRelease");
            if (lastDisabledRelease === release) return;

            await recordSentryTelemetryDisabled(installId, release, releaseAction, previousRelease ?? "");
            this.settingsManager.setSetting("sentryLastDisabledRelease", release);
            this.settingsManager.setSetting("sentryLastTrackedRelease", release);
            return;
        }

        if (previousRelease === release) return;

        logSentryInfo("Application release started", {
            event_type: "release_lifecycle",
            release_action: releaseAction,
            release,
            previous_release: previousRelease ?? "",
            machine_id: installId,
        });
        this.settingsManager.setSetting("sentryLastTrackedRelease", release);
    }

    /**
     * Handle a second launch attempt by foregrounding the existing instance.
     * If the window is still being created, defer focusing until creation completes.
     */
    public handleSecondInstanceLaunch(): void {
        if (!this.mainWindow) {
            this.shouldFocusAfterWindowCreation = true;
        }

        this.showAndFocusMainWindow();
    }

    /**
     * Register custom pptb-webview protocol for loading tool content
     * This provides isolation and CSP control for tool execution
     */
    /**
     * Create the main application window
     */
    private createWindow(): void {
        const savedWindowState = this.settingsManager.getSetting("mainWindowState");
        const windowState = resolveMainWindowState(
            savedWindowState,
            screen.getAllDisplays().map((display) => display.workArea),
            screen.getPrimaryDisplay().workArea,
        );
        if (savedWindowState && !windowState) {
            logWarn("Ignoring invalid saved main window state");
        }

        this.mainWindow = new BrowserWindow({
            ...(windowState?.bounds ?? { width: 1200, height: 800 }),
            show: !windowState?.isMaximized,
            frame: process.platform === "darwin",
            autoHideMenuBar: process.platform !== "darwin",
            ...(process.platform === "darwin" ? { titleBarStyle: "hiddenInset" as const } : {}),
            webPreferences: {
                nodeIntegration: false,
                contextIsolation: true,
                // Explicitly disable sandbox so preload can use CommonJS require for sibling chunks (channels.js)
                // Electron 28 may enable stronger sandbox behaviors affecting module resolution when omitted.
                sandbox: false,
                preload: path.join(__dirname, "preload.js"),
                // No longer need webviewTag - using BrowserView instead
            },
            title: "Power Platform ToolBox",
            icon: ToolBoxApp.resolveAppIcon(),
        });

        if (windowState?.isMaximized) {
            this.mainWindow.show();
            this.mainWindow.maximize();
        }

        const windowStateTracker = new MainWindowStateTracker(this.mainWindow, (state) => this.settingsManager.setSetting("mainWindowState", state), windowState);
        this.mainWindow.on("move", () => windowStateTracker.scheduleSave());
        this.mainWindow.on("resize", () => windowStateTracker.scheduleSave());
        this.mainWindow.on("maximize", () => windowStateTracker.scheduleSave());
        this.mainWindow.on("unmaximize", () => windowStateTracker.scheduleSave());
        this.mainWindow.on("hide", () => windowStateTracker.flush());
        this.mainWindow.on("close", () => windowStateTracker.flush());

        this.mainWindow.on("enter-full-screen", () => {
            this.mainWindow?.webContents.send(UTIL_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, true);
        });
        this.mainWindow.on("leave-full-screen", () => {
            this.mainWindow?.webContents.send(UTIL_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, false);
        });

        if (process.platform !== "darwin") {
            this.mainWindow.setMenuBarVisibility(false);
        }

        // Initialize ToolWindowManager for managing tool BrowserViews
        this.toolWindowManager = new ToolWindowManager(
            this.mainWindow,
            this.browserviewProtocolManager,
            this.connectionsManager,
            this.settingsManager,
            this.toolManager,
            this.terminalManager,
            this.toolFilesystemAccessManager,
        );

        this.mcpServerManager.setToolWindowManager(this.toolWindowManager);
        this.toolWindowManager.setConnectionChangedHandler((owner) => this.azureApiManager.connectionChanged(owner));
        this.toolWindowManager.setOnOwnerDisposing((owner) => {
            const view = this.toolWindowManager?.getToolViews().get(owner.instanceId);
            if (view) this.azureApiManager.disposeOwner(view.webContents.id);
            return this.workerBrokerManager.disposeOwner(owner);
        });

        // Initialize SplitLayoutManager — depends on the shared toolViews map from ToolWindowManager
        this.splitLayoutManager = new SplitLayoutManager(this.mainWindow, this.settingsManager, this.toolWindowManager.getToolViews());
        this.toolWindowManager.setSplitLayoutManager(this.splitLayoutManager);

        // Set up callback to rebuild menu when active tool changes (debounced to prevent excessive recreation)
        this.toolWindowManager.setOnActiveToolChanged(() => {
            this.debouncedCreateMenu();
        });
        this.toolWindowManager.setOnToolLaunched(async () => {
            await this.ensureMcpServerRunningForMode("tool-launch");
        });

        // Initialize NotificationWindowManager for overlay notifications
        this.notificationWindowManager = new NotificationWindowManager(this.mainWindow, this.settingsManager);
        // Initialize NotificationHistoryWindowManager for the bell-icon history panel
        this.notificationHistoryWindowManager = new NotificationHistoryWindowManager(this.mainWindow, this.settingsManager);
        this.notificationWindowManager.setHistoryManager(this.notificationHistoryWindowManager);
        // Initialize BrowserWindow-based modal manager
        this.modalWindowManager = new ModalWindowManager(this.mainWindow);

        // Set the main window for auto-updater
        this.autoUpdateManager.setMainWindow(this.mainWindow);

        // Create the application menu
        this.createMenu();

        // Load the index.html
        this.mainWindow.loadFile(path.join(__dirname, "../renderer/index.html"));

        // After the renderer is ready, auto-open What's New if an auto-update was installed.
        this.mainWindow.webContents.once("did-finish-load", () => {
            this.openWhatsNewIfPending();
            void this.ensureMcpServerRunningForMode("startup");
        });

        // Open DevTools in development
        if (process.env.NODE_ENV === "development") {
            this.mainWindow.webContents.openDevTools({ mode: "detach" });
        }

        this.mainWindow.on("close", (event) => {
            if (this.isQuitting) {
                return;
            }

            const hasPreventCloseTools = this.toolWindowManager?.hasPreventCloseTools() ?? false;
            if (hasPreventCloseTools && this.toolWindowManager && !this.toolWindowManager.confirmAppCloseIfPrevented(this.mainWindow ?? undefined)) {
                event.preventDefault();
                return;
            }

            if (!this.mcpServerManager.isRunning()) {
                // No MCP background workload: closing the window should terminate app.
                if (hasPreventCloseTools) {
                    this.hasConfirmedPreventCloseForQuit = true;
                }
                event.preventDefault();
                app.quit();
                return;
            }

            event.preventDefault();
            this.mainWindow?.hide();
        });

        this.mainWindow.on("closed", () => {
            this.dataverseHeaderConsentManager.dispose();
            this.nativeWorkerConsentManager.dispose();
            this.toolWindowManager?.destroy();
            this.toolWindowManager = null;
            this.notificationWindowManager = null;
            this.notificationHistoryWindowManager = null;
            this.modalWindowManager = null;
            this.mainWindow = null;
        });

        if (this.shouldFocusAfterWindowCreation) {
            this.shouldFocusAfterWindowCreation = false;
            this.showAndFocusMainWindow();
        }
    }

    private async ensureMcpServerRunningForMode(mode: "tool-launch" | "startup"): Promise<void> {
        const keepMcpServerRunning = this.settingsManager.getSetting("keepMcpServerRunning");
        if (!keepMcpServerRunning || this.mcpServerManager.isRunning() || this.mcpAutoStartInProgress) {
            return;
        }

        this.mcpAutoStartInProgress = true;
        try {
            await this.mcpServerManager.start();
            this.trayManager?.refreshContextMenu();
            const body =
                mode === "startup"
                    ? "MCP server was automatically started at startup because Keep MCP Server Running is enabled."
                    : "MCP server was automatically started because Keep MCP Server Running is enabled.";
            this.api.showNotification({
                title: "MCP Server Started",
                body,
                type: "success",
            });
        } catch (error) {
            logError(`[MCP] Failed to auto-start server (${mode})`, error);
            this.api.showNotification({
                title: "MCP Server Auto-Start Failed",
                body: mode === "startup" ? "Unable to automatically start MCP server at startup." : "Unable to automatically start MCP server after tool launch.",
                type: "error",
            });
        } finally {
            this.mcpAutoStartInProgress = false;
        }
    }

    /**
     * Show About dialog with version and environment info
     * Includes install ID and other important information for diagnostics
     */
    private showAboutDialog(): void {
        if (!this.mainWindow) {
            return;
        }

        const diagnostics = getEnvironmentDiagnostics();
        const installId = this.installIdManager.getInstallId();

        const payload = {
            appVersion: diagnostics.appVersion,
            installId,
            locale: diagnostics.locale,
            electronVersion: diagnostics.electronVersion,
            nodeVersion: diagnostics.nodeVersion,
            chromeVersion: diagnostics.chromeVersion,
            platform: diagnostics.platform,
            arch: diagnostics.arch,
            osVersion: diagnostics.osVersion,
            isInsider: process.env.PPTB_CHANNEL === "insider",
        };

        const webContents = this.mainWindow.webContents;
        const deliver = (): void => {
            if (!webContents.isDestroyed()) {
                webContents.send(EVENT_CHANNELS.SHOW_ABOUT, payload);
            }
        };

        if (webContents.isLoading()) {
            webContents.once("did-finish-load", deliver);
        } else {
            deliver();
        }
    }

    /** Resolve the currently-active tool's identity using the live manager instances. */
    private getActiveToolInfo(): ActiveToolInfo {
        const instanceId = this.toolWindowManager?.getActiveToolId() ?? null;
        return resolveActiveToolInfo(
            instanceId,
            (id) => this.toolManager.getTool(id),
            (id) => this.toolManager.getInstalledManifestSync(id),
        );
    }

    /**
     * Show Troubleshooting modal
     * Displays a modal for diagnosing connectivity and configuration issues
     */
    private showTroubleshootingModal(): void {
        if (!this.mainWindow) return;

        // Send message to renderer to open the troubleshooting modal
        this.mainWindow.webContents.send("open-troubleshooting-modal");
    }

    private openWhatsNewIfPending(): void {
        const pendingVersion = this.settingsManager.getSetting("pendingWhatsNewVersion");
        if (!pendingVersion || typeof pendingVersion !== "string" || pendingVersion.trim().length === 0) {
            return;
        }

        const currentVersion = app.getVersion();
        if (pendingVersion.trim() !== currentVersion) {
            return;
        }

        // Clear first so the tab only auto-opens once.
        this.settingsManager.setSetting("pendingWhatsNewVersion", null);
        this.sendWhatsNewRequest("auto-update", currentVersion);
    }

    private async promptForProxyCredentials(proxyHost: string, proxyPort?: number): Promise<{ username: string; password: string } | null> {
        if (!this.modalWindowManager) {
            return null;
        }

        const modalId = `proxy-auth-${Date.now()}`;
        const submitChannel = `${modalId}:submit`;
        const cancelChannel = `${modalId}:cancel`;
        const escapedHost = proxyHost.replace(/[<>"'&]/g, "");
        const escapedPort = typeof proxyPort === "number" ? String(proxyPort) : "";
        const subtitle = escapedPort ? `${escapedHost}:${escapedPort}` : escapedHost;

        const html = `
<div class="modal-panel" style="padding: 16px;">
    <div class="modal-header">
        <div>
            <p class="modal-eyebrow">Proxy Authentication</p>
            <h3>Credentials Required</h3>
        </div>
        <button class="icon-button" id="proxy-auth-close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
        <p class="settings-vscode-item-description" style="margin: 0 0 12px 0;">A proxy server requested authentication for <strong>${subtitle}</strong>.</p>
        <div style="display: flex; flex-direction: column; gap: 8px;">
            <input id="proxy-auth-username" type="text" class="fluent-input settings-vscode-input" placeholder="Username" autocomplete="username" />
            <input id="proxy-auth-password" type="password" class="fluent-input settings-vscode-input" placeholder="Password" autocomplete="current-password" />
        </div>
    </div>
    <div class="modal-footer">
        <button type="button" id="proxy-auth-cancel-btn" class="fluent-button fluent-button-secondary">Cancel</button>
        <button type="button" id="proxy-auth-submit-btn" class="fluent-button fluent-button-primary">Sign In</button>
    </div>
</div>
<script>
(() => {
    const bridge = window.modalBridge;
    if (!bridge) return;
    const submit = () => {
        const username = (document.getElementById("proxy-auth-username")?.value || "").trim();
        const password = document.getElementById("proxy-auth-password")?.value || "";
        bridge.send(${JSON.stringify(submitChannel)}, { username, password });
    };
    const cancel = () => bridge.send(${JSON.stringify(cancelChannel)}, {});
    document.getElementById("proxy-auth-submit-btn")?.addEventListener("click", submit);
    document.getElementById("proxy-auth-cancel-btn")?.addEventListener("click", cancel);
    document.getElementById("proxy-auth-close-btn")?.addEventListener("click", cancel);
    document.getElementById("proxy-auth-password")?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") submit();
    });
})();
</script>`;

        return await new Promise((resolve) => {
            let settled = false;
            const timeout = setTimeout(() => {
                if (!settled) {
                    settled = true;
                    ipcMain.removeListener(MODAL_WINDOW_CHANNELS.MESSAGE, onModalMessage);
                    this.modalWindowManager?.hideModal();
                    resolve(null);
                }
            }, 120000);

            const finish = (value: { username: string; password: string } | null): void => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                ipcMain.removeListener(MODAL_WINDOW_CHANNELS.MESSAGE, onModalMessage);
                this.modalWindowManager?.hideModal();
                resolve(value);
            };

            const onModalMessage = (_event: unknown, payload: { channel?: string; data?: unknown }) => {
                if (!payload || typeof payload.channel !== "string") {
                    return;
                }

                if (payload.channel === cancelChannel) {
                    finish(null);
                    return;
                }

                if (payload.channel === submitChannel && payload.data && typeof payload.data === "object") {
                    const data = payload.data as { username?: unknown; password?: unknown };
                    const username = typeof data.username === "string" ? data.username.trim() : "";
                    const password = typeof data.password === "string" ? data.password : "";
                    if (!username || !password) {
                        return;
                    }
                    finish({ username, password });
                }
            };

            ipcMain.on(MODAL_WINDOW_CHANNELS.MESSAGE, onModalMessage);
            this.modalWindowManager?.showModal({
                id: modalId,
                html,
                width: 460,
                height: 280,
                resizable: false,
                alwaysOnTop: true,
            });
        });
    }

    /**
     * Check Supabase connectivity
     * Tests if the Supabase API is accessible
     */
    private async checkSupabaseConnectivity(): Promise<{ success: boolean; message?: string }> {
        try {
            const tools = await this.toolManager.fetchAvailableTools();
            if (tools && Array.isArray(tools)) {
                logInfo(`[Troubleshooting] Supabase connectivity check passed: ${tools.length} tools found`);
                return { success: true, message: `Connected successfully. Found ${tools.length} tools in registry.` };
            }
            logWarn("[Troubleshooting] Supabase returned invalid data");
            return { success: false, message: "Unable to fetch tools from registry" };
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Unknown error connecting to Supabase",
            };
        }
    }

    /**
     * Check if the local registry file exists and is valid
     */
    private async checkRegistryFile(): Promise<{ success: boolean; message?: string; toolCount?: number }> {
        try {
            const toolsDirectory = path.join(app.getPath("userData"), "tools");

            if (!fs.existsSync(toolsDirectory)) {
                logWarn("[Troubleshooting] Tools directory missing for local registry check");
                return {
                    success: false,
                    message: "Tools directory not found. Launch a tool at least once to initialize it.",
                };
            }

            const manifestPath = path.join(toolsDirectory, "manifest.json");
            if (!fs.existsSync(manifestPath)) {
                logWarn("[Troubleshooting] Local manifest file not found");
                return {
                    success: false,
                    message: "Local manifest file not found under tools directory",
                };
            }

            const manifestRaw = fs.readFileSync(manifestPath, "utf-8");
            const manifestJson = JSON.parse(manifestRaw);
            const tools = Array.isArray(manifestJson?.tools) ? manifestJson.tools : [];

            logInfo(`[Troubleshooting] Local manifest check passed with ${tools.length} entries`);
            return {
                success: true,
                message: `Local manifest found (${tools.length} recorded tools)`,
                toolCount: tools.length,
            };
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Failed to read local manifest",
            };
        }
    }

    /**
     * Check baseline internet connectivity by reaching GitHub
     */
    private async checkInternetConnectivity(): Promise<{ success: boolean; message?: string }> {
        return this.proxyManager.testConnection();
    }

    /**
     * Check tool package download connectivity by downloading the real Sample Standard
     * Tool package from the registry's resolved download URL (Azure Blob Storage).
     */
    private async checkToolDownload(): Promise<{ success: boolean; message?: string }> {
        const SAMPLE_TOOL_ID = "pptb-standard-sample-tool";
        const tempDir = path.join(app.getPath("temp"), "pptb-download-test");

        let downloadUrl: string;
        try {
            const registryTools = await this.toolManager.getRegistryManager().fetchRegistry();
            const sampleTool = registryTools.find((t) => t.id === SAMPLE_TOOL_ID) || registryTools[0];

            if (!sampleTool || !sampleTool.downloadUrl) {
                logWarn("[Troubleshooting] No registry tool with a resolvable downloadUrl was found");
                return {
                    success: false,
                    message: "Unable to resolve a tool package download URL from the registry.",
                };
            }

            downloadUrl = sampleTool.downloadUrl;
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Unable to fetch registry to resolve a tool package download URL",
            };
        }

        const downloadPath = path.join(tempDir, `${SAMPLE_TOOL_ID}-download-test.tar.gz`);

        try {
            if (!fs.existsSync(tempDir)) {
                fs.mkdirSync(tempDir, { recursive: true });
            }

            logInfo(`[Troubleshooting] Testing tool package download: ${downloadUrl}`);

            await new Promise<void>((resolve, reject) => {
                const download = (url: string, redirectDepth = 0) => {
                    const protocol = url.startsWith("https") ? https : http;
                    const request = protocol.get(
                        url,
                        {
                            agent: this.proxyManager.getAgentForUrl(url),
                        },
                        (res) => {
                            if ((res.statusCode === 302 || res.statusCode === 301) && res.headers.location) {
                                if (redirectDepth > 5) {
                                    reject(new Error("Too many redirects while downloading test tool"));
                                    return;
                                }
                                logInfo(`[Troubleshooting] Following redirect to ${res.headers.location}`);
                                download(res.headers.location, redirectDepth + 1);
                                return;
                            }

                            if (res.statusCode !== 200) {
                                reject(new Error(`Download failed: HTTP ${res.statusCode}`));
                                return;
                            }

                            const fileStream = createWriteStream(downloadPath);
                            res.pipe(fileStream);

                            fileStream.on("finish", () => {
                                fileStream.close();
                                resolve();
                            });

                            fileStream.on("error", (err) => {
                                if (fs.existsSync(downloadPath)) {
                                    fs.unlinkSync(downloadPath);
                                }
                                reject(err);
                            });
                        },
                    );

                    request.on("error", (err) => {
                        reject(new Error(`Network error: ${err.message}`));
                    });

                    request.setTimeout(30000, () => {
                        request.destroy();
                        reject(new Error("Download timeout after 30 seconds"));
                    });
                };

                download(downloadUrl);
            });

            const stats = fs.statSync(downloadPath);
            const fileSizeMB = (stats.size / (1024 * 1024)).toFixed(2);

            fs.unlinkSync(downloadPath);
            fs.rmSync(tempDir, { recursive: true, force: true });

            return {
                success: true,
                message: `Successfully downloaded tool package (${fileSizeMB} MB)`,
            };
        } catch (error) {
            try {
                if (fs.existsSync(tempDir)) {
                    fs.rmSync(tempDir, { recursive: true, force: true });
                }
            } catch (cleanupError) {
                logWarn("[Troubleshooting] Failed to clean up tool download test artifacts");
            }

            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Unknown error during tool download test",
            };
        }
    }

    /**
     * Check user settings file
     * Verifies that user settings can be loaded and are valid
     */
    private async checkUserSettings(): Promise<{ success: boolean; message?: string }> {
        try {
            const settings = this.settingsManager.getUserSettings();
            if (!settings) {
                logError("[Troubleshooting] User settings returned null or undefined");
                return {
                    success: false,
                    message: "User settings file could not be loaded",
                };
            }

            // Verify essential settings exist
            const hasTheme = settings.theme !== undefined;
            const hasAutoUpdate = settings.autoUpdate !== undefined;

            if (!hasTheme || !hasAutoUpdate) {
                const missingFields = [];
                if (!hasTheme) missingFields.push("theme");
                if (!hasAutoUpdate) missingFields.push("autoUpdate");

                logWarn("[Troubleshooting] User settings missing required fields");

                return {
                    success: false,
                    message: `User settings missing required fields: ${missingFields.join(", ")}`,
                };
            }

            logInfo(`[Troubleshooting] User settings check passed with ${Object.keys(settings).length} properties`);
            return {
                success: true,
                message: `User settings loaded successfully (${Object.keys(settings).length} properties)`,
            };
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Failed to load user settings",
            };
        }
    }

    /**
     * Check tool settings storage
     * Verifies that tool settings can be accessed
     */
    private async checkToolSettings(): Promise<{ success: boolean; message?: string }> {
        try {
            const installedTools = this.toolManager.getAllTools();
            let toolSettingsCount = 0;

            // Try to read settings for each installed tool
            for (const tool of installedTools) {
                try {
                    const toolSettings = this.settingsManager.getToolSettings(tool.id);
                    if (toolSettings && Object.keys(toolSettings).length > 0) {
                        toolSettingsCount++;
                    }
                } catch (toolError) {
                    // Log individual tool setting errors but don't fail the check
                    logInfo(`[Troubleshooting] Could not load settings for tool ${tool.id}: ${toolError}`);
                }
            }

            logInfo(`[Troubleshooting] Tool settings check passed: ${toolSettingsCount} tools with settings out of ${installedTools.length} loaded tools`);
            return {
                success: true,
                message: `Tool settings accessible (${toolSettingsCount} configured out of ${installedTools.length} loaded tools)`,
            };
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Failed to access tool settings",
            };
        }
    }

    /**
     * Check connections storage
     * Verifies that connections can be loaded and are valid
     */
    private async checkConnections(): Promise<{ success: boolean; message?: string; connectionCount?: number }> {
        try {
            const connections = this.connectionsManager.getConnections();

            if (!Array.isArray(connections)) {
                logError("[Troubleshooting] Connections is not an array");
                return {
                    success: false,
                    message: "Connections data is corrupted (not an array)",
                };
            }

            // Verify connections have required fields
            let validConnections = 0;
            const invalidConnections = [];

            for (const conn of connections) {
                if (conn.id && conn.name && conn.url) {
                    validConnections++;
                } else {
                    invalidConnections.push({
                        id: conn.id || "missing",
                        name: conn.name || "missing",
                        hasUrl: !!conn.url,
                    });
                }
            }

            if (invalidConnections.length > 0) {
                logWarn("[Troubleshooting] Some connections have invalid structure");
            }

            logInfo(`[Troubleshooting] Connections check passed: ${validConnections} valid connections out of ${connections.length} total`);
            return {
                success: true,
                message: `Connections loaded successfully (${validConnections} valid out of ${connections.length} total)`,
                connectionCount: validConnections,
            };
        } catch (error) {
            logError(error as Error);
            return {
                success: false,
                message: error instanceof Error ? error.message : "Failed to load connections",
            };
        }
    }

    /**
     * Initialize the application
     */
    async initialize(): Promise<void> {
        logCheckpoint("Application initialization started");

        try {
            // Set app user model ID for Windows notifications
            if (process.platform === "win32") {
                app.setAppUserModelId("com.powerplatform.toolbox");
            }

            // Register custom protocol scheme before app is ready
            this.browserviewProtocolManager.registerScheme();

            // Register deep link protocol handler (pptb://)
            this.protocolHandlerManager.registerScheme();

            // Initialize early protocol listeners (single-instance lock, open-url, second-instance)
            // MUST be called before app.whenReady() so no deep link is missed.
            this.protocolHandlerManager.initialize();

            await app.whenReady();
            logCheckpoint("Electron app ready");

            await this.proxyManager.initialize();

            // Register protocol handler after app is ready
            this.browserviewProtocolManager.registerHandler();

            this.createWindow();
            logCheckpoint("Main window created");

            // Create the system tray icon so the app is accessible when its window is closed.
            this.trayManager?.create();
            logCheckpoint("Tray icon created");

            // Set up deep link protocol handler callback after the main window exists.
            // The callback defers IPC delivery until the renderer has finished loading so
            // that protocol URLs captured during startup (buffered in pendingUrls) are
            // reliably delivered even on a cold launch via pptb://.
            this.protocolHandlerManager.setupProtocolHandler(async (action, params) => {
                logInfo(`[ProtocolHandler] Received ${action} request for tool: ${params.toolId}`);

                // Bring app window to focus
                this.showAndFocusMainWindow();

                // Deliver the IPC event to the renderer.  If the renderer is still
                // loading (e.g. cold launch via protocol URL), defer until it finishes.
                if (this.mainWindow) {
                    const webContents = this.mainWindow.webContents;
                    const deliver = (): void => {
                        if (!webContents.isDestroyed()) {
                            webContents.send(EVENT_CHANNELS.PROTOCOL_INSTALL_TOOL_REQUEST, {
                                toolId: params.toolId,
                                toolName: params.toolName,
                            });
                        }
                    };

                    if (webContents.isLoading()) {
                        webContents.once("did-finish-load", deliver);
                    } else {
                        deliver();
                    }
                }
            });

            // Load all installed tools from registry
            try {
                await this.toolManager.loadAllInstalledTools();
                logCheckpoint("Tools loaded from registry");
            } catch (error) {
                logError(error instanceof Error ? error : new Error(String(error)));
            }

            // Check if auto-update is enabled
            const autoUpdate = this.settingsManager.getSetting("autoUpdate");
            if (autoUpdate) {
                // Enable automatic update checks every 6 hours
                this.autoUpdateManager.enableAutoUpdateChecks(6);
            }

            // Clear any msal caches on startup
            await this.authManager.cleanup();
            this.connectionsManager.clearAllConnectionTokens();

            // Providers may prompt for sign-in and must not block application startup.
            void this.extensionManager.start().catch((error) => logError("[Extensions] Startup failed", error));

            app.on("activate", () => {
                // On macOS the app stays alive after the window is closed.
                // When the user clicks the Dock icon (or the tray "Open" item),
                // restore the existing window if it still exists, otherwise create a new one.
                this.showAndFocusMainWindow();
            });

            app.on("window-all-closed", () => {
                // On macOS the app intentionally stays alive after all windows are closed so
                // background tool execution can continue.  The exception is when the user
                // explicitly quits (via the tray "Quit" item, Cmd+Q, or the app menu) — in
                // that case `isQuitting` is already true and we allow the quit to proceed.
                if (process.platform !== "darwin" || this.isQuitting) {
                    app.quit();
                }
            });

            this.quitCoordinator = new WorkerQuitCoordinator({
                confirm: () => {
                    const alreadyConfirmed = this.hasConfirmedPreventCloseForQuit;
                    this.hasConfirmedPreventCloseForQuit = false;
                    if (!alreadyConfirmed && this.toolWindowManager?.hasPreventCloseTools() && !this.toolWindowManager.confirmAppCloseIfPrevented(this.mainWindow ?? undefined)) return false;
                    return true;
                },
                stopWorkers: () => this.workerBrokerManager.shutdown(),
                cleanup: async () => {
                    this.isQuitting = true;
                    logCheckpoint("Application shutting down");
                    await this.mcpServerManager.stop();
                    this.autoUpdateManager.disableAutoUpdateChecks();
                    this.stopTokenExpiryChecks();
                    this.connectionProviderManager.dispose();
                    this.connectionProviderPromptManager.dispose();
                    await this.authManager.cleanup();
                    this.connectionsManager.clearAllConnectionTokens();
                    this.trayManager?.destroy();
                },
                quit: () => app.quit(),
                cancelled: () => {
                    this.isQuitting = false;
                    this.hasConfirmedPreventCloseForQuit = false;
                },
                failed: (error) => logError("Application worker shutdown failed", error),
            });
            app.on("before-quit", (event) => this.quitCoordinator!.handle(event));

            logCheckpoint("Application initialization completed successfully");
        } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            logError(err);
            logCheckpoint("Application initialization failed", { error: err.message });
            throw error;
        }
    }
}

// Enforce single-instance behavior for all channels and launch modes.
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
    app.quit();
} else {
    const toolboxApp = new ToolBoxApp();

    app.on("second-instance", () => {
        toolboxApp.handleSecondInstanceLaunch();
    });

    // Create and initialize the application
    toolboxApp.initialize().catch((error) => {
        logError(error instanceof Error ? error : new Error(String(error)));
    });
}
