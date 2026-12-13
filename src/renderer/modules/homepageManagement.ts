/**
 * Homepage management module
 * Handles homepage display, data loading, and user interactions
 */

import { logError } from "../../common/logger";
import { connectionProductLabel } from "../../common/connectionProduct";
import type { Connection } from "../../common/types/connection";
import type { LastUsedToolEntry } from "../../common/types";
import { getNewToolsWindow, isToolPublishedSince } from "../../common/types/settings";
import { applyToolIconMasks, generateToolIconHtml } from "../utils/toolIconResolver";
import { filterMarketplaceByNew, filterMarketplaceFromHomepage } from "./marketplaceManagement";
import { getCurrentSidebarId, switchSidebar } from "./sidebarManagement";
import { openToolIdeasModal } from "./toolIdeasModal";
import { launchTool, LaunchToolOptions } from "./toolManagement";
import { filterInstalledToolsFromHomepage } from "./toolsSidebarManagement";

interface SponsorData {
    name: string;
    login: string;
    avatarUrl: string;
    githubUrl: string;
    tier: string;
    monthlyAmount: number;
    isActive: boolean;
    isOneTime: boolean;
    totalContributed: number;
}

function normalizeHomepageError(error: unknown, fallbackMessage: string): Error {
    if (error instanceof Error) {
        return error;
    }

    if (typeof error === "string") {
        return new Error(error);
    }

    try {
        const serialized = JSON.stringify(error);
        return new Error(serialized);
    } catch {
        return new Error(fallbackMessage);
    }
}

function reportHomepageError(operation: string, error: unknown): void {
    const normalized = normalizeHomepageError(error, `Homepage operation failed: ${operation}`);
    logError(normalized);
}

function isSponsorData(value: unknown): value is SponsorData {
    if (!value || typeof value !== "object") {
        return false;
    }

    const candidate = value as Partial<Record<keyof SponsorData, unknown>>;
    return (
        typeof candidate.name === "string" &&
        typeof candidate.login === "string" &&
        typeof candidate.avatarUrl === "string" &&
        typeof candidate.githubUrl === "string" &&
        typeof candidate.tier === "string" &&
        typeof candidate.monthlyAmount === "number" &&
        typeof candidate.isActive === "boolean" &&
        typeof candidate.isOneTime === "boolean" &&
        typeof candidate.totalContributed === "number"
    );
}

function sortSponsorsByWebPriority(sponsors: SponsorData[]): SponsorData[] {
    return [...sponsors].sort((a, b) => {
        if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
        return b.totalContributed - a.totalContributed;
    });
}

function formatSponsorAmount(amount: number): string {
    return new Intl.NumberFormat("en-US", {
        style: "currency",
        currency: "USD",
        maximumFractionDigits: 0,
    }).format(amount);
}

function getSponsorContributionText(sponsor: SponsorData): string {
    return `${formatSponsorAmount(sponsor.totalContributed)} contributed`;
}

/**
 * Show the homepage and hide the tool panel
 */
export function showHomePage(): void {
    const connectionStatus = document.getElementById("connection-status");
    if (connectionStatus) connectionStatus.hidden = true;
    document.getElementById("connection-slot-squares")?.replaceChildren();
    // Hide tool panel
    const toolPanel = document.getElementById("tool-panel");
    if (toolPanel) {
        toolPanel.style.display = "none";
    }

    // Show home view
    const homeView = document.getElementById("home-view");
    if (homeView) {
        homeView.style.display = "block";
        homeView.classList.add("active");
    }
    void loadQuickAccessTools();
}

/**
 * Hide the homepage and show the tool panel
 */
export function hideHomePage(): void {
    // Show tool panel
    const toolPanel = document.getElementById("tool-panel");
    if (toolPanel) {
        toolPanel.style.display = "flex";
    }

    // Hide home view
    const homeView = document.getElementById("home-view");
    if (homeView) {
        homeView.style.display = "none";
        homeView.classList.remove("active");
    }
}

/**
 * Load all homepage data
 */
export async function loadHomepageData(): Promise<void> {
    await Promise.all([loadHeroStats(), loadNewToolsNotification(), loadWhatsNew(), loadSponsorData(), loadQuickAccessTools()]);
}

