/**
 * Marketplace management module
 * Handles tool library, marketplace UI, and tool installation
 */

import { resolveConnectionSlots } from "../../common/connectionSlots";
import { logError, logInfo, logWarn } from "../../common/logger";
import type { MarketplaceSourceIssue, ToolRegistryEntry } from "../../common/types";
import { getNewToolsWindow, isToolPublishedSince } from "../../common/types/settings";
import type { ToolDetail } from "../types/index";
import { renderMarkdownToSafeHtml, wireExternalLinks } from "../utils/markdown";
import { formatPackageSize } from "../utils/packageSize";
import { formatRatingMarkup } from "../utils/rating";
import { normalizeHttpsUrl, normalizeRepositoryUrl } from "../utils/repositoryUrl";
import { getUnsupportedBadgeTitle, getUnsupportedRequirement } from "../utils/toolCompatibility";
import { applyToolIconMasks, escapeHtml, generateToolIconHtml } from "../utils/toolIconResolver";
import { compareVerifiedFirst, isVerifiedTool, renderVerifiedBadge } from "../utils/toolMaturity";
import { getToolReviewUnavailableMessage, resolveToolReviewAccess } from "../utils/toolReviewAccess";
import { openRateToolModal } from "./rateToolModal";
import { openReportConcernModal } from "./reportConcernModal";
import { launchTool, openLocalPageAsTab } from "./toolManagement";
import { loadSidebarTools } from "./toolsSidebarManagement";

interface InstalledTool {
    id: string;
    version: string;
    name?: string;
    mcpHeadlessEnabled?: boolean;
}

// Tool library loaded from registry
let toolLibrary: ToolDetail[] = [];
let registryLoadError: string | null = null;
let registryIssues: MarketplaceSourceIssue[] = [];

/**
 * Get tool library
 */
export function getToolLibrary(): ToolDetail[] {
    return toolLibrary;
}

function mapRegistryEntryToToolDetail(tool: ToolRegistryEntry): ToolDetail {
    return {
        id: tool.id,
        name: tool.name,
        description: tool.description,
        authors: tool.authors,
        categories: tool.categories,
        version: tool.version,
        icon: tool.icon,
        size: tool.size,
        downloads: tool.downloads,
        rating: tool.rating,
        mau: tool.mau,
        readmeUrl: tool.readmeUrl,
        status: tool.status,
        repository: tool.repository,
        website: tool.website,
        createdAt: tool.createdAt,
        minAPI: tool.minAPI,
        features: tool.features,
        isSupported: tool.isSupported,
        npmPackageName: tool.npmPackageName,
        mcpHeadlessEnabled: tool.mcpHeadlessEnabled,
        marketplaceSourceId: tool.marketplaceSourceId,
        marketplaceSourceLabel: tool.marketplaceSourceLabel,
        marketplaceSourceType: tool.marketplaceSourceType,
        maturity: tool.maturity,
    };
}

/**
 * Load tools library from registry.
 * Records the failure (instead of silently showing an empty list) so the marketplace can display it.
 */
export async function loadToolsLibrary(options?: { forceRefresh?: boolean }): Promise<void> {
    try {
        // Fetch tools from registry
        const registryTools = await window.toolboxAPI.fetchRegistryTools(options);

        // Map registry tools to the format expected by the UI
        toolLibrary = registryTools.map(mapRegistryEntryToToolDetail);
        registryLoadError = null;

        logInfo(`Loaded ${toolLibrary.length} tools from registry`);
    } catch (error) {
        logError("Failed to load tools from registry", error);
        toolLibrary = [];
        registryIssues = [];
        registryLoadError = toReadableIpcError(error);
        return;
    }

    // Issues are informational; failing to read them must not turn a successful load into an error.
    try {
        registryIssues = await window.toolboxAPI.getRegistryIssues();
    } catch (error) {
        registryIssues = [];
        logWarn("Failed to read marketplace source issues", error);
    }
}

/**
 * Strip Electron's IPC wrapper ("Error invoking remote method '...': Error: ") from main-process errors.
 */
function toReadableIpcError(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.replace(/^Error invoking remote method '[^']+':\s*/, "").replace(/^(?:[A-Za-z]*Error):\s*/, "") || "Unknown error";
}

function renderRegistryLoadError(marketplaceList: HTMLElement, message: string): void {
    marketplaceList.innerHTML = `
        <div class="empty-state marketplace-load-error" role="alert">
            <p class="marketplace-load-error-title">Unable to load the marketplace</p>
            <pre class="marketplace-load-error-details">${escapeHtml(message)}</pre>
            <p class="empty-state-hint">Check your network and proxy settings. If the problem persists, copy the details and report it to the Power Platform ToolBox team.</p>
            <div class="marketplace-load-error-actions">
                <button type="button" class="fluent-button fluent-button-primary" id="marketplace-load-retry-btn">Retry</button>
                <button type="button" class="fluent-button fluent-button-secondary" id="marketplace-load-copy-btn">Copy details</button>
            </div>
        </div>
    `;

    document.getElementById("marketplace-load-retry-btn")?.addEventListener("click", () => {
        marketplaceList.innerHTML = '<div class="empty-state"><p>Loading marketplace…</p></div>';
        void loadMarketplace({ forceRefresh: true });
    });
    document.getElementById("marketplace-load-copy-btn")?.addEventListener("click", () => {
        const details = `Power Platform ToolBox marketplace load failure\nTime: ${new Date().toISOString()}\n\n${message}`;
        void window.toolboxAPI.utils
            .copyToClipboard(details)
            .then(() => window.toolboxAPI.utils.showNotification({ title: "Copied", body: "Error details copied to the clipboard.", type: "success" }))
            .catch((error: unknown) => logError(error instanceof Error ? error : new Error(String(error))));
    });
}

function renderRegistryIssuesBanner(): string {
    if (registryIssues.length === 0) {
        return "";
    }

    const hasErrors = registryIssues.some((issue) => issue.severity === "error");
    const items = registryIssues
        .map((issue) => {
            const signInButton = issue.requiresSignIn
                ? ` <button type="button" class="fluent-button fluent-button-secondary marketplace-source-signin-btn" data-signin-source-id="${escapeHtml(issue.sourceId)}">Sign in</button>`
                : "";
            return `<li><strong>${escapeHtml(issue.sourceLabel)}</strong>: ${escapeHtml(issue.message)}${signInButton}</li>`;
        })
        .join("");
    return `
        <div class="marketplace-source-issues ${hasErrors ? "has-errors" : ""}" role="status">
            <p>${hasErrors ? "Some marketplace sources could not be loaded. Tools from those sources are not shown." : "The marketplace loaded with limitations."}</p>
            <ul>${items}</ul>
        </div>
    `;
}

