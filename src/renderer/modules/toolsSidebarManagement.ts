/**
 * Tools sidebar management module
 * Handles the display and management of installed tools in the sidebar
 */

import { logError, logInfo } from "../../common/logger";
import { ToolDetail } from "../types/index";
import { formatRatingMarkup } from "../utils/rating";
import { buildToolIssueUrl, normalizeRepositoryUrl } from "../utils/repositoryUrl";
import { getUnsupportedBadgeTitle, getUnsupportedRequirement } from "../utils/toolCompatibility";
import { applyToolIconMasks, generateToolIconHtml } from "../utils/toolIconResolver";
import { compareVerifiedFirst, isVerifiedTool, renderVerifiedBadge } from "../utils/toolMaturity";
import { getToolSourceIconHtml } from "../utils/toolSourceIcon";
import { ToolUpdateState } from "../utils/toolUpdateState";
import { getToolLibrary, loadMarketplace, loadToolsLibrary, openToolDetail } from "./marketplaceManagement";
import { getToolReviewUnavailableMessage, resolveToolReviewAccess } from "../utils/toolReviewAccess";
import { openRateToolModal } from "./rateToolModal";
import { openReportConcernModal } from "./reportConcernModal";
import { switchSidebar } from "./sidebarManagement";
import { launchTool } from "./toolManagement";
import trashIcon from "../icons/light/trash.svg?raw";

let activeToolContextMenu: { menu: HTMLElement; anchor: HTMLElement; cleanup: () => void } | null = null;
const bulkToolUpdateState = new ToolUpdateState();

type CheckboxElement = HTMLInputElement & { _pptbBound?: boolean };
type BulkUpdateFailure = { toolId: string; toolName: string; phase: "check" | "update"; error: string };
type BulkUpdatePhase = "idle" | "checking" | "updating" | "complete";

let bulkUpdateRunning = false;
let bulkUpdateRetryToolIds: string[] = [];
let bulkUpdateRetryAll = false;
let bulkUpdateStatus: {
    phase: BulkUpdatePhase;
    completed: number;
    total: number;
    succeeded: number;
    currentToolName?: string;
    failures: BulkUpdateFailure[];
} = { phase: "idle", completed: 0, total: 0, succeeded: 0, failures: [] };

function getErrorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Load and display installed tools in the sidebar
 */
