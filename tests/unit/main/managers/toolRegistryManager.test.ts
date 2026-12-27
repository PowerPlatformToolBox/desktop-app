import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { mapSupabaseToolRow, ToolRegistryManager } from "../../../../src/main/managers/toolRegistryManager";
import { marketplaceSignInRequiredError } from "../../../../src/main/utils/marketplaceAuth";
import { ToolManager } from "../../../../src/main/managers/toolsManager";
import { InstallIdManager } from "../../../../src/main/managers/installIdManager";
import { SettingsManager } from "../../../../src/main/managers/settingsManager";
import { IdeaType } from "../../../../src/common/types/toolIdea";

const catalogRow = {
    id: "catalog-tool",
    name: "Catalog Tool",
    description: "Current release metadata",
    download: "https://cdn.example/catalog-tool.tgz",
    icon: "https://cdn.example/icon.svg",
    readme_url: "https://example.com/readme",
    version: "2.3.0",
    license: "MIT",
    csp_exceptions: { connectSrc: ["https://api.example"] },
    min_api: "1.2.0",
    multi_connection: "optional",
    connection_requirement: "required",
    connections: null,
    enabled_for_power_platform_api: false,
    mcp_enabled: true,
    maturity_status: "verified",
    published_at: "2026-09-20T00:00:00Z",
    tool_categories: [{ categories: { name: "Dataverse" } }],
    tool_contributors: [{ contributors: { name: "Contoso" } }],
};

describe("Supabase tools_catalog mapping", () => {
    it("maps current release metadata and typed feature fields", () => {
        expect(mapSupabaseToolRow(catalogRow)).toMatchObject({
            id: "catalog-tool",
            version: "2.3.0",
            downloadUrl: "https://cdn.example/catalog-tool.tgz",
            icon: "https://cdn.example/icon.svg",
            readmeUrl: "https://example.com/readme",
            publishedAt: "2026-09-20T00:00:00Z",
            license: "MIT",
            cspExceptions: { connectSrc: ["https://api.example"] },
            minAPI: "1.2.0",
            features: {
                multiConnection: "optional",
                connectionRequirement: "required",
                minAPI: "1.2.0",
                enabledForPowerPlatformAPI: false,
            },
            mcpHeadlessEnabled: true,
            maturity: "verified",
        });
    });

    it.each([false, true])("preserves explicit MCP value %s", (mcpEnabled) => {
        expect(mapSupabaseToolRow({ ...catalogRow, mcp_enabled: mcpEnabled }).mcpHeadlessEnabled).toBe(mcpEnabled);
    });

    it("leaves MCP undefined when the rollout field is missing", () => {
        const row = { ...catalogRow, mcp_enabled: undefined };
        delete (row as Partial<typeof catalogRow>).mcp_enabled;
        expect(mapSupabaseToolRow(row).mcpHeadlessEnabled).toBeUndefined();
    });
});

