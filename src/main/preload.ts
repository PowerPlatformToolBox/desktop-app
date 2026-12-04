import { contextBridge, ipcRenderer } from "electron";
import type { ConnectionIds, ConnectionTarget } from "../common/connectionSlots";
import {
    AGENT_INVOCATION_CHANNELS,
    CONNECTION_CHANNELS,
    DATAVERSE_CHANNELS,
    DATAVERSE_HEADER_CONSENT_CHANNELS,
    EVENT_CHANNELS,
    EXTENSION_CHANNELS,
    FILESYSTEM_CHANNELS,
    MCP_SERVER_CHANNELS,
    NATIVE_WORKER_CONSENT_CHANNELS,
    SETTINGS_CHANNELS,
    SPLIT_LAYOUT_CHANNELS,
    TERMINAL_CHANNELS,
    TOOL_CHANNELS,
    TOOL_IDEA_CHANNELS,
    TOOL_WINDOW_CHANNELS,
    UPDATE_CHANNELS,
    UTIL_CHANNELS,
} from "../common/ipc/channels";
import type {
    DataverseHeaderConsentDecision,
    DataverseHeaderConsentRequest,
    EntityRelatedMetadataPath,
    EntityRelatedMetadataResponse,
    LastUsedToolUpdate,
    NativeWorkerConsentDecision,
    NativeWorkerConsentRequest,
    ProxySettings,
} from "../common/types";

/**
 * Preload script that exposes safe APIs to the renderer process
 * This is for the main PPTB UI, not for tools
 */
