/**
 * Manual mock for the `electron` module.
 *
 * Used by Jest unit tests running in Node.js where the real Electron runtime is
 * not available. Each API surface is implemented with the minimum behaviour
 * required by the managers under test.
 */

// ---------------------------------------------------------------------------
// safeStorage mock
// ---------------------------------------------------------------------------
const _encryptionAvailable = true;

export const safeStorage = {
    isEncryptionAvailable: jest.fn(() => _encryptionAvailable),

    // Return opaque "encrypted" bytes (mock implementation uses a plain UTF-8 buffer).
    encryptString: jest.fn((plaintext: string): Buffer => Buffer.from(plaintext, "utf8")),

    // Decode the mock "encrypted" bytes (mirrors encryptString above).
    decryptString: jest.fn((buffer: Buffer): string => buffer.toString("utf8")),
};

// ---------------------------------------------------------------------------
// app mock
// ---------------------------------------------------------------------------
export const app = {
    getPath: jest.fn((name: string) => `/tmp/electron-mock/${name}`),
    getVersion: jest.fn(() => "0.0.0-test"),
    getName: jest.fn(() => "PowerPlatformToolbox-test"),
    isReady: jest.fn(() => true),
    whenReady: jest.fn(() => Promise.resolve()),
    quit: jest.fn(),
    on: jest.fn(),
    once: jest.fn(),
    emit: jest.fn(),
};

// ---------------------------------------------------------------------------
// BrowserWindow mock
// ---------------------------------------------------------------------------
export class BrowserWindow {
    /** All instances created since the last `resetInstances()` call (newest last). Used by tests that need to inspect dynamically created windows, e.g. modal/prompt windows. */
    static instances: BrowserWindow[] = [];
    static resetInstances(): void {
        BrowserWindow.instances = [];
    }

    constructor() {
        BrowserWindow.instances.push(this);
    }

    webContents = {
        send: jest.fn(),
        on: jest.fn(),
        executeJavaScript: jest.fn(() => Promise.resolve()),
        getZoomFactor: jest.fn(() => 1),
        isDestroyed: jest.fn(() => false),
        setWindowOpenHandler: jest.fn(),
    };

    private readonly listeners = new Map<string, Array<(...args: unknown[]) => void>>();
    on = jest.fn((event: string, listener: (...args: unknown[]) => void) => {
        const existing = this.listeners.get(event) ?? [];
        existing.push(listener);
        this.listeners.set(event, existing);
        return this;
    });
    once = jest.fn((event: string, listener: (...args: unknown[]) => void) => this.on(event, listener));
    loadURL = jest.fn(() => Promise.resolve());
    loadFile = jest.fn(() => Promise.resolve());
    show = jest.fn();
    hide = jest.fn();
    close = jest.fn(() => this.destroy());
    // Mimics real BrowserWindow: destroying the window fires any registered "closed" listeners.
    destroy = jest.fn(() => {
        for (const listener of this.listeners.get("closed") ?? []) listener();
    });
    isDestroyed = jest.fn(() => false);
    setMenu = jest.fn();
    addBrowserView = jest.fn();
    removeBrowserView = jest.fn();
    getBrowserViews = jest.fn(() => [] as BrowserView[]);
    setBrowserView = jest.fn();
    getBrowserView = jest.fn(() => null);
    getContentBounds = jest.fn(() => ({ width: 1200, height: 800 }));
    isVisible = jest.fn(() => true);
    focus = jest.fn();
    moveTop = jest.fn();
    setAlwaysOnTop = jest.fn();
    setResizable = jest.fn();
    setMenuBarVisibility = jest.fn();
    setBounds = jest.fn();
    getBounds = jest.fn(() => ({ x: 0, y: 0, width: 1200, height: 800 }));
    static getAllWindows = jest.fn(() => []);
    static fromWebContents = jest.fn(() => null);
}

// ---------------------------------------------------------------------------
// ipcMain mock
// ---------------------------------------------------------------------------
export const ipcMain = {
    handle: jest.fn(),
    on: jest.fn(),
    once: jest.fn(),
    removeHandler: jest.fn(),
    removeAllListeners: jest.fn(),
};

// ---------------------------------------------------------------------------
// shell mock
// ---------------------------------------------------------------------------
export const shell = {
    openExternal: jest.fn(() => Promise.resolve()),
    openPath: jest.fn(() => Promise.resolve("")),
};

// ---------------------------------------------------------------------------
// clipboard mock
// ---------------------------------------------------------------------------
export const clipboard = {
    writeText: jest.fn(),
    readText: jest.fn(() => ""),
};

// ---------------------------------------------------------------------------
// dialog mock
// ---------------------------------------------------------------------------
export const dialog = {
    showOpenDialog: jest.fn(() => Promise.resolve({ canceled: true, filePaths: [] })),
    showSaveDialog: jest.fn(() => Promise.resolve({ canceled: true })),
    showMessageBox: jest.fn(() => Promise.resolve({ response: 0 })),
    showMessageBoxSync: jest.fn(() => 0),
};

// ---------------------------------------------------------------------------
// protocol mock
// ---------------------------------------------------------------------------
export const protocol = {
    registerFileProtocol: jest.fn(),
    registerHttpProtocol: jest.fn(),
    interceptFileProtocol: jest.fn(),
    unregisterProtocol: jest.fn(),
    handle: jest.fn(),
};

// ---------------------------------------------------------------------------
// nativeImage mock
// ---------------------------------------------------------------------------
export const nativeImage = {
    createFromPath: jest.fn(() => ({ isEmpty: () => true })),
    createEmpty: jest.fn(() => ({ isEmpty: () => true })),
};

// ---------------------------------------------------------------------------
// Tray mock
// ---------------------------------------------------------------------------
export class Tray {
    setToolTip = jest.fn();
    setContextMenu = jest.fn();
    on = jest.fn();
    destroy = jest.fn();
}

// ---------------------------------------------------------------------------
// Menu mock
// ---------------------------------------------------------------------------
export const Menu = {
    buildFromTemplate: jest.fn(() => ({})),
    setApplicationMenu: jest.fn(),
};

// ---------------------------------------------------------------------------
// BrowserView mock
// ---------------------------------------------------------------------------
export class BrowserView {
    webContents = {
        send: jest.fn(),
        on: jest.fn(),
        loadURL: jest.fn(() => Promise.resolve()),
        executeJavaScript: jest.fn(() => Promise.resolve()),
        setWindowOpenHandler: jest.fn(),
        setZoomLevel: jest.fn(),
        isDestroyed: jest.fn(() => false),
        destroy: jest.fn(),
    };
    setBounds = jest.fn();
    setAutoResize = jest.fn();
}
