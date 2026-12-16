/// <reference types="jest" />

import { SIDEBAR_HOVER_EXPAND_DELAY_MS, SidebarHoverExpandController, type SidebarHoverExpandHost } from "../../../src/renderer/utils/sidebarHoverExpand";

interface FakeSidebar extends SidebarHoverExpandHost {
    collapsed: boolean;
    openPanelId: string | null;
    pointerInside: boolean;
    textEntryFocus: boolean;
    expand: jest.Mock<void, [string]>;
    collapse: jest.Mock<void, []>;
}

function createFakeSidebar(collapsed = true): FakeSidebar {
    const sidebar: FakeSidebar = {
        collapsed,
        openPanelId: collapsed ? null : "tools",
        pointerInside: false,
        textEntryFocus: false,
        isCollapsed: () => sidebar.collapsed,
        getOpenPanelId: () => sidebar.openPanelId,
        expand: jest.fn((panelId: string) => {
            sidebar.collapsed = false;
            sidebar.openPanelId = panelId;
        }),
        collapse: jest.fn(() => {
            sidebar.collapsed = true;
            sidebar.openPanelId = null;
        }),
        isPointerInside: () => sidebar.pointerInside,
        hasTextEntryFocus: () => sidebar.textEntryFocus,
    };
    return sidebar;
}