contextBridge.exposeInMainWorld("toolboxAPI", {
    extensions: {
        list: () => ipcRenderer.invoke(EXTENSION_CHANNELS.LIST),
        loadLocal: (rootPath: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.LOAD_LOCAL, rootPath),
        reload: (id: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.RELOAD, id),
        unload: (id: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.UNLOAD, id),
        refreshProvider: (id: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.REFRESH_PROVIDER, id),
        catalog: () => ipcRenderer.invoke(EXTENSION_CHANNELS.CATALOG),
        install: (sourceId: string, id: string, version: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.INSTALL, sourceId, id, version),
        installNpm: (packageName: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.INSTALL_NPM, packageName),
        update: (id: string) => ipcRenderer.invoke(EXTENSION_CHANNELS.UPDATE, id),
    },
    // Settings - Only for PPTB UI
    getUserSettings: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_USER_SETTINGS),
    updateUserSettings: (settings: unknown) => ipcRenderer.invoke(SETTINGS_CHANNELS.UPDATE_USER_SETTINGS, settings),
    getSetting: (key: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_SETTING, key),
    setSetting: (key: string, value: unknown) => ipcRenderer.invoke(SETTINGS_CHANNELS.SET_SETTING, key, value),
    getMcpAccessToken: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_MCP_ACCESS_TOKEN),

    // Connections namespace - organized like in the iframe
    connections: {
        add: (connection: unknown) => ipcRenderer.invoke(CONNECTION_CHANNELS.ADD_CONNECTION, connection),
        update: (id: string, updates: unknown) => ipcRenderer.invoke(CONNECTION_CHANNELS.UPDATE_CONNECTION, id, updates),
        delete: (id: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.DELETE_CONNECTION, id),
        getDeleteBlocker: (id: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.GET_CONNECTION_DELETE_BLOCKER, id),
        getAll: () => ipcRenderer.invoke(CONNECTION_CHANNELS.GET_CONNECTIONS),
        getById: (connectionId: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.GET_CONNECTION_BY_ID, connectionId),
        test: (connection: unknown) => ipcRenderer.invoke(CONNECTION_CHANNELS.TEST_CONNECTION, connection),
        isTokenExpired: (connectionId: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.IS_TOKEN_EXPIRED, connectionId),
        refreshToken: (connectionId: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.REFRESH_TOKEN, connectionId),
        authenticate: (connectionId: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.SET_ACTIVE_CONNECTION, connectionId),
        checkBrowserInstalled: (browserType: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.CHECK_BROWSER_INSTALLED, browserType),
        getBrowserProfiles: (browserType: string) => ipcRenderer.invoke(CONNECTION_CHANNELS.GET_BROWSER_PROFILES, browserType),
        exportConnections: (ids?: string[]) => ipcRenderer.invoke(CONNECTION_CHANNELS.EXPORT_CONNECTIONS, ids),
        importConnections: (data: unknown) => ipcRenderer.invoke(CONNECTION_CHANNELS.IMPORT_CONNECTIONS, data),
        getProviders: () => ipcRenderer.invoke(CONNECTION_CHANNELS.GET_CONNECTION_PROVIDERS),
        refreshProviders: () => ipcRenderer.invoke(CONNECTION_CHANNELS.REFRESH_CONNECTION_PROVIDERS),
        getSystemUsersForConnection: (connectionId: string) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_SYSTEM_USERS_BY_CONNECTION, connectionId),
        searchSystemUsersForConnection: (connectionId: string, search?: string, nextLink?: string) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.SEARCH_SYSTEM_USERS_BY_CONNECTION, connectionId, search, nextLink),
    },

    // Tools - Only for PPTB UI
    getAllTools: () => ipcRenderer.invoke(TOOL_CHANNELS.GET_ALL_TOOLS),
    getTool: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL, toolId),
    loadTool: (packageName: string) => ipcRenderer.invoke(TOOL_CHANNELS.LOAD_TOOL, packageName),
    unloadTool: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.UNLOAD_TOOL, toolId),
    installTool: (packageName: string) => ipcRenderer.invoke(TOOL_CHANNELS.INSTALL_TOOL, packageName),
    uninstallTool: (packageName: string, toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.UNINSTALL_TOOL, packageName, toolId),
    getToolWebviewHtml: (packageName: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL_WEBVIEW_HTML, packageName),
    getToolIconSvg: (toolId: string, iconPath: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL_ICON_SVG, toolId, iconPath),
    getToolContext: (packageName: string, connectionUrl?: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL_CONTEXT, packageName, connectionUrl),

    // Tool Window Management (NEW - BrowserView based)
    launchToolWindow: (instanceId: string, tool: unknown, primaryConnectionId: string | null, secondaryConnectionId?: string | null, connectionIds?: ConnectionIds) =>
        ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.LAUNCH, instanceId, tool, primaryConnectionId, secondaryConnectionId, connectionIds),
    launchToolWithContext: (
        callerInstanceId: string,
        calleeInstanceId: string,
        tool: unknown,
        primaryConnectionId: string | null,
        secondaryConnectionId: string | null,
        prefillData: Record<string, unknown>,
        noReturn?: boolean,
        connectionIds?: ConnectionIds,
    ) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.LAUNCH_WITH_CONTEXT, callerInstanceId, calleeInstanceId, tool, primaryConnectionId, secondaryConnectionId, prefillData, noReturn, connectionIds),
    switchToolWindow: (instanceId: string) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.SWITCH, instanceId),
    closeToolWindow: (instanceId: string) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.CLOSE, instanceId),
    hideToolWindows: () => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.HIDE_ALL),
    getActiveToolWindow: () => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.GET_ACTIVE),
    getOpenToolWindows: () => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.GET_OPEN_TOOLS),
    updateToolConnection: (instanceId: string, primaryConnectionId: string | null, secondaryConnectionId?: string | null) =>
        ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTION, instanceId, primaryConnectionId, secondaryConnectionId),
    updateToolConnections: (instanceId: string, connectionIds: ConnectionIds) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.UPDATE_TOOL_CONNECTIONS, instanceId, connectionIds),
    getToolImpersonation: (instanceId: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.GET_IMPERSONATION, instanceId, connectionTarget),
    setToolImpersonation: (instanceId: string, user: unknown, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.SET_IMPERSONATION, instanceId, user, connectionTarget),
    resetToolImpersonation: (instanceId: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.RESET_IMPERSONATION, instanceId, connectionTarget),
    findToolsByCapability: (tag: string) => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.FIND_TOOLS_BY_CAPABILITY, tag),
    /** Trigger banner "Return to Caller" — resolves the currently active callee's invocation with null and auto-closes it. */
    returnToCallerBanner: () => ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.RETURN_INVOCATION_DATA, null, null),
    onInvocationBannerState: (callback: (state: { visible: boolean; callerToolName?: string }) => void) => {
        ipcRenderer.on(TOOL_WINDOW_CHANNELS.INVOCATION_BANNER_STATE, (_event, state) => callback(state));
    },
    /** Listen for multi-connection prompts triggered by an invocation that requires a secondary connection. */
    onInvocationConnectionsPrompt: (
        callback: (prompt: {
            requestId: string;
            toolName: string;
            minConnections: number;
            maxConnections: number;
            inheritedConnectionIds: ConnectionIds;
            apiFeatures?: import("../common/types/tool").ToolFeatures;
        }) => void,
    ) => {
        ipcRenderer.on(TOOL_WINDOW_CHANNELS.INVOCATION_PROMPT_CONNECTIONS, (_event, prompt) => callback(prompt));
    },
    /** Reply to a multi-connection prompt with the selected connection IDs (or null to cancel). */
    provideInvocationConnections: (requestId: string, result: { connectionIds: ConnectionIds; primaryConnectionId?: string | null; secondaryConnectionId?: string | null } | null) =>
        ipcRenderer.invoke(TOOL_WINDOW_CHANNELS.PROVIDE_INVOCATION_CONNECTIONS, requestId, result),
    /**
     * Listen for inter-tool callee launch notifications. Fired once the callee BrowserView
     * is ready so the renderer can create a dedicated tab for the callee instance.
     */
    onCalleeToolOpened: (
        callback: (data: {
            calleeInstanceId: string;
            callerInstanceId: string;
            tool: unknown;
            connectionIds: ConnectionIds;
            primaryConnectionId: string | null;
            secondaryConnectionId: string | null;
        }) => void,
    ) => {
        ipcRenderer.on(TOOL_WINDOW_CHANNELS.CALLEE_TOOL_OPENED, (_event, data) => callback(data));
    },
    /**
     * Listen for inter-tool callee auto-close notifications. Fired after the callee is
     * auto-closed by the main process so the renderer can remove the tab and return focus
     * to the caller.
     */
    onCalleeToolClosed: (callback: (data: { calleeInstanceId: string; callerInstanceId: string }) => void) => {
        ipcRenderer.on(TOOL_WINDOW_CHANNELS.CALLEE_TOOL_CLOSED, (_event, data) => callback(data));
    },

    // Split layout namespace
    splitLayout: {
        activate: (leftInstanceId: string, rightInstanceId: string) => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.ACTIVATE, leftInstanceId, rightInstanceId),
        deactivate: () => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.DEACTIVATE),
        setRatio: (ratio: number) => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.SET_RATIO, ratio),
        getState: () => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.GET_STATE),
        switchPane: (pane: "left" | "right", instanceId: string) => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.SWITCH_PANE, pane, instanceId),
        moveToPane: (instanceId: string, targetPane: "left" | "right") => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.MOVE_TO_PANE, instanceId, targetPane),
        focusPane: (pane: "left" | "right") => ipcRenderer.invoke(SPLIT_LAYOUT_CHANNELS.FOCUS_PANE, pane),
        onStateChanged: (callback: (state: import("../common/types/api").SplitLayoutState) => void) => {
            ipcRenderer.on(SPLIT_LAYOUT_CHANNELS.STATE_CHANGED, (_event, state) => callback(state));
        },
    },

    // Favorite tools - Only for PPTB UI
    addFavoriteTool: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.ADD_FAVORITE_TOOL, toolId),
    removeFavoriteTool: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.REMOVE_FAVORITE_TOOL, toolId),
    getFavoriteTools: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_FAVORITE_TOOLS),
    isFavoriteTool: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.IS_FAVORITE_TOOL, toolId),
    toggleFavoriteTool: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.TOGGLE_FAVORITE_TOOL, toolId),

    // Local tool development (DEBUG MODE)
    loadLocalTool: (localPath: string) => ipcRenderer.invoke(TOOL_CHANNELS.LOAD_LOCAL_TOOL, localPath),
    getLocalToolWebviewHtml: (localPath: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_LOCAL_TOOL_WEBVIEW_HTML, localPath),
    openDirectoryPicker: () => ipcRenderer.invoke(TOOL_CHANNELS.OPEN_DIRECTORY_PICKER),

    // Registry-based tools (new primary method)
    fetchRegistryTools: (options?: { forceRefresh?: boolean }) => ipcRenderer.invoke(TOOL_CHANNELS.FETCH_REGISTRY_TOOLS, options),
    getRegistryIssues: () => ipcRenderer.invoke(TOOL_CHANNELS.GET_REGISTRY_ISSUES),
    signInMarketplaceSource: (sourceId: string) => ipcRenderer.invoke(TOOL_CHANNELS.SIGN_IN_MARKETPLACE_SOURCE, sourceId),
    fetchCommunityLinks: () => ipcRenderer.invoke(TOOL_CHANNELS.FETCH_COMMUNITY_LINKS),
    fetchSponsors: () => ipcRenderer.invoke(TOOL_CHANNELS.FETCH_SPONSORS),
    getKnownCapabilityTags: () => ipcRenderer.invoke(TOOL_CHANNELS.GET_KNOWN_CAPABILITY_TAGS),
    installToolFromRegistry: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.INSTALL_TOOL_FROM_REGISTRY, toolId),
    checkToolUpdates: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.CHECK_TOOL_UPDATES, toolId),
    updateTool: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.UPDATE_TOOL, toolId),
    isToolUpdating: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.IS_TOOL_UPDATING, toolId),
    checkBetaPackage: (npmPackageName: string) => ipcRenderer.invoke(TOOL_CHANNELS.CHECK_BETA_PACKAGE, npmPackageName),
    installPrereleaseToolFromNpm: (npmPackageName: string) => ipcRenderer.invoke(TOOL_CHANNELS.INSTALL_PRERELEASE_TOOL, npmPackageName),
    submitToolRating: (toolId: string, rating: number, comment?: string, toolVersion?: string) => ipcRenderer.invoke(TOOL_CHANNELS.SUBMIT_TOOL_RATING, toolId, rating, comment, toolVersion),
    getToolReviewContext: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL_REVIEW_CONTEXT, toolId),
    getMyToolRating: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_MY_TOOL_RATING, toolId),
    fetchToolIdeas: () => ipcRenderer.invoke(TOOL_IDEA_CHANNELS.FETCH),
    submitToolIdea: (idea: unknown) => ipcRenderer.invoke(TOOL_IDEA_CHANNELS.SUBMIT, idea),
    upvoteToolIdea: (ideaId: string) => ipcRenderer.invoke(TOOL_IDEA_CHANNELS.UPVOTE, ideaId),
    removeToolIdeaVote: (ideaId: string) => ipcRenderer.invoke(TOOL_IDEA_CHANNELS.REMOVE_VOTE, ideaId),

    // Tool Settings - Only for PPTB UI
    getToolSettings: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_TOOL_SETTINGS, toolId),
    updateToolSettings: (toolId: string, settings: unknown) => ipcRenderer.invoke(SETTINGS_CHANNELS.UPDATE_TOOL_SETTINGS, toolId, settings),

    // CSP consent management - Only for PPTB UI
    hasCspConsent: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.HAS_CSP_CONSENT, toolId),
    grantCspConsent: (toolId: string, requiredDomains?: string[], approvedOptionalDomains?: string[], seenOptionalDomains?: string[]) =>
        ipcRenderer.invoke(SETTINGS_CHANNELS.GRANT_CSP_CONSENT, toolId, requiredDomains, approvedOptionalDomains, seenOptionalDomains),
    revokeCspConsent: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.REVOKE_CSP_CONSENT, toolId),
    getCspConsents: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_CSP_CONSENTS),
    getDataverseHeaderConsents: () => ipcRenderer.invoke(DATAVERSE_HEADER_CONSENT_CHANNELS.GET_ALL),
    getNativeWorkerConsents: () => ipcRenderer.invoke(NATIVE_WORKER_CONSENT_CHANNELS.GET_ALL),
    revokeNativeWorkerConsent: (fingerprint: string) => ipcRenderer.invoke(NATIVE_WORKER_CONSENT_CHANNELS.REVOKE, fingerprint),
    respondToNativeWorkerConsent: (requestId: string, decision: NativeWorkerConsentDecision) => ipcRenderer.invoke(NATIVE_WORKER_CONSENT_CHANNELS.RESPOND, requestId, decision),
    onNativeWorkerConsentRequest: (callback: (request: NativeWorkerConsentRequest) => void) => {
        const listener = (_event: Electron.IpcRendererEvent, request: NativeWorkerConsentRequest) => callback(request);
        ipcRenderer.on(NATIVE_WORKER_CONSENT_CHANNELS.REQUEST, listener);
        return () => ipcRenderer.removeListener(NATIVE_WORKER_CONSENT_CHANNELS.REQUEST, listener);
    },
    onNativeWorkerConsentClosed: (callback: (requestId: string) => void) => {
        const listener = (_event: Electron.IpcRendererEvent, requestId: string) => callback(requestId);
        ipcRenderer.on(NATIVE_WORKER_CONSENT_CHANNELS.CLOSED, listener);
        return () => ipcRenderer.removeListener(NATIVE_WORKER_CONSENT_CHANNELS.CLOSED, listener);
    },
    revokeDataverseHeaderConsent: (toolId: string) => ipcRenderer.invoke(DATAVERSE_HEADER_CONSENT_CHANNELS.REVOKE, toolId),
    respondToDataverseHeaderConsent: (requestId: string, decision: DataverseHeaderConsentDecision) => ipcRenderer.invoke(DATAVERSE_HEADER_CONSENT_CHANNELS.RESPOND, requestId, decision),
    onDataverseHeaderConsentRequest: (callback: (request: DataverseHeaderConsentRequest) => void) => {
        ipcRenderer.on(DATAVERSE_HEADER_CONSENT_CHANNELS.REQUEST, (_event, request) => callback(request));
    },

    // Tool-Connection mapping - Only for PPTB UI
    setToolConnection: (toolId: string, connectionId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.SET_TOOL_CONNECTION, toolId, connectionId),
    getToolConnection: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_TOOL_CONNECTION, toolId),
    removeToolConnection: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION, toolId),
    getAllToolConnections: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_ALL_TOOL_CONNECTIONS),

    // Tool secondary connection management
    setToolSecondaryConnection: (toolId: string, connectionId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.SET_TOOL_SECONDARY_CONNECTION, toolId, connectionId),
    getToolSecondaryConnection: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_TOOL_SECONDARY_CONNECTION, toolId),
    removeToolSecondaryConnection: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.REMOVE_TOOL_SECONDARY_CONNECTION, toolId),
    getAllToolSecondaryConnections: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_ALL_TOOL_SECONDARY_CONNECTIONS),
    setToolConnectionSlots: (toolId: string, connectionIds: ConnectionIds) => ipcRenderer.invoke(SETTINGS_CHANNELS.SET_TOOL_CONNECTION_SLOTS, toolId, connectionIds),
    getToolConnectionSlots: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_TOOL_CONNECTION_SLOTS, toolId),
    removeToolConnectionSlots: (toolId: string) => ipcRenderer.invoke(SETTINGS_CHANNELS.REMOVE_TOOL_CONNECTION_SLOTS, toolId),

    // Recently used tools - Only for PPTB UI
    addLastUsedTool: (entry: LastUsedToolUpdate) => ipcRenderer.invoke(SETTINGS_CHANNELS.ADD_LAST_USED_TOOL, entry),
    getLastUsedTools: () => ipcRenderer.invoke(SETTINGS_CHANNELS.GET_LAST_USED_TOOLS),
    clearLastUsedTools: () => ipcRenderer.invoke(SETTINGS_CHANNELS.CLEAR_LAST_USED_TOOLS),

    // Webview URL generation - Only for PPTB UI
    getToolWebviewUrl: (toolId: string) => ipcRenderer.invoke(TOOL_CHANNELS.GET_TOOL_WEBVIEW_URL, toolId),

    // Utils namespace - organized like in the iframe
    utils: {
        showNotification: (options: unknown) => ipcRenderer.invoke(UTIL_CHANNELS.SHOW_NOTIFICATION, options),
        showContextMenu: (request: unknown) => ipcRenderer.invoke(UTIL_CHANNELS.SHOW_CONTEXT_MENU, request),
        copyToClipboard: (text: string) => ipcRenderer.invoke(UTIL_CHANNELS.COPY_TO_CLIPBOARD, text),
        getCurrentTheme: () => ipcRenderer.invoke(UTIL_CHANNELS.GET_CURRENT_THEME),
        executeParallel: async <T = unknown>(...operations: Array<Promise<T> | (() => Promise<T>)>) => {
            // Convert any functions to promises and execute all in parallel
            const promises = operations.map((op) => (typeof op === "function" ? op() : op));
            return Promise.all(promises);
        },
        showModalWindow: (options: unknown) => ipcRenderer.invoke(UTIL_CHANNELS.SHOW_MODAL_WINDOW, options),
        closeModalWindow: () => ipcRenderer.invoke(UTIL_CHANNELS.CLOSE_MODAL_WINDOW),
        sendModalMessage: (payload: unknown) => ipcRenderer.invoke(UTIL_CHANNELS.SEND_MODAL_MESSAGE, payload),
        restartApp: () => ipcRenderer.invoke(UTIL_CHANNELS.RESTART_APP),
    },

    // Troubleshooting namespace - organized like other features
    troubleshooting: {
        checkSupabaseConnectivity: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_SUPABASE_CONNECTIVITY),
        checkRegistryFile: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_REGISTRY_FILE),
        checkUserSettings: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_USER_SETTINGS),
        checkToolSettings: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_TOOL_SETTINGS),
        checkConnections: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_CONNECTIONS),
        checkToolDownload: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_TOOL_DOWNLOAD),
        checkInternetConnectivity: () => ipcRenderer.invoke(UTIL_CHANNELS.CHECK_INTERNET_CONNECTIVITY),
        testProxyConnection: (settings?: ProxySettings) => ipcRenderer.invoke(UTIL_CHANNELS.TEST_PROXY_CONNECTION, settings),
    },

    // FileSystem namespace - filesystem operations
    fileSystem: {
        readText: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.READ_TEXT, path),
        readBinary: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.READ_BINARY, path),
        exists: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.EXISTS, path),
        stat: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.STAT, path),
        readDirectory: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.READ_DIRECTORY, path),
        writeText: (path: string, content: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.WRITE_TEXT, path, content),
        createDirectory: (path: string) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.CREATE_DIRECTORY, path),
        saveFile: (defaultPath: string, content: unknown, filters?: Array<{ name: string; extensions: string[] }>) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.SAVE_FILE, defaultPath, content, filters),
        selectPath: (options?: unknown) => ipcRenderer.invoke(FILESYSTEM_CHANNELS.SELECT_PATH, options),
    },

    // External URL - Only for PPTB UI
    openExternal: (url: string) => ipcRenderer.invoke(UTIL_CHANNELS.OPEN_EXTERNAL, url),

    // Main window controls for the custom renderer title bar
    window: {
        minimize: () => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_MINIMIZE),
        toggleMaximize: () => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_TOGGLE_MAXIMIZE),
        close: () => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_CLOSE),
        isMaximized: () => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_IS_MAXIMIZED) as Promise<boolean>,
        isFullScreen: () => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_IS_FULL_SCREEN) as Promise<boolean>,
        onFullScreenChanged: (callback: (isFullScreen: boolean) => void) => {
            ipcRenderer.on(UTIL_CHANNELS.WINDOW_FULL_SCREEN_CHANGED, (_event, isFullScreen: boolean) => callback(isFullScreen));
        },
        openMenu: (menuLabel: string, x: number, y: number) => ipcRenderer.invoke(UTIL_CHANNELS.WINDOW_OPEN_MENU, menuLabel, x, y),
    },

    // Favicon proxy - fetches a favicon URL via main process to bypass renderer CSP
    fetchFavicon: (url: string) => ipcRenderer.invoke(UTIL_CHANNELS.FETCH_FAVICON, url) as Promise<string | null>,

    // Terminal namespace - organized like in the iframe
    terminal: {
        create: (toolId: string, options: unknown) => ipcRenderer.invoke(TERMINAL_CHANNELS.CREATE_TERMINAL, toolId, options),
        execute: (terminalId: string, command: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.EXECUTE_COMMAND, terminalId, command),
        close: (terminalId: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.CLOSE_TERMINAL, terminalId),
        get: (terminalId: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.GET_TERMINAL, terminalId),
        list: (toolId: string) => ipcRenderer.invoke(TERMINAL_CHANNELS.GET_TOOL_TERMINALS, toolId),
        listAll: () => ipcRenderer.invoke(TERMINAL_CHANNELS.GET_ALL_TERMINALS),
        setVisibility: (terminalId: string, visible: boolean) => ipcRenderer.invoke(TERMINAL_CHANNELS.SET_VISIBILITY, terminalId, visible),
    },

    // Events namespace - organized like in the iframe
    events: {
        getHistory: (limit?: number) => ipcRenderer.invoke(UTIL_CHANNELS.GET_EVENT_HISTORY, limit),
        on: (callback: (event: unknown, payload: unknown) => void) => {
            ipcRenderer.on(EVENT_CHANNELS.TOOLBOX_EVENT, callback);
        },
        off: (callback: (event: unknown, payload: unknown) => void) => {
            ipcRenderer.removeListener(EVENT_CHANNELS.TOOLBOX_EVENT, callback);
        },
    },

    // Auto-update - Only for PPTB UI
    checkForUpdates: () => ipcRenderer.invoke(UPDATE_CHANNELS.CHECK_FOR_UPDATES),
    downloadUpdate: () => ipcRenderer.invoke(UPDATE_CHANNELS.DOWNLOAD_UPDATE),
    quitAndInstall: () => ipcRenderer.invoke(UPDATE_CHANNELS.QUIT_AND_INSTALL),
    getAppVersion: () => ipcRenderer.invoke(UPDATE_CHANNELS.GET_APP_VERSION),
    getVersionCompatibilityInfo: () => ipcRenderer.invoke(UPDATE_CHANNELS.GET_VERSION_COMPATIBILITY_INFO),
    onUpdateChecking: (callback: () => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_CHECKING, callback);
    },
    onUpdateAvailable: (callback: (info: unknown) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_AVAILABLE, (_, info) => callback(info));
    },
    onUpdateNotAvailable: (callback: () => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_NOT_AVAILABLE, callback);
    },
    onUpdateDownloadProgress: (callback: (progress: unknown) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_DOWNLOAD_PROGRESS, (_, progress) => callback(progress));
    },
    onUpdateDownloaded: (callback: (info: unknown) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_DOWNLOADED, (_, info) => callback(info));
    },
    onUpdateError: (callback: (error: string) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.UPDATE_ERROR, (_, error) => callback(error));
    },

    // Home page - Only for PPTB UI
    onShowHomePage: (callback: () => void) => {
        ipcRenderer.on(EVENT_CHANNELS.SHOW_HOME_PAGE, callback);
    },

    // Settings tab - Only for PPTB UI
    onOpenSettings: (callback: () => void) => {
        ipcRenderer.on(EVENT_CHANNELS.OPEN_SETTINGS, callback);
    },

    // Authentication dialogs - Only for PPTB UI
    onShowDeviceCodeDialog: (callback: (message: string) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.SHOW_DEVICE_CODE_DIALOG, (_, message) => callback(message));
    },
    onCloseDeviceCodeDialog: (callback: () => void) => {
        ipcRenderer.on(EVENT_CHANNELS.CLOSE_DEVICE_CODE_DIALOG, callback);
    },
    onShowAuthErrorDialog: (callback: (message: string) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.SHOW_AUTH_ERROR_DIALOG, (_, message) => callback(message));
    },

    // Token expiry event
    onTokenExpired: (callback: (data: { connectionId: string; connectionName: string }) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.TOKEN_EXPIRED, (_, data) => callback(data));
    },

    // Tool update events
    onToolUpdateStarted: (callback: (toolId: string) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.TOOL_UPDATE_STARTED, (_, toolId) => callback(toolId));
    },
    onToolUpdateCompleted: (callback: (toolId: string) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.TOOL_UPDATE_COMPLETED, (_, toolId) => callback(toolId));
    },

    // Protocol deep link events
    onProtocolInstallToolRequest: (callback: (params: { toolId: string; toolName: string }) => void) => {
        ipcRenderer.on(EVENT_CHANNELS.PROTOCOL_INSTALL_TOOL_REQUEST, (_, params) => callback(params));
    },

    // About dialog event
    onShowAbout: (
        callback: (info: {
            appVersion: string;
            installId: string;
            locale: string;
            electronVersion: string;
            nodeVersion: string;
            chromeVersion: string;
            platform: string;
            arch: string;
            osVersion: string;
            isInsider: boolean;
        }) => void,
    ) => {
        ipcRenderer.on(EVENT_CHANNELS.SHOW_ABOUT, (_, info) => callback(info));
    },

    // Dataverse API - Can be called by tools via message routing
    dataverse: {
        getSystemUsers: (connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_SYSTEM_USERS, connectionTarget),
        create: (entityLogicalName: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE, entityLogicalName, record, connectionTarget),
        retrieve: (entityLogicalName: string, id: string, columns?: string[], connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.RETRIEVE, entityLogicalName, id, columns, connectionTarget),
        update: (entityLogicalName: string, id: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE, entityLogicalName, id, record, connectionTarget),
        delete: (entityLogicalName: string, id: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE, entityLogicalName, id, connectionTarget),
        retrieveMultiple: (fetchXml: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.RETRIEVE_MULTIPLE, fetchXml, connectionTarget),
        execute: (
            request: { entityName?: string; entityId?: string; operationName: string; operationType: "action" | "function"; parameters?: Record<string, unknown> },
            connectionTarget?: ConnectionTarget,
        ) => ipcRenderer.invoke(DATAVERSE_CHANNELS.EXECUTE, request, connectionTarget),
        fetchXmlQuery: (fetchXml: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.FETCH_XML_QUERY, fetchXml, connectionTarget),
        getEntityMetadata: (entityLogicalName: string, searchByLogicalName: boolean, selectColumns?: string[], connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_ENTITY_METADATA, entityLogicalName, searchByLogicalName, selectColumns, connectionTarget),
        getAllEntitiesMetadata: (selectColumns?: string[], connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_ALL_ENTITIES_METADATA, selectColumns, connectionTarget),
        getEntityRelatedMetadata: <P extends EntityRelatedMetadataPath>(entityLogicalName: string, relatedPath: P, selectColumns?: string[], connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_ENTITY_RELATED_METADATA, entityLogicalName, relatedPath, selectColumns, connectionTarget) as Promise<EntityRelatedMetadataResponse<P>>,
        getSolutions: (selectColumns: string[], connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_SOLUTIONS, selectColumns, connectionTarget),
        getCSDLDocument: (connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_CSDL_DOCUMENT, connectionTarget),
        queryData: (odataQuery: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.QUERY_DATA, odataQuery, connectionTarget),
        publishCustomizations: (tableLogicalName?: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.PUBLISH_CUSTOMIZATIONS, tableLogicalName, connectionTarget),
        createMultiple: (entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_MULTIPLE, entityLogicalName, records, connectionTarget),
        updateMultiple: (entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_MULTIPLE, entityLogicalName, records, connectionTarget),
        getEntitySetName: (entityLogicalName: string) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_ENTITY_SET_NAME, entityLogicalName),
        associate: (primaryEntityName: string, primaryEntityId: string, relationshipName: string, relatedEntityName: string, relatedEntityId: string, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.ASSOCIATE, primaryEntityName, primaryEntityId, relationshipName, relatedEntityName, relatedEntityId, connectionTarget),
        disassociate: (primaryEntityName: string, primaryEntityId: string, relationshipName: string, relatedEntityId: string, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.DISASSOCIATE, primaryEntityName, primaryEntityId, relationshipName, relatedEntityId, connectionTarget),
        deploySolution: (
            base64SolutionContent: string | ArrayBuffer | ArrayBufferView,
            options?: {
                importJobId?: string;
                publishWorkflows?: boolean;
                overwriteUnmanagedCustomizations?: boolean;
                skipProductUpdateDependencies?: boolean;
                convertToManaged?: boolean;
            },
            connectionTarget?: ConnectionTarget,
        ) => ipcRenderer.invoke(DATAVERSE_CHANNELS.DEPLOY_SOLUTION, base64SolutionContent, options, connectionTarget),
        getImportJobStatus: (importJobId: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_IMPORT_JOB_STATUS, importJobId, connectionTarget),
        // Metadata helper utilities
        buildLabel: (text: string, languageCode?: number) => ipcRenderer.invoke(DATAVERSE_CHANNELS.BUILD_LABEL, text, languageCode),
        getAttributeODataType: (attributeType: string) => ipcRenderer.invoke(DATAVERSE_CHANNELS.GET_ATTRIBUTE_ODATA_TYPE, attributeType),
        // Entity (Table) metadata operations
        createEntityDefinition: (entityDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_ENTITY_DEFINITION, entityDefinition, options, connectionTarget),
        updateEntityDefinition: (entityIdentifier: string, entityDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_ENTITY_DEFINITION, entityIdentifier, entityDefinition, options, connectionTarget),
        deleteEntityDefinition: (entityIdentifier: string, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE_ENTITY_DEFINITION, entityIdentifier, connectionTarget),
        // Attribute (Column) metadata operations
        createAttribute: (entityLogicalName: string, attributeDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_ATTRIBUTE, entityLogicalName, attributeDefinition, options, connectionTarget),
        updateAttribute: (
            entityLogicalName: string,
            attributeIdentifier: string,
            attributeDefinition: Record<string, unknown>,
            options?: Record<string, unknown>,
            connectionTarget?: ConnectionTarget,
        ) => ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_ATTRIBUTE, entityLogicalName, attributeIdentifier, attributeDefinition, options, connectionTarget),
        deleteAttribute: (entityLogicalName: string, attributeIdentifier: string, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE_ATTRIBUTE, entityLogicalName, attributeIdentifier, connectionTarget),
        createPolymorphicLookupAttribute: (entityLogicalName: string, attributeDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_POLYMORPHIC_LOOKUP_ATTRIBUTE, entityLogicalName, attributeDefinition, options, connectionTarget),
        // Relationship metadata operations
        createRelationship: (relationshipDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_RELATIONSHIP, relationshipDefinition, options, connectionTarget),
        updateRelationship: (relationshipIdentifier: string, relationshipDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_RELATIONSHIP, relationshipIdentifier, relationshipDefinition, options, connectionTarget),
        deleteRelationship: (relationshipIdentifier: string, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE_RELATIONSHIP, relationshipIdentifier, connectionTarget),
        // Global option set (choice) metadata operations
        createGlobalOptionSet: (optionSetDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.CREATE_GLOBAL_OPTION_SET, optionSetDefinition, options, connectionTarget),
        updateGlobalOptionSet: (optionSetIdentifier: string, optionSetDefinition: Record<string, unknown>, options?: Record<string, unknown>, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_GLOBAL_OPTION_SET, optionSetIdentifier, optionSetDefinition, options, connectionTarget),
        deleteGlobalOptionSet: (optionSetIdentifier: string, connectionTarget?: ConnectionTarget) =>
            ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE_GLOBAL_OPTION_SET, optionSetIdentifier, connectionTarget),
        // Option value modification actions
        insertOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.INSERT_OPTION_VALUE, params, connectionTarget),
        updateOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.UPDATE_OPTION_VALUE, params, connectionTarget),
        deleteOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.DELETE_OPTION_VALUE, params, connectionTarget),
        orderOption: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget) => ipcRenderer.invoke(DATAVERSE_CHANNELS.ORDER_OPTION, params, connectionTarget),
    },

    // Agent invocation logging - Only for PPTB UI
    agentInvocation: {
        getLogs: () => ipcRenderer.invoke(AGENT_INVOCATION_CHANNELS.GET_LOGS),
        clearLogs: () => ipcRenderer.invoke(AGENT_INVOCATION_CHANNELS.CLEAR_LOGS),
    },

    // MCP server details - Only for PPTB UI
    mcpServer: {
        getDetails: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.GET_DETAILS),
        getClientConfigStatuses: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.GET_CLIENT_CONFIG_STATUSES),
        getJobStatus: (jobId: string) => ipcRenderer.invoke(MCP_SERVER_CHANNELS.GET_JOB_STATUS, jobId),
        clearLogs: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.CLEAR_LOGS),
        start: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.START),
        stop: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.STOP),
        configureClaudeDesktop: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.CONFIGURE_CLAUDE_DESKTOP),
        configureVSCode: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.CONFIGURE_VSCODE),
        disconnectClaudeDesktop: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.DISCONNECT_CLAUDE_DESKTOP),
        disconnectVSCode: () => ipcRenderer.invoke(MCP_SERVER_CHANNELS.DISCONNECT_VSCODE),
    },
});

// Expose a simple API namespace for renderer IPC events
contextBridge.exposeInMainWorld("api", {
    on: (channel: string, callback: (...args: unknown[]) => void) => {
        ipcRenderer.on(channel, callback);
    },
    invoke: (channel: string, ...args: unknown[]) => {
        return ipcRenderer.invoke(channel, ...args);
    },
    send: (channel: string, ...args: unknown[]) => {
        ipcRenderer.send(channel, ...args);
    },
});
