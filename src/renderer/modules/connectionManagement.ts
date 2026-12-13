/**
 * Connection management module
 * Handles connection UI, CRUD operations, and authentication
 */

import { logDebug, logError, logInfo, logWarn } from "../../common/logger";
import type { Connection, ConnectionsSortOption, DataverseUser, ModalWindowClosedPayload, ModalWindowMessagePayload, UIConnectionData } from "../../common/types";
import { normalizeConnection, resolveConnectionType, parseConnectionString } from "../../common/types/connection";
import { assertConnectionCompatible, isConnectionCompatible } from "../../common/connectionCompatibility";
import { CONNECTION_PRODUCTS, connectionProductLabel } from "../../common/connectionProduct";
import type { ConnectionType } from "../../common/types/connection";
import darkImpersonationIcon from "../icons/dark/impersonate.svg?raw";
import lightImpersonationIcon from "../icons/light/impersonate.svg?raw";
import { getAddConnectionModalControllerScript } from "../modals/addConnection/controller";
import { getAddConnectionModalView } from "../modals/addConnection/view";
import { getEditConnectionModalControllerScript } from "../modals/editConnection/controller";
import { getEditConnectionModalView } from "../modals/editConnection/view";
import { getImportConnectionSourceModalControllerScript } from "../modals/importConnectionSource/controller";
import { getImportConnectionSourceModalView } from "../modals/importConnectionSource/view";
import { getSelectConnectionModalControllerScript } from "../modals/selectConnection/controller";
import { getSelectConnectionModalView } from "../modals/selectConnection/view";
import { getSelectImpersonationUserModalControllerScript } from "../modals/selectImpersonationUser/controller";
import { getSelectImpersonationUserModalView, ImpersonationPickerContext } from "../modals/selectImpersonationUser/view";
import { getSelectMultiConnectionModalControllerScript } from "../modals/selectMultiConnection/controller";
import { getSelectMultiConnectionModalView, SelectMultiConnectionModalOptions } from "../modals/selectMultiConnection/view";
import { sortConnections } from "../utils/connectionSorting";
import type { ApiRequirements } from "../utils/connectionApis";
import {
    closeBrowserWindowModal,
    offBrowserWindowModalClosed,
    offBrowserWindowModalMessage,
    onBrowserWindowModalClosed,
    onBrowserWindowModalMessage,
    sendBrowserWindowModalMessage,
    showBrowserWindowModal,
} from "./browserWindowModals";

type ConnectionEnvironment = "Dev" | "Test" | "UAT" | "Production";
type ConnectionAuthenticationType = "interactive" | "clientSecret" | "usernamePassword" | "connectionString" | "external";

interface ConnectionFormPayload {
    connectionType?: ConnectionType;
    id?: string;
    name?: string;
    url?: string;
    environment?: ConnectionEnvironment;
    authenticationType?: ConnectionAuthenticationType;
    clientId?: string;
    clientSecret?: string;
    tenantId?: string;
    username?: string;
    password?: string;
    optionalClientId?: string;
    interactiveUsername?: string;
    interactiveTenantId?: string;
    usernamePasswordClientId?: string;
    usernamePasswordTenantId?: string;
    connectionString?: string;
    browserType?: string;
    browserProfile?: string;
    browserProfileName?: string;
    category?: string;
    environmentColor?: string;
    categoryColor?: string;
    enabledForPowerPlatformAPI?: boolean;
    enabledForAzureAPI?: boolean;
    enabledForGraphAPI?: boolean;
}

interface AuthenticateConnectionAction {
    action: "authenticate";
    connectionId: string;
    listType: "primary" | "secondary" | `slot-${number}`;
}

interface ConfirmConnectionsAction {
    action: "confirm";
    connectionIds?: Array<string | null>;
    impersonateSlots?: number[];
    primaryConnectionId?: string;
    secondaryConnectionId?: string | null;
    primaryWantsImpersonation?: boolean;
    secondaryWantsImpersonation?: boolean;
}

interface LegacyConnectionSelection {
    primaryConnectionId?: string;
    secondaryConnectionId?: string;
    action?: never;
}

type SelectMultiConnectionPayload = AuthenticateConnectionAction | ConfirmConnectionsAction | LegacyConnectionSelection;

interface SelectMultiConnectionResult {
    connectionIds: Array<string | null>;
    impersonationUsers: Array<DataverseUser | null>;
    primaryConnectionId: string;
    secondaryConnectionId: string | null;
    primaryImpersonationUser: DataverseUser | null;
    secondaryImpersonationUser: DataverseUser | null;
}

const ADD_CONNECTION_MODAL_CHANNELS = {
    submit: "add-connection:submit",
    submitReady: "add-connection:submit:ready",
    test: "add-connection:test",
    testReady: "add-connection:test:ready",
    testFeedback: "add-connection:test:feedback",
} as const;

const ADD_CONNECTION_MODAL_DIMENSIONS = {
    width: 920,
    height: 700,
};

const EDIT_CONNECTION_MODAL_CHANNELS = {
    submit: "edit-connection:submit",
    submitReady: "edit-connection:submit:ready",
    test: "edit-connection:test",
    testReady: "edit-connection:test:ready",
    testFeedback: "edit-connection:test:feedback",
    populateConnection: "edit-connection:populate",
} as const;

const EDIT_CONNECTION_MODAL_DIMENSIONS = {
    width: 920,
    height: 700,
};

const SELECT_CONNECTION_MODAL_CHANNELS = {
    selectConnection: "select-connection:select",
    connectReady: "select-connection:connect:ready",
    populateConnections: "select-connection:populate",
} as const;

const SELECT_CONNECTION_MODAL_DIMENSIONS = {
    width: 520,
    height: 600,
};

const SELECT_MULTI_CONNECTION_MODAL_CHANNELS = {
    selectConnections: "select-multi-connection:select",
    connectReady: "select-multi-connection:connect:ready",
    populateConnections: "select-multi-connection:populate",
} as const;

const SELECT_MULTI_CONNECTION_MODAL_DIMENSIONS = {
    width: 1040,
    height: 700,
};

const SELECT_IMPERSONATION_USER_MODAL_CHANNELS = {
    selectUser: "select-impersonation-user:select",
    searchUsers: "select-impersonation-user:search",
    usersReady: "select-impersonation-user:ready",
} as const;

const SELECT_IMPERSONATION_USER_MODAL_DIMENSIONS = {
    width: 480,
    height: 560,
};

const IMPORT_CONNECTION_SOURCE_MODAL_CHANNELS = {
    select: "import-connection-source:select",
} as const;

const IMPORT_CONNECTION_SOURCE_MODAL_DIMENSIONS = {
    width: 520,
    height: 600,
};

let addConnectionModalHandlersRegistered = false;
let editConnectionModalHandlersRegistered = false;
let selectConnectionModalHandlersRegistered = false;
let selectMultiConnectionModalHandlersRegistered = false;
let importConnectionSourceModalHandlersRegistered = false;

// Store promise handlers for select connection modal
const selectConnectionModalPromiseHandlers: {
    resolve: ((value: { connectionId: string | null; impersonationUser: DataverseUser | null; cleared: boolean }) => void) | null;
    reject: ((error: Error) => void) | null;
} = {
    resolve: null,
    reject: null,
};

// Store promise handlers for select multi-connection modal
const selectMultiConnectionModalPromiseHandlers: {
    resolve: ((result: SelectMultiConnectionResult) => void) | null;
    reject: ((error: Error) => void) | null;
} = {
    resolve: null,
    reject: null,
};

// Store promise handlers for import connection source modal
const importConnectionSourceModalPromiseHandlers: {
    resolve: ((value: "xtb" | "pptb" | null) => void) | null;
    reject: ((error: Error) => void) | null;
} = {
    resolve: null,
    reject: null,
};

// Store the connection ID to highlight in the modal (for tool-specific connection selection)
let highlightConnectionId: string | null = null;

// Store the name of the tool requesting a connection (shown in the modal header)
let requestingToolName: string | undefined = undefined;
let requestingConnectionPurpose: string | undefined;

// Store whether the tool requires Power Platform API connections
let requirePowerPlatformApi: ApiRequirements = false;

let supportedConnectionTypes: ConnectionType[] = ["dataverse"];

async function assertSelectableConnection(connectionId: string, slotIndex?: number): Promise<void> {
    const connection = await window.toolboxAPI.connections.getById(connectionId);
    if (!connection) throw new Error("Selected connection no longer exists.");
    const slot = slotIndex === undefined ? undefined : selectMultiConnectionOptions?.slots?.[slotIndex];
    if (slotIndex !== undefined && selectMultiConnectionOptions?.slots && !slot) throw new Error("Connection slot is not declared.");
    assertConnectionCompatible(connection, { connectionTypes: slot?.connectionTypes ?? supportedConnectionTypes, enabledForPowerPlatformAPI: requirePowerPlatformApi === true });
    if (connection.hasIncompleteCredentials) throw new Error("Selected connection has incomplete credentials.");
}
let selectMultiConnectionOptions: SelectMultiConnectionModalOptions | null = null;
let connectionModalDoubleClickConnectEnabled: boolean = false;
let allowClearSelectedConnection: boolean = false;

// Store the connection ID being edited
let editingConnectionId: string | null = null;

const CONNECTIONS_SORT_SETTING_KEY = "connectionsSort";
const DEFAULT_CONNECTIONS_SORT: ConnectionsSortOption = "last-used";

function coerceConnectionsSortOption(value: unknown): ConnectionsSortOption {
    if (value === "last-used" || value === "name-asc" || value === "name-desc" || value === "environment") {
        return value as ConnectionsSortOption;
    }

    return DEFAULT_CONNECTIONS_SORT;
}

async function getConnectionsSortPreference(): Promise<ConnectionsSortOption> {
    try {
        const storedPreference = await window.toolboxAPI.getSetting(CONNECTIONS_SORT_SETTING_KEY);
        return coerceConnectionsSortOption(storedPreference);
    } catch (error) {
        logWarn("Failed to read connections sort preference");
        return DEFAULT_CONNECTIONS_SORT;
    }
}

/**
 * Update footer connection information
 */
export async function updateFooterConnection(): Promise<void> {
    const footerConnectionName = document.getElementById("footer-connection-name");
    const footerChangeBtn = document.getElementById("footer-change-connection-btn");

    if (!footerConnectionName) return;

    try {
        // Note: With no global active connection, the footer shows the active tool's connection
        // This is handled by updateActiveToolConnectionStatus in toolManagement.ts
        // This function now just ensures the UI element exists
        footerConnectionName.textContent = "No tool selected";
        footerConnectionName.className = "connection-status";
        if (footerChangeBtn) {
            footerChangeBtn.style.display = "none";
        }
    } catch (error) {
        logError("Error updating footer connection", error);
    }
}

export function initializeAddConnectionModalBridge(): void {
    if (addConnectionModalHandlersRegistered) return;
    onBrowserWindowModalMessage(handleAddConnectionModalMessage);
    addConnectionModalHandlersRegistered = true;
}

export async function openAddConnectionModal(): Promise<void> {
    initializeAddConnectionModalBridge();
    await showBrowserWindowModal({
        id: "add-connection-browser-modal",
        html: buildAddConnectionModalHtml(),
        width: ADD_CONNECTION_MODAL_DIMENSIONS.width,
        height: ADD_CONNECTION_MODAL_DIMENSIONS.height,
    });
}

function handleAddConnectionModalMessage(payload: ModalWindowMessagePayload): void {
    if (!payload || typeof payload !== "object" || typeof payload.channel !== "string") {
        return;
    }

    switch (payload.channel) {
        case ADD_CONNECTION_MODAL_CHANNELS.submit:
            void handleAddConnectionSubmit(payload.data as ConnectionFormPayload);
            break;
        case ADD_CONNECTION_MODAL_CHANNELS.test:
            void handleTestConnectionRequest(payload.data as ConnectionFormPayload);
            break;
        default:
            break;
    }
}

function buildAddConnectionModalHtml(): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const themeClass = isDarkTheme ? "dark-theme" : "light-theme";
    const { styles, body } = getAddConnectionModalView(isDarkTheme);
    const script = getAddConnectionModalControllerScript(ADD_CONNECTION_MODAL_CHANNELS);
    // Inject theme class into body tag
    const bodyWithTheme = body.replace("<body>", `<body class="${themeClass}">`);
    return `${styles}\n${bodyWithTheme}\n${script}`.trim();
}

/**
 * Initialize select connection modal bridge
 */
export function initializeSelectConnectionModalBridge(): void {
    if (selectConnectionModalHandlersRegistered) return;
    onBrowserWindowModalMessage(handleSelectConnectionModalMessage);
    selectConnectionModalHandlersRegistered = true;
}

/**
 * Open the select connection modal
 * Returns a promise that resolves with the selected connectionId when a connection is selected and connected, or rejects if cancelled
 * @param toolConnectionId - Optional connection ID to highlight as active (for tool-specific selection)
 * @param toolName - Optional name of the tool requesting the connection (shown in modal header)
 * @param enabledForPowerPlatformAPI - Whether to filter for Power Platform API enabled connections
 * @param allowClearSelection - Whether to show a clear action for an existing secondary connection
 */
