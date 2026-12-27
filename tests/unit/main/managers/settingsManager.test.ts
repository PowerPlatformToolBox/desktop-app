/// <reference types="jest" />

import { normalizeTelemetryConsent } from "../../../../src/common/telemetryConsent";
import { MarketplaceSource } from "../../../../src/common/types";
import { SettingsManager } from "../../../../src/main/managers/settingsManager";
import { MainWindowStateTracker, resolveMainWindowState } from "../../../../src/main/utils/mainWindowState";

// electron-store is replaced by the manual mock at tests/__mocks__/electron-store.ts

describe("SettingsManager", () => {
    let manager: SettingsManager;

    beforeEach(() => {
        manager = new SettingsManager();
    });

    describe("main window state", () => {
        const primary = { x: 0, y: 25, width: 1440, height: 875 };
        const secondary = { x: 1440, y: 0, width: 1920, height: 1080 };
        const state = { bounds: { x: 1500, y: 100, width: 1200, height: 800 }, isMaximized: true };

        it("restores normal bounds and maximized state on an available display", () => {
            expect(resolveMainWindowState(state, [primary, secondary], primary)).toEqual(state);
        });

        it("moves a disconnected window onto the primary display and fits oversized windows", () => {
            expect(resolveMainWindowState(state, [primary], primary)).toEqual({
                bounds: { x: 120, y: 62, width: 1200, height: 800 },
                isMaximized: true,
            });
            expect(resolveMainWindowState({ bounds: { x: -100, y: 0, width: 2000, height: 2000 }, isMaximized: false }, [primary], primary)).toEqual({
                bounds: primary,
                isMaximized: false,
            });
        });

        it("rejects malformed or invalid saved window state", () => {
            expect(resolveMainWindowState({ bounds: { x: 0, y: 0, width: -1, height: 800 }, isMaximized: false }, [primary], primary)).toBeUndefined();
            expect(resolveMainWindowState({ bounds: state.bounds, isMaximized: "yes" }, [primary], primary)).toBeUndefined();
            expect(resolveMainWindowState(null, [primary], primary)).toBeUndefined();
        });

        it("saves normal bounds and maximized state, even when minimized or full screen at close", () => {
            jest.useFakeTimers();
            try {
                const window = {
                    getNormalBounds: jest.fn().mockReturnValue(state.bounds),
                    isMaximized: jest.fn().mockReturnValue(false),
                    isMinimized: jest.fn().mockReturnValue(false),
                    isFullScreen: jest.fn().mockReturnValue(false),
                };
                const save = jest.fn();
                const tracker = new MainWindowStateTracker(window, save);
                window.isMaximized.mockReturnValue(true);
                window.getNormalBounds.mockReturnValue({ x: 0, y: 0, width: 1440, height: 900 });
                tracker.scheduleSave();
                jest.advanceTimersByTime(300);
                expect(save).toHaveBeenLastCalledWith(state);

                window.isMinimized.mockReturnValue(true);
                window.isMaximized.mockReturnValue(false);
                tracker.flush();
                expect(save).toHaveBeenLastCalledWith(state);

                window.isMinimized.mockReturnValue(false);
                window.isFullScreen.mockReturnValue(true);
                window.getNormalBounds.mockReturnValue({ x: 0, y: 0, width: 1440, height: 900 });
                tracker.flush();
                expect(save).toHaveBeenLastCalledWith(state);
            } finally {
                jest.useRealTimers();
            }
        });
    });

    // -----------------------------------------------------------------------
    // Default settings
    // -----------------------------------------------------------------------
    describe("default settings", () => {
        it("returns defaults on first access", () => {
            const settings = manager.getUserSettings();
            expect(settings.theme).toBe("system");
            expect(settings.autoUpdate).toBe(true);
            expect(settings.enableConnectionDoubleClickConnect).toBe(false);
            expect(settings.installedTools).toEqual([]);
            expect(settings.favoriteTools).toEqual([]);
            expect(settings.sentryTelemetryConsent).toBeNull();
            expect(settings.proxy).toEqual({
                mode: "auto",
                manualProxyUrl: "",
                noProxyList: [],
                caBundlePath: "",
            });
            expect(settings).not.toHaveProperty("dotnetLocalFeedPath");
        });
    });

    // -----------------------------------------------------------------------
    // updateUserSettings / getSetting / setSetting
    // -----------------------------------------------------------------------
    describe("updateUserSettings", () => {
        it("persists theme change", () => {
            manager.updateUserSettings({ theme: "dark" });
            expect(manager.getSetting("theme")).toBe("dark");
        });

        it("persists multiple settings at once", () => {
            manager.updateUserSettings({ theme: "light", autoUpdate: false });
            expect(manager.getSetting("theme")).toBe("light");
            expect(manager.getSetting("autoUpdate")).toBe(false);
        });

        it("normalizes proxy settings when updated", () => {
            manager.updateUserSettings({
                proxy: {
                    mode: "manual",
                    manualProxyUrl: " http://proxy.local:8080 ",
                    noProxyList: [" localhost ", "", "127.0.0.1"],
                    caBundlePath: " /tmp/custom.pem ",
                },
            });

            expect(manager.getUserSettings().proxy).toEqual({
                mode: "manual",
                manualProxyUrl: "http://proxy.local:8080",
                noProxyList: ["localhost", "127.0.0.1"],
                caBundlePath: "/tmp/custom.pem",
            });
        });

        it("persists connection modal double-click setting", () => {
            manager.updateUserSettings({ enableConnectionDoubleClickConnect: true });
            expect(manager.getSetting("enableConnectionDoubleClickConnect")).toBe(true);
        });
    });

    describe("setSetting / getSetting", () => {
        it("round-trips a setting value", () => {
            manager.setSetting("notificationDuration", 3000);
            expect(manager.getSetting("notificationDuration")).toBe(3000);
        });
    });

    describe.each(["categoryColorThickness", "environmentColorThickness"] as const)("%s validation", (key) => {
        it.each([1, 5, 10])("persists valid thickness %s through both write paths", (value) => {
            manager.updateUserSettings({ [key]: value });
            expect(manager.getUserSettings()[key]).toBe(value);
            manager.setSetting(key, value);
            expect(manager.getSetting(key)).toBe(value);
        });

        it.each([500, 11, 0, -1, 1.5, NaN, Infinity, -Infinity, "5", null, undefined])("rejects invalid thickness %s without changing settings", (value) => {
            manager.setSetting(key, 5);

            expect(() => manager.updateUserSettings({ theme: "dark", [key]: value })).toThrow(/must be a whole number between 1 and 10 pixels/);
            expect(manager.getSetting("theme")).toBe("system");
            expect(manager.getSetting(key)).toBe(5);

            // Exercise malformed values that can arrive from untyped IPC callers.
            expect(() => manager.setSetting(key, value as never)).toThrow(RangeError);
            expect(manager.getSetting(key)).toBe(5);
        });
    });

    describe("Sentry telemetry consent", () => {
        it("stores a yes consent choice", () => {
            manager.setSentryTelemetryConsent("yes");
            expect(manager.getSentryTelemetryConsent()).toBe("yes");
        });

        it("stores a no consent choice", () => {
            manager.updateUserSettings({ sentryTelemetryConsent: "no" });
            expect(manager.getSentryTelemetryConsent()).toBe("no");
        });

        it("clears an unset consent choice", () => {
            manager.setSentryTelemetryConsent("yes");
            manager.setSentryTelemetryConsent(null);
            expect(manager.getSentryTelemetryConsent()).toBeNull();
        });

        it("normalizes invalid consent values to null", () => {
            manager.setSetting("sentryTelemetryConsent", "invalid" as never);
            expect(normalizeTelemetryConsent(manager.getUserSettings().sentryTelemetryConsent)).toBeNull();
        });
    });

    describe("marketplace sources", () => {
        it("includes a built-in marketplace source by default", () => {
            const sources = manager.getMarketplaceSources();
            expect(sources).toEqual(expect.arrayContaining([expect.objectContaining({ id: "builtin-pptb", type: "builtin", enabled: true })]));
        });

        it("keeps the built-in marketplace enabled when no private source exists", () => {
            manager.setBuiltinMarketplaceEnabled(false);
            expect(manager.getMarketplaceSources().find((source) => source.id === "builtin-pptb")?.enabled).toBe(true);
        });

        it("allows disabling the built-in marketplace when a private source exists", () => {
            const privateSource: MarketplaceSource = {
                id: "contoso-private",
                type: "private",
                label: "Contoso private marketplace",
                url: "https://example.contoso.test/registry.json",
                enabled: true,
            };

            manager.addMarketplaceSource(privateSource);
            manager.setBuiltinMarketplaceEnabled(false);

            expect(manager.getMarketplaceSources().find((source) => source.id === "builtin-pptb")?.enabled).toBe(false);
        });

        it("keeps the built-in marketplace enabled when no private source is available", () => {
            const sources: MarketplaceSource[] = [
                {
                    id: "builtin-pptb",
                    type: "builtin",
                    label: "Power Platform ToolBox marketplace",
                    url: "https://example.test/registry.json",
                    enabled: false,
                },
            ];

            manager.updateUserSettings({ marketplaceSources: sources });

            expect(manager.getMarketplaceSources().find((source) => source.id === "builtin-pptb")?.enabled).toBe(true);
        });

        it("allows the built-in marketplace to stay disabled when a private source is enabled", () => {
            const sources: MarketplaceSource[] = [
                {
                    id: "builtin-pptb",
                    type: "builtin",
                    label: "Power Platform ToolBox marketplace",
                    url: "https://example.test/registry.json",
                    enabled: false,
                },
                {
                    id: "contoso-private",
                    type: "private",
                    label: "Contoso private marketplace",
                    url: "https://example.contoso.test/registry.json",
                    enabled: true,
                },
            ];

            manager.updateUserSettings({ marketplaceSources: sources });

            expect(manager.getMarketplaceSources().find((source) => source.id === "builtin-pptb")?.enabled).toBe(false);
        });

        it("keeps well-formed Entra auth configurations and drops malformed ones", () => {
            const base = { type: "private" as const, url: "https://contoso.blob.core.windows.net/tools/registry.json", enabled: true };
            manager.updateUserSettings({
                marketplaceSources: [
                    { ...base, id: "with-auth", label: "With auth", auth: { type: "entra", clientId: "  client-1  ", tenantId: " tenant-1 " } },
                    { ...base, id: "no-client", label: "No client", auth: { type: "entra", clientId: "  " } },
                    { ...base, id: "wrong-type", label: "Wrong type", auth: { type: "sas", clientId: "client-2" } as unknown as MarketplaceSource["auth"] },
                ],
            });

            const sources = manager.getMarketplaceSources();
            expect(sources.find((source) => source.id === "with-auth")?.auth).toEqual({ type: "entra", clientId: "client-1", tenantId: "tenant-1" });
            expect(sources.find((source) => source.id === "no-client")?.auth).toBeUndefined();
            expect(sources.find((source) => source.id === "wrong-type")?.auth).toBeUndefined();
        });

        it.each([
            ["https://contoso.blob.core.windows.net/tools/registry.json", true],
            ["https://contoso.blob.core.usgovcloudapi.net/tools/registry.json", true],
            ["https://contoso.blob.core.chinacloudapi.cn/tools/registry.json", true],
            ["http://contoso.blob.core.windows.net/tools/registry.json", false],
            ["https://marketplace.example/registry.json", false],
            ["https://contoso.blob.core.windows.net.attacker.example/registry.json", false],
            ["https://attacker.example/contoso.blob.core.windows.net/registry.json", false],
            ["https://user:password@contoso.blob.core.windows.net/tools/registry.json", false],
        ])("enforces marketplace auth host restrictions for %s", (url, allowed) => {
            manager.updateUserSettings({
                marketplaceSources: [{ id: "secure-source", type: "private", label: "Secure source", enabled: true, url, auth: { type: "entra", clientId: "client" } }],
            });
            expect(!!manager.getMarketplaceSources().find((source) => source.id === "secure-source")?.auth).toBe(allowed);
        });
    });

    describe("nuget feeds", () => {
        it("normalizes feeds, drops invalid URLs, and encrypts basic credentials", () => {
            manager.setSetting("nugetFeeds", [
                { id: "ado-basic", url: " https://pkgs.dev.azure.com/contoso/_packaging/tools/nuget/v3/index.json ", auth: { type: "basic", username: "any", password: "secret-pat" } },
                { id: "ado-entra", url: "https://pkgs.dev.azure.com/contoso/_packaging/other/nuget/v3/index.json", auth: { type: "entra", clientId: " client-1 " } },
                { id: "insecure", url: "http://feed.example/index.json" },
                { id: "not-index", url: "https://feed.example/v3/" },
            ]);

            const feeds = manager.getNuGetFeeds();
            expect(feeds.map((feed) => feed.id)).toEqual(["ado-basic", "ado-entra"]);
            const basic = feeds[0];
            expect(basic.url).toBe("https://pkgs.dev.azure.com/contoso/_packaging/tools/nuget/v3/index.json");
            expect(basic.auth).toMatchObject({ type: "basic", username: "any" });
            expect(basic.auth).not.toHaveProperty("password");
            expect((basic.auth as { encryptedPassword?: string }).encryptedPassword).not.toBe("secret-pat");
            expect(manager.decryptNuGetFeedPassword(basic)).toBe("secret-pat");
            expect(feeds[1].auth).toEqual({ type: "entra", clientId: "client-1" });
        });

        it("keeps an existing encrypted secret when no new password is supplied", () => {
            const url = "https://pkgs.dev.azure.com/contoso/_packaging/tools/nuget/v3/index.json";
            manager.setSetting("nugetFeeds", [{ id: "ado", url, auth: { type: "basic", password: "secret-pat" } }]);
            const stored = manager.getNuGetFeeds()[0];
            manager.setSetting("nugetFeeds", [stored]);
            expect(manager.decryptNuGetFeedPassword(manager.getNuGetFeeds()[0])).toBe("secret-pat");
        });

        it.each(["setSetting", "updateUserSettings"] as const)("drops saved credentials on a feed URL change via %s", (method) => {
            const url = "https://feed.example/original/index.json";
            manager.setSetting("nugetFeeds", [{ id: "feed", url, auth: { type: "basic", password: "secret-pat" } }]);
            const stored = manager.getNuGetFeeds()[0];
            const changed = [{ ...stored, url: "https://other.example/new/index.json" }];
            if (method === "setSetting") manager.setSetting("nugetFeeds", changed);
            else manager.updateUserSettings({ nugetFeeds: changed });
            expect(manager.getNuGetFeeds()[0].auth).toBeUndefined();
        });

        it("drops saved credentials when the feed path changes on the same host", () => {
            manager.setSetting("nugetFeeds", [{ id: "feed", url: "https://feed.example/original/index.json", auth: { type: "basic", password: "secret-pat" } }]);
            const stored = manager.getNuGetFeeds()[0];
            manager.setSetting("nugetFeeds", [{ ...stored, url: "https://feed.example/another/index.json" }]);
            expect(manager.getNuGetFeeds()[0].auth).toBeUndefined();
        });

        it("accepts an explicitly supplied new credential after a feed URL change", () => {
            manager.setSetting("nugetFeeds", [{ id: "feed", url: "https://feed.example/index.json", auth: { type: "basic", password: "old-pat" } }]);
            manager.setSetting("nugetFeeds", [{ id: "feed", url: "https://other.example/index.json", auth: { type: "basic", password: "new-pat" } }]);
            expect(manager.decryptNuGetFeedPassword(manager.getNuGetFeeds()[0])).toBe("new-pat");
        });
    });

    // -----------------------------------------------------------------------
    // Favorite tools
    // -----------------------------------------------------------------------
    describe("favorite tools", () => {
        it("adds and retrieves a favorite tool", () => {
            manager.addFavoriteTool("tool-a");
            expect(manager.getFavoriteTools()).toContain("tool-a");
        });

        it("does not duplicate favorite tools", () => {
            manager.addFavoriteTool("tool-a");
            manager.addFavoriteTool("tool-a");
            expect(manager.getFavoriteTools().filter((t) => t === "tool-a")).toHaveLength(1);
        });

        it("removes a favorite tool", () => {
            manager.addFavoriteTool("tool-a");
            manager.removeFavoriteTool("tool-a");
            expect(manager.getFavoriteTools()).not.toContain("tool-a");
        });

        it("isFavoriteTool returns correct boolean", () => {
            expect(manager.isFavoriteTool("tool-x")).toBe(false);
            manager.addFavoriteTool("tool-x");
            expect(manager.isFavoriteTool("tool-x")).toBe(true);
        });

        it("toggleFavoriteTool adds then removes", () => {
            expect(manager.toggleFavoriteTool("tool-toggle")).toBe(true);
            expect(manager.isFavoriteTool("tool-toggle")).toBe(true);
            expect(manager.toggleFavoriteTool("tool-toggle")).toBe(false);
            expect(manager.isFavoriteTool("tool-toggle")).toBe(false);
        });
    });

    // -----------------------------------------------------------------------
    // Installed tools
    // -----------------------------------------------------------------------
    describe("installed tools", () => {
        it("adds and retrieves installed tools", () => {
            manager.addInstalledTool("@pptb/my-tool");
            expect(manager.getInstalledTools()).toContain("@pptb/my-tool");
        });

        it("does not duplicate installed tools", () => {
            manager.addInstalledTool("@pptb/my-tool");
            manager.addInstalledTool("@pptb/my-tool");
            expect(manager.getInstalledTools().filter((t) => t === "@pptb/my-tool")).toHaveLength(1);
        });

        it("removes an installed tool", () => {
            manager.addInstalledTool("@pptb/my-tool");
            manager.removeInstalledTool("@pptb/my-tool");
            expect(manager.getInstalledTools()).not.toContain("@pptb/my-tool");
        });
    });

    // -----------------------------------------------------------------------
    // CSP consents
    // -----------------------------------------------------------------------
    describe("CSP consents", () => {
        it("hasCspConsent returns false for unknown tool", () => {
            expect(manager.hasCspConsent("unknown-tool")).toBe(false);
        });

        it("grantCspConsent sets consent and hasCspConsent returns true", () => {
            manager.grantCspConsent("tool-a", ["api.example.com"], ["cdn.example.com"]);
            expect(manager.hasCspConsent("tool-a")).toBe(true);
        });

        it("getApprovedRequiredDomains returns granted required domains", () => {
            manager.grantCspConsent("tool-a", ["api.example.com"]);
            expect(manager.getApprovedRequiredDomains("tool-a")).toEqual(["api.example.com"]);
        });

        it("getApprovedOptionalDomains returns granted optional domains", () => {
            manager.grantCspConsent("tool-a", [], ["cdn.example.com"]);
            expect(manager.getApprovedOptionalDomains("tool-a")).toEqual(["cdn.example.com"]);
        });

        it("revokeCspConsent removes consent", () => {
            manager.grantCspConsent("tool-a");
            manager.revokeCspConsent("tool-a");
            expect(manager.hasCspConsent("tool-a")).toBe(false);
        });

        it("grantCspConsent stores seenOptional domains", () => {
            manager.grantCspConsent("tool-a", ["api.example.com"], ["cdn.example.com"], ["cdn.example.com", "analytics.example.com"]);
            const consents = manager.getCspConsents();
            expect(consents["tool-a"].seenOptional).toEqual(["cdn.example.com", "analytics.example.com"]);
        });

        it("grantCspConsent defaults seenOptional to empty array when omitted", () => {
            manager.grantCspConsent("tool-a", ["api.example.com"], ["cdn.example.com"]);
            const consents = manager.getCspConsents();
            expect(consents["tool-a"].seenOptional).toEqual([]);
        });

        it("getCspConsents includes seenOptional in returned record", () => {
            manager.grantCspConsent("tool-b", [], ["opt1.com"], ["opt1.com", "opt2.com"]);
            const consents = manager.getCspConsents();
            expect(consents["tool-b"]).toMatchObject({
                allowed: true,
                required: [],
                optional: ["opt1.com"],
                seenOptional: ["opt1.com", "opt2.com"],
            });
        });

        it("grantCspConsent overwrites stale removed domains when a tool update syncs the consent record", () => {
            manager.grantCspConsent(
                "tool-c",
                ["api.example.com", "legacy-required.example.com"],
                ["cdn.example.com", "legacy-optional.example.com"],
                ["cdn.example.com", "legacy-optional.example.com"],
            );

            manager.grantCspConsent("tool-c", ["api.example.com"], ["cdn.example.com"], ["cdn.example.com"]);

            expect(manager.getCspConsents()["tool-c"]).toEqual({
                allowed: true,
                required: ["api.example.com"],
                optional: ["cdn.example.com"],
                seenOptional: ["cdn.example.com"],
            });
        });
    });

    describe("Dataverse header consents", () => {
        it("retains a revoked record and treats it as unapproved", () => {
            manager.grantDataverseHeaderConsent("tool-a", "2026-09-18T10:00:00.000Z");
            expect(manager.hasDataverseHeaderConsent("tool-a")).toBe(true);

            manager.revokeDataverseHeaderConsent("tool-a", "2026-09-19T10:00:00.000Z");

            expect(manager.hasDataverseHeaderConsent("tool-a")).toBe(false);
            expect(manager.getDataverseHeaderConsents()["tool-a"]).toEqual({
                status: "revoked",
                grantedAt: "2026-09-18T10:00:00.000Z",
                revokedAt: "2026-09-19T10:00:00.000Z",
            });
        });

        it("re-granting replaces revoked state", () => {
            manager.grantDataverseHeaderConsent("tool-a", "2026-09-18T10:00:00.000Z");
            manager.revokeDataverseHeaderConsent("tool-a", "2026-09-19T10:00:00.000Z");
            manager.grantDataverseHeaderConsent("tool-a", "2026-09-20T10:00:00.000Z");

            expect(manager.getDataverseHeaderConsents()["tool-a"]).toEqual({ status: "granted", grantedAt: "2026-09-20T10:00:00.000Z" });
        });
    });

    // -----------------------------------------------------------------------
    // Tool connections
    // -----------------------------------------------------------------------
    describe("tool connections", () => {
        it("removes provider connection assignments without moving other slots", () => {
            manager.setToolConnectionSlots("tool", ["ext:provider/a:one", "local", "ext:provider/a:two"]);
            manager.removeConnectionFromToolSlots("ext:provider/a:one");
            manager.removeConnectionFromToolSlots("ext:provider/a:two");
            expect(manager.getToolConnectionSlots("tool")).toEqual([null, "local", null]);
        });

        it("removes every assignment for an unavailable extension, including legacy slots", () => {
            manager.setToolConnectionSlots("tool", ["ext:provider/a:one", "ext:provider2/a:one", "ext:provider/b:lost"]);
            manager.setSetting("toolSecondaryConnections", { legacy: "ext:provider/a:gone" });
            manager.removeExtensionConnectionSlots("provider");
            expect(manager.getToolConnectionSlots("tool")).toEqual([null, "ext:provider2/a:one", null]);
            expect(manager.getToolConnectionSlots("legacy")).toEqual([null, null]);
        });

        it("reconciles missing IDs in canonical and legacy storage without moving later slots", () => {
            manager.setToolConnectionSlots("modern", ["first", "missing", "third"]);
            manager.setSetting("toolSecondaryConnections", { legacy: "missing" });
            manager.reconcileToolConnectionSlots(new Set(["first", "third"]));
            expect(manager.getToolConnectionSlots("modern")).toEqual(["first", null, "third"]);
            expect(manager.getToolConnectionSlots("legacy")).toEqual([null, null]);
            expect(manager.getAllToolSecondaryConnections()).toEqual({});
        });

        it("truncates only slots above a reduced maximum and leaves required gaps empty", () => {
            manager.setToolConnectionSlots("tool", ["first", null, "third", "fourth"]);
            expect(manager.limitToolConnectionSlots("tool", 2)).toBe(true);
            expect(manager.getToolConnectionSlots("tool")).toEqual(["first", null]);
            expect(manager.limitToolConnectionSlots("tool", 3)).toBe(false);
            expect(manager.getToolConnectionSlots("tool")).toEqual(["first", null]);
            expect(manager.limitToolConnectionSlots("tool", 0)).toBe(true);
            expect(manager.getToolConnectionSlots("tool")).toEqual([]);
            expect(manager.getAllToolConnections()).toEqual({});
        });

        it("sets and retrieves a tool connection", () => {
            manager.setToolConnection("tool-a", "conn-1");
            expect(manager.getToolConnection("tool-a")).toBe("conn-1");
        });

        it("returns null for unknown tool connection", () => {
            expect(manager.getToolConnection("tool-unknown")).toBeNull();
        });

        it("removes a tool connection", () => {
            manager.setToolConnection("tool-a", "conn-1");
            manager.removeToolConnection("tool-a");
            expect(manager.getToolConnection("tool-a")).toBeNull();
        });

        it("getAllToolConnections returns all mappings", () => {
            manager.setToolConnection("tool-a", "conn-1");
            manager.setToolConnection("tool-b", "conn-2");
            const all = manager.getAllToolConnections();
            expect(all["tool-a"]).toBe("conn-1");
            expect(all["tool-b"]).toBe("conn-2");
        });

        it("lazily migrates legacy primary and secondary IDs into slot storage", () => {
            manager.setSetting("toolConnections", { "tool-a": "primary-id" });
            manager.setSetting("toolSecondaryConnections", { "tool-a": "secondary-id" });

            expect(manager.getToolConnectionSlots("tool-a")).toEqual(["primary-id", "secondary-id"]);
            expect(manager.getSetting("toolConnectionSlots")?.["tool-a"]).toEqual(["primary-id", "secondary-id"]);
        });

        it("stores slots while keeping legacy primary and secondary keys synchronized", () => {
            manager.setToolConnectionSlots("tool-a", ["primary-id", "secondary-id", "third-id"]);

            expect(manager.getToolConnectionSlots("tool-a")).toEqual(["primary-id", "secondary-id", "third-id"]);
            expect(manager.getAllToolConnections()["tool-a"]).toBe("primary-id");
            expect(manager.getAllToolSecondaryConnections()["tool-a"]).toBe("secondary-id");
        });

        it("returns a defensive copy of stored slot IDs", () => {
            manager.setToolConnectionSlots("tool-a", ["primary-id", null, "third-id"]);

            const slots = manager.getToolConnectionSlots("tool-a");
            slots[0] = "changed-id";

            expect(manager.getToolConnectionSlots("tool-a")).toEqual(["primary-id", null, "third-id"]);
        });

        it("finds tools that reference a connection in any slot, including unmigrated legacy mappings", () => {
            manager.setToolConnectionSlots("tool-a", ["primary-id", null, "third-slot-id"]);
            manager.setSetting("toolConnections", { "legacy-tool": "legacy-primary-id" });
            manager.setSetting("toolSecondaryConnections", { "legacy-tool": "legacy-secondary-id" });

            expect(manager.getToolsUsingConnection("third-slot-id")).toEqual(["tool-a"]);
            expect(manager.getToolsUsingConnection("legacy-secondary-id")).toEqual(["legacy-tool"]);
            expect(manager.getToolsUsingConnection("unused-id")).toEqual([]);
        });

        it("removes a deleted connection from all stored slots without compacting the remaining indexes", () => {
            manager.setToolConnectionSlots("tool-a", ["connection-in-use", null, "another-connection"]);
            manager.setToolConnectionSlots("tool-b", ["primary-id", "connection-in-use", "third-slot-id"]);

            manager.removeConnectionFromToolSlots("connection-in-use");

            expect(manager.getToolConnectionSlots("tool-a")).toEqual([null, null, "another-connection"]);
            expect(manager.getToolConnectionSlots("tool-b")).toEqual(["primary-id", null, "third-slot-id"]);
        });
    });

    // -----------------------------------------------------------------------
    // Secondary tool connections
    // -----------------------------------------------------------------------
    describe("secondary tool connections", () => {
        it("sets and retrieves a secondary connection", () => {
            manager.setToolSecondaryConnection("tool-a", "conn-sec-1");
            expect(manager.getToolSecondaryConnection("tool-a")).toBe("conn-sec-1");
        });

        it("returns null for missing secondary connection", () => {
            expect(manager.getToolSecondaryConnection("tool-unknown")).toBeNull();
        });

        it("removes a secondary connection", () => {
            manager.setToolSecondaryConnection("tool-a", "conn-sec-1");
            manager.removeToolSecondaryConnection("tool-a");
            expect(manager.getToolSecondaryConnection("tool-a")).toBeNull();
        });
    });

    // -----------------------------------------------------------------------
    // Last used tools
    // -----------------------------------------------------------------------
    describe("last used tools", () => {
        it("starts empty", () => {
            expect(manager.getLastUsedTools()).toEqual([]);
        });

        it("addLastUsedTool appends an entry", () => {
            manager.addLastUsedTool({ toolId: "tool-a" });
            const entries = manager.getLastUsedTools();
            expect(entries).toHaveLength(1);
            expect(entries[0].toolId).toBe("tool-a");
        });

        it("deduplicates entries with same toolId and connections", () => {
            manager.addLastUsedTool({ toolId: "tool-a" });
            manager.addLastUsedTool({ toolId: "tool-a" });
            expect(manager.getLastUsedTools()).toHaveLength(1);
        });

        it("stores all connection slots and preserves the legacy first two fields", () => {
            manager.addLastUsedTool({
                toolId: "tool-a",
                connections: [
                    { id: "primary-id", name: "Primary" },
                    { id: "secondary-id", name: "Secondary" },
                    { id: "third-id", name: "Third" },
                ],
            });

            expect(manager.getLastUsedTools()[0]).toMatchObject({
                connections: [
                    { id: "primary-id", name: "Primary" },
                    { id: "secondary-id", name: "Secondary" },
                    { id: "third-id", name: "Third" },
                ],
                primaryConnection: { id: "primary-id", name: "Primary" },
                secondaryConnection: { id: "secondary-id", name: "Secondary" },
            });
        });

        it("clearLastUsedTools empties the list", () => {
            manager.addLastUsedTool({ toolId: "tool-a" });
            manager.clearLastUsedTools();
            expect(manager.getLastUsedTools()).toEqual([]);
        });

        it("ignores entries without toolId", () => {
            // @ts-expect-error — intentionally testing bad input
            manager.addLastUsedTool({ toolId: undefined });
            expect(manager.getLastUsedTools()).toHaveLength(0);
        });
    });
});
