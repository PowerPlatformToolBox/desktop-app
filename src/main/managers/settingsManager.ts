import { randomBytes } from "crypto";
import Store from "electron-store";
import { normalizeTelemetryConsent } from "../../common/telemetryConsent";
import {
    CspConsentRecord,
    DataverseHeaderConsentRecord,
    isExternalConnectionId,
    LastUsedToolConnectionInfo,
    LastUsedToolEntry,
    LastUsedToolUpdate,
    MarketplaceSource,
    MyToolRating,
    NativeWorkerConsentRecord,
    NuGetFeed,
    ProxySettings,
    TelemetryConsentChoice,
    ToolSettings,
    UserSettings,
} from "../../common/types";
import { buildPreviewFeatureFlags, isValidColorBorderThickness, MAX_COLOR_BORDER_THICKNESS, MIN_COLOR_BORDER_THICKNESS } from "../../common/types/settings";
import { AZURE_BLOB_BASE_URL } from "../constants";
import { isEntraAuthCapableMarketplaceUrl } from "../../common/utils/marketplace";
import { EncryptionManager } from "./encryptionManager";

/**
 * Generates a random authentication token for MCP server access
 * Returns a 32-character hex string
 */
function generateMcpAccessToken(): string {
    return randomBytes(16).toString("hex");
}

/**
 * Manages user settings using electron-store
 * Note: Connection management has been moved to ConnectionsManager
 */
export class SettingsManager {
    private store: Store<UserSettings>;
    private toolSettingsStore: Store<{ [toolId: string]: ToolSettings }>;
    private nativeWorkerConsentStore: Store<{ records: Record<string, NativeWorkerConsentRecord> }>;
    private encryptionManager?: EncryptionManager;

    constructor() {
        this.nativeWorkerConsentStore = new Store<{ records: Record<string, NativeWorkerConsentRecord> }>({
            name: "native-worker-consents",
            defaults: { records: {} },
        });
        this.store = new Store<UserSettings>({
            name: "user-settings",
            defaults: {
                theme: "system",
                language: "en",
                autoUpdate: true,
                terminalFont: "'Consolas', 'Monaco', 'Courier New', monospace",
                notificationDuration: 5000,
                showDebugMenu: false,
                deprecatedToolsVisibility: "hide-all",
                lastUsedTools: [],
                connections: [], // Kept for backwards compatibility, but use ConnectionsManager instead
                installedTools: [],
                favoriteTools: [],
                cspConsents: {}, // Track CSP consent for each tool
                dataverseHeaderConsents: {}, // Track Dataverse additional-header consent for each tool
                toolConnections: {}, // Map of toolId to connectionId
                toolSecondaryConnections: {}, // Map of toolId to secondary connectionId
                toolConnectionSlots: {}, // Canonical per-tool connection slot assignments
                connectionsSort: "last-used",
                restoreSessionOnStartup: true, // Reopen previously open tools on app start
                enableConnectionDoubleClickConnect: false, // Require explicit opt-in for double-click connect behavior
                keepMcpServerRunning: false, // Auto-start MCP server when tools open/reopen
                enablePreviewFeatures: false, // Show preview/experimental features in the UI
                previewFeatures: buildPreviewFeatureFlags(), // Per-feature preview toggles
                marketplaceSources: this.getDefaultMarketplaceSources(),
                proxy: {
                    mode: "auto",
                    manualProxyUrl: "",
                    noProxyList: [],
                    caBundlePath: "",
                },
            },
        });

        this.migratePreviewFeatureSettings();

        this.toolSettingsStore = new Store<{ [toolId: string]: ToolSettings }>({
            name: "tool-settings",
            defaults: {},
        });
    }

    /**
     * Migrate legacy global preview toggle into per-feature flags while preserving
     * existing per-feature settings for users already on newer versions.
     */
    private migratePreviewFeatureSettings(): void {
        const legacyEnablePreviewFeatures = this.store.get("enablePreviewFeatures");
        const currentPreviewFeatures = this.store.get("previewFeatures");
        const normalizedPreviewFeatures = buildPreviewFeatureFlags(currentPreviewFeatures, typeof legacyEnablePreviewFeatures === "boolean" ? legacyEnablePreviewFeatures : undefined);

        this.store.set("previewFeatures", normalizedPreviewFeatures);

        const hasAnyPreviewFeatureEnabled = Object.values(normalizedPreviewFeatures).some((enabled) => enabled === true);
        this.store.set("enablePreviewFeatures", hasAnyPreviewFeatureEnabled);
    }

