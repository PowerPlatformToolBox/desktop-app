import { clipboard, nativeTheme, shell } from "electron";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { connectionSlotFeatures, normalizeConnectionTarget, resolveConnectionRequirements, type ConnectionTarget } from "../../common/connectionSlots";
import { assertConnectionCompatible, validateConnectionAssignments } from "../../common/connectionCompatibility";
import { azureError, createAzureAPI, isAzureError, type AzureAPI, type AzureResult } from "../../common/azureApi";
import { AZURE_CHANNELS } from "../../common/ipc/channels";
import { logError, logInfo } from "../../common/logger";
import { createPowerPlatformRawClient } from "../../common/powerplatformApi";
import type { Connection, DataverseBatchRequest, DataverseBatchResult, EntityRelatedMetadataPath, EntityRelatedMetadataResponse, MetadataOperationOptions, ToolSettings } from "../../common/types";
import { resolveConnectionType, ToolManifest } from "../../common/types";
import { ConnectionsManager } from "../managers/connectionsManager";
import type { AzureApiManager } from "../managers/azureApiManager";
import { resolveToolApis } from "../../../packages/validation/src/apiFeatures";
import { DataverseManager } from "../managers/dataverseManager";
import { FinanceOperationsManager } from "../managers/financeOperationsManager";
import { createFinanceOperationsAPI } from "../../common/financeOperationsApi";
import { validateFinanceOperationsHeaders } from "../utils/financeOperationsHttp";
import { PowerPlatformManager } from "../managers/powerplatformManager";
import { SettingsManager } from "../managers/settingsManager";
import { mergeDataverseHeaders, validateAndSnapshotHeaders, validateBatchRequests } from "../utils/dataverseBatch";

type HeadlessInvokeFn = (input: Record<string, unknown>, context: HeadlessInvokeContext) => Promise<Record<string, unknown>>;

interface HeadlessRuntimeModule {
    invokeHeadless?: HeadlessInvokeFn;
    default?: HeadlessInvokeFn | { invokeHeadless?: HeadlessInvokeFn };
}

type HeadlessMetadataOperationOptions = MetadataOperationOptions & { customHeaders?: Record<string, string> };

export interface HeadlessInvokeContext {
    toolId: string;
    toolName: string;
    invocationMode: "one-way" | "two-way";
    authToken?: string;
    connectionId?: string;
    connectionUrl?: string;
    connectionName?: string;
    connectionIds?: Array<string | null>;
    connectionNames?: Array<string | null>;
    connectionUrls?: Array<string | null>;
    authTokens?: Array<string | null | undefined>;
    timeoutMs?: number;
    updateProgress: (percent: number, message?: string) => void;
    logger: {
        debug: (message: string) => void;
        info: (message: string) => void;
        warn: (message: string) => void;
        error: (message: string) => void;
    };
}

export interface HeadlessRuntimeServices {
    settingsManager?: SettingsManager;
    connectionsManager?: ConnectionsManager;
    dataverseManager?: DataverseManager;
    financeOperationsManager?: FinanceOperationsManager;
    powerPlatformManager?: PowerPlatformManager;
    azureApiManager?: AzureApiManager;
}

let nextAzureOwner = -1;