export async function openSelectConnectionModal(
    toolConnectionId?: string | null,
    toolName?: string,
    enabledForPowerPlatformAPI: ApiRequirements = false,
    allowClearSelection: boolean = false,
    connectionTypes: ConnectionType[] = ["dataverse"],
    purposeLabel?: string,
): Promise<{ connectionId: string | null; impersonationUser: DataverseUser | null; cleared: boolean }> {
    return new Promise((resolve, reject) => {
        initializeSelectConnectionModalBridge();

        // Store the tool connection ID to highlight in the modal
        highlightConnectionId = toolConnectionId || null;

        // Store the tool name to display in the modal header
        requestingToolName = toolName;
        requestingConnectionPurpose = purposeLabel;

        // Store whether to require Power Platform API enabled connections
        requirePowerPlatformApi = enabledForPowerPlatformAPI;
        supportedConnectionTypes = [...connectionTypes];
        allowClearSelectedConnection = allowClearSelection && Boolean(toolConnectionId);

        // Store resolve/reject handlers for later use
        selectConnectionModalPromiseHandlers.resolve = resolve;
        selectConnectionModalPromiseHandlers.reject = reject;

        // Listen for modal close event to reject if not already resolved
        const modalClosedHandler = (payload: ModalWindowClosedPayload) => {
            if (selectConnectionModalPromiseHandlers.reject && payload?.id === "select-connection-browser-modal") {
                // Modal was closed without selecting a connection
                selectConnectionModalPromiseHandlers.reject(new Error("Connection selection cancelled"));
                selectConnectionModalPromiseHandlers.resolve = null;
                selectConnectionModalPromiseHandlers.reject = null;
                highlightConnectionId = null; // Clear highlight
                requestingToolName = undefined; // Clear tool name
                requirePowerPlatformApi = false; // Clear Power Platform API flag
                allowClearSelectedConnection = false;
                // Remove the handler after first call
                offBrowserWindowModalClosed(modalClosedHandler);
            }
        };

        onBrowserWindowModalClosed(modalClosedHandler);

        void (async () => {
            const settings = await window.toolboxAPI.getUserSettings();
            connectionModalDoubleClickConnectEnabled = settings.enableConnectionDoubleClickConnect ?? false;

            await showBrowserWindowModal({
                id: "select-connection-browser-modal",
                html: buildSelectConnectionModalHtml(requirePowerPlatformApi),
                width: SELECT_CONNECTION_MODAL_DIMENSIONS.width,
                height: SELECT_CONNECTION_MODAL_DIMENSIONS.height,
            });
        })().catch(reject);
    });
}

function handleSelectConnectionModalMessage(payload: ModalWindowMessagePayload): void {
    if (!payload || typeof payload !== "object" || typeof payload.channel !== "string") {
        return;
    }

    switch (payload.channel) {
        case SELECT_CONNECTION_MODAL_CHANNELS.selectConnection:
            void handleSelectConnectionRequest(payload.data as { connectionId?: string; wantsImpersonation?: boolean; clearConnection?: boolean });
            break;
        case SELECT_CONNECTION_MODAL_CHANNELS.populateConnections:
            void handlePopulateConnectionsRequest();
            break;
        default:
            break;
    }
}

function buildSelectConnectionModalHtml(enabledForPowerPlatformAPI: ApiRequirements = false): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const { styles, body } = getSelectConnectionModalView(isDarkTheme, requestingToolName, allowClearSelectedConnection, requestingConnectionPurpose);
    const script = getSelectConnectionModalControllerScript(SELECT_CONNECTION_MODAL_CHANNELS, enabledForPowerPlatformAPI, connectionModalDoubleClickConnectEnabled, allowClearSelectedConnection);
    return `${styles}\n${body}\n${script}`.trim();
}

async function handleSelectConnectionRequest(data?: { connectionId?: string; wantsImpersonation?: boolean; clearConnection?: boolean }): Promise<void> {
    if (data?.clearConnection && allowClearSelectedConnection) {
        const resolveHandler = selectConnectionModalPromiseHandlers.resolve;
        selectConnectionModalPromiseHandlers.resolve = null;
        selectConnectionModalPromiseHandlers.reject = null;
        highlightConnectionId = null;
        requestingToolName = undefined;
        requirePowerPlatformApi = false;
        allowClearSelectedConnection = false;

        await closeBrowserWindowModal();
        resolveHandler?.({ connectionId: null, impersonationUser: null, cleared: true });
        return;
    }

    const connectionId = data?.connectionId;

    if (!connectionId) {
        await signalSelectConnectionReady();
        return;
    }

    try {
        await assertSelectableConnection(connectionId);
        // Connect to the selected connection - this also authenticates it and updates the UI.
        // Do not call connections.authenticate() separately here: connectToConnection() already
        // does so, and calling it twice sends two "connect" authentications to the connection's
        // provider which can trigger multiple UI prompts.
        const connectedId = await connectToConnection(connectionId);

        // Verify the connection was successful
        if (!connectedId || connectedId !== connectionId) {
            throw new Error("Connection was not successfully established");
        }

        // If the user checked "Impersonate as another user", show the user picker (same modal
        // window, new content) before finalizing; otherwise resolve immediately as before.
        let impersonationUser: DataverseUser | null = null;
        if (data?.wantsImpersonation) {
            try {
                const context = await buildImpersonationPickerContext(connectionId);
                impersonationUser = await promptForImpersonationUser(connectionId, context);
            } catch (usersError) {
                logWarn("Failed to fetch Dataverse users for impersonation picker", { error: usersError instanceof Error ? usersError.message : String(usersError) });
            }
        }

        // Resolve the promise BEFORE closing the modal to avoid race condition
        // where modal close handler might reject the promise
        const resolveHandler = selectConnectionModalPromiseHandlers.resolve;
        selectConnectionModalPromiseHandlers.resolve = null;
        selectConnectionModalPromiseHandlers.reject = null;

        // Clear highlight connection ID
        highlightConnectionId = null;
        requestingToolName = undefined;
        allowClearSelectedConnection = false;

        // Close the modal
        await closeBrowserWindowModal();

        // Now resolve the promise with the connectionId after handlers are cleared
        if (resolveHandler) {
            resolveHandler({ connectionId, impersonationUser, cleared: false });
        }
    } catch (error) {
        logError("Error connecting to selected connection", error);

        // Clean up the error message - remove IPC wrapper text
        let errorMessage = (error as Error).message;
        // Remove "Error invoking remote method 'set-active-connection': " prefix
        errorMessage = errorMessage.replace(/^Error invoking remote method '[^']+': /, "");
        // Remove "Error: " prefix if present
        errorMessage = errorMessage.replace(/^Error: /, "");

        // Show error notification to user
        await window.toolboxAPI.utils.showNotification({
            title: "Connection Failed",
            body: errorMessage,
            type: "error",
        });

        await signalSelectConnectionReady();

        // Don't close modal on error - let user try again or cancel
    }
}

async function handlePopulateConnectionsRequest(): Promise<void> {
    try {
        const connections = await window.toolboxAPI.connections.getAll();
        const sortOption = await getConnectionsSortPreference();
        // Exclude connections with incomplete credentials from selection
        const usableConnections = connections.filter(
            (c: Connection) => !c.hasIncompleteCredentials && isConnectionCompatible(c, { connectionTypes: supportedConnectionTypes, enabledForPowerPlatformAPI: requirePowerPlatformApi === true }),
        );
        const sortedConnections = sortConnections(usableConnections, sortOption);

        // Send connections list to modal
        await sendBrowserWindowModalMessage({
            channel: SELECT_CONNECTION_MODAL_CHANNELS.populateConnections,
            data: {
                sortOption,
                // Map persisted connections to UI-level data with isActive property
                connections: sortedConnections.map((conn: Connection): UIConnectionData => ({
                    id: conn.id,
                    connectionType: conn.connectionType,
                    name: conn.name,
                    url: conn.url,
                    environment: conn.environment,
                    authenticationType: conn.authenticationType,
                    lastUsedAt: conn.lastUsedAt,
                    createdAt: conn.createdAt,
                    // If highlightConnectionId is set (tool-specific modal), use it to mark as active
                    // Otherwise, mark none as active since there's no global active connection
                    isActive: highlightConnectionId ? conn.id === highlightConnectionId : false,
                    browserType: conn.browserType,
                    browserProfile: conn.browserProfile,
                    browserProfileName: conn.browserProfileName,
                    category: conn.category,
                    environmentColor: conn.environmentColor,
                    categoryColor: conn.categoryColor,
                    enabledForPowerPlatformAPI: conn.enabledForPowerPlatformAPI,
                    enabledForAzureAPI: conn.enabledForAzureAPI,
                    enabledForGraphAPI: conn.enabledForGraphAPI,
                })),
            },
        });
    } catch (error) {
        logError("Failed to populate connections", error);
        await sendBrowserWindowModalMessage({
            channel: SELECT_CONNECTION_MODAL_CHANNELS.populateConnections,
            data: { connections: [] },
        });
    }
}

async function signalSelectConnectionReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: SELECT_CONNECTION_MODAL_CHANNELS.connectReady });
}

/**
 * Build the context shown in the impersonation picker (connection name, environment, and
 * primary/secondary role) so users can tell which connection they're picking an identity for.
 */
async function buildImpersonationPickerContext(connectionId: string, connectionRoleLabel?: string): Promise<ImpersonationPickerContext | undefined> {
    try {
        const connection = await window.toolboxAPI.connections.getById(connectionId);
        if (!connection) return connectionRoleLabel ? { connectionName: "Selected connection", connectionRoleLabel } : undefined;
        return { connectionName: connection.name, environment: connection.environment, connectionRoleLabel };
    } catch {
        return connectionRoleLabel ? { connectionName: "Selected connection", connectionRoleLabel } : undefined;
    }
}

/**
 * Show the "Impersonate as..." user picker (reusing the same modal window) and resolve with the
 * chosen user, or null if the user skips or closes the picker. Never rejects.
 */
async function promptForImpersonationUser(connectionId: string, context?: ImpersonationPickerContext): Promise<DataverseUser | null> {
    return new Promise((resolve) => {
        let users: DataverseUser[] = [];
        let latestRequestId = 0;
        let closed = false;
        const finish = async (user: DataverseUser | null, closeWindow = true) => {
            if (closed) return;
            closed = true;
            offBrowserWindowModalMessage(messageHandler);
            offBrowserWindowModalClosed(closedHandler);
            if (closeWindow) {
                try {
                    await closeBrowserWindowModal();
                } catch (error) {
                    logWarn("Failed to close impersonation user picker", { error: error instanceof Error ? error.message : String(error) });
                }
            }
            resolve(user);
        };
        const closedHandler = (payload: ModalWindowClosedPayload) => {
            if (payload.id === "select-impersonation-user-browser-modal") void finish(null, false);
        };
        const messageHandler = (payload: ModalWindowMessagePayload) => {
            if (payload.channel === SELECT_IMPERSONATION_USER_MODAL_CHANNELS.searchUsers) {
                const data = payload.data as { search: string; nextLink?: string | null; requestId: number; append: boolean };
                if (!data || typeof data.requestId !== "number" || data.requestId <= latestRequestId || typeof data.search !== "string") return;
                latestRequestId = data.requestId;
                void window.toolboxAPI.connections
                    .searchSystemUsersForConnection(connectionId, data.search, data.nextLink || undefined)
                    .then(async (page) => {
                        if (closed || latestRequestId !== data.requestId) return;
                        users = data.append ? [...users, ...page.users] : page.users;
                        await sendBrowserWindowModalMessage({ channel: SELECT_IMPERSONATION_USER_MODAL_CHANNELS.usersReady, data: { ...page, requestId: data.requestId } });
                    })
                    .catch(async (error) => {
                        if (closed || latestRequestId !== data.requestId) return;
                        logWarn("Failed to search Dataverse users for impersonation picker", { error: error instanceof Error ? error.message : String(error) });
                        await sendBrowserWindowModalMessage({ channel: SELECT_IMPERSONATION_USER_MODAL_CHANNELS.usersReady, data: { error: true, requestId: data.requestId } });
                    });
                return;
            }
            if (payload.channel !== SELECT_IMPERSONATION_USER_MODAL_CHANNELS.selectUser) return;
            const index = (payload.data as { index?: number | null } | undefined)?.index;
            void finish(typeof index === "number" && Number.isInteger(index) ? (users[index] ?? null) : null);
        };
        onBrowserWindowModalMessage(messageHandler);
        onBrowserWindowModalClosed(closedHandler);

        const isDarkTheme = document.body.classList.contains("dark-theme");
        const { styles, body } = getSelectImpersonationUserModalView(isDarkTheme, context);
        const script = getSelectImpersonationUserModalControllerScript(SELECT_IMPERSONATION_USER_MODAL_CHANNELS);
        showBrowserWindowModal({
            id: "select-impersonation-user-browser-modal",
            html: `${styles}\n${body}\n${script}`,
            width: SELECT_IMPERSONATION_USER_MODAL_DIMENSIONS.width,
            height: SELECT_IMPERSONATION_USER_MODAL_DIMENSIONS.height,
        }).catch(() => {
            finish(null);
        });
    });
}

export async function openImpersonationUserPicker(connectionId: string, connectionRoleLabel?: string): Promise<DataverseUser | null> {
    const context = await buildImpersonationPickerContext(connectionId, connectionRoleLabel);
    return promptForImpersonationUser(connectionId, context);
}

