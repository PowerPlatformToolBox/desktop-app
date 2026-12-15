/**
 * Sidebar management module
 * Handles sidebar switching and activity bar navigation
 */

import { logError } from "../../common/logger";
import { SidebarHoverExpandController } from "../utils/sidebarHoverExpand";
import { loadSidebarCommunityResources } from "./communityResourcesSidebarManagement";
import { loadSettings } from "./settingsManagement";
import { loadExtensions } from "./extensionsManagement";

// Track current sidebar
let currentSidebarId: string | null = "tools";

// Selector for text entry elements within the sidebar to detect focus. 
const TEXT_ENTRY_SELECTOR = "input:not([type='checkbox']):not([type='radio']):not([type='button']):not([type='submit']), textarea, select, [contenteditable='true']";

const hoverExpand = new SidebarHoverExpandController({
    isCollapsed: () => document.getElementById("sidebar")?.classList.contains("collapsed") ?? false,
    getOpenPanelId: () => currentSidebarId,
    expand: (panelId) => activateSidebarPanel(panelId),
    collapse: () => collapseSidebar(),
    isPointerInside: () => Boolean(document.getElementById("activity-bar")?.matches(":hover") || document.getElementById("sidebar")?.matches(":hover")),
    hasTextEntryFocus: () => {
        const active = document.activeElement;
        return Boolean(active && document.getElementById("sidebar")?.contains(active) && active.matches(TEXT_ENTRY_SELECTOR));
    },
});

/**
 * Get current sidebar ID
 */
export function getCurrentSidebarId(): string | null {
    return currentSidebarId;
}

/** Toggle the currently selected sidebar without changing its active panel. */
export function toggleSidebar(): void {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;

    // A hover-expanded sidebar reads as open, so the toggle hides it.
    if (hoverExpand.isPeeking()) {
        hoverExpand.endPeek();
        return;
    }

    const activeSidebar = document.querySelector<HTMLElement>(".sidebar-content.active");
    const activeSidebarId = currentSidebarId ?? (activeSidebar?.id.startsWith("sidebar-") ? activeSidebar.id.slice("sidebar-".length) : "tools");
    switchSidebar(activeSidebarId);
}

/**
 * Switch to a different sidebar panel
 */
export function switchSidebar(sidebarId: string): void {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;

    // An explicit open pins a hover-expanded sidebar. Clicking the panel that is already
    // peeking keeps it open instead of collapsing it.
    const wasPeeking = hoverExpand.isPeeking();
    hoverExpand.pin();
    if (wasPeeking && currentSidebarId === sidebarId) return;

    // If clicking the same sidebar, toggle collapse
    if (currentSidebarId === sidebarId) {
        collapseSidebar();
        return;
    }

    activateSidebarPanel(sidebarId);
}

/**
 * Apply the "Expand Sidebar on Hover" settings.
 * @param enabled Whether hovering an activity bar icon expands the collapsed sidebar
 * @param collapseDelaySeconds Seconds the hover-expanded sidebar stays open after the pointer leaves
 */
export function applySidebarHoverSettings(enabled: boolean, collapseDelaySeconds: number | undefined): void {
    hoverExpand.configure(enabled, collapseDelaySeconds);
}

/**
 * Wire hover listeners on the activity bar and sidebar. Behaviour stays off until
 * applySidebarHoverSettings() enables it.
 */
export function initializeSidebarHoverExpand(): void {
    const activityBar = document.getElementById("activity-bar");
    const sidebar = document.getElementById("sidebar");
    if (!activityBar || !sidebar) return;

    activityBar.querySelectorAll<HTMLElement>(".activity-item[data-sidebar]").forEach((item) => {
        const panelId = item.dataset.sidebar;
        if (!panelId) return;
        item.addEventListener("mouseenter", () => hoverExpand.onItemEnter(panelId));
        item.addEventListener("mouseleave", () => hoverExpand.onItemLeave());
    });

    [activityBar, sidebar].forEach((region) => {
        region.addEventListener("mouseenter", () => hoverExpand.onRegionEnter());
        region.addEventListener("mouseleave", () => hoverExpand.onRegionLeave());
    });
    sidebar.addEventListener("focusout", () => hoverExpand.onFocusOut());
}

/** Collapse the sidebar and clear the activity bar selection. */
function collapseSidebar(): void {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;

    sidebar.classList.add("collapsed");
    document.querySelectorAll(".activity-item").forEach((item) => {
        item.classList.remove("active");
    });
    currentSidebarId = null;
    window.api?.send("sidebar-layout-changed");
}

/** Expand the sidebar (if collapsed) and show the given panel. */
function activateSidebarPanel(sidebarId: string): void {
    const sidebar = document.getElementById("sidebar");
    if (!sidebar) return;

    sidebar.classList.remove("collapsed");
    currentSidebarId = sidebarId;

    // Update activity items
    document.querySelectorAll(".activity-item").forEach((item) => {
        item.classList.remove("active");
    });
    const activeActivity = document.querySelector(`[data-sidebar="${sidebarId}"]`);
    if (activeActivity) {
        activeActivity.classList.add("active");
    }

    // Update sidebar content visibility
    document.querySelectorAll(".sidebar-content").forEach((content) => {
        content.classList.remove("active");
    });
    const targetContent = document.getElementById(`sidebar-${sidebarId}`);
    if (targetContent) {
        targetContent.classList.add("active");
    }

    // Load settings when switching to settings sidebar
    if (sidebarId === "settings") {
        loadSettings().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    }

    // Load links when switching to links sidebar
    if (sidebarId === "links") {
        loadSidebarCommunityResources().catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
    }
    if (sidebarId === "extensions") void loadExtensions();

    window.api?.send("sidebar-layout-changed");
}