interface HeadlessToolboxAPI {
    getToolContext: () => Promise<Record<string, unknown> | null>;
    connections: {
        getConnections: () => Promise<Array<Record<string, unknown> | null>>;
        getConnection: (target: ConnectionTarget) => Promise<Record<string, unknown> | null>;
        getActiveConnection: () => Promise<Record<string, unknown> | null>;
        getSecondaryConnection: () => Promise<Record<string, unknown> | null>;
    };
    dataverse: {
        create: (entityLogicalName: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        retrieve: (entityLogicalName: string, id: string, columns?: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        update: (entityLogicalName: string, id: string, record: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        delete: (entityLogicalName: string, id: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        retrieveMultiple: (fetchXml: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        execute: (request: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        fetchXmlQuery: (fetchXml: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        getEntityMetadata: (
            entityLogicalName: string,
            searchByLogicalName: boolean,
            selectColumns?: string[],
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        getAllEntitiesMetadata: (selectColumns?: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        getEntityRelatedMetadata: <P extends EntityRelatedMetadataPath>(
            entityLogicalName: string,
            relatedPath: P,
            selectColumns?: string[],
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<EntityRelatedMetadataResponse<P>>;
        getSolutions: (selectColumns: string[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        getCSDLDocument: (connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        queryData: (odataQuery: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        publishCustomizations: (tableLogicalName?: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        createMultiple: (entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        updateMultiple: (entityLogicalName: string, records: Record<string, unknown>[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        executeBatch: (requests: DataverseBatchRequest[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<DataverseBatchResult[]>;
        executeTransaction: (requests: DataverseBatchRequest[], connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<DataverseBatchResult[]>;
        getEntitySetName: (entityLogicalName: string) => Promise<unknown>;
        associate: (
            primaryEntityName: string,
            primaryEntityId: string,
            relationshipName: string,
            relatedEntityName: string,
            relatedEntityId: string,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        disassociate: (
            primaryEntityName: string,
            primaryEntityId: string,
            relationshipName: string,
            relatedEntityId: string,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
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
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        getImportJobStatus: (importJobId: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        buildLabel: (text: string, languageCode?: number) => unknown;
        getAttributeODataType: (attributeType: string) => string;
        createEntityDefinition: (
            entityDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        updateEntityDefinition: (
            entityIdentifier: string,
            entityDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        deleteEntityDefinition: (entityIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        createAttribute: (
            entityLogicalName: string,
            attributeDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        updateAttribute: (
            entityLogicalName: string,
            attributeIdentifier: string,
            attributeDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        deleteAttribute: (entityLogicalName: string, attributeIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        createPolymorphicLookupAttribute: (
            entityLogicalName: string,
            attributeDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        createRelationship: (
            relationshipDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        updateRelationship: (
            relationshipIdentifier: string,
            relationshipDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        deleteRelationship: (relationshipIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        createGlobalOptionSet: (
            optionSetDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        updateGlobalOptionSet: (
            optionSetIdentifier: string,
            optionSetDefinition: Record<string, unknown>,
            options?: HeadlessMetadataOperationOptions,
            connectionTarget?: ConnectionTarget,
            additionalHeaders?: Record<string, string>,
        ) => Promise<unknown>;
        deleteGlobalOptionSet: (optionSetIdentifier: string, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        insertOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        updateOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        deleteOptionValue: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
        orderOption: (params: Record<string, unknown>, connectionTarget?: ConnectionTarget, additionalHeaders?: Record<string, string>) => Promise<unknown>;
    };
    utils: {
        showNotification: (options: Record<string, unknown>) => Promise<void>;
        copyToClipboard: (text: string) => Promise<void>;
        getCurrentTheme: () => Promise<"light" | "dark">;
        executeParallel: <T = unknown>(...operations: Array<Promise<T> | (() => Promise<T>)>) => Promise<T[]>;
        openExternal: (url: string) => Promise<void>;
    };
    settings: {
        getAll: () => Promise<ToolSettings | undefined>;
        get: (key: string) => Promise<unknown>;
        set: (key: string, value: unknown) => Promise<void>;
        setAll: (settings: Record<string, unknown>) => Promise<void>;
    };
    invocation: {
        getLaunchContext: () => Promise<Record<string, unknown> | null>;
        returnData: (returnData: Record<string, unknown>) => Promise<void>;
        launchTool: () => Promise<never>;
        findToolsByCapability: () => Promise<never>;
        getKnownCapabilityTags: () => Promise<never>;
    };
}

interface ToolConfigShape {
    agents?: {
        headlessEntry?: string;
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseToolConfig(installPath: string): ToolConfigShape {
    const configPath = path.join(installPath, "pptb.config.json");
    if (!fs.existsSync(configPath)) {
        return {};
    }

    try {
        const raw = fs.readFileSync(configPath, "utf-8");
        return JSON.parse(raw) as ToolConfigShape;
    } catch {
        return {};
    }
}

function parseToolPackageJson(installPath: string): Record<string, unknown> {
    const packageJsonPath = path.join(installPath, "package.json");
    if (!fs.existsSync(packageJsonPath)) {
        return {};
    }

    try {
        const raw = fs.readFileSync(packageJsonPath, "utf-8");
        return JSON.parse(raw) as Record<string, unknown>;
    } catch {
        return {};
    }
}

function resolveCandidatePaths(manifest: ToolManifest): string[] {
    const installPath = manifest.installPath;
    const config = parseToolConfig(installPath);
    const packageJson = parseToolPackageJson(installPath);

    const candidates = [config.agents?.headlessEntry, "dist/headless.js", "headless.js", typeof packageJson.main === "string" ? packageJson.main : undefined].filter(
        (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
    );

    const supportedExtensions = new Set([".js", ".mjs", ".cjs"]);
    const resolved = candidates
        .map((candidate) => path.resolve(installPath, candidate))
        .filter((candidatePath) => fs.existsSync(candidatePath) && supportedExtensions.has(path.extname(candidatePath).toLowerCase()));

    return [...new Set(resolved)];
}

function resolveInvokeFunction(moduleExports: HeadlessRuntimeModule): HeadlessInvokeFn | null {
    if (typeof moduleExports.invokeHeadless === "function") {
        return moduleExports.invokeHeadless;
    }

    if (typeof moduleExports.default === "function") {
        return moduleExports.default as HeadlessInvokeFn;
    }

    if (isRecord(moduleExports.default) && typeof moduleExports.default.invokeHeadless === "function") {
        return moduleExports.default.invokeHeadless;
    }

    return null;
}

function getGlobalScope(): Record<string, unknown> {
    return globalThis as unknown as Record<string, unknown>;
}

function toToolSafeConnection(connection: Connection | null): Record<string, unknown> | null {
    if (!connection) {
        return null;
    }

    return {
        id: connection.id,
        connectionType: resolveConnectionType(connection.connectionType),
        name: connection.name,
        url: connection.url,
        environment: connection.environment,
        createdAt: connection.createdAt,
        lastUsedAt: connection.lastUsedAt,
        category: connection.category,
        environmentColor: connection.environmentColor,
        categoryColor: connection.categoryColor,
        enabledForPowerPlatformAPI: connection.enabledForPowerPlatformAPI,
        enabledForAzureAPI: connection.enabledForAzureAPI,
        enabledForGraphAPI: connection.enabledForGraphAPI,
        scopesForPowerPlatformAPI: connection.scopesForPowerPlatformAPI,
    };
}

function normalizeConnectionName(connectionName?: string | null): string | undefined {
    const trimmed = connectionName?.trim();
    return trimmed ? trimmed.toLowerCase() : undefined;
}

function hasConnectionArrays(context: HeadlessInvokeContext): boolean {
    return context.connectionIds !== undefined || context.connectionNames !== undefined || context.connectionUrls !== undefined || context.authTokens !== undefined;
}

function getConnectionSlotCount(context: HeadlessInvokeContext): number {
    if (context.connectionIds !== undefined) {
        return context.connectionIds.length;
    }
    if (hasConnectionArrays(context)) {
        return Math.max(context.connectionNames?.length ?? 0, context.connectionUrls?.length ?? 0, context.authTokens?.length ?? 0);
    }
    return context.connectionId || context.connectionName || context.connectionUrl || context.authToken ? 1 : 0;
}

function resolveConnection(manifest: ToolManifest, context: HeadlessInvokeContext, services: HeadlessRuntimeServices, connectionTarget: ConnectionTarget = "primary"): Connection | null {
    const connection = lookupConnection(manifest, context, services, connectionTarget);
    if (connection)
        assertConnectionCompatible(
            connection,
            resolveConnectionRequirements(manifest.features).explicit ? connectionSlotFeatures(manifest.features, normalizeConnectionTarget(connectionTarget)) : manifest.features,
        );
    return connection;
}

function lookupConnection(manifest: ToolManifest, context: HeadlessInvokeContext, services: HeadlessRuntimeServices, connectionTarget: ConnectionTarget): Connection | null {
    const index = normalizeConnectionTarget(connectionTarget);
    const connectionsManager = services.connectionsManager;
    if (!connectionsManager || index >= getConnectionSlotCount(context)) {
        return null;
    }

    if (context.connectionIds !== undefined) {
        const connectionId = context.connectionIds[index];
        return connectionId ? connectionsManager.getConnectionById(connectionId) : null;
    }

    if (!hasConnectionArrays(context) && context.connectionId) {
        return connectionsManager.getConnectionById(context.connectionId);
    }

    const connectionName = normalizeConnectionName(hasConnectionArrays(context) ? context.connectionNames?.[index] : context.connectionName);
    if (connectionName) {
        const matches = connectionsManager.getConnections().filter((connection) => normalizeConnectionName(connection.name) === connectionName);
        if (matches.length > 1) throw new Error(`Multiple connections found with name '${connectionName}'. Please make names unique.`);
        return matches[0] ?? null;
    }

    logInfo(`[MCP][Headless] No resolved ${connectionTarget} connection for tool '${manifest.id}'`);
    return null;
}

function requireResolvedConnection(manifest: ToolManifest, context: HeadlessInvokeContext, services: HeadlessRuntimeServices, connectionTarget: ConnectionTarget = "primary"): Connection {
    const connection = resolveConnection(manifest, context, services, connectionTarget);
    if (!connection) {
        const index = normalizeConnectionTarget(connectionTarget);
        throw new Error(`No connection is available at slot ${index} (${connectionTarget}) for headless tool '${manifest.id}'. Provide a saved connection for this slot when invoking headless mode.`);
    }

    return connection;
}

function buildHeadlessToolboxApi(manifest: ToolManifest, input: Record<string, unknown>, context: HeadlessInvokeContext, services: HeadlessRuntimeServices): HeadlessToolboxAPI {
    const getSettingsManager = (): SettingsManager | undefined => services.settingsManager;
    const getDataverseManager = (): DataverseManager => {
        if (!services.dataverseManager) {
            throw new Error("Dataverse manager is not available in headless mode.");
        }
        return services.dataverseManager;
    };
    const requirements = resolveConnectionRequirements(manifest.features);
    const slotCount = requirements.explicit ? requirements.max : getConnectionSlotCount(context);
    const usesArrays = hasConnectionArrays(context);
    const connectionIds = Array.from({ length: slotCount }, (_, index) => (usesArrays ? (context.connectionIds?.[index] ?? null) : (context.connectionId ?? null)));
    const connectionNames = Array.from({ length: slotCount }, (_, index) =>
        usesArrays ? (context.connectionNames?.[index] ?? (requirements.explicit ? null : "")) : index === 0 ? (context.connectionName ?? (requirements.explicit ? null : "")) : null,
    );
    const connectionUrls = Array.from({ length: slotCount }, (_, index) => (usesArrays ? (context.connectionUrls?.[index] ?? null) : (context.connectionUrl ?? null)));
    const getConnection = async (target: ConnectionTarget) => toToolSafeConnection(resolveConnection(manifest, context, services, target));

    const requireHeaderConsent = (...headerSets: ReadonlyArray<Readonly<Record<string, string>>>) => {
        const hasAdditionalHeaders = headerSets.some((headers) => Object.keys(headers).length > 0);
        if (hasAdditionalHeaders && !getSettingsManager()?.hasDataverseHeaderConsent(context.toolId)) {
            throw new Error(`Headless Dataverse requests with additional headers require prior consent for tool '${context.toolId}'. A windowed request must grant consent first.`);
        }
    };

    const runDataverse = async <T>(
        connectionTarget: ConnectionTarget,
        additionalHeaders: Record<string, string> | undefined,
        operation: (manager: DataverseManager, connection: Connection) => Promise<T>,
        metadataCustomHeaders?: Record<string, string>,
    ): Promise<T> => {
        const headers = mergeDataverseHeaders(metadataCustomHeaders, additionalHeaders);
        requireHeaderConsent(headers);
        const manager = getDataverseManager();
        const connection = requireResolvedConnection(manifest, context, services, connectionTarget);
        return manager.withAdditionalHeaders(headers, () => operation(manager, connection));
    };

    const runDataverseBatch = async (
        requests: DataverseBatchRequest[],
        transaction: boolean,
        connectionTarget: ConnectionTarget,
        additionalHeaders?: Record<string, string>,
    ): Promise<DataverseBatchResult[]> => {
        const headers = validateAndSnapshotHeaders(additionalHeaders);
        const validatedRequests = validateBatchRequests(requests, transaction);
        requireHeaderConsent(headers, ...validatedRequests.map((request) => request.headers ?? {}));
        const manager = getDataverseManager();
        const connection = requireResolvedConnection(manifest, context, services, connectionTarget);
        const requestSnapshot = validatedRequests.map((request) => ({ ...request, headers: request.headers ? { ...request.headers } : undefined }));
        return manager.withAdditionalHeaders(headers, () => (transaction ? manager.executeTransaction(connection.id, requestSnapshot) : manager.executeBatch(connection.id, requestSnapshot)));
    };

    const unsupported = (name: string) => {
        throw new Error(`${name} is not available in headless mode.`);
    };

    return {
        getToolContext: async () => ({
            toolId: context.toolId,
            toolName: context.toolName,
            connectionIds: [...connectionIds],
            connectionNames: [...connectionNames],
            connectionUrls: [...connectionUrls],
            connectionId: connectionIds[0] ?? null,
            connectionUrl: connectionUrls[0] ?? null,
            connectionName: connectionNames[0] || null,
            invocationContext: {
                source: "mcp",
                mode: context.invocationMode,
                expectsResponse: context.invocationMode === "two-way",
            },
        }),
        connections: {
            getConnections: async () => Promise.all(Array.from({ length: slotCount }, (_, index) => getConnection(index))),
            getConnection,
            getActiveConnection: () => getConnection("primary"),
            getSecondaryConnection: () => getConnection("secondary"),
        },
        dataverse: {
            create: (entityLogicalName, record, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.create(connection.id, entityLogicalName, record)),
            retrieve: (entityLogicalName, id, columns, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.retrieve(connection.id, entityLogicalName, id, columns)),
            update: (entityLogicalName, id, record, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.update(connection.id, entityLogicalName, id, record)),
            delete: (entityLogicalName, id, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.delete(connection.id, entityLogicalName, id)),
            retrieveMultiple: (fetchXml, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.retrieveMultiple(connection.id, fetchXml)),
            execute: (request, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.execute(connection.id, request as Parameters<DataverseManager["execute"]>[1])),
            fetchXmlQuery: (fetchXml, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.fetchXmlQuery(connection.id, fetchXml)),
            getEntityMetadata: (entityLogicalName, searchByLogicalName, selectColumns, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.getEntityMetadata(connection.id, entityLogicalName, searchByLogicalName, selectColumns)),
            getAllEntitiesMetadata: (selectColumns, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.getAllEntitiesMetadata(connection.id, selectColumns)),
            getEntityRelatedMetadata: async <P extends EntityRelatedMetadataPath>(
                entityLogicalName: string,
                relatedPath: P,
                selectColumns?: string[],
                connectionTarget: ConnectionTarget = "primary",
                additionalHeaders?: Record<string, string>,
            ) => {
                return runDataverse(connectionTarget, additionalHeaders, (manager, connection) =>
                    manager.getEntityRelatedMetadata(connection.id, entityLogicalName, relatedPath, selectColumns),
                ) as Promise<EntityRelatedMetadataResponse<P>>;
            },
            getSolutions: (selectColumns, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.getSolutions(connection.id, selectColumns)),
            getCSDLDocument: (connectionTarget = "primary", additionalHeaders) => runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.getCSDLDocument(connection.id)),
            queryData: (odataQuery, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.queryData(connection.id, odataQuery)),
            publishCustomizations: (tableLogicalName, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.publishCustomizations(connection.id, tableLogicalName)),
            createMultiple: (entityLogicalName, records, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.createMultiple(connection.id, entityLogicalName, records)),
            updateMultiple: (entityLogicalName, records, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.updateMultiple(connection.id, entityLogicalName, records)),
            executeBatch: (requests, connectionTarget = "primary", additionalHeaders) => runDataverseBatch(requests, false, connectionTarget, additionalHeaders),
            executeTransaction: (requests, connectionTarget = "primary", additionalHeaders) => runDataverseBatch(requests, true, connectionTarget, additionalHeaders),
            getEntitySetName: async (entityLogicalName) => {
                return getDataverseManager().getEntitySetName(entityLogicalName);
            },
            associate: (primaryEntityName, primaryEntityId, relationshipName, relatedEntityName, relatedEntityId, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) =>
                    manager.associate(connection.id, primaryEntityName, primaryEntityId, relationshipName, relatedEntityName, relatedEntityId),
                ),
            disassociate: (primaryEntityName, primaryEntityId, relationshipName, relatedEntityId, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.disassociate(connection.id, primaryEntityName, primaryEntityId, relationshipName, relatedEntityId)),
            deploySolution: (base64SolutionContent, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deploySolution(connection.id, base64SolutionContent, options)),
            getImportJobStatus: (importJobId, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.getImportJobStatus(connection.id, importJobId)),
            buildLabel: (text, languageCode = 1033) => {
                return getDataverseManager().buildLabel(text, languageCode);
            },
            getAttributeODataType: (attributeType) => {
                return getDataverseManager().getAttributeODataType(attributeType as never);
            },
            createEntityDefinition: (entityDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.createEntityDefinition(connection.id, entityDefinition, options), options?.customHeaders),
            updateEntityDefinition: (entityIdentifier, entityDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.updateEntityDefinition(connection.id, entityIdentifier, entityDefinition, options),
                    options?.customHeaders,
                ),
            deleteEntityDefinition: (entityIdentifier, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deleteEntityDefinition(connection.id, entityIdentifier)),
            createAttribute: (entityLogicalName, attributeDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.createAttribute(connection.id, entityLogicalName, attributeDefinition, options),
                    options?.customHeaders,
                ),
            updateAttribute: (entityLogicalName, attributeIdentifier, attributeDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.updateAttribute(connection.id, entityLogicalName, attributeIdentifier, attributeDefinition, options),
                    options?.customHeaders,
                ),
            deleteAttribute: (entityLogicalName, attributeIdentifier, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deleteAttribute(connection.id, entityLogicalName, attributeIdentifier)),
            createPolymorphicLookupAttribute: (entityLogicalName, attributeDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.createPolymorphicLookupAttribute(connection.id, entityLogicalName, attributeDefinition, options),
                    options?.customHeaders,
                ),
            createRelationship: (relationshipDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.createRelationship(connection.id, relationshipDefinition, options), options?.customHeaders),
            updateRelationship: (relationshipIdentifier, relationshipDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.updateRelationship(connection.id, relationshipIdentifier, relationshipDefinition, options),
                    options?.customHeaders,
                ),
            deleteRelationship: (relationshipIdentifier, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deleteRelationship(connection.id, relationshipIdentifier)),
            createGlobalOptionSet: (optionSetDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.createGlobalOptionSet(connection.id, optionSetDefinition, options), options?.customHeaders),
            updateGlobalOptionSet: (optionSetIdentifier, optionSetDefinition, options, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(
                    connectionTarget,
                    additionalHeaders,
                    (manager, connection) => manager.updateGlobalOptionSet(connection.id, optionSetIdentifier, optionSetDefinition, options),
                    options?.customHeaders,
                ),
            deleteGlobalOptionSet: (optionSetIdentifier, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deleteGlobalOptionSet(connection.id, optionSetIdentifier)),
            insertOptionValue: (params, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.insertOptionValue(connection.id, params)),
            updateOptionValue: (params, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.updateOptionValue(connection.id, params)),
            deleteOptionValue: (params, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.deleteOptionValue(connection.id, params)),
            orderOption: (params, connectionTarget = "primary", additionalHeaders) =>
                runDataverse(connectionTarget, additionalHeaders, (manager, connection) => manager.orderOption(connection.id, params)),
        },
        utils: {
            showNotification: async (options) => {
                const title = typeof options.title === "string" ? options.title : "PPTB notification";
                const body = typeof options.body === "string" ? options.body : JSON.stringify(options);
                context.logger.info(`[Notification] ${title}: ${body}`);
            },
            copyToClipboard: async (text) => {
                clipboard.writeText(text);
            },
            getCurrentTheme: async () => {
                const settingsManager = getSettingsManager();
                const theme = settingsManager?.getSetting("theme");
                if (theme === "dark" || theme === "light") {
                    return theme;
                }

                return nativeTheme.shouldUseDarkColors ? "dark" : "light";
            },
            executeParallel: async <T = unknown>(...operations: Array<Promise<T> | (() => Promise<T>)>) => {
                const promises = operations.map((operation) => (typeof operation === "function" ? operation() : operation));
                return Promise.all(promises);
            },
            openExternal: async (url: string) => {
                await shell.openExternal(url);
            },
        },
        settings: {
            getAll: async () => getSettingsManager()?.getToolSettings(context.toolId),
            get: async (key: string) => getSettingsManager()?.getToolSettings(context.toolId)?.[key],
            set: async (key: string, value: unknown) => {
                const settingsManager = getSettingsManager();
                if (!settingsManager) {
                    return;
                }
                const current = settingsManager.getToolSettings(context.toolId) ?? {};
                settingsManager.updateToolSettings(context.toolId, { ...current, [key]: value });
            },
            setAll: async (settings: Record<string, unknown>) => {
                const settingsManager = getSettingsManager();
                if (!settingsManager) {
                    return;
                }
                settingsManager.updateToolSettings(context.toolId, settings);
            },
        },
        invocation: {
            getLaunchContext: async () => {
                const launchContext: Record<string, unknown> = { ...input };
                launchContext.__pptb = {
                    source: "mcp",
                    mode: context.invocationMode,
                    correlationId: context.connectionId ? `${context.toolId}-${context.connectionId}` : undefined,
                    expectsResponse: context.invocationMode === "two-way",
                };
                return launchContext;
            },
            returnData: async () => {
                context.logger.info("Headless returnData() was called; the MCP invocation result is already the return channel.");
            },
            launchTool: async () => unsupported("toolboxAPI.invocation.launchTool"),
            findToolsByCapability: async () => unsupported("toolboxAPI.invocation.findToolsByCapability"),
            getKnownCapabilityTags: async () => unsupported("toolboxAPI.invocation.getKnownCapabilityTags"),
        },
    };
}

async function installHeadlessGlobals(manifest: ToolManifest, input: Record<string, unknown>, context: HeadlessInvokeContext, services: HeadlessRuntimeServices): Promise<() => void> {
    const globalScope = getGlobalScope();
    const previousWindow = globalScope.window;
    const previousToolboxApi = globalScope.toolboxAPI;
    const previousDataverseApi = globalScope.dataverseAPI;
    const previousFinanceOperationsApi = globalScope.financeOperationsAPI;
    const previousPowerPlatformApi = globalScope.powerplatformAPI;
    const previousAzureApi = globalScope.azureAPI;
    const owner = nextAzureOwner--;
    let active = true;
    const disposeAzure = () => {
        active = false;
        services.azureApiManager?.disposeOwner(owner);
    };
    const deadline = context.timeoutMs === undefined ? undefined : setTimeout(disposeAzure, context.timeoutMs);
    deadline?.unref();
    const azureAPI = createAzureAPI(
        async (channel, ...args): Promise<AzureResult<unknown>> => {
            try {
                if (!active) throw azureError("cancelled", "The headless invocation ended or exceeded its deadline.");
                const manager = services.azureApiManager;
                if (!manager) throw azureError("notConfigured", "Azure API manager is not available in headless mode.");
                const manifestPath = path.join(manifest.installPath, "package.json");
                if (fs.statSync(manifestPath).size > 1024 * 1024) throw azureError("capabilityDenied", "Tool manifest exceeds the size limit.");
                const packageJson: unknown = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
                if (!isRecord(packageJson) || packageJson.version !== manifest.version) throw azureError("capabilityDenied", "Reload the tool after changing its manifest.");
                const resolved = resolveToolApis(packageJson.features);
                if (resolved.errors.length) throw azureError("capabilityDenied", "Invalid or conflicting API declarations. Fix the installed tool manifest.");
                if (channel === AZURE_CHANNELS.CANCEL) {
                    manager.cancel(owner, args[0]);
                    return { ok: true, value: undefined };
                }
                const [action, resource, payload, options] = args;
                if (options !== undefined && !isRecord(options)) throw azureError("invalidRequest", "Invalid request options.");
                const requestOptions: AzureAPI.Options | undefined = options;
                const target = normalizeConnectionTarget(requestOptions?.connectionTarget === undefined ? "primary" : requestOptions.connectionTarget);
                const connection = resolveConnection(manifest, context, services, target);
                if (!connection) throw azureError("notConnected", `No saved connection is available at slot ${target} for headless Azure access.`);
                return {
                    ok: true,
                    value: await manager.invoke(
                        {
                            owner,
                            connectionId: connection.id,
                            permissions: {
                                ...(resolved.apis.arm ? { arm: true } : {}),
                                ...(resolved.apis.graph ? { graph: resolved.apis.graph.scopes } : {}),
                            },
                            isCurrent: () => active && resolveConnection(manifest, context, services, target)?.id === connection.id,
                            headless: true,
                            approve: async () => true,
                        },
                        action,
                        resource,
                        payload,
                        requestOptions,
                    ),
                };
            } catch (error) {
                if (!isAzureError(error)) logError("[MCP][Headless] Azure operation rejected", error);
                return {
                    ok: false,
                    error: isAzureError(error) ? error : azureError("invalidRequest", "The Azure operation was rejected. Check the installed manifest, connection and request parameters."),
                };
            }
        },
        (listener) => {
            if (!active) throw azureError("cancelled", "The headless invocation ended.");
            if (!services.azureApiManager) throw azureError("notConfigured", "Azure API manager is not available in headless mode.");
            return services.azureApiManager.subscribeOwner(owner, listener);
        },
    );

    const toolboxApiWithDataverse = buildHeadlessToolboxApi(manifest, input, context, services);
    const { dataverse: dataverseAPI, ...toolboxAPI } = toolboxApiWithDataverse;
    globalScope.window = globalThis as unknown as Record<string, unknown>;
    globalScope.dataverseAPI = dataverseAPI;
    globalScope.financeOperationsAPI = createFinanceOperationsAPI(async (method, path, body, options = {}) => {
        const connection = requireResolvedConnection(manifest, context, services, options.connectionTarget);
        if (!services.financeOperationsManager) throw new Error("F&O API is unavailable.");
        const headers = validateFinanceOperationsHeaders(options.headers);
        if (Object.keys(headers).length && !services.settingsManager?.hasDataverseHeaderConsent(`financeOperations:${context.toolId}`))
            throw new Error("F&O custom headers require prior desktop consent for this tool.");
        return services.financeOperationsManager.request(connection.id, method, path, body, { ...options, headers });
    });
    globalScope.azureAPI = azureAPI;
    globalScope.powerplatformAPI = {
        Analytics: buildPowerPlatformCategoryClient(manifest, context, services, "Analytics"),
        AppManagement: buildPowerPlatformCategoryClient(manifest, context, services, "AppManagement"),
        Authorization: buildPowerPlatformCategoryClient(manifest, context, services, "Authorization"),
        Connectivity: buildPowerPlatformCategoryClient(manifest, context, services, "Connectivity"),
        CopilotStudio: buildPowerPlatformCategoryClient(manifest, context, services, "CopilotStudio"),
        Dynamics: buildPowerPlatformCategoryClient(manifest, context, services, "Dynamics"),
        EnvironmentManagement: buildPowerPlatformCategoryClient(manifest, context, services, "EnvironmentManagement"),
        Governance: buildPowerPlatformCategoryClient(manifest, context, services, "Governance"),
        Licensing: buildPowerPlatformCategoryClient(manifest, context, services, "Licensing"),
        PowerApps: buildPowerPlatformCategoryClient(manifest, context, services, "PowerApps"),
        PowerAutomate: buildPowerPlatformCategoryClient(manifest, context, services, "PowerAutomate"),
        PowerPages: buildPowerPlatformCategoryClient(manifest, context, services, "PowerPages"),
        ResourceQuery: buildPowerPlatformCategoryClient(manifest, context, services, "ResourceQuery"),
        UserManagement: buildPowerPlatformCategoryClient(manifest, context, services, "UserManagement"),
        WorkflowAgents: buildPowerPlatformCategoryClient(manifest, context, services, "WorkflowAgents"),
    };
    globalScope.toolboxAPI = toolboxAPI;

    return () => {
        if (deadline) clearTimeout(deadline);
        disposeAzure();
        globalScope.window = previousWindow;
        globalScope.toolboxAPI = previousToolboxApi;
        globalScope.dataverseAPI = previousDataverseApi;
        globalScope.financeOperationsAPI = previousFinanceOperationsApi;
        globalScope.powerplatformAPI = previousPowerPlatformApi;
        globalScope.azureAPI = previousAzureApi;
    };
}

function buildPowerPlatformCategoryClient(
    manifest: ToolManifest,
    context: HeadlessInvokeContext,
    services: HeadlessRuntimeServices,
    category: Parameters<NonNullable<PowerPlatformManager["request"]>>[1],
) {
    return {
        Raw: createPowerPlatformRawClient(async (method, path, body, headers, connectionTarget = "primary", options) => {
            if (!services.powerPlatformManager) {
                throw new Error(`powerplatformAPI.${category}.Raw.${method} is not available in headless mode.`);
            }
            const connection = requireResolvedConnection(manifest, context, services, connectionTarget);
            return services.powerPlatformManager.requestRaw(connection.id, category, method, path, body, headers, options);
        }),
        Get: (relativePath = "", connectionTarget?: ConnectionTarget, headers?: Record<string, string>) =>
            requestPowerPlatform(manifest, context, services, category, "GET", relativePath, undefined, headers, connectionTarget),
        Post: (relativePath = "", body?: unknown, connectionTarget?: ConnectionTarget, headers?: Record<string, string>) =>
            requestPowerPlatform(manifest, context, services, category, "POST", relativePath, body, headers, connectionTarget),
        Put: (relativePath = "", body?: unknown, connectionTarget?: ConnectionTarget, headers?: Record<string, string>) =>
            requestPowerPlatform(manifest, context, services, category, "PUT", relativePath, body, headers, connectionTarget),
        Patch: (relativePath = "", body?: unknown, connectionTarget?: ConnectionTarget, headers?: Record<string, string>) =>
            requestPowerPlatform(manifest, context, services, category, "PATCH", relativePath, body, headers, connectionTarget),
        Delete: (relativePath = "", connectionTarget?: ConnectionTarget, headers?: Record<string, string>, body?: unknown) =>
            requestPowerPlatform(manifest, context, services, category, "DELETE", relativePath, body, headers, connectionTarget),
    };
}

async function requestPowerPlatform(
    manifest: ToolManifest,
    context: HeadlessInvokeContext,
    services: HeadlessRuntimeServices,
    category: Parameters<NonNullable<PowerPlatformManager["request"]>>[1],
    method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE",
    relativePath = "",
    body?: unknown,
    headers?: Record<string, string>,
    connectionTarget: ConnectionTarget = "primary",
) {
    if (!services.powerPlatformManager) {
        throw new Error(`toolboxAPI.powerplatform.${category}.${method} is not available in headless mode.`);
    }

    const connection = requireResolvedConnection(manifest, context, services, connectionTarget);
    return services.powerPlatformManager.request(connection.id, category, method, relativePath, body, headers);
}

export async function invokeHeadlessTool(manifest: ToolManifest, input: Record<string, unknown>, context: HeadlessInvokeContext, services: HeadlessRuntimeServices): Promise<Record<string, unknown>> {
    const requirements = resolveConnectionRequirements(manifest.features);
    if (requirements.explicit) {
        const count = Math.max(getConnectionSlotCount(context), context.connectionNames?.length ?? 0, context.connectionUrls?.length ?? 0, context.authTokens?.length ?? 0);
        if (count > requirements.max) throw new Error(`Tool accepts at most ${requirements.max} connection slots.`);
        const ids = Array.from({ length: count }, (_, index) => {
            const connection = lookupConnection(manifest, context, services, index);
            const name = hasConnectionArrays(context) ? context.connectionNames?.[index] : index === 0 ? context.connectionName : undefined;
            const id = context.connectionIds !== undefined ? context.connectionIds[index] : !hasConnectionArrays(context) && index === 0 ? context.connectionId : undefined;
            if ((id || name || context.connectionUrls?.[index] || context.authTokens?.[index]) && !connection)
                throw new Error(`No saved connection is available at slot ${index + 1} (${requirements.slots[index].label}).`);
            return connection?.id ?? null;
        });
        const validated = validateConnectionAssignments(ids, manifest.features, (id) => services.connectionsManager?.getConnectionById(id));
        // Canonicalize identity arrays before globals and the tool callback see them.
        const assigned = validated.map((id) => (id ? services.connectionsManager!.getConnectionById(id)! : null));
        context = {
            ...context,
            connectionIds: validated,
            connectionNames: assigned.map((connection) => connection?.name ?? null),
            connectionUrls: assigned.map((connection) => connection?.url ?? null),
            authTokens: assigned.map((connection, index) => (connection ? (context.authTokens?.[index] ?? (index === 0 ? context.authToken : null) ?? null) : null)),
            connectionId: assigned[0]?.id,
            connectionName: assigned[0]?.name,
            connectionUrl: assigned[0]?.url,
        };
    }
    for (let slot = 0; slot < getConnectionSlotCount(context); slot++) {
        resolveConnection(manifest, context, services, slot);
    }
    const candidatePaths = resolveCandidatePaths(manifest);
    if (candidatePaths.length === 0) {
        throw new Error(`No headless runtime entry found for tool '${manifest.id}'. Add agents.headlessEntry in pptb.config.json or provide dist/headless.js.`);
    }

    let lastError: Error | null = null;
    const restoreGlobals = await installHeadlessGlobals(manifest, input, context, services);

    try {
        for (const entryPath of candidatePaths) {
            try {
                const moduleUrl = pathToFileURL(entryPath).href;
                const loaded = (await import(moduleUrl)) as HeadlessRuntimeModule;
                const invokeFn = resolveInvokeFunction(loaded);

                if (!invokeFn) {
                    lastError = new Error(`Entry '${entryPath}' does not export invokeHeadless(input, context).`);
                    continue;
                }

                context.logger.info(`Executing headless runtime entry '${entryPath}'`);
                const result = await invokeFn(input, context);

                if (!isRecord(result)) {
                    throw new Error("Headless runtime must return an object result.");
                }

                return result;
            } catch (error) {
                lastError = error instanceof Error ? error : new Error(isAzureError(error) ? error.message : String(error));
                logError(`[MCP][Headless] Failed entry ${entryPath}`, lastError);
            }
        }
    } finally {
        restoreGlobals();
    }

    throw new Error(lastError?.message || `Failed to execute headless runtime for tool '${manifest.id}'.`);
}

export function createHeadlessLogger(toolId: string) {
    return {
        info: (message: string) => {
            logInfo(`[MCP][Headless][${toolId}] ${message}`);
        },
        error: (message: string) => {
            logError(`[MCP][Headless][${toolId}] ${message}`);
        },
    };
}