    private getDefaultMarketplaceSources(): MarketplaceSource[] {
        return [
            {
                id: "builtin-pptb",
                type: "builtin",
                label: "Power Platform ToolBox marketplace",
                url: AZURE_BLOB_BASE_URL ? `${AZURE_BLOB_BASE_URL}/registry.json` : "",
                enabled: true,
                description: "Built-in public marketplace",
            },
        ];
    }

    private normalizeMarketplaceSources(sources?: MarketplaceSource[]): MarketplaceSource[] {
        const normalized = (sources || []).filter((source) => {
            if (!source?.id || !source?.label) {
                return false;
            }

            // The built-in source can be configured with an empty URL when AZURE_BLOB_BASE_URL is not set.
            if (source.id === "builtin-pptb") {
                return true;
            }

            return Boolean(source.url);
        });
        const builtIn = normalized.find((source) => source.id === "builtin-pptb");
        if (!builtIn) {
            normalized.unshift(this.getDefaultMarketplaceSources()[0]);
        }

        const normalizedSources = normalized.map((source, index) => {
            const type = source.type || (source.id === "builtin-pptb" ? "builtin" : "private");
            return {
                ...source,
                id: source.id || `marketplace-${index + 1}`,
                type,
                enabled: typeof source.enabled === "boolean" ? source.enabled : source.type === "builtin" ? true : false,
                auth: type === "private" ? this.normalizeMarketplaceSourceAuth(source.auth, source.url) : undefined,
            };
        });

        const builtInSource = normalizedSources.find((source) => source.id === "builtin-pptb");
        if (builtInSource) {
            const hasPrivateEnabledSource = normalizedSources.some((source) => source.id !== "builtin-pptb" && source.enabled);
            builtInSource.enabled = hasPrivateEnabledSource ? builtInSource.enabled : true;
        }

        return normalizedSources;
    }

    /** Keep only well-formed Entra auth configurations; anything else means the source is unauthenticated. */
    private normalizeMarketplaceSourceAuth(auth: MarketplaceSource["auth"], url: string): MarketplaceSource["auth"] {
        const clientId = typeof auth?.clientId === "string" ? auth.clientId.trim() : "";
        if (auth?.type !== "entra" || !clientId || !isEntraAuthCapableMarketplaceUrl(url)) {
            return undefined;
        }
        const tenantId = typeof auth.tenantId === "string" ? auth.tenantId.trim() : "";
        return { type: "entra", clientId, ...(tenantId ? { tenantId } : {}) };
    }

    private getMarketplaceSourcesFromStore(): MarketplaceSource[] {
        const storedSources = this.store.get("marketplaceSources");
        return this.normalizeMarketplaceSources(storedSources as MarketplaceSource[] | undefined);
    }

    private normalizeProxySettings(proxy?: ProxySettings): ProxySettings {
        const normalizedMode = proxy?.mode === "manual" || proxy?.mode === "none" ? proxy.mode : "auto";
        const normalizedNoProxyList = Array.isArray(proxy?.noProxyList)
            ? proxy?.noProxyList
                  .filter((entry): entry is string => typeof entry === "string")
                  .map((entry) => entry.trim())
                  .filter((entry) => entry.length > 0)
            : [];

        return {
            mode: normalizedMode,
            manualProxyUrl: typeof proxy?.manualProxyUrl === "string" ? proxy.manualProxyUrl.trim() : "",
            noProxyList: normalizedNoProxyList,
            caBundlePath: typeof proxy?.caBundlePath === "string" ? proxy.caBundlePath.trim() : "",
        };
    }

    private persistMarketplaceSources(sources: MarketplaceSource[]): void {
        this.store.set("marketplaceSources", this.normalizeMarketplaceSources(sources));
    }