/**
 * Initialize select multi-connection modal bridge
 */
export function initializeSelectMultiConnectionModalBridge(): void {
    if (selectMultiConnectionModalHandlersRegistered) return;
    onBrowserWindowModalMessage(handleSelectMultiConnectionModalMessage);
    selectMultiConnectionModalHandlersRegistered = true;
}

/**
 * Open the select multi-connection modal for tools that require two connections
 * Returns a promise that resolves with both connection IDs, or rejects if cancelled
 * @param isSecondaryRequired - Whether the secondary connection is required (true) or optional (false)
 * @param toolName - Optional name of the tool requesting the connections (shown in modal header)
 * @param enabledForPowerPlatformAPI - Whether to filter for Power Platform API enabled connections
 */
export async function openSelectMultiConnectionModal(options: SelectMultiConnectionModalOptions, enabledForPowerPlatformAPI?: ApiRequirements): Promise<SelectMultiConnectionResult>;
export async function openSelectMultiConnectionModal(isSecondaryRequired?: boolean, toolName?: string, enabledForPowerPlatformAPI?: ApiRequirements): Promise<SelectMultiConnectionResult>;
export async function openSelectMultiConnectionModal(
    optionsOrIsSecondaryRequired: SelectMultiConnectionModalOptions | boolean = true,
    toolNameOrEnabledForPowerPlatformAPI?: string | ApiRequirements,
    legacyEnabledForPowerPlatformAPI: ApiRequirements = false,
): Promise<SelectMultiConnectionResult> {
    const options: SelectMultiConnectionModalOptions =
        typeof optionsOrIsSecondaryRequired === "boolean"
            ? {
                  minConnections: optionsOrIsSecondaryRequired ? 2 : 1,
                  maxConnections: 2,
                  toolName: typeof toolNameOrEnabledForPowerPlatformAPI === "string" ? toolNameOrEnabledForPowerPlatformAPI : undefined,
              }
            : optionsOrIsSecondaryRequired;
    const enabledForPowerPlatformAPI =
        typeof optionsOrIsSecondaryRequired === "boolean"
            ? legacyEnabledForPowerPlatformAPI
            : typeof toolNameOrEnabledForPowerPlatformAPI === "string"
              ? false
              : (toolNameOrEnabledForPowerPlatformAPI ?? false);
    const isSecondaryRequired = options.minConnections > 1;
    return new Promise((resolve, reject) => {
        initializeSelectMultiConnectionModalBridge();

        // Store the tool name to display in the modal header
        requestingToolName = options.toolName;
        selectMultiConnectionOptions = options;
        supportedConnectionTypes = options.slots ? [...new Set(options.slots.flatMap((slot) => slot.connectionTypes))] : options.connectionTypes ? [...options.connectionTypes] : ["dataverse"];

        // Store whether to require Power Platform API enabled connections
        requirePowerPlatformApi = enabledForPowerPlatformAPI;

        // Store resolve/reject handlers for later use
        selectMultiConnectionModalPromiseHandlers.resolve = resolve;
        selectMultiConnectionModalPromiseHandlers.reject = reject;

        // Listen for modal close event to reject if not already resolved
        const modalClosedHandler = (payload: ModalWindowClosedPayload) => {
            if (selectMultiConnectionModalPromiseHandlers.reject && payload?.id === "select-multi-connection-browser-modal") {
                // Modal was closed without selecting connections
                selectMultiConnectionModalPromiseHandlers.reject(new Error("Multi-connection selection cancelled"));
                selectMultiConnectionModalPromiseHandlers.resolve = null;
                selectMultiConnectionModalPromiseHandlers.reject = null;
                requestingToolName = undefined; // Clear tool name
                requirePowerPlatformApi = false; // Clear Power Platform API flag
                selectMultiConnectionOptions = null;
                // Remove the handler after first call
                offBrowserWindowModalClosed(modalClosedHandler);
            }
        };

        onBrowserWindowModalClosed(modalClosedHandler);

        void (async () => {
            const settings = await window.toolboxAPI.getUserSettings();
            connectionModalDoubleClickConnectEnabled = settings.enableConnectionDoubleClickConnect ?? false;

            await showBrowserWindowModal({
                id: "select-multi-connection-browser-modal",
                html: buildSelectMultiConnectionModalHtml(isSecondaryRequired, enabledForPowerPlatformAPI),
                width: SELECT_MULTI_CONNECTION_MODAL_DIMENSIONS.width,
                height: SELECT_MULTI_CONNECTION_MODAL_DIMENSIONS.height,
            });
        })().catch(reject);
    });
}

function handleSelectMultiConnectionModalMessage(payload: ModalWindowMessagePayload): void {
    if (!payload || typeof payload !== "object" || typeof payload.channel !== "string") {
        return;
    }

    switch (payload.channel) {
        case SELECT_MULTI_CONNECTION_MODAL_CHANNELS.selectConnections:
            void handleSelectMultiConnectionsRequest(payload.data as { primaryConnectionId?: string; secondaryConnectionId?: string });
            break;
        case SELECT_MULTI_CONNECTION_MODAL_CHANNELS.populateConnections:
            void handlePopulateMultiConnectionsRequest();
            break;
        default:
            break;
    }
}

function buildSelectMultiConnectionModalHtml(isSecondaryRequired: boolean = true, enabledForPowerPlatformAPI: ApiRequirements = false): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const modalOptions = selectMultiConnectionOptions ?? isSecondaryRequired;
    const { styles, body } = getSelectMultiConnectionModalView(isDarkTheme, modalOptions, requestingToolName);
    const impersonationIconSvg = isDarkTheme ? darkImpersonationIcon : lightImpersonationIcon;
    const impersonationIconUrl = `data:image/svg+xml,${encodeURIComponent(impersonationIconSvg)}`;
    const script = getSelectMultiConnectionModalControllerScript(
        SELECT_MULTI_CONNECTION_MODAL_CHANNELS,
        modalOptions,
        enabledForPowerPlatformAPI,
        connectionModalDoubleClickConnectEnabled,
        impersonationIconUrl,
    );
    return `${styles}\n${body}\n${script}`.trim();
}

async function handleSelectMultiConnectionsRequest(data?: SelectMultiConnectionPayload): Promise<void> {
    // Handle authentication requests from individual connect buttons
    if (data && "action" in data && data.action === "authenticate") {
        try {
            // Authenticate the connection
            const slotIndex = data.listType.startsWith("slot-") ? Number(data.listType.slice(5)) : data.listType === "secondary" ? 1 : 0;
            await assertSelectableConnection(data.connectionId, slotIndex);
            await window.toolboxAPI.connections.authenticate(data.connectionId);

            // Send success message back to modal
            await sendBrowserWindowModalMessage({
                channel: SELECT_MULTI_CONNECTION_MODAL_CHANNELS.connectReady,
                data: {
                    success: true,
                    connectionId: data.connectionId,
                    listType: data.listType,
                },
            });
        } catch (error) {
            logError("Error authenticating connection", error);
            // Send failure message back to modal
            await sendBrowserWindowModalMessage({
                channel: SELECT_MULTI_CONNECTION_MODAL_CHANNELS.connectReady,
                data: {
                    success: false,
                    connectionId: data.connectionId,
                    listType: data.listType,
                    error: (error as Error).message,
                },
            });
        }
        return;
    }

    // Handle confirm button - connections are already authenticated
    if (data && "action" in data && data.action === "confirm") {
        try {
            if (Array.isArray(data.connectionIds)) {
                const connectionIds = [...data.connectionIds];
                for (const [index, connectionId] of connectionIds.entries()) {
                    if (connectionId) await assertSelectableConnection(connectionId, index);
                }
                const options = selectMultiConnectionOptions;
                const minConnections = options?.minConnections ?? 1;
                if (
                    connectionIds.length > (options?.maxConnections ?? 2) ||
                    (options?.slots ? options.slots.some((slot, index) => slot.required && !connectionIds[index]) : connectionIds.slice(0, minConnections).filter(Boolean).length < minConnections)
                ) {
                    await signalSelectMultiConnectionReady();
                    return;
                }
                const impersonationUsers: Array<DataverseUser | null> = connectionIds.map(() => null);
                for (const slotIndex of data.impersonateSlots ?? []) {
                    const connectionId = connectionIds[slotIndex];
                    if (!connectionId) continue;
                    try {
                        const selected = await window.toolboxAPI.connections.getById(connectionId);
                        if (selected?.connectionType === "financeOperations") continue;
                        const context = await buildImpersonationPickerContext(connectionId, options?.slots?.[slotIndex]?.label ?? `Connection ${slotIndex + 1}`);
                        impersonationUsers[slotIndex] = await promptForImpersonationUser(connectionId, context);
                    } catch (usersError) {
                        logWarn(`Failed to fetch Dataverse users for connection slot ${slotIndex + 1} impersonation picker`, {
                            error: usersError instanceof Error ? usersError.message : String(usersError),
                        });
                    }
                }

                const resolveHandler = selectMultiConnectionModalPromiseHandlers.resolve;
                selectMultiConnectionModalPromiseHandlers.resolve = null;
                selectMultiConnectionModalPromiseHandlers.reject = null;
                requestingToolName = undefined;
                selectMultiConnectionOptions = null;
                await closeBrowserWindowModal();
                if (resolveHandler) {
                    resolveHandler({
                        connectionIds,
                        impersonationUsers,
                        primaryConnectionId: connectionIds[0] ?? "",
                        secondaryConnectionId: connectionIds[1] ?? null,
                        primaryImpersonationUser: impersonationUsers[0] ?? null,
                        secondaryImpersonationUser: impersonationUsers[1] ?? null,
                    });
                }
                return;
            }

            for (const connectionId of [data.primaryConnectionId, data.secondaryConnectionId]) {
                if (connectionId) await assertSelectableConnection(connectionId);
            }
            // If the user checked "Impersonate as another user" for a column, prompt for that user now
            // (primary first, then secondary), reusing the same modal window for each step.
            let primaryImpersonationUser: DataverseUser | null = null;
            let secondaryImpersonationUser: DataverseUser | null = null;

            if (data.primaryWantsImpersonation && data.primaryConnectionId) {
                try {
                    const context = await buildImpersonationPickerContext(data.primaryConnectionId, "Primary Connection");
                    primaryImpersonationUser = await promptForImpersonationUser(data.primaryConnectionId, context);
                } catch (usersError) {
                    logWarn("Failed to fetch Dataverse users for primary impersonation picker", { error: usersError instanceof Error ? usersError.message : String(usersError) });
                }
            }
            if (data.secondaryWantsImpersonation && data.secondaryConnectionId) {
                try {
                    const context = await buildImpersonationPickerContext(data.secondaryConnectionId, "Secondary Connection");
                    secondaryImpersonationUser = await promptForImpersonationUser(data.secondaryConnectionId, context);
                } catch (usersError) {
                    logWarn("Failed to fetch Dataverse users for secondary impersonation picker", { error: usersError instanceof Error ? usersError.message : String(usersError) });
                }
            }

            // Resolve the promise BEFORE closing the modal
            const resolveHandler = selectMultiConnectionModalPromiseHandlers.resolve;
            selectMultiConnectionModalPromiseHandlers.resolve = null;
            selectMultiConnectionModalPromiseHandlers.reject = null;
            requestingToolName = undefined; // Clear tool name
            selectMultiConnectionOptions = null;

            // Close the modal
            await closeBrowserWindowModal();

            // Now resolve the promise with both connection IDs
            if (resolveHandler) {
                resolveHandler({
                    connectionIds: [data.primaryConnectionId ?? "", data.secondaryConnectionId ?? null],
                    impersonationUsers: [primaryImpersonationUser, secondaryImpersonationUser],
                    primaryConnectionId: data.primaryConnectionId ?? "",
                    secondaryConnectionId: data.secondaryConnectionId ?? null,
                    primaryImpersonationUser,
                    secondaryImpersonationUser,
                });
            }
        } catch (error) {
            logError("Error confirming multi-connections", error);
        }
        return;
    }

    // Legacy path - should not be hit anymore but keeping for backwards compatibility
    const primaryConnectionId = data?.primaryConnectionId;
    const secondaryConnectionId = data?.secondaryConnectionId;

    if (!primaryConnectionId || !secondaryConnectionId) {
        await signalSelectMultiConnectionReady();
        return;
    }

    try {
        // Resolve the promise BEFORE closing the modal
        const resolveHandler = selectMultiConnectionModalPromiseHandlers.resolve;
        selectMultiConnectionModalPromiseHandlers.resolve = null;
        selectMultiConnectionModalPromiseHandlers.reject = null;

        // Close the modal
        await closeBrowserWindowModal();

        // Now resolve the promise with both connection IDs
        if (resolveHandler) {
            resolveHandler({
                connectionIds: [primaryConnectionId, secondaryConnectionId],
                impersonationUsers: [null, null],
                primaryConnectionId,
                secondaryConnectionId,
                primaryImpersonationUser: null,
                secondaryImpersonationUser: null,
            });
        }
    } catch (error) {
        logError("Error selecting multi-connections", error);
        await signalSelectMultiConnectionReady();
    }
}