/**
 * Load new tools notification bar
 * Shows tools published since the previous launch, with a minimum seven-day window.
 */
async function loadNewToolsNotification(): Promise<void> {
    try {
        // Get available tools from marketplace
        const [availableTools, settings] = await Promise.all([window.toolboxAPI.fetchRegistryTools(), window.toolboxAPI.getUserSettings()]);
        const newToolsWindow = getNewToolsWindow(settings);
        const newTools = availableTools.filter((tool) => isToolPublishedSince(tool.createdAt, newToolsWindow.since));

        // Show notification if there are new tools
        const notificationBar = document.getElementById("new-tools-notification");
        const messageEl = document.getElementById("new-tools-message");

        if (newTools.length > 0 && notificationBar && messageEl) {
            if (newTools.length === 1) {
                // Single new tool
                messageEl.textContent = `${newTools[0].name} was added ${newToolsWindow.label}. Explore it in the marketplace!`;
            } else {
                // Multiple new tools
                messageEl.textContent = `${newTools.length} new tools added ${newToolsWindow.label}. Explore them in the marketplace!`;
            }

            notificationBar.style.display = "flex";

            // Add click handler to navigate to marketplace
            notificationBar.style.cursor = "pointer";
            notificationBar.onclick = () => {
                revealHomepageSidebar("marketplace");
                filterMarketplaceByNew();
            };
        } else if (notificationBar) {
            notificationBar.style.display = "none";
        }
    } catch (error) {
        reportHomepageError("loadNewToolsNotification", error);
    }
}

/**
 * Load hero section statistics
 */
async function loadHeroStats(): Promise<void> {
    const statIds = ["stat-installed-count", "stat-available-count", "stat-mcp-count", "stat-connections-count"];
    for (const id of statIds) {
        const element = document.getElementById(id);
        if (element) {
            element.textContent = "Loading";
            element.classList.add("is-loading");
            element.setAttribute("aria-busy", "true");
        }
    }
    const [installed, available, connections] = await Promise.allSettled([window.toolboxAPI.getAllTools(), window.toolboxAPI.fetchRegistryTools(), window.toolboxAPI.connections.getAll()]);
    if (installed.status === "fulfilled") {
        setHomepageStat("stat-installed-count", installed.value.length);
        const onboarding = document.getElementById("homepage-first-tool");
        if (onboarding) onboarding.hidden = installed.value.length !== 0;
    } else {
        setHomepageStat("stat-installed-count", null);
        reportHomepageError("loadInstalledStats", installed.reason);
    }
    if (available.status === "fulfilled") {
        setHomepageStat("stat-available-count", available.value.length);
        const installedMcpIds = new Set(installed.status === "fulfilled" ? installed.value.filter((tool) => tool.mcpHeadlessEnabled === true).map((tool) => tool.id) : []);
        setHomepageStat("stat-mcp-count", available.value.filter((tool) => tool.mcpHeadlessEnabled === true || installedMcpIds.has(tool.id)).length);
    } else {
        setHomepageStat("stat-available-count", null);
        setHomepageStat("stat-mcp-count", null);
        reportHomepageError("loadAvailableStats", available.reason);
    }
    if (connections.status === "fulfilled") {
        setHomepageStat("stat-connections-count", connections.value.length);
        const onboarding = document.getElementById("homepage-first-connection");
        if (onboarding) onboarding.hidden = connections.value.length !== 0;
    } else {
        setHomepageStat("stat-connections-count", null);
        reportHomepageError("loadConnectionStats", connections.reason);
    }
}

function setHomepageStat(id: string, count: number | null): void {
    const element = document.getElementById(id);
    if (!element) return;
    element.textContent = count === null ? "Unavailable" : count.toString();
    element.classList.remove("is-loading");
    element.classList.toggle("is-unavailable", count === null);
    element.setAttribute("aria-busy", "false");
}

/**
 * Load latest release information from GitHub
 */
