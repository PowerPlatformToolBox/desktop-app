import { randomUUID } from "crypto";
import Store from "electron-store";
import { logInfo } from "../../common/logger";
import { Connection, isExternalConnectionId, ProviderAuthenticateToolContext, normalizeConnection, resolveConnectionType } from "../../common/types";
import { EncryptionManager } from "./encryptionManager";

/**
 * Source of connections contributed by extension connection providers.
 * Connections from this source are never persisted.
 */
export interface ExternalConnectionSource {
    getConnections(): Connection[];
    getConnectionById(id: string): Connection | null;
    authenticate(id: string, reason: "connect" | "refresh", tool?: ProviderAuthenticateToolContext): Promise<{ accessToken: string; expiresOn: Date }>;
}

/**
 * Tokens for external connections are reused while they remain valid for at least this long
 */
const EXTERNAL_TOKEN_MIN_VALIDITY_MS = 5 * 60 * 1000;

/**
 * Fields of an external connection that the user may change locally (kept in memory only)
 */
const EXTERNAL_EDITABLE_FIELDS: (keyof Connection)[] = ["environmentColor", "lastUsedAt"];

/**
 * Sensitive fields that should be encrypted in DataverseConnection objects
 */
const SENSITIVE_CONNECTION_FIELDS: (keyof Connection)[] = ["clientId", "clientSecret", "accessToken", "refreshToken", "password", "powerPlatformAccessToken"];

/**
 * Fields that must NOT be included in connection exports (secrets/tokens)
 */
const EXPORT_EXCLUDED_FIELDS: (keyof Connection)[] = [
    "clientSecret",
    "password",
    "accessToken",
    "refreshToken",
    "tokenExpiry",
    "msalAccountId",
    "powerPlatformAccessToken",
    "powerPlatformTokenExpiry",
];

/**
 * Fields required for a valid importable connection
 */
const REQUIRED_IMPORT_FIELDS: (keyof Connection)[] = ["name", "url", "environment", "authenticationType"];

const VALID_ENVIRONMENTS = new Set(["Dev", "Test", "UAT", "Production"]);
const VALID_AUTH_TYPES = new Set(["interactive", "clientSecret", "usernamePassword", "connectionString"]);

/**
 * Manages Dataverse connections with encryption for sensitive data
 */
export class ConnectionsManager {
    private authenticationListeners = new Set<(id: string, resetClient: boolean) => void>();

    onAuthenticationChanged(listener: (id: string, resetClient: boolean) => void): () => void {
        this.authenticationListeners.add(listener);
        return () => this.authenticationListeners.delete(listener);
    }

    private authenticationChanged(id: string, resetClient = false): void {
        for (const listener of this.authenticationListeners) listener(id, resetClient);
    }
    private store: Store<{ connections: Connection[] }>;
    private encryptionManager: EncryptionManager;
    private externalSource: ExternalConnectionSource | null = null;
    // In-memory tokens and local customisations for external connections, keyed by connection ID
    private externalOverlays = new Map<string, Partial<Connection>>();
    // Resolves the tool currently using a connection, so it can be passed to the provider's authenticate call
    private toolContextResolver: ((connectionId: string) => ProviderAuthenticateToolContext | null) | null = null;

    constructor() {
        this.encryptionManager = new EncryptionManager();

        this.store = new Store<{ connections: Connection[] }>({
            name: "connections",
            defaults: {
                connections: [],
            },
        });

        // Migrate existing connections to encrypted storage if needed
        this.migrateConnectionsToEncrypted();
        this.migrateLegacyConnectionTypes();
    }

    private migrateLegacyConnectionTypes(): void {
        const connections = this.store.get("connections");
        if (connections.some((connection) => connection.connectionType === undefined)) {
            this.store.set(
                "connections",
                connections.map((connection) => (connection.connectionType === undefined ? { ...connection, connectionType: "dataverse" as const } : connection)),
            );
        }
    }

    /**
     * Normalize a connection before persisting it.
     * Values may come from the UI as plaintext or from IPC/storage as encrypted,
     * so decrypt first and then encrypt for storage.
     */
    private normalizeConnectionForStorage(connection: Connection): Connection {
        const decrypted = this.encryptionManager.decryptFields(connection, SENSITIVE_CONNECTION_FIELDS);
        return this.encryptionManager.encryptFields(normalizeConnection(decrypted), SENSITIVE_CONNECTION_FIELDS);
    }