async function handlePopulateMultiConnectionsRequest(): Promise<void> {
    try {
        const connections = await window.toolboxAPI.connections.getAll();
        const sortOption = await getConnectionsSortPreference();
        // Exclude connections with incomplete credentials from selection
        const usableConnections = connections.filter(
            (c: Connection) => !c.hasIncompleteCredentials && isConnectionCompatible(c, { connectionTypes: supportedConnectionTypes, enabledForPowerPlatformAPI: requirePowerPlatformApi === true }),
        );
        const sortedConnections = sortConnections(usableConnections, sortOption);

        // Send connections list to modal
        await sendBrowserWindowModalMessage({
            channel: SELECT_MULTI_CONNECTION_MODAL_CHANNELS.populateConnections,
            data: {
                sortOption,
                connections: sortedConnections.map((conn: Connection) => ({
                    id: conn.id,
                    connectionType: conn.connectionType,
                    name: conn.name,
                    url: conn.url,
                    environment: conn.environment,
                    authenticationType: conn.authenticationType,
                    lastUsedAt: conn.lastUsedAt,
                    createdAt: conn.createdAt,
                    isActive: false,
                    browserType: conn.browserType,
                    browserProfile: conn.browserProfile,
                    browserProfileName: conn.browserProfileName,
                    category: conn.category,
                    environmentColor: conn.environmentColor,
                    categoryColor: conn.categoryColor,
                    enabledForPowerPlatformAPI: conn.enabledForPowerPlatformAPI,
                    enabledForAzureAPI: conn.enabledForAzureAPI,
                    enabledForGraphAPI: conn.enabledForGraphAPI,
                })),
            },
        });
    } catch (error) {
        logError("Failed to populate multi-connections", error);
        await sendBrowserWindowModalMessage({
            channel: SELECT_MULTI_CONNECTION_MODAL_CHANNELS.populateConnections,
            data: { connections: [] },
        });
    }
}

async function signalSelectMultiConnectionReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: SELECT_MULTI_CONNECTION_MODAL_CHANNELS.connectReady });
}

/**
 * Initialize import connection source modal bridge
 */
function initializeImportConnectionSourceModalBridge(): void {
    if (importConnectionSourceModalHandlersRegistered) return;
    onBrowserWindowModalMessage(handleImportConnectionSourceModalMessage);
    importConnectionSourceModalHandlersRegistered = true;
}

/**
 * Open the import connection source selection modal.
 * Returns a promise that resolves with "xtb" or "pptb" when a source is chosen, or null if cancelled.
 */
function openImportConnectionSourceModal(): Promise<"xtb" | "pptb" | null> {
    return new Promise((resolve) => {
        initializeImportConnectionSourceModalBridge();

        importConnectionSourceModalPromiseHandlers.resolve = resolve;
        importConnectionSourceModalPromiseHandlers.reject = null;

        const modalClosedHandler = (payload: ModalWindowClosedPayload) => {
            if (payload?.id === "import-connection-source-browser-modal") {
                offBrowserWindowModalClosed(modalClosedHandler);
                if (importConnectionSourceModalPromiseHandlers.resolve) {
                    importConnectionSourceModalPromiseHandlers.resolve(null);
                    importConnectionSourceModalPromiseHandlers.resolve = null;
                }
            }
        };

        onBrowserWindowModalClosed(modalClosedHandler);

        void showBrowserWindowModal({
            id: "import-connection-source-browser-modal",
            html: buildImportConnectionSourceModalHtml(),
            width: IMPORT_CONNECTION_SOURCE_MODAL_DIMENSIONS.width,
            height: IMPORT_CONNECTION_SOURCE_MODAL_DIMENSIONS.height,
        });
    });
}

function buildImportConnectionSourceModalHtml(): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const themeClass = isDarkTheme ? "dark-theme" : "light-theme";
    const { styles, body } = getImportConnectionSourceModalView(isDarkTheme);
    const script = getImportConnectionSourceModalControllerScript(IMPORT_CONNECTION_SOURCE_MODAL_CHANNELS);
    const bodyWithTheme = body.replace("<body>", `<body class="${themeClass}">`);
    return `${styles}\n${bodyWithTheme}\n${script}`.trim();
}

function handleImportConnectionSourceModalMessage(payload: ModalWindowMessagePayload): void {
    if (!payload || typeof payload !== "object" || typeof payload.channel !== "string") {
        return;
    }

    if (payload.channel === IMPORT_CONNECTION_SOURCE_MODAL_CHANNELS.select) {
        const data = payload.data as { source?: string } | undefined;
        const source = data?.source === "xtb" ? "xtb" : data?.source === "pptb" ? "pptb" : null;

        const resolveHandler = importConnectionSourceModalPromiseHandlers.resolve;
        importConnectionSourceModalPromiseHandlers.resolve = null;
        importConnectionSourceModalPromiseHandlers.reject = null;

        void closeBrowserWindowModal().then(() => {
            if (resolveHandler) {
                resolveHandler(source);
            }
        });
    }
}

/**
 * Load connections list in the connections view
 */
export async function loadConnections(): Promise<void> {
    logInfo("loadConnections() called");
    const connectionsList = document.getElementById("connections-list");
    if (!connectionsList) {
        logError("connections-list element not found");
        return;
    }

    try {
        const connections = await window.toolboxAPI.connections.getAll();
        logInfo("Loaded connections:", { connections });

        if (connections.length === 0) {
            connectionsList.innerHTML = `
                <div class="empty-state">
                    <p>No connections configured yet.</p>
                    <p class="empty-state-hint">Add a connection to your Dataverse environment.</p>
                </div>
            `;
            updateFooterConnectionStatus(null);
            return;
        }

        connectionsList.innerHTML = connections
            .map(
                (conn: any) => `
            <div class="connection-card ${conn.isActive ? "active-connection" : ""}" data-connection-id="${conn.id}">
                <div class="connection-header">
                    <div>
                        <div class="connection-name">${conn.name}</div>
                        ${getEnvBadgeMarkup(conn as Connection)}
                        <span class="auth-type-badge connection-product-badge" title="${escapeHtml(CONNECTION_PRODUCTS[resolveConnectionType(conn.connectionType)].description)}">${escapeHtml(
                            connectionProductLabel(conn.connectionType),
                        )}</span>
                    </div>
                    <div class="connection-actions">
                        ${
                            conn.isActive
                                ? '<button class="fluent-button fluent-button-secondary" data-action="disconnect">Disconnect</button>'
                                : '<button class="fluent-button fluent-button-primary" data-action="connect" data-connection-id="' + conn.id + '">Connect</button>'
                        }
                        <button class="fluent-button fluent-button-secondary" data-action="edit" data-connection-id="${conn.id}" title="Edit connection">Edit</button>
                        <button class="fluent-button fluent-button-secondary" data-action="delete" data-connection-id="${conn.id}">Delete</button>
                    </div>
                </div>
                <div class="connection-url">${conn.url}</div>
                <div class="connection-meta">Created: ${new Date(conn.createdAt).toLocaleDateString()}</div>
            </div>
        `,
            )
            .join("");

        // Add event listeners to all connection action buttons
        connectionsList.querySelectorAll(".connection-actions button").forEach((button) => {
            button.addEventListener("click", (e) => {
                const target = e.currentTarget as HTMLButtonElement;
                const action = target.getAttribute("data-action");
                const connectionId = target.getAttribute("data-connection-id");

                if (action === "connect" && connectionId) {
                    connectToConnection(connectionId);
                } else if (action === "disconnect") {
                    // Disconnect action is no longer needed as there's no global active connection
                    // Tools have their own per-instance connections
                    logInfo("Disconnect action is deprecated - connections are per-tool-instance");
                } else if (action === "edit" && connectionId) {
                    editConnection(connectionId);
                } else if (action === "delete" && connectionId) {
                    deleteConnection(connectionId);
                }
            });
        });

        // Update footer
        const activeConn = connections.find((c: any) => c.isActive);
        updateFooterConnectionStatus(activeConn || null);
    } catch (error) {
        logError("Error loading connections", error);
        connectionsList.innerHTML = `
            <div class="empty-state">
                <p>Error loading connections</p>
                <p class="empty-state-hint">${(error as Error).message}</p>
            </div>
        `;
    }
}

/**
 * Update footer connection status display
 */
export function updateFooterConnectionStatus(connection: any | null): void {
    const statusElement = document.getElementById("connection-status");
    if (!statusElement) return;

    if (connection) {
        // Check if token is expired
        let isExpired = false;
        if (connection.tokenExpiry) {
            const expiryDate = new Date(connection.tokenExpiry);
            const now = new Date();
            isExpired = expiryDate.getTime() <= now.getTime();
        }

        if (isExpired) {
            statusElement.textContent = `Token Expired: ${connection.name} (${connection.environment})`;
            statusElement.className = "connection-status expired";
        } else {
            statusElement.textContent = `Connected to: ${connection.name} (${connection.environment})`;
            statusElement.className = "connection-status connected";
        }
    } else {
        statusElement.textContent = "No active connection";
        statusElement.className = "connection-status";
    }
}

/**
 * Connect to a connection by ID
 * Note: With no global active connection, this just confirms the connection exists and is authenticated
 * Returns the connectionId that was connected
 */
export async function connectToConnection(id: string): Promise<string> {
    try {
        // Verify the connection exists by getting all connections and finding it
        const connections = await window.toolboxAPI.connections.getAll();
        const connection = connections.find((c: Connection) => c.id === id);
        if (!connection) {
            throw new Error("Connection not found");
        }

        // Authenticate the connection (this will trigger the authentication flow)
        await window.toolboxAPI.connections.authenticate(id);

        await window.toolboxAPI.utils.showNotification({
            title: "Connected",
            body: "Successfully authenticated and connected to the environment.",
            type: "success",
        });
        await loadConnections();
        await loadSidebarConnections();
        await updateFooterConnection();

        return id; // Return the connectionId
    } catch (error) {
        // Clean up the error message - remove IPC wrapper text
        let errorMessage = (error as Error).message;
        // Remove "Error invoking remote method 'authenticate': " prefix
        errorMessage = errorMessage.replace(/^Error invoking remote method '[^']+': /, "");
        // Remove "Error: " prefix if present
        errorMessage = errorMessage.replace(/^Error: /, "");

        await window.toolboxAPI.utils.showNotification({
            title: "Connection Failed",
            body: errorMessage,
            type: "error",
        });
        // Reload sidebar to reset button state
        await loadSidebarConnections();
        throw error; // Re-throw to let caller handle it
    }
}

/**
 * Handle re-authentication for expired tokens
 */
export async function handleReauthentication(connectionId: string): Promise<void> {
    // Get connection details once for use in both success and error paths
    const connection = await window.toolboxAPI.connections.getById(connectionId).catch(() => null);
    const connectionName = connection?.name || "Unknown connection";

    try {
        // First try to refresh using the refresh token (MSAL or manual)
        await window.toolboxAPI.connections.refreshToken(connectionId);

        await window.toolboxAPI.utils.showNotification({
            title: "Connection Refreshed",
            body: `Successfully refreshed token for '${connectionName}'.`,
            type: "success",
        });

        // Reload connections to update UI
        await loadSidebarConnections();
        await updateFooterConnection();
    } catch (error) {
        logError("Token refresh failed", error);

        // Extract meaningful error message (strip generic parts)
        const errorMessage = (error as Error).message || "Token refresh failed";
        const cleanMessage = errorMessage.replace(/^Failed to refresh token for connection '[^']+': /, "");

        // If refresh fails, notify user to re-authenticate with specific connection name
        await window.toolboxAPI.utils.showNotification({
            title: "Re-authentication Required",
            body: `Connection '${connectionName}' needs re-authentication. ${cleanMessage}`,
            type: "error",
        });

        // Reload connections to update UI
        await loadSidebarConnections();
        await updateFooterConnection();
    }
}

async function handleAddConnectionSubmit(formPayload?: ConnectionFormPayload): Promise<void> {
    await setAddConnectionTestFeedback("");

    const validationMessage = validateConnectionPayload(formPayload, "add");
    if (validationMessage) {
        await setAddConnectionTestFeedback(validationMessage);
        await signalAddConnectionSubmitReady();
        return;
    }

    const connection = buildConnectionFromPayload(formPayload!, "add");

    try {
        await window.toolboxAPI.connections.add(connection);
        await window.toolboxAPI.utils.showNotification({
            title: "Connection Added",
            body: `Connection "${connection.name}" has been added.`,
            type: "success",
        });
        await closeBrowserWindowModal();
        await loadConnections();
    } catch (error) {
        logError("Error adding connection", error);
        await setAddConnectionTestFeedback((error as Error).message);
        await signalAddConnectionSubmitReady();
    }
}

async function handleTestConnectionRequest(formPayload?: ConnectionFormPayload): Promise<void> {
    if (editingConnectionId !== null) {
        await setEditConnectionTestFeedback("");
    } else {
        await setAddConnectionTestFeedback("");
    }

    const validationMessage = validateConnectionPayload(formPayload, "test");
    if (validationMessage) {
        if (editingConnectionId !== null) {
            await setEditConnectionTestFeedback(validationMessage);
            await signalEditConnectionTestReady();
        } else {
            await setAddConnectionTestFeedback(validationMessage);
            await signalAddConnectionTestReady();
        }
        return;
    }

    const testConn = buildConnectionFromPayload(formPayload!, "test");

    try {
        const result = await window.toolboxAPI.connections.test(testConn);
        if (result.success) {
            if (editingConnectionId !== null) {
                await setEditConnectionTestFeedback("Connection test succeeded.", "success");
            } else {
                await setAddConnectionTestFeedback("Connection test succeeded.", "success");
            }
        } else {
            if (editingConnectionId !== null) {
                await setEditConnectionTestFeedback(result.error || "Failed to connect to the environment.");
            } else {
                await setAddConnectionTestFeedback(result.error || "Failed to connect to the environment.");
            }
        }
    } catch (error) {
        if (editingConnectionId !== null) {
            await setEditConnectionTestFeedback((error as Error).message);
        } else {
            await setAddConnectionTestFeedback((error as Error).message);
        }
    } finally {
        if (editingConnectionId !== null) {
            await signalEditConnectionTestReady();
        } else {
            await signalAddConnectionTestReady();
        }
    }
}

