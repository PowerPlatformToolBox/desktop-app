import { createHash } from "crypto";
import spawn from "cross-spawn";
import * as fs from "fs";
import * as path from "path";
import * as tar from "tar";
import { compare as compareSemver, valid as validSemver } from "semver";
import { logError } from "../../common/logger";
import type { InstalledExtension } from "../../common/types";
import { compareVersions } from "../../common/utils/version";
import { validateConnectionProviderPackage } from "../utils/extensionPackage";
import { ConnectionProviderManager } from "./connectionProviderManager";
import { CatalogPackage, ExtensionCatalogManager, PUBLIC_EXTENSION_SOURCE_ID } from "./extensionCatalog";

interface ExtensionRecord {
    id: string;
    kind: "connection-provider";
    packageName: string;
    name: string;
    version: string;
    description: string;
    source: "local" | "npm" | "private" | "public";
    rootPath: string;
    managedPath?: string;
    sourceId?: string;
    catalogId?: string;
    sourceLabel?: string;
    author?: string;
    readmeUrl?: string;
    npmSpec?: string;
}

export class ExtensionManager {
    private readonly manifestPath: string;
    private records: ExtensionRecord[] = [];
    private readonly errors = new Map<string, string>();
    private readonly mutations = new Map<string, Promise<void>>();

    constructor(
        private readonly directory: string,
        private readonly providers: Pick<ConnectionProviderManager, "getProviders" | "registerExtension" | "unregisterExtension">,
        private readonly catalog?: ExtensionCatalogManager,
        private readonly proxyEnvironment: () => Record<string, string> = () => ({}),
    ) {
        fs.mkdirSync(directory, { recursive: true });
        this.manifestPath = path.join(directory, "manifest.json");
        if (fs.existsSync(this.manifestPath)) {
            const parsed: unknown = JSON.parse(fs.readFileSync(this.manifestPath, "utf-8"));
            if (!Array.isArray(parsed)) throw new Error("Extension manifest must be an array");
            this.records = parsed.map((record: unknown) => this.validateRecord(record));
        }
    }

    private validateRecord(value: unknown): ExtensionRecord {
        if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid extension manifest entry");
        const record = value as Record<string, unknown>;
        if (
            typeof record.id !== "string" ||
            typeof record.packageName !== "string" ||
            typeof record.name !== "string" ||
            typeof record.version !== "string" ||
            typeof record.description !== "string" ||
            typeof record.rootPath !== "string" ||
            !path.isAbsolute(record.rootPath) ||
            record.kind !== "connection-provider" ||
            !["local", "npm", "private", "public"].includes(String(record.source))
        ) {
            throw new Error("Invalid extension manifest entry");
        }
        const source = record.source as ExtensionRecord["source"];
        const managedPath = typeof record.managedPath === "string" ? record.managedPath : undefined;
        if (source !== "local") {
            const expected = path.join(this.directory, "packages", record.id);
            if (!/^extension-[a-f0-9]{24}$/.test(record.id) || managedPath !== expected || !record.rootPath.startsWith(`${expected}${path.sep}`)) {
                throw new Error("Invalid managed extension path");
            }
        }
        return {
            id: record.id,
            packageName: record.packageName,
            name: record.name,
            version: record.version,
            description: record.description,
            rootPath: record.rootPath,
            kind: "connection-provider",
            source,
            managedPath,
            sourceId: typeof record.sourceId === "string" ? record.sourceId : undefined,
            catalogId: typeof record.catalogId === "string" ? record.catalogId : undefined,
            sourceLabel: typeof record.sourceLabel === "string" ? record.sourceLabel : undefined,
            author: typeof record.author === "string" ? record.author : undefined,
            readmeUrl: typeof record.readmeUrl === "string" ? record.readmeUrl : undefined,
            npmSpec: typeof record.npmSpec === "string" ? record.npmSpec : undefined,
        };
    }

    private save(records: ExtensionRecord[]): void {
        const temp = `${this.manifestPath}.tmp`;
        fs.writeFileSync(temp, JSON.stringify(records, null, 2));
        fs.renameSync(temp, this.manifestPath);
        this.records = records;
    }