    /**
     * Normalize registered NuGet feeds. Transient plaintext `password` values from the settings UI are
     * encrypted into `encryptedPassword` (safeStorage) and never persisted or returned in plaintext.
     */
    private normalizeNuGetFeeds(feeds?: NuGetFeed[]): NuGetFeed[] {
        const encryption = this.getEncryptionManager();
        const storedFeeds = this.store.get("nugetFeeds") ?? [];
        const normalized: NuGetFeed[] = [];
        for (const feed of feeds || []) {
            const url = typeof feed?.url === "string" ? feed.url.trim() : "";
            if (!url || !this.isValidNuGetFeedUrl(url)) continue;
            const id = typeof feed.id === "string" && feed.id.trim() ? feed.id.trim() : `nuget-feed-${normalized.length + 1}`;
            let auth: NuGetFeed["auth"];
            if (feed.auth?.type === "entra") {
                const clientId = typeof feed.auth.clientId === "string" ? feed.auth.clientId.trim() : "";
                const tenantId = typeof feed.auth.tenantId === "string" ? feed.auth.tenantId.trim() : "";
                if (clientId) auth = { type: "entra", clientId, ...(tenantId ? { tenantId } : {}) };
            } else if (feed.auth?.type === "basic") {
                const username = typeof feed.auth.username === "string" ? feed.auth.username.trim() : "";
                const password = typeof feed.auth.password === "string" ? feed.auth.password : "";
                const storedFeed = storedFeeds.find((candidate) => candidate.id === id && candidate.url === url);
                const savedPassword = storedFeed?.auth?.type === "basic" ? storedFeed.auth.encryptedPassword : undefined;
                const encryptedPassword = password ? encryption.encrypt(password) : savedPassword && savedPassword === feed.auth.encryptedPassword ? savedPassword : "";
                if (encryptedPassword) auth = { type: "basic", ...(username ? { username } : {}), encryptedPassword };
            }
            normalized.push({ id, url, ...(auth ? { auth } : {}) });
        }
        return normalized;
    }

    private isValidNuGetFeedUrl(url: string): boolean {
        try {
            const parsed = new URL(url);
            return parsed.protocol === "https:" && !parsed.username && !parsed.password && parsed.pathname.toLowerCase().endsWith("/index.json");
        } catch {
            return false;
        }
    }

    private getEncryptionManager(): EncryptionManager {
        if (!this.encryptionManager) {
            this.encryptionManager = new EncryptionManager();
        }
        return this.encryptionManager;
    }

    /** Registered NuGet feeds (with encrypted credentials) for .NET workers declaring a custom source. */
    getNuGetFeeds(): NuGetFeed[] {
        return this.normalizeNuGetFeeds(this.store.get("nugetFeeds") as NuGetFeed[] | undefined);
    }

    /** Decrypt the Basic-auth secret of a registered feed. Returns an empty string when none is stored. */
    decryptNuGetFeedPassword(feed: NuGetFeed): string {
        if (feed.auth?.type !== "basic" || !feed.auth.encryptedPassword) return "";
        return this.getEncryptionManager().decrypt(feed.auth.encryptedPassword);
    }

    getMarketplaceSources(): MarketplaceSource[] {
        return this.getMarketplaceSourcesFromStore();
    }

    addMarketplaceSource(source: MarketplaceSource): MarketplaceSource[] {
        const sources = this.getMarketplaceSourcesFromStore();
        const nextSources = [...sources, source];
        this.persistMarketplaceSources(nextSources);
        return this.getMarketplaceSources();
    }

    setBuiltinMarketplaceEnabled(enabled: boolean): void {
        const sources = this.getMarketplaceSourcesFromStore();
        const builtInIndex = sources.findIndex((source) => source.id === "builtin-pptb");
        if (builtInIndex === -1) {
            return;
        }

        const hasPrivateSource = sources.some((source) => source.id !== "builtin-pptb" && source.enabled);
        const nextEnabled = hasPrivateSource ? enabled : true;
        sources[builtInIndex] = {
            ...sources[builtInIndex],
            enabled: nextEnabled,
        };

        this.persistMarketplaceSources(sources);
    }