/**
 * Initialize edit connection modal bridge
 */
export function initializeEditConnectionModalBridge(): void {
    if (editConnectionModalHandlersRegistered) return;
    onBrowserWindowModalMessage(handleEditConnectionModalMessage);
    editConnectionModalHandlersRegistered = true;
}

/**
 * Edit a connection by ID
 */
export async function editConnection(id: string): Promise<void> {
    logInfo("editConnection called with id:", { connectionId: id });
    editingConnectionId = id;
    initializeEditConnectionModalBridge();
    await showBrowserWindowModal({
        id: "edit-connection-browser-modal",
        html: buildEditConnectionModalHtml(),
        width: EDIT_CONNECTION_MODAL_DIMENSIONS.width,
        height: EDIT_CONNECTION_MODAL_DIMENSIONS.height,
    });
}

function handleEditConnectionModalMessage(payload: ModalWindowMessagePayload): void {
    if (!payload || typeof payload !== "object" || typeof payload.channel !== "string") {
        return;
    }

    switch (payload.channel) {
        case EDIT_CONNECTION_MODAL_CHANNELS.submit:
            void handleEditConnectionSubmit(payload.data as ConnectionFormPayload);
            break;
        case EDIT_CONNECTION_MODAL_CHANNELS.test:
            void handleTestConnectionRequest(payload.data as ConnectionFormPayload);
            break;
        case EDIT_CONNECTION_MODAL_CHANNELS.populateConnection:
            void handlePopulateEditConnectionRequest();
            break;
        default:
            break;
    }
}

function buildEditConnectionModalHtml(): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");

    logDebug("Building edit connection modal HTML", { isDarkTheme });

    const themeClass = isDarkTheme ? "dark-theme" : "light-theme";
    const { styles, body } = getEditConnectionModalView(isDarkTheme);
    const script = getEditConnectionModalControllerScript(EDIT_CONNECTION_MODAL_CHANNELS);
    // Inject theme class into body tag
    const bodyWithTheme = body.replace("<body>", `<body class="${themeClass}">`);
    return `${styles}\n${bodyWithTheme}\n${script}`.trim();
}

async function handlePopulateEditConnectionRequest(): Promise<void> {
    if (!editingConnectionId) {
        logError("No connection ID to edit");
        return;
    }

    try {
        const connection = await window.toolboxAPI.connections.getById(editingConnectionId);
        if (!connection) {
            throw new Error("Connection not found");
        }

        await sendBrowserWindowModalMessage({
            channel: EDIT_CONNECTION_MODAL_CHANNELS.populateConnection,
            data: connection,
        });
    } catch (error) {
        logError("Failed to populate connection for editing", error);
        await window.toolboxAPI.utils.showNotification({
            title: "Failed to Load Connection",
            body: (error as Error).message,
            type: "error",
        });
        await closeBrowserWindowModal();
    }
}

async function handleEditConnectionSubmit(formPayload?: ConnectionFormPayload): Promise<void> {
    await setEditConnectionTestFeedback("");

    const validationMessage = validateConnectionPayload(formPayload, "edit");
    if (validationMessage) {
        await setEditConnectionTestFeedback(validationMessage);
        await signalEditConnectionSubmitReady();
        return;
    }

    if (!editingConnectionId) {
        await setEditConnectionTestFeedback("No connection ID found for editing.");
        await signalEditConnectionSubmitReady();
        return;
    }

    const updates = buildConnectionFromPayload({ ...formPayload, id: editingConnectionId }, "edit");

    try {
        await window.toolboxAPI.connections.update(editingConnectionId, updates);
        await window.toolboxAPI.utils.showNotification({
            title: "Connection Updated",
            body: `Connection "${updates.name}" has been updated.`,
            type: "success",
        });
        editingConnectionId = null;
        await closeBrowserWindowModal();
        await loadConnections();
        await loadSidebarConnections();
    } catch (error) {
        logError("Error updating connection", error);
        await setEditConnectionTestFeedback((error as Error).message);
        await signalEditConnectionSubmitReady();
    }
}

async function signalEditConnectionSubmitReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: EDIT_CONNECTION_MODAL_CHANNELS.submitReady });
}

async function signalEditConnectionTestReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: EDIT_CONNECTION_MODAL_CHANNELS.testReady });
}

async function setEditConnectionTestFeedback(message?: string, type: "success" | "error" = "error"): Promise<void> {
    await sendBrowserWindowModalMessage({
        channel: EDIT_CONNECTION_MODAL_CHANNELS.testFeedback,
        data: message ? { message, type } : "",
    });
}

/**
 * Delete a connection by ID
 */
export async function deleteConnection(id: string): Promise<void> {
    logInfo("deleteConnection called with id:", { connectionId: id });
    if (await confirmAndDeleteConnection(id, "Are you sure you want to delete this connection?")) {
        await loadConnections();
    }
}

async function confirmAndDeleteConnection(id: string, confirmationMessage: string): Promise<boolean> {
    const blocker = await window.toolboxAPI.connections.getDeleteBlocker(id);
    if (blocker) {
        await showConnectionDeletionBlockedPopup(blocker);
        return false;
    }
    if (!confirm(confirmationMessage)) return false;
    return deleteConnectionWithFeedback(id);
}

async function showConnectionDeletionBlockedPopup(message: string): Promise<void> {
    const escapeHtml = (value: string): string => value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#039;");
    await window.toolboxAPI.utils.showModalWindow({
        id: "connection-delete-blocked-modal",
        width: 460,
        height: 230,
        html: `
            <main style="font-family:Segoe UI,sans-serif;padding:24px;color:var(--text-color,#242424)">
                <h2 style="font-size:18px;margin:0 0 12px">Connection in use</h2>
                <p style="font-size:14px;line-height:1.5;margin:0 0 24px">${escapeHtml(message)}</p>
                <div style="display:flex;justify-content:flex-end">
                    <button id="connection-delete-blocked-close" type="button" style="border:0;border-radius:4px;padding:8px 20px;background:#0f6cbd;color:white;font:600 14px Segoe UI,sans-serif;cursor:pointer">OK</button>
                </div>
            </main>
            <script>document.getElementById("connection-delete-blocked-close").addEventListener("click", () => window.modalBridge.close());</script>
        `,
    });
}

async function deleteConnectionWithFeedback(id: string): Promise<boolean> {
    try {
        logInfo("Calling window.toolboxAPI.deleteConnection");
        await window.toolboxAPI.connections.delete(id);

        await window.toolboxAPI.utils.showNotification({
            title: "Connection Deleted",
            body: "The connection has been deleted.",
            type: "success",
        });
        return true;
    } catch (error) {
        logError("Error deleting connection", error);
        const message = error instanceof Error ? error.message : String(error);
        if (message.includes("Cannot delete this connection because it is assigned to")) {
            await showConnectionDeletionBlockedPopup(message);
            return false;
        }
        await window.toolboxAPI.utils.showNotification({
            title: "Failed to Delete Connection",
            body: message,
            type: "error",
        });
        return false;
    }
}

/**
 * Export connections to a JSON file.
 * @param ids Optional array of connection IDs to export. If omitted, all connections are exported.
 */
export async function exportConnections(ids?: string[]): Promise<void> {
    try {
        const exportData = await window.toolboxAPI.connections.exportConnections(ids);

        if (exportData.connections.length === 0) {
            await window.toolboxAPI.utils.showNotification({
                title: "Nothing to Export",
                body: "No connections found to export.",
                type: "info",
            });
            return;
        }

        const json = JSON.stringify(exportData, null, 2);
        const defaultFileName = `pptb-connections-${new Date().toISOString().split("T")[0]}.json`;

        const savedPath = await window.toolboxAPI.fileSystem.saveFile(defaultFileName, json, [{ name: "JSON Files", extensions: ["json"] }]);

        if (savedPath) {
            await window.toolboxAPI.utils.showNotification({
                title: "Export Successful",
                body: `Exported ${exportData.connections.length} connection(s) to file.`,
                type: "success",
            });
        }
    } catch (error) {
        const err = error instanceof Error ? error : new Error(String(error));
        logError(err);
        await window.toolboxAPI.utils.showNotification({
            title: "Export Failed",
            body: err.message,
            type: "error",
        });
    }
}

/**
 * Parse an XrmToolBox connections XML file and convert it to the PPTB import payload format.
 * @param xmlContent Raw XML string from the XrmToolBox ConnectionsList file.
 * @returns A PPTB-compatible import payload ready to pass to `importConnections`.
 */
function parseXtbXmlToImportPayload(xmlContent: string): { version: 1; exportedAt: string; connections: Partial<Connection>[] } {
    const parser = new DOMParser();
    const xmlDoc = parser.parseFromString(xmlContent, "text/xml");

    // Check for XML parse errors
    const parseError = xmlDoc.querySelector("parsererror");
    if (parseError) {
        throw new Error("Invalid XML: the selected file could not be parsed as valid XML.");
    }

    // Validate root element
    const root = xmlDoc.documentElement;
    if (root.tagName !== "CrmConnections") {
        throw new Error("The selected XML file is not a valid XrmToolBox connection file. Expected a <CrmConnections> root element.");
    }

    const connectionNodes = Array.from(xmlDoc.querySelectorAll("ConnectionDetail"));
    if (connectionNodes.length === 0) {
        throw new Error("No connections found in the XrmToolBox connection file.");
    }

    const now = new Date().toISOString();
    const connections: Partial<Connection>[] = [];

    for (const node of connectionNodes) {
        const getText = (tagName: string, parent: Element = node): string => parent.querySelector(tagName)?.textContent?.trim() ?? "";

        // Prefer WebApplicationUrl, fall back to OriginalUrl – strip trailing slash
        const url = getText("WebApplicationUrl").replace(/\/$/, "") || getText("OriginalUrl").replace(/\/$/, "");
        if (!url) {
            logWarn("[importConnections] Skipping XTB connection with no URL", { name: getText("ConnectionName") });
            continue;
        }

        // Map XTB NewAuthType → PPTB authenticationType
        const newAuthType = getText("NewAuthType").toLowerCase();
        let authenticationType: ConnectionAuthenticationType;
        switch (newAuthType) {
            case "clientsecret":
                authenticationType = "clientSecret";
                break;
            case "ifd":
                authenticationType = "usernamePassword";
                break;
            case "certificate":
            case "managedidentity":
                // These auth types are not supported in PPTB; log a warning here and skip this connection
                logWarn("[importConnections] Skipping unsupported XTB auth type", { authType: newAuthType, name: getText("ConnectionName") });
                continue;
            case "ad":
            case "office365":
            case "onlinefederation":
            case "oauth":
            default:
                authenticationType = "interactive";
                break;
        }

        // Map environment from EnvironmentHighlightingInfo > Text
        const envInfoEl = node.querySelector("EnvironmentHighlightingInfo");
        const envText = envInfoEl ? getText("Text", envInfoEl).toUpperCase() : "";
        let environment: ConnectionEnvironment = "Dev";
        if (envText === "PROD" || envText === "PRODUCTION" || envText === "P") {
            environment = "Production";
        } else if (envText === "UAT" || envText === "STAGING" || envText === "SIT" || envText === "STAGE") {
            environment = "UAT";
        } else if (envText === "TEST" || envText === "TST" || envText === "T") {
            environment = "Test";
        }

        const conn: Partial<Connection> = {
            name: getText("ConnectionName"),
            url,
            environment,
            authenticationType,
            createdAt: now,
        };

        // Optional fields
        const tenantId = getText("TenantId");
        if (tenantId) {
            conn.tenantId = tenantId;
        }

        const azureAdAppId = getText("AzureAdAppId");
        if (azureAdAppId) {
            conn.clientId = azureAdAppId;
        }

        const username = getText("UserName");
        if (username) {
            conn.username = username;
        }

        // Map environment color from EnvironmentHighlightingInfo > Color
        const envColor = envInfoEl ? getText("Color", envInfoEl) : "";
        if (envColor) {
            conn.environmentColor = envColor;
        }

        const lastUsedRaw = getText("LastUsedOn");
        if (lastUsedRaw) {
            const lastUsedDate = new Date(lastUsedRaw);
            if (!isNaN(lastUsedDate.getTime())) {
                conn.lastUsedAt = lastUsedDate.toISOString();
            }
        }

        connections.push(conn);
    }

    return { version: 1, exportedAt: now, connections };
}

/**
 * Import connections from a file selected by the user.
 * Shows a source selection modal first, then opens a file picker filtered to the chosen format.
 * Supports XrmToolBox XML connection files and PPTB JSON export files.
 */
