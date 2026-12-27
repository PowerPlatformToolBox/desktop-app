import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { app } from "electron";
import { EventEmitter } from "events";
import * as fs from "fs";
import { createWriteStream } from "fs";
import * as http from "http";
import * as https from "https";
import * as path from "path";
import { pipeline } from "stream/promises";
import { logError, logInfo, logWarn } from "../../common/logger";
import { captureException } from "../../common/sentryHelper";
import {
    CapabilityTagEntry,
    CommunityLinksCollection,
    CommunityLinksGroup,
    CommunityLinksItem,
    MarketplaceSource,
    MarketplaceSourceIssue,
    Tool,
    ToolConcernReportResult,
    ToolConcernReportSubmission,
    ToolFeatures,
    ToolIdea,
    ToolIdeaSubmission,
    ToolIdeaUpvoteResult,
    ToolManifest,
    ToolRegistryEntry,
} from "../../common/types";
import { compareVersions } from "../../common/utils/version";
import { AZURE_BLOB_BASE_URL, SUPABASE_ANON_KEY, SUPABASE_URL } from "../constants";
import { loadOfflineMockRegistryTools, OfflineMockRegistryTool } from "../utils/mockRegistry";
import { buildMarketplaceAuthHeaders, canSendMarketplaceToken, isMarketplaceSignInRequiredError, MarketplaceTokenProvider, parseBearerChallengeTenantId } from "../utils/marketplaceAuth";
import { validateToolPackageKind } from "../utils/extensionPackage";
import { normalizeWorkerMetadata, readWorkerMetadata } from "../utils/workerMetadata";
import { InstallIdManager } from "./installIdManager";
import { mapIdeas, mapIdeaVoteResult, validateIdeaId, validateIdeaSubmission } from "../../common/utils/ideas";
import { ProxyManager } from "./proxyManager";

/**
 * Supabase database types
 */
interface SupabaseCategoryRow {
    categories?: {
        name?: string;
    };
}

interface SupabaseContributorRow {
    contributors?: {
        name?: string;
        profile_url?: string;
    };
}

interface SupabaseAnalyticsRow {
    downloads?: number;
    rating?: number;
    mau?: number; // Monthly Active Users
}

function getOptionalAnalyticsNumber(value: number | null | undefined): number | undefined {
    return typeof value === "number" ? value : undefined;
}

interface SupabaseCategoryRow {
    categories?: {
        name?: string;
    };
}

interface SupabaseContributorRow {
    contributors?: {
        name?: string;
        profile_url?: string;
    };
}

interface SupabaseAnalyticsRow {
    downloads?: number;
    rating?: number;
    mau?: number; // Monthly Active Users
}

interface SupabaseTool {
    id: string;
    packagename?: string;
    name: string;
    description: string;
    download?: string;
    icon?: string;
    readme_url?: string;
    version?: string;
    checksum?: string;
    size?: string; // stored as text in schema
    published_at?: string;
    created_at?: string;
    csp_exceptions?: unknown;
    license?: string;
    status?: string; // Tool lifecycle status: active, deprecated, archived
    repository?: string;
    website?: string;
    min_api?: string; // Minimum ToolBox API version required
    multi_connection?: string | null;
    connection_requirement?: string | null;
    connections?: string | null;
    enabled_for_power_platform_api?: boolean | null;
    mcp_enabled?: boolean | null;
    maturity_status?: string | null;
    mcpHeadlessEnabled?: boolean;
    tool_categories?: SupabaseCategoryRow[];
    tool_contributors?: SupabaseContributorRow[];
    tool_analytics?: SupabaseAnalyticsRow | SupabaseAnalyticsRow[]; // sometimes array depending on RLS / joins
}

const SUPABASE_CATALOG_COLUMNS = [
    "id",
    "packagename",
    "name",
    "description",
    "download",
    "icon",
    "readme_url",
    "version",
    "checksum",
    "size",
    "published_at",
    "created_at",
    "license",
    "csp_exceptions",
    "status",
    "repository",
    "website",
    "min_api",
    "multi_connection",
    "connection_requirement",
    "connections",
    "enabled_for_power_platform_api",
    "mcp_enabled",
    "maturity_status",
    "tool_categories(categories(name))",
    "tool_contributors(contributors(name,profile_url))",
    "tool_analytics(downloads,rating,mau)",
].join(", ");

function getTypedFeatureValue<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
    return typeof value === "string" && allowed.includes(value as T) ? (value as T) : undefined;
}

function getValidConnectionsFeature(value: unknown): ToolFeatures["connections"] | undefined {
    for (let parseDepth = 0; typeof value === "string" && parseDepth < 2; parseDepth++) {
        try {
            value = JSON.parse(value) as unknown;
        } catch {
            return undefined;
        }
    }
    if (typeof value === "number") {
        return Number.isInteger(value) && value >= 0 && value <= 10 ? value : undefined;
    }
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const range = value as Record<string, unknown>;
    if (Object.keys(range).some((key) => key !== "min" && key !== "max")) return undefined;
    const min = range.min ?? 1;
    const max = range.max ?? min;
    if (!Number.isInteger(min) || !Number.isInteger(max) || (min as number) < 0 || (max as number) > 10 || (min as number) > (max as number)) return undefined;
    return { min: min as number, max: max as number };
}

export function mapSupabaseToolRow(tool: SupabaseTool): ToolRegistryEntry {
    const categories = (tool.tool_categories || []).map((row) => row.categories?.name?.trim()).filter((name): name is string => !!name);
    const contributors = (tool.tool_contributors || []).map((row) => row.contributors?.name?.trim()).filter((name): name is string => !!name);
    const analytics = Array.isArray(tool.tool_analytics) ? tool.tool_analytics[0] : tool.tool_analytics;
    const minAPI = tool.min_api;
    const modernConnections = getValidConnectionsFeature(tool.connections);
    const features: ToolRegistryEntry["features"] = {
        ...(modernConnections !== undefined
            ? { connections: modernConnections }
            : {
                  multiConnection: getTypedFeatureValue(tool.multi_connection, ["required", "optional", "none"]),
                  connectionRequirement: getTypedFeatureValue(tool.connection_requirement, ["required", "optional"]),
              }),
        minAPI,
        enabledForPowerPlatformAPI: typeof tool.enabled_for_power_platform_api === "boolean" ? tool.enabled_for_power_platform_api : undefined,
    };
    const hasFeatures = Object.values(features).some((value) => value !== undefined);

    return {
        id: tool.id,
        name: tool.name,
        description: tool.description,
        authors: contributors,
        version: tool.version || "1.0.0",
        downloadUrl: tool.download || "",
        icon: tool.icon,
        readmeUrl: tool.readme_url,
        repository: tool.repository,
        website: tool.website,
        publishedAt: tool.published_at || new Date().toISOString(),
        createdAt: tool.created_at || new Date().toISOString(),
        checksum: tool.checksum,
        size: tool.size ? Number(tool.size) || undefined : undefined,
        categories,
        cspExceptions: (tool.csp_exceptions as Record<string, unknown> | undefined) || undefined,
        features: hasFeatures ? features : undefined,
        license: tool.license,
        downloads: getOptionalAnalyticsNumber(analytics?.downloads),
        rating: getOptionalAnalyticsNumber(analytics?.rating),
        mau: getOptionalAnalyticsNumber(analytics?.mau),
        status: (tool.status as "active" | "deprecated" | "archived" | undefined) || "active",
        minAPI: minAPI ?? undefined,
        mcpHeadlessEnabled: typeof tool.mcp_enabled === "boolean" ? tool.mcp_enabled : tool.mcpHeadlessEnabled,
        npmPackageName: tool.packagename || undefined,
        maturity: tool.maturity_status ?? undefined,
    };
}

interface AzureBlobRegistryFile {
    tools?: Array<
        OfflineMockRegistryTool & {
            website?: string;
            published_at?: string;
            authors?: string[] | string;
        }
    >;
}

/**
 * Supabase community_links table row
 */
interface SupabaseCommunityLink {
    id: string;
    group_id: string;
    group_title: string;
    label: string;
    url: string;
    sort_order: number;
    is_active: boolean;
}

/**
 * Supabase capability_tags table row
 */
interface SupabaseCapabilityTagRow {
    tag: string;
    description: string;
}

/**
 * Built-in fallback capability tags used when Supabase is unreachable.
 * The authoritative list is stored in the Supabase `capability_tags` table and
 * fetched at startup; this list ensures the app always has a baseline set of
 * known tags so tools can be validated even in an offline scenario.
 *
 * **Keep in sync with `KNOWN_CAPABILITY_TAGS` in `packages/lib/validate.js`.**
 * Since the validator is a standalone Node.js CLI that cannot import from the
 * Electron/TypeScript source tree, both lists must be updated together whenever
 * new tags are added to the Supabase `capability_tags` table.
 */
const BUILT_IN_CAPABILITY_TAGS: CapabilityTagEntry[] = [
    { tag: "fetchxml", description: "Accept or process FetchXML queries" },
    { tag: "entity-picker", description: "Browse and select a Dataverse entity (table)" },
    { tag: "record-selector", description: "Browse and select a Dataverse record" },
    { tag: "solution-selector", description: "Pick a Power Platform solution" },
    { tag: "webresource-editor", description: "Edit or manage web resources" },
    { tag: "plugin-inspector", description: "Inspect or manage plugins and assemblies" },
    { tag: "pcf-control-builder", description: "Build or scaffold PCF controls" },
];

