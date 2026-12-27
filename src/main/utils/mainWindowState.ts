import type { BrowserWindow, Rectangle } from "electron";
import type { MainWindowState } from "../../common/types/settings";

type TrackedWindow = Pick<BrowserWindow, "getNormalBounds" | "isMaximized" | "isMinimized" | "isFullScreen">;

export function resolveMainWindowState(value: unknown, workAreas: Rectangle[], primaryWorkArea: Rectangle): MainWindowState | undefined {
    if (!value || typeof value !== "object" || !("bounds" in value) || !("isMaximized" in value) || typeof value.isMaximized !== "boolean") {
        return undefined;
    }

    const bounds = value.bounds;
    if (!bounds || typeof bounds !== "object" || !("x" in bounds) || !("y" in bounds) || !("width" in bounds) || !("height" in bounds)) {
        return undefined;
    }
    const { x, y, width, height } = bounds;
    if (typeof x !== "number" || typeof y !== "number" || typeof width !== "number" || typeof height !== "number" || ![x, y, width, height].every(Number.isSafeInteger) || width <= 0 || height <= 0) {
        return undefined;
    }

    let bestArea = primaryWorkArea;
    let greatestOverlap = 0;
    for (const area of workAreas) {
        const overlap = Math.max(0, Math.min(x + width, area.x + area.width) - Math.max(x, area.x)) * Math.max(0, Math.min(y + height, area.y + area.height) - Math.max(y, area.y));
        if (overlap > greatestOverlap) {
            greatestOverlap = overlap;
            bestArea = area;
        }
    }

    const safeWidth = Math.min(width, bestArea.width);
    const safeHeight = Math.min(height, bestArea.height);
    const safeX = greatestOverlap ? x : bestArea.x + Math.floor((bestArea.width - safeWidth) / 2);
    const safeY = greatestOverlap ? y : bestArea.y + Math.floor((bestArea.height - safeHeight) / 2);
    return {
        bounds: {
            x: Math.max(bestArea.x, Math.min(safeX, bestArea.x + bestArea.width - safeWidth)),
            y: Math.max(bestArea.y, Math.min(safeY, bestArea.y + bestArea.height - safeHeight)),
            width: safeWidth,
            height: safeHeight,
        },
        isMaximized: value.isMaximized,
    };
}

export class MainWindowStateTracker {
    private state: MainWindowState;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(
        private readonly window: TrackedWindow,
        private readonly save: (state: MainWindowState) => void,
        initialState?: MainWindowState,
    ) {
        this.state = initialState ?? { bounds: window.getNormalBounds(), isMaximized: window.isMaximized() };
    }

    scheduleSave(): void {
        if (!this.window.isMinimized() && !this.window.isFullScreen() && this.window.isMaximized()) {
            this.state = { ...this.state, isMaximized: true };
        }
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.flush(), 300);
    }

    flush(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = undefined;
        this.capture();
        this.save(this.state);
    }

    private capture(): void {
        if (!this.window.isMinimized() && !this.window.isFullScreen()) {
            const isMaximized = this.window.isMaximized();
            this.state = { bounds: isMaximized ? this.state.bounds : this.window.getNormalBounds(), isMaximized };
        }
    }
}