    list(): InstalledExtension[] {
        const providers = this.providers.getProviders();
        return this.records.map((record) => ({
            id: record.id,
            kind: record.kind,
            packageName: record.packageName,
            name: record.name,
            version: record.version,
            description: record.description,
            source: record.source,
            sourceLabel: record.sourceLabel,
            sourceId: record.sourceId,
            author: record.author,
            readmeUrl: record.readmeUrl,
            providers: providers.filter((provider) => provider.extensionId === record.id),
            error: this.errors.get(record.id),
        }));
    }

    async start(): Promise<void> {
        await Promise.all(
            this.records.map(async (record) => {
                try {
                    await this.reload(record.id);
                } catch (error) {
                    logError(`[Extensions] Failed to start ${record.id}`, error);
                }
            }),
        );
    }

    async loadLocal(rootPath: string): Promise<InstalledExtension> {
        if (!path.isAbsolute(rootPath)) throw new Error("Choose an absolute package directory");
        const root = fs.realpathSync(rootPath);
        if (!fs.statSync(root).isDirectory()) throw new Error("Extension path must be a directory");
        const pkg = validateConnectionProviderPackage(root);
        const metadata: { displayName?: unknown; description?: unknown } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf-8"));
        const id = `extension-${createHash("sha256").update(pkg.name).digest("hex").slice(0, 24)}`;
        const record: ExtensionRecord = {
            id,
            kind: "connection-provider",
            packageName: pkg.name,
            name: typeof metadata.displayName === "string" && metadata.displayName.trim() ? metadata.displayName : pkg.name,
            version: pkg.version,
            description: typeof metadata.description === "string" ? metadata.description : "",
            source: "local",
            rootPath: root,
        };
        await this.mutate(id, async () => {
            const existing = this.records.find((item) => item.packageName === pkg.name);
            if (existing && (existing.source !== "local" || existing.rootPath !== root)) throw new Error(`An extension named ${pkg.name} is already loaded from another directory`);
            this.save([...this.records.filter((item) => item.id !== id), record]);
            await this.reloadRecord(record);
        });
        const result = this.list().find((item) => item.id === id);
        if (!result) throw new Error("Extension registration failed");
        return result;
    }

    async reload(id: string): Promise<void> {
        await this.mutate(id, async () => {
            const record = this.records.find((item) => item.id === id);
            if (!record) throw new Error("Extension is not installed");
            await this.reloadRecord(record);
        });
    }

    private async reloadRecord(record: ExtensionRecord): Promise<void> {
        try {
            const pkg = validateConnectionProviderPackage(record.rootPath);
            if (pkg.name !== record.packageName) throw new Error("The package name changed; unload and load it again");
            await this.providers.registerExtension(record.id, record.rootPath);
            if (record.source === "local" && record.version !== pkg.version) {
                this.save(this.records.map((item) => (item.id === record.id ? { ...item, version: pkg.version } : item)));
            }
            this.errors.delete(record.id);
        } catch (error) {
            await this.providers.unregisterExtension(record.id);
            this.errors.set(record.id, error instanceof Error ? error.message : String(error));
            throw error;
        }
    }

    async unload(id: string, onRemoved?: () => Promise<void>): Promise<void> {
        await this.mutate(id, async () => {
            const record = this.records.find((item) => item.id === id);
            if (!record) throw new Error("Extension is not installed");
            await this.providers.unregisterExtension(id);
            const removedPath = record.managedPath ? `${record.managedPath}.removing` : undefined;
            let moved = false;
            try {
                if (record.managedPath && removedPath && fs.existsSync(record.managedPath)) {
                    if (fs.existsSync(removedPath)) throw new Error("A previous removal needs attention");
                    fs.renameSync(record.managedPath, removedPath);
                    moved = true;
                }
                this.save(this.records.filter((item) => item.id !== id));
            } catch (error) {
                if (moved && record.managedPath && removedPath) fs.renameSync(removedPath, record.managedPath);
                await this.providers.registerExtension(id, record.rootPath);
                throw error;
            }
            if (moved && removedPath) {
                try {
                    fs.rmSync(removedPath, { recursive: true, force: true });
                } catch (error) {
                    logError(`[Extensions] Could not remove package files for ${id}`, error);
                }
            }
            this.errors.delete(id);
            if (onRemoved) await onRemoved();
        });
    }