    /**
     * Get all user settings
     */
    getUserSettings(): UserSettings {
        const settings = this.store.store;
        return {
            ...settings,
            marketplaceSources: this.getMarketplaceSourcesFromStore(),
            nugetFeeds: this.getNuGetFeeds(),
            sentryTelemetryConsent: normalizeTelemetryConsent(settings.sentryTelemetryConsent),
            proxy: this.normalizeProxySettings(settings.proxy as ProxySettings | undefined),
        };
    }

    /**
     * Update user settings
     */
    updateUserSettings(settings: Partial<UserSettings>): void {
        for (const key of ["categoryColorThickness", "environmentColorThickness"] as const) {
            if (Object.prototype.hasOwnProperty.call(settings, key)) {
                this.validateColorBorderThickness(key, settings[key]);
            }
        }

        Object.entries(settings).forEach(([key, value]) => {
            if (key === "marketplaceSources" && Array.isArray(value)) {
                this.store.set(key as keyof UserSettings, this.normalizeMarketplaceSources(value as MarketplaceSource[]));
                return;
            }

            if (key === "nugetFeeds") {
                this.store.set("nugetFeeds", this.normalizeNuGetFeeds(value as NuGetFeed[] | undefined));
                return;
            }

            if (key === "sentryTelemetryConsent") {
                this.setSentryTelemetryConsent(normalizeTelemetryConsent(value));
                return;
            }

            if (key === "proxy") {
                this.store.set("proxy", this.normalizeProxySettings(value as ProxySettings | undefined));
                return;
            }

            this.store.set(key as keyof UserSettings, value);
        });
    }

    /**
     * Get a specific setting value
     */
    getSetting<K extends keyof UserSettings>(key: K): UserSettings[K] {
        return this.store.get(key);
    }

    /**
     * Set a specific setting value
     */
    setSetting<K extends keyof UserSettings>(key: K, value: UserSettings[K]): void {
        this.validateColorBorderThickness(key, value);

        if (key === "sentryTelemetryConsent") {
            this.setSentryTelemetryConsent(normalizeTelemetryConsent(value));
            return;
        }

        if (key === "nugetFeeds") {
            this.store.set("nugetFeeds", this.normalizeNuGetFeeds(value as NuGetFeed[] | undefined));
            return;
        }

        if (key === "proxy") {
            this.store.set("proxy", this.normalizeProxySettings(value as ProxySettings | undefined));
            return;
        }

        this.store.set(key, value);
    }

    private validateColorBorderThickness(key: keyof UserSettings, value: unknown): void {
        if ((key === "categoryColorThickness" || key === "environmentColorThickness") && !isValidColorBorderThickness(value)) {
            throw new RangeError(`${key} must be a whole number between ${MIN_COLOR_BORDER_THICKNESS} and ${MAX_COLOR_BORDER_THICKNESS} pixels.`);
        }
    }

    getSentryTelemetryConsent(): TelemetryConsentChoice | null {
        return normalizeTelemetryConsent(this.store.get("sentryTelemetryConsent"));
    }

    setSentryTelemetryConsent(consent: TelemetryConsentChoice | null): void {
        if (consent === null) {
            this.store.delete("sentryTelemetryConsent");
            return;
        }

        this.store.set("sentryTelemetryConsent", consent);
    }

    /**
     * Get tool-specific settings
     */
    getToolSettings(toolId: string): ToolSettings | undefined {
        return this.toolSettingsStore.get(toolId);
    }

    /**
     * Update tool-specific settings
     */
    updateToolSettings(toolId: string, settings: ToolSettings): void {
        this.toolSettingsStore.set(toolId, settings);
    }

    /**
     * Delete tool-specific settings
     */
    deleteToolSettings(toolId: string): void {
        this.toolSettingsStore.delete(toolId);
    }

    /**
     * Add an installed tool to the list
     */
    addInstalledTool(packageName: string): void {
        const installedTools = this.store.get("installedTools") || [];
        if (!installedTools.includes(packageName)) {
            installedTools.push(packageName);
            this.store.set("installedTools", installedTools);
        }
    }

    /**
     * Remove an installed tool from the list
     */
    removeInstalledTool(packageName: string): void {
        const installedTools = this.store.get("installedTools") || [];
        const filtered = installedTools.filter((t: string) => t !== packageName);
        this.store.set("installedTools", filtered);
    }

