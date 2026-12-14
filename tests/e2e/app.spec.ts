import { expect, test } from "./fixtures";

/**
 * E2E: basic application launch and window visibility.
 *
 * These tests verify that the app starts without errors, the main window
 * renders, and essential UI regions are present.
 *
 * Prerequisites: run `pnpm run build` before executing these tests.
 */

test.describe("App launch", () => {
    test("main window is visible after launch", async ({ window }) => {
        await expect(window).toHaveTitle(/Power Platform ToolBox/i, { timeout: 30_000 });
    });

    test("main window has content (body is not empty)", async ({ window }) => {
        const body = window.locator("body");
        await expect(body).not.toBeEmpty();
    });

    test("sidebar navigation is present", async ({ window }) => {
        await expect(window.locator("#sidebar")).toBeVisible({ timeout: 15_000 });
    });

    test("no JavaScript errors thrown at startup", async ({ window }, testInfo) => {
        const consoleErrors = (await window.consoleMessages()).filter((message) => message.type() === "error");
        if (consoleErrors.length) {
            await testInfo.attach("startup console errors", { body: consoleErrors.map((message) => message.text()).join("\n"), contentType: "text/plain" });
        }

        const jsErrors = (await window.pageErrors()).map((error) => error.message);
        expect(jsErrors).toEqual([]);
    });
});