async function loadWhatsNew(): Promise<void> {
    try {
        const response = await fetch("https://api.github.com/repos/PowerPlatformToolBox/desktop-app/releases/latest");

        if (!response.ok) {
            throw new Error(`GitHub API error: ${response.status}`);
        }

        const release = await response.json();
        const highlights = parseReleaseHighlights(release.body || "");

        // Update UI with release information
        const versionEl = document.getElementById("release-version");
        const dateEl = document.getElementById("release-date");
        const highlightsList = document.getElementById("release-highlights");
        const fullNotesLink = document.getElementById("release-full-notes");

        if (versionEl) {
            versionEl.textContent = release.tag_name || "Latest";
        }

        if (dateEl && release.published_at) {
            const date = new Date(release.published_at);
            dateEl.textContent = date.toLocaleDateString("en-US", {
                year: "numeric",
                month: "long",
                day: "numeric",
            });
        }

        if (highlightsList) {
            highlightsList.innerHTML = highlights.map((highlight) => `<li>${highlight}</li>`).join("");
        }

        if (fullNotesLink && release.html_url) {
            fullNotesLink.setAttribute("href", release.html_url);
        }
    } catch (error) {
        reportHomepageError("loadWhatsNew", error);

        // Show fallback content
        const highlightsList = document.getElementById("release-highlights");
        if (highlightsList) {
            highlightsList.innerHTML = `
                <li>🎨 Modern VS Code-inspired interface with activity bar and sidebar</li>
                <li>🔧 Install and manage tools from the marketplace</li>
                <li>🔗 Manage multiple Dataverse connections</li>
                <li>⚙️ Customizable settings and themes</li>
                <li>🔄 Automatic updates to keep your toolbox current</li>
            `;
        }
    }
}

/**
 * Parse release notes and extract highlights with emoji icons
 */