    /**
     * Migrate existing plain-text connections to encrypted storage
     * This is safe to call multiple times - it will not double-encrypt existing data.
     */
    private migrateConnectionsToEncrypted(): void {
        const connections = this.store.get("connections");
        let needsMigration = false;

        if (this.encryptionManager.isEncryptionAvailable()) {
            const decryptedConnections = connections.map((conn) => this.encryptionManager.decryptFields(conn, SENSITIVE_CONNECTION_FIELDS));
            const encryptedConnections = decryptedConnections.map((conn) => this.encryptionManager.encryptFields(conn, SENSITIVE_CONNECTION_FIELDS));

            needsMigration = encryptedConnections.some((encryptedConnection, index) => SENSITIVE_CONNECTION_FIELDS.some((field) => encryptedConnection[field] !== connections[index][field]));
        }

        if (needsMigration) {
            logInfo("Migrating connections to encrypted storage...");
            const encryptedConnections = connections.map((conn) => this.normalizeConnectionForStorage(conn));
            this.store.set("connections", encryptedConnections);
            logInfo("Connection migration complete");
        }
    }

    /**
     * Attach the source of extension-provided connections. Its connections are appended to the local list.
     */
    setExternalConnectionSource(source: ExternalConnectionSource | null): void {
        this.externalSource = source;
    }

    removeExternalConnectionOverlays(ids: ReadonlySet<string>): void {
        for (const id of ids) this.externalOverlays.delete(id);
    }

    removeExtensionConnectionOverlays(extensionId: string): void {
        const prefix = `ext:${extensionId}/`;
        for (const id of this.externalOverlays.keys()) {
            if (id.startsWith(prefix)) this.externalOverlays.delete(id);
        }
    }

    /**
     * Attach a resolver that identifies the tool currently using a connection, so it can be included
     * in the context passed to a provider's authenticate call.
     */
    setToolContextResolver(resolver: ((connectionId: string) => ProviderAuthenticateToolContext | null) | null): void {
        this.toolContextResolver = resolver;
    }

    private getExternalConnections(): Connection[] {
        if (!this.externalSource) return [];
        return this.externalSource.getConnections().map((connection) => ({ ...connection, ...this.externalOverlays.get(connection.id) }));
    }

    private getExternalConnectionById(id: string): Connection | null {
        const connection = this.externalSource?.getConnectionById(id);
        return connection ? { ...connection, ...this.externalOverlays.get(id) } : null;
    }

    private updateExternalOverlay(id: string, updates: Partial<Connection>): void {
        if (!this.getExternalConnectionById(id)) {
            throw new Error("Connection not found");
        }
        this.externalOverlays.set(id, { ...this.externalOverlays.get(id), ...updates });
    }

    /**
     * Get an access token for an extension-provided connection, asking the owning provider for a new one
     * when there is no cached token or it expires within five minutes. Tokens are only held in memory.
     */
    async getExternalAccessToken(id: string, reason: "connect" | "refresh" = "connect"): Promise<{ connection: Connection; accessToken: string; expiresOn: Date }> {
        const connection = this.getExternalConnectionById(id);
        if (!connection || !this.externalSource) {
            throw new Error("Connection not found. The extension that provides it may have been removed.");
        }

        const expiry = connection.tokenExpiry ? new Date(connection.tokenExpiry) : null;
        if (connection.accessToken && expiry && expiry.getTime() - Date.now() > EXTERNAL_TOKEN_MIN_VALIDITY_MS) {
            this.updateExternalOverlay(id, { lastUsedAt: new Date().toISOString() });
            return { connection, accessToken: connection.accessToken, expiresOn: expiry };
        }

        const result = await this.externalSource.authenticate(id, connection.accessToken ? "refresh" : reason, this.toolContextResolver?.(id) ?? undefined);
        this.updateConnectionTokens(id, result);
        return { connection: { ...connection, accessToken: result.accessToken, tokenExpiry: result.expiresOn.toISOString() }, accessToken: result.accessToken, expiresOn: result.expiresOn };
    }

