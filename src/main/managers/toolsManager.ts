import spawn from "cross-spawn";
import { EventEmitter } from "events";
import * as fs from "fs";
import * as path from "path";
import { pathToFileURL } from "url";
import { logError, logInfo, logWarn } from "../../common/logger";
import { hasConnectionSlotDefinitions, resolveConnectionRequirements } from "../../common/connectionSlots";
import {
    CapabilityTagEntry,
    CommunityLinksCollection,
    CspExceptions,
    MarketplaceSource,
    Tool,
    ToolConcernReportResult,
    ToolConcernReportSubmission,
    ToolFeatures,
    ToolIdea,
    ToolIdeaSubmission,
    ToolIdeaUpvoteResult,
    ToolManifest,
    ToolRegistryEntry,
    ToolReviewContext,
} from "../../common/types";
import { resolveReviewVersion } from "../../common/utils/toolReview";
import { readWorkerMetadata } from "../utils/workerMetadata";
import { validateToolPackageKind } from "../utils/extensionPackage";
import { InstallIdManager } from "./installIdManager";
import { ProxyManager } from "./proxyManager";
import { ToolRegistryManager } from "./toolRegistryManager";
import { VersionManager } from "./versionManager";

/**
 * Package.json structure for tool validation
 */
interface ToolPackageJson {
    name: string;
    pptbExtensionKind?: unknown;
    /** Connection providers contributed by the extension (see docs/CONNECTION_PROVIDERS.md) */
    pptbConnectionProviders?: unknown[];
    version?: string;
    displayName?: string;
    description?: string;
    author?: string;
    icon?: string; // Relative path to SVG icon (e.g., "dist/icon.svg")
    cspExceptions?: CspExceptions;
    features?: ToolFeatures;
    repository?: string | { type: string; url: string };
    homepage?: string;
    readme?: string;
}

/**
 * Manages tool plugins using registry-based installation
 * Tools are HTML-first and loaded directly into webviews
 * Note: Legacy npm installation is only available for debug mode
 */
export class ToolManager extends EventEmitter {
    private tools: Map<string, Tool> = new Map();
    private toolsDirectory: string;
    private registryManager: ToolRegistryManager;
    private analyticsCache: Map<string, { downloads?: number; rating?: number; mau?: number }> = new Map();
    private updatingTools: Set<string> = new Set();
    private proxyManager?: ProxyManager;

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
        this.proxyManager = proxyManager;
        this.registryManager = new ToolRegistryManager(toolsDirectory, supabaseUrl, supabaseKey, installIdManager, azureBlobBaseUrl, settingsManager, proxyManager);
        this.ensureToolsDirectory();

