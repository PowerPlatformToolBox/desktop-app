import type { Page } from "playwright";
import { expect, test } from "./fixtures";

for (const url of ["", "   ", "not a url", "ftp://example.test/registry.json"]) {
    test(`rejects a private marketplace with URL ${JSON.stringify(url)}`, async ({ electronApp, window }) => {
        await window.locator("#settings-activity-btn").click();
        await window.locator("#sidebar-add-marketplace-source-btn").click();
        const row = window.locator(".settings-vscode-marketplace-source-row").last();
        await row.locator("[data-field='label']").fill("Private source");
        await row.locator("[data-field='url']").fill(url);
        await window.locator("#sidebar-save-settings-btn").click();

        await expect
            .poll(async () => {
                for (const page of electronApp.windows()) {
                    if (await page.locator(".notification-title").filter({ hasText: "Invalid Marketplace URL" }).count()) return true;
                }
                return false;
            })
            .toBe(true);
        const settings = await window.evaluate(() => globalThis.window.toolboxAPI.getUserSettings());
        expect(settings.marketplaceSources?.filter((source) => source.type === "private") ?? []).toHaveLength(0);
    });
}

test("saves a valid private URL and rejects an invalid edit", async ({ electronApp, window }) => {
    await window.locator("#settings-activity-btn").click();
    await window.locator("#sidebar-add-marketplace-source-btn").click();
    const row = window.locator(".settings-vscode-marketplace-source-row").last();
    await row.locator("[data-field='label']").fill("Private source");
    await row.locator("[data-field='url']").fill("https://example.test/registry.json?version=1");
    await window.locator("#sidebar-save-settings-btn").click();

    await expect
        .poll(async () => (await window.evaluate(() => globalThis.window.toolboxAPI.getUserSettings())).marketplaceSources?.find((source) => source.type === "private")?.url)
        .toBe("https://example.test/registry.json?version=1");

    let restartWindow: Page | undefined;
    await expect
        .poll(async () => {
            for (const page of electronApp.windows()) {
                if (await page.locator("#marketplace-restart-later-btn").count()) {
                    restartWindow = page;
                    return true;
                }
            }
            return false;
        })
        .toBe(true);
    await restartWindow!.locator("#marketplace-restart-later-btn").click();
    await row.locator("[data-field='url']").fill("invalid");
    await window.locator("#sidebar-save-settings-btn").click();

    await expect
        .poll(async () => {
            for (const page of electronApp.windows()) {
                if (await page.locator(".notification-title").filter({ hasText: "Invalid Marketplace URL" }).count()) return true;
            }
            return false;
        })
        .toBe(true);
    const settings = await window.evaluate(() => globalThis.window.toolboxAPI.getUserSettings());
    expect(settings.marketplaceSources?.find((source) => source.type === "private")?.url).toBe("https://example.test/registry.json?version=1");
});
