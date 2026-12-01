import { createHash } from "crypto";
import { createClient } from "@supabase/supabase-js";
import { lt, valid } from "semver";
import type { ExtensionCatalog, ExtensionCatalogEntry, MarketplaceSource } from "../../common/types";
import { buildMarketplaceAuthHeaders, canSendMarketplaceToken, MarketplaceTokenProvider, parseBearerChallengeTenantId } from "../utils/marketplaceAuth";

export const PUBLIC_EXTENSION_SOURCE_ID = "builtin-pptb";

export interface CatalogPackage extends ExtensionCatalogEntry {
    downloadUrl: string;
    checksum?: string;
    integrity?: string;
}

interface PublicCatalogConfig {
    url: string;
    key: string;
    appVersion: string;
}

export class ExtensionCatalogManager {
    constructor(
        private readonly sources: () => MarketplaceSource[],
        private readonly request: typeof fetch,
        private readonly publicCatalog?: PublicCatalogConfig,
        private readonly marketplaceToken?: MarketplaceTokenProvider,
    ) {}

    private async fetchPublic(): Promise<CatalogPackage[]> {
        if (!this.publicCatalog?.url || !this.publicCatalog.key) throw new Error("Supabase is not configured");
        const client = createClient(this.publicCatalog.url, this.publicCatalog.key, { global: { fetch: this.request } });
        const rows: unknown[] = [];
        const ids = new Set<string>();
        const pageSize = 100;
        for (let offset = 0; ; offset += pageSize) {
            const { data, error } = await client
                .from("extension_catalog")
                .select("id,package_name,kind,name,description,publisher_name,status,version,tarball_url,integrity,readme_url,min_app_version")
                .order("id")
                .range(offset, offset + pageSize - 1)
                .abortSignal(AbortSignal.timeout(30000));
            if (error) throw new Error(`Could not load public extension catalog: ${error.message}`);
            if (!data) throw new Error("Public extension catalog returned no data");
            for (const row of data) {
                if (!row || typeof row.id !== "string" || ids.has(row.id)) throw new Error("Invalid or duplicate public extension ID");
                ids.add(row.id);
            }
            rows.push(...data);
            if (rows.length > 10000) throw new Error("Public extension catalog exceeds the size limit");
            if (data.length < pageSize) break;
        }
        return rows.map((value) => {
            if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid public extension entry");
            const row = value as Record<string, unknown>;
            if (
                typeof row.id !== "string" ||
                !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.id) ||
                row.kind !== "connection-provider" ||
                typeof row.name !== "string" ||
                !row.name.trim() ||
                typeof row.package_name !== "string" ||
                !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(row.package_name) ||
                typeof row.description !== "string" ||
                typeof row.publisher_name !== "string" ||
                (row.status !== "active" && row.status !== "deprecated") ||
                typeof row.version !== "string" ||
                !valid(row.version) ||
                typeof row.min_app_version !== "string" ||
                !valid(row.min_app_version) ||
                typeof row.tarball_url !== "string" ||
                typeof row.integrity !== "string" ||
                !/^sha512-[A-Za-z0-9+/]{86}==$/.test(row.integrity)
            )
                throw new Error("Invalid public extension entry");
            const downloadUrl = new URL(row.tarball_url);
            if (
                downloadUrl.protocol !== "https:" ||
                downloadUrl.host !== "registry.npmjs.org" ||
                downloadUrl.username ||
                downloadUrl.password ||
                downloadUrl.search ||
                downloadUrl.hash ||
                !downloadUrl.pathname.endsWith(".tgz")
            )
                throw new Error("Invalid public extension tarball URL");
            const currentVersion = this.publicCatalog!.appVersion;
            const compatibilityError = this.getCompatibilityError(row.min_app_version, currentVersion);
            let readmeUrl: string | undefined;
            if (typeof row.readme_url === "string") {
                const url = new URL(row.readme_url);
                if (url.protocol !== "https:" || url.username || url.password) throw new Error("Invalid public extension documentation URL");
                readmeUrl = url.href;
            }
            return {
                id: row.id,
                kind: "connection-provider",
                name: row.name,
                packageName: row.package_name,
                version: row.version,
                description: row.description,
                author: row.publisher_name,
                sourceId: PUBLIC_EXTENSION_SOURCE_ID,
                sourceLabel: "Power Platform ToolBox marketplace",
                downloadUrl: downloadUrl.href,
                integrity: row.integrity,
                readmeUrl,
                status: row.status,
                minAppVersion: row.min_app_version,
                compatibilityError,
            };
        });
    }

    private getCompatibilityError(minAppVersion: string, appVersion: string | undefined): string | undefined {
        // Without a known app version (e.g. public catalog not configured), compatibility cannot be gated.
        if (appVersion === undefined) return undefined;
        if (!valid(appVersion)) return `Cannot determine compatibility with app version ${appVersion}`;
        return lt(appVersion, minAppVersion) ? `Requires desktop app ${minAppVersion} or newer` : undefined;
    }

    /** Bearer headers for an Entra-authenticated source, only for HTTPS requests to the source's own host. */
    private async getMarketplaceAuthHeaders(url: string, source: MarketplaceSource | undefined, tenantId?: string): Promise<Record<string, string> | undefined> {
        if (!source?.auth || !this.marketplaceToken || !canSendMarketplaceToken(url, source)) return undefined;
        const token = await this.marketplaceToken(source, { interactive: false, tenantId });
        return buildMarketplaceAuthHeaders(token);
    }

    async readUrl(url: string, limit: number, source?: MarketplaceSource): Promise<Buffer> {
        let current = new URL(url);
        let tenantOverride: string | undefined;
        let challengeAnswered = false;
        let redirects = 0;
        while (redirects < 5) {
            if (current.protocol !== "https:" || current.username || current.password) throw new Error("Extension URLs must use HTTPS and cannot contain credentials");
            const headers = await this.getMarketplaceAuthHeaders(current.href, source, tenantOverride);
            const response = await this.request(current.href, { redirect: "manual", signal: AbortSignal.timeout(30000), ...(headers ? { headers } : {}) });
            if ([301, 302, 303, 307, 308].includes(response.status)) {
                const location = response.headers.get("location");
                if (!location) throw new Error("Extension download redirect is missing a location");
                current = new URL(location, current);
                redirects++;
                continue;
            }
            if (response.status === 401 && headers && !challengeAnswered) {
                // Answer a bearer challenge naming a different tenant once with a token for that tenant.
                const challengeTenant = parseBearerChallengeTenantId(response.headers.get("www-authenticate") ?? undefined);
                if (challengeTenant && challengeTenant !== source?.auth?.tenantId) {
                    challengeAnswered = true;
                    tenantOverride = challengeTenant;
                    continue;
                }
            }
            if (!response.ok) {
                if (headers && response.status === 403) throw new Error("Access denied (HTTP 403). The signed-in account needs read access to the storage (e.g. the Storage Blob Data Reader role).");
                if (headers && response.status === 401) throw new Error("Authentication was not accepted (HTTP 401). Verify the app registration, tenant and account access, then sign in again.");
                throw new Error(`Extension request failed (HTTP ${response.status})`);
            }
            if (!response.body) throw new Error("Extension response has no body");
            const reader = response.body.getReader();
            const chunks: Buffer[] = [];
            let size = 0;
            try {
                let complete = false;
                while (!complete) {
                    const { done, value } = await reader.read();
                    if (done) {
                        complete = true;
                        continue;
                    }
                    size += value.byteLength;
                    if (size > limit) throw new Error("Extension response exceeds the size limit");
                    chunks.push(Buffer.from(value));
                }
            } finally {
                await reader.cancel();
            }
            return Buffer.concat(chunks);
        }
        throw new Error("Too many extension redirects");
    }

    private async fetchPackages(): Promise<{ entries: CatalogPackage[]; issues: string[] }> {
        const entries: CatalogPackage[] = [];
        const issues: string[] = [];
        const sources = this.sources();
        if (sources.some((source) => source.id === PUBLIC_EXTENSION_SOURCE_ID && source.type === "builtin" && source.enabled)) {
            try {
                entries.push(...(await this.fetchPublic()));
            } catch (error) {
                issues.push(`Public marketplace: ${error instanceof Error ? error.message : "Could not load catalog"}`);
            }
        }
        for (const source of sources.filter((item) => item.type === "private" && item.enabled)) {
            try {
                if (source.id === PUBLIC_EXTENSION_SOURCE_ID) throw new Error("Source ID conflicts with the public marketplace");
                const sourceEntries: CatalogPackage[] = [];
                const data: unknown = JSON.parse((await this.readUrl(source.url, 2 * 1024 * 1024, source)).toString("utf8"));
                if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error("Catalog must be an object");
                const extensions = (data as Record<string, unknown>).extensions;
                if (extensions === undefined) continue;
                if (!Array.isArray(extensions)) throw new Error("extensions must be an array");
                const seen = new Set<string>();
                for (const value of extensions) {
                    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid extension entry");
                    const row = value as Record<string, unknown>;
                    if (
                        typeof row.id !== "string" ||
                        !/^[a-zA-Z0-9._-]{1,128}$/.test(row.id) ||
                        seen.has(row.id) ||
                        row.kind !== "connection-provider" ||
                        typeof row.name !== "string" ||
                        !row.name.trim() ||
                        typeof row.packageName !== "string" ||
                        !row.packageName.trim() ||
                        typeof row.version !== "string" ||
                        !row.version.trim() ||
                        typeof row.downloadUrl !== "string"
                    )
                        throw new Error("Invalid or duplicate extension entry");
                    seen.add(row.id);
                    // Mirror the tools registry: entries with other lifecycle statuses (e.g. "archived") are not listed.
                    if (row.status !== undefined && row.status !== "active" && row.status !== "deprecated") continue;
                    if (row.minAppVersion !== undefined && (typeof row.minAppVersion !== "string" || !valid(row.minAppVersion))) throw new Error("Invalid extension minimum app version");
                    const downloadUrl = new URL(row.downloadUrl, source.url);
                    if (downloadUrl.protocol !== "https:" || downloadUrl.username || downloadUrl.password) throw new Error("Package URL must use HTTPS");
                    if (row.checksum !== undefined && (typeof row.checksum !== "string" || !/^[a-fA-F0-9]{64}$/.test(row.checksum))) throw new Error("Invalid SHA-256 checksum");
                    sourceEntries.push({
                        id: row.id,
                        kind: "connection-provider",
                        name: row.name,
                        packageName: row.packageName,
                        version: row.version,
                        description: typeof row.description === "string" ? row.description : "",
                        author: typeof row.author === "string" ? row.author : "",
                        sourceId: source.id,
                        sourceLabel: source.label,
                        downloadUrl: downloadUrl.href,
                        checksum: typeof row.checksum === "string" ? row.checksum : undefined,
                        readmeUrl: typeof row.readmeUrl === "string" && row.readmeUrl.startsWith("https://") ? row.readmeUrl : undefined,
                        status: row.status === "deprecated" ? "deprecated" : "active",
                        minAppVersion: typeof row.minAppVersion === "string" ? row.minAppVersion : undefined,
                        compatibilityError: typeof row.minAppVersion === "string" ? this.getCompatibilityError(row.minAppVersion, this.publicCatalog?.appVersion) : undefined,
                    });
                }
                entries.push(...sourceEntries);
            } catch (error) {
                issues.push(`${source.label}: ${error instanceof Error ? error.message : "Could not load catalog"}`);
            }
        }
        return { entries, issues };
    }

    async fetch(): Promise<ExtensionCatalog> {
        const { entries, issues } = await this.fetchPackages();
        return { entries: entries.map(({ downloadUrl: _url, checksum: _checksum, integrity: _integrity, ...entry }) => entry), issues };
    }

    async find(sourceId: string, id: string): Promise<CatalogPackage> {
        const { entries, issues } = await this.fetchPackages();
        const entry = entries.find((candidate) => candidate.sourceId === sourceId && candidate.id === id);
        if (!entry) throw new Error(`Extension is not available in the configured catalog${issues.length ? `: ${issues.join("; ")}` : ""}`);
        if (entry.compatibilityError) throw new Error(entry.compatibilityError);
        return entry;
    }

    async download(entry: CatalogPackage): Promise<Buffer> {
        const source = this.sources().find((candidate) => candidate.id === entry.sourceId);
        const data = await this.readUrl(entry.downloadUrl, 100 * 1024 * 1024, source);
        if (entry.checksum && createHash("sha256").update(data).digest("hex") !== entry.checksum.toLowerCase()) {
            throw new Error("Extension package checksum does not match the catalog");
        }
        if (entry.integrity && `sha512-${createHash("sha512").update(data).digest("base64")}` !== entry.integrity) {
            throw new Error("Extension package integrity does not match the catalog");
        }
        return data;
    }
}