describe("ToolRegistryManager Supabase rollout and install", () => {
    let toolsDirectory: string;

    beforeEach(() => {
        toolsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pptb-registry-test-"));
    });

    afterEach(() => {
        fs.rmSync(toolsDirectory, { recursive: true, force: true });
    });

    it.each([
        ["1.0.0", false],
        ["1.1.3", false],
        ["1.2.0", true],
        ["1.7.0", true],
    ])("only reports a strictly newer registry version (%s) as an update", async (registryVersion, expectedHasUpdate) => {
        const manager = new ToolRegistryManager(toolsDirectory);
        jest.spyOn(manager, "getInstalledManifest").mockResolvedValue({ version: "1.1.3" } as any);
        jest.spyOn(manager, "fetchRegistry").mockResolvedValue([{ id: "versioned-tool", version: registryVersion } as any]);

        await expect(manager.checkForUpdates("versioned-tool")).resolves.toEqual({ hasUpdate: expectedHasUpdate, latestVersion: registryVersion });
    });

    it("normalizes a legacy manifest readme key to readmeUrl", async () => {
        fs.writeFileSync(
            path.join(toolsDirectory, "manifest.json"),
            JSON.stringify({
                tools: [
                    {
                        id: "legacy-tool",
                        name: "Legacy Tool",
                        version: "1.0.0",
                        description: "Old manifest format",
                        installPath: path.join(toolsDirectory, "legacy-tool"),
                        installedAt: "2026-01-01T00:00:00.000Z",
                        source: "registry",
                        readme: "https://example.com/old-readme",
                    },
                ],
            }),
        );

        const manager = new ToolRegistryManager(toolsDirectory);
        const [manifest] = await manager.getInstalledTools();

        expect(manifest.readmeUrl).toBe("https://example.com/old-readme");
        expect(manifest).not.toHaveProperty("readme");
    });

    it("queries tools_catalog using only normalized release fields", async () => {
        const catalogSelect = jest.fn().mockReturnThis();
        const catalogQuery = {
            select: catalogSelect,
            in: jest.fn().mockReturnThis(),
            order: jest.fn().mockResolvedValue({ data: [catalogRow], error: null }),
        };
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key");
        const from = jest.fn().mockReturnValue(catalogQuery);
        (manager as unknown as { supabase: unknown }).supabase = { from };

        const result = await (manager as any).fetchRegistryFromSupabase();

        const catalogColumns = catalogSelect.mock.calls[catalogSelect.mock.calls.length - 1][0] as string;
        expect(catalogColumns).toContain("mcp_enabled");
        expect(catalogColumns).toContain("readme_url");
        expect(catalogColumns).toContain("maturity_status");
        expect(catalogColumns).toContain("connections");
        expect(catalogColumns).not.toContain("tool_release_features(");
        expect(catalogColumns).not.toMatch(/downloadurl|iconurl|readmeurl|tool_maturity|max_api/);
        expect(result[0]).toMatchObject({ maturity: "verified", downloadUrl: catalogRow.download, version: catalogRow.version });
    });

    it("retries the catalog view without embedded relations when the relation query fails", async () => {
        const catalogSelect = jest.fn().mockReturnThis();
        const order = jest
            .fn()
            .mockResolvedValueOnce({ data: null, error: { message: "Could not find a relationship" } })
            .mockResolvedValueOnce({
                data: [
                    {
                        ...catalogRow,
                        connections: '{"max":3,"min":0}',
                    },
                ],
                error: null,
            });
        const catalogQuery = {
            select: catalogSelect,
            in: jest.fn().mockReturnThis(),
            order,
        };
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key");
        const from = jest.fn().mockReturnValue(catalogQuery);
        (manager as unknown as { supabase: unknown }).supabase = { from };

        const [tool] = await (manager as any).fetchRegistryFromSupabase();

        const selectedColumns = catalogSelect.mock.calls.map(([columns]) => columns as string);
        expect(selectedColumns[0]).toContain("tool_categories(");
        expect(selectedColumns[1]).toBe("*");
        expect(tool.version).toBe(catalogRow.version);
        expect(tool.features.connections).toEqual({ min: 0, max: 3 });
    });

    it("maps the normalized view's serialized connections value and preserves the release version", () => {
        const mapped = mapSupabaseToolRow({
            ...catalogRow,
            connections: '{"max":3,"min":0}',
        });

        expect(mapped.version).toBe("2.3.0");
        expect(mapped.features).toMatchObject({ connections: { min: 0, max: 3 } });
        expect(mapped.features).not.toHaveProperty("multiConnection");
        expect(mapped.features).not.toHaveProperty("connectionRequirement");
    });

    it("parses a double-encoded connections feature value from the normalized view", () => {
        const mapped = mapSupabaseToolRow({
            ...catalogRow,
            connections: JSON.stringify('{"max":3,"min":0}'),
        });

        expect(mapped.features?.connections).toEqual({ min: 0, max: 3 });
    });

    it("falls back to legacy connection fields when the serialized connections value is malformed", () => {
        const mapped = mapSupabaseToolRow({
            ...catalogRow,
            connections: '{"min":5,"max":2}',
        });

        expect(mapped.features).toMatchObject({ multiConnection: "optional", connectionRequirement: "required" });
        expect(mapped.features).not.toHaveProperty("connections");
    });

    it("fetches, submits, and upvotes tool ideas using the install identity", async () => {
        const installIdManager = new InstallIdManager(new SettingsManager());
        jest.spyOn(installIdManager, "getInstallId").mockReturnValue("install-123");
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", installIdManager);
        const rpc = jest.fn().mockResolvedValueOnce({
            data: [
                {
                    id: "00000000-0000-4000-8000-000000000001",
                    title: "Tool idea",
                    description: "Details",
                    upvotes: "4",
                    created_at: "2026-10-01T00:00:00Z",
                    has_upvoted: false,
                    idea_type: "tool",
                    status: "open",
                    resolution: null,
                    public_note: null,
                    duplicate_of: null,
                    github_issue_url: null,
                    updated_at: "2026-10-01T00:00:00Z",
                },
            ],
            error: null,
        });
        const insert = jest.fn().mockResolvedValue({ error: null });
        const from = jest.fn().mockReturnValue({ insert });
        (manager as unknown as { supabase: unknown }).supabase = { rpc, from };

        await expect(manager.fetchToolIdeas()).resolves.toMatchObject([{ ideaType: "tool", status: "open", upvotes: 4, hasUpvoted: false }]);
        expect(rpc).toHaveBeenCalledWith("get_ideas", { p_install_id: "install-123" });

        await manager.submitToolIdea({ ideaType: "tool", title: "  Idea  ", description: "  Details  ", email: "  user@example.com  " });
        expect(insert).toHaveBeenCalledWith({
            title: "Idea",
            idea_type: "tool",
            description: "Details",
            email: "user@example.com",
            install_id: "install-123",
            app_version: expect.any(String),
        });

        rpc.mockResolvedValueOnce({ data: { upvotes: 5, has_upvoted: true }, error: null });
        const id = "00000000-0000-4000-8000-000000000001";
        await expect(manager.upvoteToolIdea(id)).resolves.toEqual({ upvotes: 5, hasUpvoted: true });
        expect(rpc).toHaveBeenLastCalledWith("upvote_tool_idea", { p_idea_id: id, p_install_id: "install-123" });
        rpc.mockResolvedValueOnce({ data: [{ upvotes: "4", has_upvoted: false }], error: null });
        await expect(manager.removeToolIdeaVote(id)).resolves.toEqual({ upvotes: 4, hasUpvoted: false });
        expect(rpc).toHaveBeenLastCalledWith("remove_tool_idea_vote", { p_idea_id: id, p_install_id: "install-123" });
        rpc.mockResolvedValue({ data: null, error: { message: "Votes cannot be changed for this idea" } });
        await expect(manager.removeToolIdeaVote(id)).rejects.toThrow("Votes cannot be changed");
        await expect(manager.upvoteToolIdea(id)).rejects.toThrow("Votes cannot be changed");
        await expect(manager.fetchToolIdeas()).rejects.toThrow("Votes cannot be changed");
        expect(rpc.mock.calls.every(([name]) => name !== "get_tool_ideas")).toBe(true);
    });

    it.each<IdeaType>(["tool", "pptb_desktop", "pptb_vscode"])("inserts explicit %s classification and only permitted submission fields", async (ideaType) => {
        const identity = new InstallIdManager(new SettingsManager());
        jest.spyOn(identity, "getInstallId").mockReturnValue("installation-a");
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", identity);
        const insert = jest.fn().mockResolvedValue({ error: null });
        const from = jest.fn().mockReturnValue({ insert });
        (manager as unknown as { supabase: unknown }).supabase = { from };
        const submission = { ideaType, title: " Title ", description: " Details ", status: "closed", publicNote: "not client writable" };
        await manager.submitToolIdea(submission);
        expect(from).toHaveBeenCalledWith("tool_ideas");
        expect(insert).toHaveBeenCalledWith({
            idea_type: ideaType,
            title: "Title",
            description: "Details",
            email: null,
            install_id: "installation-a",
            app_version: expect.any(String),
        });
    });

    it("uses explicit repeated add/remove RPCs and preserves returned state without a toggle or direct vote-table writes", async () => {
        const identity = new InstallIdManager(new SettingsManager());
        jest.spyOn(identity, "getInstallId").mockReturnValue("installation-a");
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", identity);
        const rpc = jest
            .fn()
            .mockResolvedValueOnce({ data: [{ upvotes: 3, has_upvoted: true }], error: null })
            .mockResolvedValueOnce({ data: [{ upvotes: 3, has_upvoted: true }], error: null })
            .mockResolvedValueOnce({ data: [{ upvotes: 2, has_upvoted: false }], error: null })
            .mockResolvedValueOnce({ data: [{ upvotes: 2, has_upvoted: false }], error: null })
            .mockResolvedValueOnce({ data: [{ upvotes: 3, has_upvoted: true }], error: null });
        (manager as unknown as { supabase: unknown }).supabase = { rpc };
        const id = "00000000-0000-4000-8000-000000000001";
        for (const expected of [3, 3]) await expect(manager.upvoteToolIdea(id)).resolves.toEqual({ upvotes: expected, hasUpvoted: true });
        for (const expected of [2, 2]) await expect(manager.removeToolIdeaVote(id)).resolves.toEqual({ upvotes: expected, hasUpvoted: false });
        await expect(manager.upvoteToolIdea(id)).resolves.toEqual({ upvotes: 3, hasUpvoted: true });
        expect(rpc.mock.calls.map(([name]) => name)).toEqual(["upvote_tool_idea", "upvote_tool_idea", "remove_tool_idea_vote", "remove_tool_idea_vote", "upvote_tool_idea"]);
        expect(rpc.mock.calls.every(([, params]) => params.p_install_id === "installation-a")).toBe(true);
    });

    it("forwards separate installation identities unchanged for reads and removal", async () => {
        const rpc = jest.fn().mockResolvedValue({ data: [{ upvotes: 7, has_upvoted: false }], error: null });
        const id = "00000000-0000-4000-8000-000000000001";
        for (const installId of ["installation-a", "installation-b"]) {
            const identity = new InstallIdManager(new SettingsManager());
            jest.spyOn(identity, "getInstallId").mockReturnValue(installId);
            const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", identity);
            (manager as unknown as { supabase: unknown }).supabase = { rpc };
            await manager.removeToolIdeaVote(id);
            expect(rpc).toHaveBeenLastCalledWith("remove_tool_idea_vote", { p_idea_id: id, p_install_id: installId });
            rpc.mockResolvedValueOnce({ data: [], error: null });
            await manager.fetchToolIdeas();
            expect(rpc).toHaveBeenLastCalledWith("get_ideas", { p_install_id: installId });
        }
    });

    it("rejects invalid migrated responses and missing removal RPCs explicitly", async () => {
        const identity = new InstallIdManager(new SettingsManager());
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", identity);
        const rpc = jest.fn().mockResolvedValue({ data: null, error: null });
        (manager as unknown as { supabase: unknown }).supabase = { rpc };
        await expect(manager.fetchToolIdeas()).rejects.toThrow("Invalid Ideas response");
        const id = "00000000-0000-4000-8000-000000000001";
        await expect(manager.upvoteToolIdea(id)).rejects.toThrow("Invalid Ideas response");
        rpc.mockResolvedValue({ data: null, error: { message: "remove_tool_idea_vote was not found" } });
        await expect(manager.removeToolIdeaVote(id)).rejects.toThrow("remove_tool_idea_vote was not found");
        await expect(manager.removeToolIdeaVote("invalid")).rejects.toThrow("valid idea ID");
    });

    it.each([false, true])("persists release metadata and package API declarations on install (new APIs: %s)", async (withApis) => {
        const extractedPath = path.join(toolsDirectory, "extracted");
        fs.mkdirSync(extractedPath, { recursive: true });
        const apis = { pp: { required: false }, arm: { required: true }, graph: { scopes: ["User.Read"] } };
        fs.writeFileSync(path.join(extractedPath, "package.json"), JSON.stringify({ name: "@contoso/catalog-tool", version: "2.3.0", ...(withApis ? { features: { connections: 1, apis } } : {}) }));

        const release = mapSupabaseToolRow({ ...catalogRow, connections: '{"max":3,"min":0}' });
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key");
        jest.spyOn(manager, "fetchRegistry").mockResolvedValue([release]);
        jest.spyOn(manager, "downloadTool").mockImplementation(async (_tool, targetPath) => {
            if (!targetPath) throw new Error("Expected staged download destination");
            fs.cpSync(extractedPath, targetPath, { recursive: true });
            return targetPath;
        });
        jest.spyOn(manager, "trackToolDownload").mockResolvedValue();

        const manifest = await manager.installTool("catalog-tool");
        expect(manifest).toMatchObject({
            version: "2.3.0",
            sourceUrl: catalogRow.download,
            readmeUrl: catalogRow.readme_url,
            features: withApis ? { ...release.features, apis, enabledForPowerPlatformAPI: undefined } : release.features,
            minAPI: "1.2.0",
            mcpHeadlessEnabled: true,
            maturity: "verified",
        });
        const persistedManifest = JSON.parse(fs.readFileSync(path.join(toolsDirectory, "manifest.json"), "utf-8")).tools[0];
        expect(persistedManifest.readmeUrl).toBe(catalogRow.readme_url);
        expect(persistedManifest.features.connections).toEqual({ min: 0, max: 3 });
        if (withApis) expect(persistedManifest.features.apis).toEqual(apis);
        expect(persistedManifest).not.toHaveProperty("readme");

        const appManager = new ToolManager(toolsDirectory);
        const installTool = jest.fn().mockResolvedValue(manifest);
        (appManager as unknown as { registryManager: { installTool: typeof installTool } }).registryManager = { installTool };
        jest.spyOn(appManager, "isToolLoaded").mockReturnValue(false);
        jest.spyOn(appManager, "loadTool").mockResolvedValue({ id: manifest.id } as any);

        await appManager.updateTool("catalog-tool");
        expect(installTool).toHaveBeenCalledWith("catalog-tool");
    });

    it("installs npm-published archives that wrap the tool in a package folder", async () => {
        const extractedPath = path.join(toolsDirectory, "extracted-npm");
        fs.mkdirSync(path.join(extractedPath, "package", "dist"), { recursive: true });
        fs.writeFileSync(path.join(extractedPath, "package", "package.json"), JSON.stringify({ name: "@contoso/catalog-tool", version: "2.3.0" }));
        fs.writeFileSync(path.join(extractedPath, "package", "dist", "index.html"), "<html></html>");

        const release = mapSupabaseToolRow(catalogRow);
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key");
        jest.spyOn(manager, "fetchRegistry").mockResolvedValue([release]);
        jest.spyOn(manager, "downloadTool").mockImplementation(async (_tool, targetPath) => {
            if (!targetPath) throw new Error("Expected staged download destination");
            fs.cpSync(extractedPath, targetPath, { recursive: true });
            return targetPath;
        });
        jest.spyOn(manager, "trackToolDownload").mockResolvedValue();

        const manifest = await manager.installTool("catalog-tool");

        expect(manifest.version).toBe("2.3.0");
        expect(fs.existsSync(path.join(manifest.installPath, "package.json"))).toBe(true);
        expect(fs.existsSync(path.join(manifest.installPath, "dist", "index.html"))).toBe(true);
        expect(fs.existsSync(path.join(manifest.installPath, "package"))).toBe(false);
    });
});

