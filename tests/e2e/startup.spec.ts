import { expect, test } from "./fixtures";
import { _electron as electron } from "playwright";
import fs from "fs";
import path from "path";

test.describe("Startup", () => {
    test("test launch skips telemetry consent prompt and reaches initialized renderer", async ({ electronApp, window }) => {
        await expect(window.locator("body[data-pptb-initialized='true']")).toBeVisible({ timeout: 10_000 });

        for (const candidate of electronApp.windows()) {
            await expect(candidate.locator("#sentry-consent-no-btn")).toHaveCount(0);
        }
    });

    test("restores window bounds and maximized state after restarting", async ({ electronApp, window }) => {
        const userData = await electronApp.evaluate(({ app }) => app.getPath("userData"));
        const mainWindow = await electronApp.browserWindow(window);
        const bounds = await mainWindow.evaluate((win) => {
            win.setBounds({ width: 900, height: 650 });
            return win.getNormalBounds();
        });
        await electronApp.close();

        const launch = () =>
            electron.launch({
                args: [path.resolve(__dirname, "../../dist/main/index.js"), `--user-data-dir=${userData}`],
                env: { ...process.env, NODE_ENV: "test", PPTB_DISABLE_AUTO_UPDATE: "1" },
            });

        const restarted = await launch();
        try {
            await expect
                .poll(() =>
                    restarted.evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows()
                            .find((win) => win.getTitle() === "Power Platform ToolBox")
                            ?.getNormalBounds(),
                    ),
                )
                .toEqual(bounds);
            await restarted.evaluate(({ BrowserWindow }) =>
                BrowserWindow.getAllWindows()
                    .find((win) => win.getTitle() === "Power Platform ToolBox")
                    ?.maximize(),
            );
            await expect
                .poll(() =>
                    restarted.evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows()
                            .find((win) => win.getTitle() === "Power Platform ToolBox")
                            ?.isMaximized(),
                    ),
                )
                .toBe(true);
        } finally {
            await restarted.close();
        }
        const settings = JSON.parse(fs.readFileSync(path.join(userData, "user-settings.json"), "utf8"));
        expect(settings.mainWindowState).toEqual({ bounds, isMaximized: true });

        const maximized = await launch();
        try {
            await expect
                .poll(() =>
                    maximized.evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows()
                            .find((win) => win.getTitle() === "Power Platform ToolBox")
                            ?.isMaximized(),
                    ),
                )
                .toBe(true);
            await maximized.evaluate(({ BrowserWindow }) =>
                BrowserWindow.getAllWindows()
                    .find((win) => win.getTitle() === "Power Platform ToolBox")
                    ?.unmaximize(),
            );
            await expect
                .poll(() =>
                    maximized.evaluate(({ BrowserWindow }) =>
                        BrowserWindow.getAllWindows()
                            .find((win) => win.getTitle() === "Power Platform ToolBox")
                            ?.getBounds(),
                    ),
                )
                .toEqual(bounds);
        } finally {
            await maximized.close();
        }
    });
});
