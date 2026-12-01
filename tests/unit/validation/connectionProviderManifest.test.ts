import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import { spawnSync } from "child_process";
import * as ts from "typescript";
import { validateConnectionProviderFiles } from "../../../packages/validation/src/extensionFiles";
import { fetchNpmPackageMetadata } from "../../../packages/validation/src/npm";
import { validateConnectionProviderPackageJson, validatePackageJson } from "../../../packages/validation/src/validate";
import { validateConnectionProviderPackage, validateToolPackageKind } from "../../../src/main/utils/extensionPackage";

const manifest = {
    name: "@example/provider",
    version: "1.0.0",
    pptbExtensionKind: "connection-provider",
    pptbConnectionProviders: [{ id: "example", main: "dist/provider.js" }],
};

describe("connection provider manifest", () => {
    let root: string;

    beforeEach(() => {
        root = fs.mkdtempSync(path.join(os.tmpdir(), "pptb-validation-"));
        fs.mkdirSync(path.join(root, "dist"));
        fs.writeFileSync(path.join(root, "dist", "provider.js"), "");
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(manifest));
    });

    afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

    it("accepts a provider without tool intake fields and applies the same contract at runtime", () => {
        const result = validateConnectionProviderPackageJson(manifest);
        expect(result.valid).toBe(true);
        expect(result.packageInfo).toEqual(manifest);
        expect(validateConnectionProviderFiles(root, manifest.pptbConnectionProviders)).toEqual([]);
        expect(validateConnectionProviderPackage(root)).toMatchObject({ name: manifest.name, providers: [{ id: "example", displayName: "example" }] });
    });

    it.each([
        [{ ...manifest, pptbExtensionKind: undefined }, "pptbExtensionKind"],
        [{ ...manifest, pptbExtensionKind: "theme" }, "pptbExtensionKind"],
        [{ ...manifest, pptbConnectionProviders: [] }, "at least one"],
        [{ ...manifest, pptbConnectionProviders: [null] }, "must be an object"],
        [{ ...manifest, pptbConnectionProviders: [{ id: "invalid/id", main: "file.js" }] }, "ID"],
        [
            {
                ...manifest,
                pptbConnectionProviders: [
                    { id: "a", main: "file.js" },
                    { id: "a", main: "other.js" },
                ],
            },
            "Duplicate",
        ],
        [{ ...manifest, pptbConnectionProviders: [{ id: "a", main: "../escape.js" }] }, "relative module path"],
        [{ ...manifest, pptbConnectionProviders: [{ id: "a", main: "C:\\escape.js" }] }, "relative module path"],
        [{ ...manifest, pptbConnectionProviders: [{ id: "a", main: "dist\\file.js" }] }, "relative module path"],
        [{ ...manifest, pptbConnectionProviders: [{ id: "a", main: "file.js", displayName: " " }] }, "displayName"],
    ])("rejects malformed manifests consistently", (value, message) => {
        expect(validateConnectionProviderPackageJson(value).errors.join("; ")).toContain(message);
        fs.writeFileSync(path.join(root, "package.json"), JSON.stringify(value));
        expect(() => validateConnectionProviderPackage(root)).toThrow(message);
    });

    it("rejects missing and escaping provider files", () => {
        fs.unlinkSync(path.join(root, "dist", "provider.js"));
        expect(validateConnectionProviderFiles(root, manifest.pptbConnectionProviders)).toEqual([expect.stringContaining("not found")]);
        expect(() => validateConnectionProviderPackage(root)).toThrow("not found");
        if (process.platform !== "win32") {
            fs.symlinkSync(os.tmpdir(), path.join(root, "dist", "provider.js"));
            expect(validateConnectionProviderFiles(root, manifest.pptbConnectionProviders)).toEqual([expect.stringContaining("inside the package")]);
        }
    });

    it("rejects extension declarations in both tool validators", async () => {
        const tool = { name: "tool", version: "1.0.0", pptbConnectionProviders: [] };
        expect((await validatePackageJson(tool, { skipUrlChecks: true })).errors).toContain("Tool packages cannot declare an extension kind or connection providers");
        const mirror = require("../../../packages/lib/validate.js") as { validatePackageJson: typeof validatePackageJson };
        expect((await mirror.validatePackageJson(tool, { skipUrlChecks: true })).errors).toContain("Tool packages cannot declare an extension kind or connection providers");
        expect(() => validateToolPackageKind(tool)).toThrow("Tool packages cannot declare");
    });

    it("preserves extension declarations in npm metadata so tool validation rejects them", async () => {
        const request = jest.spyOn(globalThis, "fetch").mockResolvedValue(
            new Response(
                JSON.stringify({
                    "dist-tags": { latest: "1.0.0" },
                    versions: { "1.0.0": { ...manifest, dist: { tarball: "https://registry.npmjs.org/example.tgz" } } },
                }),
            ),
        );
        try {
            const result = await fetchNpmPackageMetadata(manifest.name);
            expect(result.success).toBe(true);
            if (!result.success) throw new Error(result.error);
            expect(result.data.packageInfo.pptbExtensionKind).toBe("connection-provider");
            expect(result.data.packageInfo.pptbConnectionProviders).toEqual(manifest.pptbConnectionProviders);
            expect((await validatePackageJson(result.data.packageInfo, { skipUrlChecks: true })).valid).toBe(false);
        } finally {
            request.mockRestore();
        }
    });

    it("validates provider packages and module files through the CLI", () => {
        const run = () =>
            spawnSync(process.execPath, ["-r", require.resolve("ts-node/register/transpile-only"), path.resolve(__dirname, "../../../packages/validation/src/cli.ts")], {
                cwd: root,
                encoding: "utf8",
                env: { ...process.env, TS_NODE_PROJECT: path.resolve(__dirname, "../../../packages/validation/tsconfig.json") },
            });
        const valid = run();
        expect(valid.status).toBe(0);
        fs.unlinkSync(path.join(root, "dist", "provider.js"));
        const missing = run();
        expect(missing.status).toBe(1);
        expect(missing.stderr).toContain("module was not found");
    });

    it("exports manifest types that distinguish providers from tools", () => {
        const entry = path.resolve(__dirname, "../../../packages/types");
        const file = path.join(root, "check.ts");
        fs.writeFileSync(
            file,
            `import type { ConnectionProviderPackageManifest, ExtensionKind, ExtensionPackageManifest, ExtensionPackageManifestBase, ToolPackageKind } from ${JSON.stringify(entry)};
import type { ExtensionPackageManifest as ExtensionSubpath } from ${JSON.stringify(path.join(entry, "extension"))};
import type { ConnectionProviderPackageManifest as ProviderSubpath } from ${JSON.stringify(path.join(entry, "connectionProvider"))};
const provider: ConnectionProviderPackageManifest = { name: "test", version: "1.0.0", pptbExtensionKind: "connection-provider", pptbConnectionProviders: [{ id: "p", main: "p.js" }] };
const kind: ExtensionKind = "connection-provider";
const base: ExtensionPackageManifestBase = provider;
const extension: ExtensionPackageManifest = provider;
const subpath: ExtensionSubpath = extension;
const providerSubpath: ProviderSubpath = subpath;
const tool: ToolPackageKind = {};
// @ts-expect-error a tool cannot declare provider fields
const mixed: ToolPackageKind = { pptbConnectionProviders: [] };
// @ts-expect-error an extension must declare at least one provider
const empty: ConnectionProviderPackageManifest = { ...provider, pptbConnectionProviders: [] };
// @ts-expect-error the shared manifest also requires provider declarations
const incomplete: ExtensionPackageManifest = { name: "test", version: "1.0.0", pptbExtensionKind: "connection-provider" };
// @ts-expect-error future extension kinds are not supported
const unsupported: ExtensionKind = "theme";
// @ts-expect-error a tool is not an extension
const notExtension: ExtensionPackageManifest = tool;
void [kind, base, providerSubpath, tool, mixed, empty, incomplete, unsupported, notExtension];
`,
        );
        const program = ts.createProgram([file], { noEmit: true, strict: true, skipLibCheck: true, module: ts.ModuleKind.Node16, moduleResolution: ts.ModuleResolutionKind.Node16 });
        expect(ts.getPreEmitDiagnostics(program).map((item) => ts.flattenDiagnosticMessageText(item.messageText, "\n"))).toEqual([]);
    });
});
