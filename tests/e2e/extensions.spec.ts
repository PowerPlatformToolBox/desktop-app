import fs from "fs";
import os from "os";
import path from "path";
import { test, expect } from "./fixtures";

test("local connection provider is managed as an extension, not a tool", async ({ window, electronApp }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "pptb-provider-e2e-"));
    try {
        await window.locator('[data-sidebar="extensions"]').click();
        await expect(window.locator("#extensions-installed")).toHaveAttribute("aria-pressed", "true");
        await expect(window.locator("#extensions-list")).toContainText("No extensions installed. Browse to find extensions.");
        await expect(window.locator("#sidebar-extensions")).not.toContainText("Load Extension");
        await expect(window.locator("#sidebar-extensions")).not.toContainText("Install Extension");
        await window.locator("#extensions-search").fill("missing");
        await expect(window.locator("#extensions-list")).toContainText("No extensions match your search.");
        await window.getByRole("button", { name: "Clear extensions search" }).click();
        await expect(window.locator("#extensions-search")).toHaveValue("");
        await window.locator("#extensions-browse").click();
        await expect(window.locator("#extensions-browse")).toHaveAttribute("aria-pressed", "true");
        await window.locator("#extensions-installed").click();
        await expect(window.locator("#extensions-installed")).toHaveAttribute("aria-pressed", "true");

        await window.evaluate(() => {
            const debugButton = document.querySelector<HTMLElement>('[data-sidebar="debug"]');
            if (debugButton) debugButton.style.display = "";
        });
        await window.locator('[data-sidebar="debug"]').click();
        await expect(window.locator("#extensions-load-local")).toBeVisible();
        await expect(window.getByText("Extension Local Development", { exact: true })).toBeVisible();
        await expect(window.getByText("Extension Registry Install", { exact: true })).toBeVisible();
        const npmInput = window.locator("#extensions-npm-input");
        await npmInput.fill("@example/provider");
        window.once("dialog", (dialog) => dialog.dismiss());
        await npmInput.press("Enter");
        await expect(npmInput).toHaveValue("@example/provider");
        await window.locator("#debug-manage-providers-btn").click();
        await expect(window.locator("#sidebar-extensions")).toBeVisible();

        fs.writeFileSync(
            path.join(root, "package.json"),
            JSON.stringify({
                name: "e2e-connection-provider",
                version: "1.0.0",
                displayName: "E2E Provider",
                pptbExtensionKind: "connection-provider",
                pptbConnectionProviders: [{ id: "sample", displayName: "Sample", main: "provider.js" }],
            }),
        );
        fs.writeFileSync(
            path.join(root, "provider.js"),
            `module.exports = class {
            async getConnections() { return [{ id: "one", name: "Provider Environment", url: "https://example.crm.dynamics.com" }]; }
            async authenticate() { return { accessToken: "test", expiresOn: "2099-01-01T00:00:00Z" }; }
        };`,
        );
        await electronApp.evaluate(({ dialog }, dir) => {
            dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
        }, root);
        await window.locator('[data-sidebar="debug"]').click();
        await window.locator("#extensions-browse-local").click();
        await expect(window.locator("#extensions-local-path")).toHaveValue(root);
        window.once("dialog", (dialog) => dialog.dismiss());
        await window.locator("#extensions-load-local").click();
        await expect(window.locator("#extensions-local-path")).toHaveValue(root);
        await expect(window.locator("#extensions-load-local")).toBeEnabled();
        window.once("dialog", (dialog) => dialog.accept());
        await window.locator("#extensions-load-local").click();
        await expect(window.locator("#tool-detail-content-panel")).toContainText("E2E Provider");
        await expect(window.locator("#extensions-local-path")).toHaveValue("");
        const installed = await window.evaluate(async () => (await window.toolboxAPI.extensions.list()).find((extension) => extension.packageName === "e2e-connection-provider"));
        expect(installed).toBeDefined();
        if (!installed) throw new Error("Local provider was not loaded");
        await window.evaluate(async (id) => {
            await window.toolboxAPI.setToolConnectionSlots("e2e-stale-tool", [`ext:${id}/sample:removed`, "unrelated"]);
        }, installed.id);
        expect((await window.evaluate(() => window.toolboxAPI.connections.getAll())).some((connection) => connection.name === "Provider Environment")).toBe(true);
        await window.locator("#debug-manage-providers-btn").click();
        await window.locator("#extensions-browse").click();
        await window.locator("#extensions-installed").click();
        await expect(window.locator("#extensions-list")).toContainText("E2E Provider");
        await expect(window.locator("#extensions-list")).toContainText("ready");
        await window.getByRole("button", { name: /E2E Provider/ }).click();
        await expect(window.locator("#tool-detail-content-panel")).toContainText("Sample");
        await expect(window.locator(".extension-provider-card")).toContainText("1 connection");
        await expect(window.locator(".extension-details-body")).toHaveCSS("padding-left", "28px");
        await expect(window.locator(".extension-provider-card")).toContainText("ready");
        await window.evaluate(() => {
            document.body.classList.remove("light-theme");
            document.body.classList.add("dark-theme");
        });
        await expect(window.getByRole("button", { name: "Unload", exact: true })).toHaveCSS("color", "rgb(243, 242, 241)");
        await window.evaluate(() => {
            document.body.classList.remove("dark-theme");
            document.body.classList.add("light-theme");
        });
        await window.getByRole("button", { name: "Refresh connections" }).click();
        await expect(window.locator(".extension-provider-card")).toContainText("1 connection");
        const tools = await window.evaluate(() => window.toolboxAPI.getAllTools());
        expect(tools.some((tool) => tool.name === "E2E Provider")).toBe(false);
        window.once("dialog", (dialog) => dialog.accept());
        await window.getByRole("button", { name: "Unload", exact: true }).click();
        await expect(window.locator("#tool-detail-content-panel")).toContainText("has been removed", { timeout: 15000 });
        expect((await window.evaluate(() => window.toolboxAPI.connections.getAll())).some((connection) => connection.name === "Provider Environment")).toBe(false);
        expect(await window.evaluate(() => window.toolboxAPI.getToolConnectionSlots("e2e-stale-tool"))).toEqual([null, "unrelated"]);
        expect(fs.existsSync(path.join(root, "provider.js"))).toBe(true);
    } finally {
        fs.rmSync(root, { recursive: true, force: true });
    }
});