        // Forward registry events
        this.registryManager.on("tool:installed", (manifest) => {
            this.emit("tool:installed", manifest);
        });
        this.registryManager.on("tool:uninstalled", (toolId) => {
            // Clear from cache when uninstalled
            this.tools.delete(toolId);
            this.emit("tool:uninstalled", toolId);
        });
    }

    getRegistryManager(): ToolRegistryManager {
        return this.registryManager;
    }

    private createToolFromInstalledManifest(manifest: ToolManifest): Tool {
        if (hasConnectionSlotDefinitions(manifest.features?.connections)) resolveConnectionRequirements(manifest.features);
        const tool: Tool = {
            id: manifest.id,
            name: manifest.name,
            version: manifest.version,
            description: manifest.description,
            authors: manifest.authors,
            icon: manifest.icon,
            cspExceptions: manifest.cspExceptions,
            features: manifest.features,
            categories: manifest.categories,
            license: manifest.license,
            size: manifest.size,
            downloads: manifest.downloads,
            rating: manifest.rating,
            mau: manifest.mau,
            status: manifest.status,
            repository: manifest.repository,
            website: manifest.website,
            readmeUrl: manifest.readmeUrl,
            publishedAt: manifest.publishedAt,
            createdAt: manifest.createdAt,
            minAPI: manifest.minAPI,
            isSupported: VersionManager.isToolSupported(manifest.minAPI),
            mcpHeadlessEnabled: manifest.mcpHeadlessEnabled,
            capabilities: manifest.capabilities,
            workers: manifest.workers,
            marketplaceSourceId: manifest.marketplaceSourceId,
            marketplaceSourceLabel: manifest.marketplaceSourceLabel,
            marketplaceSourceType: manifest.marketplaceSourceType,
            maturity: manifest.maturity,
        };
        if (manifest.source === "local") tool.localPath = manifest.installPath;
        if (manifest.source === "npm" || manifest.source === "local") tool.npmPackageName = manifest.packageName;

        const cached = this.analyticsCache.get(tool.id);
        if (cached) {
            tool.downloads = cached.downloads;
            tool.rating = cached.rating;
            tool.mau = cached.mau;
        }

        return tool;
    }

    /**
     * Ensure the tools directory exists
     */
    private ensureToolsDirectory(): void {
        if (!fs.existsSync(this.toolsDirectory)) {
            fs.mkdirSync(this.toolsDirectory, { recursive: true });
        }
    }

    /**
     * Load a tool from registry manifest
     * Loads tool metadata for webview rendering
     */
    async loadTool(toolId: string): Promise<Tool> {
        try {
            // Load from registry manifest
            const manifest = await this.registryManager.getInstalledManifest(toolId);
            if (!manifest) {
                throw new Error(`Tool ${toolId} not found in registry`);
            }
            if (manifest.source === "local") return this.loadLocalTool(manifest.installPath);
            if (manifest.source === "npm") {
                if (!manifest.packageName) throw new Error(`Npm tool ${toolId} is missing its package name`);
                return this.loadNpmTool(manifest.packageName);
            }
            const packageJsonPath = path.join(manifest.installPath, "package.json");
            if (fs.existsSync(packageJsonPath)) {
                validateToolPackageKind(JSON.parse(fs.readFileSync(packageJsonPath, "utf-8")));
            }
            const tool = this.loadToolFromManifest(manifest);

            // Refresh analytics for this tool only (non-blocking)
            this.refreshAnalyticsForTools([toolId]).catch((error) => {
                logError(`[ToolManager] Failed to refresh analytics for ${toolId}`, error);
            });

            return tool;
        } catch (error) {
            throw new Error(`Failed to load tool ${toolId}: ${(error as Error).message}`);
        }
    }

    /**
     * Load tool from registry manifest
     */
    private loadToolFromManifest(manifest: ToolManifest): Tool {
        const tool = this.createToolFromInstalledManifest(manifest);
        this.tools.set(tool.id, tool);
        this.emit("tool:loaded", tool);

        return tool;
    }

    /**
     * Load all installed tools from registry
     */
    async loadAllInstalledTools(): Promise<void> {
        // Load registry-based tools
        const registryTools = await this.registryManager.getInstalledTools();
        const toolIds: string[] = [];

        for (const manifest of registryTools) {
            try {
                await this.loadTool(manifest.id);
                toolIds.push(manifest.id);
            } catch (error) {
                logError(`Failed to load registry tool ${manifest.id}`, error);
            }
        }

        await this.refreshAnalyticsForTools(toolIds);
    }

    /**
     * Unload a tool
     */
    unloadTool(toolId: string): void {
        const tool = this.tools.get(toolId);
        if (tool) {
            // Too soon to delete it
            //this.tools.delete(toolId);
            this.emit("tool:unloaded", tool);
        }
    }

    /**
     * Get a loaded tool
     */
    getTool(toolId: string): Tool | undefined {
        const tool = this.tools.get(toolId);
        if (tool) {
            // Always recompute isSupported in case ToolBox version changed
            tool.isSupported = VersionManager.isToolSupported(tool.minAPI);
            return tool;
        }

        const manifest = this.registryManager.getInstalledManifestSync(toolId);
        if (manifest) {
            return this.createToolFromInstalledManifest(manifest);
        }

        return undefined;
    }

    resolveInvocationTarget(targetIdentifier: string): Tool | undefined {
        const toolById = this.getTool(targetIdentifier);
        if (toolById) {
            return toolById;
        }

        const matchingTools = new Map<string, Tool>();
        this.tools.forEach((tool) => {
            if (tool.npmPackageName === targetIdentifier) {
                matchingTools.set(tool.id, tool);
            }
        });
        this.registryManager.getInstalledToolsSync().forEach((manifest) => {
            if (manifest.packageName === targetIdentifier && !matchingTools.has(manifest.id)) {
                matchingTools.set(manifest.id, this.createToolFromInstalledManifest(manifest));
            }
        });

        if (matchingTools.size > 1) {
            throw new Error(`Multiple installed tools match package name: ${targetIdentifier}`);
        }

        return matchingTools.values().next().value;
    }

    getInstalledManifestSync(toolId: string): ToolManifest | null {
        return this.registryManager.getInstalledManifestSync(toolId);
    }

    /**
     * Get all loaded tools
     */
    getAllTools(): Tool[] {
        const toolsById = new Map<string, Tool>();

        // Prefer installed tools from manifest so the sidebar stays stable even
        // when a tool is temporarily unloaded during update.
        const installedManifests = this.registryManager.getInstalledToolsSync();
        installedManifests.forEach((manifest) => {
            const loaded = this.tools.get(manifest.id);
            if (loaded) {
                // Always recompute isSupported in case ToolBox version changed
                loaded.isSupported = VersionManager.isToolSupported(loaded.minAPI);
                toolsById.set(manifest.id, loaded);
            } else {
                toolsById.set(manifest.id, this.createToolFromInstalledManifest(manifest));
            }
        });

        // Include any loaded tools that might not be in the registry manifest
        // (e.g., local dev tools).
        this.tools.forEach((tool, id) => {
            if (!toolsById.has(id)) {
                // Recompute isSupported for these tools too
                tool.isSupported = VersionManager.isToolSupported(tool.minAPI);
                toolsById.set(id, tool);
            }
        });

        return Array.from(toolsById.values());
    }

    /**
     * Check if a tool is loaded
     */
    isToolLoaded(toolId: string): boolean {
        return this.tools.has(toolId);
    }

    /**
     * Install a tool from the registry (primary method)
     */
    async installToolFromRegistry(toolId: string): Promise<ToolManifest> {
        logInfo(`[ToolManager] Installing tool from registry: ${toolId}`);
        const manifest = await this.registryManager.installTool(toolId);
        return manifest;
    }

    /**
     * Fetch available tools from registry
     */
    async fetchAvailableTools(options?: { forceRefresh?: boolean }): Promise<ToolRegistryEntry[]> {
        const registryTools = await this.registryManager.fetchRegistry(options);

        return registryTools.map((registryTool) => ({
            id: registryTool.id,
            name: registryTool.name,
            version: registryTool.version,
            description: registryTool.description,
            authors: registryTool.authors,
            icon: registryTool.icon,
            cspExceptions: registryTool.cspExceptions,
            categories: registryTool.categories,
            license: registryTool.license,
            size: registryTool.size,
            downloads: registryTool.downloads,
            rating: registryTool.rating,
            ratingCount: registryTool.ratingCount,
            mau: registryTool.mau,
            features: registryTool.features,
            status: registryTool.status,
            repository: registryTool.repository,
            website: registryTool.website,
            publishedAt: registryTool.publishedAt,
            createdAt: registryTool.createdAt,
            minAPI: registryTool.minAPI,
            readmeUrl: registryTool.readmeUrl,
            downloadUrl: registryTool.downloadUrl,
            checksum: registryTool.checksum,
            npmPackageName: registryTool.npmPackageName,
            mcpHeadlessEnabled: registryTool.mcpHeadlessEnabled,
            marketplaceSourceId: registryTool.marketplaceSourceId,
            marketplaceSourceLabel: registryTool.marketplaceSourceLabel,
            marketplaceSourceType: registryTool.marketplaceSourceType,
            maturity: registryTool.maturity,
            isSupported: VersionManager.isToolSupported(registryTool.minAPI),
        }));
    }

    /**
     * Fetch community resource links from Supabase.
     * Returns null when Supabase is not configured or the query fails.
     */
    async fetchCommunityLinks(): Promise<CommunityLinksCollection | null> {
        return this.registryManager.fetchCommunityLinks();
    }

    /**
     * Returns the list of known capability tags from the registry (backed by Supabase with fallback).
     */
    async getKnownCapabilityTags(): Promise<CapabilityTagEntry[]> {
        return this.registryManager.getKnownCapabilityTags();
    }

    /**
     * Check for tool updates
     */
    async checkForUpdates(toolId: string) {
        return await this.registryManager.checkForUpdates(toolId);
    }

    private async refreshAnalyticsForTools(toolIds: string[]): Promise<void> {
        if (!toolIds.length || !this.registryManager.canFetchRemoteAnalytics()) return;

        const analyticsMap = await this.registryManager.fetchAnalytics(toolIds);
        analyticsMap.forEach((analytics, id) => {
            this.analyticsCache.set(id, analytics);
            const tool = this.tools.get(id);
            if (tool) {
                tool.downloads = analytics.downloads;
                tool.rating = analytics.rating;
                tool.mau = analytics.mau;
            }
        });
    }

    /**
     * Update a tool to the latest version from the registry
     */
    async updateTool(toolId: string): Promise<ToolManifest> {
        logInfo(`[ToolManager] Updating tool: ${toolId}`);

        try {
            // Mark tool as updating
            this.updatingTools.add(toolId);
            this.emit("tool:update-started", toolId);

            // Unload the tool first if it's loaded
            if (this.isToolLoaded(toolId)) {
                this.unloadTool(toolId);
            }

            // Re-install the tool (this will fetch the latest version from registry)
            const manifest = await this.registryManager.installTool(toolId);

            // Load the updated tool
            await this.loadTool(toolId);

            return manifest;
        } finally {
            // Mark tool as no longer updating
            this.updatingTools.delete(toolId);
            this.emit("tool:update-completed", toolId);
        }
    }

    /**
     * Uninstall a tool (handles registry, npm, and local tools)
     */
    async uninstallTool(toolId: string): Promise<void> {
        const tool = this.tools.get(toolId);
        const manifest = this.registryManager.getInstalledManifestSync(toolId);

        if (tool) {
            this.tools.delete(toolId);
            this.emit("tool:unloaded", tool);
        }

        const source = manifest?.source ?? (tool?.localPath ? "local" : tool?.npmPackageName ? "npm" : "registry");
        if (source === "local") {
            await this.registryManager.removeInstalledManifest(toolId);
        } else if (source === "npm") {
            const packageName = manifest?.packageName ?? tool?.npmPackageName;
            const toolPath = manifest?.installPath ?? (packageName ? path.join(this.toolsDirectory, "node_modules", this.resolvePackageDirectoryName(packageName)) : undefined);
            if (toolPath && fs.existsSync(toolPath)) {
                fs.rmSync(toolPath, { recursive: true, force: true });
            }
            await this.registryManager.removeInstalledManifest(toolId);
        } else {
            await this.registryManager.uninstallTool(toolId);
        }
    }

    /**
     * Check if a tool is currently being updated
     */
    isToolUpdating(toolId: string): boolean {
        return this.updatingTools.has(toolId);
    }

    /**
     * Track tool usage for analytics
     * This should be called when a tool is launched/opened
     */
    async trackToolUsage(toolId: string): Promise<void> {
        if (toolId.startsWith("local-") || toolId.startsWith("npm-")) {
            return;
        }

        await this.registryManager.trackToolUsage(toolId);
    }

    /**
     * Submit (or update) this install's star rating/comment for a tool
     */
    async submitToolRating(toolId: string, rating: number, comment?: string, toolVersion?: string): Promise<{ rating?: number; ratingCount?: number }> {
        // Authoritative gate: installation state and version are re-read from local metadata at submit time.
        const version = resolveReviewVersion(this.getToolReviewContext(toolId), toolVersion);
        return this.registryManager.submitToolRating(toolId, rating, comment, version);
    }

    /**
     * Resolve whether a tool is installed locally, based on the installed-tool manifest.
     * Throws if the manifest cannot be read so callers never assume the tool is installed.
     */
    getToolReviewContext(toolId: string): ToolReviewContext {
        const manifest = typeof toolId === "string" && toolId ? this.registryManager.getInstalledManifestStrict(toolId) : null;
        if (!manifest) {
            return { toolId, installed: false };
        }
        return { toolId, installed: true, version: manifest.version, repository: manifest.repository };
    }

    /**
     * Submit a "Report a Concern" for a tool
     */
    async submitConcernReport(report: ToolConcernReportSubmission): Promise<ToolConcernReportResult> {
        return this.registryManager.submitConcernReport(report);
    }

    async fetchToolIdeas(): Promise<ToolIdea[]> {
        return this.registryManager.fetchToolIdeas();
    }

    async submitToolIdea(idea: ToolIdeaSubmission): Promise<void> {
        return this.registryManager.submitToolIdea(idea);
    }

    async upvoteToolIdea(ideaId: string): Promise<ToolIdeaUpvoteResult> {
        return this.registryManager.upvoteToolIdea(ideaId);
    }

    async removeToolIdeaVote(ideaId: string): Promise<ToolIdeaUpvoteResult> {
        return this.registryManager.removeToolIdeaVote(ideaId);
    }

    // ========================================================================
    // DEBUG MODE ONLY: Legacy npm-based installation for tool developers
    // ========================================================================

    /**
     * Check if a package manager is available globally (debug mode only)
     */
    private buildEnv(): Record<string, string> {
        const paths = [...(process.env.PATH || "").split(path.delimiter).filter(Boolean)];

        if (process.platform === "darwin") {
            paths.push("/usr/local/bin", "/opt/homebrew/bin");
        } else if (process.platform === "linux") {
            paths.push("/usr/local/bin", path.join(process.env.HOME || "", ".local", "bin"));
        }

        const home = process.env.HOME || "";
        if (home) {
            paths.push(path.join(home, ".npm-global", "bin"));
            paths.push(path.join(home, ".nvm", "versions", "node", process.version, "bin"));
        }

        return {
            ...process.env,
            ...this.proxyManager?.getProxyEnvironmentVariables(),
            PATH: [...new Set(paths)].join(path.delimiter),
        };
    }

    private async checkPackageManager(command: string): Promise<boolean> {
        return new Promise((resolve) => {
            const env = this.buildEnv();

            const check = spawn(command, ["--version"], { env });

            check.on("close", (code: number) => {
                resolve(code === 0);
            });

            check.on("error", () => {
                resolve(false);
            });
        });
    }

    /**
     * Get the available package manager (debug mode only)
     * Returns null if neither is available
     */
    private async getAvailablePackageManager(): Promise<{ command: string; name: string; env: Record<string, string> } | null> {
        // Check for pnpm first (preferred)
        const hasPnpm = await this.checkPackageManager("pnpm");
        if (hasPnpm) {
            logInfo(`[ToolManager] Found pnpm globally installed`);
            return { command: "pnpm", name: "pnpm", env: this.buildEnv() };
        }

        // Fallback to npm
        const hasNpm = await this.checkPackageManager("npm");
        if (hasNpm) {
            logInfo(`[ToolManager] Found npm globally installed`);
            return { command: "npm", name: "npm", env: this.buildEnv() };
        }

        logError(`[ToolManager] Neither pnpm nor npm found globally installed`);
        return null;
    }

    /**
     * Install a tool from npm (DEBUG MODE ONLY - for tool developers)
     * This method is only for debugging and should not be used in production
     * @param packageName - npm package name
     */
    async installToolForDebug(packageName: string): Promise<void> {
        const pkgManager = await this.getAvailablePackageManager();

        if (!pkgManager) {
            const instructions = this.getInstallInstructions();
            throw new Error(`No package manager found. Please install pnpm or npm globally:\n\n${instructions}`);
        }

        return new Promise((resolve, reject) => {
            logInfo(`[ToolManager] [DEBUG] Installing tool: ${packageName} using ${pkgManager.name}`);

            // Build command based on package manager
            const args =
                pkgManager.name === "pnpm"
                    ? ["add", packageName, "--dir", this.toolsDirectory, "--no-optional", "--prod"]
                    : ["install", packageName, "--prefix", this.toolsDirectory, "--no-optional", "--production"];

            // cross-spawn handles Windows .cmd shims and escapes arguments without shell: true.
            const install = spawn(pkgManager.command, args, { env: pkgManager.env });

            let stderr = "";

            install.stdout?.on("data", (data: Buffer) => {
                const output = data.toString();
                logInfo(`[ToolManager] ${pkgManager.name} stdout: ${output}`);
            });

            install.stderr?.on("data", (data: Buffer) => {
                const output = data.toString();
                stderr += output;
                logError(`[ToolManager] ${pkgManager.name} stderr: ${output}`);
            });

            install.on("close", (code: number) => {
                logInfo(`[ToolManager] ${pkgManager.name} process closed with code: ${code}`);
                if (code !== 0) {
                    reject(new Error(`Tool installation failed with code ${code}${stderr ? `\n${stderr}` : ""}`));
                } else {
                    resolve();
                }
            });

            install.on("error", (err: Error) => {
                logError(`[ToolManager] ${pkgManager.name} process error: ${err.message}`);
                if (err.message.includes("ENOENT")) {
                    const instructions = this.getInstallInstructions();
                    reject(new Error(`${pkgManager.name} command not found. Please install it globally:\n\n${instructions}`));
                } else {
                    reject(err);
                }
            });
        });
    }

    /**
     * Resolve the actual directory name for an npm package inside node_modules.
     * Strips any trailing version/tag specifier so the path is valid on disk.
     * Examples:
     *   "@org/name@1.0.0"  → "@org/name"
     *   "@org/name@beta"   → "@org/name"
     *   "my-tool@beta"     → "my-tool"
     *   "@org/name"        → "@org/name"  (unchanged)
     *   "my-tool"          → "my-tool"    (unchanged)
     */
    private resolvePackageDirectoryName(packageName: string): string {
        if (packageName.startsWith("@")) {
            // Scoped package: @scope/name[@version]
            // Find the '@' that separates the name from the version specifier.
            const withoutLeadingAt = packageName.slice(1); // "scope/name@version"
            const versionAtIndex = withoutLeadingAt.indexOf("@");
            if (versionAtIndex !== -1) {
                return "@" + withoutLeadingAt.slice(0, versionAtIndex);
            }
            return packageName;
        } else {
            // Regular package: name[@version]
            const atIndex = packageName.indexOf("@");
            if (atIndex !== -1) {
                return packageName.slice(0, atIndex);
            }
            return packageName;
        }
    }

    /**
     * Check whether a beta (pre-release) npm package version is available.
     * @param npmPackageName - the npm package name (e.g. "@pptoolbox/my-tool")
     */
    async checkBetaPackage(npmPackageName: string): Promise<{ hasBeta: boolean; betaVersion?: string }> {
        return this.registryManager.checkBetaPackage(npmPackageName);
    }

    /**
     * Install the beta (pre-release) version of a registry tool via npm.
     * Installs the `@beta` dist-tag of the given npm package and loads it.
     * @param npmPackageName - the npm package name (e.g. "@pptoolbox/my-tool")
     */
    async installPrereleaseToolFromNpm(npmPackageName: string): Promise<Tool> {
        logInfo(`[ToolManager] Installing pre-release (beta) tool: ${npmPackageName}`);
        const betaPackageSpec = `${npmPackageName}@beta`;
        try {
            await this.installToolForDebug(betaPackageSpec);
        } catch (installError) {
            const msg = installError instanceof Error ? installError.message : String(installError);
            throw new Error(`Failed to install pre-release package '${betaPackageSpec}': ${msg}`);
        }
        // Use the base package name (no version specifier) to locate the installed directory.
        try {
            const tool = await this.loadNpmTool(npmPackageName);
            return tool;
        } catch (loadError) {
            const msg = loadError instanceof Error ? loadError.message : String(loadError);
            throw new Error(`Pre-release package '${betaPackageSpec}' was installed but could not be loaded: ${msg}`);
        }
    }

    /**
     * Get installation instructions for package managers (debug mode only)
     */
    private getInstallInstructions(): string {
        const platform = process.platform;
        let instructions = "To install a package manager, choose one of the following:\n\n";

        instructions += "**Install pnpm (recommended):**\n";
        if (platform === "win32") {
            instructions += "  • Using npm: npm install -g pnpm\n";
            instructions += "  • Using PowerShell: iwr https://get.pnpm.io/install.ps1 -useb | iex\n";
        } else if (platform === "darwin") {
            instructions += "  • Using npm: npm install -g pnpm\n";
            instructions += "  • Using Homebrew: brew install pnpm\n";
            instructions += "  • Using curl: curl -fsSL https://get.pnpm.io/install.sh | sh -\n";
        } else {
            instructions += "  • Using npm: npm install -g pnpm\n";
            instructions += "  • Using curl: curl -fsSL https://get.pnpm.io/install.sh | sh -\n";
        }

        instructions += "\n**Or use npm (comes with Node.js):**\n";
        instructions += "  • Download from: https://nodejs.org/\n";

        return instructions;
    }

    /**
     * Load an npm-installed tool from node_modules (DEBUG MODE ONLY)
     * This is called after installToolForDebug to register the tool in the tools map
     * @param packageName - npm package name (may include a version/tag specifier like "@beta" or "@1.0.0")
     */
    async loadNpmTool(packageName: string): Promise<Tool> {
        const toolPath = path.join(this.toolsDirectory, "node_modules", this.resolvePackageDirectoryName(packageName));
        try {
            return await this.loadNpmToolMetadata(packageName);
        } catch (error) {
            await this.removeRejectedWorkerMetadata(toolPath, "npm");
            throw error;
        }
    }

    private async removeRejectedWorkerMetadata(toolPath: string, source: "npm" | "local"): Promise<void> {
        const rejectedIds = new Set<string>();
        for (const manifest of this.registryManager.getInstalledToolsSync()) {
            if (manifest.source === source && manifest.workers && path.resolve(manifest.installPath) === path.resolve(toolPath)) rejectedIds.add(manifest.id);
        }
        for (const tool of this.tools.values()) {
            const cachedPath =
                source === "local"
                    ? tool.localPath
                    : !tool.localPath && tool.npmPackageName
                      ? path.join(this.toolsDirectory, "node_modules", this.resolvePackageDirectoryName(tool.npmPackageName))
                      : undefined;
            if (tool.workers && cachedPath && path.resolve(cachedPath) === path.resolve(toolPath)) rejectedIds.add(tool.id);
        }
        for (const toolId of rejectedIds) {
            this.tools.delete(toolId);
            await this.registryManager.removeInstalledManifest(toolId);
        }
    }

    private async loadNpmToolMetadata(packageName: string): Promise<Tool> {
        logInfo(`[ToolManager] [DEBUG] Loading npm tool: ${packageName}`);

        // Resolve the actual directory name in node_modules — strip any version/tag specifier.
        // For scoped packages: @org/name@version → @org/name
        // For regular packages: name@version → name
        const packageDirName = this.resolvePackageDirectoryName(packageName);

        // Construct path to the installed package
        const toolPath = path.join(this.toolsDirectory, "node_modules", packageDirName);

        // Verify the path exists
        if (!fs.existsSync(toolPath)) {
            throw new Error(`Npm tool not found at: ${toolPath}\n\nPlease install the tool first.`);
        }

        // Look for package.json
        const packageJsonPath = path.join(toolPath, "package.json");
        if (!fs.existsSync(packageJsonPath)) {
            throw new Error(`No package.json found in: ${toolPath}`);
        }

        // Read and parse package.json
        let packageJson: ToolPackageJson;
        try {
            const packageJsonContent = fs.readFileSync(packageJsonPath, "utf-8");
            packageJson = JSON.parse(packageJsonContent) as ToolPackageJson;
            if (hasConnectionSlotDefinitions(packageJson.features?.connections)) resolveConnectionRequirements(packageJson.features);
        } catch (error) {
            throw new Error(`Failed to read or parse package.json: ${(error as Error).message}`);
        }
        validateToolPackageKind(packageJson);

        // Verify required fields
        if (!packageJson.name) {
            throw new Error("package.json missing required field: name");
        }

        // Check for dist directory and index.html
        const distPath = path.join(toolPath, "dist");
        const indexHtmlPath = path.join(distPath, "index.html");

        if (!fs.existsSync(indexHtmlPath)) {
            throw new Error(`No dist/index.html found in: ${toolPath}\n\nThe tool package may not be built correctly or may not be compatible with Power Platform Toolbox.`);
        }

        // Exact behavior: remove all '@', replace all '/' with '-'
        const sanitizedToolId = packageJson.name.replace(/@/g, "").replace(/\//g, "-");

        // Create a tool object with npm path metadata
        const toolId = `npm-${sanitizedToolId}`;
        const workers = readWorkerMetadata(toolPath, packageJson);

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

        const tool: Tool = {
            id: toolId,
            name: packageJson.displayName || packageJson.name,
            version: packageJson.version || "0.0.0",
            description: packageJson.description || "Tool installed from npm",
            workers,
            minAPI: packageJson.features?.minAPI,
            isSupported: VersionManager.isToolSupported(packageJson.features?.minAPI),
            authors: typeof packageJson.author === "string" ? [packageJson.author] : undefined,
            icon: packageJson.icon,
            npmPackageName: packageJson.name, // Store the canonical npm package name for loading and invocation lookup
            cspExceptions: packageJson.cspExceptions, // Load CSP exceptions from package.json
            features: packageJson.features, // Load features from package.json (e.g., multi-connection)
            repository: typeof packageJson.repository === "string" ? packageJson.repository : packageJson.repository?.url,
            website: packageJson.homepage,
            readmeUrl: packageJson.readme,
            mcpHeadlessEnabled,
            capabilities, // Invocation capability tags from pptb.config.json
        };

        if (workers || this.registryManager.getInstalledManifestSync(toolId)?.source === "npm") await this.registryManager.saveDevelopmentTool(tool, toolPath, "npm");
        this.tools.set(toolId, tool);
        this.emit("tool:loaded", tool);

        logInfo(`[ToolManager] [DEBUG] Npm tool loaded: ${tool.name} (${toolId})`);
        return tool;
    }

    /**
     * Get webview HTML for a tool with absolute file paths
     * Context (connection URL, token) is passed via postMessage after iframe loads
     */
    getToolWebviewHtml(packageName: string): string | undefined {
        const toolPath = path.join(this.toolsDirectory, packageName);
        const distPath = path.join(toolPath, "dist");
        const distHtmlPath = path.join(distPath, "index.html");

        if (fs.existsSync(distHtmlPath)) {
            let html = fs.readFileSync(distHtmlPath, "utf-8");

            // Convert relative CSS paths to absolute file:// URLs
            html = html.replace(/<link\s+([^>]*)href=["']([^"']+\.css)["']([^>]*)>/gi, (match, before, cssFile, after) => {
                const cssPath = path.join(distPath, cssFile);
                if (fs.existsSync(cssPath)) {
                    const absolutePath = this.pathToFileUrl(cssPath);
                    return `<link ${before}href="${absolutePath}"${after}>`;
                }
                return match;
            });

            // Convert relative JavaScript paths to absolute file:// URLs
            html = html.replace(/<script\s+([^>]*)src=["']([^"']+\.js)["']([^>]*)><\/script>/gi, (match, before, jsFile, after) => {
                const jsPath = path.join(distPath, jsFile);
                if (fs.existsSync(jsPath)) {
                    const absolutePath = this.pathToFileUrl(jsPath);
                    return `<script ${before}src="${absolutePath}"${after}></script>`;
                }
                return match;
            });

            return html;
        }
        return undefined;
    }

    /**
     * Get tool context (connection URL and tool ID) for a tool
     * This is passed to the renderer for postMessage to iframe
     * NOTE: accessToken is NOT included for security - tools must use secure APIs
     */
    getToolContext(packageName: string, connectionUrl?: string): any {
        return {
            connectionUrl: connectionUrl || null,
            toolId: packageName,
        };
    }

    // ========================================================================
    // LOCAL TOOL DEVELOPMENT: Load tools from local directories
    // ========================================================================

    /**
     * Get system directories to protect from tool loading
     */
    private getSystemDirectories(): string[] {
        const platform = process.platform;

        if (platform === "win32") {
            return ["C:\\Windows", "C:\\Program Files", "C:\\Program Files (x86)", "C:\\ProgramData", "C:\\System32"];
        } else if (platform === "darwin") {
            return ["/System", "/Library", "/usr", "/bin", "/sbin", "/private"];
        } else {
            // Linux and other Unix-like systems
            return ["/usr", "/bin", "/sbin", "/etc", "/root", "/sys", "/proc"];
        }
    }

    /**
     * Validate that a local path is safe to use (no path traversal)
     */
    private isPathSafe(localPath: string): boolean {
        // Resolve to absolute path
        const resolvedPath = path.resolve(localPath);

        // Ensure path is absolute after resolution
        if (!path.isAbsolute(resolvedPath)) {
            return false;
        }

        // Check if path contains null bytes (security check)
        if (resolvedPath.includes("\0")) {
            return false;
        }

        // Don't allow loading from system directories
        const systemDirs = this.getSystemDirectories();
        const lowerPath = resolvedPath.toLowerCase();

        for (const sysDir of systemDirs) {
            if (lowerPath.startsWith(sysDir.toLowerCase())) {
                return false;
            }
        }

        return true;
    }

    /**
     * Convert file system path to file:// URL properly across platforms
     * Uses Node.js built-in pathToFileURL for proper encoding
     */
    private pathToFileUrl(filePath: string): string {
        return pathToFileURL(filePath).toString();
    }

    /**
     * Load a tool from a local directory (DEBUG MODE ONLY - for tool developers)
     * This allows developers to test their tools without publishing to npm
     * @param localPath - Absolute path to the tool directory
     */
    async loadLocalTool(localPath: string): Promise<Tool> {
        try {
            return await this.loadLocalToolMetadata(localPath);
        } catch (error) {
            await this.removeRejectedWorkerMetadata(localPath, "local");
            throw error;
        }
    }

    private async loadLocalToolMetadata(localPath: string): Promise<Tool> {
        logInfo(`[ToolManager] [DEBUG] Loading local tool from: ${localPath}`);

        // Validate path safety
        if (!this.isPathSafe(localPath)) {
            throw new Error(`Unsafe path detected: ${localPath}\n\nPaths with '..' or system directories are not allowed for security reasons.`);
        }

        // Verify the path exists
        if (!fs.existsSync(localPath)) {
            throw new Error(`Local tool path does not exist: ${localPath}`);
        }

        // Check if it's a directory
        const stats = fs.statSync(localPath);
        if (!stats.isDirectory()) {
            throw new Error(`Path is not a directory: ${localPath}`);
        }

        // Look for package.json
        const packageJsonPath = path.join(localPath, "package.json");
        if (!fs.existsSync(packageJsonPath)) {
            throw new Error(`No package.json found in: ${localPath}`);
        }

        // Read and parse package.json
        let packageJson: ToolPackageJson;
        try {
            const packageJsonContent = fs.readFileSync(packageJsonPath, "utf-8");
            packageJson = JSON.parse(packageJsonContent) as ToolPackageJson;
            if (hasConnectionSlotDefinitions(packageJson.features?.connections)) resolveConnectionRequirements(packageJson.features);
        } catch (error) {
            throw new Error(`Failed to read or parse package.json: ${(error as Error).message}`);
        }
        validateToolPackageKind(packageJson);

        // Verify required fields
        if (!packageJson.name) {
            throw new Error("package.json missing required field: name");
        }

        // Check for dist directory and index.html
        const distPath = path.join(localPath, "dist");
        const indexHtmlPath = path.join(distPath, "index.html");

        if (!fs.existsSync(indexHtmlPath)) {
            throw new Error(
                `No dist/index.html found in: ${localPath}\n\nPlease build your tool first (e.g., npm run build).\n\nThe tool should have a dist/ directory with an index.html entry point.`,
            );
        }

        // Exact behavior: remove all '@', replace all '/' with '-'
        const sanitizedToolId = packageJson.name.replace(/@/g, "").replace(/\//g, "-");

        // Create a tool object with local path metadata
        const toolId = `local-${sanitizedToolId}`;
        const workers = readWorkerMetadata(localPath, packageJson);

        // Read optional pptb.config.json for invocation capabilities
        let capabilities: string[] | undefined;
        let mcpHeadlessEnabled = false;
        const pptbConfigPath = path.join(localPath, "pptb.config.json");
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

        const tool: Tool = {
            id: toolId,
            name: packageJson.displayName || packageJson.name,
            version: packageJson.version || "0.0.0",
            description: packageJson.description || "Local development tool",
            workers,
            minAPI: packageJson.features?.minAPI,
            isSupported: VersionManager.isToolSupported(packageJson.features?.minAPI),
            authors: typeof packageJson.author === "string" ? [packageJson.author] : undefined,
            icon: packageJson.icon,
            localPath: localPath, // Store the local path for loading
            npmPackageName: packageJson.name, // Store the canonical npm package name for invocation lookup
            cspExceptions: packageJson.cspExceptions, // Load CSP exceptions from package.json
            features: packageJson.features, // Load features from package.json (e.g., multi-connection)
            repository: typeof packageJson.repository === "string" ? packageJson.repository : packageJson.repository?.url,
            website: packageJson.homepage,
            readmeUrl: packageJson.readme,
            mcpHeadlessEnabled,
            capabilities, // Invocation capability tags from pptb.config.json
        };

        // Persist local tools that run background code (workers or connection providers) so they are reloaded at startup
        const declaresConnectionProviders = Array.isArray(packageJson.pptbConnectionProviders) && packageJson.pptbConnectionProviders.length > 0;
        if (workers || declaresConnectionProviders || this.registryManager.getInstalledManifestSync(toolId)?.source === "local")
            await this.registryManager.saveDevelopmentTool(tool, localPath, "local");
        this.tools.set(toolId, tool);
        this.emit("tool:loaded", tool);

        logInfo(`[ToolManager] [DEBUG] Local tool loaded: ${tool.name} (${toolId})`);
        return tool;
    }

    /**
     * Get webview HTML for a local tool with absolute file paths
     * @param localPath - Absolute path to the tool directory
     */
    getLocalToolWebviewHtml(localPath: string): string | undefined {
        // Validate path safety before loading
        if (!this.isPathSafe(localPath)) {
            logError(`[ToolManager] Unsafe local path rejected: ${localPath}`);
            return undefined;
        }

        const distPath = path.join(localPath, "dist");
        const distHtmlPath = path.join(distPath, "index.html");

        if (fs.existsSync(distHtmlPath)) {
            let html = fs.readFileSync(distHtmlPath, "utf-8");

            // Convert relative CSS paths to absolute file:// URLs
            html = html.replace(/<link\s+([^>]*)href=["']([^"']+\.css)["']([^>]*)>/gi, (match, before, cssFile, after) => {
                const cssPath = path.join(distPath, cssFile);
                if (fs.existsSync(cssPath)) {
                    const absolutePath = this.pathToFileUrl(cssPath);
                    return `<link ${before}href="${absolutePath}"${after}>`;
                }
                return match;
            });

            // Convert relative JavaScript paths to absolute file:// URLs
            html = html.replace(/<script\s+([^>]*)src=["']([^"']+\.js)["']([^>]*)><\/script>/gi, (match, before, jsFile, after) => {
                const jsPath = path.join(distPath, jsFile);
                if (fs.existsSync(jsPath)) {
                    const absolutePath = this.pathToFileUrl(jsPath);
                    return `<script ${before}src="${absolutePath}"${after}></script>`;
                }
                return match;
            });

            return html;
        }
        return undefined;
    }
}