    /**
     * Always ask the owning provider to authenticate an extension-provided connection (e.g. when the user opens it),
     * so providers that require per-session approval can run their flow.
     */
    async authenticateExternalConnection(id: string, reason: "connect" | "refresh"): Promise<{ accessToken: string; expiresOn: Date }> {
        if (!this.externalSource || !this.getExternalConnectionById(id)) {
            throw new Error("Connection not found. The extension that provides it may have been removed.");
        }
        const result = await this.externalSource.authenticate(id, reason, this.toolContextResolver?.(id) ?? undefined);
        this.updateConnectionTokens(id, result);
        return result;
    }

    /**
     * Add a Dataverse connection with encrypted sensitive fields
     */
    addConnection(connection: Connection): void {
        if (connection.authenticationType === "external" || isExternalConnectionId(connection.id)) {
            throw new Error("Connections provided by extensions cannot be added manually");
        }
        const connections = this.store.get("connections");

        const encryptedConnection = this.normalizeConnectionForStorage(connection);

        connections.push(encryptedConnection);
        this.store.set("connections", connections);
    }

    /**
     * Update a Dataverse connection with encryption for sensitive fields
     */
    updateConnection(id: string, updates: Partial<Connection>): void {
        if (isExternalConnectionId(id)) {
            const allowed: Partial<Connection> = {};
            for (const field of EXTERNAL_EDITABLE_FIELDS) {
                if (field in updates) (allowed as Record<string, unknown>)[field] = updates[field];
            }
            if (Object.keys(allowed).length !== Object.keys(updates).length) {
                throw new Error("Connections provided by extensions are read-only");
            }
            this.updateExternalOverlay(id, allowed);
            return;
        }
        const connections = this.store.get("connections");
        const index = connections.findIndex((c) => c.id === id);
        if (index !== -1) {
            const existingConnection = this.encryptionManager.decryptFields(connections[index], SENSITIVE_CONNECTION_FIELDS);
            const decryptedUpdates = this.encryptionManager.decryptFields(updates as Connection, SENSITIVE_CONNECTION_FIELDS);
            const mergedConnection = { ...existingConnection, ...decryptedUpdates };
            const credentialsChanged = (["url", "authenticationType", "clientId", "clientSecret", "tenantId", "username", "password"] as const).some(
                (key) => key in updates && existingConnection[key] !== mergedConnection[key],
            );
            const azureChanged =
                credentialsChanged || existingConnection.enabledForAzureAPI !== mergedConnection.enabledForAzureAPI || existingConnection.enabledForGraphAPI !== mergedConnection.enabledForGraphAPI;
            if (credentialsChanged) this.clearTokensForConnection(mergedConnection);

            if (resolveConnectionType(existingConnection.connectionType) !== resolveConnectionType(mergedConnection.connectionType)) {
                throw new Error("Changing connection type requires creating a new connection.");
            }

            if ((["url", "authenticationType", "clientId", "tenantId", "clientSecret", "username", "password"] as const).some((field) => existingConnection[field] !== mergedConnection[field])) {
                this.clearTokensForConnection(mergedConnection);
            }

            connections[index] = this.normalizeConnectionForStorage(mergedConnection);
            this.store.set("connections", connections);
            if (azureChanged) this.authenticationChanged(id, credentialsChanged);
        }
    }

    /**
     * Delete a Dataverse connection
     */
    deleteConnection(id: string): void {
        if (isExternalConnectionId(id)) {
            throw new Error("Connections provided by extensions cannot be deleted. Remove them in the source system or uninstall the extension.");
        }
        const connections = this.store.get("connections");
        const filtered = connections.filter((c) => c.id !== id);
        this.store.set("connections", filtered);
        this.authenticationChanged(id, true);
    }

    /**
     * Get all connections (local connections followed by extension-provided connections) with decrypted sensitive fields
     */
    getConnections(): Connection[] {
        const connections = this.store.get("connections");

        // Decrypt sensitive fields for each connection
        return [...this.getLocalConnections(), ...this.getExternalConnections()];
    }

    /**
     * Get only the connections stored locally by the app
     */
    getLocalConnections(): Connection[] {
        return this.store.get("connections").map((conn) => this.encryptionManager.decryptFields(conn, SENSITIVE_CONNECTION_FIELDS));
    }