/**
 * Manages tool installation from a registry (marketplace)
 * Registry for discovering and managing tool installations
 */
export class ToolRegistryManager extends EventEmitter {
    private toolsDirectory: string;
    private manifestPath: string;
    private supabase: SupabaseClient | null = null;
    private useLocalFallback: boolean = false;
    private installIdManager: InstallIdManager | null = null;
    private azureBlobBaseUrl: string;
    private settingsManager: { getMarketplaceSources(): MarketplaceSource[] } | null = null;
    private marketplaceTokenProvider: MarketplaceTokenProvider | null = null;
    private proxyManager?: ProxyManager;

    // Registry fetch de-duping + caching
    private registryFetchInFlight: Promise<ToolRegistryEntry[]> | null = null;
    private registryCache: {
        tools: ToolRegistryEntry[];
        issues: MarketplaceSourceIssue[];
        fetchedAtMs: number;
        source: "supabase" | "azureBlob" | "local";
    } | null = null;
    private readonly marketplaceFailureReportedAt = new Map<string, number>();

    // Capability tags cache (fetched from Supabase `capability_tags` table)
    private capabilityTagsCache: CapabilityTagEntry[] | null = null;
    private capabilityTagsFetchedAtMs = 0;

    // Multiple renderer modules request the registry during startup (homepage stats, marketplace, etc.).
    // Keep this short so the marketplace stays fresh, but long enough to prevent thrash.
    private static readonly REGISTRY_CACHE_TTL_MS = 30_000;

    // Capability tags change rarely; use a longer TTL so the fetch happens at most once per session.
    private static readonly CAPABILITY_TAGS_CACHE_TTL_MS = 300_000; // 5 minutes

    // Registry index requests to Azure Blob / private sources must not hang the marketplace indefinitely.
    private static readonly REGISTRY_REQUEST_TIMEOUT_MS = 20_000;

    // Avoid flooding Sentry when the renderer repeatedly retries a failing source.
    private static readonly MARKETPLACE_FAILURE_REPORT_INTERVAL_MS = 5 * 60_000;

    constructor(
        toolsDirectory: string,
        supabaseUrl?: string,
        supabaseKey?: string,
        installIdManager?: InstallIdManager,
        azureBlobBaseUrl?: string,
        settingsManager?: { getMarketplaceSources(): MarketplaceSource[] },
        proxyManager?: ProxyManager,
    ) {
        super();
        this.toolsDirectory = toolsDirectory;
        this.manifestPath = path.join(toolsDirectory, "manifest.json");
        this.installIdManager = installIdManager || null;
        this.azureBlobBaseUrl = azureBlobBaseUrl || AZURE_BLOB_BASE_URL;
        this.settingsManager = settingsManager || null;
        this.proxyManager = proxyManager;

        // Initialize Supabase client
        const url = supabaseUrl || SUPABASE_URL;
        const key = supabaseKey || SUPABASE_ANON_KEY;
        const useTestRegistry = process.env.PPTB_TEST_MODE === "1" && !!process.env.PPTB_TEST_REGISTRY_PATH;

        // Validate Supabase credentials and create client
        if (useTestRegistry || !url || !key || url === "" || key === "") {
            logWarn("[ToolRegistry] Supabase credentials not configured. Set SUPABASE_URL and SUPABASE_ANON_KEY environment variables.");
            this.useLocalFallback = true;
        } else {
            logInfo("[ToolRegistry] Initializing Supabase client");
            const proxyFetch = this.proxyManager?.createProxyAwareFetch();
            this.supabase = proxyFetch ? createClient(url, key, { global: { fetch: proxyFetch } }) : createClient(url, key);
        }

        this.ensureToolsDirectory();
    }

    /**
     * Ensure the tools directory exists
     */
    private ensureToolsDirectory(): void {
        if (!fs.existsSync(this.toolsDirectory)) {
            fs.mkdirSync(this.toolsDirectory, { recursive: true });
        }
    }

    private getRequestOptions(targetUrl: string, timeoutMs?: number): http.RequestOptions {
        const options: http.RequestOptions = {
            agent: this.proxyManager?.getAgentForUrl(targetUrl),
        };

        if (typeof timeoutMs === "number") {
            options.timeout = timeoutMs;
        }

        return options;
    }

    /**
     * Fetch the tool registry from all enabled marketplace sources.
     * Throws when every enabled source fails; partial failures are exposed via getRegistryIssues().
     */
    async fetchRegistry(options?: { forceRefresh?: boolean }): Promise<ToolRegistryEntry[]> {
        const now = Date.now();

        // Serve from cache when still fresh
        if (!options?.forceRefresh && this.registryCache && now - this.registryCache.fetchedAtMs < ToolRegistryManager.REGISTRY_CACHE_TTL_MS) {
            return this.registryCache.tools;
        }

        // If a fetch is already running, await it instead of starting another one.
        if (this.registryFetchInFlight) {
            return this.registryFetchInFlight;
        }

        this.registryFetchInFlight = (async () => {
            const { tools, issues } = await this.fetchRegistryFromConfiguredSources();
            this.registryCache = {
                tools,
                issues,
                fetchedAtMs: Date.now(),
                source: "supabase",
            };
            return tools;
        })();

        try {
            return await this.registryFetchInFlight;
        } finally {
            this.registryFetchInFlight = null;
        }
    }

    /**
     * Problems from the most recent successful registry fetch (failed or degraded sources).
     */
    getRegistryIssues(): MarketplaceSourceIssue[] {
        return this.registryCache?.issues ?? [];
    }

    private async fetchRegistryFromConfiguredSources(): Promise<{ tools: ToolRegistryEntry[]; issues: MarketplaceSourceIssue[] }> {
        const configuredSources = this.settingsManager?.getMarketplaceSources() ?? [];
        const enabledSources = configuredSources.filter((source) => source.enabled);

        if (enabledSources.length === 0) {
            return { tools: [], issues: [] };
        }

        const mergedTools = new Map<string, ToolRegistryEntry>();
        const issues: MarketplaceSourceIssue[] = [];
        const failures: string[] = [];
        let loadedSourceCount = 0;

        for (const source of enabledSources) {
            let result: { tools: ToolRegistryEntry[]; warning?: string };
            try {
                result = source.type === "builtin" ? await this.fetchBuiltinRegistryForSource(source) : { tools: await this.fetchRegistryFromMarketplaceUrl(source) };
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                const requiresSignIn = isMarketplaceSignInRequiredError(error);
                if (source.type === "private" && !requiresSignIn) {
                    // Needing to sign in is an expected state, not a telemetry-worthy failure.
                    this.reportMarketplaceFailure("private-source", error);
                }
                issues.push({ sourceId: source.id, sourceLabel: source.label, sourceType: source.type, severity: "error", message, ...(requiresSignIn ? { requiresSignIn } : {}) });
                failures.push(`${source.label}: ${message}`);
                continue;
            }

            loadedSourceCount++;
            if (result.warning) {
                issues.push({ sourceId: source.id, sourceLabel: source.label, sourceType: source.type, severity: "warning", message: result.warning });
            }

            result.tools.forEach((tool) => {
                const existingTool = mergedTools.get(tool.id);
                const shouldOverride = !existingTool || source.type === "private" || existingTool.marketplaceSourceType !== "private";
                if (!shouldOverride) {
                    return;
                }

                mergedTools.set(tool.id, {
                    ...tool,
                    marketplaceSourceId: source.id,
                    marketplaceSourceLabel: source.label,
                    marketplaceSourceType: source.type,
                });
            });
        }

        if (loadedSourceCount === 0) {
            throw new Error(failures.join("\n"));
        }

        return { tools: Array.from(mergedTools.values()), issues };
    }

    /**
     * Built-in marketplace: Supabase first, then the Azure Blob mirror. There is no bundled fallback in
     * production builds, so a failure is surfaced to the user instead of silently showing stale data.
     */
    private async fetchBuiltinRegistryForSource(_: MarketplaceSource): Promise<{ tools: ToolRegistryEntry[]; warning?: string }> {
        if (this.useLocalFallback && process.env.PPTB_TEST_MODE === "1" && process.env.PPTB_TEST_REGISTRY_PATH) {
            return { tools: await this.fetchLocalRegistry() };
        }

        if (this.useLocalFallback && process.env.PPTB_DEVELOPER_BUILD === "1") {
            return {
                tools: await this.fetchLocalRegistry(),
                warning: "Supabase credentials are not configured in this development build. Showing the bundled development registry.",
            };
        }

        let supabaseFailure: string;
        if (this.useLocalFallback || !this.supabase) {
            supabaseFailure = "the marketplace service is not configured in this build";
        } else {
            try {
                return { tools: await this.fetchRegistryFromSupabase() };
            } catch (error) {
                supabaseFailure = error instanceof Error ? error.message : String(error);
                this.reportMarketplaceFailure("supabase", error);
            }
        }

        if (!this.azureBlobBaseUrl) {
            throw new Error(`Could not load the marketplace: ${supabaseFailure}. No backup mirror is configured.`);
        }

        try {
            const tools = await this.fetchAzureBlobRegistry();
            logWarn("[ToolRegistry] Built-in marketplace loaded from the Azure Blob mirror after a Supabase failure");
            return {
                tools,
                warning: `The marketplace service is unavailable (${supabaseFailure}). Showing tools from the backup mirror; ratings, downloads, and the newest tools may be missing.`,
            };
        } catch (error) {
            this.reportMarketplaceFailure("azure-blob", error);
            const mirrorFailure = error instanceof Error ? error.message : String(error);
            throw new Error(`Could not load the marketplace: ${supabaseFailure}. The backup mirror also failed: ${mirrorFailure}`);
        }
    }

