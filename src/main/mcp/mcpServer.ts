import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, CallToolResult, ListToolsRequestSchema, Tool as McpToolDefinition } from "@modelcontextprotocol/sdk/types.js";
import { promises as fs } from "fs";
import { createServer, IncomingMessage, ServerResponse } from "http";
import os from "os";
import path from "path";
import { isDeepStrictEqual } from "util";
import { resolveConnectionRequirements } from "../../common/connectionSlots";
import { assertConnectionCompatible, validateConnectionAssignments } from "../../common/connectionCompatibility";
import { logError, logInfo } from "../../common/logger";
import { Connection, McpClientConfigStatus, McpServerStatus, ToolManifest, ToolMetadata } from "../../common/types";
import { AuthManager } from "../managers/authManager";
import type { AzureApiManager } from "../managers/azureApiManager";
import { ConnectionsManager } from "../managers/connectionsManager";
import { FinanceOperationsManager } from "../managers/financeOperationsManager";
import { DataverseManager } from "../managers/dataverseManager";
import { HeadlessJobRecord, HeadlessToolInvocationManager } from "../managers/headlessToolInvocationManager";
import { PowerPlatformManager } from "../managers/powerplatformManager";
import type { ProxyManager } from "../managers/proxyManager";
import { SettingsManager } from "../managers/settingsManager";
import { ToolRegistryManager } from "../managers/toolRegistryManager";
import { ToolManager } from "../managers/toolsManager";
import { ToolWindowManager } from "../managers/toolWindowManager";
import { logInvocation } from "./agentInvocationLogger";
import { AgentExecutionMode, AgentInvocationMode, AgentTool, getAgentInvokableTools, resolveToolId } from "./agentToolRegistry";
import {
    AUTHENTICATE_CONNECTIONS_NAME,
    AuthenticationRequirement,
    buildConnectionSlots,
    CONNECTION_SELECTION_INSTRUCTIONS,
    ConnectionRequirement,
    createInputRequiredResult,
    describeMissingParameters,
    hasRequirements,
    hasReusableToken,
    InputRequirements,
    LIST_CONNECTIONS_NAME,
    MAX_CONNECTION_NAMES,
    partitionValidationErrors,
    summarizeConnection,
} from "./headlessInputRequirements";
import { invokeHeadlessTool } from "./headlessToolRuntime";

const MCP_AUTH_HEADER = "x-mcp-auth-token";
const MCP_AUTH_HEADER_DISPLAY_NAME = "X-MCP-Auth-Token";
const MCP_INVOCATION_META_KEY = "__pptb";
const DEFAULT_TWO_WAY_TIMEOUT_MS = 120000;
const MCP_SERVER_CONFIG_KEY = "pptb";

type SupportedClient = "claude-desktop" | "vscode";
type SupportedOs = "macos" | "windows" | "linux";

interface McpClientConfigWriteResult {
    client: SupportedClient;
    os: SupportedOs;
    filePath: string;
    serverName: string;
}

interface InvocationMeta {
    mode?: AgentInvocationMode;
    timeoutMs?: number;
    executionMode?: AgentExecutionMode;
    authToken?: string;
    connectionName?: string;
    connectionNames?: Array<string | null>;
}

interface ResolvedHeadlessAuthContext {
    authToken?: string;
    source: "provided-token" | "connection-name" | "none";
    connectionName?: string;
    connectionId?: string;
    connectionUrl?: string;
    connectionIds?: Array<string | null>;
    connectionNames?: Array<string | null>;
    connectionUrls?: Array<string | null>;
    authTokens?: Array<string | null | undefined>;
}

type InvocationLogParams = Parameters<typeof logInvocation>[0] & {
    invocationMode?: "one-way" | "two-way";
    correlationId?: string;
};