function parseReleaseHighlights(body: string): string[] {
    const lines = body.split("\n");
    const highlights: string[] = [];

    for (const line of lines) {
        const trimmed = line.trim();

        // Look for list items
        if (trimmed.startsWith("*") || trimmed.startsWith("-") || trimmed.startsWith("•")) {
            let text = trimmed.substring(1).trim();

            // Remove markdown formatting
            text = text.replace(/\[([^\]]+)\]\([^)]+\)/g, "$1"); // Remove links
            text = text.replace(/\*\*([^*]+)\*\*/g, "$1"); // Remove bold
            text = text.replace(/\*([^*]+)\*/g, "$1"); // Remove italic
            text = text.replace(/`([^`]+)`/g, "$1"); // Remove code

            // Add contextual emoji based on keywords
            let emoji = "✨"; // Default: new feature
            const lowerText = text.toLowerCase();

            if (lowerText.includes("fix") || lowerText.includes("bug")) {
                emoji = "🐛";
            } else if (lowerText.includes("improve") || lowerText.includes("performance") || lowerText.includes("optimize")) {
                emoji = "⚡";
            } else if (lowerText.includes("doc") || lowerText.includes("readme")) {
                emoji = "📚";
            }

            highlights.push(`${emoji} ${text}`);

            // Limit to 5 highlights
            if (highlights.length >= 5) {
                break;
            }
        }
    }

    // If no highlights found, return empty array
    return highlights;
}

/**
 * Load sponsor information
 */
async function loadSponsorData(): Promise<void> {
    const sponsorsSection = document.getElementById("homepage-sponsors-section");
    const sponsorsList = document.getElementById("homepage-sponsors-list");
    const sponsorsCount = document.getElementById("homepage-sponsors-count");

    if (!sponsorsSection || !sponsorsList) {
        return;
    }

    try {
        sponsorsSection.hidden = false;
        sponsorsList.classList.remove("sponsor-list-static");
        sponsorsList.style.removeProperty("--sponsor-carousel-duration");
        sponsorsList.innerHTML = `<div class="sponsor-list-loading">Loading sponsors...</div>`;

        const data = await window.toolboxAPI.fetchSponsors();
        const payload = data && typeof data === "object" && "sponsors" in data ? data.sponsors : data;
        if (!Array.isArray(payload) || !payload.every(isSponsorData)) {
            throw new Error("Invalid sponsor API response");
        }
        const sponsors = sortSponsorsByWebPriority(payload);
        const privateCount = data && typeof data === "object" && "privateSponsorCount" in data && typeof data.privateSponsorCount === "number" ? data.privateSponsorCount : 0;

        sponsorsList.replaceChildren();

        if (sponsors.length === 0) {
            if (sponsorsCount) sponsorsCount.textContent = "";
            sponsorsList.textContent = privateCount > 0 ? `Thank you to our ${privateCount} private sponsors!` : "Be the first to sponsor this project.";
            return;
        }

        if (sponsorsCount) {
            sponsorsCount.textContent = `${sponsors.length} public sponsor${sponsors.length === 1 ? "" : "s"}${privateCount > 0 ? ` + ${privateCount} private` : ""}`;
        }

        sponsorsList.appendChild(createSponsorMarqueeGroup(sponsors, false));

        if (sponsors.length > 1) {
            sponsorsList.appendChild(createSponsorMarqueeGroup(sponsors, true));
            sponsorsList.style.setProperty("--sponsor-carousel-duration", `${Math.max(18, sponsors.length * 5)}s`);
        } else {
            sponsorsList.classList.add("sponsor-list-static");
        }
    } catch (error) {
        if (sponsorsCount) sponsorsCount.textContent = "";
        sponsorsList.replaceChildren();
        const retry = document.createElement("button");
        retry.type = "button";
        retry.className = "fluent-button";
        retry.textContent = "Unable to load sponsors. Retry";
        retry.addEventListener("click", () => void loadSponsorData());
        sponsorsList.appendChild(retry);
        reportHomepageError("loadSponsorData", error);
    }
}

function createSponsorMarqueeGroup(sponsors: SponsorData[], isDuplicate: boolean): HTMLElement {
    const group = document.createElement("div");
    group.className = "sponsor-marquee-group";
    group.setAttribute("aria-hidden", isDuplicate ? "true" : "false");

    sponsors.forEach((sponsor) => {
        group.appendChild(createSponsorCard(sponsor, isDuplicate));
    });

    return group;
}

function createSponsorCard(sponsor: SponsorData, isDuplicate = false): HTMLElement {
    const card = document.createElement("button");
    card.type = "button";
    card.className = "sponsor-card";
    if (isDuplicate) {
        card.tabIndex = -1;
    }
    card.setAttribute("aria-label", `Open ${sponsor.name} on GitHub`);
    card.addEventListener("click", () => {
        window.toolboxAPI.openExternal(sponsor.githubUrl);
    });

    const avatar = document.createElement("img");
    avatar.className = "sponsor-card-avatar";
    avatar.src = sponsor.avatarUrl;
    avatar.alt = "";
    avatar.loading = "lazy";
    avatar.referrerPolicy = "no-referrer";

    const body = document.createElement("div");
    body.className = "sponsor-card-body";

    const nameRow = document.createElement("div");
    nameRow.className = "sponsor-card-name-row";

    const name = document.createElement("span");
    name.className = "sponsor-card-name";
    name.textContent = sponsor.name;
    nameRow.appendChild(name);

    if (sponsor.isActive && !sponsor.isOneTime) {
        const activeTag = document.createElement("span");
        activeTag.className = "sponsor-card-active-tag";
        activeTag.textContent = "Active";
        nameRow.appendChild(activeTag);
    }

    const contribution = document.createElement("span");
    contribution.className = "sponsor-card-contribution";
    contribution.textContent = getSponsorContributionText(sponsor);

    body.appendChild(nameRow);
    body.appendChild(contribution);
    card.appendChild(avatar);
    card.appendChild(body);

    return card;
}

/**
 * Load quick access tools (favorites and recently used)
 */
async function loadQuickAccessTools(): Promise<void> {
    try {
        // Get all tools and settings
        const [allTools, userSettings] = await Promise.all([window.toolboxAPI.getAllTools(), window.toolboxAPI.getUserSettings()]);

        // Load favorite tools
        await loadFavoriteTools(allTools, userSettings.favoriteTools || []);

        // Load recently used tools
        await loadRecentlyUsedTools(allTools, userSettings.lastUsedTools || []);
    } catch (error) {
        reportHomepageError("loadQuickAccessTools", error);
    }
}

/**
 * Load favorite tools into the UI
 */
async function loadFavoriteTools(allTools: any[], favoriteToolIds: string[]): Promise<void> {
    const favoriteToolsList = document.getElementById("favorite-tools-list");
    if (!favoriteToolsList) return;

    // Get top 3 favorite tools
    const favoriteTools = favoriteToolIds
        .slice(0, 3)
        .map((toolId) => allTools.find((tool) => tool.id === toolId))
        .filter((tool) => tool !== undefined);

    if (favoriteTools.length === 0) {
        // Show empty state
        favoriteToolsList.innerHTML = `
            <div class="quick-tools-empty">
                <p>No favorite tools yet</p>
                <small>Mark tools as favorites to see them here</small>
            </div>
        `;
        return;
    }

    // Render favorite tools using safe DOM creation
    renderToolsList(favoriteToolsList, favoriteTools);
}

/**
 * Load recently used tools into the UI
 */
async function loadRecentlyUsedTools(allTools: any[], recentEntries: LastUsedToolEntry[]): Promise<void> {
    const recentlyUsedToolsList = document.getElementById("recently-used-tools-list");
    if (!recentlyUsedToolsList) return;

    const recentTools = recentEntries
        .slice()
        .reverse()
        .map((entry) => {
            const tool = allTools.find((toolItem) => toolItem.id === entry.toolId);
            return tool ? { tool, entry } : null;
        })
        .filter((item): item is { tool: any; entry: LastUsedToolEntry } => item !== null)
        .slice(0, 3);

    if (recentTools.length === 0) {
        // Show empty state
        recentlyUsedToolsList.innerHTML = `
            <div class="quick-tools-empty">
                <p>No recently used tools</p>
                <small>Launch tools to see them here</small>
            </div>
        `;
        return;
    }

    renderRecentToolsList(recentlyUsedToolsList, recentTools, await window.toolboxAPI.connections.getAll());
}

/**
 * Render a list of tools into a container (shared helper to avoid duplication)
 */
function renderToolsList(container: HTMLElement, tools: any[]): void {
    // Clear existing content
    container.innerHTML = "";
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const mcpIconPath = isDarkTheme ? "icons/dark/mcp.svg" : "icons/light/mcp.svg";

    tools.forEach((tool) => {
        // Create tool item
        const toolItem = document.createElement("div");
        toolItem.className = "quick-tool-item";
        toolItem.setAttribute("data-tool-id", tool.id);

        // Create icon container
        const iconContainer = document.createElement("div");
        iconContainer.className = "quick-tool-icon";

        // Theme-aware icon rendering (SVGs use CSS mask + currentColor)
        const toolIconHtml = generateToolIconHtml(tool.id, tool.icon, tool.name, "");
        if (toolIconHtml) {
            iconContainer.innerHTML = toolIconHtml;
        } else {
            const placeholder = document.createElement("div");
            placeholder.className = "quick-tool-icon-placeholder";
            placeholder.textContent = tool.name.charAt(0).toUpperCase();
            iconContainer.appendChild(placeholder);
        }

        // Create info container
        const infoContainer = document.createElement("div");
        infoContainer.className = "quick-tool-info";

        const nameRow = document.createElement("div");
        nameRow.className = "quick-tool-name-row";

        const nameDiv = document.createElement("div");
        nameDiv.className = "quick-tool-name";
        nameDiv.textContent = tool.name;

        nameRow.appendChild(nameDiv);
        if (tool.mcpHeadlessEnabled === true) {
            const mcpBadge = document.createElement("span");
            mcpBadge.className = "quick-tool-mcp-badge";
            mcpBadge.setAttribute("title", "MCP headless enabled");
            mcpBadge.setAttribute("aria-label", "MCP headless enabled");
            mcpBadge.innerHTML = `<img src="${mcpIconPath}" alt="" aria-hidden="true" />`;
            nameRow.appendChild(mcpBadge);
        }

        const versionDiv = document.createElement("div");
        versionDiv.className = "quick-tool-version";
        versionDiv.textContent = `v${tool.version}`;

        infoContainer.appendChild(nameRow);
        infoContainer.appendChild(versionDiv);

        // Assemble the tool item
        toolItem.appendChild(iconContainer);
        toolItem.appendChild(infoContainer);

        // Add click handler
        toolItem.addEventListener("click", async () => {
            await openTool(tool.id);
        });

        // Add to container
        container.appendChild(toolItem);
    });

    applyToolIconMasks(container);
}

function renderRecentToolsList(container: HTMLElement, items: { tool: any; entry: LastUsedToolEntry }[], connections: Connection[]): void {
    container.innerHTML = "";
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const mcpIconPath = isDarkTheme ? "icons/dark/mcp.svg" : "icons/light/mcp.svg";

    items.forEach(({ tool, entry }) => {
        const toolItem = document.createElement("div");
        toolItem.className = "quick-tool-item";
        toolItem.setAttribute("data-tool-id", tool.id);

        const iconContainer = document.createElement("div");
        iconContainer.className = "quick-tool-icon";

        // Theme-aware icon rendering (SVGs use CSS mask + currentColor)
        const toolIconHtml = generateToolIconHtml(tool.id, tool.icon, tool.name, "");
        if (toolIconHtml) {
            iconContainer.innerHTML = toolIconHtml;
        } else {
            const placeholder = document.createElement("div");
            placeholder.className = "quick-tool-icon-placeholder";
            placeholder.textContent = tool.name.charAt(0).toUpperCase();
            iconContainer.appendChild(placeholder);
        }

        const infoContainer = document.createElement("div");
        infoContainer.className = "quick-tool-info";

        const nameRow = document.createElement("div");
        nameRow.className = "quick-tool-name-row";

        const nameDiv = document.createElement("div");
        nameDiv.className = "quick-tool-name";
        nameDiv.textContent = tool.name;

        nameRow.appendChild(nameDiv);
        if (tool.mcpHeadlessEnabled === true) {
            const mcpBadge = document.createElement("span");
            mcpBadge.className = "quick-tool-mcp-badge";
            mcpBadge.setAttribute("title", "MCP headless enabled");
            mcpBadge.setAttribute("aria-label", "MCP headless enabled");
            mcpBadge.innerHTML = `<img src="${mcpIconPath}" alt="" aria-hidden="true" />`;
            nameRow.appendChild(mcpBadge);
        }

        const versionDiv = document.createElement("div");
        versionDiv.className = "quick-tool-version";
        versionDiv.textContent = `v${tool.version}`;

        infoContainer.appendChild(nameRow);
        infoContainer.appendChild(versionDiv);

        const recentConnections = entry.connections ?? [entry.primaryConnection, entry.secondaryConnection];
        const descriptions = recentConnections
            .filter((record) => Boolean(record))
            .map((record) => {
                const current = connections.find((connection) => connection.id === record?.id);
                return `${current?.name || record?.name || record?.url || record?.id} · ${current ? connectionProductLabel(current.connectionType) : "Unavailable"}`;
            });
        const connectionLabel = descriptions.slice(0, 2).join(" / ") + (descriptions.length > 2 ? ` (+${descriptions.length - 2} more)` : "");
        if (connectionLabel) {
            const connectionDiv = document.createElement("div");
            connectionDiv.className = "quick-tool-connection";
            connectionDiv.textContent = `Connection: ${connectionLabel}`;
            connectionDiv.title = descriptions.join(" / ");
            infoContainer.appendChild(connectionDiv);
        }

        toolItem.appendChild(iconContainer);
        toolItem.appendChild(infoContainer);

        toolItem.addEventListener("click", async () => {
            await openTool(tool.id, {
                source: "recent",
                primaryConnectionId: entry.primaryConnection?.id ?? null,
                secondaryConnectionId: entry.secondaryConnection?.id ?? null,
                connectionIds: entry.connections?.map((record) => record?.id ?? null),
            });
        });

        container.appendChild(toolItem);
    });

    applyToolIconMasks(container);
}

/**
 * Open a tool by ID
 */
async function openTool(toolId: string, options?: LaunchToolOptions): Promise<void> {
    try {
        await launchTool(toolId, options);
    } catch (error) {
        reportHomepageError("openTool", error);
    }
}

function revealHomepageSidebar(sidebarId: string): void {
    if (getCurrentSidebarId() !== sidebarId || document.getElementById("sidebar")?.classList.contains("collapsed")) {
        switchSidebar(sidebarId);
    }
}

/**
 * Set up event handlers for homepage actions
 */
export function setupHomepageActions(): void {
    document.getElementById("homepage-updates-btn")?.addEventListener("click", () => {
        revealHomepageSidebar("tools");
        filterInstalledToolsFromHomepage("updates");
    });
    document.getElementById("homepage-install-first-btn")?.addEventListener("click", () => {
        revealHomepageSidebar("marketplace");
        filterMarketplaceFromHomepage("all");
    });
    document.getElementById("homepage-add-first-connection-btn")?.addEventListener("click", () => {
        import("./connectionManagement").then(({ openAddConnectionModal }) => openAddConnectionModal()).catch((error) => reportHomepageError("openAddConnectionModal", error));
    });
    for (const [id, sidebar] of [
        ["stat-installed", "tools"],
        ["stat-connections", "connections"],
    ] as const) {
        document.getElementById(id)?.addEventListener("click", () => {
            revealHomepageSidebar(sidebar);
            if (sidebar === "tools") filterInstalledToolsFromHomepage("all");
        });
    }
    for (const [id, filter] of [
        ["stat-available", "all"],
        ["stat-mcp", "mcp"],
    ] as const) {
        document.getElementById(id)?.addEventListener("click", () => {
            revealHomepageSidebar("marketplace");
            filterMarketplaceFromHomepage(filter);
        });
    }
    // Sponsor button
    const sponsorBtn = document.getElementById("homepage-sponsor-btn");
    if (sponsorBtn) {
        sponsorBtn.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://github.com/sponsors/PowerPlatformToolBox");
        });
    }

    // One-time donation link
    const oneTimeDonationLink = document.getElementById("homepage-one-time-donation");
    if (oneTimeDonationLink) {
        oneTimeDonationLink.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://github.com/sponsors/PowerPlatformToolBox?frequency=one-time");
        });
    }

    // Quick action cards
    const browseToolsCard = document.getElementById("quick-action-browse-tools");
    if (browseToolsCard) {
        browseToolsCard.addEventListener("click", (e) => {
            e.preventDefault();
            revealHomepageSidebar("marketplace");
            filterMarketplaceFromHomepage("all");
        });
    }

    const suggestToolCard = document.getElementById("quick-action-suggest-tool");
    if (suggestToolCard) {
        suggestToolCard.addEventListener("click", () => {
            openToolIdeasModal().catch((error) => reportHomepageError("openToolIdeasModal", error));
        });
    }

    const docsCard = document.getElementById("quick-action-docs");
    if (docsCard) {
        docsCard.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://docs.powerplatformtoolbox.com");
        });
    }

    const discordCard = document.getElementById("quick-action-discord");
    if (discordCard) {
        discordCard.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://discord.gg/efwAu9sXyJ");
        });
    }

    const githubCard = document.getElementById("quick-action-github");
    if (githubCard) {
        githubCard.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://github.com/PowerPlatformToolBox/desktop-app");
        });
    }

    // Footer links
    const footerLinks = [
        { id: "footer-tool-submission", url: "https://www.powerplatformtoolbox.com/submit-tool" },
        { id: "footer-report-bug", url: "https://github.com/PowerPlatformToolBox/desktop-app/issues/new?template=issue-form-bug.yml" },
        { id: "footer-request-feature", url: "https://github.com/PowerPlatformToolBox/desktop-app/issues/new?template=issues-form-feature-request.yaml" },
        { id: "footer-license", url: "https://github.com/PowerPlatformToolBox/desktop-app/blob/main/LICENSE" },
    ];

    footerLinks.forEach(({ id, url }) => {
        const element = document.getElementById(id);
        if (element) {
            element.addEventListener("click", (e) => {
                e.preventDefault();
                window.toolboxAPI.openExternal(url);
            });
        }
    });

    // Release full notes link
    const releaseFullNotes = document.getElementById("release-full-notes");
    if (releaseFullNotes) {
        releaseFullNotes.addEventListener("click", (e) => {
            const href = releaseFullNotes.getAttribute("href");
            if (href && href.startsWith("https://")) {
                e.preventDefault();
                window.toolboxAPI.openExternal(href);
            }
        });
    }
}