    /**
     * Update connection tokens with encryption (called after authentication/refresh)
     */
    updateConnectionTokens(id: string, authTokens: { accessToken: string; refreshToken?: string; expiresOn: Date; msalAccountId?: string }): void {
        if (isExternalConnectionId(id)) {
            this.updateExternalOverlay(id, { lastUsedAt: new Date().toISOString(), accessToken: authTokens.accessToken, tokenExpiry: authTokens.expiresOn.toISOString() });
            return;
        }
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === id);

        if (!connection) {
            throw new Error("Connection not found");
        }

        const accountChanged = authTokens.msalAccountId !== undefined && authTokens.msalAccountId !== connection.msalAccountId;
        // Update lastUsedAt timestamp
        connection.lastUsedAt = new Date().toISOString();

        // Encrypt tokens before storing
        connection.accessToken = this.encryptionManager.encrypt(authTokens.accessToken);
        connection.refreshToken = authTokens.refreshToken ? this.encryptionManager.encrypt(authTokens.refreshToken) : undefined;
        connection.tokenExpiry = authTokens.expiresOn.toISOString();

        // Store MSAL account ID for silent token acquisition (not encrypted - just an identifier)
        if (authTokens.msalAccountId !== undefined) {
            connection.msalAccountId = authTokens.msalAccountId;
        }