describe("SidebarHoverExpandController", () => {
    let sidebar: FakeSidebar;
    let controller: SidebarHoverExpandController;

    /** Hover an activity item long enough to expand, as the pointer would. */
    function hoverItem(panelId: string): void {
        sidebar.pointerInside = true;
        controller.onRegionEnter();
        controller.onItemEnter(panelId);
        jest.advanceTimersByTime(SIDEBAR_HOVER_EXPAND_DELAY_MS);
    }

    /** Move the pointer off the activity bar and sidebar. */
    function leaveRegion(): void {
        controller.onItemLeave();
        sidebar.pointerInside = false;
        controller.onRegionLeave();
    }

    beforeEach(() => {
        jest.useFakeTimers();
        sidebar = createFakeSidebar();
        controller = new SidebarHoverExpandController(sidebar);
        controller.configure(true, 1);
    });

    afterEach(() => {
        jest.useRealTimers();
    });

    it("does nothing while the setting is off", () => {
        controller.configure(false, 1);
        hoverItem("tools");
        expect(sidebar.expand).not.toHaveBeenCalled();
        expect(controller.isPeeking()).toBe(false);
    });

    it("expands the hovered panel only after the hover delay", () => {
        controller.onItemEnter("connections");
        jest.advanceTimersByTime(SIDEBAR_HOVER_EXPAND_DELAY_MS - 1);
        expect(sidebar.expand).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        expect(sidebar.expand).toHaveBeenCalledWith("connections");
        expect(controller.isPeeking()).toBe(true);
    });

    it("ignores a pointer that only passes over an icon", () => {
        controller.onItemEnter("tools");
        jest.advanceTimersByTime(SIDEBAR_HOVER_EXPAND_DELAY_MS / 2);
        controller.onItemLeave();
        jest.advanceTimersByTime(SIDEBAR_HOVER_EXPAND_DELAY_MS);
        expect(sidebar.expand).not.toHaveBeenCalled();
    });

    it("never changes a sidebar the user opened explicitly", () => {
        sidebar = createFakeSidebar(false);
        controller = new SidebarHoverExpandController(sidebar);
        controller.configure(true, 1);

        hoverItem("marketplace");
        leaveRegion();
        jest.advanceTimersByTime(5000);

        expect(sidebar.expand).not.toHaveBeenCalled();
        expect(sidebar.collapse).not.toHaveBeenCalled();
        expect(sidebar.openPanelId).toBe("tools");
    });

    it("collapses after the configured delay once the pointer leaves", () => {
        controller.configure(true, 2.75);
        hoverItem("tools");
        leaveRegion();

        jest.advanceTimersByTime(2749);
        expect(sidebar.collapse).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1);
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);
        expect(controller.isPeeking()).toBe(false);
    });

    it("collapses immediately on leave with a zero delay", () => {
        controller.configure(true, 0);
        hoverItem("tools");
        leaveRegion();
        jest.advanceTimersByTime(0);
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);
    });

    it("stays open when the pointer comes back before the delay ends", () => {
        hoverItem("tools");
        leaveRegion();
        jest.advanceTimersByTime(500);

        sidebar.pointerInside = true;
        controller.onRegionEnter();
        jest.advanceTimersByTime(5000);

        expect(sidebar.collapse).not.toHaveBeenCalled();
        expect(controller.isPeeking()).toBe(true);
    });

    it("moves between activity bar and sidebar without collapsing", () => {
        hoverItem("tools");
        // Leaving the activity bar for the sidebar fires leave then enter.
        controller.onItemLeave();
        controller.onRegionLeave();
        controller.onRegionEnter();
        jest.advanceTimersByTime(5000);
        expect(sidebar.collapse).not.toHaveBeenCalled();
    });

    it("switches panels while peeking when another icon is hovered", () => {
        hoverItem("tools");
        hoverItem("connections");
        expect(sidebar.expand).toHaveBeenLastCalledWith("connections");
        expect(controller.isPeeking()).toBe(true);
    });

    it("does not re-expand the panel that is already peeking", () => {
        hoverItem("tools");
        hoverItem("tools");
        expect(sidebar.expand).toHaveBeenCalledTimes(1);
    });

    it("stops auto-collapsing once pinned by an explicit open", () => {
        hoverItem("tools");
        controller.pin();
        leaveRegion();
        jest.advanceTimersByTime(5000);

        expect(sidebar.collapse).not.toHaveBeenCalled();
        expect(controller.isPeeking()).toBe(false);
    });

    it("cancels a pending expand when pinned", () => {
        controller.onItemEnter("tools");
        controller.pin();
        jest.advanceTimersByTime(SIDEBAR_HOVER_EXPAND_DELAY_MS);
        expect(sidebar.expand).not.toHaveBeenCalled();
    });

    it("holds the peek open while a sidebar text field has focus", () => {
        hoverItem("tools");
        sidebar.textEntryFocus = true;
        leaveRegion();
        jest.advanceTimersByTime(5000);
        expect(sidebar.collapse).not.toHaveBeenCalled();

        sidebar.textEntryFocus = false;
        controller.onFocusOut();
        jest.advanceTimersByTime(1000);
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);
    });

    it("keeps the peek when the pointer is still inside as the timer fires", () => {
        hoverItem("tools");
        leaveRegion();
        sidebar.pointerInside = true;
        jest.advanceTimersByTime(1000);
        expect(sidebar.collapse).not.toHaveBeenCalled();
        expect(controller.isPeeking()).toBe(true);
    });

    it("endPeek collapses a peek right away but leaves a pinned sidebar alone", () => {
        hoverItem("tools");
        controller.endPeek();
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);

        sidebar = createFakeSidebar(false);
        controller = new SidebarHoverExpandController(sidebar);
        controller.configure(true, 1);
        controller.endPeek();
        expect(sidebar.collapse).not.toHaveBeenCalled();
    });

    it("collapses an active peek when the setting is turned off", () => {
        hoverItem("tools");
        controller.configure(false, 1);
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);
        expect(controller.isPeeking()).toBe(false);
    });

    it.each([undefined, -1, 5.25, 1.1, Number.NaN])("falls back to the 1 second default for invalid delay %s", (delay) => {
        controller.configure(true, delay);
        hoverItem("tools");
        leaveRegion();

        jest.advanceTimersByTime(999);
        expect(sidebar.collapse).not.toHaveBeenCalled();
        jest.advanceTimersByTime(1);
        expect(sidebar.collapse).toHaveBeenCalledTimes(1);
    });
});