/** Bind the Sign in buttons rendered by the registry issues banner. */
function bindMarketplaceSignInButtons(container: HTMLElement): void {
    // Renderer unit tests stub list containers with minimal objects; nothing to bind in that case.
    if (typeof container.querySelectorAll !== "function") return;
    container.querySelectorAll<HTMLButtonElement>("button[data-signin-source-id]").forEach((button) => {
        button.addEventListener("click", () => {
            const sourceId = button.getAttribute("data-signin-source-id");
            if (!sourceId) return;
            button.disabled = true;
            button.textContent = "Signing in...";
            void window.toolboxAPI
                .signInMarketplaceSource(sourceId)
                .then(() => loadMarketplace({ forceRefresh: true }))
                .catch((error: unknown) => {
                    button.disabled = false;
                    button.textContent = "Sign in";
                    void window.toolboxAPI.utils.showNotification({ title: "Marketplace sign-in failed", body: toReadableIpcError(error), type: "error", duration: 0 });
                });
        });
    });
}

/**
 * Load and display marketplace tools
 */
export async function loadMarketplace(options?: { forceRefresh?: boolean }): Promise<void> {
    const marketplaceList = document.getElementById("marketplace-tools-list");
    if (!marketplaceList) return;

    await loadToolsLibrary(options);

    if (registryLoadError) {
        renderRegistryLoadError(marketplaceList, registryLoadError);
        return;
    }

    if (!toolLibrary || toolLibrary.length === 0) {
        marketplaceList.innerHTML = `
            ${renderRegistryIssuesBanner()}
            <div class="empty-state">
                <p>No tools available.</p>
                <p class="empty-state-hint">Make sure at least one marketplace source is enabled in Settings.</p>
            </div>
        `;
        bindMarketplaceSignInButtons(marketplaceList);
        return;
    }

    // Get installed tools
    const installedTools = await window.toolboxAPI.getAllTools();
    const installedToolsMap = new Map((installedTools as InstalledTool[]).map((t) => [t.id, t]));
    toolLibrary = toolLibrary.map((tool) => ({
        ...tool,
        mcpHeadlessEnabled: tool.mcpHeadlessEnabled === true || installedToolsMap.get(tool.id)?.mcpHeadlessEnabled === true,
    }));

    // Get display mode setting
    const displayMode = ((await window.toolboxAPI.getSetting("toolDisplayMode")) as string) || "standard";
    const versionInfo = await window.toolboxAPI.getVersionCompatibilityInfo().catch(() => null);

    // Get filter and sort values
    const searchInput = document.getElementById("marketplace-search-input") as HTMLInputElement | null;
    const categoryFilter = document.getElementById("marketplace-category-filter") as HTMLSelectElement | null;
    const authorFilter = document.getElementById("marketplace-author-filter") as HTMLSelectElement | null;
    const newFilter = document.getElementById("marketplace-new-filter") as HTMLInputElement | null;
    const mcpEnabledFilter = document.getElementById("marketplace-mcp-enabled-filter") as HTMLInputElement | null;
    const verifiedOnlyFilter = document.getElementById("marketplace-verified-only-filter") as HTMLInputElement | null;
    const privateMarketplaceFilter = document.getElementById("marketplace-private-marketplace-filter") as HTMLInputElement | null;
    const privateMarketplaceFilterRow = document.getElementById("marketplace-private-marketplace-filter-row") as HTMLElement | null;
    const sortSelect = document.getElementById("marketplace-sort-select") as HTMLSelectElement | null;
    const userSettings = await window.toolboxAPI.getUserSettings();
    const newToolsWindow = getNewToolsWindow(userSettings);
    const newFilterLabel = document.querySelector('label[for="marketplace-new-filter"] span');
    if (newFilterLabel) newFilterLabel.textContent = `New ${newToolsWindow.label}`;
    const hasConfiguredPrivateMarketplace = (userSettings.marketplaceSources || []).some((source) => source.type === "private");

    if (privateMarketplaceFilterRow) {
        privateMarketplaceFilterRow.style.display = hasConfiguredPrivateMarketplace ? "" : "none";
    }
    if (!hasConfiguredPrivateMarketplace && privateMarketplaceFilter) {
        privateMarketplaceFilter.checked = false;
    }

    const searchTerm = searchInput?.value ? searchInput.value.toLowerCase() : "";
    const selectedCategory = categoryFilter?.value || "";
    const selectedAuthor = authorFilter?.value || "";
    const showNewOnly = newFilter?.checked || false;
    const showMcpEnabledOnly = mcpEnabledFilter?.checked || false;
    const showVerifiedOnly = verifiedOnlyFilter?.checked || false;
    const showPrivateMarketplaceOnly = hasConfiguredPrivateMarketplace && (privateMarketplaceFilter?.checked || false);
    const deprecatedToolsVisibility = (await window.toolboxAPI.getSetting("deprecatedToolsVisibility")) || "hide-all";

    // Update filter button indicator and one-click clear button visibility
    const hasDropdownFilters = !!(selectedCategory || selectedAuthor || showNewOnly || showMcpEnabledOnly || showVerifiedOnly || showPrivateMarketplaceOnly);
    const marketplaceFilterBtn = document.getElementById("marketplace-filter-btn");
    if (marketplaceFilterBtn) {
        marketplaceFilterBtn.classList.toggle("has-active-filters", hasDropdownFilters);
    }
    const marketplaceFilterClearBtn = document.getElementById("marketplace-filter-clear-btn") as HTMLButtonElement | null;
    if (marketplaceFilterClearBtn) {
        marketplaceFilterClearBtn.style.display = hasDropdownFilters ? "flex" : "none";
    }

    // Get saved sort preference or default
    const savedSort = await window.toolboxAPI.getSetting("marketplaceSort");
    const sortOption = (sortSelect?.value as any) || savedSort || "name-asc";

    // Set the dropdown value if we have a saved preference
    if (sortSelect && savedSort && !sortSelect.value) {
        sortSelect.value = savedSort as string;
    }

    // Populate filter dropdowns
    populateMarketplaceFilters();

    // Apply filters
    let filteredTools = toolLibrary.filter((t) => {
        // Search filter
        if (searchTerm) {
            const haystacks: string[] = [t.name || "", t.description || ""];
            if (Array.isArray(t.authors) && t.authors.length) haystacks.push(t.authors.join(", "));
            if (Array.isArray(t.categories) && t.categories.length) haystacks.push(t.categories.join(", "));
            if (!haystacks.some((h) => h.toLowerCase().includes(searchTerm))) {
                return false;
            }
        }

        const toolIsNew = isToolPublishedSince(t.createdAt, newToolsWindow.since);

        // Category filter
        if (selectedCategory && (!Array.isArray(t.categories) || !t.categories.includes(selectedCategory))) {
            return false;
        }

        // Author filter
        if (selectedAuthor && (!Array.isArray(t.authors) || !t.authors.includes(selectedAuthor))) {
            return false;
        }

        // New tools filter
        if (showNewOnly && !toolIsNew) {
            return false;
        }

        // MCP enabled filter
        if (showMcpEnabledOnly && t.mcpHeadlessEnabled !== true) {
            return false;
        }

        if (showVerifiedOnly && !isVerifiedTool(t.maturity)) {
            return false;
        }

        if (showPrivateMarketplaceOnly && t.marketplaceSourceType !== "private") {
            return false;
        }

        // Deprecated filter
        if (t.status === "deprecated") {
            if (deprecatedToolsVisibility === "hide-all" || deprecatedToolsVisibility === "show-installed") {
                return false;
            }
        }

        return true;
    });

    // Sort tools based on selected option
    filteredTools = filteredTools.sort((a, b) => {
        const maturityComparison = compareVerifiedFirst(a.maturity, b.maturity);
        if (maturityComparison !== 0) return maturityComparison;

        switch (sortOption) {
            case "name-asc":
                return a.name.localeCompare(b.name);
            case "name-desc":
                return b.name.localeCompare(a.name);
            case "popularity":
                // Sort by MAU (Monthly Active Users) - higher is better
                return (b.mau || 0) - (a.mau || 0);
            case "rating":
                // Sort by rating - higher is better
                return (b.rating || 0) - (a.rating || 0);
            case "downloads":
                // Sort by downloads - higher is better
                return (b.downloads || 0) - (a.downloads || 0);
            default:
                return a.name.localeCompare(b.name);
        }
    });

    // Show empty state if no tools match the search
    if (filteredTools.length === 0) {
        const hasSearchTerm = searchTerm.length > 0;
        const hasActiveFilters = hasSearchTerm || selectedCategory || selectedAuthor || showNewOnly || showMcpEnabledOnly || showVerifiedOnly || showPrivateMarketplaceOnly;
        const emptyMessage = hasSearchTerm ? "Try a different search term." : hasActiveFilters ? "No tools match the current filters." : "Check back later for new tools.";
        marketplaceList.innerHTML = `
            ${renderRegistryIssuesBanner()}
            <div class="empty-state">
                <p>No matching tools</p>
                <p class="empty-state-hint">${emptyMessage}</p>
                ${hasActiveFilters ? '<a href="#" class="empty-state-link" id="marketplace-clear-filters-link">Clear all filters</a>' : ""}
                <button type="button" class="fluent-button fluent-button-primary" id="marketplace-suggest-tool-empty-btn">Share an idea</button>
            </div>
        `;

        bindMarketplaceSignInButtons(marketplaceList);
        document.getElementById("marketplace-suggest-tool-empty-btn")?.addEventListener("click", () => {
            import("./toolIdeasModal").then(({ openToolIdeasModal }) => openToolIdeasModal()).catch((error) => logError(error instanceof Error ? error : new Error(String(error))));
        });

        // Add event listener for clear filters link
        if (hasActiveFilters) {
            const clearFiltersLink = document.getElementById("marketplace-clear-filters-link");
            if (clearFiltersLink) {
                clearFiltersLink.addEventListener("click", (e) => {
                    e.preventDefault();
                    clearMarketplaceFilters();
                });
            }
        }
        return;
    }

    marketplaceList.innerHTML = filteredTools
        .map((tool) => {
            const isInstalled = installedToolsMap.has(tool.id);
            const isDarkTheme = document.body.classList.contains("dark-theme");
            const mcpIconPath = isDarkTheme ? "icons/dark/mcp.svg" : "icons/light/mcp.svg";
            const mcpHeadlessEnabled = tool.mcpHeadlessEnabled === true;
            const verifiedBadgeHtml = renderVerifiedBadge(tool.maturity, isDarkTheme);
            const verifiedClass = isVerifiedTool(tool.maturity) ? "verified" : "";
            const mcpBadgeHtml = mcpHeadlessEnabled
                ? `<span class="tool-mcp-headless-badge" title="MCP headless enabled" aria-label="MCP headless enabled"><img src="${mcpIconPath}" alt="" aria-hidden="true" /><span>MCP</span></span>`
                : "";
            const compactTagsClass = mcpHeadlessEnabled ? "marketplace-item-top-tags has-mcp-badge" : "marketplace-item-top-tags";

            const isNewTool = isToolPublishedSince(tool.createdAt, newToolsWindow.since);

            // Show all categories for this tool
            const categoriesHtml = Array.isArray(tool.categories) && tool.categories.length ? tool.categories.map((t) => `<span class="tool-tag">${t}</span>`).join("") : "";
            const isDeprecated = tool.status === "deprecated";
            const isUnsupported = tool.isSupported === false;
            const unsupportedRequirement = getUnsupportedRequirement(tool, versionInfo);
            const deprecatedBadgeHtml = isDeprecated ? '<span class="marketplace-item-deprecated-badge">Deprecated</span>' : "";
            const unsupportedBadgeHtml = isUnsupported ? `<span class="marketplace-item-unsupported-badge" title="${getUnsupportedBadgeTitle(unsupportedRequirement)}">Not Supported</span>` : "";
            const newBadgeHtml = isNewTool ? '<span class="marketplace-item-new-badge">NEW</span>' : "";
            const analyticsHtml = `<div class="marketplace-analytics-left">
                ${tool.size !== undefined ? `<span class="marketplace-metric" title="Package size">📦 ${formatPackageSize(tool.size)}</span>` : ""}
                ${tool.downloads !== undefined ? `<span class="marketplace-metric" title="Downloads">⬇ ${tool.downloads}</span>` : ""}
                ${formatRatingMarkup(tool.rating, { className: "marketplace-metric", title: "Rating", prefix: "⭐ " })}
                ${tool.mau !== undefined ? `<span class="marketplace-metric" title="Monthly Active Users">👥 ${tool.mau}</span>` : ""}
            </div>`;
            const authorsDisplay = `by ${Array.isArray(tool.authors) && tool.authors.length ? tool.authors.join(", ") : ""}`;

            // Icon handling using utility function
            const defaultToolIcon = isDarkTheme ? "icons/dark/tool-default.svg" : "icons/light/tool-default.svg";
            const toolIconHtml = generateToolIconHtml(tool.id, tool.icon, tool.name, defaultToolIcon);
            const defaultInstallIcon = isDarkTheme ? "icons/dark/install.svg" : "icons/light/install.svg";

            // Render based on display mode
            if (displayMode === "compact") {
                // Compact mode: icon, name, version, author only
                return `
        <div class="marketplace-item-pptb marketplace-item-compact ${verifiedClass} ${isInstalled ? "installed" : ""} ${isDeprecated ? "deprecated" : ""} ${isUnsupported ? "unsupported" : ""}" data-tool-id="${tool.id}">
            <div class="marketplace-item-header-pptb">
                <span class="marketplace-item-icon-pptb">${toolIconHtml}</span>
                <div class="marketplace-item-info-pptb">
                    <div class="marketplace-item-name-pptb">
                        ${tool.name}${verifiedBadgeHtml}
                    </div>
                    <div class="marketplace-item-version-pptb">v${tool.version}</div>
                </div>
                <div class="marketplace-item-header-right-pptb">
                    ${
                        isInstalled
                            ? '<span class="marketplace-item-installed-icon" title="Installed">✓</span>'
                            : `<button class="install-button" data-action="install" data-tool-id="${tool.id}" aria-label="Install ${tool.name}" title="Install ${tool.name}" ${isUnsupported ? "disabled" : ""}>
                            <img width="18" height="18" src="${defaultInstallIcon}" alt="" aria-hidden="true" /></button>`
                    }
                </div>
            </div>
            <div class="marketplace-item-author-pptb">${authorsDisplay}</div>
            <div class="${compactTagsClass}">${mcpBadgeHtml}</div>
        </div>
    `;
            }

            // Standard mode: full details
            return `
        <div class="marketplace-item-pptb ${verifiedClass} ${isInstalled ? "installed" : ""} ${isDeprecated ? "deprecated" : ""} ${isUnsupported ? "unsupported" : ""}" data-tool-id="${tool.id}">
            <div class="marketplace-item-header-pptb">
                <span class="marketplace-item-icon-pptb">${toolIconHtml}</span>
                <div class="marketplace-item-info-pptb">
                    <div class="marketplace-item-name-pptb">
                        ${tool.name}${verifiedBadgeHtml}
                    </div>
                    <div class="marketplace-item-version-pptb">v${tool.version}</div>
                </div>
                <div class="marketplace-item-header-right-pptb">
                    ${
                        isInstalled
                            ? '<span class="marketplace-item-installed-icon" title="Installed">✓</span>'
                            : `<button class="install-button" data-action="install" data-tool-id="${tool.id}" aria-label="Install ${tool.name}" title="Install ${tool.name}" ${isUnsupported ? "disabled" : ""}>
                            <img width="18" height="18" src="${defaultInstallIcon}" alt="" aria-hidden="true" /></button>`
                    }
                </div>
            </div>
            <div class="marketplace-item-description-pptb">${tool.description}</div>
            <div class="marketplace-item-author-pptb">${authorsDisplay}</div>
            <div class="marketplace-item-footer-pptb">
                ${analyticsHtml}
            </div>
            <div class="marketplace-item-top-tags">${mcpBadgeHtml}${newBadgeHtml}${categoriesHtml}${deprecatedBadgeHtml}${unsupportedBadgeHtml}</div>
        </div>
    `;
        })
        .join("");
    marketplaceList.insertAdjacentHTML("afterbegin", renderRegistryIssuesBanner());
    bindMarketplaceSignInButtons(marketplaceList);

    // Ensure SVG mask icons are initialized (theme-aware icons via currentColor)
    applyToolIconMasks(marketplaceList);

    // Add click handlers for marketplace items to open detail view
    marketplaceList.querySelectorAll(".marketplace-item-pptb").forEach((item) => {
        item.addEventListener("click", (e) => {
            const target = e.target as HTMLElement;
            // Don't open detail if clicking a button
            if (target.tagName === "BUTTON") return;

            const toolId = item.getAttribute("data-tool-id");
            if (toolId) {
                const tool = toolLibrary.find((t) => t.id === toolId);
                if (tool) {
                    const isInstalled = installedToolsMap.has(toolId);
                    const toolForDetail: ToolDetail = {
                        ...tool,
                        mcpHeadlessEnabled: tool.mcpHeadlessEnabled === true,
                    };
                    openToolDetail(toolForDetail, isInstalled);
                }
            }
        });
    });

    // Add event listeners for install buttons in header
    marketplaceList.querySelectorAll(".install-button").forEach((button) => {
        button.addEventListener("click", async (e) => {
            e.stopPropagation(); // Prevent opening detail modal
            const target = e.target as HTMLElement;

            // Handle both button and img clicks
            const buttonElement = target.tagName === "BUTTON" ? target : target.closest("button");
            if (!buttonElement) return;

            const toolId = buttonElement.getAttribute("data-tool-id");
            if (!toolId) return;

            // Disable button and show loading state
            buttonElement.setAttribute("disabled", "true");
            const originalHtml = buttonElement.innerHTML;
            buttonElement.classList.add("is-loading");
            buttonElement.innerHTML = '<span class="install-button-spinner" aria-hidden="true"></span>';

            try {
                // Use registry-based installation
                await window.toolboxAPI.installToolFromRegistry(toolId);

                window.toolboxAPI.utils.showNotification({
                    title: "Tool Installed",
                    body: `Tool has been installed successfully`,
                    type: "success",
                });

                // Reload marketplace and tools sidebar
                await loadMarketplace();
                await loadSidebarTools();
            } catch (error) {
                buttonElement.removeAttribute("disabled");
                buttonElement.classList.remove("is-loading");
                buttonElement.innerHTML = originalHtml;
                window.toolboxAPI.utils.showNotification({
                    title: "Installation Failed",
                    body: `Failed to install tool: ${error}`,
                    type: "error",
                });
            }
        });
    });

    // Setup search without replacing the input (to avoid cursor loss)
    if (searchInput && !(searchInput as any)._pptbBound) {
        (searchInput as any)._pptbBound = true;
        searchInput.addEventListener("input", () => {
            loadMarketplace();
        });
    }

    // Setup filter event listeners
    if (categoryFilter && !(categoryFilter as any)._pptbBound) {
        (categoryFilter as any)._pptbBound = true;
        categoryFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    if (authorFilter && !(authorFilter as any)._pptbBound) {
        (authorFilter as any)._pptbBound = true;
        authorFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    if (newFilter && !(newFilter as any)._pptbBound) {
        (newFilter as any)._pptbBound = true;
        newFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    if (mcpEnabledFilter && !(mcpEnabledFilter as any)._pptbBound) {
        (mcpEnabledFilter as any)._pptbBound = true;
        mcpEnabledFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    if (verifiedOnlyFilter && !(verifiedOnlyFilter as any)._pptbBound) {
        (verifiedOnlyFilter as any)._pptbBound = true;
        verifiedOnlyFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    if (privateMarketplaceFilter && !(privateMarketplaceFilter as any)._pptbBound) {
        (privateMarketplaceFilter as any)._pptbBound = true;
        privateMarketplaceFilter.addEventListener("change", () => {
            loadMarketplace();
        });
    }

    // Setup sort event listener
    if (sortSelect && !(sortSelect as any)._pptbBound) {
        (sortSelect as any)._pptbBound = true;
        sortSelect.addEventListener("change", async () => {
            // Save sort preference
            await window.toolboxAPI.setSetting("marketplaceSort", sortSelect.value);
            loadMarketplace();
        });
    }
}

/**
 * Populate marketplace filter dropdowns with unique values
 */
function populateMarketplaceFilters(): void {
    const categoryFilter = document.getElementById("marketplace-category-filter") as HTMLSelectElement | null;
    const authorFilter = document.getElementById("marketplace-author-filter") as HTMLSelectElement | null;

    if (!categoryFilter || !authorFilter) return;

    // Get current selections
    const selectedCategory = categoryFilter.value;
    const selectedAuthor = authorFilter.value;

    // Extract unique categories and authors
    const categories = new Set<string>();
    const authors = new Set<string>();

    toolLibrary.forEach((tool) => {
        if (Array.isArray(tool.categories)) {
            tool.categories.forEach((cat) => categories.add(cat));
        }
        if (Array.isArray(tool.authors)) {
            tool.authors.forEach((author) => authors.add(author));
        }
    });

    // Populate category filter
    const sortedCategories = Array.from(categories).sort();
    categoryFilter.innerHTML = '<option value="">All Categories</option>' + sortedCategories.map((cat) => `<option value="${cat}">${cat}</option>`).join("");
    if (selectedCategory && sortedCategories.includes(selectedCategory)) {
        categoryFilter.value = selectedCategory;
    }

    // Populate author filter
    const sortedAuthors = Array.from(authors).sort((a, b) => a.localeCompare(b, undefined, { sensitivity: "base" }));
    authorFilter.innerHTML = '<option value="">All Authors</option>' + sortedAuthors.map((author) => `<option value="${author}">${author}</option>`).join("");
    if (selectedAuthor && sortedAuthors.includes(selectedAuthor)) {
        authorFilter.value = selectedAuthor;
    }
}

/**
 * Open tool detail as a tab (replaces the old BrowserWindow modal approach)
 */
export async function openToolDetail(tool: ToolDetail, isInstalled: boolean): Promise<void> {
    const libraryTool = toolLibrary.find((libraryEntry) => libraryEntry.id === tool.id);
    const toolForDetail: ToolDetail = {
        ...tool,
        repository: tool.repository || libraryTool?.repository,
        website: tool.website || libraryTool?.website,
        readmeUrl: tool.readmeUrl || libraryTool?.readmeUrl,
        size: tool.size ?? libraryTool?.size,
    };
    const tabId = `tool-detail-${tool.id}`;
    await openLocalPageAsTab(tabId, tool.name, (panel: HTMLElement) => {
        renderToolDetailContent(panel, toolForDetail, isInstalled);
    });
}

/**
 * Render tool detail content into the given panel element
 */
function renderToolDetailContent(panel: HTMLElement, tool: ToolDetail, isInstalled: boolean): void {
    const authorsDisplay = Array.isArray(tool.authors) && tool.authors.length ? tool.authors.join(", ") : "Unknown author";
    const metaBadges: string[] = [];
    if (tool.version) metaBadges.push(`v${tool.version}`);
    if (tool.size !== undefined) metaBadges.push(formatPackageSize(tool.size));
    if (tool.downloads !== undefined) metaBadges.push(`${tool.downloads.toLocaleString()} downloads`);
    const connectionSlots = resolveConnectionSlots(tool.features);
    const connectionSummary = connectionSlots.max === 0 ? "None" : connectionSlots.min === connectionSlots.max ? `${connectionSlots.min}` : `${connectionSlots.min}–${connectionSlots.max}`;
    metaBadges.push(`Connections: ${connectionSummary}`);
    const categories = tool.categories?.length ? tool.categories.map((c) => escapeHtml(c)) : [];
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const mcpIconPath = isDarkTheme ? "icons/dark/mcp.svg" : "icons/light/mcp.svg";
    const mcpTagMarkup =
        tool.mcpHeadlessEnabled === true
            ? `<span class="tool-mcp-headless-badge" title="MCP headless enabled" aria-label="MCP headless enabled"><img src="${mcpIconPath}" alt="" aria-hidden="true" /><span>MCP</span></span>`
            : "";

    const categoryTagsMarkup = categories.length ? categories.map((tag) => `<span>${tag}</span>`).join("") : "";
    const tagsMarkup = `${mcpTagMarkup}${categoryTagsMarkup}`;
    const badgeMarkup = metaBadges.map((badge) => `<span>${escapeHtml(badge)}</span>`).join("");
    const ratingsHtml = formatRatingMarkup(tool.rating, { suffix: ' <span class="tool-detail-rating-star" aria-hidden="true">⭐</span>' });
    const verifiedBadgeHtml = renderVerifiedBadge(tool.maturity, isDarkTheme);

    const iconHtml = buildToolIconHtml(tool);

    const linkItems: string[] = [];
    // Hidden until this tool's installation state resolves as installed.
    const rateMarkup = `<span id="tool-detail-rate-wrap" style="display:none"><a id="tool-detail-rate-link" class="tool-detail-tab-link" href="#" role="button">Rate this tool</a><span aria-hidden="true"> • </span></span>`;
    const repositoryUrl = normalizeRepositoryUrl(tool.repository);
    if (repositoryUrl) {
        linkItems.push(`<a id="tool-detail-repo-link" class="tool-detail-tab-link" href="${escapeHtml(repositoryUrl)}" data-url="${escapeHtml(repositoryUrl)}">Repository</a>`);
    }
    const websiteUrl = normalizeHttpsUrl(tool.website);
    if (websiteUrl) {
        linkItems.push(`<a id="tool-detail-website-link" class="tool-detail-tab-link" href="${escapeHtml(websiteUrl)}" data-url="${escapeHtml(websiteUrl)}">Website</a>`);
    }
    linkItems.push(`<a id="tool-detail-report-link" class="tool-detail-tab-link tool-detail-tab-link-warning" href="#" role="button">Report a concern</a>`);
    const linksMarkup = `<div class="tool-detail-tab-links">${rateMarkup}${linkItems.join('<span aria-hidden="true"> • </span>')}</div>`;

    const readmePlaceholder = tool.readmeUrl ? "Loading README..." : "README is not available for this tool.";
    const unsupportedAttr = tool.isSupported === false ? `disabled title="This tool is not compatible with your version of Power Platform ToolBox"` : "";

    panel.innerHTML = `
        <div class="tool-detail-tab-header">
            <div class="tool-detail-tab-header-left">
                <div class="tool-detail-tab-icon-shell">
                    <div class="tool-detail-tab-icon">${iconHtml}</div>
                </div>
                <div class="tool-detail-tab-meta">
                    ${tagsMarkup ? `<div class="tool-detail-tab-tags">${tagsMarkup}</div>` : ""}
                    <h2 class="tool-detail-tab-name">${escapeHtml(tool.name)}${verifiedBadgeHtml}<span id="tool-detail-installed-badge" class="marketplace-item-installed-icon tool-detail-tab-installed-badge" ${isInstalled ? "" : 'style="display:none"'} aria-label="Installed" title="Installed">✓</span></h2>
                    <p class="tool-detail-tab-description">${escapeHtml(tool.description || "")}</p>
                    <p class="tool-detail-tab-authors">By ${escapeHtml(authorsDisplay)}</p>
                    ${badgeMarkup || ratingsHtml ? `<div class="tool-detail-tab-meta-list" id="tool-detail-tab-meta-list">${badgeMarkup}${ratingsHtml}</div>` : ""}
                    <div class="tool-detail-tab-actions">
                        <button id="tool-detail-install-btn" class="fluent-button fluent-button-primary" ${isInstalled ? 'style="display:none"' : ""} ${unsupportedAttr}>Install</button>
                        <button id="tool-detail-launch-btn" class="fluent-button fluent-button-primary" ${isInstalled ? "" : 'style="display:none"'}>Launch</button>
                        <button id="tool-detail-uninstall-btn" class="fluent-button fluent-button-secondary" ${isInstalled ? "" : 'style="display:none"'}>Uninstall</button>
                        <button id="tool-detail-prerelease-btn" class="fluent-button fluent-button-secondary" style="display:none">Install Pre-Release Version</button>
                    </div>
                    ${linksMarkup}
                </div>
            </div>
        </div>
        <div class="tool-detail-tab-body">
            <div class="tool-detail-tab-readme-card">
                <h3>README</h3>
                <div id="tool-detail-readme-content" class="tool-detail-tab-markdown">${readmePlaceholder}</div>
            </div>
        </div>
    `;

    // Wire up links to open in browser
    panel.querySelectorAll<HTMLAnchorElement>(".tool-detail-tab-link").forEach((link) => {
        link.addEventListener("click", (e) => {
            e.preventDefault();
            const url = link.getAttribute("data-url") || link.getAttribute("href");
            if (url && url.startsWith("https://")) {
                window.toolboxAPI.openExternal(url).catch((error) => {
                    logError("Failed to open external link", error);
                });
            }
        });
    });

    // Wire up "Rate this tool" link to open the in-app rating modal
    const rateLink = panel.querySelector<HTMLAnchorElement>("#tool-detail-rate-link");
    rateLink?.addEventListener("click", (e) => {
        e.preventDefault();
        openRateToolModal({ id: tool.id, name: tool.name, repository: tool.repository })
            .then((aggregate) => {
                if (!aggregate) return;
                const metaList = panel.querySelector<HTMLElement>("#tool-detail-tab-meta-list");
                if (metaList) {
                    const updatedRatingsHtml = formatRatingMarkup(aggregate.rating, { suffix: ' <span class="tool-detail-rating-star" aria-hidden="true">⭐</span>' });
                    metaList.innerHTML = `${badgeMarkup}${updatedRatingsHtml}`;
                }
                void loadMarketplace();
                void loadSidebarTools();
            })
            .catch((error) => {
                logError("Failed to submit tool rating", error);
            });
    });

    // Wire up "Report a concern" link to open the report modal
    const reportLink = panel.querySelector<HTMLAnchorElement>("#tool-detail-report-link");
    reportLink?.addEventListener("click", (e) => {
        e.preventDefault();
        openReportConcernModal({ id: tool.id, name: tool.name, version: tool.version, maturity: tool.maturity }, "tool-detail").catch((error) => {
            logError("Failed to open report concern modal", error);
        });
    });

    // Wire up install button
    const installBtn = panel.querySelector<HTMLButtonElement>("#tool-detail-install-btn");
    const launchBtn = panel.querySelector<HTMLButtonElement>("#tool-detail-launch-btn");
    const uninstallBtn = panel.querySelector<HTMLButtonElement>("#tool-detail-uninstall-btn");
    const prereleaseBtn = panel.querySelector<HTMLButtonElement>("#tool-detail-prerelease-btn");
    const installedBadge = panel.querySelector<HTMLElement>("#tool-detail-installed-badge");
    const rateWrap = panel.querySelector<HTMLElement>("#tool-detail-rate-wrap");
    let rateRefreshToken = 0;
    // Rating is offered only after this tool's own installation state resolves as installed.
    const refreshRateAvailability = async (toolInstalled: boolean): Promise<void> => {
        const token = ++rateRefreshToken;
        if (rateWrap) rateWrap.style.display = "none";
        if (!toolInstalled) return;
        const access = await resolveToolReviewAccess(tool.id);
        if (token !== rateRefreshToken || !panel.isConnected) return;
        if (access.status === "eligible") {
            if (rateWrap) rateWrap.style.display = "";
        } else if (access.status === "unknown") {
            logError("Failed to resolve tool installation state for review", access.error);
            await window.toolboxAPI.utils.showNotification({ title: "Review unavailable", body: getToolReviewUnavailableMessage(access) ?? "", type: "error" }).catch(() => undefined);
        }
    };
    const setInstalledState = (toolInstalled: boolean): void => {
        void refreshRateAvailability(toolInstalled);
        if (installBtn) {
            installBtn.style.display = toolInstalled ? "none" : "inline-flex";
            installBtn.disabled = false;
            installBtn.textContent = "Install";
        }
        if (launchBtn) {
            launchBtn.style.display = toolInstalled ? "inline-flex" : "none";
        }
        if (uninstallBtn) {
            uninstallBtn.style.display = toolInstalled ? "inline-flex" : "none";
            uninstallBtn.disabled = false;
            uninstallBtn.textContent = "Uninstall";
        }
        if (prereleaseBtn && toolInstalled) {
            prereleaseBtn.style.display = "none";
        }
        if (installedBadge) {
            installedBadge.style.display = toolInstalled ? "inline-flex" : "none";
        }
    };

    setInstalledState(isInstalled);

    launchBtn?.addEventListener("click", () => {
        void launchTool(tool.id);
    });
    installBtn?.addEventListener("click", async () => {
        if (!installBtn || installBtn.disabled) return;
        installBtn.disabled = true;
        installBtn.textContent = "Installing...";
        try {
            await window.toolboxAPI.installToolFromRegistry(tool.id);
            setInstalledState(true);
            window.toolboxAPI.utils.showNotification({
                title: "Tool Installed",
                body: `${tool.name} has been installed successfully`,
                type: "success",
            });
            await loadMarketplace();
            await loadSidebarTools();
        } catch (error) {
            installBtn.disabled = false;
            installBtn.textContent = "Install";
            window.toolboxAPI.utils.showNotification({
                title: "Installation Failed",
                body: `Failed to install tool: ${formatError(error)}`,
                type: "error",
            });
        }
    });

    uninstallBtn?.addEventListener("click", async () => {
        if (!confirm("Are you sure you want to uninstall this tool?")) {
            return;
        }

        uninstallBtn.disabled = true;
        uninstallBtn.textContent = "Uninstalling...";

        let uninstallCompleted = false;
        try {
            const installedTool = await window.toolboxAPI.getTool(tool.id);
            const uninstallTargetId = installedTool?.id || tool.id;
            await window.toolboxAPI.uninstallTool(uninstallTargetId, tool.id);
            uninstallCompleted = true;
            await loadSidebarTools();
            await loadMarketplace();
            setInstalledState(false);
            window.toolboxAPI.utils.showNotification({
                title: "Tool Uninstalled",
                body: `${tool.name} has been uninstalled.`,
                type: "success",
            });
        } catch (error) {
            uninstallBtn.disabled = false;
            uninstallBtn.textContent = "Uninstall";
            if (uninstallCompleted) {
                window.toolboxAPI.utils.showNotification({
                    title: "Tool Uninstalled",
                    body: `${tool.name} was uninstalled, but the UI failed to refresh: ${formatError(error)}`,
                    type: "warning",
                });
                return;
            }
            window.toolboxAPI.utils.showNotification({
                title: "Uninstall Failed",
                body: `Failed to uninstall tool: ${formatError(error)}`,
                type: "error",
            });
        }
    });

    // Wire up pre-release install button
    prereleaseBtn?.addEventListener("click", async () => {
        if (!prereleaseBtn || prereleaseBtn.disabled) return;
        if (!tool.npmPackageName) return;
        prereleaseBtn.disabled = true;
        prereleaseBtn.textContent = "Installing Pre-Release...";
        try {
            await window.toolboxAPI.installPrereleaseToolFromNpm(tool.npmPackageName);
            setInstalledState(true);
            window.toolboxAPI.utils.showNotification({
                title: "Pre-Release Tool Installed",
                body: `Pre-release version of ${tool.name} has been installed successfully`,
                type: "success",
            });
            await loadSidebarTools();
        } catch (error) {
            prereleaseBtn.disabled = false;
            prereleaseBtn.textContent = "Install Pre-Release Version";
            window.toolboxAPI.utils.showNotification({
                title: "Installation Failed",
                body: `Failed to install pre-release version: ${formatError(error)}`,
                type: "error",
            });
        }
    });

    // Apply icon masks for SVG icons
    applyToolIconMasks(panel);

    // Async README loading — pass the tabId so stale fetches are discarded
    const tabId = `tool-detail-${tool.id}`;
    void loadToolReadme(panel, tool.readmeUrl, tabId);

    // Async pre-release check — show the button only when a beta version is available
    if (tool.npmPackageName && !isInstalled) {
        void checkAndShowPrereleaseButton(panel, tool.npmPackageName, tabId);
    }
}

/**
 * Async helper: query the npm registry for a beta dist-tag and, if found, show
 * the "Install Pre-Release Version" button in the tool detail panel.
 * Silently does nothing when no beta exists or the tab has already been navigated away from.
 */
async function checkAndShowPrereleaseButton(panel: HTMLElement, npmPackageName: string, tabId: string): Promise<void> {
    try {
        const result = await window.toolboxAPI.checkBetaPackage(npmPackageName);
        if (!result?.hasBeta) return;

        // Discard if the user switched away from this detail tab while the request was in flight
        const detailPanel = document.getElementById("tool-detail-content-panel");
        if (!detailPanel || detailPanel.getAttribute("data-tab-id") !== tabId) return;

        const btn = panel.querySelector<HTMLButtonElement>("#tool-detail-prerelease-btn");
        if (!btn) return;

        if (result.betaVersion) {
            btn.textContent = `Install Pre-Release Version (v${result.betaVersion})`;
        }
        btn.style.display = "inline-flex";
    } catch (error) {
        logWarn("Failed to check for pre-release version", error);
    }
}

async function loadToolReadme(panel: HTMLElement, readmeUrl: string | undefined, tabId: string): Promise<void> {
    const readmeContainer = panel.querySelector<HTMLElement>("#tool-detail-readme-content");
    if (!readmeContainer) return;
    if (!readmeUrl) {
        readmeContainer.textContent = "README is not available for this tool.";
        return;
    }
    try {
        const response = await fetch(readmeUrl, { cache: "no-store" });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        const markdown = await response.text();

        // Discard if the user switched away from this detail tab while the fetch was in flight
        const detailPanel = document.getElementById("tool-detail-content-panel");
        if (!detailPanel || detailPanel.getAttribute("data-tab-id") !== tabId) return;

        // Render remote markdown safely (raw HTML blocks are escaped in the shared renderer).
        // readmeUrl is passed as the base for resolving repo-relative image paths in the README.
        readmeContainer.innerHTML = renderMarkdownToSafeHtml(markdown, readmeUrl);
        wireExternalLinks(readmeContainer, (href) => window.toolboxAPI.openExternal(href));
    } catch (error) {
        logError(error instanceof Error ? error : new Error(String(error)));
        // Only write the error message if this tab is still active
        const detailPanel = document.getElementById("tool-detail-content-panel");
        if (detailPanel && detailPanel.getAttribute("data-tab-id") === tabId) {
            readmeContainer.textContent = "Unable to load README.";
        }
    }
}

function buildToolIconHtml(tool: ToolDetail): string {
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const defaultToolIcon = isDarkTheme ? "icons/dark/tool-default.svg" : "icons/light/tool-default.svg";
    return generateToolIconHtml(tool.id, tool.icon, tool.name, defaultToolIcon);
}

function formatError(error: unknown): string {
    if (error instanceof Error) return error.message;
    if (typeof error === "string") return error;
    try {
        return JSON.stringify(error);
    } catch {
        return String(error);
    }
}

/**
 * Clear all filters in the marketplace section
 */
function clearMarketplaceFilters(reload = true): void {
    // Clear search input
    const searchInput = document.getElementById("marketplace-search-input") as HTMLInputElement | null;
    if (searchInput) {
        searchInput.value = "";
    }

    // Reset category filter
    const categoryFilter = document.getElementById("marketplace-category-filter") as HTMLSelectElement | null;
    if (categoryFilter) {
        categoryFilter.value = "";
    }

    // Reset author filter
    const authorFilter = document.getElementById("marketplace-author-filter") as HTMLSelectElement | null;
    if (authorFilter) {
        authorFilter.value = "";
    }

    // Reset new tools filter
    const newFilter = document.getElementById("marketplace-new-filter") as HTMLInputElement | null;
    if (newFilter) {
        newFilter.checked = false;
    }

    // Reset MCP enabled filter
    const mcpEnabledFilter = document.getElementById("marketplace-mcp-enabled-filter") as HTMLInputElement | null;
    if (mcpEnabledFilter) {
        mcpEnabledFilter.checked = false;
    }

    const verifiedOnlyFilter = document.getElementById("marketplace-verified-only-filter") as HTMLInputElement | null;
    if (verifiedOnlyFilter) {
        verifiedOnlyFilter.checked = false;
    }

    const privateMarketplaceFilter = document.getElementById("marketplace-private-marketplace-filter") as HTMLInputElement | null;
    if (privateMarketplaceFilter) {
        privateMarketplaceFilter.checked = false;
    }

    // Reload the marketplace to reflect the cleared filters
    if (reload) void loadMarketplace();
}

/**
 * Clear only the dropdown filter selections (category, author, new) for the marketplace.
 * Leaves the search input unchanged.
 */
export function clearMarketplaceDropdownFilters(): void {
    // Reset category filter
    const categoryFilter = document.getElementById("marketplace-category-filter") as HTMLSelectElement | null;
    if (categoryFilter) {
        categoryFilter.value = "";
    }

    // Reset author filter
    const authorFilter = document.getElementById("marketplace-author-filter") as HTMLSelectElement | null;
    if (authorFilter) {
        authorFilter.value = "";
    }

    // Reset "new only" checkbox
    const newFilter = document.getElementById("marketplace-new-filter") as HTMLInputElement | null;
    if (newFilter) {
        newFilter.checked = false;
    }

    // Reset MCP enabled filter
    const mcpEnabledFilter = document.getElementById("marketplace-mcp-enabled-filter") as HTMLInputElement | null;
    if (mcpEnabledFilter) {
        mcpEnabledFilter.checked = false;
    }

    const verifiedOnlyFilter = document.getElementById("marketplace-verified-only-filter") as HTMLInputElement | null;
    if (verifiedOnlyFilter) {
        verifiedOnlyFilter.checked = false;
    }

    const privateMarketplaceFilter = document.getElementById("marketplace-private-marketplace-filter") as HTMLInputElement | null;
    if (privateMarketplaceFilter) {
        privateMarketplaceFilter.checked = false;
    }

    // Reload the marketplace to reflect the cleared filters
    loadMarketplace();
}

/**
 * Apply the "new tools only" filter to the marketplace and reload it.
 * Used when navigating to the marketplace from the new-tools notification banner.
 */
export function filterMarketplaceByNew(): void {
    clearMarketplaceFilters(false);
    const newFilter = document.getElementById("marketplace-new-filter") as HTMLInputElement | null;
    if (newFilter) {
        newFilter.checked = true;
    }
    loadMarketplace();
}

export function filterMarketplaceFromHomepage(filter: "all" | "mcp"): void {
    clearMarketplaceFilters(false);
    const mcpFilter = document.getElementById("marketplace-mcp-enabled-filter") as HTMLInputElement | null;
    if (mcpFilter) mcpFilter.checked = filter === "mcp";
    void loadMarketplace();
}

/**
 * Handle protocol deep link install request
 * Called when user clicks pptb://install?toolId={toolId}&toolName={toolName}
 *
 * @param params - Protocol parameters containing toolId and toolName
 */
export async function handleProtocolInstallToolRequest(params: { toolId: string; toolName: string }): Promise<void> {
    logInfo(`[Protocol] Handling install request for tool: ${params.toolId}`);

    try {
        // First, fetch tool library to get full tool details
        await loadToolsLibrary();

        // Find the tool in the library
        const tool = toolLibrary.find((t) => t.id === params.toolId);

        if (!tool) {
            logWarn(`[Protocol] Tool not found in registry: ${params.toolId}`);

            window.toolboxAPI.utils.showNotification({
                title: "Tool Not Found",
                body: `The tool "${params.toolName}" (${params.toolId}) could not be found in the registry.`,
                type: "error",
            });

            return;
        }

        // Check if already installed
        const installedTools = await window.toolboxAPI.getAllTools();
        const isInstalled = installedTools.some((t) => t.id === params.toolId);

        if (isInstalled) {
            logInfo(`[Protocol] Tool ${params.toolId} is already installed`);

            window.toolboxAPI.utils.showNotification({
                title: "Already Installed",
                body: `${tool.name} is already installed.`,
                type: "info",
            });

            // Switch to marketplace view to show the tool
            const marketplaceBtn = document.getElementById("marketplace-btn");
            if (marketplaceBtn) {
                marketplaceBtn.click();
            }

            return;
        }

        // Show tool detail modal with install option
        logInfo(`[Protocol] Opening tool detail modal for ${params.toolId}`);
        await openToolDetail(tool, isInstalled);

        // Show notification to guide user
        window.toolboxAPI.utils.showNotification({
            title: "Tool Installation",
            body: `Click "Install" to add ${tool.name} to your toolbox.`,
            type: "info",
        });
    } catch (error) {
        const errorMessage = formatError(error);
        logError(error instanceof Error ? error : new Error(String(error)));

        window.toolboxAPI.utils.showNotification({
            title: "Installation Failed",
            body: `Failed to process installation request: ${errorMessage}`,
            type: "error",
        });
    }
}