export async function loadSidebarTools(): Promise<void> {
    const toolsList = document.getElementById("sidebar-tools-list");
    if (!toolsList) return;

    try {
        await loadToolsLibrary();
        const tools = await window.toolboxAPI.getAllTools();
        const favoriteTools = await window.toolboxAPI.getFavoriteTools();
        const deprecatedToolsVisibility = (await window.toolboxAPI.getSetting("deprecatedToolsVisibility")) || "hide-all";
        const displayMode = ((await window.toolboxAPI.getSetting("toolDisplayMode")) as string) || "standard";
        const versionInfo = await window.toolboxAPI.getVersionCompatibilityInfo().catch(() => null);

        if (tools.length === 0) {
            toolsList.innerHTML = `
                <div class="empty-state">
                    <p>No tools installed yet.</p>
                    <p class="empty-state-hint">Install tools from the marketplace to get started.</p>
                    <button class="fluent-button fluent-button-primary" id="go-to-marketplace-btn">Browse Marketplace</button>
                </div>
            `;

            // Add event listener for the marketplace button
            attachMarketplaceNavigationButton("go-to-marketplace-btn", "");
            updateUpdateAllToolsButton([]);
            return;
        }

        // Enrich tools with update info and favorite status
        const currentMaturityByToolId = new Map(getToolLibrary().map((tool) => [tool.id, tool.maturity]));
        const toolsWithUpdateInfo = await Promise.all(
            tools.map(async (tool: ToolDetail) => {
                const updateInfo = await window.toolboxAPI.checkToolUpdates(tool.id).catch((error) => {
                    logError(`Failed to check for updates for tool ${tool.id}`, error);
                    return { hasUpdate: false, latestVersion: undefined };
                });
                const isUpdating = await window.toolboxAPI.isToolUpdating(tool.id);
                const batchStatus = bulkToolUpdateState.getStatus(tool.id);

                return {
                    ...tool,
                    latestVersion: updateInfo.latestVersion,
                    hasUpdate: updateInfo.hasUpdate,
                    isFavorite: favoriteTools.includes(tool.id),
                    isUpdating: isUpdating || bulkToolUpdateState.isUpdating(tool.id),
                    batchStatus: batchStatus?.status,
                    maturity: currentMaturityByToolId.get(tool.id),
                };
            }),
        );

        // Show/enable the "Update all" header button whenever any installed tool has an update
        updateUpdateAllToolsButton(toolsWithUpdateInfo);

        // Get filter and sort values
        const searchInput = document.getElementById("tools-search-input") as HTMLInputElement | null;
        const categoryFilter = document.getElementById("tools-category-filter") as HTMLSelectElement | null;
        const authorFilter = document.getElementById("tools-author-filter") as HTMLSelectElement | null;
        const sortSelect = document.getElementById("tools-sort-select") as HTMLSelectElement | null;
        const updateRequiredFilter = document.getElementById("tools-update-required-filter") as CheckboxElement | null;
        const mcpEnabledFilter = document.getElementById("tools-mcp-enabled-filter") as CheckboxElement | null;
        const verifiedOnlyFilter = document.getElementById("tools-verified-only-filter") as CheckboxElement | null;
        const privateMarketplaceFilter = document.getElementById("tools-private-marketplace-filter") as CheckboxElement | null;
        const privateMarketplaceFilterRow = document.getElementById("tools-private-marketplace-filter-row") as HTMLElement | null;
        const userSettings = await window.toolboxAPI.getUserSettings();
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
        const showUpdateRequiredOnly = !!updateRequiredFilter?.checked;
        const showMcpEnabledOnly = !!mcpEnabledFilter?.checked;
        const showVerifiedOnly = !!verifiedOnlyFilter?.checked;
        const showPrivateMarketplaceOnly = hasConfiguredPrivateMarketplace && !!privateMarketplaceFilter?.checked;

        // Update filter button indicator and one-click clear button visibility
        const hasDropdownFilters = !!(selectedCategory || selectedAuthor || showUpdateRequiredOnly || showMcpEnabledOnly || showVerifiedOnly || showPrivateMarketplaceOnly);
        const toolsFilterBtn = document.getElementById("tools-filter-btn");
        if (toolsFilterBtn) {
            toolsFilterBtn.classList.toggle("has-active-filters", hasDropdownFilters);
        }
        const toolsFilterClearBtn = document.getElementById("tools-filter-clear-btn") as HTMLButtonElement | null;
        if (toolsFilterClearBtn) {
            toolsFilterClearBtn.style.display = hasDropdownFilters ? "flex" : "none";
        }

        // Get saved sort preference or default
        const savedSort = await window.toolboxAPI.getSetting("installedToolsSort");
        const sortOption = (sortSelect?.value as any) || savedSort || "name-asc";

        // Set the dropdown value if we have a saved preference
        if (sortSelect && savedSort && !sortSelect.value) {
            sortSelect.value = savedSort as string;
        }

        // Populate filter dropdowns
        populateInstalledToolsFilters(toolsWithUpdateInfo);

        // Apply filters
        const filteredTools = toolsWithUpdateInfo.filter((t) => {
            // Search filter
            if (searchTerm) {
                const haystacks: string[] = [t.name || "", t.description || ""];
                if (Array.isArray(t.authors) && t.authors.length) haystacks.push(t.authors.join(", "));
                if (Array.isArray(t.categories) && t.categories.length) haystacks.push(t.categories.join(", "));
                if (!haystacks.some((h) => h.toLowerCase().includes(searchTerm))) {
                    return false;
                }
            }

            // Category filter
            if (selectedCategory && (!Array.isArray(t.categories) || !t.categories.includes(selectedCategory))) {
                return false;
            }

            // Author filter
            if (selectedAuthor && (!Array.isArray(t.authors) || !t.authors.includes(selectedAuthor))) {
                return false;
            }

            // Update required filter
            if (showUpdateRequiredOnly && !t.hasUpdate) {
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
                if (deprecatedToolsVisibility === "hide-all" || deprecatedToolsVisibility === "show-marketplace") {
                    return false;
                }
            }

            return true;
        });

        // Sort tools based on selected option
        const sortedTools = [...filteredTools].sort((a, b) => {
            switch (sortOption) {
                case "favorite":
                    // Sort by favorite status - favorites first, then by name
                    if (a.isFavorite && !b.isFavorite) return -1;
                    if (!a.isFavorite && b.isFavorite) return 1;
                    return a.name.localeCompare(b.name);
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
                case "maturity":
                    return compareVerifiedFirst(a.maturity, b.maturity) || a.name.localeCompare(b.name);
                default:
                    return a.name.localeCompare(b.name);
            }
        });

        // Empty state when no matches after filtering
        if (sortedTools.length === 0) {
            const hasSearchTerm = searchTerm.length > 0;
            const hasActiveFilters = hasSearchTerm || selectedCategory || selectedAuthor || showUpdateRequiredOnly || showMcpEnabledOnly || showVerifiedOnly || showPrivateMarketplaceOnly;
            const emptyMessage = hasSearchTerm ? `No installed tools match "${searchTerm}".` : hasActiveFilters ? "No tools match the current filters." : "Try a different search term.";
            toolsList.innerHTML = `
                <div class="empty-state">
                    <p>No matching tools</p>
                    <p class="empty-state-hint" id="empty-state-hint"></p>
                    <button class="fluent-button fluent-button-primary" id="search-marketplace-btn">Search in Marketplace</button>
                    ${hasActiveFilters ? '<a href="#" class="empty-state-link" id="clear-filters-link">Clear all filters</a>' : ""}
                </div>
            `;

            const emptyStateHint = document.getElementById("empty-state-hint");
            if (emptyStateHint) {
                emptyStateHint.textContent = emptyMessage;
            }

            // Add event listener for the marketplace search button
            attachMarketplaceNavigationButton("search-marketplace-btn", searchTerm);

            // Add event listener for clear filters link
            if (hasActiveFilters) {
                const clearFiltersLink = document.getElementById("clear-filters-link");
                if (clearFiltersLink) {
                    clearFiltersLink.addEventListener("click", (e) => {
                        e.preventDefault();
                        clearAllFilters();
                    });
                }
            }
            return;
        }

        // Create lookup for menu actions
        const toolLookup = new Map(sortedTools.map((t) => [t.id, t]));

        logInfo(`Loaded ${sortedTools.length} installed tools`);

        // Build tools list HTML
        toolsList.innerHTML = sortedTools
            .map((tool: ToolDetail & { hasUpdate?: boolean; latestVersion?: string; isFavorite?: boolean; isUpdating?: boolean; batchStatus?: string }) => {
                const isDarkTheme = document.body.classList.contains("dark-theme");
                const mcpIconPath = isDarkTheme ? "icons/dark/mcp.svg" : "icons/light/mcp.svg";
                const verifiedBadgeHtml = renderVerifiedBadge(tool.maturity, isDarkTheme);
                const verifiedClass = isVerifiedTool(tool.maturity) ? "verified" : "";

                // Icon handling using utility function
                const defaultToolIcon = isDarkTheme ? "icons/dark/tool-default.svg" : "icons/light/tool-default.svg";
                const toolIconHtml = generateToolIconHtml(tool.id, tool.icon, tool.name, defaultToolIcon);

                // Asset paths
                const infoIconPath = "icons/light/info_filled.svg";
                const favoriteIconPath = isDarkTheme ? "icons/dark/star-filled.svg" : "icons/light/star-filled.svg";
                const moreIconPath = isDarkTheme ? "icons/dark/more-icon.svg" : "icons/light/more-icon.svg";
                const moreIcon = `<img src="${moreIconPath}" alt="More actions" class="tool-more-icon" />`;

                const hasUpdate = !!tool.hasUpdate;
                const isUpdating = !!tool.isUpdating;
                const latestVersion = tool.latestVersion;
                const batchStatusText =
                    tool.batchStatus === "queued"
                        ? "Queued for update"
                        : tool.batchStatus === "updated"
                          ? "Updated"
                          : tool.batchStatus === "failed"
                            ? "Update failed"
                            : tool.batchStatus === "check-failed"
                              ? "Could not check for updates"
                              : "";
                const batchStatusHtml = batchStatusText ? `<div class="tool-item-batch-status" data-status="${tool.batchStatus}">${batchStatusText}</div>` : "";
                const description = tool.description || "";
                const isDeprecated = tool.status === "deprecated";
                const isUnsupported = tool.isSupported === false;
                const unsupportedRequirement = getUnsupportedRequirement(tool, versionInfo);
                // Show up to two categories, with a +N indicator if more remain
                const categoriesHtml = (() => {
                    if (!Array.isArray(tool.categories) || !tool.categories.length) return "";
                    const visibleCategories = tool.categories.slice(0, 2);
                    const remainingCount = tool.categories.length - visibleCategories.length;
                    const visibleHtml = visibleCategories.map((t) => `<span class="tool-tag">${t}</span>`).join("");
                    const moreHtml = remainingCount > 0 ? `<span class="tool-tag tool-tag-more">+${remainingCount}</span>` : "";
                    return `${visibleHtml}${moreHtml}`;
                })();
                const deprecatedBadgeHtml = isDeprecated ? '<span class="tool-deprecated-badge" title="This tool is deprecated">⚠ Deprecated</span>' : "";
                const unsupportedBadgeHtml = isUnsupported ? `<span class="tool-unsupported-badge" title="${getUnsupportedBadgeTitle(unsupportedRequirement)}">⚠ Not Supported</span>` : "";

                // Get tool source icon
                const sourceIconHtml = getToolSourceIconHtml(tool.id);

                // Determine tool source
                let toolSourceClass = "";
                if (tool.id.startsWith("local-")) {
                    toolSourceClass = "tool-item-pptb-local";
                } else if (tool.id.startsWith("npm-")) {
                    toolSourceClass = "tool-item-pptb-npm";
                } else if (tool.marketplaceSourceType === "private") {
                    toolSourceClass = "tool-item-pptb-private-marketplace";
                }

                const analyticsHtml = `<div class="tool-analytics-left">${sourceIconHtml}${
                    tool.downloads !== undefined ? `<span class="tool-metric" title="Downloads">⬇ ${tool.downloads}</span>` : ""
                }${formatRatingMarkup(tool.rating, { className: "tool-metric", title: "Rating", prefix: "⭐ " })}${
                    tool.mau !== undefined ? `<span class="tool-metric" title="Monthly Active Users">👥 ${tool.mau}</span>` : ""
                }</div>`;
                const authorsDisplay = `by ${Array.isArray(tool.authors) && tool.authors.length ? tool.authors.join(", ") : ""}`;
                const mcpBadgeHtml =
                    tool.mcpHeadlessEnabled === true
                        ? `<span class="tool-mcp-headless-badge" title="MCP headless enabled" aria-label="MCP headless enabled"><img src="${mcpIconPath}" alt="" aria-hidden="true" /><span>MCP</span></span>`
                        : "";
                const compactTagsClass = tool.mcpHeadlessEnabled === true ? "tool-item-top-tags has-mcp-badge" : "tool-item-top-tags";

                // Helper: Generate updating overlay HTML
                const updatingOverlayHtml = isUpdating
                    ? `<div class="tool-item-updating-overlay" role="status" aria-live="polite" aria-label="Updating tool">
                        <div class="tool-item-updating-spinner"></div>
                        <div class="tool-item-updating-text">Updating...</div>
                    </div>`
                    : "";

                // Helper: Generate accessibility attributes for updating state
                const updatingAriaAttrs = isUpdating ? 'aria-busy="true" aria-label="Updating tool"' : "";

                // Helper: Check if update badge should be shown
                const shouldShowUpdateBadge = hasUpdate && !isUpdating;

                // Helper: Check if update info should be shown
                const shouldShowUpdateInfo = hasUpdate && latestVersion && !isUpdating;

                // Render based on display mode
                if (displayMode === "compact") {
                    // Compact mode: icon, name, version, author only
                    return `
                    <div class="tool-item-pptb tool-item-compact ${toolSourceClass} ${verifiedClass} ${isDeprecated ? "deprecated" : ""} ${isUnsupported ? "unsupported" : ""} ${isUpdating ? "tool-item-updating" : ""}" data-tool-id="${tool.id}" ${updatingAriaAttrs}>
                        ${updatingOverlayHtml}
                        <div class="tool-item-header-pptb">
                            <div class="tool-item-header-left-pptb">
                                <span class="tool-item-icon-pptb">${toolIconHtml}</span>
                                <div class="tool-item-info-pptb">
                                    <div class="tool-item-name-pptb">
                                        ${tool.name}${verifiedBadgeHtml}
                                    </div>
                                    <div class="tool-item-version-pptb">v${tool.version}</div>
                                    ${batchStatusHtml}
                                </div>
                            </div>
                            <div class="tool-item-header-right-pptb">
                                ${
                                    tool.isFavorite
                                        ? `
                                        <img width="16" height="16" src="${favoriteIconPath}" alt="Favorite" class="tool-favorite-icon" />
                                    `
                                        : ""
                                }
                                <div class="tool-item-menu-stack-pptb">
                                    <button class="icon-button tool-more-btn" data-action="more" data-tool-id="${
                                        tool.id
                                    }" title="More options" aria-haspopup="true" aria-expanded="false">${moreIcon}</button>
                                    ${
                                        shouldShowUpdateBadge
                                            ? '<span class="tool-update-badge" title="Update available" role="img" aria-label="Update available"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"></circle><path d="M8 4.25L11.25 10.75H4.75L8 4.25Z" fill="currentColor"></path></svg></span>'
                                            : ""
                                    }
                                </div>
                            </div>
                        </div>
                        <div class="tool-item-authors-pptb">${authorsDisplay}</div>
                        <div class="${compactTagsClass}">${mcpBadgeHtml}</div>
                    </div>`;
                }

                // Standard mode: full details
                return `
                    <div class="tool-item-pptb ${toolSourceClass} ${verifiedClass} ${isDeprecated ? "deprecated" : ""} ${isUnsupported ? "unsupported" : ""} ${isUpdating ? "tool-item-updating" : ""}" data-tool-id="${tool.id}" ${updatingAriaAttrs}>
                        ${updatingOverlayHtml}
                        <div class="tool-item-header-pptb">
                            <div class="tool-item-header-left-pptb">
                                <span class="tool-item-icon-pptb">${toolIconHtml}</span>
                                <div class="tool-item-info-pptb">
                                    <div class="tool-item-name-pptb">
                                        ${tool.name}${verifiedBadgeHtml}
                                    </div>
                                    <div class="tool-item-version-pptb">v${tool.version}</div>
                                    ${batchStatusHtml}
                                </div>
                            </div>
                            <div class="tool-item-header-right-pptb">
                                ${
                                    tool.isFavorite
                                        ? `
                                        <img width="16" height="16" src="${favoriteIconPath}" alt="Favorite" class="tool-favorite-icon" />
                                    `
                                        : ""
                                }
                                <div class="tool-item-menu-stack-pptb">
                                    <button class="icon-button tool-more-btn" data-action="more" data-tool-id="${
                                        tool.id
                                    }" title="More options" aria-haspopup="true" aria-expanded="false">${moreIcon}</button>
                                    ${
                                        shouldShowUpdateBadge
                                            ? '<span class="tool-update-badge" title="Update available" role="img" aria-label="Update available"><svg viewBox="0 0 16 16" aria-hidden="true" focusable="false"><circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" stroke-width="1.5"></circle><path d="M8 4.25L11.25 10.75H4.75L8 4.25Z" fill="currentColor"></path></svg></span>'
                                            : ""
                                    }
                                </div>
                            </div>
                        </div>
                        <div class="tool-item-description-pptb">${description}</div>
                        <div class="tool-item-authors-pptb">${authorsDisplay}</div>
                        ${
                            shouldShowUpdateInfo
                                ? `<div class="tool-item-updated-version-available-pptb">
                                        <img class="tool-item-updated-version-available-info-icon" src="${infoIconPath}" alt="Info" />
                                        <span class="tool-item-updated-version-available-text">v${latestVersion} update is available</span>
                                    </div>`
                                : ""
                        }
                        <div class="tool-item-footer-pptb">
                            ${analyticsHtml}
                        </div>
                        <div class="tool-item-top-tags">${mcpBadgeHtml}${categoriesHtml}${deprecatedBadgeHtml}${unsupportedBadgeHtml}</div>
                        ${
                            shouldShowUpdateInfo
                                ? `<div class="tool-item-update-btn"><button class="fluent-button fluent-button-primary" data-action="update" data-tool-id="${tool.id}" title="Update to v${latestVersion}" ${
                                      tool.batchStatus === "queued" ? "disabled" : ""
                                  }>Update</button></div>`
                                : ""
                        }
                    </div>`;
            })
            .join("");

        // Ensure SVG mask icons are initialized (theme-aware icons via currentColor)
        applyToolIconMasks(toolsList);

        // Add click event listeners to launch tools
        toolsList.querySelectorAll(".tool-item-pptb").forEach((item) => {
            item.addEventListener("click", (e) => {
                const target = e.target as HTMLElement;
                // Don't launch tool if clicking an action button
                if (target.closest("button")) return;
                // Don't launch tool if it's updating
                if (item.classList.contains("tool-item-updating")) return;

                const toolId = item.getAttribute("data-tool-id");
                if (toolId) {
                    launchTool(toolId);
                }
            });
        });

        // Add event listeners for action buttons (include update button)
        toolsList.querySelectorAll(".tool-item-actions-right button, .tool-item-update-btn button, .tool-favorite-btn, .tool-more-btn").forEach((button) => {
            button.addEventListener("click", async (e) => {
                e.stopPropagation();
                const target = e.target as HTMLElement;
                const button = target.closest("button") as HTMLButtonElement;
                if (!button) return;

                const isDarkTheme = document.body.classList.contains("dark-theme");
                const action = button.getAttribute("data-action");
                const toolId = button.getAttribute("data-tool-id");
                if (!toolId) return;
                if (bulkUpdateRunning && action === "update") return;

                // Don't allow actions on updating tools (except viewing context menu)
                const toolCard = button.closest(".tool-item-pptb");
                if (toolCard && toolCard.classList.contains("tool-item-updating") && action !== "more") {
                    return;
                }

                if (action === "more") {
                    const tool = toolLookup.get(toolId);
                    if (!tool) return;
                    showToolContextMenu(tool, button, isDarkTheme);
                    return;
                }

                if (action === "delete") {
                    await uninstallToolFromSidebar(toolId);
                } else if (action === "update") {
                    await updateToolFromSidebar(toolId);
                } else if (action === "favorite") {
                    await toggleFavoriteTool(toolId);
                }
            });
        });
    } catch (error) {
        logError("Failed to load sidebar tools", error);
        toolsList.innerHTML = `
            <div class="empty-state">
                <p>Error loading tools</p>
                <p class="empty-state-hint">${(error as Error).message}</p>
            </div>
        `;
    }

    // Wire up live search without replacing the input (to avoid cursor loss)
    const searchInput = document.getElementById("tools-search-input") as HTMLInputElement | null;
    const categoryFilter = document.getElementById("tools-category-filter") as HTMLSelectElement | null;
    const authorFilter = document.getElementById("tools-author-filter") as HTMLSelectElement | null;
    const updateRequiredFilter = document.getElementById("tools-update-required-filter") as CheckboxElement | null;
    const mcpEnabledFilter = document.getElementById("tools-mcp-enabled-filter") as CheckboxElement | null;
    const verifiedOnlyFilter = document.getElementById("tools-verified-only-filter") as CheckboxElement | null;
    const privateMarketplaceFilter = document.getElementById("tools-private-marketplace-filter") as CheckboxElement | null;

    if (searchInput && !(searchInput as any)._pptbBound) {
        (searchInput as any)._pptbBound = true;
        searchInput.addEventListener("input", () => {
            loadSidebarTools();
        });
    }

    // Setup filter event listeners
    if (categoryFilter && !(categoryFilter as any)._pptbBound) {
        (categoryFilter as any)._pptbBound = true;
        categoryFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    if (authorFilter && !(authorFilter as any)._pptbBound) {
        (authorFilter as any)._pptbBound = true;
        authorFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    if (updateRequiredFilter && !updateRequiredFilter._pptbBound) {
        updateRequiredFilter._pptbBound = true;
        updateRequiredFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    if (mcpEnabledFilter && !mcpEnabledFilter._pptbBound) {
        mcpEnabledFilter._pptbBound = true;
        mcpEnabledFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    if (verifiedOnlyFilter && !verifiedOnlyFilter._pptbBound) {
        verifiedOnlyFilter._pptbBound = true;
        verifiedOnlyFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    if (privateMarketplaceFilter && !privateMarketplaceFilter._pptbBound) {
        privateMarketplaceFilter._pptbBound = true;
        privateMarketplaceFilter.addEventListener("change", () => {
            loadSidebarTools();
        });
    }

    // Setup sort event listener
    const sortSelect = document.getElementById("tools-sort-select") as HTMLSelectElement | null;
    if (sortSelect && !(sortSelect as any)._pptbBound) {
        (sortSelect as any)._pptbBound = true;
        sortSelect.addEventListener("change", async () => {
            // Save sort preference
            await window.toolboxAPI.setSetting("installedToolsSort", sortSelect.value);
            loadSidebarTools();
        });
    }
}

/**
 * Populate installed tools filter dropdowns with unique values
 */
function populateInstalledToolsFilters(tools: ToolDetail[]): void {
    const categoryFilter = document.getElementById("tools-category-filter") as HTMLSelectElement | null;
    const authorFilter = document.getElementById("tools-author-filter") as HTMLSelectElement | null;

    if (!categoryFilter || !authorFilter) return;

    // Get current selections
    const selectedCategory = categoryFilter.value;
    const selectedAuthor = authorFilter.value;

    // Extract unique categories and authors
    const categories = new Set<string>();
    const authors = new Set<string>();

    tools.forEach((tool) => {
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
    const sortedAuthors = Array.from(authors).sort();
    authorFilter.innerHTML = '<option value="">All Authors</option>' + sortedAuthors.map((author) => `<option value="${author}">${author}</option>`).join("");
    if (selectedAuthor && sortedAuthors.includes(selectedAuthor)) {
        authorFilter.value = selectedAuthor;
    }
}

function closeActiveToolContextMenu(): void {
    if (!activeToolContextMenu) return;
    activeToolContextMenu.cleanup();
    activeToolContextMenu = null;
}

function showToolContextMenu(tool: ToolDetail & { isFavorite?: boolean; hasUpdate?: boolean; latestVersion?: string }, anchor: HTMLElement, isDarkTheme: boolean): void {
    // Toggle: if clicking the same anchor, close existing menu
    if (activeToolContextMenu && activeToolContextMenu.anchor === anchor) {
        closeActiveToolContextMenu();
        return;
    }

    closeActiveToolContextMenu();

    const favoriteIconPath = tool.isFavorite ? (isDarkTheme ? "icons/dark/star-filled.svg" : "icons/light/star-filled.svg") : isDarkTheme ? "icons/dark/star.svg" : "icons/light/star.svg";
    const updateIconPath = isDarkTheme ? "icons/dark/arrow-circle-up-sparkle.svg" : "icons/light/arrow-circle-up-sparkle.svg";
    const detailsIconPath = isDarkTheme ? "icons/dark/info.svg" : "icons/light/info.svg";
    const repositoryIconPath = isDarkTheme ? "icons/dark/code.svg" : "icons/light/code.svg";
    const rateIconPath = isDarkTheme ? "icons/dark/star-edit.svg" : "icons/light/star-edit.svg";
    const feedbackIconPath = isDarkTheme ? "icons/dark/person-feedback.svg" : "icons/light/person-feedback.svg";
    const reportIconPath = isDarkTheme ? "icons/dark/report.svg" : "icons/light/report.svg";
    const libraryTool = getToolLibrary().find((libraryEntry) => libraryEntry.id === tool.id);
    const repositoryUrl = normalizeRepositoryUrl(tool.repository || libraryTool?.repository);
    const issueUrl = buildToolIssueUrl(tool.repository || libraryTool?.repository, tool.name);

    const hasUpdate = !!tool.hasUpdate;
    const latestVersion = tool.latestVersion;

    const menu = document.createElement("div");
    menu.className = "context-menu";
    menu.style.position = "fixed";
    menu.style.zIndex = "50000";
    menu.style.userSelect = "none";

    const separator = `<div class="context-menu-separator" role="separator"></div>`;
    menu.innerHTML = `
        <div class="context-menu-item" data-menu-action="favorite">
            <img src="${favoriteIconPath}" class="context-menu-icon" alt="" />
            <span>${tool.isFavorite ? "Unmark as Favorite" : "Mark as Favorite"}</span>
        </div>
        ${
            hasUpdate && latestVersion
                ? `<div class="context-menu-item" data-menu-action="update">
            <img src="${updateIconPath}" class="context-menu-icon" alt="" />
            <span>Update to v${latestVersion}</span>
        </div>`
                : ""
        }
       ${separator}
        <div class="context-menu-item" data-menu-action="details">
            <img src="${detailsIconPath}" class="context-menu-icon" alt="" />
            <span>Tool Details</span>
        </div>
        ${
            repositoryUrl
                ? `<div class="context-menu-item" data-menu-action="repository">
            <img src="${repositoryIconPath}" class="context-menu-icon" alt="" />
            <span>Repository</span>
        </div>`
                : ""
        }
        <div class="context-menu-item" data-menu-action="rate" style="display:none" aria-hidden="true">
            <img src="${rateIconPath}" class="context-menu-icon" alt="" />
            <span>Rate this tool</span>
        </div>
        ${
            issueUrl
                ? `<div class="context-menu-item" data-menu-action="issue">
            <img src="${feedbackIconPath}" class="context-menu-icon" alt="" />
            <span>Send Feedback</span>
        </div>`
                : ""
        }
        ${separator}
        <div class="context-menu-item" data-menu-action="report-concern">
            <img src="${reportIconPath}" class="context-menu-icon" alt="" />
            <span>Report a Concern</span>
        </div>
        <div class="context-menu-item danger" data-menu-action="uninstall">
            <span class="context-menu-icon" aria-hidden="true">${trashIcon}</span>
            <span>Uninstall</span>
        </div>
    `;

    document.body.appendChild(menu);

    const anchorRect = anchor.getBoundingClientRect();
    const menuRect = menu.getBoundingClientRect();
    const sidebar = document.getElementById("sidebar");
    const sidebarRect = sidebar ? sidebar.getBoundingClientRect() : { left: 0, right: window.innerWidth, top: 0, bottom: window.innerHeight };

    // Prefer opening to the left to avoid overlapping BrowserView on the right
    let left = anchorRect.left - menuRect.width + anchorRect.width;
    let top = anchorRect.bottom + 6;

    // Clamp within sidebar bounds
    const margin = 6;
    if (left < sidebarRect.left + margin) {
        left = sidebarRect.left + margin;
    }
    if (left + menuRect.width > sidebarRect.right - margin) {
        left = sidebarRect.right - margin - menuRect.width;
    }

    if (top + menuRect.height > sidebarRect.bottom - margin) {
        top = anchorRect.top - menuRect.height - margin;
    }
    if (top < sidebarRect.top + margin) {
        top = sidebarRect.top + margin;
    }

    menu.style.left = `${left}px`;
    menu.style.top = `${top}px`;

    const onOutsideClick = (event: MouseEvent) => {
        const target = event.target as Node;
        if (menu.contains(target) || anchor.contains(target)) {
            return;
        }
        closeActiveToolContextMenu();
    };

    const onEscape = (event: KeyboardEvent) => {
        if (event.key === "Escape") {
            closeActiveToolContextMenu();
        }
    };

    const onScroll = () => closeActiveToolContextMenu();
    const onResize = () => closeActiveToolContextMenu();

    const cleanup = () => {
        document.removeEventListener("click", onOutsideClick, true);
        document.removeEventListener("keydown", onEscape, true);
        window.removeEventListener("scroll", onScroll, true);
        window.removeEventListener("resize", onResize, true);
        menu.remove();
        anchor.setAttribute("aria-expanded", "false");
    };

    document.addEventListener("click", onOutsideClick, true);
    document.addEventListener("keydown", onEscape, true);
    window.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onResize, true);

    anchor.setAttribute("aria-expanded", "true");

    menu.addEventListener("click", async (event) => {
        event.stopPropagation();
        const target = event.target as HTMLElement;
        const action = target.closest("[data-menu-action]")?.getAttribute("data-menu-action");
        if (!action) return;

        closeActiveToolContextMenu();

        if (action === "favorite") {
            await toggleFavoriteTool(tool.id);
            await loadSidebarTools();
            return;
        }

        if (action === "update") {
            if (bulkUpdateRunning) return;
            await updateToolFromSidebar(tool.id);
            return;
        }

        if (action === "details") {
            await openToolDetail(tool, true);
            return;
        }

        if (action === "rate") {
            const aggregate = await openRateToolModal({ id: tool.id, name: tool.name, repository: tool.repository || libraryTool?.repository });
            if (aggregate) {
                await loadSidebarTools();
                await loadMarketplace();
            }
            return;
        }

        if (action === "repository") {
            if (!repositoryUrl) return;
            try {
                await window.toolboxAPI.openExternal(repositoryUrl);
            } catch (error) {
                logError("Failed to open repository link", error);
            }
            return;
        }

        if (action === "issue") {
            if (!issueUrl) return;
            try {
                await window.toolboxAPI.openExternal(issueUrl);
            } catch (error) {
                logError("Failed to open tool issue link", error);
            }
            return;
        }

        if (action === "uninstall") {
            await uninstallToolFromSidebar(tool.id);
            return;
        }

        if (action === "report-concern") {
            await openReportConcernModal({ id: tool.id, name: tool.name, version: tool.version, maturity: tool.maturity }, "sidebar-menu");
            return;
        }
    });

    activeToolContextMenu = { menu, anchor, cleanup };

    // Rating stays hidden until this specific tool's installation state resolves as installed.
    void resolveToolReviewAccess(tool.id).then(async (access) => {
        const rateItem = menu.querySelector<HTMLElement>('[data-menu-action="rate"]');
        if (!rateItem || !menu.isConnected) return;
        if (access.status === "eligible") {
            rateItem.style.display = "";
            rateItem.removeAttribute("aria-hidden");
        } else if (access.status === "unknown") {
            logError("Failed to resolve tool installation state for review", access.error);
            await window.toolboxAPI.utils.showNotification({ title: "Review unavailable", body: getToolReviewUnavailableMessage(access) ?? "", type: "error" }).catch(() => undefined);
        }
    });
}

/**
 * Uninstall a tool from the sidebar
 */
async function uninstallToolFromSidebar(toolId: string): Promise<void> {
    if (!confirm("Are you sure you want to uninstall this tool?")) {
        return;
    }

    try {
        const tool = await window.toolboxAPI.getTool(toolId);
        if (!tool) {
            throw new Error("Tool not found");
        }

        await window.toolboxAPI.uninstallTool(tool.id, toolId);

        await window.toolboxAPI.utils.showNotification({
            title: "Tool Uninstalled",
            body: `${tool.name} has been uninstalled.`,
            type: "success",
        });

        // Reload the sidebar tools
        await loadSidebarTools();

        // Reload marketplace to update installed status
        await loadMarketplace();
    } catch (error) {
        await window.toolboxAPI.utils.showNotification({
            title: "Uninstall Failed",
            body: `Failed to uninstall tool: ${(error as Error).message}`,
            type: "error",
        });
    }
}

/**
 * Update a tool from the sidebar
 */
async function updateToolFromSidebar(toolId: string): Promise<void> {
    try {
        const tool = await window.toolboxAPI.getTool(toolId);
        if (!tool) {
            throw new Error("Tool not found");
        }

        // Start the update (event listener triggers sidebar reload which checks isToolUpdating() to show visual feedback)
        const updatedTool = await window.toolboxAPI.updateTool(tool.id);

        await window.toolboxAPI.utils.showNotification({
            title: "Tool Updated",
            body: `${tool.name} has been updated to v${updatedTool.version}.`,
            type: "success",
        });

        // Reload the sidebar tools to show new version
        await loadSidebarTools();

        // Reload marketplace to update version display
        await loadMarketplace();
    } catch (error) {
        await window.toolboxAPI.utils.showNotification({
            title: "Update Failed",
            body: `Failed to update tool: ${(error as Error).message}`,
            type: "error",
        });
        // Reload sidebar to remove updating state
        await loadSidebarTools();
    }
}

/**
 * Show/hide and enable/disable the "Update all" sidebar header button based on
 * whether any installed tool currently has an update available or is updating.
 */
function updateUpdateAllToolsButton(tools: Array<{ hasUpdate?: boolean; isUpdating?: boolean }>): void {
    const updateAllBtn = document.getElementById("sidebar-update-all-tools-btn") as HTMLButtonElement | null;
    if (!updateAllBtn) return;

    const hasAnyUpdate = tools.some((t) => t.hasUpdate);
    const isAnyUpdating = tools.some((t) => t.isUpdating);
    const updatesAvailableStatus = document.getElementById("sidebar-update-available-status");
    const updateCount = tools.filter((tool) => tool.hasUpdate).length;
    const homepageUpdates = document.getElementById("homepage-updates-btn");
    if (homepageUpdates) homepageUpdates.textContent = `Updates available (${updateCount})`;

    updateAllBtn.style.display = hasAnyUpdate ? "flex" : "none";
    updateAllBtn.disabled = isAnyUpdating || bulkUpdateRunning;
    updateAllBtn.title = bulkUpdateRunning ? "Updating tools..." : "Update all tools";
    updateAllBtn.setAttribute("aria-busy", String(bulkUpdateRunning));
    if (updatesAvailableStatus) {
        updatesAvailableStatus.textContent = `${updateCount} update${updateCount === 1 ? "" : "s"} available`;
        updatesAvailableStatus.hidden = !hasAnyUpdate || bulkUpdateRunning || bulkUpdateStatus.phase === "complete";
    }
}

function renderBulkUpdateStatus(): void {
    const container = document.getElementById("sidebar-bulk-update-status");
    const message = document.getElementById("sidebar-bulk-update-message");
    const progress = document.getElementById("sidebar-bulk-update-progress") as HTMLProgressElement | null;
    const retryButton = document.getElementById("sidebar-bulk-update-retry") as HTMLButtonElement | null;
    const dismissButton = document.getElementById("sidebar-bulk-update-dismiss");
    if (dismissButton) dismissButton.hidden = bulkUpdateStatus.phase !== "complete";
    const details = document.getElementById("sidebar-bulk-update-details") as HTMLDetailsElement | null;
    const failureList = document.getElementById("sidebar-bulk-update-failures");
    if (!container || !message || !progress || !retryButton || !details || !failureList) return;

    container.hidden = bulkUpdateStatus.phase === "idle";
    const updatesAvailableStatus = document.getElementById("sidebar-update-available-status");
    if (updatesAvailableStatus && bulkUpdateRunning) {
        updatesAvailableStatus.hidden = true;
    }
    const hasFailures = bulkUpdateStatus.failures.length > 0;
    retryButton.hidden = bulkUpdateRunning || (bulkUpdateRetryToolIds.length === 0 && !bulkUpdateRetryAll);
    details.hidden = !hasFailures;
    failureList.replaceChildren();

    for (const failure of bulkUpdateStatus.failures) {
        const item = document.createElement("li");
        item.textContent = `${failure.toolName} — ${failure.phase === "check" ? "Update check failed" : "Update failed"}: ${failure.error}`;
        failureList.appendChild(item);
    }

    if (bulkUpdateStatus.phase === "checking") {
        message.textContent = `Checking for updates (${bulkUpdateStatus.completed} of ${bulkUpdateStatus.total})…`;
        progress.hidden = false;
        progress.max = Math.max(bulkUpdateStatus.total, 1);
        progress.value = bulkUpdateStatus.completed;
    } else if (bulkUpdateStatus.phase === "updating") {
        message.textContent = `Updating ${bulkUpdateStatus.currentToolName || "tools"} (${Math.min(bulkUpdateStatus.completed + 1, bulkUpdateStatus.total)} of ${bulkUpdateStatus.total})…`;
        progress.hidden = false;
        progress.max = Math.max(bulkUpdateStatus.total, 1);
        progress.value = bulkUpdateStatus.completed;
    } else {
        progress.hidden = true;
        if (hasFailures) {
            message.textContent =
                bulkUpdateStatus.succeeded > 0
                    ? `${bulkUpdateStatus.succeeded} updated; ${bulkUpdateStatus.failures.length} tool(s) need attention.`
                    : `${bulkUpdateStatus.failures.length} tool(s) need attention.`;
        } else if (bulkUpdateStatus.succeeded > 0) {
            message.textContent = `${bulkUpdateStatus.succeeded} tool${bulkUpdateStatus.succeeded === 1 ? "" : "s"} updated successfully.`;
        } else {
            message.textContent = "All installed tools are up to date.";
        }
    }
}

export function dismissBulkUpdateStatus(): void {
    if (bulkUpdateRunning || bulkUpdateStatus.phase !== "complete") return;
    bulkUpdateStatus.phase = "idle";
    renderBulkUpdateStatus();
    void loadSidebarTools();
}

/**
 * Update every installed tool that has an update available, one at a time
 * (sequential to avoid concurrent writes to the tool manifest file).
 */
export async function updateAllToolsFromSidebar(toolIdsToRetry?: string[]): Promise<void> {
    const updateAllBtn = document.getElementById("sidebar-update-all-tools-btn") as HTMLButtonElement | null;
    if (bulkUpdateRunning) return;
    bulkUpdateRunning = true;
    bulkToolUpdateState.clear();
    bulkUpdateRetryToolIds = [];
    bulkUpdateRetryAll = false;
    bulkUpdateStatus = { phase: "checking", completed: 0, total: 0, succeeded: 0, failures: [] };
    if (updateAllBtn) {
        updateAllBtn.disabled = true;
        updateAllBtn.title = "Checking for tool updates...";
    }
    renderBulkUpdateStatus();

    try {
        const installedTools = await window.toolboxAPI.getAllTools();
        const retryToolIdSet = toolIdsToRetry ? new Set(toolIdsToRetry) : null;
        const tools = retryToolIdSet ? installedTools.filter((tool) => retryToolIdSet.has(tool.id)) : installedTools;
        bulkUpdateStatus.total = tools.length;
        renderBulkUpdateStatus();

        const updateChecks = await Promise.all(
            tools.map(async (tool) => ({
                tool,
                updateInfo: await window.toolboxAPI
                    .checkToolUpdates(tool.id)
                    .catch((error) => {
                        const message = getErrorMessage(error);
                        bulkUpdateStatus.failures.push({ toolId: tool.id, toolName: tool.name || tool.id, phase: "check", error: message });
                        bulkToolUpdateState.markFailed(tool.id, "check-failed", message);
                        logError(`Failed to check for updates for tool ${tool.id}`, error);
                        return null;
                    })
                    .finally(() => {
                        bulkUpdateStatus.completed++;
                        renderBulkUpdateStatus();
                    }),
            })),
        );
        const toolsToUpdate = updateChecks.filter((entry) => entry.updateInfo?.hasUpdate);

        bulkUpdateStatus.phase = "updating";
        bulkUpdateStatus.completed = 0;
        bulkUpdateStatus.total = toolsToUpdate.length;
        bulkToolUpdateState.markQueued(toolsToUpdate.map(({ tool }) => tool.id));
        if (toolsToUpdate.length > 0) {
            await loadSidebarTools();
        }
        renderBulkUpdateStatus();

        for (const { tool } of toolsToUpdate) {
            bulkToolUpdateState.markUpdating(tool.id);
            bulkUpdateStatus.currentToolName = tool.name || tool.id;
            renderBulkUpdateStatus();
            await loadSidebarTools();
            try {
                await window.toolboxAPI.updateTool(tool.id);
                bulkUpdateStatus.succeeded++;
                bulkToolUpdateState.markComplete(tool.id);
            } catch (error) {
                const message = getErrorMessage(error);
                bulkUpdateStatus.failures.push({ toolId: tool.id, toolName: tool.name || tool.id, phase: "update", error: message });
                bulkToolUpdateState.markFailed(tool.id, "failed", message);
                logError(`Failed to update tool ${tool.id}`, error);
            }
            bulkUpdateStatus.completed++;
            bulkUpdateStatus.currentToolName = undefined;
            renderBulkUpdateStatus();
            await loadSidebarTools();
        }

        bulkUpdateRetryToolIds = [...new Set(bulkUpdateStatus.failures.map((failure) => failure.toolId))];

        if (bulkUpdateStatus.failures.length > 0) {
            await window.toolboxAPI.utils
                .showNotification({
                    title: "Update Completed with Errors",
                    body: `${bulkUpdateStatus.succeeded} updated; ${bulkUpdateStatus.failures.length} tool(s) need attention. See the installed tools sidebar for details.`,
                    type: bulkUpdateStatus.succeeded > 0 ? "warning" : "error",
                })
                .catch((error) => logError("Failed to show tool update notification", error));
        } else if (bulkUpdateStatus.succeeded > 0) {
            await window.toolboxAPI.utils
                .showNotification({
                    title: "Tools Updated",
                    body: `${bulkUpdateStatus.succeeded} tool${bulkUpdateStatus.succeeded === 1 ? "" : "s"} updated successfully.`,
                    type: "success",
                })
                .catch((error) => logError("Failed to show tool update notification", error));
        }

        await loadMarketplace().catch((error) => logError("Failed to refresh marketplace after tool updates", error));
    } catch (error) {
        logError("Failed to update all tools", error);
        bulkUpdateStatus.failures.push({ toolId: "", toolName: "Update All", phase: "check", error: getErrorMessage(error) });
        if (toolIdsToRetry?.length) {
            bulkUpdateRetryToolIds = [...toolIdsToRetry];
        } else {
            bulkUpdateRetryAll = true;
        }
        await window.toolboxAPI.utils
            .showNotification({
                title: "Update Failed",
                body: `Failed to update tools: ${getErrorMessage(error)}`,
                type: "error",
            })
            .catch((notificationError) => logError("Failed to show tool update notification", notificationError));
    } finally {
        bulkUpdateStatus.phase = "complete";
        bulkUpdateStatus.currentToolName = undefined;
        bulkUpdateRunning = false;
        renderBulkUpdateStatus();
        await loadSidebarTools();
    }
}

export async function retryFailedToolUpdatesFromSidebar(): Promise<void> {
    if (bulkUpdateRetryAll) {
        await updateAllToolsFromSidebar();
    } else if (bulkUpdateRetryToolIds.length > 0) {
        await updateAllToolsFromSidebar([...bulkUpdateRetryToolIds]);
    }
}

/**
 * Clear all filters in the installed tools section
 */
function clearAllFilters(reload = true): void {
    // Clear search input
    const searchInput = document.getElementById("tools-search-input") as HTMLInputElement | null;
    if (searchInput) {
        searchInput.value = "";
    }

    // Reset category filter
    const categoryFilter = document.getElementById("tools-category-filter") as HTMLSelectElement | null;
    if (categoryFilter) {
        categoryFilter.value = "";
    }

    // Reset author filter
    const authorFilter = document.getElementById("tools-author-filter") as HTMLSelectElement | null;
    if (authorFilter) {
        authorFilter.value = "";
    }

    const updateRequiredFilter = document.getElementById("tools-update-required-filter") as CheckboxElement | null;
    if (updateRequiredFilter) {
        updateRequiredFilter.checked = false;
    }

    const mcpEnabledFilter = document.getElementById("tools-mcp-enabled-filter") as CheckboxElement | null;
    if (mcpEnabledFilter) {
        mcpEnabledFilter.checked = false;
    }

    const verifiedOnlyFilter = document.getElementById("tools-verified-only-filter") as CheckboxElement | null;
    if (verifiedOnlyFilter) {
        verifiedOnlyFilter.checked = false;
    }

    const privateMarketplaceFilter = document.getElementById("tools-private-marketplace-filter") as CheckboxElement | null;
    if (privateMarketplaceFilter) {
        privateMarketplaceFilter.checked = false;
    }

    // Reload the sidebar tools to reflect the cleared filters
    if (reload) void loadSidebarTools();
}

export function filterInstalledToolsFromHomepage(filter: "all" | "updates"): void {
    clearAllFilters(false);
    const updateFilter = document.getElementById("tools-update-required-filter") as CheckboxElement | null;
    if (updateFilter) updateFilter.checked = filter === "updates";
    void loadSidebarTools();
}

/**
 * Clear only the dropdown filter selections (category, author) and the "Update Available" checkbox for installed tools.
 * Leaves the search input unchanged.
 */
export function clearInstalledToolsDropdownFilters(): void {
    // Reset category filter
    const categoryFilter = document.getElementById("tools-category-filter") as HTMLSelectElement | null;
    if (categoryFilter) {
        categoryFilter.value = "";
    }

    // Reset author filter
    const authorFilter = document.getElementById("tools-author-filter") as HTMLSelectElement | null;
    if (authorFilter) {
        authorFilter.value = "";
    }

    const updateRequiredFilter = document.getElementById("tools-update-required-filter") as CheckboxElement | null;
    if (updateRequiredFilter) {
        updateRequiredFilter.checked = false;
    }

    const mcpEnabledFilter = document.getElementById("tools-mcp-enabled-filter") as CheckboxElement | null;
    if (mcpEnabledFilter) {
        mcpEnabledFilter.checked = false;
    }

    const verifiedOnlyFilter = document.getElementById("tools-verified-only-filter") as CheckboxElement | null;
    if (verifiedOnlyFilter) {
        verifiedOnlyFilter.checked = false;
    }

    const privateMarketplaceFilter = document.getElementById("tools-private-marketplace-filter") as CheckboxElement | null;
    if (privateMarketplaceFilter) {
        privateMarketplaceFilter.checked = false;
    }

    // Reload the sidebar tools to reflect the cleared filters
    loadSidebarTools();
}

/**
 * Attach click event listener to a marketplace navigation button
 */
function attachMarketplaceNavigationButton(buttonId: string, searchTerm: string): void {
    const button = document.getElementById(buttonId);
    if (button) {
        button.addEventListener("click", () => {
            navigateToMarketplace(searchTerm);
        });
    }
}

/**
 * Navigate to marketplace sidebar and optionally set a search term
 */
async function navigateToMarketplace(searchTerm: string = ""): Promise<void> {
    // Switch to marketplace sidebar
    switchSidebar("marketplace");

    // If a search term is provided, set it in the marketplace search input
    if (searchTerm) {
        // Wait for the marketplace sidebar to be rendered using requestAnimationFrame
        await new Promise<void>((resolve) => {
            requestAnimationFrame(() => {
                const marketplaceSearchInput = document.getElementById("marketplace-search-input") as HTMLInputElement;
                if (marketplaceSearchInput) {
                    marketplaceSearchInput.value = searchTerm;
                    // Trigger the marketplace to reload with the search term
                    loadMarketplace()
                        .then(() => resolve())
                        .catch(() => resolve());
                } else {
                    resolve();
                }
            });
        });
    }
}

/**
 * Toggle favorite status for a tool
 */
async function toggleFavoriteTool(toolId: string): Promise<void> {
    try {
        const isFavorite = await window.toolboxAPI.toggleFavoriteTool(toolId);
        const message = isFavorite ? "Added to favorites" : "Removed from favorites";
        window.toolboxAPI.utils.showNotification({
            title: "Favorites Updated",
            body: message,
            type: "success",
        });
        await loadSidebarTools();
    } catch (error) {
        window.toolboxAPI.utils.showNotification({
            title: "Error",
            body: `Failed to update favorites: ${error}`,
            type: "error",
        });
    }
}