export async function importConnections(): Promise<void> {
    try {
        // Show source selection modal to let user pick XTB or PPTB
        const source = await openImportConnectionSourceModal();
        if (!source) {
            return; // User cancelled
        }

        const isXml = source === "xtb";

        // Ask user to select a file – filter by source format
        const filePath = await window.toolboxAPI.fileSystem.selectPath({
            type: "file",
            filters: isXml ? [{ name: "XrmToolBox Connection Files", extensions: ["xml"] }] : [{ name: "PPTB Connection Files", extensions: ["json"] }],
        });

        if (!filePath) {
            return; // User cancelled file picker
        }

        // Read the file content
        let fileContent: string;
        try {
            fileContent = await window.toolboxAPI.fileSystem.readText(filePath);
        } catch {
            await window.toolboxAPI.utils.showNotification({
                title: "Import Failed",
                body: "Could not read the selected file.",
                type: "error",
            });
            return;
        }

        let parsedData: unknown;
        if (isXml) {
            // Parse XrmToolBox XML and convert to PPTB import payload
            try {
                parsedData = parseXtbXmlToImportPayload(fileContent);
            } catch (error) {
                const err = error instanceof Error ? error : new Error(String(error));
                await window.toolboxAPI.utils.showNotification({
                    title: "Import Failed",
                    body: err.message,
                    type: "error",
                });
                return;
            }
        } else {
            // Parse PPTB JSON
            try {
                parsedData = JSON.parse(fileContent);
            } catch {
                await window.toolboxAPI.utils.showNotification({
                    title: "Import Failed",
                    body: "The selected file is not valid JSON.",
                    type: "error",
                });
                return;
            }
        }

        // Perform the import (validation and persistence happen in the main process)
        let result: { imported: number; skipped: number; warnings: string[] };
        try {
            result = await window.toolboxAPI.connections.importConnections(parsedData);
        } catch (error) {
            const err = error instanceof Error ? error : new Error(String(error));
            await window.toolboxAPI.utils.showNotification({
                title: "Import Failed",
                body: err.message.replace(/^Error invoking remote method '[^']+': /, "").replace(/^Error: /, ""),
                type: "error",
            });
            return;
        }

        // Reload connections list
        await loadSidebarConnections();

        // Show result notification
        const hasWarnings = result.warnings.length > 0;
        let body = `Imported ${result.imported} connection(s).`;
        if (result.skipped > 0) {
            body += ` Skipped ${result.skipped} invalid entry/entries.`;
        }
        if (hasWarnings) {
            body += " Some connections are missing credentials (shown with ⚠).";
        }

        await window.toolboxAPI.utils.showNotification({
            title: result.imported > 0 ? "Import Successful" : "Import Completed",
            body,
            type: hasWarnings ? "warning" : "success",
        });
    } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)));
        await window.toolboxAPI.utils.showNotification({
            title: "Import Failed",
            body: (error as Error).message,
            type: "error",
        });
    }
}

/**
 * Hostname pattern for valid Dataverse environments.
 * Matches: *.crm*.dynamics.com / *.crm*.dynamics.cn / *.api.crm*.dynamics.com (commercial/GCC),
 * *.crm.microsoftdynamics.us / *.api.crm.microsoftdynamics.us (GCC High),
 * *.crm.appsplatform.us / *.api.crm.appsplatform.us (DoD).
 * The org-name segment follows RFC 1123 (starts and ends with alphanumeric, hyphens allowed in the middle).
 * \d* is intentionally lenient to accommodate current and future Microsoft region codes (crm, crm4, crm9, crm11, etc.).
 * End-anchored and case-insensitive; applied against the parsed hostname only.
 */
const DATAVERSE_HOST_PATTERN = /^[a-zA-Z0-9]([a-zA-Z0-9-]*[a-zA-Z0-9])?\.(api\.)?crm\d*\.(dynamics\.com|dynamics\.cn|microsoftdynamics\.us|appsplatform\.us)(\.mcas\.ms)?$/i;

/**
 * Validates that a URL string points to a Dataverse environment hostname.
 * Accepted domains: *.crm*.dynamics.com / *.crm*.dynamics.cn / *.api.crm*.dynamics.com (commercial/GCC),
 * *.crm.microsoftdynamics.us / *.api.crm.microsoftdynamics.us (GCC High),
 * *.crm.appsplatform.us / *.api.crm.appsplatform.us (DoD).
 * Validation is performed against the parsed hostname only (not the path/query) and is case-insensitive.
 */
function isValidDataverseUrl(rawUrl: string): boolean {
    try {
        const { hostname } = new URL(rawUrl);
        return DATAVERSE_HOST_PATTERN.test(hostname);
    } catch {
        return false;
    }
}

function validateConnectionPayload(formPayload: ConnectionFormPayload | undefined, mode: "add" | "edit" | "test"): string | null {
    if (!formPayload) {
        return "Connection form data is unavailable.";
    }

    const authType = normalizeAuthenticationType(formPayload.authenticationType);
    try {
        if (resolveConnectionType(formPayload.connectionType) === "financeOperations") {
            if (!["interactive", "clientSecret"].includes(authType)) return "F&O supports Microsoft Login or Client ID/Secret authentication.";
            if (mode !== "test" && !sanitizeInput(formPayload.name)) return "Please provide a connection name.";
            if (authType === "clientSecret" && !sanitizeInput(formPayload.clientSecret)) return "Client Secret is required.";
            buildConnectionFromPayload(formPayload, mode);
            return null;
        }
    } catch (error) {
        return (error as Error).message;
    }
    const requiresAdditionalApiClientId = formPayload.enabledForPowerPlatformAPI === true || formPayload.enabledForAzureAPI === true || formPayload.enabledForGraphAPI === true;

    // Special validation for connection string
    if (authType === "connectionString") {
        const connectionString = sanitizeInput(formPayload.connectionString);
        if (!connectionString) {
            return "Please provide a connection string.";
        }

        // Try to parse the connection string
        const parsed = parseConnectionString(connectionString);
        if (!parsed || !parsed.url) {
            return "Invalid connection string format. Please ensure it includes at least a URL parameter.";
        }

        if (requiresAdditionalApiClientId && !sanitizeInput(parsed.clientId)) {
            return "Client ID is required in the connection string when any additional API is enabled.";
        }

        // Validate URL format (commercial, GCC High, and DoD environments)
        if (!isValidDataverseUrl(parsed.url)) {
            return "Connection string URL must contain a valid Dataverse domain (e.g., https://orgname.crm.dynamics.com or https://orgname.crm.microsoftdynamics.us).";
        }

        // Connection name is still required for add/edit modes even with connection string
        if ((mode === "add" || mode === "edit") && !sanitizeInput(formPayload.name)) {
            return "Please provide a connection name.";
        }

        return null;
    }

    // Standard validation for non-connection-string types
    if (!sanitizeInput(formPayload.url)) {
        return "Please provide an environment URL.";
    }

    // Validate URL format matches Dynamics 365/Dataverse pattern (commercial, GCC High, and DoD environments)
    const url = sanitizeInput(formPayload.url);
    if (!isValidDataverseUrl(url)) {
        return "Please provide a valid Dynamics 365/Dataverse URL (e.g., https://orgname.crm.dynamics.com or https://orgname.crm.microsoftdynamics.us).";
    }

    if ((mode === "add" || mode === "edit") && !sanitizeInput(formPayload.name)) {
        return "Please provide a connection name.";
    }

    if (authType === "clientSecret") {
        if (!sanitizeInput(formPayload.clientId) || !sanitizeInput(formPayload.clientSecret) || !sanitizeInput(formPayload.tenantId)) {
            return "Client ID, Client Secret, and Tenant ID are required for Client ID/Secret authentication.";
        }
    } else if (authType === "usernamePassword") {
        if (!sanitizeInput(formPayload.username) || !sanitizeInput(formPayload.password)) {
            return "Username and Password are required for Username/Password authentication.";
        }

        if (requiresAdditionalApiClientId && !sanitizeInput(formPayload.usernamePasswordClientId)) {
            return "Client ID is required for Username/Password authentication when any additional API is enabled.";
        }
    } else if (authType === "interactive") {
        if (requiresAdditionalApiClientId && !sanitizeInput(formPayload.optionalClientId)) {
            return "Client ID is required for Microsoft Login (OAuth) when any additional API is enabled.";
        }
    }

    return null;
}

function buildConnectionFromPayload(formPayload: ConnectionFormPayload, mode: "add" | "edit" | "test"): Connection {
    const authenticationType = normalizeAuthenticationType(formPayload.authenticationType);

    // Handle connection string specially
    if (authenticationType === "connectionString") {
        const connectionString = sanitizeInput(formPayload.connectionString);
        const parsed = parseConnectionString(connectionString);

        if (!parsed || !parsed.url) {
            throw new Error("Invalid connection string format");
        }

        // Build connection from parsed data
        const connection: Connection = {
            id: mode === "add" ? Date.now().toString() : mode === "edit" ? (formPayload.id ?? "") : "test",
            name: mode === "add" || mode === "edit" ? sanitizeInput(formPayload.name) : "Test Connection",
            url: parsed.url,
            environment: mode === "add" || mode === "edit" ? normalizeEnvironment(formPayload.environment) : "Test",
            authenticationType: parsed.authenticationType!,
            createdAt: new Date().toISOString(),
            enabledForAzureAPI: formPayload.enabledForAzureAPI === true,
            enabledForGraphAPI: formPayload.enabledForGraphAPI === true,
        };

        // Add auth-specific fields from parsed connection string
        if (parsed.clientId) connection.clientId = parsed.clientId;
        if (parsed.clientSecret) connection.clientSecret = parsed.clientSecret;
        if (parsed.tenantId) connection.tenantId = parsed.tenantId;
        if (parsed.username) connection.username = parsed.username;
        if (parsed.password) connection.password = parsed.password;

        // Browser settings apply to all auth types (used for opening URLs with authentication)
        const browserType = sanitizeInput(formPayload.browserType);
        const browserProfile = sanitizeInput(formPayload.browserProfile);
        const browserProfileName = sanitizeInput(formPayload.browserProfileName);
        connection.browserType = (browserType || "default") as Connection["browserType"];
        connection.browserProfile = browserProfile || undefined;
        connection.browserProfileName = browserProfileName || undefined;

        // Category and custom environment color
        const category = sanitizeInput(formPayload.category);
        const environmentColorRaw = sanitizeInput(formPayload.environmentColor);
        const environmentColor = /^#[0-9A-Fa-f]{6}$/.test(environmentColorRaw) ? environmentColorRaw : undefined;
        const categoryColorRaw = sanitizeInput(formPayload.categoryColor);
        const categoryColor = /^#[0-9A-Fa-f]{6}$/.test(categoryColorRaw) ? categoryColorRaw : undefined;
        connection.category = category || undefined;
        connection.environmentColor = environmentColor;
        connection.categoryColor = categoryColor;

        return connection;
    }

    // Standard connection building for non-connection-string types
    const connection: Connection = {
        id: mode === "add" ? Date.now().toString() : mode === "edit" ? (formPayload.id ?? "") : "test",
        name: mode === "add" || mode === "edit" ? sanitizeInput(formPayload.name) : "Test Connection",
        url: sanitizeInput(formPayload.url),
        environment: mode === "add" || mode === "edit" ? normalizeEnvironment(formPayload.environment) : "Test",
        authenticationType,
        connectionType: resolveConnectionType(formPayload.connectionType),
        createdAt: new Date().toISOString(),
        // Note: isActive is NOT part of DataverseConnection - it's a UI-level property
        enabledForPowerPlatformAPI: formPayload.enabledForPowerPlatformAPI === true,
        enabledForAzureAPI: formPayload.enabledForAzureAPI === true,
        enabledForGraphAPI: formPayload.enabledForGraphAPI === true,
    };

    // Browser settings apply to all auth types (used for opening URLs with authentication)
    const browserType = sanitizeInput(formPayload.browserType);
    const browserProfile = sanitizeInput(formPayload.browserProfile);
    const browserProfileName = sanitizeInput(formPayload.browserProfileName);
    connection.browserType = (browserType || "default") as Connection["browserType"];
    connection.browserProfile = browserProfile || undefined;
    connection.browserProfileName = browserProfileName || undefined;

    // Category and custom environment color
    const category = sanitizeInput(formPayload.category);
    const environmentColorRaw = sanitizeInput(formPayload.environmentColor);
    const environmentColor = /^#[0-9A-Fa-f]{6}$/.test(environmentColorRaw) ? environmentColorRaw : undefined;
    const categoryColorRaw = sanitizeInput(formPayload.categoryColor);
    const categoryColor = /^#[0-9A-Fa-f]{6}$/.test(categoryColorRaw) ? categoryColorRaw : undefined;
    connection.category = category || undefined;
    connection.environmentColor = environmentColor;
    connection.categoryColor = categoryColor;

    if (authenticationType === "clientSecret") {
        connection.clientId = sanitizeInput(formPayload.clientId);
        connection.clientSecret = sanitizeInput(formPayload.clientSecret);
        connection.tenantId = sanitizeInput(formPayload.tenantId);
    } else if (authenticationType === "usernamePassword") {
        connection.username = sanitizeInput(formPayload.username);
        connection.password = sanitizeInput(formPayload.password);
        // Username/password supports optional clientId and tenantId
        const usernamePasswordClientId = sanitizeInput(formPayload.usernamePasswordClientId);
        const usernamePasswordTenantId = sanitizeInput(formPayload.usernamePasswordTenantId);
        if (usernamePasswordClientId) {
            connection.clientId = usernamePasswordClientId;
        }
        if (usernamePasswordTenantId) {
            connection.tenantId = usernamePasswordTenantId;
        }
    } else if (authenticationType === "interactive") {
        // Interactive OAuth with optional username (login_hint), clientId, tenantId
        const interactiveUsername = sanitizeInput(formPayload.interactiveUsername);
        const optionalClientId = sanitizeInput(formPayload.optionalClientId);
        const interactiveTenantId = sanitizeInput(formPayload.interactiveTenantId);

        connection.username = interactiveUsername || undefined;
        connection.clientId = optionalClientId || undefined;
        connection.tenantId = interactiveTenantId || undefined;
    }

    return normalizeConnection(connection);
}