    /**
     * Get all installed tools
     */
    getInstalledTools(): string[] {
        return this.store.get("installedTools") || [];
    }

    /**
     * Add a tool to favorites
     */
    addFavoriteTool(toolId: string): void {
        const favoriteTools = this.store.get("favoriteTools") || [];
        if (!favoriteTools.includes(toolId)) {
            favoriteTools.push(toolId);
            this.store.set("favoriteTools", favoriteTools);
        }
    }

    /**
     * Remove a tool from favorites
     */
    removeFavoriteTool(toolId: string): void {
        const favoriteTools = this.store.get("favoriteTools") || [];
        const filtered = favoriteTools.filter((t: string) => t !== toolId);
        this.store.set("favoriteTools", filtered);
    }

    /**
     * Get all favorite tools
     */
    getFavoriteTools(): string[] {
        return this.store.get("favoriteTools") || [];
    }

    /**
     * Check if a tool is favorited
     */
    isFavoriteTool(toolId: string): boolean {
        const favoriteTools = this.store.get("favoriteTools") || [];
        return favoriteTools.includes(toolId);
    }

    /**
     * Toggle favorite status for a tool
     */
    toggleFavoriteTool(toolId: string): boolean {
        if (this.isFavoriteTool(toolId)) {
            this.removeFavoriteTool(toolId);
            return false;
        } else {
            this.addFavoriteTool(toolId);
            return true;
        }
    }

    /**
     * Get this install's own previously submitted rating/comment for a tool, if any
     */
    getMyToolRating(toolId: string): MyToolRating | undefined {
        const toolRatings = this.store.get("toolRatings") || {};
        return toolRatings[toolId];
    }

    /**
     * Persist this install's own rating/comment for a tool locally (for modal pre-fill)
     */
    setMyToolRating(toolId: string, rating: number, comment?: string): void {
        const toolRatings = this.store.get("toolRatings") || {};
        toolRatings[toolId] = comment ? { rating, comment } : { rating };
        this.store.set("toolRatings", toolRatings);
    }

    /**
     * Check whether this install has already submitted a concern report for a tool (local dedupe only)
     */
    hasReportedToolConcern(toolId: string): boolean {
        const reportedIds = this.store.get("reportedToolConcernIds") || [];
        return reportedIds.includes(toolId);
    }

    /**
     * Record that this install has submitted a concern report for a tool
     */
    addReportedToolConcern(toolId: string): void {
        const reportedIds = this.store.get("reportedToolConcernIds") || [];
        if (!reportedIds.includes(toolId)) {
            this.store.set("reportedToolConcernIds", [...reportedIds, toolId]);
        }
    }

    /**
     * Check if CSP consent has been granted for a tool
     */
    hasCspConsent(toolId: string): boolean {
        const cspConsents = this.store.get("cspConsents") || {};
        return cspConsents[toolId]?.allowed === true;
    }

    /**
     * Grant CSP consent for a tool
     * @param toolId - The tool ID
     * @param requiredDomains - The required (non-optional) domains at the time of consent
     * @param approvedOptionalDomains - Optional domains approved by the user (empty means none approved)
     * @param seenOptionalDomains - All optional domains presented to the user (approved or declined), used for re-consent detection
     */
    grantCspConsent(toolId: string, requiredDomains: string[] = [], approvedOptionalDomains: string[] = [], seenOptionalDomains: string[] = []): void {
        const cspConsents = this.store.get("cspConsents") || {};
        cspConsents[toolId] = { allowed: true, required: requiredDomains, optional: approvedOptionalDomains, seenOptional: seenOptionalDomains };
        this.store.set("cspConsents", cspConsents);
    }

    /**
     * Revoke CSP consent for a tool
     */
    revokeCspConsent(toolId: string): void {
        const cspConsents = this.store.get("cspConsents") || {};
        delete cspConsents[toolId];
        this.store.set("cspConsents", cspConsents);
    }

    /**
     * Get all tools with CSP consent (keyed by tool ID)
     */
    getCspConsents(): { [toolId: string]: CspConsentRecord } {
        return this.store.get("cspConsents") || {};
    }

    hasDataverseHeaderConsent(toolId: string): boolean {
        const consents = this.store.get("dataverseHeaderConsents") || {};
        return consents[toolId]?.status === "granted";
    }