    /**
     * Capture a marketplace load failure in Sentry (throttled).
     * Private sources are customer-configured, so only error codes/status are sent — never the URL, host, label, or message.
     */
    private reportMarketplaceFailure(stage: "supabase" | "azure-blob" | "private-source", error: unknown): void {
        const message = error instanceof Error ? error.message : String(error);
        const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined) : undefined;
        const rawCode = (error as { code?: unknown } | null)?.code ?? cause?.code;
        const code = typeof rawCode === "string" ? rawCode : undefined;
        const statusCode = /HTTP (\d{3})/.exec(message)?.[1];
        const proxyFailureKind = (error as { proxyFailureKind?: unknown } | null)?.proxyFailureKind;

        const key = stage === "private-source" ? `${stage}|${code ?? statusCode ?? "unknown"}` : `${stage}|${message}`;
        const now = Date.now();
        const lastReportedAt = this.marketplaceFailureReportedAt.get(key);
        if (lastReportedAt !== undefined && now - lastReportedAt < ToolRegistryManager.MARKETPLACE_FAILURE_REPORT_INTERVAL_MS) {
            return;
        }
        this.marketplaceFailureReportedAt.set(key, now);

        logWarn(`[ToolRegistry] Marketplace ${stage} fetch failed`, stage === "private-source" ? { code, statusCode } : { code, statusCode, error: message });
        captureException(new Error(`Marketplace ${stage} fetch failed`), {
            tags: {
                component: "marketplace",
                marketplace_stage: stage,
                ...(typeof proxyFailureKind === "string" ? { proxy_failure: proxyFailureKind } : {}),
            },
            extra: stage === "private-source" ? { code, status_code: statusCode } : { code, status_code: statusCode, error_message: message },
        });
    }

    /** Set the provider used to acquire Entra tokens for authenticated marketplace sources. */
    setMarketplaceTokenProvider(provider: MarketplaceTokenProvider): void {
        this.marketplaceTokenProvider = provider;
    }

    /**
     * GET a registry index file and return its body. Rejects on non-200, network errors, and timeouts.
     * Non-200 errors carry `statusCode` and `wwwAuthenticate` so callers can answer bearer challenges.
     */
    private fetchRegistryJsonText(registryUrl: string, headers?: Record<string, string>): Promise<string> {
        const timeoutMs = ToolRegistryManager.REGISTRY_REQUEST_TIMEOUT_MS;
        return new Promise<string>((resolve, reject) => {
            const protocol = registryUrl.startsWith("https") ? https : http;
            const request = protocol.get(registryUrl, { ...this.getRequestOptions(registryUrl, timeoutMs), ...(headers ? { headers } : {}) }, (res) => {
                if (res.statusCode !== 200) {
                    res.resume();
                    reject(Object.assign(new Error(`Registry request failed (HTTP ${res.statusCode})`), { statusCode: res.statusCode, wwwAuthenticate: res.headers["www-authenticate"] }));
                    return;
                }
                const chunks: Buffer[] = [];
                res.on("data", (chunk: Buffer) => chunks.push(chunk));
                res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                res.on("error", reject);
            });
            request.on("timeout", () => {
                request.destroy(Object.assign(new Error(`Registry request timed out after ${timeoutMs / 1000} seconds`), { code: "ETIMEDOUT" }));
            });
            request.on("error", reject);
        });
    }

    /**
     * Acquire a token for an Entra-authenticated source and run the request with bearer headers.
     * A 401 bearer challenge naming a different tenant is answered once with a token for that tenant.
     */
    private async requestWithMarketplaceAuth<T>(source: MarketplaceSource, request: (headers: Record<string, string>) => Promise<T>): Promise<T> {
        if (!source.auth) {
            return request({});
        }
        if (!canSendMarketplaceToken(source.url, source)) {
            throw new Error("Marketplace authentication requires an HTTPS registry URL without embedded credentials.");
        }
        if (!this.marketplaceTokenProvider) {
            throw new Error("Microsoft Entra authentication is not available for marketplace sources.");
        }
        const token = await this.marketplaceTokenProvider(source, { interactive: false });
        try {
            return await request(buildMarketplaceAuthHeaders(token));
        } catch (error) {
            const status = (error as { statusCode?: number }).statusCode;
            const challengeTenant = status === 401 ? parseBearerChallengeTenantId((error as { wwwAuthenticate?: string }).wwwAuthenticate) : undefined;
            if (challengeTenant && challengeTenant !== source.auth.tenantId) {
                const retryToken = await this.marketplaceTokenProvider(source, { interactive: false, tenantId: challengeTenant });
                try {
                    return await request(buildMarketplaceAuthHeaders(retryToken));
                } catch (retryError) {
                    throw this.describeMarketplaceAuthFailure(retryError);
                }
            }
            throw this.describeMarketplaceAuthFailure(error);
        }
    }

    /** Translate authenticated-request failures into actionable messages. */
    private describeMarketplaceAuthFailure(error: unknown): unknown {
        const status = (error as { statusCode?: number }).statusCode;
        if (status === 403) {
            return new Error("Access denied (HTTP 403). The signed-in account needs read access to the storage (e.g. the Storage Blob Data Reader role).");
        }
        if (status === 401) {
            return new Error("Authentication was not accepted (HTTP 401). Verify the app registration, tenant and account access, then sign in again.");
        }
        return error;
    }

    private async fetchRegistryFromMarketplaceUrl(source: MarketplaceSource): Promise<ToolRegistryEntry[]> {
        if (!source.url) {
            throw new Error("No registry URL is configured for this marketplace source.");
        }

        const registryUrl = source.url;
        // Private source URLs are customer-specific; never include them in logs (logs are forwarded to Sentry).
        logInfo(`[ToolRegistry] Fetching registry from private marketplace source ${source.id}`);

        const rawJson = await this.requestWithMarketplaceAuth(source, (headers) => this.fetchRegistryJsonText(registryUrl, headers));

        let registryData: AzureBlobRegistryFile;
        try {
            registryData = JSON.parse(rawJson) as AzureBlobRegistryFile;
        } catch (parseError) {
            throw new Error(`The registry file is not valid JSON: ${(parseError as Error).message}`);
        }

        if (!registryData.tools || registryData.tools.length === 0) {
            logInfo(`[ToolRegistry] No tools found in marketplace source ${source.id}`);
            return [];
        }

        return registryData.tools
            .filter((tool) => tool.status === "active" || tool.status === "deprecated" || !tool.status)
            .map((tool) => ({
                id: tool.id,
                name: tool.name,
                description: tool.description,
                authors: this.normalizeAuthorList(tool.authors),
                version: tool.version,
                downloadUrl: this.resolveDownloadUrl(tool.downloadUrl || "", registryUrl),
                checksum: tool.checksum,
                size: tool.size,
                publishedAt: tool.publishedAt || tool.published_at || new Date().toISOString(),
                readmeUrl: tool.readme,
                repository: tool.repository,
                website: tool.homepage || tool.website,
                icon: tool.icon,
                categories: tool.tags,
                cspExceptions: tool.cspExceptions,
                features: tool.features,
                license: tool.license,
                status: (tool.status as "active" | "deprecated" | "archived" | undefined) || "active",
                minAPI: tool.minAPI,
                maturity: tool.maturity,
                marketplaceSourceId: source.id,
                marketplaceSourceLabel: source.label,
                marketplaceSourceType: source.type,
            }));
    }

    private async fetchRegistryFromSupabase(): Promise<ToolRegistryEntry[]> {
        try {
            logInfo(`[ToolRegistry] Fetching registry from Supabase (new schema)`);

            if (!this.supabase) {
                throw new Error("Supabase client is not initialized");
            }
            let { data: toolsData, error } = await this.supabase.from("tools_catalog").select(SUPABASE_CATALOG_COLUMNS).in("status", ["active", "deprecated"]).order("name", { ascending: true });

            if (error) {
                logWarn(`[ToolRegistry] Catalog relation query failed; retrying with view columns only: ${error.message}`);
                const fallbackResult = await this.supabase.from("tools_catalog").select("*").in("status", ["active", "deprecated"]).order("name", { ascending: true });
                toolsData = fallbackResult.data;
                error = fallbackResult.error;
            }

            if (error) {
                throw new Error(`Supabase registry query failed: ${error.message}`);
            }

            if (!toolsData || toolsData.length === 0) {
                logInfo(`[ToolRegistry] No tools found in registry`);
                return [];
            }

            const tools: ToolRegistryEntry[] = (toolsData as unknown as SupabaseTool[]).map(mapSupabaseToolRow);

            logInfo(`[ToolRegistry] Fetched ${tools.length} tools (enhanced) from Supabase registry`);
            return tools;
        } catch (error) {
            logError("[ToolRegistry] Failed to fetch registry from Supabase", error);
            throw new Error(`Failed to fetch registry: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Fetch the tool registry from an Azure Blob Storage container.
     * Expects a registry.json file at <azureBlobBaseUrl>/registry.json with the
     * same shape as the local registry.json fallback file.
     */
    private async fetchAzureBlobRegistry(): Promise<ToolRegistryEntry[]> {
        const registryUrl = `${this.azureBlobBaseUrl}/registry.json`;
        logInfo(`[ToolRegistry] Fetching registry from Azure Blob: ${registryUrl}`);

        const rawJson = await this.fetchRegistryJsonText(registryUrl);

        let registryData: AzureBlobRegistryFile;
        try {
            registryData = JSON.parse(rawJson) as AzureBlobRegistryFile;
        } catch (parseError) {
            throw new Error(`Failed to parse Azure Blob registry.json from ${registryUrl}: ${(parseError as Error).message}`);
        }

        if (!registryData.tools || registryData.tools.length === 0) {
            logInfo(`[ToolRegistry] No tools found in Azure Blob registry`);
            return [];
        }

        const tools: ToolRegistryEntry[] = registryData.tools
            .filter((tool) => tool.status === "active" || tool.status === "deprecated" || !tool.status)
            .map((tool) => ({
                id: tool.id,
                name: tool.name,
                description: tool.description,
                authors: this.normalizeAuthorList(tool.authors),
                version: tool.version,
                downloadUrl: this.resolveDownloadUrl(tool.downloadUrl || ""),
                checksum: tool.checksum,
                size: tool.size,
                publishedAt: tool.publishedAt || tool.published_at || new Date().toISOString(),
                readmeUrl: tool.readme,
                repository: tool.repository,
                website: tool.homepage || tool.website,
                icon: tool.icon,
                categories: tool.tags,
                cspExceptions: tool.cspExceptions,
                features: tool.features,
                license: tool.license,
                status: (tool.status as "active" | "deprecated" | "archived" | undefined) || "active",
                minAPI: tool.minAPI,
                maturity: tool.maturity,
            }));

        logInfo(`[ToolRegistry] Fetched ${tools.length} tools from Azure Blob registry`);
        return tools;
    }

    /**
     * Resolve a (potentially relative) download URL.
     * If the URL is already absolute (starts with http:// or https://) it is returned as-is.
     * Otherwise it is treated as a filename where the folder is derived by stripping the
     * `.tar.gz` extension from the filename, mirroring the per-tool folder layout used on
     * Azure Blob Storage (e.g. "my-tool-1.0.0.tar.gz" → "<base>/packages/my-tool-1.0.0/my-tool-1.0.0.tar.gz").
     * Returns an empty string when the URL is relative but azureBlobBaseUrl is not configured.
     */
    private resolveDownloadUrl(downloadUrl: string, baseUrl?: string): string {
        if (!downloadUrl) {
            logWarn("[ToolRegistry] Tool entry has no downloadUrl; tool cannot be installed from this registry source");
            return "";
        }
        if (downloadUrl.startsWith("http://") || downloadUrl.startsWith("https://")) {
            return downloadUrl;
        }

        if (baseUrl) {
            try {
                return new URL(downloadUrl, baseUrl).toString();
            } catch {
                // Fall back to the existing behavior below if the URL cannot be resolved.
            }
        }
        // Relative filename – resolve to <base>/packages/<folder>/<filename>
        // where <folder> = filename without the .tar.gz extension
        if (this.azureBlobBaseUrl) {
            const base = this.azureBlobBaseUrl.replace(/\/$/, "");
            const filename = downloadUrl.replace(/^\//, "");
            const folder = filename.replace(/\.tar\.gz$/, "");
            return `${base}/packages/${folder}/${filename}`;
        }
        // No base URL configured – cannot resolve
        logWarn(`[ToolRegistry] Cannot resolve relative download URL "${downloadUrl}": AZURE_BLOB_BASE_URL is not configured`);
        return "";
    }

    /**
     * Fetch the tool registry from the local registry.json file
     */
    private async fetchLocalRegistry(): Promise<ToolRegistryEntry[]> {
        try {
            const { tools: localTools, sourcePath } = loadOfflineMockRegistryTools();

            if (sourcePath) {
                logInfo(`[ToolRegistry] Fetching registry via mock utility from: ${sourcePath}`);
            } else {
                logWarn("[ToolRegistry] Offline mock registry source could not be resolved by utility");
            }

            if (!localTools.length) {
                logInfo("[ToolRegistry] No tools available from utility-managed offline mock registry");
                return [];
            }

            const tools: ToolRegistryEntry[] = this.mapLocalRegistryTools(localTools);

            logInfo(`[ToolRegistry] Fetched ${tools.length} tools from local registry`);
            return tools;
        } catch (error) {
            logError("[ToolRegistry] Failed to fetch local registry", error);
            throw new Error(`Failed to fetch local registry: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Normalize local-registry rows into runtime tool entries.
     */
    private mapLocalRegistryTools(localTools: OfflineMockRegistryTool[]): ToolRegistryEntry[] {
        return localTools
            .filter((tool) => tool.status === "active" || tool.status === "deprecated" || !tool.status)
            .map((tool) => ({
                id: tool.id,
                name: tool.name,
                description: tool.description,
                authors: this.normalizeAuthorList(tool.authors),
                version: tool.version,
                icon: tool.icon,
                downloadUrl: this.resolveDownloadUrl(tool.downloadUrl),
                checksum: tool.checksum,
                size: tool.size,
                publishedAt: tool.publishedAt || new Date().toISOString(),
                tags: tool.tags,
                readmeUrl: tool.readme,
                repository: tool.repository,
                website: tool.homepage,
                cspExceptions: tool.cspExceptions,
                features: tool.features,
                license: tool.license,
                status: (tool.status as "active" | "deprecated" | "archived" | undefined) || "active",
                minAPI: tool.minAPI,
                maturity: tool.maturity,
            }));
    }

    /**
     * Normalize legacy/malformed author values into a string array.
     */
    private normalizeAuthorList(authors: unknown): string[] | undefined {
        if (Array.isArray(authors)) {
            const normalized = authors.filter((a): a is string => typeof a === "string" && a.trim().length > 0);
            return normalized.length ? normalized : undefined;
        }

        if (typeof authors === "string" && authors.trim().length > 0) {
            const splitAuthors = authors
                .split(",")
                .map((a) => a.trim())
                .filter((a) => a.length > 0);
            return splitAuthors.length ? splitAuthors : [authors.trim()];
        }

        return undefined;
    }

    /**
     * Bearer headers for downloading from an Entra-authenticated source.
     * Only issued when the download URL is on the same HTTPS host as the source registry.
     */
    private async getDownloadAuthHeaders(tool: ToolRegistryEntry, downloadUrl: string): Promise<Record<string, string> | undefined> {
        if (!tool.marketplaceSourceId || !this.marketplaceTokenProvider) {
            return undefined;
        }
        const source = this.settingsManager?.getMarketplaceSources().find((candidate) => candidate.id === tool.marketplaceSourceId);
        if (!source?.auth || !canSendMarketplaceToken(downloadUrl, source)) {
            return undefined;
        }
        const token = await this.marketplaceTokenProvider(source, { interactive: false });
        return buildMarketplaceAuthHeaders(token);
    }

    /**
     * Download a tool from the registry
     */
    async downloadTool(tool: ToolRegistryEntry, toolPath = path.join(this.toolsDirectory, tool.id)): Promise<string> {
        const downloadPath = `${toolPath}.tar.gz`;

        logInfo(`[ToolRegistry] Downloading tool ${tool.id} from ${tool.downloadUrl}`);
        const authHeaders = await this.getDownloadAuthHeaders(tool, tool.downloadUrl);

        return new Promise((resolve, reject) => {
            const protocol = tool.downloadUrl.startsWith("https") ? https : http;

            protocol
                .get(tool.downloadUrl, { ...this.getRequestOptions(tool.downloadUrl), ...(authHeaders ? { headers: authHeaders } : {}) }, (res) => {
                    if (res.statusCode === 302 || res.statusCode === 301) {
                        // Handle redirects
                        const redirectUrl = res.headers.location;
                        if (redirectUrl) {
                            logInfo(`[ToolRegistry] Following redirect to ${redirectUrl}`);
                            const redirectProtocol = redirectUrl.startsWith("https") ? https : http;
                            // Never forward bearer tokens across hosts; re-resolve them for the redirect target.
                            void this.getDownloadAuthHeaders(tool, redirectUrl)
                                .then((redirectAuthHeaders) => {
                                    redirectProtocol
                                        .get(redirectUrl, { ...this.getRequestOptions(redirectUrl), ...(redirectAuthHeaders ? { headers: redirectAuthHeaders } : {}) }, (redirectRes) => {
                                            this.handleDownloadResponse(redirectRes, downloadPath, toolPath, resolve, reject);
                                        })
                                        .on("error", reject);
                                })
                                .catch(reject);
                        } else {
                            reject(new Error("Redirect without location header"));
                        }
                    } else {
                        this.handleDownloadResponse(res, downloadPath, toolPath, resolve, reject);
                    }
                })
                .on("error", (error) => {
                    reject(new Error(`Failed to download tool: ${error.message}`));
                });
        });
    }

    /**
     * Handle the download response
     */
    private handleDownloadResponse(res: http.IncomingMessage, downloadPath: string, toolPath: string, resolve: (path: string) => void, reject: (error: Error) => void): void {
        if (res.statusCode !== 200) {
            reject(new Error(`Failed to download: HTTP ${res.statusCode}`));
            return;
        }

        try {
            const fileStream = createWriteStream(downloadPath);

            pipeline(res, fileStream)
                .then(() => {
                    logInfo(`[ToolRegistry] Download complete, extracting to ${toolPath}`);
                    this.extractTool(downloadPath, toolPath)
                        .then(() => {
                            // Clean up download file
                            fs.unlinkSync(downloadPath);
                            resolve(toolPath);
                        })
                        .catch(reject);
                })
                .catch((error) => {
                    reject(new Error(`Download failed: ${error.message}`));
                });
        } catch (err) {
            reject(new Error(`Failed to download tool: ${err}`));
        }
    }

    /**
     * Extract a downloaded tool archive
     */
    private async extractTool(archivePath: string, targetPath: string): Promise<void> {
        // For now, we'll use Node's zlib and tar modules
        // Use spawn instead of exec to prevent command injection
        // eslint-disable-next-line @typescript-eslint/no-var-requires
        const { spawn } = require("child_process");

        try {
            // Ensure target directory exists
            if (!fs.existsSync(targetPath)) {
                fs.mkdirSync(targetPath, { recursive: true });
            }

            // Use tar command to extract (works on Unix and modern Windows)
            // Pass arguments separately to prevent command injection
            await new Promise<void>((resolve, reject) => {
                const tar = spawn("tar", ["-xzf", archivePath, "-C", targetPath]);

                let stderr = "";
                tar.stderr.on("data", (data: Buffer) => {
                    stderr += data.toString();
                });

                tar.on("close", (code: number | null) => {
                    if (code === 0) {
                        resolve();
                    } else {
                        reject(new Error(`tar extraction failed with code ${code}: ${stderr}`));
                    }
                });

                tar.on("error", (err: Error) => {
                    reject(err);
                });
            });

            logInfo(`[ToolRegistry] Tool extracted successfully to ${targetPath}`);
        } catch (error) {
            throw new Error(`Failed to extract tool: ${error}`);
        }
    }

    /**
     * Install a tool from the registry
     */
    async installTool(toolId: string): Promise<ToolManifest> {
        // Fetch registry
        const registry = await this.fetchRegistry();

        // Find tool
        const tool = registry.find((t) => t.id === toolId);
        if (!tool) {
            throw new Error(`Tool ${toolId} not found in registry`);
        }

        const installPath = path.join(this.toolsDirectory, tool.id);
        const stagingPath = fs.mkdtempSync(path.join(path.dirname(installPath), ".pptb-install-"));
        try {
            return await this.installStagedTool(tool, stagingPath, installPath);
        } finally {
            fs.rmSync(stagingPath, { recursive: true, force: true });
            fs.rmSync(`${stagingPath}.tar.gz`, { force: true });
        }
    }

    /**
     * npm-published archives (npm pack/publish) wrap the tool in a single folder, conventionally "package/".
     * When the extracted root has no package.json but consists of exactly one directory that contains one,
     * hoist that directory's contents so the tool is laid out the same way as directly-packed archives.
     */
    private normalizeExtractedToolLayout(toolPath: string): void {
        if (fs.existsSync(path.join(toolPath, "package.json"))) return;
        const entries = fs.readdirSync(toolPath, { withFileTypes: true });
        const wrapper = entries[0];
        if (entries.length !== 1 || !wrapper.isDirectory() || !fs.existsSync(path.join(toolPath, wrapper.name, "package.json"))) return;

        // Rename the wrapper first so hoisted entries can reuse its name (e.g. package/package).
        const stagingName = path.join(toolPath, ".pptb-wrapper");
        fs.renameSync(path.join(toolPath, wrapper.name), stagingName);
        for (const entry of fs.readdirSync(stagingName)) {
            fs.renameSync(path.join(stagingName, entry), path.join(toolPath, entry));
        }
        fs.rmdirSync(stagingName);
    }

    private async installStagedTool(tool: ToolRegistryEntry, toolPath: string, installPath: string): Promise<ToolManifest> {
        const toolId = tool.id;
        await this.downloadTool(tool, toolPath);
        this.normalizeExtractedToolLayout(toolPath);

        // Load tool metadata from package.json
        const packageJsonPath = path.join(toolPath, "package.json");
        if (!fs.existsSync(packageJsonPath)) {
            throw new Error(`Tool ${toolId} is missing package.json`);
        }

        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8"));
        validateToolPackageKind(packageJson);
        const workers = readWorkerMetadata(toolPath, packageJson);
        if (workers && tool.minAPI !== undefined && tool.minAPI !== packageJson.features.minAPI) {
            throw new Error("Registry minAPI does not match worker package.json features.minAPI");
        }

        // Read optional pptb.config.json for invocation capabilities
        let capabilities: string[] | undefined;
        let mcpHeadlessEnabled = false;
        const pptbConfigPath = path.join(toolPath, "pptb.config.json");
        if (fs.existsSync(pptbConfigPath)) {
            try {
                const pptbConfig = JSON.parse(fs.readFileSync(pptbConfigPath, "utf-8"));
                const caps = pptbConfig?.invocation?.capabilities;
                if (Array.isArray(caps) && caps.length > 0) {
                    capabilities = (caps as unknown[]).filter((c): c is string => typeof c === "string" && c.trim().length > 0);
                }

                const agentsConfig = pptbConfig?.agents;
                if (agentsConfig && typeof agentsConfig === "object" && !Array.isArray(agentsConfig)) {
                    const agentsRecord = agentsConfig as Record<string, unknown>;
                    const invokable = agentsRecord.invokable === true;
                    const supportsHeadlessFlag = agentsRecord.headless === true;
                    const executionModes = agentsRecord.executionModes;
                    const supportsHeadlessExecutionMode = Array.isArray(executionModes) && executionModes.some((mode) => mode === "headless");

                    mcpHeadlessEnabled = invokable && (supportsHeadlessFlag || supportsHeadlessExecutionMode);
                }
            } catch (err) {
                logWarn(`[ToolRegistry] Could not read pptb.config.json for ${toolId}`, err);
            }
        }

        // Validate declared capabilities against the known registry (warn on unknown tags)
        if (capabilities && capabilities.length > 0) {
            const knownTags = await this.getKnownCapabilityTags();
            const knownTagSet = new Set(knownTags.map((t) => t.tag));
            const unknownCaps = capabilities.filter((c) => !knownTagSet.has(c));
            if (unknownCaps.length > 0) {
                logWarn(`[ToolRegistry] Tool ${toolId} declares unrecognised capability tags: ${unknownCaps.join(", ")}. Ensure these tags exist in the capability registry or check for typos.`);
            }
        }

        // Extract version information from registry (Supabase)
        // These are pre-processed during tool intake and stored in the database
        const minAPI: string | undefined = workers ? packageJson.features.minAPI : tool.minAPI;

        // Log if version info is missing (informational only, tools will still work as legacy)
        if (!minAPI) {
            logInfo(`[ToolRegistry] Tool ${toolId} does not have version information in registry. Tool will be treated as compatible with all versions (legacy behavior).`);
        }

        // Create manifest
        // Normalize authors list: prefer registry contributors, fallback to package.json author
        let authors: string[] | undefined = tool.authors;
        const pkgAuthor = packageJson?.author;
        if ((!authors || authors.length === 0) && pkgAuthor) {
            if (typeof pkgAuthor === "string") {
                authors = [pkgAuthor];
            } else if (typeof pkgAuthor === "object" && typeof pkgAuthor.name === "string") {
                authors = [pkgAuthor.name];
            }
        }

        const manifest: ToolManifest = {
            id: tool.id || packageJson.name,
            packageName: packageJson.name,
            name: tool.name || packageJson.displayName || packageJson.name,
            version: tool.version || packageJson.version,
            description: tool.description || packageJson.description,
            authors,
            icon: tool.icon || packageJson.icon,
            installPath,
            installedAt: new Date().toISOString(),
            source: "registry",
            sourceUrl: tool.downloadUrl,
            readmeUrl: tool.readmeUrl,
            cspExceptions: tool.cspExceptions || packageJson.cspExceptions, // Include CSP exceptions
            features: {
                ...(tool.features || packageJson.features),
                ...(packageJson.features?.apis
                    ? {
                          apis: packageJson.features.apis,
                          enabledForPowerPlatformAPI: packageJson.features.enabledForPowerPlatformAPI,
                      }
                    : {}),
            },
            categories: tool.categories,
            license: tool.license || packageJson.license,
            size: tool.size,
            status: tool.status,
            repository: tool.repository, // Include repository URL from registry
            website: tool.website, // Include website URL from registry
            createdAt: tool.createdAt,
            publishedAt: tool.publishedAt,
            minAPI,
            mcpHeadlessEnabled: tool.mcpHeadlessEnabled ?? mcpHeadlessEnabled,
            capabilities, // Invocation capability tags from pptb.config.json
            workers,
            marketplaceSourceId: tool.marketplaceSourceId,
            marketplaceSourceLabel: tool.marketplaceSourceLabel,
            marketplaceSourceType: tool.marketplaceSourceType,
            maturity: tool.maturity,
        };

        // Save to manifest file
        const backupPath = `${toolPath}-backup`;
        const previousManifest = fs.existsSync(this.manifestPath) ? fs.readFileSync(this.manifestPath) : undefined;
        let backedUp = false;
        let promoted = false;
        try {
            if (fs.existsSync(installPath)) {
                fs.renameSync(installPath, backupPath);
                backedUp = true;
            }
            fs.renameSync(toolPath, installPath);
            promoted = true;
            await this.saveManifest(manifest);
        } catch (error) {
            if (promoted) fs.rmSync(installPath, { recursive: true, force: true });
            if (backedUp) fs.renameSync(backupPath, installPath);
            if (promoted) {
                if (previousManifest) fs.writeFileSync(this.manifestPath, previousManifest);
                else fs.rmSync(this.manifestPath, { force: true });
            }
            throw error;
        }
        if (backedUp) {
            try {
                fs.rmSync(backupPath, { recursive: true, force: true });
            } catch (error) {
                logWarn(`[ToolRegistry] Could not remove installation backup ${backupPath}`, error);
            }
        }

        logInfo(`[ToolRegistry] Tool ${toolId} installed successfully`);
        this.emit("tool:installed", manifest);

        // Track the download (async, don't wait for completion)
        this.trackToolDownload(toolId).catch((error) => {
            logError("[ToolRegistry] Failed to track download asynchronously", error);
        });

        return manifest;
    }

    /**
     * Uninstall a tool
     */
    async uninstallTool(toolId: string): Promise<void> {
        const manifest = await this.getInstalledManifest(toolId);
        if (!manifest) {
            throw new Error(`Tool ${toolId} is not installed`);
        }

        // Remove tool directory
        if (fs.existsSync(manifest.installPath) && (manifest.source === "registry" || manifest.source === "npm")) {
            fs.rmSync(manifest.installPath, { recursive: true, force: true });
        }

        // Remove from manifest
        await this.removeFromManifest(toolId);

        logInfo(`[ToolRegistry] Tool ${toolId} uninstalled successfully`);
        this.emit("tool:uninstalled", toolId);
    }

    /**
     * Get list of installed tools
     */
    async getInstalledTools(): Promise<ToolManifest[]> {
        return this.readInstalledManifest();
    }

    getInstalledToolsSync(): ToolManifest[] {
        return this.readInstalledManifest();
    }

    getInstalledManifestSync(toolId: string): ToolManifest | null {
        const tools = this.readInstalledManifest();
        return tools.find((tool) => tool.id === toolId) || null;
    }

    /**
     * Like getInstalledManifestSync, but throws when the manifest cannot be read or parsed so callers
     * can distinguish "not installed" from "installation state unknown".
     */
    getInstalledManifestStrict(toolId: string): ToolManifest | null {
        if (!fs.existsSync(this.manifestPath)) {
            return null;
        }
        const parsed = JSON.parse(fs.readFileSync(this.manifestPath, "utf-8")) as { tools?: Record<string, unknown>[] };
        const entry = (parsed.tools ?? []).find((candidate) => candidate?.id === toolId);
        return entry ? this.normalizeManifestEntry(entry) : null;
    }

    private readInstalledManifest(): ToolManifest[] {
        if (!fs.existsSync(this.manifestPath)) {
            return [];
        }

        try {
            const data = fs.readFileSync(this.manifestPath, "utf-8");
            const manifest = JSON.parse(data);
            const tools: Record<string, unknown>[] = manifest.tools || [];
            return tools.flatMap((entry) => {
                try {
                    return [this.normalizeManifestEntry(entry)];
                } catch (error) {
                    logError("[ToolRegistry] Invalid installed tool metadata", error);
                    return [];
                }
            });
        } catch (error) {
            logError("[ToolRegistry] Failed to read manifest", error);
            return [];
        }
    }

    private normalizeManifestEntry(entry: Record<string, unknown>): ToolManifest {
        const manifestEntry = entry as unknown as ToolManifest & { tags?: string[]; author?: string | { name?: string }; readme?: string };
        const categories = (manifestEntry.categories as string[] | undefined) ?? (manifestEntry as unknown as { tags?: string[] }).tags ?? [];
        let packageName = manifestEntry.packageName;
        let authors: string[] | undefined = this.normalizeAuthorList((manifestEntry as unknown as { authors?: unknown }).authors);
        const legacyAuthor = (manifestEntry as unknown as { author?: string | { name?: string } }).author;

        if (!packageName && typeof manifestEntry.installPath === "string") {
            try {
                const toolsRoot = fs.realpathSync(this.toolsDirectory);
                const installPath = fs.realpathSync(manifestEntry.installPath);
                const relativeInstallPath = path.relative(toolsRoot, installPath);
                const isWithinToolsDirectory = relativeInstallPath !== "" && !relativeInstallPath.startsWith(`..${path.sep}`) && relativeInstallPath !== ".." && !path.isAbsolute(relativeInstallPath);

                if (isWithinToolsDirectory) {
                    const packageJsonPath = fs.realpathSync(path.join(installPath, "package.json"));
                    const relativePackageJsonPath = path.relative(installPath, packageJsonPath);
                    const isWithinInstallPath =
                        relativePackageJsonPath !== "" && !relativePackageJsonPath.startsWith(`..${path.sep}`) && relativePackageJsonPath !== ".." && !path.isAbsolute(relativePackageJsonPath);
                    const packageJsonStats = fs.statSync(packageJsonPath);

                    if (isWithinInstallPath && packageJsonStats.isFile() && packageJsonStats.size <= 1_048_576) {
                        const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")) as { name?: unknown };
                        if (typeof packageJson.name === "string" && packageJson.name.length > 0) {
                            packageName = packageJson.name;
                        }
                    }
                }
            } catch {
                // Legacy manifests may reference packages that are no longer present.
            }
        }

        if ((!authors || authors.length === 0) && legacyAuthor) {
            if (typeof legacyAuthor === "string") {
                authors = [legacyAuthor];
            } else if (typeof legacyAuthor === "object" && typeof legacyAuthor.name === "string") {
                authors = [legacyAuthor.name];
            }
        }

        return {
            id: manifestEntry.id,
            packageName,
            name: manifestEntry.name,
            version: manifestEntry.version,
            description: manifestEntry.description,
            authors,
            icon: manifestEntry.icon,
            installPath: manifestEntry.installPath,
            installedAt: manifestEntry.installedAt,
            source: manifestEntry.source,
            sourceUrl: manifestEntry.sourceUrl,
            readmeUrl: manifestEntry.readmeUrl || manifestEntry.readme,
            cspExceptions: manifestEntry.cspExceptions,
            features: manifestEntry.features,
            categories,
            license: manifestEntry.license,
            status: manifestEntry.status,
            repository: manifestEntry.repository,
            website: manifestEntry.website,
            size: manifestEntry.size,
            downloads: manifestEntry.downloads,
            rating: manifestEntry.rating,
            mau: manifestEntry.mau,
            publishedAt: manifestEntry.publishedAt,
            createdAt: manifestEntry.createdAt,
            minAPI: manifestEntry.minAPI,
            mcpHeadlessEnabled: manifestEntry.mcpHeadlessEnabled,
            capabilities: manifestEntry.capabilities,
            workers: Object.prototype.hasOwnProperty.call(entry, "workers") ? normalizeWorkerMetadata(entry.workers, manifestEntry.minAPI) : undefined,
            marketplaceSourceId: manifestEntry.marketplaceSourceId,
            marketplaceSourceLabel: manifestEntry.marketplaceSourceLabel,
            marketplaceSourceType: manifestEntry.marketplaceSourceType,
            maturity: manifestEntry.maturity,
        };
    }

    canFetchRemoteAnalytics(): boolean {
        return !this.useLocalFallback && !!this.supabase;
    }

    async fetchAnalytics(toolIds: string[]): Promise<Map<string, SupabaseAnalyticsRow>> {
        const map = new Map<string, SupabaseAnalyticsRow>();
        if (!this.canFetchRemoteAnalytics() || !toolIds.length) {
            return map;
        }

        try {
            const { data, error } = await this.supabase!.from("tools_catalog").select("id, tool_analytics(downloads,rating,mau)").in("id", toolIds);

            if (error) {
                logError(`[ToolRegistry] Failed to fetch analytics: ${(error as Error).message}`);
                return map;
            }

            (data || []).forEach((row: any) => {
                const analytics = Array.isArray(row.tool_analytics) ? row.tool_analytics[0] : row.tool_analytics;
                if (analytics) {
                    map.set(row.id as string, {
                        downloads: getOptionalAnalyticsNumber(analytics.downloads),
                        rating: getOptionalAnalyticsNumber(analytics.rating),
                        mau: getOptionalAnalyticsNumber(analytics.mau),
                    });
                }
            });
        } catch (error) {
            logError("[ToolRegistry] Error fetching analytics", error);
        }

        return map;
    }

    /**
     * Get installed manifest for a specific tool
     */
    async getInstalledManifest(toolId: string): Promise<ToolManifest | null> {
        const tools = await this.getInstalledTools();
        return tools.find((t) => t.id === toolId) || null;
    }

    /**
     * Save tool manifest
     */
    async saveDevelopmentTool(tool: Tool, installPath: string, source: "npm" | "local"): Promise<void> {
        const metadata = { ...tool };
        delete metadata.localPath;
        delete metadata.npmPackageName;
        delete metadata.isSupported;
        await this.saveManifest({ ...metadata, packageName: tool.npmPackageName, installPath, source, installedAt: new Date().toISOString() });
    }

    private async saveManifest(toolManifest: ToolManifest): Promise<void> {
        const tools = await this.getInstalledTools();

        // Remove existing entry if present
        const filtered = tools.filter((t) => t.id !== toolManifest.id);
        // Do not persist transient analytics fields
        const sanitizedManifest = { ...toolManifest } as Partial<ToolManifest>;
        delete (sanitizedManifest as any).downloads;
        delete (sanitizedManifest as any).rating;
        delete (sanitizedManifest as any).mau;

        filtered.push(sanitizedManifest as ToolManifest);

        const manifest = {
            version: "1.0",
            tools: filtered,
        };

        fs.writeFileSync(this.manifestPath, JSON.stringify(manifest, null, 2));
    }

    /**
     * Remove tool from manifest
     */
    private async removeFromManifest(toolId: string): Promise<void> {
        const tools = await this.getInstalledTools();
        const filtered = tools.filter((t) => t.id !== toolId);

        const manifest = {
            version: "1.0",
            tools: filtered,
        };

        fs.writeFileSync(this.manifestPath, JSON.stringify(manifest, null, 2));
    }

    async removeInstalledManifest(toolId: string): Promise<void> {
        if (this.getInstalledManifestSync(toolId)) await this.removeFromManifest(toolId);
    }

    /**
     * Check for tool updates
     */
    async checkForUpdates(toolId: string): Promise<{ hasUpdate: boolean; latestVersion?: string }> {
        const installed = await this.getInstalledManifest(toolId);
        if (!installed) {
            return { hasUpdate: false };
        }

        const registry = await this.fetchRegistry();
        const registryTool = registry.find((t) => t.id === toolId);

        if (!registryTool) {
            return { hasUpdate: false };
        }

        const hasUpdate = compareVersions(registryTool.version, installed.version) > 0;
        return {
            hasUpdate,
            latestVersion: registryTool.version,
        };
    }

    /**
     * Update Supabase credentials (if needed)
     */
    updateSupabaseClient(url: string, key: string): void {
        const proxyFetch = this.proxyManager?.createProxyAwareFetch();
        this.supabase = proxyFetch ? createClient(url, key, { global: { fetch: proxyFetch } }) : createClient(url, key);
        this.useLocalFallback = false;
        logInfo(`[ToolRegistry] Supabase client updated`);
    }

    /**
     * Track a tool download
     * Increments the download count for the tool in the analytics table
     * @param toolId - The unique identifier of the tool
     */
    async trackToolDownload(toolId: string): Promise<void> {
        // Skip tracking if using local fallback (no Supabase)
        if (this.useLocalFallback || !this.supabase) {
            logInfo(`[ToolRegistry] Skipping download tracking (no Supabase connection)`);
            return;
        }

        try {
            logInfo(`[ToolRegistry] Tracking download for tool: ${toolId}`);

            // Use the atomic DB-side RPC to avoid read-modify-write race conditions
            // when multiple machines download the same tool concurrently.
            const { error } = await this.supabase.rpc("increment_tool_downloads", { p_tool_id: toolId });

            if (error) {
                // Supabase errors are plain objects, not Error instances — convert so the message
                // is always visible in logs and Sentry instead of appearing as "[object Object]".
                throw new Error(error.message ?? JSON.stringify(error));
            }

            logInfo(`[ToolRegistry] Download tracked successfully for ${toolId}`);
        } catch (error) {
            // Log but don't throw - analytics failures shouldn't break tool installation
            logError(`[ToolRegistry] Failed to track download for ${toolId}`, error);
            captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: { operation: "trackToolDownload" },
                extra: { toolId },
            });
        }
    }

    /**
     * Track tool usage for Monthly Active Users (MAU) analytics
     * Records a unique install-tool-month combination for MAU tracking
     * @param toolId - The unique identifier of the tool
     */
    async trackToolUsage(toolId: string): Promise<void> {
        // Skip tracking if using local fallback (no Supabase)
        if (this.useLocalFallback || !this.supabase) {
            logInfo(`[ToolRegistry] Skipping usage tracking (no Supabase connection)`);
            return;
        }

        // Skip if no install ID manager available
        if (!this.installIdManager) {
            logWarn(`[ToolRegistry] Skipping usage tracking (no InstallIdManager)`);
            return;
        }

        try {
            logInfo(`[ToolRegistry] Tracking usage for tool: ${toolId}`);

            // Get the install ID
            const installId = this.installIdManager.getInstallId();

            // Calculate current year-month for MAU tracking
            const now = new Date();
            const yearMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}`;

            // Single atomic RPC: upserts the usage row, recounts MAU, and updates tool_analytics
            // — all in one DB round-trip with no race conditions.
            const { error } = await this.supabase.rpc("track_tool_usage", {
                p_tool_id: toolId,
                p_install_id: installId,
                p_year_month: yearMonth,
                p_last_used_at: now.toISOString(),
            });

            if (error) {
                // Supabase errors are plain objects, not Error instances — convert so the message
                // is always visible in logs and Sentry instead of appearing as "[object Object]".
                throw new Error(error.message ?? JSON.stringify(error));
            }

            logInfo(`[ToolRegistry] Usage tracked successfully for ${toolId}`);
        } catch (error) {
            // Log but don't throw - analytics failures shouldn't break tool functionality
            logError(`[ToolRegistry] Failed to track usage for ${toolId}`, error);
            captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: { operation: "trackToolUsage" },
                extra: { toolId },
            });
        }
    }

    /**
     * Submit (or update) this install's star rating/comment for a tool via the
     * `submit_tool_rating` RPC, which upserts by install ID and recomputes the
     * aggregate rating/count server-side. Unlike the silent analytics trackers
     * above, failures are rethrown so the UI can show the user an error.
     */
    async submitToolRating(toolId: string, rating: number, comment?: string, toolVersion?: string): Promise<{ rating?: number; ratingCount?: number }> {
        if (!this.supabase || this.useLocalFallback) {
            throw new Error("Rating submission requires an online connection to the tool registry.");
        }
        if (!this.installIdManager) {
            throw new Error("Install ID is unavailable; cannot submit rating.");
        }

        const installId = this.installIdManager.getInstallId();

        try {
            logInfo(`[ToolRegistry] Submitting rating for tool: ${toolId}`);

            const { data, error } = await this.supabase.rpc("submit_tool_rating", {
                p_tool_id: toolId,
                p_install_id: installId,
                p_rating: rating,
                p_comment: comment ?? null,
                // Omitted when unknown so the payload stays compatible with callers/RPCs that predate tool_version.
                ...(toolVersion !== undefined ? { p_tool_version: toolVersion } : {}),
            });

            if (error) {
                // Supabase errors are plain objects, not Error instances — convert so the message
                // is always visible in logs and Sentry instead of appearing as "[object Object]".
                throw new Error(error.message ?? JSON.stringify(error));
            }

            const row = Array.isArray(data) ? data[0] : data;
            logInfo(`[ToolRegistry] Rating submitted successfully for ${toolId}`);
            return {
                rating: getOptionalAnalyticsNumber(row?.rating),
                ratingCount: getOptionalAnalyticsNumber(row?.rating_count),
            };
        } catch (error) {
            logError(`[ToolRegistry] Failed to submit rating for ${toolId}`, error);
            captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: { operation: "submitToolRating" },
                extra: { toolId, toolVersion },
            });
            throw error instanceof Error ? error : new Error(String(error));
        }
    }

    /**
     * Submit a user "Report a Concern" for a tool (spam, unsafe code, community-values violations, etc.).
     * The anon Supabase key only has INSERT rights on this table (no SELECT/UPDATE/DELETE), so reports
     * cannot be read back or tampered with by the client once submitted.
     */
    async submitConcernReport(report: ToolConcernReportSubmission): Promise<ToolConcernReportResult> {
        if (!this.supabase || this.useLocalFallback) {
            return { success: false, error: "Reporting requires an online connection to the tool registry." };
        }

        const installId = this.installIdManager?.getInstallId() ?? "unknown";

        try {
            logInfo(`[ToolRegistry] Submitting concern report for tool: ${report.toolId}`);

            const { error } = await this.supabase.from("tool_concern_reports").insert({
                tool_id: report.toolId,
                tool_name: report.toolName,
                tool_version: report.toolVersion ?? null,
                reason: report.reason,
                description: report.description ?? null,
                email: report.email ?? null,
                source: report.source,
                maturity: report.maturity ?? null,
                install_id: installId,
                app_version: app.getVersion(),
            });

            if (error) {
                throw new Error(error.message ?? JSON.stringify(error));
            }

            logInfo(`[ToolRegistry] Concern report submitted successfully for ${report.toolId}`);
            return { success: true };
        } catch (error) {
            logError(`[ToolRegistry] Failed to submit concern report for ${report.toolId}`, error);
            captureException(error instanceof Error ? error : new Error(String(error)), {
                tags: { operation: "submitConcernReport" },
                extra: { toolId: report.toolId },
            });
            return { success: false, error: error instanceof Error ? error.message : "Failed to submit report" };
        }
    }

    async fetchToolIdeas(): Promise<ToolIdea[]> {
        if (!this.supabase || this.useLocalFallback) {
            throw new Error("Tool ideas require an online connection to the tool registry.");
        }
        if (!this.installIdManager) {
            throw new Error("Install ID is unavailable; cannot load tool ideas.");
        }

        const { data, error } = await this.supabase.rpc("get_ideas", { p_install_id: this.installIdManager.getInstallId() });
        if (error) {
            throw new Error(error.message ?? JSON.stringify(error));
        }

        return mapIdeas(data);
    }

    async submitToolIdea(idea: ToolIdeaSubmission): Promise<void> {
        idea = validateIdeaSubmission(idea);
        if (!this.supabase || this.useLocalFallback) {
            throw new Error("Submitting a tool idea requires an online connection to the tool registry.");
        }
        if (!this.installIdManager) {
            throw new Error("Install ID is unavailable; cannot submit a tool idea.");
        }

        const { error } = await this.supabase.from("tool_ideas").insert({
            idea_type: idea.ideaType,
            title: idea.title.trim(),
            description: idea.description.trim(),
            email: idea.email?.trim() || null,
            install_id: this.installIdManager.getInstallId(),
            app_version: app.getVersion(),
        });
        if (error) {
            throw new Error(error.message ?? JSON.stringify(error));
        }
    }

    async upvoteToolIdea(ideaId: string): Promise<ToolIdeaUpvoteResult> {
        return this.changeToolIdeaVote(ideaId, "upvote_tool_idea");
    }

    async removeToolIdeaVote(ideaId: string): Promise<ToolIdeaUpvoteResult> {
        return this.changeToolIdeaVote(ideaId, "remove_tool_idea_vote");
    }

    private async changeToolIdeaVote(ideaId: string, rpc: "upvote_tool_idea" | "remove_tool_idea_vote"): Promise<ToolIdeaUpvoteResult> {
        if (!this.supabase || this.useLocalFallback) {
            throw new Error("Changing idea votes requires an online connection to the tool registry.");
        }
        if (!this.installIdManager) {
            throw new Error("Install ID is unavailable; cannot upvote a tool idea.");
        }
        validateIdeaId(ideaId);

        const { data, error } = await this.supabase.rpc(rpc, {
            p_idea_id: ideaId,
            p_install_id: this.installIdManager.getInstallId(),
        });
        if (error) {
            throw new Error(error.message ?? JSON.stringify(error));
        }

        return mapIdeaVoteResult(data);
    }

    /**
     * Fetch community resource links from the Supabase community_links table.
     * Returns null when Supabase is not configured or the query fails, so the caller
     * can fall back to bundled static data.
     */
    async fetchCommunityLinks(): Promise<CommunityLinksCollection | null> {
        if (!this.supabase || this.useLocalFallback) {
            return null;
        }

        try {
            logInfo("[ToolRegistry] Fetching community links from Supabase");

            const { data, error } = await this.supabase
                .from("community_links")
                .select("id, group_id, group_title, label, url, sort_order")
                .eq("is_active", true)
                .order("sort_order", { ascending: true });

            if (error) {
                throw new Error(`Supabase community_links query failed: ${error.message}`);
            }

            if (!data || data.length === 0) {
                logInfo("[ToolRegistry] No community links found in Supabase");
                const emptyCollection: CommunityLinksCollection = {
                    groups: [],
                };
                return emptyCollection;
            }

            // Transform flat rows into grouped structure
            const groupMap = new Map<string, CommunityLinksGroup>();
            const rows = data as SupabaseCommunityLink[];
            for (const row of rows) {
                if (typeof row.url !== "string" || !row.url.startsWith("https://")) {
                    logWarn("[ToolRegistry] Skipping community link with non-https URL", { id: row.id, url: row.url });
                    continue;
                }

                if (!groupMap.has(row.group_id)) {
                    groupMap.set(row.group_id, {
                        id: row.group_id,
                        title: row.group_title,
                        links: [],
                    });
                }

                const item: CommunityLinksItem = {
                    id: row.id,
                    label: row.label,
                    url: row.url,
                };
                groupMap.get(row.group_id)!.links.push(item);
            }

            const collection: CommunityLinksCollection = {
                groups: Array.from(groupMap.values()),
            };

            logInfo(`[ToolRegistry] Fetched ${data.length} community links in ${collection.groups.length} groups`);
            return collection;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            logWarn("[ToolRegistry] Failed to fetch community links from Supabase, caller should use local fallback", { error: errorMessage });
            return null;
        }
    }

    /**
     * Returns the list of known capability tags.
     *
     * On first call (or after the TTL expires) the list is fetched from the Supabase
     * `capability_tags` table and cached.  When Supabase is unavailable the built-in
     * fallback list (`BUILT_IN_CAPABILITY_TAGS`) is returned so validation and
     * auto-complete still work in offline scenarios.
     */
    async getKnownCapabilityTags(): Promise<CapabilityTagEntry[]> {
        const now = Date.now();
        if (this.capabilityTagsCache && now - this.capabilityTagsFetchedAtMs < ToolRegistryManager.CAPABILITY_TAGS_CACHE_TTL_MS) {
            return this.capabilityTagsCache;
        }

        try {
            const tags = await this.fetchKnownCapabilityTagsFromSupabase();
            if (tags !== null) {
                this.capabilityTagsCache = tags;
                this.capabilityTagsFetchedAtMs = now;
                return tags;
            }
        } catch (error) {
            logWarn("[ToolRegistry] Could not fetch capability tags from Supabase, using built-in fallback", { error: error instanceof Error ? error.message : String(error) });
        }

        // Supabase unavailable: update the timestamp so we do not retry on every subsequent call
        // while Supabase is down (rate-limit retries to once per TTL interval).
        // If a previous successful fetch populated the cache, keep returning it; otherwise fall back
        // to the built-in list so callers always receive a non-empty result.
        this.capabilityTagsFetchedAtMs = now;
        return this.capabilityTagsCache ?? BUILT_IN_CAPABILITY_TAGS;
    }

    /**
     * Fetches capability tags from the Supabase `capability_tags` table.
     * Returns `null` when Supabase is not configured or the query fails.
     */
    private async fetchKnownCapabilityTagsFromSupabase(): Promise<CapabilityTagEntry[] | null> {
        if (!this.supabase || this.useLocalFallback) {
            return null;
        }

        try {
            logInfo("[ToolRegistry] Fetching capability tags from Supabase");

            const { data, error } = await this.supabase.from("capability_tags").select("tag, description").eq("is_active", true).order("tag", { ascending: true });

            if (error) {
                throw new Error(`Supabase capability_tags query failed: ${error.message}`);
            }

            if (!data || data.length === 0) {
                logInfo("[ToolRegistry] No capability tags found in Supabase, using built-in fallback");
                return null;
            }

            const rows = data as SupabaseCapabilityTagRow[];
            const tags: CapabilityTagEntry[] = rows
                .filter((r) => typeof r.tag === "string" && r.tag.trim().length > 0)
                .map((r) => ({ tag: r.tag.trim(), description: typeof r.description === "string" ? r.description : "" }));

            logInfo(`[ToolRegistry] Fetched ${tags.length} capability tags from Supabase`);
            return tags;
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : String(error);
            logWarn("[ToolRegistry] Failed to fetch capability tags from Supabase", { error: errorMessage });
            return null;
        }
    }

    /**
     * Check whether an npm package has a beta (pre-release) dist-tag on the npm registry.
     * Uses the public npm registry REST API — no npm CLI required.
     * @param npmPackageName - the npm package name (e.g. "@pptoolbox/my-tool")
     * @returns an object with `hasBeta` flag and the `betaVersion` string when available
     */
    async checkBetaPackage(npmPackageName: string): Promise<{ hasBeta: boolean; betaVersion?: string }> {
        if (!npmPackageName || typeof npmPackageName !== "string") {
            return { hasBeta: false };
        }

        try {
            logInfo(`[ToolRegistry] Checking for beta package: ${npmPackageName}`);

            // encodeURIComponent handles both scoped (@org/name → %40org%2Fname) and plain names.
            const encodedName = encodeURIComponent(npmPackageName);

            const url = `https://registry.npmjs.org/-/package/${encodedName}/dist-tags`;

            const rawJson = await new Promise<string>((resolve, reject) => {
                https
                    .get(url, this.getRequestOptions(url, 10000), (res) => {
                        if (res.statusCode === 404) {
                            // Package not found on npm — no beta available
                            resolve("{}");
                            return;
                        }
                        if (res.statusCode !== 200) {
                            reject(new Error(`npm registry request failed: HTTP ${res.statusCode}`));
                            return;
                        }
                        const chunks: Buffer[] = [];
                        res.on("data", (chunk: Buffer) => chunks.push(chunk));
                        res.on("end", () => resolve(Buffer.concat(chunks).toString("utf-8")));
                        res.on("error", reject);
                    })
                    .on("error", reject)
                    .on("timeout", () => reject(new Error("npm registry request timed out")));
            });

            const distTags = JSON.parse(rawJson) as Record<string, string>;
            const betaVersion = distTags["beta"];

            if (betaVersion && typeof betaVersion === "string") {
                logInfo(`[ToolRegistry] Beta version found for ${npmPackageName}: ${betaVersion}`);
                return { hasBeta: true, betaVersion };
            }

            logInfo(`[ToolRegistry] No beta version found for ${npmPackageName}`);
            return { hasBeta: false };
        } catch (error) {
            logWarn(`[ToolRegistry] Failed to check beta package for ${npmPackageName}`, { error: error instanceof Error ? error.message : String(error) });
            return { hasBeta: false };
        }
    }
}