function sanitizeInput(value?: string): string {
    return (value || "").trim();
}

function normalizeEnvironment(value?: string): ConnectionEnvironment {
    const normalized = (value || "Dev").toLowerCase();
    const map: Record<string, ConnectionEnvironment> = {
        dev: "Dev",
        test: "Test",
        uat: "UAT",
        production: "Production",
        prod: "Production",
    };
    return map[normalized] || "Dev";
}

function formatAuthType(authType: ConnectionAuthenticationType) {
    const labels: Record<string, string> = {
        interactive: "Microsoft Login",
        clientSecret: "Client Secret",
        usernamePassword: "Username/Password",
        connectionString: "Connection String",
        external: "Extension",
    };
    return labels[authType] || authType;
}

function getAuthBadgeMarkup(conn: Connection): string {
    if (conn.authenticationType === "external") {
        const providerName = escapeHtml(conn.providerName || "Extension");
        return `<span class="auth-type-badge" title="Provided by the ${providerName} extension">${providerName}</span>`;
    }
    return `<span class="auth-type-badge">${formatAuthType(conn.authenticationType)}</span>`;
}

function getBrowserBadgeMarkup(conn: Connection): string {
    const browserType = conn.browserType;
    if (!browserType || browserType === "default") {
        return "";
    }

    const profileNameRaw = sanitizeInput(conn.browserProfileName || conn.browserProfile);
    if (!profileNameRaw) {
        return "";
    }
    const profileName = profileNameRaw;
    const safeProfileName = escapeHtml(profileName);
    const browserLabel = formatBrowserType(browserType);
    const safeTitle = escapeHtml(`${browserLabel} · ${profileName}`);
    const iconPath = getBrowserIconPath(browserType);
    const iconMarkup = iconPath
        ? `<img src="${iconPath}" alt="${browserLabel} icon" class="browser-profile-icon" />`
        : `<span class="browser-profile-icon browser-profile-icon-fallback">${browserLabel.charAt(0).toUpperCase()}</span>`;

    return `
        <span class="browser-profile-badge" title="${safeTitle}">
            ${iconMarkup}
            <span class="browser-profile-label">${safeProfileName}</span>
        </span>
    `;
}

function getEnvBadgeMarkup(conn: Connection): string {
    const env = conn.environment || "Dev";
    const safeEnv = escapeHtml(env);
    if (conn.environmentColor && /^#[0-9A-Fa-f]{6}$/.test(conn.environmentColor)) {
        const safeColor = escapeHtml(conn.environmentColor);
        return `<span class="connection-env-badge" style="background-color:${safeColor}1a;color:${safeColor};border:1px solid ${safeColor}4d">${safeEnv}</span>`;
    }
    return `<span class="connection-env-badge env-${escapeHtml(env.toLowerCase())}">${safeEnv}</span>`;
}

function formatBrowserType(browserType: Connection["browserType"]): string {
    const labels: Record<string, string> = {
        default: "Browser",
        chrome: "Chrome",
        edge: "Edge",
    };
    return labels[browserType || "default"] || "Browser";
}

function getBrowserIconPath(browserType: Connection["browserType"]): string | null {
    switch (browserType) {
        case "chrome":
            return "icons/logos/chrome.png";
        case "edge":
            return "icons/logos/edge.png";
        default:
            return null;
    }
}

function normalizeAuthenticationType(value?: string): ConnectionAuthenticationType {
    if (value === "clientSecret" || value === "usernamePassword" || value === "connectionString") {
        return value;
    }
    return "interactive";
}

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

async function signalAddConnectionSubmitReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: ADD_CONNECTION_MODAL_CHANNELS.submitReady });
}

async function signalAddConnectionTestReady(): Promise<void> {
    await sendBrowserWindowModalMessage({ channel: ADD_CONNECTION_MODAL_CHANNELS.testReady });
}

async function setAddConnectionTestFeedback(message?: string, type: "success" | "error" = "error"): Promise<void> {
    await sendBrowserWindowModalMessage({
        channel: ADD_CONNECTION_MODAL_CHANNELS.testFeedback,
        data: message ? { message, type } : "",
    });
}

let activeConnectionContextMenu: { menu: HTMLElement; anchor: HTMLElement; cleanup: () => void } | null = null;

/**
 * Close active connection context menu
 */
function closeActiveConnectionContextMenu(): void {
    if (!activeConnectionContextMenu) return;
    activeConnectionContextMenu.cleanup();
    activeConnectionContextMenu = null;
}

/**
 * Show context menu for connection
 */
function showConnectionContextMenu(conn: Connection, anchor: HTMLElement): void {
    // Toggle: if clicking the same anchor, close existing menu
    if (activeConnectionContextMenu && activeConnectionContextMenu.anchor === anchor) {
        closeActiveConnectionContextMenu();
        return;
    }

    closeActiveConnectionContextMenu();

    const isDarkTheme = document.body.classList.contains("dark-theme");
    const editIconPath = isDarkTheme ? "icons/dark/edit.svg" : "icons/light/edit.svg";
    const deleteIconPath = isDarkTheme ? "icons/dark/trash.svg" : "icons/light/trash.svg";
    const exportIconPath = isDarkTheme ? "icons/dark/export.svg" : "icons/light/export.svg";

    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.style.position = "fixed";
    menu.style.zIndex = "50000";
    menu.style.userSelect = "none";
    menu.innerHTML = conn.readOnly
        ? `
        <div class="context-menu-item" data-menu-action="refresh-provider">
            <span>Refresh ${escapeHtml(conn.providerName || "extension")} connections</span>
        </div>
    `
        : `
        <div class="context-menu-item" data-menu-action="edit">
            <img src="${editIconPath}" class="context-menu-icon" alt="" />
            <span>Edit Connection</span>
        </div>
        <div class="context-menu-item" data-menu-action="export">
            <img src="${exportIconPath}" class="context-menu-icon" alt="" />
            <span>Export Connection</span>
        </div>
        <div class="context-menu-item context-menu-item-danger" data-menu-action="delete">
            <img src="${deleteIconPath}" class="context-menu-icon" alt="" />
            <span>Delete Connection</span>
        </div>
    `;

    document.body.appendChild(menu);

    // Position menu near the anchor
    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const sidebar = document.getElementById("sidebar");
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };

    // Prefer opening to the left to avoid overlapping BrowserView on the right
    let left = anchorRect.left - menuRect.width + anchorRect.width;
    let top = anchorRect.bottom + 6;

    // Clamp within sidebar bounds to prevent overlapping with tool BrowserView
    const margin = 6;
    if (left < sidebarRect.left + margin) {
        left = sidebarRect.left + margin;
    }
    if (left + menuRect.width > sidebarRect.right - margin) {
        left = sidebarRect.right - margin - menuRect.width;
    }

    if (top + menuRect.height > sidebarRect.bottom - margin) {
        top = anchorRect.top - menuRect.height - margin;
    }
    if (top < sidebarRect.top + margin) {
        top = sidebarRect.top + margin;
    }

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    // Add event listeners
    menu.querySelectorAll(".context-menu-item").forEach((item) => {
        item.addEventListener("click", async (e) => {
            e.stopPropagation();
            const action = (item as HTMLElement).getAttribute("data-menu-action");

            if (action === "refresh-provider") {
                closeActiveConnectionContextMenu();
                try {
                    await window.toolboxAPI.connections.refreshProviders();
                } catch (error) {
                    await window.toolboxAPI.utils.showNotification({ title: "Refresh failed", body: (error as Error).message, type: "error" });
                }
                return;
            }

            if (action === "edit") {
                await editConnection(conn.id);
            } else if (action === "export") {
                await exportConnections([conn.id]);
            } else if (action === "delete") {
                const deleted = await confirmAndDeleteConnection(conn.id, `Are you sure you want to delete the connection "${conn.name}"?`);
                if (deleted) {
                    await loadSidebarConnections();
                    const { updateActiveToolConnectionStatus } = await import("./toolManagement");
                    await updateActiveToolConnectionStatus();
                }
            }

            closeActiveConnectionContextMenu();
        });
    });

    const cleanup = () => {
        menu.remove();
        document.removeEventListener("click", outsideClickHandler);
        document.removeEventListener("keydown", escapeHandler);
    };

    const outsideClickHandler = (e: MouseEvent) => {
        if (!menu.contains(e.target as Node) && !anchor.contains(e.target as Node)) {
            closeActiveConnectionContextMenu();
        }
    };

    const escapeHandler = (e: KeyboardEvent) => {
        if (e.key === "Escape") {
            closeActiveConnectionContextMenu();
        }
    };

    setTimeout(() => {
        document.addEventListener("click", outsideClickHandler);
        document.addEventListener("keydown", escapeHandler);
    }, 0);

    activeConnectionContextMenu = { menu, anchor, cleanup };
}

/**
 * Load connections in the sidebar
 */