    getNativeWorkerConsentRows(): unknown {
        const records = this.nativeWorkerConsentStore.get("records");
        if (!records || typeof records !== "object" || Array.isArray(records)) return records;
        return Object.entries(records)
            .filter(([fingerprint, record]) => record?.fingerprint === fingerprint)
            .map(([, record]) => record);
    }

    setNativeWorkerConsentRows(rows: NativeWorkerConsentRecord[]): void {
        this.nativeWorkerConsentStore.set("records", Object.fromEntries(rows.map((record) => [record.fingerprint, record])));
    }

    grantDataverseHeaderConsent(toolId: string, grantedAt = new Date().toISOString()): void {
        const consents = this.store.get("dataverseHeaderConsents") || {};
        consents[toolId] = { status: "granted", grantedAt };
        this.store.set("dataverseHeaderConsents", consents);
    }

    revokeDataverseHeaderConsent(toolId: string, revokedAt = new Date().toISOString()): void {
        const consents = this.store.get("dataverseHeaderConsents") || {};
        const existing = consents[toolId];
        if (!existing) return;
        consents[toolId] = { status: "revoked", grantedAt: existing.grantedAt, revokedAt };
        this.store.set("dataverseHeaderConsents", consents);
    }

    getDataverseHeaderConsents(): { [toolId: string]: DataverseHeaderConsentRecord } {
        return this.store.get("dataverseHeaderConsents") || {};
    }

    /**
     * Get the list of required domains that were consented to for a tool
     */
    getApprovedRequiredDomains(toolId: string): string[] {
        const cspConsents = this.store.get("cspConsents") || {};
        return cspConsents[toolId]?.required ?? [];
    }

    /**
     * Get the list of approved optional domains for a tool
     */
    getApprovedOptionalDomains(toolId: string): string[] {
        const cspConsents = this.store.get("cspConsents") || {};
        return cspConsents[toolId]?.optional ?? [];
    }

    /**
     * Set connection for a specific tool
     */
    setToolConnection(toolId: string, connectionId: string): void {
        const connectionIds = this.getToolConnectionSlots(toolId);
        connectionIds[0] = connectionId;
        this.setToolConnectionSlots(toolId, connectionIds);
    }

    /**
     * Get connection for a specific tool
     */
    getToolConnection(toolId: string): string | null {
        return this.getToolConnectionSlots(toolId)[0] ?? null;
    }

    /**
     * Remove connection association for a specific tool
     */
    removeToolConnection(toolId: string): void {
        const connectionIds = this.getToolConnectionSlots(toolId);
        connectionIds[0] = null;
        this.setToolConnectionSlots(toolId, connectionIds);
    }

    /**
     * Get all tool-connection mappings
     */
    getAllToolConnections(): { [toolId: string]: string } {
        return this.store.get("toolConnections") || {};
    }

    setToolConnectionSlots(toolId: string, connectionIds: Array<string | null>): void {
        const allSlots = this.store.get("toolConnectionSlots") || {};
        allSlots[toolId] = [...connectionIds];
        this.store.set("toolConnectionSlots", allSlots);

        const toolConnections = this.store.get("toolConnections") || {};
        const secondaryConnections = this.store.get("toolSecondaryConnections") || {};
        if (connectionIds[0]) {
            toolConnections[toolId] = connectionIds[0];
        } else {
            delete toolConnections[toolId];
        }
        if (connectionIds[1]) {
            secondaryConnections[toolId] = connectionIds[1];
        } else {
            delete secondaryConnections[toolId];
        }
        this.store.set("toolConnections", toolConnections);
        this.store.set("toolSecondaryConnections", secondaryConnections);
    }

    getToolConnectionSlots(toolId: string): Array<string | null> {
        const allSlots = this.store.get("toolConnectionSlots") || {};
        const storedSlots = allSlots[toolId];
        if (Array.isArray(storedSlots)) {
            return [...storedSlots];
        }

        const primaryConnectionId = this.getAllToolConnections()[toolId] ?? null;
        const secondaryConnectionId = this.getAllToolSecondaryConnections()[toolId] ?? null;
        const migratedSlots: Array<string | null> = [primaryConnectionId, secondaryConnectionId];
        while (migratedSlots.length > 0 && migratedSlots[migratedSlots.length - 1] === null) {
            migratedSlots.pop();
        }
        if (primaryConnectionId || secondaryConnectionId) {
            allSlots[toolId] = migratedSlots;
            this.store.set("toolConnectionSlots", allSlots);
        }
        return migratedSlots;
    }