        this.store.set("connections", connections);
        if (accountChanged) this.authenticationChanged(id);
    }

    /**
     * Clear authentication tokens for a connection
     * This is useful when MSAL cache is cleared (e.g., after app restart) and tokens are no longer valid
     */
    clearConnectionTokens(id: string): void {
        if (isExternalConnectionId(id)) {
            this.updateExternalOverlay(id, { accessToken: undefined, tokenExpiry: undefined });
            return;
        }
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === id);

        if (!connection) {
            throw new Error("Connection not found");
        }

        this.clearTokensForConnection(connection);
        this.store.set("connections", connections);
        logInfo(`[ConnectionsManager] Cleared tokens for connection: ${connection.name}`);
        this.authenticationChanged(id, true);
    }

    private clearTokensForConnection(connection: Connection): void {
        connection.accessToken = undefined;
        connection.refreshToken = undefined;
        connection.tokenExpiry = undefined;
        connection.msalAccountId = undefined;
        connection.powerPlatformAccessToken = undefined;
        connection.powerPlatformTokenExpiry = undefined;
        connection.scopesForPowerPlatformAPI = undefined;
    }

    /**
     * Clear authentication tokens for all connections
     * This is useful when MSAL cache is cleared (e.g., after app restart) and tokens are no longer valid
     */
    clearAllConnectionTokens(): void {
        const connections = this.store.get("connections");

        for (const connection of connections) {
            this.clearTokensForConnection(connection);
        }
        for (const [id, overlay] of this.externalOverlays) {
            this.externalOverlays.set(id, { ...overlay, accessToken: undefined, tokenExpiry: undefined });
        }

        this.store.set("connections", connections);
        logInfo(`[ConnectionsManager] Cleared tokens for all connections`);
        for (const connection of connections) this.authenticationChanged(connection.id, true);
    }

    /**
     * Update Power Platform API tokens with encryption (called after Power Platform auth/refresh)
     */
    updatePowerPlatformTokens(id: string, authTokens: { accessToken: string; expiresOn: Date; scopesForPowerPlatformAPI?: string[] }): void {
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === id);

        if (!connection) {
            throw new Error("Connection not found");
        }

        connection.lastUsedAt = new Date().toISOString();
        connection.powerPlatformAccessToken = this.encryptionManager.encrypt(authTokens.accessToken);
        connection.powerPlatformTokenExpiry = authTokens.expiresOn.toISOString();
        connection.scopesForPowerPlatformAPI =
            Array.isArray(authTokens.scopesForPowerPlatformAPI) && authTokens.scopesForPowerPlatformAPI.every((scope) => typeof scope === "string") ? authTokens.scopesForPowerPlatformAPI : undefined;

        this.store.set("connections", connections);
    }

    /**
     * Clear Power Platform API tokens for a connection
     */
    clearPowerPlatformTokens(id: string): void {
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === id);

        if (!connection) {
            throw new Error("Connection not found");
        }

        connection.powerPlatformAccessToken = undefined;
        connection.powerPlatformTokenExpiry = undefined;
        connection.scopesForPowerPlatformAPI = undefined;

        this.store.set("connections", connections);
    }

    /**
     * Check if a connection's Power Platform token is expired
     */
    isPowerPlatformTokenExpired(connectionId: string): boolean {
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === connectionId);

        if (!connection || !connection.powerPlatformTokenExpiry) {
            return false;
        }

        const expiryDate = new Date(connection.powerPlatformTokenExpiry);
        const now = new Date();

        return expiryDate.getTime() <= now.getTime();
    }

    /**
     * Get connection by ID with decrypted sensitive fields
     */
    getConnectionById(id: string): Connection | null {
        if (isExternalConnectionId(id)) {
            return this.getExternalConnectionById(id);
        }
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === id);

        if (!connection) {
            return null;
        }

        // Decrypt sensitive fields
        return normalizeConnection(this.encryptionManager.decryptFields(connection, SENSITIVE_CONNECTION_FIELDS));
    }

    /**
     * Check if a connection's token is expired
     */
    isConnectionTokenExpired(connectionId: string): boolean {
        if (isExternalConnectionId(connectionId)) {
            const external = this.getExternalConnectionById(connectionId);
            return !!external?.tokenExpiry && new Date(external.tokenExpiry).getTime() <= Date.now();
        }
        const connections = this.store.get("connections");
        const connection = connections.find((c) => c.id === connectionId);

        if (!connection || !connection.tokenExpiry) {
            return false;
        }

        const expiryDate = new Date(connection.tokenExpiry);
        const now = new Date();

        return expiryDate.getTime() <= now.getTime();
    }

    /**
     * Export connections as a sanitized JSON object (no secrets/tokens).
     * @param ids Optional array of connection IDs to export. If omitted, all connections are exported.
     * @returns A JSON-serializable export payload.
     */
    exportConnections(ids?: string[]): { version: 1; exportedAt: string; connections: Partial<Connection>[] } {
        const decrypted = this.getLocalConnections();
        const toExport = ids && ids.length > 0 ? decrypted.filter((c) => ids.includes(c.id)) : decrypted;

        const sanitized = toExport.map((conn) => {
            const sanitizedConn = { ...conn } as Partial<Connection>;
            for (const field of EXPORT_EXCLUDED_FIELDS) {
                delete sanitizedConn[field];
            }
            // Never export the hasIncompleteCredentials flag – it is internal state
            delete sanitizedConn.hasIncompleteCredentials;
            return sanitizedConn;
        });

        return {
            version: 1,
            exportedAt: new Date().toISOString(),
            connections: sanitized,
        };
    }

    /**
     * Import connections from a parsed JSON export payload.
     * Validates structure; marks connections with missing required secrets as incomplete.
     * @throws Error if the payload is structurally invalid.
     * @returns Summary of imported and skipped connections.
     */
    importConnections(data: unknown): { imported: number; skipped: number; warnings: string[] } {
        // --- Top-level structure validation ---
        if (!data || typeof data !== "object" || Array.isArray(data)) {
            throw new Error("Invalid import file: expected a JSON object.");
        }

        const payload = data as Record<string, unknown>;

        if (payload.version !== 1) {
            throw new Error(`Unsupported export version: ${String(payload.version)}. Expected version 1.`);
        }

        if (!Array.isArray(payload.connections)) {
            throw new Error("Invalid import file: 'connections' must be an array.");
        }

        if (payload.connections.length === 0) {
            throw new Error("Import file contains no connections.");
        }

        const existingConnections = this.store.get("connections");
        const existingIds = new Set(existingConnections.map((c) => c.id));

        let imported = 0;
        let skipped = 0;
        const warnings: string[] = [];

        for (const raw of payload.connections as unknown[]) {
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
                skipped++;
                warnings.push(`Skipped an entry that is not a valid object.`);
                continue;
            }

            const entry = raw as Record<string, unknown>;
            const connName = typeof entry.name === "string" ? entry.name : "(unknown)";

            // Validate required fields
            const missingRequiredFields: string[] = [];
            for (const field of REQUIRED_IMPORT_FIELDS) {
                if (!entry[field] || typeof entry[field] !== "string") {
                    missingRequiredFields.push(field);
                }
            }

            if (missingRequiredFields.length > 0) {
                skipped++;
                warnings.push(`Skipped "${connName}": missing required fields: ${missingRequiredFields.join(", ")}.`);
                continue;
            }

            if (!VALID_ENVIRONMENTS.has(entry.environment as string)) {
                skipped++;
                warnings.push(`Skipped "${connName}": invalid environment "${String(entry.environment)}". Must be Dev, Test, UAT, or Production.`);
                continue;
            }

            if (!VALID_AUTH_TYPES.has(entry.authenticationType as string)) {
                skipped++;
                warnings.push(`Skipped "${connName}": invalid authenticationType "${String(entry.authenticationType)}".`);
                continue;
            }

            // Determine if credentials are incomplete for this auth type
            const authType = entry.authenticationType as string;
            let hasIncompleteCredentials = false;

            if (authType === "clientSecret") {
                if (!entry.clientSecret || typeof entry.clientSecret !== "string") {
                    hasIncompleteCredentials = true;
                    warnings.push(`Connection "${connName}" imported with warning: missing clientSecret.`);
                }
            } else if (authType === "usernamePassword") {
                if (!entry.password || typeof entry.password !== "string") {
                    hasIncompleteCredentials = true;
                    warnings.push(`Connection "${connName}" imported with warning: missing password.`);
                }
            }

            // Generate a new unique ID if the existing one is already taken
            let newId = typeof entry.id === "string" && entry.id ? entry.id : randomUUID();
            if (existingIds.has(newId)) {
                newId = randomUUID();
            }
            existingIds.add(newId);

            const newConnection: Connection = {
                connectionType: entry.connectionType as Connection["connectionType"],
                id: newId,
                name: entry.name as string,
                url: entry.url as string,
                environment: entry.environment as Connection["environment"],
                authenticationType: entry.authenticationType as Connection["authenticationType"],
                createdAt: typeof entry.createdAt === "string" ? entry.createdAt : new Date().toISOString(),
                clientId: typeof entry.clientId === "string" ? entry.clientId : undefined,
                clientSecret: typeof entry.clientSecret === "string" ? entry.clientSecret : undefined,
                tenantId: typeof entry.tenantId === "string" ? entry.tenantId : undefined,
                username: typeof entry.username === "string" ? entry.username : undefined,
                password: typeof entry.password === "string" ? entry.password : undefined,
                browserType: typeof entry.browserType === "string" ? (entry.browserType as Connection["browserType"]) : undefined,
                browserProfile: typeof entry.browserProfile === "string" ? entry.browserProfile : undefined,
                browserProfileName: typeof entry.browserProfileName === "string" ? entry.browserProfileName : undefined,
                category: typeof entry.category === "string" ? entry.category : undefined,
                environmentColor: typeof entry.environmentColor === "string" ? entry.environmentColor : undefined,
                categoryColor: typeof entry.categoryColor === "string" ? entry.categoryColor : undefined,
                hasIncompleteCredentials,
                enabledForPowerPlatformAPI: typeof entry.enabledForPowerPlatformAPI === "boolean" ? entry.enabledForPowerPlatformAPI : false,
                enabledForAzureAPI: entry.enabledForAzureAPI === true,
                enabledForGraphAPI: entry.enabledForGraphAPI === true,
            };

            // Encrypt sensitive fields and persist
            let encryptedConnection: Connection;
            try {
                encryptedConnection = this.normalizeConnectionForStorage(newConnection);
            } catch (error) {
                skipped++;
                warnings.push(`Skipped "${connName}": ${(error as Error).message}`);
                continue;
            }

            try {
                normalizeConnection(entry as unknown as Connection);
            } catch (error) {
                skipped++;
                warnings.push(`Skipped "${connName}": ${(error as Error).message}`);
                continue;
            }
            existingConnections.push(encryptedConnection);
            imported++;
        }

        if (imported > 0) {
            this.store.set("connections", existingConnections);
            logInfo(`[ConnectionsManager] Imported ${imported} connection(s), skipped ${skipped}.`);
        }

        return { imported, skipped, warnings };
    }
}
