import { createHash } from "crypto";
import { ExtensionCatalogManager } from "../../../../src/main/managers/extensionCatalog";
import type { MarketplaceSource } from "../../../../src/common/types";

const source: MarketplaceSource = { id: "private", type: "private", label: "Company", url: "https://example.test/registry.json", enabled: true };
const entry = { id: "provider", kind: "connection-provider" as const, name: "Provider", packageName: "provider", version: "1.0.0", downloadUrl: "provider.tgz" };
const builtin: MarketplaceSource = { id: "builtin-pptb", type: "builtin", label: "Public", url: "", enabled: true };
const publicConfig = { url: "https://supabase.example.test", key: "public-key", appVersion: "1.2.8" };
const archive = Buffer.from("public archive");
const publicEntry = {
    id: "12345678-1234-1234-1234-123456789abc",
    package_name: "@example/provider",
    kind: "connection-provider",
    name: "Public provider",
    description: "Test provider",
    publisher_name: "Example",
    status: "deprecated",
    version: "1.0.0",
    min_app_version: "1.2.0",
    tarball_url: "https://registry.npmjs.org/@example/provider/-/provider-1.0.0.tgz",
    integrity: `sha512-${createHash("sha512").update(archive).digest("base64")}`,
    readme_url: "https://example.test/readme",
};