    getToolsUsingConnection(connectionId: string): string[] {
        const allSlots = this.store.get("toolConnectionSlots") || {};
        const primaryConnections = this.getAllToolConnections();
        const secondaryConnections = this.getAllToolSecondaryConnections();
        const toolIds = new Set([...Object.keys(allSlots), ...Object.keys(primaryConnections), ...Object.keys(secondaryConnections)]);

        return Array.from(toolIds).filter((toolId) => this.getToolConnectionSlots(toolId).includes(connectionId));
    }

    removeConnectionFromToolSlots(connectionId: string): void {
        for (const toolId of this.getToolsUsingConnection(connectionId)) {
            const connectionIds = this.getToolConnectionSlots(toolId);
            this.setToolConnectionSlots(
                toolId,
                connectionIds.map((assignedConnectionId) => (assignedConnectionId === connectionId ? null : assignedConnectionId)),
            );
        }
    }

    removeExtensionConnectionSlots(extensionId: string): void {
        const prefix = `ext:${extensionId}/`;
        const allSlots = this.store.get("toolConnectionSlots") || {};
        const toolIds = new Set([...Object.keys(allSlots), ...Object.keys(this.getAllToolConnections()), ...Object.keys(this.getAllToolSecondaryConnections())]);
        for (const toolId of toolIds) {
            const slots = this.getToolConnectionSlots(toolId);
            const updated = slots.map((id) => (id?.startsWith(prefix) ? null : id));
            if (updated.some((id, index) => id !== slots[index])) this.setToolConnectionSlots(toolId, updated);
        }
    }

    reconcileToolConnectionSlots(validConnectionIds: ReadonlySet<string>): void {
        const allSlots = this.store.get("toolConnectionSlots") || {};
        const toolIds = new Set([...Object.keys(allSlots), ...Object.keys(this.getAllToolConnections()), ...Object.keys(this.getAllToolSecondaryConnections())]);
        for (const toolId of toolIds) {
            const slots = this.getToolConnectionSlots(toolId);
            // Extension-provided connections are loaded asynchronously after startup, so keep their assignments
            const reconciled = slots.map((id) => (id && !validConnectionIds.has(id) && !isExternalConnectionId(id) ? null : id));
            if (reconciled.some((id, index) => id !== slots[index])) this.setToolConnectionSlots(toolId, reconciled);
        }
    }

    limitToolConnectionSlots(toolId: string, maxConnections: number): boolean {
        const slots = this.getToolConnectionSlots(toolId);
        if (slots.length <= maxConnections) return false;
        const removedAssignments = slots.slice(maxConnections).some(Boolean);
        this.setToolConnectionSlots(toolId, slots.slice(0, maxConnections));
        return removedAssignments;
    }

    removeToolConnectionSlots(toolId: string): void {
        const allSlots = this.store.get("toolConnectionSlots") || {};
        delete allSlots[toolId];
        this.store.set("toolConnectionSlots", allSlots);

        const toolConnections = this.store.get("toolConnections") || {};
        const secondaryConnections = this.store.get("toolSecondaryConnections") || {};
        delete toolConnections[toolId];
        delete secondaryConnections[toolId];
        this.store.set("toolConnections", toolConnections);
        this.store.set("toolSecondaryConnections", secondaryConnections);
    }

    /**
     * Set a tool's secondary connection (for multi-connection tools)
     */
    setToolSecondaryConnection(toolId: string, connectionId: string): void {
        const connectionIds = this.getToolConnectionSlots(toolId);
        connectionIds[1] = connectionId;
        this.setToolConnectionSlots(toolId, connectionIds);
    }

    /**
     * Get a tool's secondary connection ID (for multi-connection tools)
     */
    getToolSecondaryConnection(toolId: string): string | null {
        return this.getToolConnectionSlots(toolId)[1] ?? null;
    }

