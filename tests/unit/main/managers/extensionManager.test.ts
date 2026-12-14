import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as http from "http";
import { createRequire } from "module";
import { createHash } from "crypto";
import { ExtensionManager } from "../../../../src/main/managers/extensionManager";
import { ConnectionProviderManager } from "../../../../src/main/managers/connectionProviderManager";
import { ExtensionCatalogManager } from "../../../../src/main/managers/extensionCatalog";
import * as tar from "tar";

jest.mock("../../../../src/common/logger", () => ({ logInfo: jest.fn(), logWarn: jest.fn(), logError: jest.fn() }));

describe("ExtensionManager", () => {
    let temp: string;
    let packageDir: string;
    let providers: jest.Mocked<Pick<ConnectionProviderManager, "getProviders" | "registerExtension" | "unregisterExtension">>;
    let manager: ExtensionManager;

    beforeEach(() => {
        temp = fs.mkdtempSync(path.join(os.tmpdir(), "pptb-extensions-test-"));
        packageDir = path.join(temp, "provider");
        fs.mkdirSync(packageDir);
        fs.writeFileSync(
            path.join(packageDir, "package.json"),
            JSON.stringify({
                name: "test-provider",
                version: "1.0.0",
                displayName: "Test provider",
                pptbExtensionKind: "connection-provider",
                pptbConnectionProviders: [{ id: "provider", main: "provider.js" }],
            }),
        );
        fs.writeFileSync(path.join(packageDir, "provider.js"), "");
        providers = {
            getProviders: jest.fn().mockReturnValue([]),
            registerExtension: jest.fn().mockResolvedValue(undefined),
            unregisterExtension: jest.fn().mockResolvedValue(undefined),
        };
        manager = new ExtensionManager(path.join(temp, "installed"), providers);
    });

    afterEach(() => fs.rmSync(temp, { recursive: true, force: true }));

    it("persists local providers and reloads them on startup", async () => {
        const installed = await manager.loadLocal(packageDir);
        expect(installed).toMatchObject({ name: "Test provider", source: "local", version: "1.0.0" });
        expect(providers.registerExtension).toHaveBeenCalledWith(installed.id, fs.realpathSync(packageDir));
        const restored = new ExtensionManager(path.join(temp, "installed"), providers);
        expect(restored.list()).toEqual([expect.objectContaining({ id: installed.id })]);
        await restored.start();
        expect(providers.registerExtension).toHaveBeenCalledTimes(2);
    });

    it("unloads without deleting source files", async () => {
        const installed = await manager.loadLocal(packageDir);
        await manager.unload(installed.id);
        expect(providers.unregisterExtension).toHaveBeenCalledWith(installed.id);
        expect(fs.existsSync(path.join(packageDir, "package.json"))).toBe(true);
        expect(manager.list()).toEqual([]);
    });

    it("keeps an invalidated local provider visible with an error", async () => {
        const installed = await manager.loadLocal(packageDir);
        fs.unlinkSync(path.join(packageDir, "provider.js"));
        await expect(manager.reload(installed.id)).rejects.toThrow("module was not found");
        expect(providers.unregisterExtension).toHaveBeenCalledWith(installed.id);
        expect(manager.list()).toEqual([expect.objectContaining({ id: installed.id, error: expect.stringContaining("module was not found") })]);
    });

    it("does not allow another local directory to replace a package with the same name", async () => {
        await manager.loadLocal(packageDir);
        const other = path.join(temp, "other");
        fs.cpSync(packageDir, other, { recursive: true });
        await expect(manager.loadLocal(other)).rejects.toThrow("already loaded from another directory");
    });

    it("serializes concurrent local loads and prevents a second directory replacing the first", async () => {
        const other = path.join(temp, "other");
        fs.cpSync(packageDir, other, { recursive: true });
        const results = await Promise.allSettled([manager.loadLocal(packageDir), manager.loadLocal(other)]);
        expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
        expect(manager.list()).toHaveLength(1);
        expect(providers.registerExtension).toHaveBeenCalledTimes(1);
    });

    it("completes uninstall cleanup before allowing the extension to load again", async () => {
        const installed = await manager.loadLocal(packageDir);
        let release!: () => void;
        const waiting = new Promise<void>((resolve) => (release = resolve));
        let cleanupStarted!: () => void;
        const started = new Promise<void>((resolve) => (cleanupStarted = resolve));
        const removing = manager.unload(installed.id, async () => {
            cleanupStarted();
            await waiting;
        });
        await started;
        const loading = manager.loadLocal(packageDir);
        await Promise.resolve();
        expect(providers.registerExtension).toHaveBeenCalledTimes(1);
        release();
        await Promise.all([removing, loading]);
        expect(providers.registerExtension).toHaveBeenCalledTimes(2);
    });

    it("installs a private package and restores the previous version if an update fails to start", async () => {
        const archive = path.join(temp, "provider.tgz");
        const buildArchive = async (version: string) => {
            const json = JSON.parse(fs.readFileSync(path.join(packageDir, "package.json"), "utf8"));
            json.version = version;
            fs.writeFileSync(path.join(packageDir, "package.json"), JSON.stringify(json));
            await tar.c({ gzip: true, cwd: packageDir, file: archive }, ["package.json", "provider.js"]);
        };
        let version = "1.0.0";
        const fetcher = jest.fn(async (url: string | URL | Request) => {
            if (String(url).endsWith("registry.json")) {
                return new Response(
                    JSON.stringify({ extensions: [{ id: "provider", kind: "connection-provider", name: "Test", packageName: "test-provider", version, downloadUrl: "provider.tgz" }] }),
                );
            }
            return new Response(fs.readFileSync(archive));
        });

        const catalog = new ExtensionCatalogManager(() => [{ id: "private", type: "private", label: "Company", url: "https://example.test/registry.json", enabled: true }], fetcher);
        manager = new ExtensionManager(path.join(temp, "managed"), providers, catalog);
        await buildArchive(version);
        await expect(manager.installFromCatalog("private", "provider", "0.9.0")).rejects.toThrow("catalog version changed");
        expect(providers.registerExtension).not.toHaveBeenCalled();
        const installed = await manager.installFromCatalog("private", "provider");
        expect(installed).toMatchObject({ version: "1.0.0", source: "private" });
        version = "2.0.0";
        await buildArchive(version);
        providers.getProviders.mockReturnValueOnce([{ id: `${installed.id}/provider`, extensionId: installed.id, displayName: "Provider", status: "error", connectionCount: 0, error: "broken" }]);
        await expect(manager.update(installed.id)).rejects.toThrow("Updated provider failed to start");
        expect(manager.list()).toEqual([expect.objectContaining({ version: "1.0.0" })]);
        const restoredRoot = providers.registerExtension.mock.calls.at(-1)?.[1];
        expect(restoredRoot && JSON.parse(fs.readFileSync(path.join(restoredRoot, "package.json"), "utf8")).version).toBe("1.0.0");
        await manager.unload(installed.id);
        expect(fs.existsSync(restoredRoot!)).toBe(false);
    });

    it("installs the integrity-verified selected public tarball and persists its source", async () => {
        const packed = path.join(temp, "package");
        fs.cpSync(packageDir, packed, { recursive: true });
        const dependency = path.join(packed, "node_modules", "bundled-dependency");
        fs.mkdirSync(dependency, { recursive: true });
        fs.writeFileSync(path.join(dependency, "index.js"), 'module.exports = "bundled";');
        fs.writeFileSync(path.join(packed, "provider.js"), 'module.exports = require("bundled-dependency");');
        const archive = path.join(temp, "public.tgz");
        await tar.c({ gzip: true, cwd: temp, file: archive }, ["package"]);
        let bytes = fs.readFileSync(archive);
        const row = {
            id: "12345678-1234-1234-1234-123456789abc",
            package_name: "test-provider",
            kind: "connection-provider",
            name: "Published provider",
            description: "Test",
            publisher_name: "Example",
            status: "active",
            version: "1.0.0",
            min_app_version: "1.0.0",
            tarball_url: "https://registry.npmjs.org/test-provider/-/test-provider-1.0.0.tgz",
            integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
            readme_url: "https://example.test/readme",
        };
        const fetcher = jest.fn(async (url: string | URL | Request) => new Response(String(url).includes("/rest/v1/") ? JSON.stringify([row]) : bytes));
        const catalog = new ExtensionCatalogManager(() => [{ id: "builtin-pptb", type: "builtin", label: "Public", url: "", enabled: true }], fetcher, {
            url: "https://supabase.example.test",
            key: "key",
            appVersion: "1.2.8",
        });
        manager = new ExtensionManager(path.join(temp, "public-managed"), providers, catalog);
        providers.registerExtension.mockImplementation(async (_id, root) => {
            expect(createRequire(path.join(root, "provider.js"))("bundled-dependency")).toBe("bundled");
        });
        const previousPath = process.env.PATH;
        process.env.PATH = "";
        let installed;
        try {
            installed = await manager.installFromCatalog("builtin-pptb", row.id);
        } finally {
            if (previousPath === undefined) delete process.env.PATH;
            else process.env.PATH = previousPath;
        }
        expect(installed).toMatchObject({ version: "1.0.0", source: "public", name: "Published provider" });
        const restored = new ExtensionManager(path.join(temp, "public-managed"), providers, catalog);
        expect(restored.list()).toEqual([expect.objectContaining({ source: "public", sourceId: "builtin-pptb" })]);
        await restored.start();
        const pkg = JSON.parse(fs.readFileSync(path.join(packed, "package.json"), "utf8"));
        pkg.version = "1.1.0";
        fs.writeFileSync(path.join(packed, "package.json"), JSON.stringify(pkg));
        await tar.c({ gzip: true, cwd: temp, file: archive }, ["package"]);
        bytes = fs.readFileSync(archive);
        row.version = "1.1.0";
        row.integrity = `sha512-${createHash("sha512").update("incorrect").digest("base64")}`;
        await expect(restored.update(installed.id)).rejects.toThrow("integrity");
        expect(restored.list()[0].version).toBe("1.0.0");
        row.integrity = `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
        expect((await restored.update(installed.id)).version).toBe("1.1.0");
        await restored.unload(installed.id);
        expect(restored.list()).toEqual([]);
    });

    (process.platform === "win32" ? it.skip : it)("rejects links in catalog archives before loading the provider", async () => {
        fs.symlinkSync(path.join(temp, "outside"), path.join(packageDir, "escape"));
        const archive = path.join(temp, "unsafe.tgz");
        await tar.c({ gzip: true, cwd: packageDir, file: archive }, ["package.json", "provider.js", "escape"]);
        const fetcher = jest.fn(async (url: string | URL | Request) =>
            String(url).endsWith("registry.json")
                ? new Response(
                      JSON.stringify({ extensions: [{ id: "provider", kind: "connection-provider", name: "Test", packageName: "test-provider", version: "1.0.0", downloadUrl: "unsafe.tgz" }] }),
                  )
                : new Response(fs.readFileSync(archive)),
        );
        const catalog = new ExtensionCatalogManager(() => [{ id: "private", type: "private", label: "Company", url: "https://example.test/registry.json", enabled: true }], fetcher);
        manager = new ExtensionManager(path.join(temp, "unsafe-managed"), providers, catalog);
        await expect(manager.installFromCatalog("private", "provider")).rejects.toThrow("links or special files");
        expect(providers.registerExtension).not.toHaveBeenCalled();
        expect(manager.list()).toEqual([]);
    });

    it("installs and removes an npm provider from a configured registry", async () => {
        const packed = path.join(temp, "package");
        fs.cpSync(packageDir, packed, { recursive: true });
        const manifestPath = path.join(packed, "package.json");
        const packageName = path.basename(temp).toLowerCase();
        const manifest = { ...JSON.parse(fs.readFileSync(manifestPath, "utf-8")), name: packageName };
        fs.writeFileSync(manifestPath, JSON.stringify(manifest));
        const archive = path.join(temp, "npm-provider.tgz");
        await tar.c({ gzip: true, cwd: temp, file: archive }, ["package"]);
        const data = fs.readFileSync(archive);
        let servedArchive = false;
        const server = http.createServer((request, response) => {
            if (request.url === `/${packageName}`) {
                const address = server.address();
                if (!address || typeof address === "string") throw new Error("Missing registry address");
                response.setHeader("content-type", "application/json");
                response.end(
                    JSON.stringify({
                        name: packageName,
                        "dist-tags": { latest: "1.0.0" },
                        time: { "1.0.0": "2024-01-01T00:00:00.000Z" },
                        versions: {
                            "1.0.0": {
                                ...manifest,
                                dist: {
                                    tarball: `http://127.0.0.1:${address.port}/npm-provider.tgz`,
                                    integrity: `sha512-${createHash("sha512").update(data).digest("base64")}`,
                                    shasum: createHash("sha1").update(data).digest("hex"),
                                },
                            },
                        },
                    }),
                );
            } else if (request.url === "/npm-provider.tgz") {
                servedArchive = true;
                response.end(data);
            } else {
                response.writeHead(404).end();
            }
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing registry address");
        const registry = `http://127.0.0.1:${address.port}/`;
        const environment = jest.replaceProperty(process, "env", { ...process.env, PNPM_CONFIG_REGISTRY: registry, npm_config_registry: registry });
        try {
            manager = new ExtensionManager(path.join(temp, "npm-managed"), providers);
            const installed = await manager.installNpm(`${packageName}@1.0.0`);
            expect(servedArchive).toBe(true);
            expect(installed).toMatchObject({ packageName, version: "1.0.0", source: "npm" });
            await manager.unload(installed.id);
            expect(manager.list()).toEqual([]);
        } finally {
            environment.restore();
            await new Promise<void>((resolve, reject) => server.close((error) => (error ? reject(error) : resolve())));
        }
    }, 60_000);
});
