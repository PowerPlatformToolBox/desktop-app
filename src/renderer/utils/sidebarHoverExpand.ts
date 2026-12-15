/**
 * Hover-to-expand behavior for the collapsed sidebar.
 *
 * When enabled, hovering an activity bar panel icon while the sidebar is collapsed opens that
 * panel temporarily (a "peek"). The peek collapses again once the pointer has left both the
 * activity bar and the sidebar for the configured delay. Any explicit open (for example clicking
 * an activity item) pins the sidebar so it behaves like a normal expanded sidebar.
 *
 * The controller holds no DOM references: the renderer supplies a host that reads and changes
 * the sidebar, which keeps the timing logic unit-testable.
 */

import { DEFAULT_SIDEBAR_HOVER_COLLAPSE_DELAY, isValidSidebarHoverCollapseDelay } from "../../common/types/settings";

/** How long the pointer must rest on an activity bar icon before the sidebar expands. */
export const SIDEBAR_HOVER_EXPAND_DELAY_MS = 250;

export interface SidebarHoverExpandHost {
    /** Whether the sidebar is currently collapsed. */
    isCollapsed(): boolean;
    /** The panel currently shown in the sidebar, or null when collapsed. */
    getOpenPanelId(): string | null;
    /** Show a panel without pinning the sidebar open. */
    expand(panelId: string): void;
    /** Collapse the sidebar. */
    collapse(): void;
    /** Whether the pointer is over the activity bar or the sidebar. */
    isPointerInside(): boolean;
    /** Whether a text field (search box, select, etc.) inside the sidebar has focus. */
    hasTextEntryFocus(): boolean;
}

export class SidebarHoverExpandController {
    private enabled = false;
    private collapseDelayMs = DEFAULT_SIDEBAR_HOVER_COLLAPSE_DELAY * 1000;
    private peeking = false;
    private expandTimer: ReturnType<typeof setTimeout> | null = null;
    private collapseTimer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly host: SidebarHoverExpandHost,
        private readonly expandDelayMs: number = SIDEBAR_HOVER_EXPAND_DELAY_MS,
    ) {}

    /** Apply the user's settings. Turning the feature off ends any active peek. */
    configure(enabled: boolean, collapseDelaySeconds: number | undefined): void {
        this.enabled = enabled;
        const seconds = isValidSidebarHoverCollapseDelay(collapseDelaySeconds) ? collapseDelaySeconds : DEFAULT_SIDEBAR_HOVER_COLLAPSE_DELAY;
        this.collapseDelayMs = seconds * 1000;
        if (!enabled) this.endPeek();
    }

    /** True while the sidebar is open only because of a hover. */
    isPeeking(): boolean {
        return this.peeking;
    }

    /** The pointer entered an activity bar item that owns a sidebar panel. */
    onItemEnter(panelId: string): void {
        if (!this.enabled) return;
        // A sidebar the user opened explicitly stays as it is; hovering never switches its panel.
        if (!this.peeking && !this.host.isCollapsed()) return;

        this.clearExpandTimer();
        this.clearCollapseTimer();
        if (this.peeking && this.host.getOpenPanelId() === panelId) return;

        this.expandTimer = setTimeout(() => {
            this.expandTimer = null;
            if (!this.enabled || (!this.peeking && !this.host.isCollapsed())) return;
            this.host.expand(panelId);
            this.peeking = true;
        }, this.expandDelayMs);
    }

    /** The pointer left an activity bar item before the expand delay elapsed. */
    onItemLeave(): void {
        this.clearExpandTimer();
    }

    /** The pointer entered the activity bar or the sidebar. */
    onRegionEnter(): void {
        this.clearCollapseTimer();
    }

    /** The pointer left the activity bar or the sidebar. */
    onRegionLeave(): void {
        if (this.peeking) this.scheduleCollapse();
    }

    /** Focus moved out of an element inside the sidebar. */
    onFocusOut(): void {
        if (this.peeking && !this.host.isPointerInside()) this.scheduleCollapse();
    }

    /** The user opened the sidebar explicitly, so it should no longer auto-collapse. */
    pin(): void {
        this.peeking = false;
        this.clearExpandTimer();
        this.clearCollapseTimer();
    }

    /** Collapse a peeking sidebar immediately. Does nothing when the sidebar is pinned. */
    endPeek(): void {
        this.clearExpandTimer();
        this.clearCollapseTimer();
        if (!this.peeking) return;
        this.peeking = false;
        this.host.collapse();
    }

    private scheduleCollapse(): void {
        this.clearCollapseTimer();
        this.collapseTimer = setTimeout(() => {
            this.collapseTimer = null;
            if (!this.peeking) return;
            // Pointer came back without a mouseenter (e.g. returned from a native menu), or the
            // user is typing in a sidebar field: keep the peek open. A later leave or focus change
            // schedules the collapse again.
            if (this.host.isPointerInside() || this.host.hasTextEntryFocus()) return;
            this.peeking = false;
            this.host.collapse();
        }, this.collapseDelayMs);
    }

    private clearExpandTimer(): void {
        if (this.expandTimer !== null) {
            clearTimeout(this.expandTimer);
            this.expandTimer = null;
        }
    }

    private clearCollapseTimer(): void {
        if (this.collapseTimer !== null) {
            clearTimeout(this.collapseTimer);
            this.collapseTimer = null;
        }
    }
}