    /**
     * Remove a tool's secondary connection (for multi-connection tools)
     */
    removeToolSecondaryConnection(toolId: string): void {
        const connectionIds = this.getToolConnectionSlots(toolId);
        if (connectionIds.length > 1) {
            connectionIds[1] = null;
        }
        this.setToolConnectionSlots(toolId, connectionIds);
    }

    /**
     * Get all tool secondary connections
     */
    getAllToolSecondaryConnections(): { [toolId: string]: string } {
        return this.store.get("toolSecondaryConnections") || {};
    }

    /**
     * Add a tool to the recently used list
     * Keeps track of tool usage order with most recent at the end
     */
    addLastUsedTool(entry: LastUsedToolUpdate): void {
        if (!entry?.toolId) {
            return;
        }

        const normalizedEntry: LastUsedToolEntry = {
            toolId: entry.toolId,
            connections: entry.connections?.map((connection) => this.normalizeConnectionInfo(connection) ?? null),
            primaryConnection: this.normalizeConnectionInfo(entry.connections?.[0] ?? entry.primaryConnection) ?? undefined,
            secondaryConnection: this.normalizeConnectionInfo(entry.connections?.[1] ?? entry.secondaryConnection) ?? undefined,
            lastUsedAt: entry.lastUsedAt || new Date().toISOString(),
        };

        const lastUsedTools = this.getLastUsedTools();
        const filtered = lastUsedTools.filter((existing) => !this.isSameUsage(existing, normalizedEntry));
        filtered.push(normalizedEntry);
        const trimmed = filtered.slice(-20);
        this.store.set("lastUsedTools", trimmed);
    }

    /**
     * Get all recently used tools (ordered from oldest to newest)
     */
    getLastUsedTools(): LastUsedToolEntry[] {
        const stored = this.store.get("lastUsedTools") || [];
        if (!Array.isArray(stored)) {
            return [];
        }

        return stored.map((entry) => this.normalizeLastUsedToolEntry(entry)).filter((entry): entry is LastUsedToolEntry => entry !== null);
    }

    /**
     * Get the MCP access token, generating one if it doesn't exist
     */
    getMcpAccessToken(): string {
        let token = this.store.get("mcpAccessToken");
        if (!token) {
            token = generateMcpAccessToken();
            this.store.set("mcpAccessToken", token);
        }
        return token;
    }

    /**
     * Clear the recently used tools list
     */
    clearLastUsedTools(): void {
        this.store.set("lastUsedTools", []);
    }

    private normalizeLastUsedToolEntry(entry: unknown): LastUsedToolEntry | null {
        if (!entry) {
            return null;
        }

        if (typeof entry === "string") {
            return {
                toolId: entry,
                lastUsedAt: new Date().toISOString(),
            };
        }

        if (typeof entry === "object" && "toolId" in entry) {
            const typedEntry = entry as Partial<LastUsedToolEntry> & { toolId: string };
            return {
                toolId: typedEntry.toolId,
                lastUsedAt: typedEntry.lastUsedAt || new Date().toISOString(),
                connections: typedEntry.connections?.map((connection) => this.normalizeConnectionInfo(connection) ?? null),
                primaryConnection: this.normalizeConnectionInfo(typedEntry.primaryConnection) ?? undefined,
                secondaryConnection: this.normalizeConnectionInfo(typedEntry.secondaryConnection) ?? undefined,
            };
        }

        return null;
    }

    private normalizeConnectionInfo(info?: LastUsedToolConnectionInfo | null): LastUsedToolConnectionInfo | undefined {
        if (!info) {
            return undefined;
        }

        return {
            id: info.id ?? null,
            name: info.name ?? undefined,
            environment: info.environment,
            url: info.url,
        };
    }

    private isSameUsage(a: LastUsedToolEntry, b: LastUsedToolEntry): boolean {
        const aConnections = a.connections ?? [a.primaryConnection ?? null, a.secondaryConnection ?? null];
        const bConnections = b.connections ?? [b.primaryConnection ?? null, b.secondaryConnection ?? null];
        return a.toolId === b.toolId && aConnections.length === bConnections.length && aConnections.every((connection, index) => (connection?.id ?? null) === (bConnections[index]?.id ?? null));
    }
}