describe("ToolRegistryManager marketplace source failures", () => {
    const builtinSource = { id: "builtin", type: "builtin" as const, label: "PPTB Marketplace", url: "", enabled: true };
    const privateSource = { id: "private-1", type: "private" as const, label: "Contoso Marketplace", url: "https://marketplace.contoso.internal/registry.json", enabled: true };
    const authSource = {
        id: "private-auth",
        type: "private" as const,
        label: "Secure Marketplace",
        url: "https://contoso.blob.core.windows.net/tools/registry.json",
        enabled: true,
        auth: { type: "entra" as const, clientId: "client-1" },
    };
    const secureRegistryJson = JSON.stringify({ tools: [{ id: "secure-tool", name: "Secure Tool", version: "1.0.0", description: "Private", downloadUrl: "secure-tool.tgz" }] });
    let toolsDirectory: string;

    const createManager = (sources: Array<typeof builtinSource | typeof privateSource>, azureBlobBaseUrl = "") => {
        const manager = new ToolRegistryManager(toolsDirectory, "https://supabase.example", "anon-key", undefined, undefined, { getMarketplaceSources: () => sources });
        (manager as unknown as { azureBlobBaseUrl: string }).azureBlobBaseUrl = azureBlobBaseUrl;
        return manager;
    };

    beforeEach(() => {
        toolsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "pptb-registry-failure-test-"));
    });

    afterEach(() => {
        jest.restoreAllMocks();
        fs.rmSync(toolsDirectory, { recursive: true, force: true });
    });

    it("loads the Azure Blob mirror with a warning when Supabase fails", async () => {
        const manager = createManager([builtinSource], "https://blob.example/tools");
        jest.spyOn(manager as any, "fetchRegistryFromSupabase").mockRejectedValue(new Error("Supabase registry query failed: fetch failed"));
        jest.spyOn(manager as any, "fetchAzureBlobRegistry").mockResolvedValue([{ id: "mirror-tool", name: "Mirror Tool", version: "1.0.0" }]);

        const tools = await manager.fetchRegistry();

        expect(tools.map((tool) => tool.id)).toEqual(["mirror-tool"]);
        expect(manager.getRegistryIssues()).toEqual([expect.objectContaining({ sourceId: "builtin", severity: "warning", message: expect.stringContaining("backup mirror") })]);
    });

    it("throws instead of using a bundled registry when Supabase and the mirror both fail", async () => {
        const manager = createManager([builtinSource], "https://blob.example/tools");
        jest.spyOn(manager as any, "fetchRegistryFromSupabase").mockRejectedValue(new Error("Supabase registry query failed: fetch failed"));
        jest.spyOn(manager as any, "fetchAzureBlobRegistry").mockRejectedValue(new Error("Registry request failed (HTTP 503)"));
        const localRegistry = jest.spyOn(manager as any, "fetchLocalRegistry");

        await expect(manager.fetchRegistry()).rejects.toThrow(/fetch failed.*backup mirror also failed: Registry request failed \(HTTP 503\)/s);
        expect(localRegistry).not.toHaveBeenCalled();
    });

    it("throws when Supabase fails and no mirror is configured", async () => {
        const manager = createManager([builtinSource]);
        jest.spyOn(manager as any, "fetchRegistryFromSupabase").mockRejectedValue(new Error("Supabase registry query failed: fetch failed"));

        await expect(manager.fetchRegistry()).rejects.toThrow("No backup mirror is configured");
    });

    it("reports a failing private source as an issue while loading the other sources", async () => {
        const sentryHelper = await import("../../../../src/common/sentryHelper");
        const captureException = jest.spyOn(sentryHelper, "captureException").mockImplementation(() => undefined);
        const manager = createManager([builtinSource, privateSource]);
        jest.spyOn(manager as any, "fetchRegistryFromSupabase").mockResolvedValue([{ id: "public-tool", name: "Public Tool", version: "1.0.0" }]);
        jest.spyOn(manager as any, "fetchRegistryJsonText").mockRejectedValue(Object.assign(new Error("getaddrinfo ENOTFOUND marketplace.contoso.internal"), { code: "ENOTFOUND" }));

        const tools = await manager.fetchRegistry();

        expect(tools.map((tool) => tool.id)).toEqual(["public-tool"]);
        expect(manager.getRegistryIssues()).toEqual([
            expect.objectContaining({ sourceId: "private-1", sourceLabel: "Contoso Marketplace", severity: "error", message: expect.stringContaining("ENOTFOUND") }),
        ]);
        expect(captureException).toHaveBeenCalledTimes(1);
        const telemetry = JSON.stringify(captureException.mock.calls[0]);
        expect(telemetry).toContain("private-source");
        expect(telemetry).not.toContain("contoso");
    });

    it("maps standard registry.json fields from a private source without analytics fields", async () => {
        const manager = createManager([privateSource]);
        jest.spyOn(manager as any, "fetchRegistryJsonText").mockResolvedValue(
            JSON.stringify({
                tools: [
                    {
                        id: "private-tool",
                        name: "Private Tool",
                        description: "A tool from a private marketplace",
                        authors: ["Contoso Tools Team"],
                        version: "1.2.0",
                        downloadUrl: "https://marketplace.contoso.internal/packages/private-tool-1.2.0.tar.gz",
                        icon: "https://marketplace.contoso.internal/packages/private-tool/icon.svg",
                        readme: "https://marketplace.contoso.internal/packages/private-tool/README.md",
                        tags: ["dataverse", "example"],
                        minAPI: "1.0.12",
                        repository: "https://github.com/contoso/private-tool",
                        homepage: "https://contoso.internal/private-tool",
                        license: "MIT",
                        maturity: "verified",
                        status: "active",
                        downloads: 42,
                        rating: 4.5,
                        mau: 10,
                    },
                ],
            }),
        );

        const [tool] = await manager.fetchRegistry();

        expect(tool).toMatchObject({
            id: "private-tool",
            readmeUrl: "https://marketplace.contoso.internal/packages/private-tool/README.md",
            icon: "https://marketplace.contoso.internal/packages/private-tool/icon.svg",
            categories: ["dataverse", "example"],
            minAPI: "1.0.12",
            repository: "https://github.com/contoso/private-tool",
            website: "https://contoso.internal/private-tool",
            license: "MIT",
            maturity: "verified",
            marketplaceSourceId: "private-1",
            marketplaceSourceType: "private",
        });
        expect(tool.downloads).toBeUndefined();
        expect(tool.rating).toBeUndefined();
        expect(tool.mau).toBeUndefined();
        expect(tool.npmPackageName).toBeUndefined();
    });

    it("attaches an Entra bearer token when fetching an authenticated private source", async () => {
        const manager = createManager([authSource]);
        const provider = jest.fn().mockResolvedValue("token-1");
        manager.setMarketplaceTokenProvider(provider);
        const fetchText = jest.spyOn(manager as any, "fetchRegistryJsonText").mockResolvedValue(secureRegistryJson);

        const tools = await manager.fetchRegistry();

        expect(tools.map((tool) => tool.id)).toEqual(["secure-tool"]);
        expect(provider).toHaveBeenCalledWith(expect.objectContaining({ id: "private-auth" }), { interactive: false });
        expect(fetchText).toHaveBeenCalledWith(authSource.url, expect.objectContaining({ Authorization: "Bearer token-1", "x-ms-version": expect.any(String) }));
    });

    it("answers a 401 bearer challenge by retrying once with a token for the challenged tenant", async () => {
        const manager = createManager([authSource]);
        const provider = jest.fn().mockResolvedValueOnce("token-1").mockResolvedValueOnce("token-2");
        manager.setMarketplaceTokenProvider(provider);
        const challenge = Object.assign(new Error("Registry request failed (HTTP 401)"), {
            statusCode: 401,
            wwwAuthenticate: 'Bearer authorization_uri="https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/oauth2/authorize" resource_id="https://storage.azure.com"',
        });
        const fetchText = jest
            .spyOn(manager as any, "fetchRegistryJsonText")
            .mockRejectedValueOnce(challenge)
            .mockResolvedValueOnce(secureRegistryJson);

        const tools = await manager.fetchRegistry();

        expect(tools.map((tool) => tool.id)).toEqual(["secure-tool"]);
        expect(provider).toHaveBeenNthCalledWith(2, expect.objectContaining({ id: "private-auth" }), { interactive: false, tenantId: "11111111-2222-3333-4444-555555555555" });
        expect(fetchText).toHaveBeenLastCalledWith(authSource.url, expect.objectContaining({ Authorization: "Bearer token-2" }));
    });

    it.each(["http://contoso.blob.core.windows.net/tools/registry.json", "https://user:password@contoso.blob.core.windows.net/tools/registry.json"])(
        "does not acquire or send a bearer token when fetching an unsafe registry URL: %s",
        async (url) => {
            const source = { ...authSource, url };
            const manager = createManager([source]);
            const provider = jest.fn().mockResolvedValue("private-token");
            manager.setMarketplaceTokenProvider(provider);
            const fetchText = jest
                .spyOn(manager as unknown as { fetchRegistryJsonText(url: string, headers?: Record<string, string>): Promise<string> }, "fetchRegistryJsonText")
                .mockResolvedValue(secureRegistryJson);

            await expect(manager.fetchRegistry()).rejects.toThrow("Marketplace authentication requires an HTTPS registry URL without embedded credentials.");

            expect(provider).not.toHaveBeenCalled();
            expect(fetchText).not.toHaveBeenCalled();
        },
    );

    it("reports a sign-in-required issue without telemetry when silent authentication fails", async () => {
        const sentryHelper = await import("../../../../src/common/sentryHelper");
        const captureException = jest.spyOn(sentryHelper, "captureException").mockImplementation(() => undefined);
        const manager = createManager([builtinSource, authSource]);
        jest.spyOn(manager as any, "fetchRegistryFromSupabase").mockResolvedValue([{ id: "public-tool", name: "Public Tool", version: "1.0.0" }]);
        manager.setMarketplaceTokenProvider(jest.fn().mockRejectedValue(marketplaceSignInRequiredError()));

        const tools = await manager.fetchRegistry();

        expect(tools.map((tool) => tool.id)).toEqual(["public-tool"]);
        expect(manager.getRegistryIssues()).toEqual([
            expect.objectContaining({ sourceId: "private-auth", severity: "error", requiresSignIn: true, message: expect.stringContaining("Sign-in required") }),
        ]);
        expect(captureException).not.toHaveBeenCalled();
    });

    it("throws when every enabled source fails", async () => {
        const manager = createManager([privateSource]);
        jest.spyOn(manager as any, "fetchRegistryJsonText").mockRejectedValue(new Error("Registry request failed (HTTP 500)"));

        await expect(manager.fetchRegistry()).rejects.toThrow("Contoso Marketplace: Registry request failed (HTTP 500)");
    });
});