test("catalog extension details show install and compatibility information", async ({ window, electronApp }) => {
    await electronApp.evaluate(({ ipcMain }) => {
        ipcMain.removeHandler("extensions:catalog");
        ipcMain.handle("extensions:catalog", () => ({
            issues: [],
            entries: [
                {
                    id: "available",
                    kind: "connection-provider",
                    name: "Available Extension",
                    packageName: "available-extension",
                    version: "1.0.0",
                    description: "An available provider",
                    author: "Example",
                    sourceId: "test",
                    sourceLabel: "Test catalog",
                    status: "active",
                },
                {
                    id: "incompatible",
                    kind: "connection-provider",
                    name: "Incompatible Extension",
                    packageName: "incompatible-extension",
                    version: "2.0.0",
                    description: "A deprecated provider",
                    author: "Example",
                    sourceId: "test",
                    sourceLabel: "Test catalog",
                    status: "deprecated",
                    compatibilityError: "Requires a newer app",
                },
            ],
        }));
    });
    await window.locator('[data-sidebar="extensions"]').click();
    await window.locator("#extensions-browse").click();
    await expect(window.locator("#sidebar-extensions").getByRole("button", { name: "Configure private sources" })).toHaveCount(0);
    await window.locator("#extensions-search").fill("no matching extension");
    await expect(window.locator("#extensions-list")).toContainText("No extensions found in the available catalogs.");
    await window.getByRole("button", { name: "Clear extensions search" }).click();
    await window.getByRole("button", { name: /Available Extension/ }).click();
    const panel = window.locator("#tool-detail-content-panel");
    await expect(panel).toContainText("An available provider");
    await expect(panel).toContainText("Test catalog");
    await expect(panel.getByRole("button", { name: "Install", exact: true })).toBeVisible();
    await expect(panel.locator(".extension-details-body")).toHaveCSS("padding-left", "28px");
    window.once("dialog", (dialog) => dialog.dismiss());
    await panel.getByRole("button", { name: "Install", exact: true }).click();
    await expect(panel.getByRole("button", { name: "Install", exact: true })).toBeEnabled();
    await window.getByRole("button", { name: /Incompatible Extension/ }).click();
    await expect(panel).toContainText("This extension is deprecated.");
    await expect(panel.getByRole("alert")).toContainText("Requires a newer app");
    await expect(panel.getByRole("button", { name: "Install", exact: true })).toHaveCount(0);
});