describe("ExtensionCatalogManager", () => {
    it("loads private entries without exposing package URLs and verifies checksums", async () => {
        const data = Buffer.from("archive");
        const checksum = createHash("sha256").update(data).digest("hex");
        const fetcher = jest.fn(async (url: string | URL | Request) => new Response(String(url).endsWith("registry.json") ? JSON.stringify({ extensions: [{ ...entry, checksum }] }) : data));
        const manager = new ExtensionCatalogManager(() => [source], fetcher);
        const catalog = await manager.fetch();
        expect(catalog.entries).toEqual([expect.objectContaining({ id: "provider", sourceLabel: "Company" })]);
        expect(catalog.entries[0]).not.toHaveProperty("downloadUrl");
        expect(catalog.issues).toEqual([]);
        const found = await manager.find("private", "provider");
        await expect(manager.download(found)).resolves.toEqual(data);
    });

    it("loads selected public releases and verifies SHA-512 without exposing artifacts", async () => {
        const fetcher = jest.fn(async (url: string | URL | Request) => new Response(String(url).includes("/rest/v1/") ? JSON.stringify([publicEntry]) : archive));
        const manager = new ExtensionCatalogManager(() => [builtin, source], fetcher, publicConfig);
        const catalog = await manager.fetch();
        expect(catalog.entries[0]).toMatchObject({ packageName: "@example/provider", sourceId: "builtin-pptb", status: "deprecated", minAppVersion: "1.2.0" });
        expect(catalog.entries[0]).not.toHaveProperty("integrity");
        expect(catalog.entries[0]).not.toHaveProperty("downloadUrl");
        await expect(manager.download(await manager.find("builtin-pptb", publicEntry.id))).resolves.toEqual(archive);
        const tampered = { ...(await manager.find("builtin-pptb", publicEntry.id)), integrity: `sha512-${createHash("sha512").update("wrong").digest("base64")}` };
        await expect(manager.download(tampered)).rejects.toThrow("integrity");
    });

    it("paginates public catalog results and rejects incompatible versions at install time", async () => {
        const rows = Array.from({ length: 100 }, (_, i) => ({ ...publicEntry, id: `12345678-1234-1234-1234-${String(i).padStart(12, "0")}` }));
        const fetcher = jest.fn(async (url: string | URL | Request) => {
            const offset = new URL(String(url)).searchParams.get("offset");
            return new Response(JSON.stringify(offset === "100" ? [{ ...publicEntry, min_app_version: "1.3.0" }] : rows));
        });
        const manager = new ExtensionCatalogManager(() => [builtin], fetcher, publicConfig);
        const catalog = await manager.fetch();
        expect(catalog.entries).toHaveLength(101);
        expect(catalog.entries[100].compatibilityError).toContain("1.3.0");
        await expect(manager.find("builtin-pptb", publicEntry.id)).rejects.toThrow("Requires desktop app");
    });

    it("surfaces public catalog failures and honors disabled built-in source", async () => {
        const fetcher = jest.fn(async () => new Response(JSON.stringify({ message: "missing view" }), { status: 404 }));
        const manager = new ExtensionCatalogManager(() => [builtin], fetcher, publicConfig);
        expect((await manager.fetch()).issues[0]).toContain("missing view");
        const disabled = new ExtensionCatalogManager(() => [{ ...builtin, enabled: false }], fetcher, publicConfig);
        expect(await disabled.fetch()).toEqual({ entries: [], issues: [] });
    });

    it("rejects malformed or repeated public pages and non-npm tarball URLs", async () => {
        const duplicateRows = Array.from({ length: 100 }, () => publicEntry);
        const duplicateFetch = jest.fn(async () => new Response(JSON.stringify(duplicateRows)));
        const duplicate = await new ExtensionCatalogManager(() => [builtin], duplicateFetch, publicConfig).fetch();
        expect(duplicate.entries).toEqual([]);
        expect(duplicate.issues[0]).toContain("duplicate");

        const unsafeFetch = jest.fn(async () => new Response(JSON.stringify([{ ...publicEntry, tarball_url: "https://example.test/provider.tgz" }])));
        const unsafe = await new ExtensionCatalogManager(() => [builtin], unsafeFetch, publicConfig).fetch();
        expect(unsafe.entries).toEqual([]);
        expect(unsafe.issues[0]).toContain("tarball URL");
    });

    it("rejects incompatible prerelease desktop versions according to semver", async () => {
        const fetcher = jest.fn(async () => new Response(JSON.stringify([{ ...publicEntry, min_app_version: "1.2.8" }])));
        const manager = new ExtensionCatalogManager(() => [builtin], fetcher, { ...publicConfig, appVersion: "1.2.8-beta.2" });
        await expect(manager.find("builtin-pptb", publicEntry.id)).rejects.toThrow("Requires desktop app 1.2.8");
    });

    it("maps status and minimum app version for private entries and gates incompatible installs", async () => {
        const extensions = [
            { ...entry, status: "deprecated", minAppVersion: "1.2.0", readmeUrl: "https://example.test/docs" },
            { ...entry, id: "too-new", packageName: "too-new", minAppVersion: "2.0.0" },
            { ...entry, id: "archived", packageName: "archived", status: "archived" },
        ];
        const fetcher = jest.fn(async () => new Response(JSON.stringify({ extensions })));
        const manager = new ExtensionCatalogManager(() => [source], fetcher, publicConfig);
        const catalog = await manager.fetch();
        expect(catalog.issues).toEqual([]);
        expect(catalog.entries).toEqual([
            expect.objectContaining({ id: "provider", status: "deprecated", minAppVersion: "1.2.0", readmeUrl: "https://example.test/docs", compatibilityError: undefined }),
            expect.objectContaining({ id: "too-new", status: "active", minAppVersion: "2.0.0", compatibilityError: "Requires desktop app 2.0.0 or newer" }),
        ]);
        await expect(manager.find("private", "too-new")).rejects.toThrow("Requires desktop app 2.0.0 or newer");
    });

    it("does not gate private entries on compatibility when the app version is unknown", async () => {
        const fetcher = jest.fn(async () => new Response(JSON.stringify({ extensions: [{ ...entry, minAppVersion: "2.0.0" }] })));
        const catalog = await new ExtensionCatalogManager(() => [source], fetcher).fetch();
        expect(catalog.entries[0]).toMatchObject({ minAppVersion: "2.0.0", compatibilityError: undefined });
    });

    it("rejects a private source with an invalid minimum app version", async () => {
        const fetcher = jest.fn(async () => new Response(JSON.stringify({ extensions: [{ ...entry, minAppVersion: "not-semver" }] })));
        const catalog = await new ExtensionCatalogManager(() => [source], fetcher, publicConfig).fetch();
        expect(catalog.entries).toEqual([]);
        expect(catalog.issues).toEqual([expect.stringContaining("Invalid extension minimum app version")]);
    });

    it("authenticates private sources with Entra and answers bearer challenges", async () => {
        const authSource: MarketplaceSource = { ...source, auth: { type: "entra", clientId: "client-1" } };
        const token = jest.fn(async (_src: MarketplaceSource, options: { interactive: boolean; tenantId?: string }) => (options.tenantId ? "token-tenant" : "token-default"));
        const data = Buffer.from("archive");
        const checksum = createHash("sha256").update(data).digest("hex");
        const fetcher = jest.fn(async (url: string | URL | Request, init?: RequestInit) => {
            const headers = (init?.headers ?? {}) as Record<string, string>;
            expect(headers["x-ms-version"]).toBeDefined();
            if (headers.Authorization === "Bearer token-default") {
                return new Response(null, { status: 401, headers: { "www-authenticate": 'Bearer authorization_uri="https://login.microsoftonline.com/tenant-123/oauth2/authorize"' } });
            }
            expect(headers.Authorization).toBe("Bearer token-tenant");
            return new Response(String(url).endsWith("registry.json") ? JSON.stringify({ extensions: [{ ...entry, checksum }] }) : data);
        });
        const manager = new ExtensionCatalogManager(() => [authSource], fetcher, undefined, token);

        const catalog = await manager.fetch();

        expect(catalog.issues).toEqual([]);
        expect(catalog.entries).toEqual([expect.objectContaining({ id: "provider" })]);
        expect(token).toHaveBeenCalledWith(expect.objectContaining({ id: "private" }), { interactive: false, tenantId: undefined });
        expect(token).toHaveBeenCalledWith(expect.objectContaining({ id: "private" }), { interactive: false, tenantId: "tenant-123" });
        await expect(manager.download(await manager.find("private", "provider"))).resolves.toEqual(data);
    });

    it("reports a sign-in-required issue when silent authentication fails for a private source", async () => {
        const authSource: MarketplaceSource = { ...source, auth: { type: "entra", clientId: "client-1" } };
        const fetcher = jest.fn();
        const token = jest.fn().mockRejectedValue(new Error("Sign-in required. Use the Sign in action on the Marketplace banner to authenticate this source."));
        const catalog = await new ExtensionCatalogManager(() => [authSource], fetcher as unknown as typeof fetch, undefined, token).fetch();

        expect(catalog.entries).toEqual([]);
        expect(catalog.issues).toEqual([expect.stringContaining("Sign-in required")]);
        expect(fetcher).not.toHaveBeenCalled();
    });

    it("rejects malformed entries without leaking partial source results", async () => {
        const fetcher = jest.fn(async () => new Response(JSON.stringify({ extensions: [entry, { ...entry }] })));
        const catalog = await new ExtensionCatalogManager(() => [source], fetcher).fetch();
        expect(catalog.entries).toEqual([]);
        expect(catalog.issues).toEqual(expect.arrayContaining([expect.stringContaining("duplicate")]));
    });

    it("rejects insecure redirects and checksum mismatches", async () => {
        const redirect = jest.fn(async () => new Response(null, { status: 302, headers: { location: "http://example.test/archive" } }));
        await expect(new ExtensionCatalogManager(() => [], redirect).readUrl("https://example.test", 1024)).rejects.toThrow("HTTPS");
        const fetcher = jest.fn(async () => new Response("wrong"));
        const manager = new ExtensionCatalogManager(() => [], fetcher);
        await expect(
            manager.download({ ...entry, sourceId: "private", sourceLabel: "Company", description: "", author: "", downloadUrl: "https://example.test", checksum: "0".repeat(64) }),
        ).rejects.toThrow("checksum");
    });
});