    async installFromCatalog(sourceId: string, catalogId: string, expectedVersion?: string): Promise<InstalledExtension> {
        if (!this.catalog) throw new Error("Extension catalog is unavailable");
        const entry = await this.catalog.find(sourceId, catalogId);
        if (expectedVersion !== undefined && entry.version !== expectedVersion) throw new Error("The catalog version changed; refresh the listing before installing");
        const archive = await this.catalog.download(entry);
        return this.installManaged(entry.packageName, async (stage) => {
            const archivePath = path.join(stage, "download.tar.gz");
            const content = path.join(stage, "content");
            fs.mkdirSync(content);
            fs.writeFileSync(archivePath, archive);
            let total = 0;
            let archiveError: string | undefined;
            await tar.x({
                file: archivePath,
                cwd: content,
                strict: true,
                filter: (name, entry) => {
                    const normalized = name.replace(/\\/g, "/");
                    if (archiveError) return false;
                    if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) {
                        archiveError = "Unsafe archive path";
                        return false;
                    }
                    if (!("type" in entry) || (entry.type !== "File" && entry.type !== "Directory")) {
                        archiveError = "Extension archives cannot contain links or special files";
                        return false;
                    }
                    total += entry.size;
                    if (total > 250 * 1024 * 1024) {
                        archiveError = "Extension archive exceeds the extraction limit";
                        return false;
                    }
                    return true;
                },
            });
            if (archiveError) throw new Error(archiveError);
            const root = fs.existsSync(path.join(content, "package.json")) ? content : path.join(content, "package");
            fs.unlinkSync(archivePath);
            return { root, source: entry.sourceId === PUBLIC_EXTENSION_SOURCE_ID ? "public" : "private", entry };
        });
    }

    async installNpm(spec: string): Promise<InstalledExtension> {
        if (!/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(?:@[a-zA-Z0-9][a-zA-Z0-9._-]*)?$/.test(spec)) {
            throw new Error("Enter an npm package name and optional exact version or tag");
        }
        const packageName = spec.replace(/@[^/]+$/, (suffix, offset: number) => (offset === 0 ? suffix : ""));
        return this.installManaged(packageName, async (stage) => {
            fs.writeFileSync(path.join(stage, "package.json"), '{"private":true}');
            await this.runPnpm(stage, spec);
            return { root: path.join(stage, "node_modules", ...packageName.split("/")), source: "npm", npmSpec: spec };
        });
    }

    private async runPnpm(stage: string, spec: string): Promise<void> {
        await new Promise<void>((resolve, reject) => {
            const args = ["add", "--dir", stage, "--ignore-scripts", "--prod", spec];
            const child = spawn("pnpm", args, {
                env: { ...process.env, ...this.proxyEnvironment() },
                stdio: ["ignore", "ignore", "pipe"],
            });
            let timedOut = false;
            const timer = setTimeout(() => {
                timedOut = true;
                child.kill();
            }, 120_000);
            child.stderr?.resume();
            child.on("error", (error) => {
                clearTimeout(timer);
                reject(error);
            });
            child.on("close", (code) => {
                clearTimeout(timer);
                if (timedOut) reject(new Error("npm package installation timed out"));
                else if (code === 0) resolve();
                else reject(new Error(`npm package installation failed (exit ${code}). Check the package name and npm registry configuration.`));
            });
        });
    }

    async update(id: string): Promise<InstalledExtension> {
        const record = this.records.find((item) => item.id === id);
        if (!record) throw new Error("Extension is not installed");
        if (record.source === "local") throw new Error("Reload local extensions after rebuilding");
        if ((record.source === "private" || record.source === "public") && record.sourceId && record.catalogId) return this.installFromCatalog(record.sourceId, record.catalogId);
        if (record.source === "npm" && record.npmSpec) return this.installNpm(record.npmSpec);
        throw new Error("Extension update source is unavailable");
    }

    async catalogEntries() {
        if (!this.catalog) return { entries: [], issues: ["Extension catalog is unavailable."] };
        const result = await this.catalog.fetch();
        return result;
    }

    private async installManaged(
        packageName: string,
        prepare: (stage: string) => Promise<{ root: string; source: "private" | "public" | "npm"; entry?: CatalogPackage; npmSpec?: string }>,
    ): Promise<InstalledExtension> {
        const id = `extension-${createHash("sha256").update(packageName).digest("hex").slice(0, 24)}`;
        let result: InstalledExtension | undefined;
        await this.mutate(id, async () => {
            const existing = this.records.find((item) => item.id === id);
            if (existing?.source === "local") throw new Error("Unload the local extension before installing this package");
            const packagesDir = path.join(this.directory, "packages");
            fs.mkdirSync(packagesDir, { recursive: true });
            const stage = fs.mkdtempSync(path.join(packagesDir, ".stage-"));
            const target = path.join(packagesDir, id);
            const backup = `${stage}-backup`;
            let promoted = false;
            let backedUp = false;
            let stopped = false;
            try {
                const prepared = await prepare(stage);
                if (existing && (existing.source !== prepared.source || (prepared.entry && (existing.sourceId !== prepared.entry.sourceId || existing.catalogId !== prepared.entry.id)))) {
                    throw new Error("This package is installed from another source; uninstall it before changing sources");
                }
                const root = fs.realpathSync(prepared.root);
                const realStage = fs.realpathSync(stage);
                const relative = path.relative(realStage, root);
                if (!relative || relative.startsWith(`..${path.sep}`) || relative === ".." || path.isAbsolute(relative)) throw new Error("Package root is outside the installation");
                const pkg = validateConnectionProviderPackage(root);
                if (pkg.name !== packageName || (prepared.entry && pkg.version !== prepared.entry.version)) throw new Error("Package identity does not match the catalog");
                if (
                    existing &&
                    prepared.entry &&
                    prepared.source !== "public" &&
                    (validSemver(pkg.version) && validSemver(existing.version) ? compareSemver(pkg.version, existing.version) : compareVersions(pkg.version, existing.version)) < 0
                )
                    throw new Error("The catalog version is older than the installed version");
                const meta: { displayName?: unknown; description?: unknown } = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
                const record: ExtensionRecord = {
                    id,
                    kind: "connection-provider",
                    packageName,
                    version: pkg.version,
                    name: prepared.entry?.name ?? (typeof meta.displayName === "string" ? meta.displayName : packageName),
                    description: prepared.entry?.description ?? (typeof meta.description === "string" ? meta.description : ""),
                    source: prepared.source,
                    rootPath: path.join(target, relative),
                    managedPath: target,
                    sourceId: prepared.entry?.sourceId,
                    catalogId: prepared.entry?.id,
                    sourceLabel: prepared.entry?.sourceLabel,
                    author: prepared.entry?.author,
                    readmeUrl: prepared.entry?.readmeUrl,
                    npmSpec: prepared.npmSpec,
                };
                await this.providers.unregisterExtension(id);
                stopped = true;
                if (fs.existsSync(target)) {
                    fs.renameSync(target, backup);
                    backedUp = true;
                }
                fs.renameSync(stage, target);
                promoted = true;
                await this.providers.registerExtension(id, record.rootPath);
                const failure = this.providers.getProviders().find((provider) => provider.extensionId === id && provider.status === "error");
                if (existing && failure) throw new Error(`Updated provider failed to start: ${failure.error ?? failure.displayName}`);
                this.save([...this.records.filter((item) => item.id !== id), record]);
                this.errors.delete(id);
                result = this.list().find((item) => item.id === id);
                if (backedUp) {
                    try {
                        fs.rmSync(backup, { recursive: true, force: true });
                    } catch (error) {
                        logError(`[Extensions] Could not remove installation backup for ${id}`, error);
                    }
                }
            } catch (error) {
                if (promoted) {
                    await this.providers.unregisterExtension(id);
                    fs.rmSync(target, { recursive: true, force: true });
                }
                if (backedUp) fs.renameSync(backup, target);
                if (existing && stopped) {
                    try {
                        await this.providers.registerExtension(id, existing.rootPath);
                    } catch (restoreError) {
                        logError(`[Extensions] Failed to restore ${id}`, restoreError);
                    }
                }
                throw error;
            } finally {
                fs.rmSync(stage, { recursive: true, force: true });
            }
        });
        if (!result) throw new Error("Extension installation failed");
        return result;
    }

    private async mutate(id: string, operation: () => Promise<void>): Promise<void> {
        const previous = this.mutations.get(id);
        const current = (previous ? previous.catch(() => undefined) : Promise.resolve()).then(operation);
        this.mutations.set(id, current);
        try {
            await current;
        } finally {
            if (this.mutations.get(id) === current) this.mutations.delete(id);
        }
    }
}