export async function loadSidebarConnections(): Promise<void> {
    const connectionsList = document.getElementById("sidebar-connections-list");
    if (!connectionsList) return;

    try {
        const connections = await window.toolboxAPI.connections.getAll();

        // Get filter and sort values
        const searchInput = document.getElementById("connections-search-input") as HTMLInputElement | null;
        const environmentFilter = document.getElementById("connections-environment-filter") as HTMLSelectElement | null;
        const authFilter = document.getElementById("connections-auth-filter") as HTMLSelectElement | null;
        const sortSelect = document.getElementById("connections-sort-select") as HTMLSelectElement | null;

        const searchTerm = searchInput?.value ? searchInput.value.toLowerCase() : "";
        const selectedEnvironment = environmentFilter?.value || "";
        const selectedAuthType = authFilter?.value || "";
        const typeFilter = document.getElementById("connections-type-filter") as HTMLSelectElement | null;
        const selectedType = typeFilter?.value || "";

        // Get saved sort preference or default
        const savedSort = await getConnectionsSortPreference();
        if (sortSelect) {
            sortSelect.value = savedSort;
        }
        const sortOption = sortSelect ? coerceConnectionsSortOption(sortSelect.value) : savedSort;

        // Build unique categories for the category filter dropdown
        const categoryFilter = document.getElementById("connections-category-filter") as HTMLSelectElement | null;
        if (categoryFilter) {
            const allCategories = new Set<string>();
            connections.forEach((conn: Connection) => {
                if (conn.category) allCategories.add(conn.category);
            });
            const currentCategoryValue = categoryFilter.value;
            // Rebuild options (keep "All Categories" + "__default__" if there are any uncategorized)
            const hasDefault = connections.some((conn: Connection) => !conn.category);
            let optionsHtml = '<option value="">All Categories</option>';
            if (hasDefault) {
                optionsHtml += '<option value="__default__">Default (No Category)</option>';
            }
            allCategories.forEach((cat) => {
                optionsHtml += `<option value="${escapeHtml(cat)}">${escapeHtml(cat)}</option>`;
            });
            categoryFilter.innerHTML = optionsHtml;
            // Restore previous selection if still valid
            if (currentCategoryValue) {
                categoryFilter.value = currentCategoryValue;
            }
        }

        // Category filter
        const selectedCategory = categoryFilter?.value || "";

        // Update filter button indicator and one-click clear button visibility
        const hasDropdownFilters = !!(selectedType || selectedEnvironment || selectedAuthType || selectedCategory);
        const connectionsFilterBtn = document.getElementById("connections-filter-btn");
        if (connectionsFilterBtn) {
            connectionsFilterBtn.classList.toggle("has-active-filters", hasDropdownFilters);
        }
        const connectionsFilterClearBtn = document.getElementById("connections-filter-clear-btn") as HTMLButtonElement | null;
        if (connectionsFilterClearBtn) {
            connectionsFilterClearBtn.style.display = hasDropdownFilters ? "flex" : "none";
        }

        // Apply filters
        const filteredConnections = connections.filter((conn: Connection) => {
            if (selectedType && resolveConnectionType(conn.connectionType) !== selectedType) return false;
            // Search filter (name or URL)
            if (searchTerm) {
                const haystacks: string[] = [conn.name || "", conn.url || "", connectionProductLabel(conn.connectionType), CONNECTION_PRODUCTS[resolveConnectionType(conn.connectionType)].description];
                if (!haystacks.some((h) => h.toLowerCase().includes(searchTerm))) {
                    return false;
                }
            }

            // Environment filter
            if (selectedEnvironment && conn.environment !== selectedEnvironment) {
                return false;
            }

            // Authentication type filter
            if (selectedAuthType && conn.authenticationType !== selectedAuthType) {
                return false;
            }

            // Category filter
            if (selectedCategory) {
                if (selectedCategory === "__default__") {
                    return !conn.category;
                }
                return conn.category === selectedCategory;
            }

            return true;
        });

        const sortedConnections = sortConnections(filteredConnections, sortOption);

        if (sortedConnections.length === 0) {
            if (connections.length === 0) {
                connectionsList.innerHTML = `
                    <div class="empty-state">
                        <p>No connections configured yet.</p>
                        <p class="empty-state-hint">Add a connection to get started.</p>
                    </div>
                `;
            } else {
                connectionsList.innerHTML = `
                    <div class="empty-state">
                        <p>No matching connections</p>
                        <p class="empty-state-hint">${searchTerm ? "Try a different search term." : "Adjust your filters."}</p>
                    </div>
                `;
            }
            updateFooterConnectionStatus(null);
            return;
        }

        // Group connections by category (empty string = uncategorized / "Default")
        const groupMap = new Map<string, Connection[]>();
        sortedConnections.forEach((conn: Connection) => {
            const key = conn.category || "";
            if (!groupMap.has(key)) groupMap.set(key, []);
            groupMap.get(key)!.push(conn);
        });

        // Sort groups: uncategorized ("") first, then alphabetical
        const groupKeys = Array.from(groupMap.keys()).sort((a, b) => {
            if (a === "") return -1;
            if (b === "") return 1;
            return a.localeCompare(b);
        });

        const renderConnectionItem = (conn: Connection): string => {
            const isDarkTheme = document.body.classList.contains("dark-theme");
            const moreIconPath = isDarkTheme ? "icons/dark/more-icon.svg" : "icons/light/more-icon.svg";
            const browserBadgeMarkup = getBrowserBadgeMarkup(conn);
            const envBadgeMarkup = getEnvBadgeMarkup(conn);
            const safeName = escapeHtml(conn.name || "");
            const safeUrl = escapeHtml(conn.url || "");
            const warningBadge = conn.hasIncompleteCredentials
                ? `<span class="connection-warning-badge" title="Missing credentials – this connection cannot be used until credentials are added">⚠ Incomplete</span>`
                : "";
            return `
                <div class="connection-item-pptb${conn.hasIncompleteCredentials ? " connection-item-incomplete" : ""}">
                    <div class="connection-item-header-pptb">
                        <div class="connection-item-header-left-pptb">
                            <div class="connection-item-info-pptb">
                                <div class="connection-item-name-pptb">${safeName}</div>
                            </div>
                        </div>
                        <div class="connection-item-header-right-pptb">
                            <button class="icon-button tool-more-btn" data-action="more" data-connection-id="${escapeHtml(conn.id)}" title="More options" aria-haspopup="true" aria-expanded="false">
                                <img src="${moreIconPath}" alt="More actions" class="tool-more-icon" />
                            </button>
                        </div>
                    </div>
                    <div class="connection-item-url-pptb">${safeUrl}</div>
                    <div class="connection-item-footer-pptb">
                        <div class="connection-item-meta-left">
                            ${envBadgeMarkup}
                            <span class="auth-type-badge connection-product-badge" title="${escapeHtml(
                                CONNECTION_PRODUCTS[resolveConnectionType(conn.connectionType)].description,
                            )}" aria-label="${escapeHtml(CONNECTION_PRODUCTS[resolveConnectionType(conn.connectionType)].description)}">${escapeHtml(
                                connectionProductLabel(conn.connectionType),
                            )}</span>
                            ${getAuthBadgeMarkup(conn)}
                            ${warningBadge}
                        </div>
                        <div class="connection-item-meta-left">
                            ${browserBadgeMarkup}
                        </div>
                    </div>
                </div>
            `;
        };

        const useGroups = groupKeys.length > 1 || (groupKeys.length === 1 && groupKeys[0] !== "");

        if (useGroups) {
            const isDarkTheme = document.body.classList.contains("dark-theme");
            const exportIconPath = isDarkTheme ? "icons/dark/export.svg" : "icons/light/export.svg";
            connectionsList.innerHTML = groupKeys
                .map((groupKey) => {
                    const groupConns = groupMap.get(groupKey)!;
                    const displayKey = groupKey === "" ? "Default" : groupKey;
                    const escapedKey = escapeHtml(displayKey);
                    const catColor = groupKey !== "" ? groupConns.find((c: Connection) => c.categoryColor)?.categoryColor || "" : "";
                    const safeCatColor = catColor && /^#[0-9A-Fa-f]{6}$/.test(catColor) ? escapeHtml(catColor) : "";
                    // Groups made up entirely of provider-supplied connections have their colour set by the
                    // provider itself (enforced, consistent across users) rather than chosen locally, so show
                    // a plain swatch instead of an editable colour picker for them.
                    const isProviderGroup = groupKey !== "" && groupConns.every((c: Connection) => c.readOnly);
                    const colorSwatchHtml =
                        groupKey === ""
                            ? ""
                            : isProviderGroup
                              ? safeCatColor
                                  ? `<span class="connection-group-color-swatch" style="background-color: ${safeCatColor};" title="Category colour set by ${escapeHtml(
                                        groupConns[0]?.providerName || "the extension",
                                    )}"></span>`
                                  : ""
                              : `<input type="color" class="connection-group-color-picker" value="${safeCatColor || "#888888"}" data-category-key="${escapeHtml(
                                    groupKey,
                                )}" title="Change category color" />`;
                    const items = groupConns.map(renderConnectionItem).join("");
                    return `
                    <div class="connection-group" data-category="${escapedKey}">
                        <div class="connection-group-header" data-category="${escapedKey}" role="button" tabindex="0" aria-expanded="true">
                            <span class="connection-group-title">${escapedKey}</span>
                            ${colorSwatchHtml}
                            <span class="connection-group-count">${groupConns.length}</span>
                            <span class="connection-group-toggle">▼</span>
                            ${
                                groupConns.every((c: Connection) => c.readOnly)
                                    ? ""
                                    : `<button class="connection-group-export-btn" data-category-key="${escapeHtml(
                                          groupKey,
                                      )}" title="Export ${escapedKey} connections" aria-label="Export ${escapedKey} connections">
                                <img src="${exportIconPath}" width="12" height="12" alt="Export ${escapedKey} connections" class="connection-group-export-icon" />
                            </button>`
                            }
                        </div>
                        <div class="connection-group-items" data-category="${escapedKey}">
                            ${items}
                        </div>
                    </div>`;
                })
                .join("");
        } else {
            connectionsList.innerHTML = sortedConnections.map(renderConnectionItem).join("");
        }

        // Add event listeners for more buttons and context menu
        connectionsList.querySelectorAll(".tool-more-btn").forEach((button) => {
            button.addEventListener("click", async (e) => {
                e.stopPropagation();
                const target = e.currentTarget as HTMLButtonElement;
                const connectionId = target.getAttribute("data-connection-id");
                if (!connectionId) return;

                const conn = sortedConnections.find((c: Connection) => c.id === connectionId);
                if (!conn) return;

                showConnectionContextMenu(conn, target);
            });
        });

        // Add event listeners for category export buttons
        connectionsList.querySelectorAll(".connection-group-export-btn").forEach((button) => {
            button.addEventListener("click", async (e) => {
                e.stopPropagation();
                const target = e.currentTarget as HTMLButtonElement;
                const categoryKey = target.getAttribute("data-category-key");
                // categoryKey is the raw key (empty string for Default)
                const categoryConns = groupMap.get(categoryKey ?? "");
                if (!categoryConns || categoryConns.length === 0) return;
                const ids = categoryConns.map((c: Connection) => c.id);
                await exportConnections(ids);
            });
        });

        // Add event listeners for category color pickers (named categories only)
        connectionsList.querySelectorAll(".connection-group-color-picker").forEach((picker) => {
            // Prevent click on the color swatch from toggling the group collapse
            picker.addEventListener("click", (e: Event) => {
                e.stopPropagation();
            });
            picker.addEventListener("change", async (e: Event) => {
                e.stopPropagation();
                const target = e.target as HTMLInputElement;
                const categoryKey = target.getAttribute("data-category-key");
                const newColor = target.value;
                if (!categoryKey || !newColor || !/^#[0-9A-Fa-f]{6}$/.test(newColor)) return;
                try {
                    const allConns = await window.toolboxAPI.connections.getAll();
                    await Promise.all(
                        allConns.filter((c: Connection) => (c.category || "") === categoryKey).map((c: Connection) => window.toolboxAPI.connections.update(c.id, { categoryColor: newColor })),
                    );
                    await loadConnections();
                } catch (err) {
                    logError("Failed to update category color", { err });
                }
            });
        });

        // Setup group header collapse toggle
        connectionsList.querySelectorAll(".connection-group-header").forEach((header) => {
            const headerEl = header as HTMLElement;
            const toggleGroup = (event?: Event) => {
                // Don't toggle if the click originated from the export button or color picker
                if (event && (event.target as HTMLElement).closest(".connection-group-export-btn")) return;
                if (event && (event.target as HTMLElement).closest(".connection-group-color-picker")) return;
                const group = headerEl.closest(".connection-group");
                const items = group?.querySelector(".connection-group-items");
                if (!items) return;
                const isCollapsed = items.classList.contains("collapsed");
                items.classList.toggle("collapsed", !isCollapsed);
                const toggle = headerEl.querySelector(".connection-group-toggle");
                if (toggle) toggle.textContent = isCollapsed ? "▼" : "▶";
                headerEl.setAttribute("aria-expanded", (!isCollapsed).toString());
            };
            headerEl.addEventListener("click", toggleGroup);
            headerEl.addEventListener("keydown", (event: Event) => {
                const ke = event as KeyboardEvent;
                if (ke.key === "Enter" || ke.key === " ") {
                    ke.preventDefault();
                    toggleGroup();
                }
            });
        });

        // Keep legacy event listener for any remaining action buttons (fallback)
        connectionsList.querySelectorAll("button[data-action]").forEach((button) => {
            button.addEventListener("click", async (e) => {
                const target = e.currentTarget as HTMLButtonElement;
                const action = target.getAttribute("data-action");
                const connectionId = target.getAttribute("data-connection-id");

                if (action === "delete" && connectionId) {
                    const deleted = await confirmAndDeleteConnection(connectionId, "Are you sure you want to delete this connection?");
                    if (deleted) {
                        await loadSidebarConnections();
                        const { updateActiveToolConnectionStatus } = await import("./toolManagement");
                        await updateActiveToolConnectionStatus();
                    }
                } else if (action === "edit" && connectionId) {
                    await editConnection(connectionId);
                }
            });
        });

        // Setup search without replacing the input (to avoid cursor loss)
        if (searchInput && !(searchInput as any)._pptbBound) {
            (searchInput as any)._pptbBound = true;
            searchInput.addEventListener("input", () => {
                loadSidebarConnections();
            });
        }

        // Setup filter event listeners
        if (typeFilter && !(typeFilter as any)._pptbBound) {
            (typeFilter as any)._pptbBound = true;
            typeFilter.addEventListener("change", () => {
                loadSidebarConnections();
            });
        }
        if (environmentFilter && !(environmentFilter as any)._pptbBound) {
            (environmentFilter as any)._pptbBound = true;
            environmentFilter.addEventListener("change", () => {
                loadSidebarConnections();
            });
        }

        if (authFilter && !(authFilter as any)._pptbBound) {
            (authFilter as any)._pptbBound = true;
            authFilter.addEventListener("change", () => {
                loadSidebarConnections();
            });
        }

        // Setup category filter event listener
        if (categoryFilter && !(categoryFilter as any)._pptbBound) {
            (categoryFilter as any)._pptbBound = true;
            categoryFilter.addEventListener("change", () => {
                loadSidebarConnections();
            });
        }

        // Setup sort event listener
        if (sortSelect && !(sortSelect as any)._pptbBound) {
            (sortSelect as any)._pptbBound = true;
            sortSelect.addEventListener("change", async () => {
                // Save sort preference
                const selectedSort = coerceConnectionsSortOption(sortSelect.value);
                sortSelect.value = selectedSort;
                await window.toolboxAPI.setSetting(CONNECTIONS_SORT_SETTING_KEY, selectedSort);
                loadSidebarConnections();
            });
        }
    } catch (error) {
        logError("Failed to load connections", error);
    }
}

/**
 * Clear only the dropdown filter selections for connections.
 * Leaves the search input unchanged.
 */
export function clearConnectionDropdownFilters(): void {
    const typeFilter = document.getElementById("connections-type-filter") as HTMLSelectElement | null;
    if (typeFilter) typeFilter.value = "";
    // Reset environment filter
    const environmentFilter = document.getElementById("connections-environment-filter") as HTMLSelectElement | null;
    if (environmentFilter) {
        environmentFilter.value = "";
    }

    // Reset auth type filter
    const authFilter = document.getElementById("connections-auth-filter") as HTMLSelectElement | null;
    if (authFilter) {
        authFilter.value = "";
    }

    // Reset category filter
    const categoryFilter = document.getElementById("connections-category-filter") as HTMLSelectElement | null;
    if (categoryFilter) {
        categoryFilter.value = "";
    }

    // Reload the connections list to reflect the cleared filters
    loadSidebarConnections();
}