function logInvocationWithMeta(params: InvocationLogParams): void {
    // Some TS language-service states may resolve a narrower logInvocation type.
    // Preserve metadata when supported while keeping call-sites type-safe.
    logInvocation(params as Parameters<typeof logInvocation>[0]);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasObjectProperties(schema: unknown): boolean {
    if (!isRecord(schema) || !isRecord(schema.properties)) {
        return false;
    }

    return Object.keys(schema.properties).length > 0;
}

export function parseInvocationMeta(args: Record<string, unknown>): InvocationMeta {
    const raw = args[MCP_INVOCATION_META_KEY];
    if (!isRecord(raw)) {
        return {};
    }

    const mode = raw.mode === "one-way" || raw.mode === "two-way" ? raw.mode : undefined;
    const executionMode = raw.executionMode === "windowed" || raw.executionMode === "headless" ? raw.executionMode : undefined;
    const timeoutMs = typeof raw.timeoutMs === "number" && Number.isFinite(raw.timeoutMs) && raw.timeoutMs > 0 ? Math.floor(raw.timeoutMs) : undefined;
    const authToken = typeof raw.authToken === "string" && raw.authToken.trim().length > 0 ? raw.authToken.trim() : undefined;
    const connectionName = typeof raw.connectionName === "string" && raw.connectionName.trim().length > 0 ? raw.connectionName.trim() : undefined;
    let connectionNames: Array<string | null> | undefined;
    if (raw.connectionNames !== undefined) {
        if (!Array.isArray(raw.connectionNames) || Array.from(raw.connectionNames).some((name) => name !== null && (typeof name !== "string" || !name.trim()))) {
            throw new Error("connectionNames must be an array of non-empty saved connection names (or null placeholders for explicit slots).");
        }
        connectionNames = raw.connectionNames.map((name: string | null) => name?.trim() ?? null);
        if (connectionName && connectionNames[0]?.toLowerCase() !== connectionName.toLowerCase()) {
            throw new Error("connectionName must match connectionNames[0] when both are supplied.");
        }
    }

    return {
        ...(mode ? { mode } : {}),
        ...(executionMode ? { executionMode } : {}),
        ...(timeoutMs ? { timeoutMs } : {}),
        ...(authToken ? { authToken } : {}),
        ...(connectionName ? { connectionName } : {}),
        ...(connectionNames !== undefined ? { connectionNames } : {}),
    };
}

function stripInvocationMeta(args: Record<string, unknown>): Record<string, unknown> {
    const clone = { ...args };
    delete clone[MCP_INVOCATION_META_KEY];
    return clone;
}

class SignInRequiredError extends Error {}

function createInvocationError(text: string): CallToolResult {
    return {
        content: [{ type: "text", text }],
        isError: true,
    };
}

function createStructuredSuccess(payload: Record<string, unknown>): CallToolResult {
    return {
        content: [{ type: "text", text: JSON.stringify(payload) }],
        structuredContent: payload,
        isError: false,
    };
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
    let timeoutHandle: NodeJS.Timeout | undefined;

    const timeoutPromise = new Promise<T>((_, reject) => {
        timeoutHandle = setTimeout(() => {
            timeoutHandle = undefined;
            reject(new Error(timeoutMessage));
        }, timeoutMs);
    });

    return Promise.race([
        promise.then(
            (value) => {
                if (timeoutHandle) {
                    clearTimeout(timeoutHandle);
                }
                return value;
            },
            (error) => {
                if (timeoutHandle) {
                    clearTimeout(timeoutHandle);
                }
                throw error;
            },
        ),
        timeoutPromise,
    ]);
}

function validateAgainstSchema(value: unknown, schema: unknown, path = "$"): string[] {
    if (!isRecord(schema)) {
        return [];
    }

    const errors: string[] = [];
    const schemaType = typeof schema.type === "string" ? schema.type : undefined;

    if (schemaType === "object") {
        if (!isRecord(value)) {
            errors.push(`${path}: expected object`);
            return errors;
        }

        const required = Array.isArray(schema.required) ? schema.required.filter((item): item is string => typeof item === "string") : [];
        for (const requiredKey of required) {
            if (!(requiredKey in value)) {
                errors.push(`${path}.${requiredKey}: required field is missing`);
            }
        }

        if (isRecord(schema.properties)) {
            for (const [key, childSchema] of Object.entries(schema.properties)) {
                if (!(key in value)) {
                    continue;
                }
                errors.push(...validateAgainstSchema(value[key], childSchema, `${path}.${key}`));
            }
        }

        return errors;
    }

    if (schemaType === "array") {
        if (!Array.isArray(value)) {
            errors.push(`${path}: expected array`);
            return errors;
        }
        if (schema.items !== undefined) {
            for (let i = 0; i < value.length; i++) {
                errors.push(...validateAgainstSchema(value[i], schema.items, `${path}[${i}]`));
            }
        }
        return errors;
    }

    if (schemaType === "string" && typeof value !== "string") {
        errors.push(`${path}: expected string`);
    } else if (schemaType === "number" && typeof value !== "number") {
        errors.push(`${path}: expected number`);
    } else if (schemaType === "boolean" && typeof value !== "boolean") {
        errors.push(`${path}: expected boolean`);
    }

    if (Array.isArray(schema.enum) && schema.enum.length > 0 && !schema.enum.includes(value)) {
        errors.push(`${path}: value must be one of [${schema.enum.join(", ")}]`);
    }

    return errors;
}

export class McpServerManager {
    private httpServer: ReturnType<typeof createServer> | null = null;
    private status: McpServerStatus = "stopped";
    private lastError: string | null = null;
    private statusChangeHandler: ((status: McpServerStatus, error?: string) => void) | null = null;
    private port: number;
    private host: string;
    private settingsManager: SettingsManager;
    private toolRegistryManager: ToolRegistryManager;
    private toolManager: ToolManager;
    private toolWindowManager: ToolWindowManager | null = null;
    private connectionsManager: ConnectionsManager | null = null;
    private authManager: AuthManager | null = null;
    private dataverseManager: DataverseManager | null = null;
    private financeOperationsManager: FinanceOperationsManager | null = null;
    private powerPlatformManager: PowerPlatformManager | null = null;
    private azureApiManager: AzureApiManager | null = null;
    private expectedToken: string;
    private agentToolsCache: { tools: AgentTool[] } | null = null;
    private headlessInvocationManager: HeadlessToolInvocationManager;
    private pendingAuthentications = new Map<string, Promise<string>>();

    constructor(port = 7339, host = "127.0.0.1", settingsManager: SettingsManager, toolRegistryManager: ToolRegistryManager, toolManager: ToolManager) {
        this.port = port;
        this.host = host;
        this.settingsManager = settingsManager;
        this.toolRegistryManager = toolRegistryManager;
        this.toolManager = toolManager;
        this.expectedToken = this.settingsManager.getMcpAccessToken();
        this.headlessInvocationManager = new HeadlessToolInvocationManager();

        this.toolRegistryManager.on("tool:installed", () => {
            this.agentToolsCache = null;
            logInfo("[MCP] Agent tool list invalidated: tool installed");
        });

        this.toolRegistryManager.on("tool:uninstalled", () => {
            this.agentToolsCache = null;
            logInfo("[MCP] Agent tool list invalidated: tool uninstalled");
        });

        this.toolManager.on("tool:loaded", () => {
            this.agentToolsCache = null;
            logInfo("[MCP] Agent tool list invalidated: tool loaded");
        });

        this.toolManager.on("tool:unloaded", () => {
            this.agentToolsCache = null;
            logInfo("[MCP] Agent tool list invalidated: tool unloaded");
        });

        this.toolManager.on("tool:update-completed", () => {
            this.agentToolsCache = null;
            logInfo("[MCP] Agent tool list invalidated: tool updated");
        });
    }

    setToolWindowManager(twm: ToolWindowManager): void {
        this.toolWindowManager = twm;
    }

    setConnectionAuthManagers(connectionsManager: ConnectionsManager, authManager: AuthManager, proxyManager?: ProxyManager): void {
        this.connectionsManager = connectionsManager;
        this.authManager = authManager;
        this.dataverseManager = new DataverseManager(connectionsManager, authManager, proxyManager);
        this.powerPlatformManager = new PowerPlatformManager(connectionsManager, authManager, proxyManager);
        this.financeOperationsManager = new FinanceOperationsManager(connectionsManager, authManager);
    }

    setJobChangeHandler(handler: ((jobId: string) => void) | null): void {
        this.headlessInvocationManager.setJobChangeHandler(handler);
    }

    setAzureApiManager(manager: AzureApiManager): void {
        this.azureApiManager = manager;
    }

    setStatusChangeHandler(handler: ((status: McpServerStatus, error?: string) => void) | null): void {
        this.statusChangeHandler = handler;
    }

    isRunning(): boolean {
        return this.httpServer !== null;
    }

    getServerDetails(): {
        address: string;
        authHeaderName: string;
        authHeaderValue: string;
        isRunning: boolean;
        status: McpServerStatus;
        error?: string;
    } {
        return {
            address: `http://${this.host}:${this.port}`,
            authHeaderName: MCP_AUTH_HEADER_DISPLAY_NAME,
            authHeaderValue: this.expectedToken,
            isRunning: this.isRunning(),
            status: this.status,
            ...(this.lastError ? { error: this.lastError } : {}),
        };
    }

    getJobStatus(jobId: string): HeadlessJobRecord | null {
        return this.headlessInvocationManager.getJob(jobId);
    }

    getActiveJobs(): HeadlessJobRecord[] {
        return this.headlessInvocationManager.getActiveJobs();
    }

    clearLogs(): void {
        this.headlessInvocationManager.clearLogs();
    }

    async getClientConfigStatuses(): Promise<McpClientConfigStatus[]> {
        return await Promise.all([this.getClientConfigStatus("claude-desktop"), this.getClientConfigStatus("vscode")]);
    }

    async configureClient(client: SupportedClient): Promise<McpClientConfigWriteResult> {
        const resolvedOs = this.resolveHostOS();
        const filePath = this.getClientConfigPath(client, resolvedOs);
        const expectedEntry = this.getExpectedClientConfig(client);

        const root = await this.readJsonObject(filePath);
        if (!this.isRunning()) {
            try {
                await this.start();
            } catch (error) {
                throw new Error("Unable to start the PPTB MCP server. Check the server status and try again.", { cause: error });
            }
        }
        if (client === "claude-desktop") {
            const mcpServers = isRecord(root.mcpServers) ? root.mcpServers : {};
            mcpServers[MCP_SERVER_CONFIG_KEY] = expectedEntry;
            root.mcpServers = mcpServers;
        } else {
            const servers = isRecord(root.servers) ? root.servers : {};
            servers[MCP_SERVER_CONFIG_KEY] = expectedEntry;
            root.servers = servers;
        }

        await fs.mkdir(path.dirname(filePath), { recursive: true });
        await fs.writeFile(filePath, `${JSON.stringify(root, null, 4)}\n`, "utf-8");

        logInfo("[MCP] Updated client configuration", {
            client,
            os: resolvedOs,
            filePath,
            serverName: MCP_SERVER_CONFIG_KEY,
        });

        return {
            client,
            os: resolvedOs,
            filePath,
            serverName: MCP_SERVER_CONFIG_KEY,
        };
    }

    async disconnectClient(client: SupportedClient): Promise<McpClientConfigWriteResult> {
        const resolvedOs = this.resolveHostOS();
        const filePath = this.getClientConfigPath(client, resolvedOs);
        const root = await this.readJsonObject(filePath);
        const serverCollection = client === "claude-desktop" ? root.mcpServers : root.servers;

        if (isRecord(serverCollection) && Object.prototype.hasOwnProperty.call(serverCollection, MCP_SERVER_CONFIG_KEY)) {
            delete serverCollection[MCP_SERVER_CONFIG_KEY];
            await fs.writeFile(filePath, `${JSON.stringify(root, null, 4)}\n`, "utf-8");
            logInfo("[MCP] Removed client configuration", { client, filePath, serverName: MCP_SERVER_CONFIG_KEY });
        }

        return { client, os: resolvedOs, filePath, serverName: MCP_SERVER_CONFIG_KEY };
    }

    private async getClientConfigStatus(client: SupportedClient): Promise<McpClientConfigStatus> {
        const filePath = this.getClientConfigPath(client, this.resolveHostOS());

        try {
            const root = await this.readJsonObject(filePath);
            const serverCollection = client === "claude-desktop" ? root.mcpServers : root.servers;
            if (!isRecord(serverCollection) || !(MCP_SERVER_CONFIG_KEY in serverCollection)) {
                return { client, status: "not-configured", filePath };
            }

            const actualEntry = serverCollection[MCP_SERVER_CONFIG_KEY];
            const expectedEntry = this.getExpectedClientConfig(client);
            return {
                client,
                status: isDeepStrictEqual(actualEntry, expectedEntry) ? "connected" : "invalid",
                filePath,
            };
        } catch {
            return { client, status: "invalid", filePath };
        }
    }

    private getExpectedClientConfig(client: SupportedClient): Record<string, unknown> {
        const serverDetails = this.getServerDetails();
        if (client === "claude-desktop") {
            return {
                command: "npx",
                args: ["-y", "mcp-remote", `${serverDetails.address}/mcp`, "--header", `${MCP_AUTH_HEADER_DISPLAY_NAME}: ${serverDetails.authHeaderValue}`],
            };
        }

        return {
            type: "http",
            url: `${serverDetails.address}/mcp`,
            headers: {
                [MCP_AUTH_HEADER_DISPLAY_NAME]: serverDetails.authHeaderValue,
            },
        };
    }

    private resolveHostOS(): SupportedOs {
        switch (process.platform) {
            case "darwin":
                return "macos";
            case "win32":
                return "windows";
            default:
                return "linux";
        }
    }

    private getClientConfigPath(client: SupportedClient, hostOs: SupportedOs): string {
        const homeDir = os.homedir();
        if (client === "claude-desktop") {
            if (hostOs === "macos") {
                return path.join(homeDir, "Library", "Application Support", "Claude", "claude_desktop_config.json");
            }
            if (hostOs === "windows") {
                const appDataDir = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
                return path.join(appDataDir, "Claude", "claude_desktop_config.json");
            }
            return path.join(homeDir, ".config", "Claude", "claude_desktop_config.json");
        }

        if (hostOs === "macos") {
            return path.join(homeDir, "Library", "Application Support", "Code", "User", "mcp.json");
        }
        if (hostOs === "windows") {
            const appDataDir = process.env.APPDATA || path.join(homeDir, "AppData", "Roaming");
            return path.join(appDataDir, "Code", "User", "mcp.json");
        }
        return path.join(homeDir, ".config", "Code", "User", "mcp.json");
    }

    private async readJsonObject(filePath: string): Promise<Record<string, unknown>> {
        try {
            const raw = await fs.readFile(filePath, "utf-8");
            const parsed: unknown = JSON.parse(raw);
            if (!isRecord(parsed)) {
                throw new Error(`Expected JSON object at root in '${filePath}'`);
            }
            return parsed;
        } catch (error) {
            const nodeError = error as NodeJS.ErrnoException;
            if (nodeError.code === "ENOENT") {
                return {};
            }
            throw error;
        }
    }

    private async getAgentTools(): Promise<AgentTool[]> {
        if (this.agentToolsCache === null) {
            this.agentToolsCache = {
                tools: await getAgentInvokableTools(this.toolRegistryManager, {
                    toolManager: this.toolManager,
                }),
            };
        }
        return this.agentToolsCache.tools;
    }

    private resolveExecutionManifest(toolId: string): ToolManifest | null {
        const installedManifest = this.toolRegistryManager.getInstalledManifestSync(toolId);
        if (installedManifest) {
            return installedManifest;
        }

        const loadedTool = this.toolManager.getTool(toolId);
        if (!loadedTool?.localPath) {
            return null;
        }

        return {
            id: loadedTool.id,
            name: loadedTool.name,
            version: loadedTool.version,
            description: loadedTool.description,
            installPath: loadedTool.localPath,
            installedAt: new Date().toISOString(),
            source: "local",
            authors: loadedTool.authors,
            icon: loadedTool.icon,
            cspExceptions: loadedTool.cspExceptions,
            categories: loadedTool.categories,
            license: loadedTool.license,
            downloads: loadedTool.downloads,
            rating: loadedTool.rating,
            mau: loadedTool.mau,
            readmeUrl: loadedTool.readmeUrl,
            features: loadedTool.features,
            status: loadedTool.status,
            repository: loadedTool.repository,
            website: loadedTool.website,
            minAPI: loadedTool.minAPI,
            mcpHeadlessEnabled: loadedTool.mcpHeadlessEnabled,
            capabilities: loadedTool.capabilities,
            marketplaceSourceId: loadedTool.marketplaceSourceId,
            marketplaceSourceLabel: loadedTool.marketplaceSourceLabel,
            marketplaceSourceType: loadedTool.marketplaceSourceType,
        };
    }

    private inferMode(tool: AgentTool, payload: Record<string, unknown>, requestedMode: AgentInvocationMode | undefined): AgentInvocationMode {
        if (requestedMode && tool.invocationModes.includes(requestedMode)) {
            return requestedMode;
        }

        if (requestedMode && !tool.invocationModes.includes(requestedMode)) {
            throw new Error(`Requested mode '${requestedMode}' is not supported. Supported modes: ${tool.invocationModes.join(", ")}`);
        }

        if (tool.outputSchema.type !== "object" || !isRecord(tool.outputSchema.properties) || Object.keys(tool.outputSchema.properties).length === 0) {
            if (tool.invocationModes.includes("one-way")) {
                return "one-way";
            }
        }

        if (tool.invocationModes.includes(tool.defaultInvocationMode)) {
            return tool.defaultInvocationMode;
        }

        return tool.invocationModes[0] ?? "two-way";
    }

    private inferExecutionMode(tool: AgentTool, requestedExecutionMode: AgentExecutionMode | undefined): AgentExecutionMode {
        if (requestedExecutionMode && tool.executionModes.includes(requestedExecutionMode)) {
            return requestedExecutionMode;
        }

        if (requestedExecutionMode && !tool.executionModes.includes(requestedExecutionMode)) {
            throw new Error(`Requested execution mode '${requestedExecutionMode}' is not supported. Supported execution modes: ${tool.executionModes.join(", ")}`);
        }

        // Headless is the primary execution mode; windowed is only a backup when headless is unsupported.
        if (tool.executionModes.includes("headless")) {
            return "headless";
        }

        return tool.executionModes[0] ?? "windowed";
    }

    private async waitForHeadlessJobCompletion(jobId: string, timeoutMs: number): Promise<HeadlessJobRecord> {
        const deadlineMs = Date.now() + timeoutMs;

        while (Date.now() <= deadlineMs) {
            const job = this.headlessInvocationManager.getJob(jobId);
            if (!job) {
                throw new Error(`Headless job '${jobId}' not found while waiting for completion.`);
            }

            if (job.status === "completed" || job.status === "failed") {
                return job;
            }

            await new Promise<void>((resolve) => {
                setTimeout(resolve, 200);
            });
        }

        throw new Error(`Timed out waiting for headless job '${jobId}' completion after ${timeoutMs} ms.`);
    }

    private matchSavedConnections(names: Array<string | null>): { connections: Array<Connection | null>; unknownNames: string[] } {
        if (names.length > 0 && !this.connectionsManager) {
            throw new Error("Connection manager is not configured for named connections.");
        }
        const savedConnections = this.connectionsManager?.getConnections() ?? [];
        const unknownNames: string[] = [];
        const connections = names.map((name) => {
            if (name === null) return null;
            const matches = savedConnections.filter((connection) => connection.name.trim().toLowerCase() === name.trim().toLowerCase());
            if (matches.length > 1) throw new Error(`Multiple connections found with name '${name}'. Please make names unique.`);
            if (matches.length === 0) {
                unknownNames.push(name);
                return null;
            }
            return matches[0];
        });
        return { connections, unknownNames };
    }

    private async tryAcquireTokenSilently(connection: Connection): Promise<{ accessToken: string; refreshToken?: string; expiresOn: Date; msalAccountId?: string } | null> {
        if (!this.authManager) {
            return null;
        }
        if (connection.msalAccountId) {
            try {
                const silent = await this.authManager.acquireTokenSilently(connection);
                return { accessToken: silent.accessToken, expiresOn: silent.expiresOn, msalAccountId: connection.msalAccountId };
            } catch (error) {
                logInfo(`[MCP] Silent token acquisition failed for connection '${connection.name}': ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (connection.refreshToken) {
            try {
                return await this.authManager.refreshAccessToken(connection, connection.refreshToken);
            } catch (error) {
                logInfo(`[MCP] Token refresh failed for connection '${connection.name}': ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        return null;
    }

    /**
     * Returns an access token for a saved connection. Cached and silent paths are always attempted first.
     * Browser-based sign-in is only started when `allowInteractive` is true (agent-requested authentication);
     * otherwise a SignInRequiredError is thrown so the caller can ask the agent to authenticate explicitly.
     */
    private acquireConnectionToken(connection: Connection, allowInteractive: boolean): Promise<string> {
        if (hasReusableToken(connection)) {
            return Promise.resolve(connection.accessToken as string);
        }
        const pending = this.pendingAuthentications.get(connection.id);
        if (pending) {
            return pending;
        }
        const attempt = this.acquireConnectionTokenUncached(connection, allowInteractive).finally(() => {
            this.pendingAuthentications.delete(connection.id);
        });
        this.pendingAuthentications.set(connection.id, attempt);
        return attempt;
    }

    private async acquireConnectionTokenUncached(connection: Connection, allowInteractive: boolean): Promise<string> {
        if (!this.connectionsManager || !this.authManager) {
            throw new Error("Connection/auth managers are not configured for connectionName-based authentication.");
        }
        if (connection.hasIncompleteCredentials) {
            throw new Error(`Connection '${connection.name}' is missing credentials. Complete it in the PPTB app before using it.`);
        }

        let authResult: { accessToken: string; refreshToken?: string; expiresOn: Date; msalAccountId?: string } | null;

        switch (connection.authenticationType) {
            case "clientSecret":
                authResult = await this.authManager.authenticateClientSecret(connection);
                break;
            case "usernamePassword":
                authResult = (await this.tryAcquireTokenSilently(connection)) ?? (await this.authManager.authenticateUsernamePassword(connection));
                break;
            case "interactive":
                authResult = await this.tryAcquireTokenSilently(connection);
                if (!authResult) {
                    if (!allowInteractive) {
                        throw new SignInRequiredError(
                            `Connection '${connection.name}' requires interactive sign-in. Call ${AUTHENTICATE_CONNECTIONS_NAME} for it after the user confirms, then retry.`,
                        );
                    }
                    authResult = await this.authManager.authenticateInteractive(connection);
                }
                break;
            case "connectionString":
                throw new Error(`Connection '${connection.name}' uses unsupported authenticationType 'connectionString' for headless token acquisition.`);
            case "external": {
                // Extension providers may need user input (sign-in, justification), so only refresh previously opened connections silently
                if (!connection.accessToken && !allowInteractive) {
                    throw new SignInRequiredError(
                        `Connection '${connection.name}' is provided by ${connection.providerName ?? "an extension"} and requires sign-in. Call ${AUTHENTICATE_CONNECTIONS_NAME} for it after the user confirms, then retry.`,
                    );
                }
                const external = await this.connectionsManager.authenticateExternalConnection(connection.id, connection.accessToken ? "refresh" : "connect");
                return external.accessToken;
            }
            default:
                throw new Error(`Unsupported authentication type for connection '${connection.name}'.`);
        }

        this.connectionsManager.updateConnectionTokens(connection.id, {
            accessToken: authResult.accessToken,
            refreshToken: authResult.refreshToken,
            expiresOn: authResult.expiresOn,
            msalAccountId: authResult.msalAccountId,
        });

        return authResult.accessToken;
    }

    private assertConnectionCount(names: Array<string | null>, range: { min: number; max: number }, toolName: string): void {
        if (names.length > range.max) {
            throw new Error(range.max === 0 ? `Tool '${toolName}' does not accept connections.` : `Tool '${toolName}' accepts at most ${range.max} connections; received ${names.length}.`);
        }
    }

    private connectionNamesSchema(manifest: ToolMetadata | null) {
        const requirements = resolveConnectionRequirements(manifest?.features);
        return {
            type: "array",
            items: { type: requirements.explicit ? ["string", "null"] : "string" },
            maxItems: requirements.explicit ? requirements.max : 10,
            description: (requirements.explicit
                ? `Saved PPTB connection names in declared slot order. Use null for unassigned optional slots; never reorder or compact indexes. ${requirements.slots
                      .map((slot, index) => `${index}: ${slot.label} (${slot.connectionTypes.join(" or ")}; ${slot.required ? "required" : "optional"})`)
                      .join(". ")}`
                : "Saved PPTB connection names in slot order: index 0 is primary, index 1 secondary, and later indexes address additional slots.") +
                " " + CONNECTION_SELECTION_INSTRUCTIONS,
        };
    }

    private async resolveInvocationConnections(invocationMeta: InvocationMeta, manifest: ToolMetadata, headless: boolean): Promise<ResolvedHeadlessAuthContext> {
        const names = invocationMeta.connectionNames ?? (invocationMeta.connectionName ? [invocationMeta.connectionName] : []);
        const range = resolveConnectionRequirements(manifest.features);
        if (names.length > range.max) {
            throw new Error(range.max === 0 ? `Tool '${manifest.name}' does not accept connections.` : `Tool '${manifest.name}' accepts at most ${range.max} connections; received ${names.length}.`);
        }
        if (!range.explicit && names.some((name) => name === null)) {
            throw new Error("connectionNames must be an array of non-empty saved connection names for integer, range and legacy tools.");
        }
        // Preserve callback-only token support; typed slots always need saved identity.
        if (!range.explicit && headless && invocationMeta.authToken && !names.length && range.max > 0 && range.min <= 1) {
            return { authToken: invocationMeta.authToken, source: "provided-token" };
        }
        if (!range.explicit && headless && names.length < range.min) {
            throw new Error(`Tool '${manifest.name}' requires at least ${range.min} named connections; received ${names.length}. Supply connectionNames in slot order.`);
        }
        if (names.some((name) => name !== null) && !this.connectionsManager) throw new Error("Connection manager is not configured for named connections.");
        const savedConnections = this.connectionsManager?.getConnections() ?? [];
        const connections = names.map((name) => {
            if (name === null) return null;
            const matches = savedConnections.filter((connection) => connection.name.trim().toLowerCase() === name.trim().toLowerCase());
            if (matches.length === 0) throw new Error(`No saved connection found with name '${name}'.`);
            if (matches.length > 1) throw new Error(`Multiple connections found with name '${name}'. Please make names unique.`);
            if (!range.explicit) assertConnectionCompatible(matches[0], manifest.features);
            return matches[0];
        });
        if (range.explicit) {
            const ids = validateConnectionAssignments(
                connections.map((connection) => connection?.id ?? null),
                manifest.features,
                (id) => savedConnections.find((connection) => connection.id === id),
                headless,
            );
            connections.length = ids.length;
            for (let index = 0; index < ids.length; index++) connections[index] ??= null;
        }
        const authTokens: Array<string | null | undefined> = [];
        if (headless) {
            for (const [index, connection] of connections.entries()) {
                if (!connection) {
                    authTokens.push(null);
                    continue;
                }
                const token = await this.acquireConnectionToken(connection, false);
                authTokens.push(index === 0 && invocationMeta.authToken ? invocationMeta.authToken : token);
            }
        }
        return this.buildResolvedContext(invocationMeta, connections, authTokens);
    }

    private buildResolvedContext(invocationMeta: InvocationMeta, connections: Array<Connection | null>, authTokens: Array<string | null | undefined>): ResolvedHeadlessAuthContext {
        return {
            source: invocationMeta.authToken ? "provided-token" : connections.some(Boolean) ? "connection-name" : "none",
            connectionId: connections[0]?.id,
            connectionName: connections[0]?.name,
            connectionUrl: connections[0]?.url,
            authToken: invocationMeta.authToken ?? authTokens[0] ?? undefined,
            connectionIds: connections.map((connection) => connection?.id ?? null),
            connectionNames: connections.map((connection) => connection?.name ?? null),
            connectionUrls: connections.map((connection) => connection?.url ?? null),
            authTokens,
        };
    }

    /**
     * Resolves connections for a headless call without ever prompting the user. Missing/unknown connections and
     * connections that need a browser sign-in are reported as requirements for the agent instead of failing.
     * Hard errors (too many names, ambiguous names) are still thrown.
     */
    private async planHeadlessConnections(
        invocationMeta: InvocationMeta,
        manifest: ToolMetadata,
    ): Promise<{ context?: ResolvedHeadlessAuthContext; connections?: ConnectionRequirement; authentication?: AuthenticationRequirement; messages: string[] }> {
        const names = invocationMeta.connectionNames ?? (invocationMeta.connectionName ? [invocationMeta.connectionName] : []);
        const range = resolveConnectionRequirements(manifest.features);
        this.assertConnectionCount(names, range, manifest.name);
        if (!range.explicit && names.some((name) => name === null)) throw new Error("connectionNames must be an array of non-empty saved connection names for integer, range and legacy tools.");
        if (!range.explicit && invocationMeta.authToken && !names.length && range.max > 0 && range.min <= 1)
            return { context: { authToken: invocationMeta.authToken, source: "provided-token" }, messages: [] };
        if (range.min > 0 && !this.connectionsManager) {
            throw new Error("Connection manager is not configured for named connections.");
        }

        const { connections: matched, unknownNames } = this.matchSavedConnections(names);
        const saved = this.connectionsManager?.getConnections() ?? [];
        if (range.explicit) {
            validateConnectionAssignments(
                matched.map((connection) => connection?.id ?? null),
                manifest.features,
                (id) => saved.find((connection) => connection.id === id),
                false,
            );
            while (matched.length < range.max) matched.push(null);
        } else {
            for (const connection of matched) if (connection) assertConnectionCompatible(connection, manifest.features);
        }
        const missingRequired = range.slots.some((slot, index) => slot.required && !matched[index]);
        const messages: string[] = unknownNames.map((name) => `No saved connection found with name '${name}'.`);
        if (range.explicit && missingRequired) {
            for (const [index, slot] of range.slots.entries()) if (slot.required && !matched[index]) messages.push(`Connection slot ${index + 1} (${slot.label}) is required.`);
        } else if (missingRequired) {
            messages.push(`Tool '${manifest.name}' requires at least ${range.min} named connections; received ${names.length}.`);
        }

        let connectionRequirement: ConnectionRequirement | undefined;
        if (unknownNames.length > 0 || missingRequired) {
            const savedConnections = this.connectionsManager?.getConnections() ?? [];
            const now = Date.now();
            connectionRequirement = {
                minConnections: range.min,
                maxConnections: range.max,
                slots: buildConnectionSlots(range, names),
                providedConnectionNames: names,
                unknownConnectionNames: unknownNames,
                availableConnections: savedConnections.map((connection) => summarizeConnection(connection, now)),
            };
            if (savedConnections.length === 0) {
                messages.push("No saved connections exist in PPTB. Ask the user to add a connection in the Power Platform ToolBox app first.");
            }
        }

        const authTokens: Array<string | null | undefined> = [];
        const needsSignIn: AuthenticationRequirement["connections"] = [];
        for (const [index, connection] of matched.entries()) {
            if (!connection) {
                authTokens.push(range.explicit ? null : undefined);
                continue;
            }
            try {
                const token = await this.acquireConnectionToken(connection, false);
                authTokens.push(index === 0 && invocationMeta.authToken ? invocationMeta.authToken : token);
            } catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                if (!(error instanceof SignInRequiredError)) {
                    logInfo(`[MCP] Headless token acquisition failed for connection '${connection.name}': ${reason}`);
                }
                needsSignIn.push({ name: connection.name, environment: connection.environment, authenticationType: connection.authenticationType, reason });
                messages.push(reason);
                authTokens.push(undefined);
            }
        }

        const authentication = needsSignIn.length > 0 ? { connections: needsSignIn } : undefined;
        if (connectionRequirement || authentication) {
            return { connections: connectionRequirement, authentication, messages };
        }

        return { context: this.buildResolvedContext(invocationMeta, matched as Connection[], authTokens), messages };
    }

    private async resolveHeadlessAuthContext(invocationMeta: InvocationMeta, allowInteractive = true): Promise<ResolvedHeadlessAuthContext> {
        if (invocationMeta.authToken) {
            return {
                authToken: invocationMeta.authToken,
                source: "provided-token",
            };
        }

        if (!invocationMeta.connectionName) {
            return {
                source: "none",
            };
        }

        if (!this.connectionsManager || !this.authManager) {
            throw new Error("Connection/auth managers are not configured for connectionName-based authentication.");
        }

        const { connections, unknownNames } = this.matchSavedConnections([invocationMeta.connectionName]);
        if (unknownNames.length > 0) {
            throw new Error(`No saved connection found with name '${invocationMeta.connectionName}'.`);
        }

        const connection = connections[0] as Connection;
        const authToken = await this.acquireConnectionToken(connection, allowInteractive);

        return {
            authToken,
            source: "connection-name",
            connectionName: connection.name,
            connectionId: connection.id,
            connectionUrl: connection.url,
        };
    }

    private getBuiltInToolDefinitions(): McpToolDefinition[] {
        return [
            {
                name: LIST_CONNECTIONS_NAME,
                title: "List PPTB connections",
                description:
                    "Lists saved Power Platform ToolBox connections with name, environment type (Dev/Test/UAT/Production), URL, authentication type, and authStatus. " +
                    "Never returns IDs, secrets, or tokens. " +
                    CONNECTION_SELECTION_INSTRUCTIONS,
                inputSchema: {
                    type: "object",
                    properties: {
                        environment: { type: "string", enum: ["Dev", "Test", "UAT", "Production"], description: "Optional environment type filter." },
                    },
                },
                outputSchema: {
                    type: "object",
                    properties: {
                        connections: { type: "array", items: { type: "object" } },
                        nextSteps: { type: "array", items: { type: "string" } },
                    },
                    required: ["connections", "nextSteps"],
                },
                annotations: { readOnlyHint: true, openWorldHint: false },
            },
            {
                name: AUTHENTICATE_CONNECTIONS_NAME,
                title: "Authenticate PPTB connections",
                description:
                    "Signs in to saved PPTB connections so headless tools can use them. Cached, silent, client-secret, and username/password authentication are tried first; " +
                    "interactive connections open a browser sign-in on the user's machine. Call it only after showing the connection picker in the agent chat and receiving the user's explicit selection. " +
                    'Authenticate only that selection; skip connections whose authStatus is "signed-in". Never authenticate other connections to search for a record. Returns per-connection status, never tokens. ' +
                    `If this call times out while the user signs in, call ${LIST_CONNECTIONS_NAME} to confirm authStatus before retrying.`,
                inputSchema: {
                    type: "object",
                    properties: {
                        connectionNames: {
                            type: "array",
                            items: { type: "string" },
                            minItems: 1,
                            maxItems: MAX_CONNECTION_NAMES,
                            description: 'Only names explicitly picked by the user in the connection picker whose authStatus is not "signed-in". Never infer names from authentication status.',
                        },
                    },
                    required: ["connectionNames"],
                },
                outputSchema: {
                    type: "object",
                    properties: {
                        allAuthenticated: { type: "boolean" },
                        results: { type: "array", items: { type: "object" } },
                    },
                    required: ["allAuthenticated", "results"],
                },
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
            },
        ];
    }

    private handleListConnections(args: Record<string, unknown>): CallToolResult {
        const environment = typeof args.environment === "string" ? args.environment.trim().toLowerCase() : undefined;
        const now = Date.now();
        const connections = (this.connectionsManager?.getConnections() ?? [])
            .filter((connection) => !environment || connection.environment.toLowerCase() === environment)
            .map((connection) => summarizeConnection(connection, now));
        return createStructuredSuccess({ connections, nextSteps: [CONNECTION_SELECTION_INSTRUCTIONS] });
    }

    private async handleAuthenticateConnections(args: Record<string, unknown>, reportProgress: (progress: number, total: number, message: string) => Promise<void>): Promise<CallToolResult> {
        const rawNames = args.connectionNames;
        if (!Array.isArray(rawNames) || rawNames.length === 0 || rawNames.some((name) => typeof name !== "string" || !name.trim())) {
            return createInvocationError("connectionNames must be a non-empty array of saved connection names.");
        }
        if (rawNames.length > MAX_CONNECTION_NAMES) {
            return createInvocationError(`At most ${MAX_CONNECTION_NAMES} connections can be authenticated per call.`);
        }
        if (!this.connectionsManager || !this.authManager) {
            return createInvocationError("Connection/auth managers are not configured.");
        }

        const names = [...new Map((rawNames as string[]).map((name) => [name.trim().toLowerCase(), name.trim()])).values()];
        const results: Array<Record<string, unknown>> = [];

        for (const [index, name] of names.entries()) {
            await reportProgress(index, names.length, `Authenticating '${name}'`);
            let connection: Connection | null;
            try {
                connection = this.matchSavedConnections([name]).connections[0];
            } catch (error) {
                results.push({ name, status: "failed", error: error instanceof Error ? error.message : String(error) });
                continue;
            }
            if (!connection) {
                results.push({ name, status: "not-found", error: `No saved connection found with name '${name}'.` });
                continue;
            }

            const summary = { name: connection.name, environment: connection.environment, authenticationType: connection.authenticationType };
            try {
                await this.acquireConnectionToken(connection, true);
                results.push({ ...summary, status: "authenticated" });
                logInfo(`[MCP] Agent-requested authentication succeeded for connection '${connection.name}'`);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                results.push({ ...summary, status: "failed", error: message });
                logInfo(`[MCP] Agent-requested authentication failed for connection '${connection.name}': ${message}`);
            }
        }
        await reportProgress(names.length, names.length, "Authentication finished");

        const allAuthenticated = results.every((result) => result.status === "authenticated");
        const payload = { allAuthenticated, results };
        return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            isError: !allAuthenticated,
        };
    }

    async start(): Promise<void> {
        if (this.httpServer) {
            logInfo("[MCP] Server already started");
            return;
        }

        this.lastError = null;
        this.notifyStatusChange("starting");
        const server = createServer(this.handleRequest.bind(this));
        this.httpServer = server;

        await new Promise<void>((resolve, reject) => {
            let hasStarted = false;
            server.on("error", (error) => {
                const message = error instanceof Error ? error.message : String(error);
                if (this.httpServer === server) {
                    this.httpServer = null;
                }
                logError(error instanceof Error ? error : new Error(message));
                this.notifyStatusChange("error", message);

                if (!hasStarted) {
                    reject(error);
                }
            });

            server.listen(this.port, this.host, () => {
                hasStarted = true;
                logInfo(`[MCP] Server listening on http://${this.host}:${this.port}`);
                this.notifyStatusChange("running");
                resolve();
            });
        });
    }

    async stop(): Promise<void> {
        const server = this.httpServer;
        if (!server) {
            return;
        }

        await new Promise<void>((resolve, reject) => {
            server.close((error) => {
                if (error) {
                    const message = error.message;
                    logError(error);
                    this.notifyStatusChange("error", message);
                    reject(error);
                    return;
                }

                if (this.httpServer === server) {
                    this.httpServer = null;
                }
                this.notifyStatusChange("stopped");
                resolve();
            });
        });
        this.headlessInvocationManager.dispose();
        logInfo("[MCP] Server stopped");
    }

    private notifyStatusChange(status: McpServerStatus, error?: string): void {
        this.status = status;
        this.lastError = status === "error" ? (error ?? "MCP server failed.") : null;
        this.statusChangeHandler?.(status, error);
    }

    private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
        const providedToken = req.headers[MCP_AUTH_HEADER] as string | undefined;

        if (!providedToken || providedToken !== this.expectedToken) {
            logInfo("[MCP] Authentication failed: missing or invalid token");
            res.writeHead(401, { "Content-Type": "application/json" });
            res.end(JSON.stringify({ error: "Unauthorized: valid MCP access token required" }));
            return;
        }

        if (req.method === "GET" && req.url) {
            const statusPathMatch = req.url.match(/^\/mcp\/jobs\/([a-zA-Z0-9-]+)(?:\/status)?$/);
            if (statusPathMatch?.[1]) {
                const jobId = statusPathMatch[1];
                const job = this.headlessInvocationManager.getJob(jobId);

                if (!job) {
                    res.writeHead(404, { "Content-Type": "application/json" });
                    res.end(JSON.stringify({ error: "Job not found" }));
                    return;
                }

                res.writeHead(200, { "Content-Type": "application/json" });
                res.end(
                    JSON.stringify({
                        ...job,
                        statusUrl: `/mcp/jobs/${jobId}/status`,
                    }),
                );
                return;
            }
        }

        const server = new McpServer({ name: "pptb-mcp", version: "1.0.0" }, { capabilities: { tools: {} }, instructions: CONNECTION_SELECTION_INSTRUCTIONS });
        const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });

        const agentTools = await this.getAgentTools();

        server.server.registerCapabilities({ tools: { listChanged: true } });
        server.server.setRequestHandler(ListToolsRequestSchema, () => ({
            tools: [
                ...this.getBuiltInToolDefinitions(),
                ...agentTools.map((tool) => {
                    const manifest = this.resolveExecutionManifest(tool.toolId);
                    const range = manifest ? resolveConnectionRequirements(manifest.features) : null;
                    const connectionHint = range ? `; connections: ${range.min === range.max ? range.min : `${range.min}-${range.max}`}` : "";
                    const hasWindowedBackup = tool.executionModes.includes("headless") && tool.executionModes.includes("windowed");
                    return {
                        name: tool.displayName,
                        title: tool.displayName,
                        description: `${tool.description} [modes: ${tool.invocationModes.join(", ")}; default: ${tool.defaultInvocationMode}; executionModes: ${tool.executionModes.join(", ")}; defaultExecutionMode: ${tool.defaultExecutionMode}${connectionHint}; returnsData: ${hasObjectProperties(tool.outputSchema) ? "yes" : "no"}]${range && range.max > 0 ? ` ${CONNECTION_SELECTION_INSTRUCTIONS}` : ""}`,
                        inputSchema: {
                            ...tool.inputSchema,
                            properties: {
                                ...(isRecord(tool.inputSchema.properties) ? tool.inputSchema.properties : {}),
                                [MCP_INVOCATION_META_KEY]: {
                                    type: "object",
                                    description: "Optional invocation metadata for MCP callers.",
                                    properties: {
                                        mode: {
                                            type: "string",
                                            enum: tool.invocationModes,
                                            description: `Invocation mode. Defaults to '${tool.defaultInvocationMode}' when omitted.`,
                                        },
                                        executionMode: {
                                            type: "string",
                                            enum: tool.executionModes,
                                            description: `Execution mode. Defaults to '${tool.defaultExecutionMode}' when omitted.${hasWindowedBackup ? " Use 'windowed' only as a backup: it opens the tool UI in PPTB for the user." : ""}`,
                                        },
                                        timeoutMs: {
                                            type: "number",
                                            description: "Optional timeout override in milliseconds for this call.",
                                        },
                                        authToken: {
                                            type: "string",
                                            description: "Optional caller-provided auth token for headless execution.",
                                        },
                                        connectionName: {
                                            type: "string",
                                            description:
                                                "Legacy alias for connectionNames[0]. Only use a name explicitly picked by the user in the agent chat. Must match the first name when both are supplied.",
                                        },
                                        connectionNames: this.connectionNamesSchema(manifest),
                                    },
                                },
                            },
                        },
                        outputSchema: tool.outputSchema,
                    };
                }),
            ],
        }));

        server.server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
            const toolArgs = isRecord(request.params.arguments) ? request.params.arguments : {};

            if (request.params.name === LIST_CONNECTIONS_NAME) {
                return this.handleListConnections(toolArgs);
            }
            if (request.params.name === AUTHENTICATE_CONNECTIONS_NAME) {
                const progressToken = request.params._meta?.progressToken;
                return await this.handleAuthenticateConnections(toolArgs, async (progress, total, message) => {
                    if (progressToken === undefined) {
                        return;
                    }
                    try {
                        await extra.sendNotification({ method: "notifications/progress", params: { progressToken, progress, total, message } });
                    } catch {
                        // Progress is best-effort; authentication continues regardless.
                    }
                });
            }

            const toolIdFromName = resolveToolId(request.params.name);
            let invocationMeta: InvocationMeta;
            try {
                invocationMeta = parseInvocationMeta(toolArgs);
            } catch (error) {
                return createInvocationError(error instanceof Error ? error.message : String(error));
            }
            const prefillData = stripInvocationMeta(toolArgs);

            const agentTools = await this.getAgentTools();
            const matchedTool = agentTools.find((tool) => tool.toolId === toolIdFromName);

            if (!matchedTool || !toolIdFromName) {
                logInvocationWithMeta({
                    toolId: `unknown:${request.params.name}`,
                    toolName: request.params.name,
                    connectionId: null,
                    prefillData,
                    outcome: "rejected",
                    error: "Tool not found or not agent-invokable",
                });
                return createInvocationError(`Tool not found or not agent-invokable: ${request.params.name}`);
            }

            const toolId = matchedTool.toolId;
            const displayName = matchedTool.displayName;
            const inputValidationErrors = validateAgainstSchema(prefillData, matchedTool.inputSchema);
            const { missingFields, otherErrors } = partitionValidationErrors(inputValidationErrors);
            if (otherErrors.length > 0) {
                const errorText = `Input validation failed: ${inputValidationErrors.join("; ")}`;
                logInvocationWithMeta({
                    toolId,
                    toolName: displayName,
                    connectionId: null,
                    prefillData,
                    outcome: "rejected",
                    error: errorText,
                });
                return createInvocationError(errorText);
            }

            let executionMode: AgentExecutionMode;
            let invocationMode: AgentInvocationMode;

            try {
                executionMode = this.inferExecutionMode(matchedTool, invocationMeta.executionMode);
                invocationMode = this.inferMode(matchedTool, prefillData, invocationMeta.mode);
            } catch (error) {
                const errorText = error instanceof Error ? error.message : String(error);
                logInvocationWithMeta({
                    toolId,
                    toolName: displayName,
                    connectionId: null,
                    prefillData,
                    outcome: "rejected",
                    error: errorText,
                });
                return createInvocationError(errorText);
            }

            // Anything the user still has to supply is collected here and returned to the agent in a single response.
            const requirements: InputRequirements = {};
            const requirementMessages: string[] = [];
            if (missingFields.length > 0) {
                requirements.parameters = describeMissingParameters(matchedTool.inputSchema, missingFields);
                requirementMessages.push(`Missing required parameter(s): ${missingFields.join(", ")}.`);
            }
            const returnInputRequired = (): CallToolResult => {
                logInvocationWithMeta({
                    toolId,
                    toolName: displayName,
                    connectionId: null,
                    prefillData,
                    outcome: "rejected",
                    error: `Input required: ${requirementMessages.join(" ")}`,
                    invocationMode,
                });
                return createInputRequiredResult({
                    toolName: displayName,
                    executionMode,
                    requirements,
                    messages: requirementMessages,
                    windowedBackupAvailable: matchedTool.executionModes.includes("windowed"),
                });
            };

            switch (executionMode) {
                case "headless": {
                    const effectiveTimeoutMs = invocationMeta.timeoutMs ?? matchedTool.timeoutMs ?? DEFAULT_TWO_WAY_TIMEOUT_MS;
                    const executionManifest = this.resolveExecutionManifest(toolId);
                    let resolvedAuthContext: ResolvedHeadlessAuthContext;

                    if (!executionManifest) {
                        const errorText = `Tool manifest not found for: ${toolId}`;
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                            invocationMode,
                        });
                        return createInvocationError(errorText);
                    }

                    try {
                        const plan = await this.planHeadlessConnections(invocationMeta, executionManifest);
                        if (plan.connections) requirements.connections = plan.connections;
                        if (plan.authentication) requirements.authentication = plan.authentication;
                        requirementMessages.push(...plan.messages);
                        if (!plan.context || hasRequirements(requirements)) {
                            return returnInputRequired();
                        }
                        resolvedAuthContext = plan.context;
                    } catch (error) {
                        const errorText = error instanceof Error ? error.message : String(error);
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                            invocationMode,
                        });
                        return createInvocationError(`Failed to resolve authentication context: ${errorText}`);
                    }

                    try {
                        const job = await this.headlessInvocationManager.startJob({
                            toolId,
                            toolName: displayName,
                            timeoutMs: effectiveTimeoutMs,
                            execute: async (jobId) => {
                                const jobLogger = {
                                    debug: (message: string) => this.headlessInvocationManager.appendLog(jobId, "debug", message),
                                    info: (message: string) => this.headlessInvocationManager.appendLog(jobId, "info", message),
                                    warn: (message: string) => this.headlessInvocationManager.appendLog(jobId, "warn", message),
                                    error: (message: string) => this.headlessInvocationManager.appendLog(jobId, "error", message),
                                };

                                const result = await invokeHeadlessTool(
                                    executionManifest,
                                    prefillData,
                                    {
                                        toolId,
                                        toolName: displayName,
                                        invocationMode,
                                        authToken: resolvedAuthContext.authToken,
                                        connectionId: resolvedAuthContext.connectionId,
                                        connectionUrl: resolvedAuthContext.connectionUrl,
                                        connectionName: resolvedAuthContext.connectionName,
                                        connectionIds: resolvedAuthContext.connectionIds,
                                        connectionNames: resolvedAuthContext.connectionNames,
                                        connectionUrls: resolvedAuthContext.connectionUrls,
                                        authTokens: resolvedAuthContext.authTokens,
                                        timeoutMs: effectiveTimeoutMs,
                                        updateProgress: (percent, message) => {
                                            this.headlessInvocationManager.updateProgress(jobId, percent, message);
                                        },
                                        logger: jobLogger,
                                    },
                                    {
                                        settingsManager: this.settingsManager,
                                        connectionsManager: this.connectionsManager ?? undefined,
                                        dataverseManager: this.dataverseManager ?? undefined,
                                        financeOperationsManager: this.financeOperationsManager ?? undefined,
                                        powerPlatformManager: this.powerPlatformManager ?? undefined,
                                        azureApiManager: this.azureApiManager ?? undefined,
                                    },
                                );

                                const outputValidationErrors = validateAgainstSchema(result, matchedTool.outputSchema);
                                if (outputValidationErrors.length > 0) {
                                    throw new Error(`Output validation failed: ${outputValidationErrors.join("; ")}`);
                                }

                                return result;
                            },
                        });

                        if (invocationMode === "two-way") {
                            const finalJob = await this.waitForHeadlessJobCompletion(job.jobId, effectiveTimeoutMs);

                            if (finalJob.status === "failed") {
                                const errorText = finalJob.error || `Headless execution failed for '${displayName}'.`;
                                logInvocationWithMeta({
                                    toolId,
                                    toolName: displayName,
                                    connectionId: null,
                                    prefillData,
                                    outcome: "rejected",
                                    error: errorText,
                                    invocationMode,
                                    correlationId: job.jobId,
                                });
                                return createInvocationError(errorText);
                            }

                            const finalPayload = finalJob.result;
                            if (!finalPayload) {
                                const errorText = `Headless execution for '${displayName}' completed without a payload.`;
                                logInvocationWithMeta({
                                    toolId,
                                    toolName: displayName,
                                    connectionId: null,
                                    prefillData,
                                    outcome: "no-result",
                                    error: errorText,
                                    invocationMode,
                                    correlationId: job.jobId,
                                });
                                return createInvocationError(errorText);
                            }

                            logInvocationWithMeta({
                                toolId,
                                toolName: displayName,
                                connectionId: null,
                                prefillData,
                                outcome: "completed",
                                invocationMode,
                                correlationId: job.jobId,
                            });

                            return createStructuredSuccess(finalPayload);
                        }

                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "completed",
                            invocationMode,
                            correlationId: job.jobId,
                        });

                        return createStructuredSuccess({
                            status: "accepted",
                            executionMode,
                            mode: invocationMode,
                            jobId: job.jobId,
                            jobStatusPath: `/mcp/jobs/${job.jobId}`,
                            statusUrl: `/mcp/jobs/${job.jobId}/status`,
                            jobStatus: "pending",
                            timeoutMs: effectiveTimeoutMs,
                            hasAuthToken: Boolean(resolvedAuthContext.authToken),
                            authSource: resolvedAuthContext.source,
                            connectionName: resolvedAuthContext.connectionName,
                        });
                    } catch (error) {
                        const errorText = error instanceof Error ? error.message : String(error);
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                            invocationMode,
                        });
                        return createInvocationError(`Failed to start headless execution: ${errorText}`);
                    }
                }

                case "windowed": {
                    if (hasRequirements(requirements)) {
                        return returnInputRequired();
                    }

                    if (!this.toolWindowManager) {
                        const errorText = "Tool window manager is not available";
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                        });
                        return createInvocationError(errorText);
                    }

                    const toolRecord = this.toolManager.getTool(matchedTool.toolId);
                    if (!toolRecord) {
                        const errorText = `Tool manifest not found for: ${matchedTool.toolId}`;
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: null,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                        });
                        return createInvocationError(errorText);
                    }

                    const correlationId = `mcp-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                    const callerInstanceId = `mcp-caller-${correlationId}`;
                    const calleeInstanceId = `${matchedTool.toolId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                    let resolvedConnections: ResolvedHeadlessAuthContext;
                    try {
                        resolvedConnections = await this.resolveInvocationConnections(invocationMeta, this.resolveExecutionManifest(toolId) ?? toolRecord, false);
                    } catch (error) {
                        return createInvocationError(error instanceof Error ? error.message : String(error));
                    }
                    const primaryConnectionId = resolvedConnections.connectionId ?? null;
                    const secondaryConnectionId = resolvedConnections.connectionIds?.[1] ?? null;
                    const noReturn = invocationMode === "one-way";

                    try {
                        const launchPromise = this.toolWindowManager.launchToolWithContext(
                            callerInstanceId,
                            calleeInstanceId,
                            toolRecord,
                            primaryConnectionId,
                            secondaryConnectionId,
                            prefillData,
                            noReturn,
                            {
                                source: "mcp",
                                mode: invocationMode,
                                correlationId,
                                timeoutMs: invocationMeta.timeoutMs,
                                expectsResponse: invocationMode === "two-way",
                            },
                            resolvedConnections.connectionIds,
                        );

                        if (invocationMode === "one-way") {
                            launchPromise.catch((error) => {
                                const errorText = error instanceof Error ? error.message : String(error);
                                logInvocationWithMeta({
                                    toolId,
                                    toolName: displayName,
                                    connectionId: primaryConnectionId,
                                    prefillData,
                                    outcome: "rejected",
                                    error: errorText,
                                });
                            });

                            logInvocationWithMeta({
                                toolId,
                                toolName: displayName,
                                connectionId: primaryConnectionId,
                                prefillData,
                                outcome: "completed",
                            });

                            const responsePayload: Record<string, unknown> = {
                                status: "accepted",
                                executionMode,
                                mode: invocationMode,
                                correlationId,
                            };

                            return createStructuredSuccess(responsePayload);
                        }

                        const effectiveTimeoutMs = invocationMeta.timeoutMs ?? matchedTool.timeoutMs ?? DEFAULT_TWO_WAY_TIMEOUT_MS;
                        const result = await withTimeout(launchPromise, effectiveTimeoutMs, `Timed out waiting for '${displayName}' to return data after ${effectiveTimeoutMs} ms`);

                        if (result === null) {
                            logInvocationWithMeta({
                                toolId,
                                toolName: displayName,
                                connectionId: primaryConnectionId,
                                prefillData,
                                outcome: "no-result",
                            });
                            return {
                                content: [
                                    {
                                        type: "text",
                                        text: JSON.stringify({
                                            status: "no_result",
                                            correlationId,
                                            message: "User did not complete the action — the tool window was closed without returning data.",
                                        }),
                                    },
                                ],
                                structuredContent: {
                                    status: "no_result",
                                    executionMode,
                                    correlationId,
                                    message: "User did not complete the action — the tool window was closed without returning data.",
                                },
                                isError: false,
                            };
                        }

                        const outputValidationErrors = validateAgainstSchema(result, matchedTool.outputSchema);
                        if (outputValidationErrors.length > 0) {
                            const errorText = `Output validation failed: ${outputValidationErrors.join("; ")}`;
                            logInvocationWithMeta({
                                toolId,
                                toolName: displayName,
                                connectionId: primaryConnectionId,
                                prefillData,
                                outcome: "rejected",
                                error: errorText,
                            });
                            return createInvocationError(errorText);
                        }

                        const payload = (result ?? undefined) as Record<string, unknown> | undefined;
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: primaryConnectionId,
                            prefillData,
                            outcome: "completed",
                        });
                        return createStructuredSuccess(payload ?? {});
                    } catch (error) {
                        const errorText = error instanceof Error ? error.message : String(error);
                        logInvocationWithMeta({
                            toolId,
                            toolName: displayName,
                            connectionId: primaryConnectionId,
                            prefillData,
                            outcome: "rejected",
                            error: errorText,
                        });
                        return createInvocationError(`Failed to launch tool: ${errorText}`);
                    }
                }

                default: {
                    const errorText = `Unsupported execution mode: ${executionMode}`;
                    logInvocationWithMeta({
                        toolId,
                        toolName: displayName,
                        connectionId: null,
                        prefillData,
                        outcome: "rejected",
                        error: errorText,
                    });
                    logInfo(`[MCP] Unsupported executionMode '${executionMode}' for tool ${toolId}`);
                    return createInvocationError(errorText);
                }
            }
        });

        const cleanup = (): void => {
            transport.close();
        };
        res.on("close", cleanup);
        res.on("finish", cleanup);

        try {
            await server.connect(transport);
            await transport.handleRequest(req, res);
        } catch (error) {
            logError(error instanceof Error ? error : new Error(String(error)));
            if (!res.headersSent) {
                res.writeHead(500);
                res.end(JSON.stringify({ error: "Internal server error" }));
            }
        }
    }
}
