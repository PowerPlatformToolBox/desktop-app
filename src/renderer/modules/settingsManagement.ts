/**
 * Settings management module
 * Handles user settings UI and persistence
 */

import { logError } from "../../common/logger";
import { buildPreviewFeatureFlags, isValidColorBorderThickness, type MarketplaceSource, type NuGetFeed, type ProxySettings } from "../../common/types";
import { normalizeTelemetryConsent } from "../../common/telemetryConsent";
import { isEntraAuthCapableMarketplaceUrl } from "../../common/utils/marketplace";
import {
    DEFAULT_CATEGORY_COLOR_THICKNESS,
    DEFAULT_ENVIRONMENT_COLOR_THICKNESS,
    DEFAULT_NOTIFICATION_DURATION,
    DEFAULT_SHOW_CATEGORY_COLOR,
    DEFAULT_SHOW_ENVIRONMENT_COLOR,
    DEFAULT_TERMINAL_FONT,
    MAX_COLOR_BORDER_THICKNESS,
    MIN_COLOR_BORDER_THICKNESS,
} from "../constants";
import { getModalStyles } from "../modals/sharedStyles";
import type { SettingsState } from "../types/index";
import { offBrowserWindowModalClosed, offBrowserWindowModalMessage, onBrowserWindowModalClosed, onBrowserWindowModalMessage, showBrowserWindowModal } from "./browserWindowModals";
import { loadMarketplace } from "./marketplaceManagement";
import { setDefaultNotificationDuration } from "./notifications";
import {
    applyPreviewFeaturesVisibility,
    collectPreviewFeatureFlagsFromSettingsPanel,
    getPreviewFeatureCheckboxId,
    getPreviewFeatureDefinitions,
    normalizePreviewFeatureFlags,
} from "./previewFeatureManagement";
import { applyRendererSentryConsent } from "./sentryRuntime";
import { applyDebugMenuVisibility, applyTerminalFont, applyTheme } from "./themeManagement";
import { applyAppearanceSettings, openLocalPageAsTab, registerCloseGuard } from "./toolManagement";
import { loadSidebarTools } from "./toolsSidebarManagement";

// Track original settings to detect changes
let originalSettings: SettingsState = {};

function escapeHtml(value: string): string {
    return value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

function arePreviewFeatureFlagsEqual(left?: SettingsState["previewFeatures"], right?: SettingsState["previewFeatures"]): boolean {
    const normalizedLeft = buildPreviewFeatureFlags(left);
    const normalizedRight = buildPreviewFeatureFlags(right);
    return Object.keys(normalizedLeft).every((featureId) => normalizedLeft[featureId as keyof typeof normalizedLeft] === normalizedRight[featureId as keyof typeof normalizedRight]);
}

function renderPreviewFeatureSettingsRows(): string {
    return getPreviewFeatureDefinitions()
        .map((feature) => {
            const checkboxId = getPreviewFeatureCheckboxId(feature.id);
            return `
                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="${checkboxId}">${feature.label}</label>
                        <p class="settings-vscode-item-description">${feature.description}</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="${checkboxId}" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>
            `;
        })
        .join("");
}

function renderPreviewFeatureSettingsSection(): string {
    if (getPreviewFeatureDefinitions().length === 0) {
        return "";
    }

    return `
        <section id="settings-section-preview" class="settings-vscode-section">
            <h2 class="settings-vscode-section-title">Preview Features</h2>
            ${renderPreviewFeatureSettingsRows()}
        </section>
    `;
}

function renderSentryTelemetrySettingsRow(): string {
    return `
        <div class="settings-vscode-item">
            <div class="settings-vscode-item-info">
                <label class="settings-vscode-item-label" for="sidebar-sentry-telemetry-consent-select">Sentry Log Collection</label>
                <p class="settings-vscode-item-description">Choose whether ToolBox may send your install ID, installed version, OS, CPU architecture, and warning/error logs to Sentry. No historical data is backfilled.</p>
            </div>
            <div class="settings-vscode-item-control">
                <select id="sidebar-sentry-telemetry-consent-select" class="fluent-select settings-vscode-select">
                    <option value="">Not decided (show prompt again)</option>
                    <option value="yes">Yes</option>
                    <option value="no">No</option>
                </select>
            </div>
        </div>
    `;
}

function renderMarketplaceSourceRow(source: Partial<MarketplaceSource> & { id: string }): string {
    const auth = source.auth;
    const showAuthFields = isEntraAuthCapableMarketplaceUrl(source.url || "");
    return `
                <div class="settings-vscode-marketplace-source-row" data-source-id="${escapeHtml(source.id)}">
                    <div class="settings-vscode-marketplace-source-fields">
                        <input type="text" class="fluent-input settings-vscode-input settings-vscode-marketplace-source-label-input" data-field="label" value="${escapeHtml(source.label || "")}" placeholder="Display name" />
                        <input type="text" class="fluent-input settings-vscode-input settings-vscode-marketplace-source-url-input" data-field="url" value="${escapeHtml(source.url || "")}" placeholder="https://.../registry.json" />
                    </div>
                    <div class="settings-vscode-marketplace-source-fields settings-vscode-marketplace-source-auth-fields"${showAuthFields ? "" : ' style="display: none;"'}>
                        <label class="settings-vscode-checkbox-label" title="Authenticate requests to this source with Microsoft Entra ID (for storage that disallows anonymous access)">
                            <input type="checkbox" class="settings-vscode-checkbox" data-field="authEnabled" ${auth ? "checked" : ""} />
                            <span>Entra sign-in</span>
                        </label>
                        <span class="settings-vscode-marketplace-source-auth-inputs"${auth ? "" : ' style="display: none;"'}>
                            <input type="text" class="fluent-input settings-vscode-input" data-field="authClientId" value="${escapeHtml(auth?.clientId || "")}" placeholder="Entra application (client) ID" />
                            <input type="text" class="fluent-input settings-vscode-input" data-field="authTenantId" value="${escapeHtml(auth?.tenantId || "")}" placeholder="Tenant ID (optional)" />
                        </span>
                    </div>
                    <div class="settings-vscode-marketplace-source-actions">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" class="settings-vscode-checkbox" data-field="enabled" ${source.enabled ? "checked" : ""} />
                            <span>Enabled</span>
                        </label>
                        <button type="button" class="fluent-button fluent-button-secondary" data-action="remove-marketplace-source">Remove</button>
                    </div>
                </div>
            `;
}

function renderMarketplaceSourcesList(sources: MarketplaceSource[]): string {
    const privateSources = sources.filter((source) => source.type !== "builtin");
    if (privateSources.length === 0) {
        return `
            <div class="settings-vscode-item-description" style="margin-top: 8px;">
                No private marketplace sources configured yet.
            </div>
        `;
    }

    return privateSources.map((source) => renderMarketplaceSourceRow({ ...source, id: source.id || `marketplace-${Math.random().toString(36).slice(2, 9)}` })).join("");
}

function collectMarketplaceSourcesFromSettingsPanel(): MarketplaceSource[] {
    const builtInCheckbox = document.getElementById("sidebar-marketplace-builtin-check") as HTMLInputElement | null;
    const listContainer = document.getElementById("marketplace-sources-list") as HTMLElement | null;
    const builtInTemplate = originalSettings.marketplaceSources?.find((source) => source.id === "builtin-pptb") ?? {
        id: "builtin-pptb",
        type: "builtin" as const,
        label: "Power Platform ToolBox marketplace",
        url: "",
        enabled: true,
        description: "Built-in public marketplace",
    };

    const sources: MarketplaceSource[] = [
        {
            ...builtInTemplate,
            id: "builtin-pptb",
            type: "builtin",
            enabled: builtInCheckbox?.checked ?? builtInTemplate.enabled ?? true,
        },
    ];

    if (!listContainer) {
        return sources;
    }

    const sourceRows = Array.from(listContainer.querySelectorAll<HTMLElement>(".settings-vscode-marketplace-source-row"));
    sourceRows.forEach((row) => {
        const label = (row.querySelector<HTMLInputElement>("[data-field='label']")?.value || "").trim();
        const url = (row.querySelector<HTMLInputElement>("[data-field='url']")?.value || "").trim();
        const enabled = row.querySelector<HTMLInputElement>("[data-field='enabled']")?.checked ?? false;
        const authEnabled = row.querySelector<HTMLInputElement>("[data-field='authEnabled']")?.checked ?? false;
        const authClientId = (row.querySelector<HTMLInputElement>("[data-field='authClientId']")?.value || "").trim();
        const authTenantId = (row.querySelector<HTMLInputElement>("[data-field='authTenantId']")?.value || "").trim();
        const sourceId = row.getAttribute("data-source-id") || `marketplace-${sources.length + 1}`;

        if (!label && !url) {
            return;
        }

        sources.push({
            id: sourceId,
            type: "private",
            label,
            url,
            enabled,
            ...(authEnabled && authClientId && isEntraAuthCapableMarketplaceUrl(url)
                ? { auth: { type: "entra" as const, clientId: authClientId, ...(authTenantId ? { tenantId: authTenantId } : {}) } }
                : {}),
        });
    });

    return sources;
}

function renderNuGetFeedRow(feed: Partial<NuGetFeed> & { id: string }): string {
    const auth = feed.auth;
    const authType = auth?.type ?? "none";
    const hasStoredSecret = auth?.type === "basic" && !!auth.encryptedPassword;
    return `
                <div class="settings-vscode-marketplace-source-row settings-vscode-nuget-feed-row" data-feed-id="${escapeHtml(feed.id)}" data-encrypted-password="${escapeHtml(auth?.type === "basic" ? (auth.encryptedPassword ?? "") : "")}">
                    <div class="settings-vscode-marketplace-source-fields">
                        <input type="text" class="fluent-input settings-vscode-input settings-vscode-marketplace-source-url-input" data-field="url" value="${escapeHtml(feed.url || "")}" placeholder="https://pkgs.dev.azure.com/.../nuget/v3/index.json" />
                        <select class="fluent-input settings-vscode-input" data-field="authType" aria-label="Feed authentication">
                            <option value="none" ${authType === "none" ? "selected" : ""}>No authentication</option>
                            <option value="entra" ${authType === "entra" ? "selected" : ""}>Microsoft Entra ID</option>
                            <option value="basic" ${authType === "basic" ? "selected" : ""}>Username + token (Basic)</option>
                        </select>
                    </div>
                    <div class="settings-vscode-marketplace-source-fields settings-vscode-nuget-feed-auth-fields" data-auth-fields="entra"${authType === "entra" ? "" : ' style="display: none;"'}>
                        <input type="text" class="fluent-input settings-vscode-input" data-field="authClientId" value="${escapeHtml(auth?.type === "entra" ? auth.clientId : "")}" placeholder="Entra application (client) ID" />
                        <input type="text" class="fluent-input settings-vscode-input" data-field="authTenantId" value="${escapeHtml(auth?.type === "entra" ? (auth.tenantId ?? "") : "")}" placeholder="Tenant ID (optional)" />
                    </div>
                    <div class="settings-vscode-marketplace-source-fields settings-vscode-nuget-feed-auth-fields" data-auth-fields="basic"${authType === "basic" ? "" : ' style="display: none;"'}>
                        <input type="text" class="fluent-input settings-vscode-input" data-field="authUsername" value="${escapeHtml(auth?.type === "basic" ? (auth.username ?? "") : "")}" placeholder="Username (optional)" />
                        <input type="password" class="fluent-input settings-vscode-input" data-field="authPassword" placeholder="${hasStoredSecret ? "Leave blank to keep the saved token" : "Personal access token"}" autocomplete="off" />
                    </div>
                    <div class="settings-vscode-marketplace-source-actions">
                        <button type="button" class="fluent-button fluent-button-secondary" data-action="remove-nuget-feed">Remove</button>
                    </div>
                </div>
            `;
}

function renderNuGetFeedsList(feeds: NuGetFeed[]): string {
    if (feeds.length === 0) {
        return `
            <div class="settings-vscode-item-description" style="margin-top: 8px;">
                No NuGet feeds registered yet.
            </div>
        `;
    }
    return feeds.map((feed) => renderNuGetFeedRow(feed)).join("");
}

function collectNuGetFeedsFromSettingsPanel(): NuGetFeed[] {
    const listContainer = document.getElementById("nuget-feeds-list") as HTMLElement | null;
    const feeds: NuGetFeed[] = [];
    if (!listContainer) {
        return originalSettings.nugetFeeds ?? [];
    }

    listContainer.querySelectorAll<HTMLElement>(".settings-vscode-nuget-feed-row").forEach((row) => {
        const url = (row.querySelector<HTMLInputElement>("[data-field='url']")?.value || "").trim();
        if (!url) return;
        const id = row.getAttribute("data-feed-id") || `nuget-feed-${feeds.length + 1}`;
        const authType = row.querySelector<HTMLSelectElement>("[data-field='authType']")?.value ?? "none";
        let auth: NuGetFeed["auth"];
        if (authType === "entra") {
            const clientId = (row.querySelector<HTMLInputElement>("[data-field='authClientId']")?.value || "").trim();
            const tenantId = (row.querySelector<HTMLInputElement>("[data-field='authTenantId']")?.value || "").trim();
            if (clientId) auth = { type: "entra", clientId, ...(tenantId ? { tenantId } : {}) };
        } else if (authType === "basic") {
            const username = (row.querySelector<HTMLInputElement>("[data-field='authUsername']")?.value || "").trim();
            const password = row.querySelector<HTMLInputElement>("[data-field='authPassword']")?.value || "";
            const encryptedPassword = row.getAttribute("data-encrypted-password") || "";
            // A typed token replaces the stored one; otherwise the stored encrypted token is kept.
            if (password || encryptedPassword) auth = { type: "basic", ...(username ? { username } : {}), ...(password ? { password } : { encryptedPassword }) };
        }
        feeds.push({ id, url, ...(auth ? { auth } : {}) });
    });

    return feeds;
}

function normalizeProxyMode(value: string | undefined): ProxySettings["mode"] {
    if (value === "manual" || value === "none") {
        return value;
    }
    return "auto";
}

function parseNoProxyList(value: string): string[] {
    return value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
}

function formatNoProxyList(entries?: string[]): string {
    if (!Array.isArray(entries) || entries.length === 0) {
        return "";
    }
    return entries.join(", ");
}

function collectProxySettingsFromPanel(): ProxySettings {
    const modeSelect = document.getElementById("sidebar-proxy-mode-select") as HTMLSelectElement | null;
    const manualProxyInput = document.getElementById("sidebar-proxy-manual-url-input") as HTMLInputElement | null;
    const noProxyInput = document.getElementById("sidebar-proxy-no-proxy-input") as HTMLInputElement | null;
    const caBundlePathInput = document.getElementById("sidebar-proxy-ca-bundle-path-input") as HTMLInputElement | null;

    return {
        mode: normalizeProxyMode(modeSelect?.value),
        manualProxyUrl: (manualProxyInput?.value || "").trim(),
        noProxyList: parseNoProxyList(noProxyInput?.value || ""),
        caBundlePath: (caBundlePathInput?.value || "").trim(),
    };
}

function areProxySettingsEqual(left?: ProxySettings, right?: ProxySettings): boolean {
    const normalizedLeft = {
        mode: normalizeProxyMode(left?.mode),
        manualProxyUrl: (left?.manualProxyUrl || "").trim(),
        noProxyList: Array.isArray(left?.noProxyList) ? left.noProxyList.map((entry) => entry.trim()).filter((entry) => entry.length > 0) : [],
        caBundlePath: (left?.caBundlePath || "").trim(),
    };
    const normalizedRight = {
        mode: normalizeProxyMode(right?.mode),
        manualProxyUrl: (right?.manualProxyUrl || "").trim(),
        noProxyList: Array.isArray(right?.noProxyList) ? right.noProxyList.map((entry) => entry.trim()).filter((entry) => entry.length > 0) : [],
        caBundlePath: (right?.caBundlePath || "").trim(),
    };

    return JSON.stringify(normalizedLeft) === JSON.stringify(normalizedRight);
}

function updateProxyModeUi(): void {
    const modeSelect = document.getElementById("sidebar-proxy-mode-select") as HTMLSelectElement | null;
    const manualSettings = document.getElementById("sidebar-proxy-manual-settings") as HTMLElement | null;
    if (!modeSelect || !manualSettings) {
        return;
    }

    manualSettings.style.display = modeSelect.value === "manual" ? "block" : "none";
}

function shouldPromptRestartForMarketplaceSourceChanges(previousSources: MarketplaceSource[], nextSources: MarketplaceSource[]): boolean {
    const previousBuiltInEnabled = previousSources.find((source) => source.id === "builtin-pptb")?.enabled ?? true;
    const nextBuiltInEnabled = nextSources.find((source) => source.id === "builtin-pptb")?.enabled ?? true;

    const builtInChanged = previousBuiltInEnabled !== nextBuiltInEnabled;

    const normalizePrivateSources = (sources: MarketplaceSource[]) =>
        sources
            .filter((source) => source.type === "private")
            .map((source) => ({
                id: source.id,
                label: source.label,
                url: source.url,
                enabled: source.enabled,
                auth: source.auth ?? null,
            }))
            .sort((left, right) => left.id.localeCompare(right.id));

    const privateSourcesChanged = JSON.stringify(normalizePrivateSources(previousSources)) !== JSON.stringify(normalizePrivateSources(nextSources));

    return builtInChanged || privateSourcesChanged;
}

async function promptRestartForMarketplaceSourceChanges(): Promise<boolean> {
    const modalId = "marketplace-source-restart-required";
    const restartChannel = "settings:marketplace-restart-now";
    const laterChannel = "settings:marketplace-restart-later";
    const isDarkTheme = document.body.classList.contains("dark-theme");
    const styles = `${getModalStyles(isDarkTheme)}
<style>
    .restart-required-hero {
        border: 1px solid ${isDarkTheme ? "rgba(0, 180, 216, 0.35)" : "rgba(14, 99, 156, 0.25)"};
        background: ${isDarkTheme ? "linear-gradient(135deg, rgba(0, 180, 216, 0.15) 0%, rgba(106, 0, 255, 0.18) 100%)" : "linear-gradient(135deg, rgba(14, 99, 156, 0.08) 0%, rgba(106, 0, 255, 0.1) 100%)"};
        border-radius: 10px;
        padding: 12px 14px;
        margin-bottom: 12px;
    }

    .restart-required-hero-title {
        margin: 0 0 4px;
        font-size: 14px;
        font-weight: 600;
    }

    .restart-required-hero-text {
        margin: 0;
        font-size: 13px;
        line-height: 1.4;
        color: ${isDarkTheme ? "rgba(255,255,255,0.88)" : "rgba(31,31,31,0.88)"};
    }

    .restart-required-note {
        margin: 0;
        font-size: 13px;
        line-height: 1.45;
        color: ${isDarkTheme ? "rgba(255,255,255,0.75)" : "rgba(31,31,31,0.72)"};
    }
</style>`;
    const body = `
<div class="modal-panel">
    <div class="modal-header">
        <div>
            <p class="modal-eyebrow">Marketplace</p>
            <h3>Restart Required</h3>
        </div>
        <button class="icon-button" id="marketplace-restart-close-btn" aria-label="Close">×</button>
    </div>
    <div class="modal-body">
        <div class="restart-required-hero">
            <p class="restart-required-hero-title">Marketplace source changes were saved</p>
            <p class="restart-required-hero-text">Restart Power Platform ToolBox to apply marketplace source updates.</p>
        </div>
        <p class="restart-required-note">Marketplace source was changed. These changes take effect after restarting the app.</p>
    </div>
    <div class="modal-footer">
        <button type="button" id="marketplace-restart-later-btn" class="fluent-button fluent-button-secondary">Later</button>
        <button type="button" id="marketplace-restart-now-btn" class="fluent-button fluent-button-primary">Restart Now</button>
    </div>
</div>`;
    const script = `
<script>
(() => {
    const bridge = window.modalBridge;
    if (!bridge) return;

    const restartNow = () => bridge.send(${JSON.stringify(restartChannel)});
    const restartLater = () => bridge.send(${JSON.stringify(laterChannel)});

    document.getElementById("marketplace-restart-now-btn")?.addEventListener("click", restartNow);
    document.getElementById("marketplace-restart-later-btn")?.addEventListener("click", restartLater);
    document.getElementById("marketplace-restart-close-btn")?.addEventListener("click", restartLater);
})();
</script>`;

    const html = `${styles}\n${body}\n${script}`;

    return await new Promise<boolean>((resolve) => {
        let shouldRestart = false;

        const onMessage = (payload: { channel: string }) => {
            if (payload?.channel === restartChannel) {
                shouldRestart = true;
                void window.toolboxAPI.utils.closeModalWindow();
                return;
            }

            if (payload?.channel === laterChannel) {
                shouldRestart = false;
                void window.toolboxAPI.utils.closeModalWindow();
            }
        };

        const onClosed = () => {
            offBrowserWindowModalMessage(onMessage);
            offBrowserWindowModalClosed(onClosed);
            resolve(shouldRestart);
        };

        onBrowserWindowModalMessage(onMessage);
        onBrowserWindowModalClosed(onClosed);

        showBrowserWindowModal({
            id: modalId,
            html,
            width: 520,
            height: 320,
        }).catch((error) => {
            offBrowserWindowModalMessage(onMessage);
            offBrowserWindowModalClosed(onClosed);
            logError(error instanceof Error ? error : new Error(String(error)));
            resolve(false);
        });
    });
}

/**
 * Load settings into the settings UI panel
 */
export async function loadSettings(): Promise<void> {
    const themeSelect = document.getElementById("sidebar-theme-select") as any; // Fluent UI select element
    const autoUpdateCheck = document.getElementById("sidebar-auto-update-check") as any; // Fluent UI checkbox element
    const showDebugMenuCheck = document.getElementById("sidebar-show-debug-menu-check") as any; // Fluent UI checkbox element
    const deprecatedToolsSelect = document.getElementById("sidebar-deprecated-tools-select") as any; // Fluent UI select element
    const toolDisplayModeSelect = document.getElementById("sidebar-tool-display-mode-select") as any; // Fluent UI select element
    const terminalFontSelect = document.getElementById("sidebar-terminal-font-select") as any; // Fluent UI select element
    const customFontInput = document.getElementById("sidebar-terminal-font-custom") as HTMLInputElement;
    const customFontContainer = document.getElementById("custom-font-input-container");
    const notificationDurationSelect = document.getElementById("sidebar-notification-duration-select") as HTMLSelectElement | null;
    const restoreSessionCheck = document.getElementById("sidebar-restore-session-check") as HTMLInputElement | null;
    const enableConnectionDoubleClickConnectCheck = document.getElementById("sidebar-enable-connection-double-click-check") as HTMLInputElement | null;
    const showCategoryColorCheck = document.getElementById("sidebar-show-category-color-check") as HTMLInputElement | null;
    const showEnvironmentColorCheck = document.getElementById("sidebar-show-environment-color-check") as HTMLInputElement | null;
    const categoryColorThicknessInput = document.getElementById("sidebar-category-color-thickness") as HTMLInputElement | null;
    const environmentColorThicknessInput = document.getElementById("sidebar-environment-color-thickness") as HTMLInputElement | null;
    const proxyModeSelect = document.getElementById("sidebar-proxy-mode-select") as HTMLSelectElement | null;
    const proxyManualUrlInput = document.getElementById("sidebar-proxy-manual-url-input") as HTMLInputElement | null;
    const proxyNoProxyInput = document.getElementById("sidebar-proxy-no-proxy-input") as HTMLInputElement | null;
    const proxyCaBundlePathInput = document.getElementById("sidebar-proxy-ca-bundle-path-input") as HTMLInputElement | null;
    const sentryTelemetryConsentSelect = document.getElementById("sidebar-sentry-telemetry-consent-select") as HTMLSelectElement | null;
    const marketplaceBuiltinCheck = document.getElementById("sidebar-marketplace-builtin-check") as HTMLInputElement | null;
    const marketplaceSourcesList = document.getElementById("marketplace-sources-list") as HTMLElement | null;

    if (themeSelect && autoUpdateCheck && showDebugMenuCheck && deprecatedToolsSelect && toolDisplayModeSelect && terminalFontSelect) {
        const settings = await window.toolboxAPI.getUserSettings();
        const previewFeatures = normalizePreviewFeatureFlags(settings);
        const sentryTelemetryConsent = normalizeTelemetryConsent(settings.sentryTelemetryConsent);
        const proxySettings: ProxySettings = {
            mode: normalizeProxyMode(settings.proxy?.mode),
            manualProxyUrl: settings.proxy?.manualProxyUrl || "",
            noProxyList: settings.proxy?.noProxyList || [],
            caBundlePath: settings.proxy?.caBundlePath || "",
        };

        // Store original settings for change detection
        originalSettings = {
            theme: settings.theme,
            autoUpdate: settings.autoUpdate,
            showDebugMenu: settings.showDebugMenu ?? false,
            deprecatedToolsVisibility: settings.deprecatedToolsVisibility ?? "hide-all",
            toolDisplayMode: settings.toolDisplayMode ?? "standard",
            terminalFont: settings.terminalFont || DEFAULT_TERMINAL_FONT,
            notificationDuration: settings.notificationDuration ?? DEFAULT_NOTIFICATION_DURATION,
            restoreSessionOnStartup: settings.restoreSessionOnStartup ?? true,
            enableConnectionDoubleClickConnect: settings.enableConnectionDoubleClickConnect ?? false,
            showCategoryColor: settings.showCategoryColor ?? DEFAULT_SHOW_CATEGORY_COLOR,
            showEnvironmentColor: settings.showEnvironmentColor ?? DEFAULT_SHOW_ENVIRONMENT_COLOR,
            categoryColorThickness: settings.categoryColorThickness ?? DEFAULT_CATEGORY_COLOR_THICKNESS,
            environmentColorThickness: settings.environmentColorThickness ?? DEFAULT_ENVIRONMENT_COLOR_THICKNESS,
            enablePreviewFeatures: Object.values(previewFeatures).some((enabled) => enabled === true),
            previewFeatures,
            marketplaceSources: settings.marketplaceSources ?? [],
            nugetFeeds: settings.nugetFeeds ?? [],
            sentryTelemetryConsent,
            proxy: proxySettings,
        };

        themeSelect.value = settings.theme;
        autoUpdateCheck.checked = settings.autoUpdate;
        showDebugMenuCheck.checked = settings.showDebugMenu ?? false;
        deprecatedToolsSelect.value = settings.deprecatedToolsVisibility ?? "hide-all";
        toolDisplayModeSelect.value = settings.toolDisplayMode ?? "standard";

        if (notificationDurationSelect) {
            notificationDurationSelect.value = String(settings.notificationDuration ?? DEFAULT_NOTIFICATION_DURATION);
        }

        if (restoreSessionCheck) {
            restoreSessionCheck.checked = settings.restoreSessionOnStartup ?? true;
        }
        if (enableConnectionDoubleClickConnectCheck) {
            enableConnectionDoubleClickConnectCheck.checked = settings.enableConnectionDoubleClickConnect ?? false;
        }
        if (showCategoryColorCheck) {
            showCategoryColorCheck.checked = settings.showCategoryColor ?? DEFAULT_SHOW_CATEGORY_COLOR;
        }
        if (showEnvironmentColorCheck) {
            showEnvironmentColorCheck.checked = settings.showEnvironmentColor ?? DEFAULT_SHOW_ENVIRONMENT_COLOR;
        }
        if (categoryColorThicknessInput) {
            categoryColorThicknessInput.value = String(settings.categoryColorThickness ?? DEFAULT_CATEGORY_COLOR_THICKNESS);
            categoryColorThicknessInput.disabled = !(showCategoryColorCheck?.checked ?? DEFAULT_SHOW_CATEGORY_COLOR);
        }
        if (environmentColorThicknessInput) {
            environmentColorThicknessInput.value = String(settings.environmentColorThickness ?? DEFAULT_ENVIRONMENT_COLOR_THICKNESS);
            environmentColorThicknessInput.disabled = !(showEnvironmentColorCheck?.checked ?? DEFAULT_SHOW_ENVIRONMENT_COLOR);
        }
        if (marketplaceBuiltinCheck) {
            const builtInSource = (settings.marketplaceSources ?? []).find((source) => source.id === "builtin-pptb");
            marketplaceBuiltinCheck.checked = builtInSource?.enabled ?? true;
        }
        if (marketplaceSourcesList) {
            marketplaceSourcesList.innerHTML = renderMarketplaceSourcesList(settings.marketplaceSources ?? []);
        }
        const nugetFeedsList = document.getElementById("nuget-feeds-list") as HTMLElement | null;
        if (nugetFeedsList) {
            nugetFeedsList.innerHTML = renderNuGetFeedsList(settings.nugetFeeds ?? []);
        }
        if (sentryTelemetryConsentSelect) {
            sentryTelemetryConsentSelect.value = sentryTelemetryConsent ?? "";
        }
        if (proxyModeSelect) {
            proxyModeSelect.value = proxySettings.mode;
        }
        if (proxyManualUrlInput) {
            proxyManualUrlInput.value = proxySettings.manualProxyUrl || "";
        }
        if (proxyNoProxyInput) {
            proxyNoProxyInput.value = formatNoProxyList(proxySettings.noProxyList);
        }
        if (proxyCaBundlePathInput) {
            proxyCaBundlePathInput.value = proxySettings.caBundlePath || "";
        }
        updateProxyModeUi();
        getPreviewFeatureDefinitions().forEach((feature) => {
            const checkbox = document.getElementById(getPreviewFeatureCheckboxId(feature.id)) as HTMLInputElement | null;
            if (checkbox) {
                checkbox.checked = previewFeatures[feature.id] === true;
            }
        });

        const terminalFont = settings.terminalFont || DEFAULT_TERMINAL_FONT;

        // Check if the font is a predefined option
        const options = Array.from(terminalFontSelect.options) as HTMLOptionElement[];
        const matchingOption = options.find((opt) => opt.value === terminalFont);

        if (matchingOption) {
            terminalFontSelect.value = terminalFont;
            if (customFontContainer) {
                customFontContainer.style.display = "none";
            }
        } else {
            // Custom font - set dropdown to "custom" and populate input
            terminalFontSelect.value = "custom";
            if (customFontInput) {
                customFontInput.value = terminalFont;
            }
            if (customFontContainer) {
                customFontContainer.style.display = "block";
            }
        }

        // Apply current terminal font
        applyTerminalFont(terminalFont);
    }
}

/**
 * Save settings from the settings UI panel
 */
export async function saveSettings(): Promise<void> {
    const themeSelect = document.getElementById("sidebar-theme-select") as any; // Fluent UI select element
    const autoUpdateCheck = document.getElementById("sidebar-auto-update-check") as any; // Fluent UI checkbox element
    const showDebugMenuCheck = document.getElementById("sidebar-show-debug-menu-check") as any; // Fluent UI checkbox element
    const deprecatedToolsSelect = document.getElementById("sidebar-deprecated-tools-select") as any; // Fluent UI select element
    const toolDisplayModeSelect = document.getElementById("sidebar-tool-display-mode-select") as any; // Fluent UI select element
    const terminalFontSelect = document.getElementById("sidebar-terminal-font-select") as any; // Fluent UI select element
    const customFontInput = document.getElementById("sidebar-terminal-font-custom") as HTMLInputElement;
    const notificationDurationSelect = document.getElementById("sidebar-notification-duration-select") as HTMLSelectElement | null;
    const restoreSessionCheck = document.getElementById("sidebar-restore-session-check") as HTMLInputElement | null;
    const enableConnectionDoubleClickConnectCheck = document.getElementById("sidebar-enable-connection-double-click-check") as HTMLInputElement | null;
    const showCategoryColorCheck = document.getElementById("sidebar-show-category-color-check") as HTMLInputElement | null;
    const showEnvironmentColorCheck = document.getElementById("sidebar-show-environment-color-check") as HTMLInputElement | null;
    const categoryColorThicknessInput = document.getElementById("sidebar-category-color-thickness") as HTMLInputElement | null;
    const environmentColorThicknessInput = document.getElementById("sidebar-environment-color-thickness") as HTMLInputElement | null;
    const sentryTelemetryConsentSelect = document.getElementById("sidebar-sentry-telemetry-consent-select") as HTMLSelectElement | null;

    if (!themeSelect || !autoUpdateCheck || !showDebugMenuCheck || !deprecatedToolsSelect || !toolDisplayModeSelect || !terminalFontSelect) return;

    for (const [input, label] of [
        [categoryColorThicknessInput, "Category Color Thickness"],
        [environmentColorThicknessInput, "Environment Color Thickness"],
    ] as const) {
        if (input && !isValidColorBorderThickness(input.valueAsNumber)) {
            input.reportValidity();
            await window.toolboxAPI.utils.showNotification({
                title: "Invalid Color Thickness",
                body: `${label} must be a whole number between ${MIN_COLOR_BORDER_THICKNESS} and ${MAX_COLOR_BORDER_THICKNESS} pixels.`,
                type: "error",
            });
            return;
        }
    }

    let terminalFont = terminalFontSelect.value;

    // If custom option is selected, use the custom input value
    if (terminalFont === "custom" && customFontInput) {
        terminalFont = customFontInput.value.trim() || DEFAULT_TERMINAL_FONT;
    }

    const notificationDuration = notificationDurationSelect ? Number(notificationDurationSelect.value) : DEFAULT_NOTIFICATION_DURATION;
    const showCategoryColor = showCategoryColorCheck ? showCategoryColorCheck.checked : DEFAULT_SHOW_CATEGORY_COLOR;
    const showEnvironmentColor = showEnvironmentColorCheck ? showEnvironmentColorCheck.checked : DEFAULT_SHOW_ENVIRONMENT_COLOR;
    const categoryColorThickness = categoryColorThicknessInput ? categoryColorThicknessInput.valueAsNumber : DEFAULT_CATEGORY_COLOR_THICKNESS;
    const environmentColorThickness = environmentColorThicknessInput ? environmentColorThicknessInput.valueAsNumber : DEFAULT_ENVIRONMENT_COLOR_THICKNESS;
    const previewFeatures = collectPreviewFeatureFlagsFromSettingsPanel();
    const enablePreviewFeatures = Object.values(previewFeatures).some((enabled) => enabled === true);
    const marketplaceSources = collectMarketplaceSourcesFromSettingsPanel();
    if (!validateUrls(marketplaceSources.filter(src => src.type === "private"), "Marketplace")) return;
    const nugetFeeds = collectNuGetFeedsFromSettingsPanel();
    if (!validateUrls(nugetFeeds, "NuGet Feed")) return;
    const sentryTelemetryConsent = normalizeTelemetryConsent(sentryTelemetryConsentSelect?.value);
    const proxy = collectProxySettingsFromPanel();

    const currentSettings = {
        theme: themeSelect.value,
        autoUpdate: autoUpdateCheck.checked,
        showDebugMenu: showDebugMenuCheck.checked,
        deprecatedToolsVisibility: deprecatedToolsSelect.value,
        toolDisplayMode: toolDisplayModeSelect.value,
        terminalFont: terminalFont,
        notificationDuration,
        restoreSessionOnStartup: restoreSessionCheck ? restoreSessionCheck.checked : true,
        enableConnectionDoubleClickConnect: enableConnectionDoubleClickConnectCheck ? enableConnectionDoubleClickConnectCheck.checked : false,
        showCategoryColor,
        showEnvironmentColor,
        categoryColorThickness,
        environmentColorThickness,
        enablePreviewFeatures,
        previewFeatures,
        marketplaceSources,
        nugetFeeds,
        sentryTelemetryConsent,
        proxy,
    };

    const requiresRestartForMarketplaceSources = shouldPromptRestartForMarketplaceSourceChanges(originalSettings.marketplaceSources ?? [], currentSettings.marketplaceSources);

    // Only include changed settings in the update
    const changedSettings: any = {};

    if (currentSettings.theme !== originalSettings.theme) {
        changedSettings.theme = currentSettings.theme;
    }
    if (currentSettings.autoUpdate !== originalSettings.autoUpdate) {
        changedSettings.autoUpdate = currentSettings.autoUpdate;
    }
    if (currentSettings.showDebugMenu !== originalSettings.showDebugMenu) {
        changedSettings.showDebugMenu = currentSettings.showDebugMenu;
    }
    if (currentSettings.deprecatedToolsVisibility !== originalSettings.deprecatedToolsVisibility) {
        changedSettings.deprecatedToolsVisibility = currentSettings.deprecatedToolsVisibility;
    }
    if (currentSettings.toolDisplayMode !== originalSettings.toolDisplayMode) {
        changedSettings.toolDisplayMode = currentSettings.toolDisplayMode;
    }
    if (currentSettings.terminalFont !== originalSettings.terminalFont) {
        changedSettings.terminalFont = currentSettings.terminalFont;
    }
    if (currentSettings.notificationDuration !== originalSettings.notificationDuration) {
        changedSettings.notificationDuration = currentSettings.notificationDuration;
    }
    if (currentSettings.restoreSessionOnStartup !== originalSettings.restoreSessionOnStartup) {
        changedSettings.restoreSessionOnStartup = currentSettings.restoreSessionOnStartup;
    }
    if (currentSettings.enableConnectionDoubleClickConnect !== (originalSettings.enableConnectionDoubleClickConnect ?? false)) {
        changedSettings.enableConnectionDoubleClickConnect = currentSettings.enableConnectionDoubleClickConnect;
    }
    if (currentSettings.showCategoryColor !== originalSettings.showCategoryColor) {
        changedSettings.showCategoryColor = currentSettings.showCategoryColor;
    }
    if (currentSettings.showEnvironmentColor !== originalSettings.showEnvironmentColor) {
        changedSettings.showEnvironmentColor = currentSettings.showEnvironmentColor;
    }
    if (currentSettings.categoryColorThickness !== originalSettings.categoryColorThickness) {
        changedSettings.categoryColorThickness = currentSettings.categoryColorThickness;
    }
    if (currentSettings.environmentColorThickness !== originalSettings.environmentColorThickness) {
        changedSettings.environmentColorThickness = currentSettings.environmentColorThickness;
    }
    if (currentSettings.enablePreviewFeatures !== (originalSettings.enablePreviewFeatures ?? false)) {
        changedSettings.enablePreviewFeatures = currentSettings.enablePreviewFeatures;
    }
    if (!arePreviewFeatureFlagsEqual(currentSettings.previewFeatures, originalSettings.previewFeatures ?? buildPreviewFeatureFlags())) {
        changedSettings.previewFeatures = currentSettings.previewFeatures;
    }
    if (JSON.stringify(currentSettings.marketplaceSources) !== JSON.stringify(originalSettings.marketplaceSources ?? [])) {
        changedSettings.marketplaceSources = currentSettings.marketplaceSources;
    }
    if (JSON.stringify(currentSettings.nugetFeeds) !== JSON.stringify(originalSettings.nugetFeeds ?? [])) {
        changedSettings.nugetFeeds = currentSettings.nugetFeeds;
    }
    if ((currentSettings.sentryTelemetryConsent ?? null) !== (originalSettings.sentryTelemetryConsent ?? null)) {
        changedSettings.sentryTelemetryConsent = currentSettings.sentryTelemetryConsent;
    }
    if (!areProxySettingsEqual(currentSettings.proxy, originalSettings.proxy)) {
        changedSettings.proxy = currentSettings.proxy;
    }

    // Only save and emit event if something changed
    if (Object.keys(changedSettings).length > 0) {
        await window.toolboxAPI.updateUserSettings(changedSettings);

        // Apply all current settings visually (even if not all changed)
        applyTheme(currentSettings.theme);
        applyTerminalFont(currentSettings.terminalFont);
        applyDebugMenuVisibility(currentSettings.showDebugMenu);
        applyPreviewFeaturesVisibility(currentSettings.previewFeatures);
        setDefaultNotificationDuration(currentSettings.notificationDuration);
        applyAppearanceSettings(currentSettings.showCategoryColor, currentSettings.showEnvironmentColor, currentSettings.categoryColorThickness, currentSettings.environmentColorThickness);
        const telemetrySettings = await window.toolboxAPI.getUserSettings();
        await applyRendererSentryConsent(currentSettings.sentryTelemetryConsent ?? null, telemetrySettings.installId ?? telemetrySettings.machineId);

        // Reload tools list if deprecated tools visibility changed
        if (changedSettings.deprecatedToolsVisibility !== undefined) {
            await loadSidebarTools();
            await loadMarketplace();
        }

        // Reload tools list if display mode changed
        if (changedSettings.toolDisplayMode !== undefined) {
            await loadSidebarTools();
            await loadMarketplace();
        }

        // Update original settings to reflect new state
        originalSettings = { ...currentSettings };

        await window.toolboxAPI.utils.showNotification({
            title: "Settings Saved",
            body: "Your settings have been saved.",
            type: "success",
        });

        if (changedSettings.marketplaceSources !== undefined && requiresRestartForMarketplaceSources) {
            const shouldRestart = await promptRestartForMarketplaceSourceChanges();
            if (shouldRestart) {
                await window.toolboxAPI.utils.restartApp();
            }
        }
    }
    // If no changes, do nothing (no notification shown)
}

function validateUrls(sources: { url: string }[], name: string): boolean {
    for (const source of sources) {
        let validUrl = false;
        try {
            const url = new URL(source.url || "");
            validUrl = url.protocol === "http:" || url.protocol === "https:";
        } catch {
            // Invalid or missing URL.
        }

        if (!validUrl) {
            window.toolboxAPI.utils.showNotification({
                title: `Invalid ${name} URL`,
                body: `Enter a valid HTTP or HTTPS URL for each ${name}.`,
                type: "error",
            });
            return false;
        }
    }
    return true;
}

/**
 * Get original settings
 */
export function getOriginalSettings(): SettingsState {
    return originalSettings;
}

/**
 * Check whether the settings UI currently differs from the last saved state.
 * Returns true if there are unsaved changes.
 */
function hasUnsavedChanges(): boolean {
    const themeSelect = document.getElementById("sidebar-theme-select") as any;
    const autoUpdateCheck = document.getElementById("sidebar-auto-update-check") as any;
    const showDebugMenuCheck = document.getElementById("sidebar-show-debug-menu-check") as any;
    const deprecatedToolsSelect = document.getElementById("sidebar-deprecated-tools-select") as any;
    const toolDisplayModeSelect = document.getElementById("sidebar-tool-display-mode-select") as any;
    const terminalFontSelect = document.getElementById("sidebar-terminal-font-select") as any;
    const customFontInput = document.getElementById("sidebar-terminal-font-custom") as HTMLInputElement | null;
    const notificationDurationSelect = document.getElementById("sidebar-notification-duration-select") as HTMLSelectElement | null;
    const sentryTelemetryConsentSelect = document.getElementById("sidebar-sentry-telemetry-consent-select") as HTMLSelectElement | null;
    const restoreSessionCheck = document.getElementById("sidebar-restore-session-check") as HTMLInputElement | null;
    const enableConnectionDoubleClickConnectCheck = document.getElementById("sidebar-enable-connection-double-click-check") as HTMLInputElement | null;
    const showCategoryColorCheck = document.getElementById("sidebar-show-category-color-check") as HTMLInputElement | null;
    const showEnvironmentColorCheck = document.getElementById("sidebar-show-environment-color-check") as HTMLInputElement | null;
    const categoryColorThicknessInput = document.getElementById("sidebar-category-color-thickness") as HTMLInputElement | null;
    const environmentColorThicknessInput = document.getElementById("sidebar-environment-color-thickness") as HTMLInputElement | null;
    const proxyModeSelect = document.getElementById("sidebar-proxy-mode-select") as HTMLSelectElement | null;
    const proxyManualUrlInput = document.getElementById("sidebar-proxy-manual-url-input") as HTMLInputElement | null;
    const proxyNoProxyInput = document.getElementById("sidebar-proxy-no-proxy-input") as HTMLInputElement | null;
    const proxyCaBundlePathInput = document.getElementById("sidebar-proxy-ca-bundle-path-input") as HTMLInputElement | null;

    // If the DOM elements aren't present the settings panel isn't rendered — no unsaved changes
    if (!themeSelect || !autoUpdateCheck || !showDebugMenuCheck || !deprecatedToolsSelect || !toolDisplayModeSelect || !terminalFontSelect) {
        return false;
    }

    let terminalFont = terminalFontSelect.value;
    if (terminalFont === "custom" && customFontInput) {
        terminalFont = customFontInput.value.trim() || DEFAULT_TERMINAL_FONT;
    }

    if (themeSelect.value !== originalSettings.theme) return true;
    if (autoUpdateCheck.checked !== originalSettings.autoUpdate) return true;
    if (showDebugMenuCheck.checked !== (originalSettings.showDebugMenu ?? false)) return true;
    if (deprecatedToolsSelect.value !== (originalSettings.deprecatedToolsVisibility ?? "hide-all")) return true;
    if (toolDisplayModeSelect.value !== (originalSettings.toolDisplayMode ?? "standard")) return true;
    if (terminalFont !== (originalSettings.terminalFont || DEFAULT_TERMINAL_FONT)) return true;
    if (notificationDurationSelect && Number(notificationDurationSelect.value) !== (originalSettings.notificationDuration ?? DEFAULT_NOTIFICATION_DURATION)) return true;
    if ((normalizeTelemetryConsent(sentryTelemetryConsentSelect?.value) ?? null) !== (originalSettings.sentryTelemetryConsent ?? null)) return true;
    if (restoreSessionCheck && restoreSessionCheck.checked !== (originalSettings.restoreSessionOnStartup ?? true)) return true;
    if (enableConnectionDoubleClickConnectCheck && enableConnectionDoubleClickConnectCheck.checked !== (originalSettings.enableConnectionDoubleClickConnect ?? false)) return true;
    if (showCategoryColorCheck && showCategoryColorCheck.checked !== (originalSettings.showCategoryColor ?? DEFAULT_SHOW_CATEGORY_COLOR)) return true;
    if (showEnvironmentColorCheck && showEnvironmentColorCheck.checked !== (originalSettings.showEnvironmentColor ?? DEFAULT_SHOW_ENVIRONMENT_COLOR)) return true;
    if (categoryColorThicknessInput) {
        const val = categoryColorThicknessInput.valueAsNumber;
        if (val !== (originalSettings.categoryColorThickness ?? DEFAULT_CATEGORY_COLOR_THICKNESS)) return true;
    }
    if (environmentColorThicknessInput) {
        const val = environmentColorThicknessInput.valueAsNumber;
        if (val !== (originalSettings.environmentColorThickness ?? DEFAULT_ENVIRONMENT_COLOR_THICKNESS)) return true;
    }

    const currentPreviewFeatures = collectPreviewFeatureFlagsFromSettingsPanel();
    if (!arePreviewFeatureFlagsEqual(currentPreviewFeatures, originalSettings.previewFeatures ?? buildPreviewFeatureFlags())) return true;

    const currentMarketplaceSources = collectMarketplaceSourcesFromSettingsPanel();
    if (JSON.stringify(currentMarketplaceSources) !== JSON.stringify(originalSettings.marketplaceSources ?? [])) return true;
    if (JSON.stringify(collectNuGetFeedsFromSettingsPanel()) !== JSON.stringify(originalSettings.nugetFeeds ?? [])) return true;

    if (proxyModeSelect || proxyManualUrlInput || proxyNoProxyInput || proxyCaBundlePathInput) {
        const currentProxy = collectProxySettingsFromPanel();
        if (!areProxySettingsEqual(currentProxy, originalSettings.proxy)) return true;
    }

    return false;
}

/**
 * Render settings UI into a container element (used for the settings tab)
 * Layout follows a VSCode-style two-column design: sticky nav on left, scrollable content on right.
 */
export function renderSettingsContent(panel: HTMLElement): void {
    panel.className = "settings-tab-container";
    panel.innerHTML = `
        <div class="settings-tab-content" id="settings-tab-scroll-area">

            <section id="settings-section-appearance" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Appearance</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-theme-select">Theme</label>
                        <p class="settings-vscode-item-description">Choose how ToolBox matches your OS or lock it to a specific look.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-theme-select" class="fluent-select settings-vscode-select">
                            <option value="system">System</option>
                            <option value="light">Light</option>
                            <option value="dark">Dark</option>
                        </select>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-show-category-color-check">Show Category Color</label>
                        <p class="settings-vscode-item-description">Display the connection's category color as a strip under the active tool tab.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-show-category-color-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-category-color-thickness">Category Color Thickness</label>
                        <p class="settings-vscode-item-description">Thickness in pixels of the category color border displayed under the tool tab (${MIN_COLOR_BORDER_THICKNESS}–${MAX_COLOR_BORDER_THICKNESS} px).</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <input type="number" id="sidebar-category-color-thickness" class="fluent-input settings-vscode-input settings-vscode-number-input" min="${MIN_COLOR_BORDER_THICKNESS}" max="${MAX_COLOR_BORDER_THICKNESS}" step="1" required value="${DEFAULT_CATEGORY_COLOR_THICKNESS}" />
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-show-environment-color-check">Show Environment Color</label>
                        <p class="settings-vscode-item-description">Display the connection's environment color as a border around the active tool panel.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-show-environment-color-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-environment-color-thickness">Environment Color Thickness</label>
                        <p class="settings-vscode-item-description">Thickness in pixels of the environment color border displayed around the tool panel (${MIN_COLOR_BORDER_THICKNESS}–${MAX_COLOR_BORDER_THICKNESS} px).</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <input type="number" id="sidebar-environment-color-thickness" class="fluent-input settings-vscode-input settings-vscode-number-input" min="${MIN_COLOR_BORDER_THICKNESS}" max="${MAX_COLOR_BORDER_THICKNESS}" step="1" required value="${DEFAULT_ENVIRONMENT_COLOR_THICKNESS}" />
                    </div>
                </div>
            </section>

            <section id="settings-section-behavior" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Behavior</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-show-debug-menu-check">Show Debug Menu</label>
                        <p class="settings-vscode-item-description">Expose the Debug activity to quickly test tools in development.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-show-debug-menu-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-restore-session-check">Restore Session on Startup</label>
                        <p class="settings-vscode-item-description">Automatically reopen the tools that were open when the app was last closed. If a saved connection is no longer valid, you will be prompted to select a new one.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-restore-session-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-enable-connection-double-click-check">Double-Click to Connect</label>
                        <p class="settings-vscode-item-description">Allow double-clicking a connection in selection modals to trigger Connect. Keep this off if double-click gestures are an accessibility concern.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-enable-connection-double-click-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-deprecated-tools-select">Deprecated Tools</label>
                        <p class="settings-vscode-item-description">Control when deprecated tools appear across the experience.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-deprecated-tools-select" class="fluent-select settings-vscode-select">
                            <option value="hide-all">Hide from All</option>
                            <option value="show-all">Show in All</option>
                            <option value="show-installed">Show in Installed Tools Only</option>
                            <option value="show-marketplace">Show in Marketplace Only</option>
                        </select>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-tool-display-mode-select">Tool Display Mode</label>
                        <p class="settings-vscode-item-description">Choose how tools are displayed in Installed Tools and Marketplace.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-tool-display-mode-select" class="fluent-select settings-vscode-select">
                            <option value="standard">Standard</option>
                            <option value="compact">Compact</option>
                        </select>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-notification-duration-select">Notification Duration</label>
                        <p class="settings-vscode-item-description">How long toast notifications stay visible before auto-dismissing.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-notification-duration-select" class="fluent-select settings-vscode-select">
                            <option value="3000">3 seconds</option>
                            <option value="5000">5 seconds (Default)</option>
                            <option value="8000">8 seconds</option>
                            <option value="10000">10 seconds</option>
                            <option value="15000">15 seconds</option>
                            <option value="0">Never (persistent)</option>
                        </select>
                    </div>
                </div>
            </section>

            <section id="settings-section-terminal" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Terminal</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-terminal-font-select">Terminal Font</label>
                        <p class="settings-vscode-item-description">
                            Pick a monospace font that keeps long log output readable.
                            Install fonts locally before selecting them.
                            <a href="#" id="font-help-link" class="settings-vscode-link">Need help installing fonts?</a>
                        </p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-terminal-font-select" class="fluent-select settings-vscode-select">
                            <option value="'Consolas', 'Monaco', 'Courier New', monospace">Consolas / Monaco (Default)</option>
                            <option value="'MesloLGS NF', 'MesloLGS Nerd Font', 'Menlo', 'DejaVu Sans Mono', 'Consolas', monospace">MesloLGS Nerd Font (Recommended)</option>
                            <option value="'FiraCode Nerd Font', 'FiraCode NF', 'Fira Code', 'Consolas', monospace">FiraCode Nerd Font</option>
                            <option value="'JetBrainsMono Nerd Font', 'JetBrainsMono NF', 'JetBrains Mono', 'Consolas', monospace">JetBrains Mono Nerd Font</option>
                            <option value="'CaskaydiaCove Nerd Font', 'CaskaydiaCove NF', 'Cascadia Code', 'Consolas', monospace">CaskaydiaCove Nerd Font (Cascadia)</option>
                            <option value="'Hack Nerd Font', 'Hack NF', 'Hack', 'Consolas', monospace">Hack Nerd Font</option>
                            <option value="'UbuntuMono Nerd Font', 'UbuntuMono NF', 'Ubuntu Mono', 'Consolas', monospace">Ubuntu Mono Nerd Font</option>
                            <option value="'SourceCodePro Nerd Font', 'SauceCodePro NF', 'Source Code Pro', 'Consolas', monospace">Source Code Pro Nerd Font</option>
                            <option value="'JetBrains Mono', 'Consolas', monospace">JetBrains Mono</option>
                            <option value="'Fira Code', 'Consolas', monospace">Fira Code</option>
                            <option value="'Cascadia Code', 'Consolas', monospace">Cascadia Code</option>
                            <option value="custom">Custom Font...</option>
                        </select>
                        <div id="custom-font-input-container" style="display: none; margin-top: 8px">
                            <input type="text" id="sidebar-terminal-font-custom" class="fluent-input settings-vscode-input" placeholder="e.g., 'My Font', monospace" />
                            <p class="settings-vscode-item-description" style="margin-top: 4px">Enter font family CSS value (e.g., 'Font Name', 'Fallback', monospace)</p>
                        </div>
                    </div>
                </div>
            </section>

            <section id="settings-section-network-proxy" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Network / Proxy</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-proxy-mode-select">Proxy Mode</label>
                        <p class="settings-vscode-item-description">Configure proxy usage for Node-side network operations in the main process.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <select id="sidebar-proxy-mode-select" class="fluent-select settings-vscode-select">
                            <option value="auto">Auto-detect system proxy</option>
                            <option value="manual">Manual proxy</option>
                            <option value="none">No proxy</option>
                        </select>
                    </div>
                </div>

                <div id="sidebar-proxy-manual-settings" style="display: none">
                    <div class="settings-vscode-item">
                        <div class="settings-vscode-item-info">
                            <label class="settings-vscode-item-label" for="sidebar-proxy-manual-url-input">Manual Proxy URL</label>
                            <p class="settings-vscode-item-description">Example: http://proxy.company.local:8080</p>
                        </div>
                        <div class="settings-vscode-item-control">
                            <input type="text" id="sidebar-proxy-manual-url-input" class="fluent-input settings-vscode-input" placeholder="http://host:port" />
                        </div>
                    </div>

                    <div class="settings-vscode-item">
                        <div class="settings-vscode-item-info">
                            <label class="settings-vscode-item-label" for="sidebar-proxy-no-proxy-input">No Proxy List</label>
                            <p class="settings-vscode-item-description">Comma-separated hostnames to bypass proxy (example: localhost,127.0.0.1,.internal).</p>
                        </div>
                        <div class="settings-vscode-item-control">
                            <input type="text" id="sidebar-proxy-no-proxy-input" class="fluent-input settings-vscode-input" placeholder="localhost,127.0.0.1,.internal" />
                        </div>
                    </div>

                    <div class="settings-vscode-item">
                        <div class="settings-vscode-item-info">
                            <label class="settings-vscode-item-label" for="sidebar-proxy-ca-bundle-path-input">Custom CA Bundle</label>
                            <p class="settings-vscode-item-description">Optional PEM bundle used by Node-side HTTPS calls when proxy interception certificates are required.</p>
                        </div>
                        <div class="settings-vscode-item-control">
                            <div style="display: flex; gap: 8px; align-items: center">
                                <input type="text" id="sidebar-proxy-ca-bundle-path-input" class="fluent-input settings-vscode-input" placeholder="/path/to/ca-bundle.pem" />
                                <button id="sidebar-proxy-ca-bundle-select-btn" type="button" class="fluent-button fluent-button-secondary settings-vscode-btn">Browse</button>
                            </div>
                        </div>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <span class="settings-vscode-item-label">Test Connection</span>
                        <p class="settings-vscode-item-description">Run a lightweight request using the currently configured proxy settings.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <button id="sidebar-proxy-test-btn" class="fluent-button fluent-button-secondary settings-vscode-btn">Test Connection</button>
                        <div id="sidebar-proxy-test-status" class="settings-vscode-item-description" style="display: none; margin-top: 6px"></div>
                    </div>
                </div>
            </section>

            <section id="settings-section-updates" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Updates</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-auto-update-check">Auto Update</label>
                        <p class="settings-vscode-item-description">Automatically check for and download new builds of Power Platform ToolBox.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-auto-update-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <span class="settings-vscode-item-label">Check for Updates</span>
                        <p class="settings-vscode-item-description">Manually trigger an update check for the latest version.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <button id="sidebar-check-for-updates-btn" class="fluent-button fluent-button-secondary settings-vscode-btn">
                            <span id="check-updates-btn-text">Check for Updates</span>
                        </button>
                        <div id="update-status-message" class="settings-vscode-item-description" style="display: none; margin-top: 6px"></div>
                    </div>
                </div>
            </section>

            <section id="settings-section-marketplace" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Marketplace</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <label class="settings-vscode-item-label" for="sidebar-marketplace-builtin-check">Built-in public marketplace</label>
                        <p class="settings-vscode-item-description">Enable the default ToolBox marketplace. It stays available when no private marketplace source is configured.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <label class="settings-vscode-checkbox-label">
                            <input type="checkbox" id="sidebar-marketplace-builtin-check" class="settings-vscode-checkbox" />
                            <span>Enable</span>
                        </label>
                    </div>
                </div>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <span class="settings-vscode-item-label">Private marketplace sources</span>
                        <p class="settings-vscode-item-description">Add one or more private registries to supplement or override the built-in marketplace.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <button id="sidebar-add-marketplace-source-btn" class="fluent-button fluent-button-secondary settings-vscode-btn">Add private source</button>
                    </div>
                </div>

                <div id="marketplace-sources-list"></div>
            </section>

            <section id="settings-section-nuget-feeds" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">NuGet Package Feeds</h2>

                <div class="settings-vscode-item">
                    <div class="settings-vscode-item-info">
                        <span class="settings-vscode-item-label">Registered feeds for .NET workers</span>
                        <p class="settings-vscode-item-description">Tools can declare .NET workers sourced from a custom NuGet feed (e.g. a private Azure DevOps Artifacts feed). Register the feed's v3 index.json URL here, with credentials if required, before such workers can be prepared.</p>
                    </div>
                    <div class="settings-vscode-item-control">
                        <button id="sidebar-add-nuget-feed-btn" class="fluent-button fluent-button-secondary settings-vscode-btn">Add feed</button>
                    </div>
                </div>

                <div id="nuget-feeds-list"></div>
            </section>

            <section id="settings-section-telemetry" class="settings-vscode-section">
                <h2 class="settings-vscode-section-title">Telemetry</h2>
                ${renderSentryTelemetrySettingsRow()}
            </section>

            ${renderPreviewFeatureSettingsSection()}

            <div class="settings-vscode-actions">
                <button id="sidebar-save-settings-btn" class="fluent-button fluent-button-primary">Save Settings</button>
                <span class="settings-vscode-item-description">Changes apply instantly after saving.</span>
            </div>

        </div>
    `;

    // Wire up save button
    const saveBtn = panel.querySelector("#sidebar-save-settings-btn") as HTMLButtonElement | null;
    if (saveBtn) {
        saveBtn.addEventListener("click", () => {
            saveSettings().catch((err) => {
                logError(err instanceof Error ? err : new Error(String(err)));
            });
        });
    }

    const showCategoryColorCheck = panel.querySelector("#sidebar-show-category-color-check") as HTMLInputElement | null;
    const categoryColorThicknessInput = panel.querySelector("#sidebar-category-color-thickness") as HTMLInputElement | null;
    if (showCategoryColorCheck && categoryColorThicknessInput) {
        const updateCategoryColorThicknessEnabled = (): void => {
            categoryColorThicknessInput.disabled = !showCategoryColorCheck.checked;
        };
        showCategoryColorCheck.addEventListener("change", updateCategoryColorThicknessEnabled);
        updateCategoryColorThicknessEnabled();
    }

    const showEnvironmentColorCheck = panel.querySelector("#sidebar-show-environment-color-check") as HTMLInputElement | null;
    const environmentColorThicknessInput = panel.querySelector("#sidebar-environment-color-thickness") as HTMLInputElement | null;
    if (showEnvironmentColorCheck && environmentColorThicknessInput) {
        const updateEnvironmentColorThicknessEnabled = (): void => {
            environmentColorThicknessInput.disabled = !showEnvironmentColorCheck.checked;
        };
        showEnvironmentColorCheck.addEventListener("change", updateEnvironmentColorThicknessEnabled);
        updateEnvironmentColorThicknessEnabled();
    }

    // Wire up check for updates button
    const checkForUpdatesBtn = panel.querySelector("#sidebar-check-for-updates-btn") as HTMLButtonElement | null;
    if (checkForUpdatesBtn) {
        checkForUpdatesBtn.addEventListener("click", () => {
            import("./autoUpdateManagement")
                .then(({ handleCheckForUpdates }) => handleCheckForUpdates())
                .catch((err) => {
                    logError(err instanceof Error ? err : new Error(String(err)));
                });
        });
    }

    const proxyModeSelect = panel.querySelector("#sidebar-proxy-mode-select") as HTMLSelectElement | null;
    if (proxyModeSelect) {
        proxyModeSelect.addEventListener("change", () => {
            updateProxyModeUi();
        });
    }

    const proxyCaBundleSelectBtn = panel.querySelector("#sidebar-proxy-ca-bundle-select-btn") as HTMLButtonElement | null;
    const proxyCaBundlePathInput = panel.querySelector("#sidebar-proxy-ca-bundle-path-input") as HTMLInputElement | null;
    if (proxyCaBundleSelectBtn && proxyCaBundlePathInput) {
        proxyCaBundleSelectBtn.addEventListener("click", async () => {
            const selectedPath = await window.toolboxAPI.fileSystem.selectPath({
                type: "file",
                title: "Select custom CA bundle",
                buttonLabel: "Select",
                filters: [
                    { name: "Certificate files", extensions: ["pem", "crt", "cer"] },
                    { name: "All files", extensions: ["*"] },
                ],
            });

            if (selectedPath) {
                proxyCaBundlePathInput.value = selectedPath;
            }
        });
    }

    const proxyTestButton = panel.querySelector("#sidebar-proxy-test-btn") as HTMLButtonElement | null;
    const proxyTestStatus = panel.querySelector("#sidebar-proxy-test-status") as HTMLElement | null;
    if (proxyTestButton && proxyTestStatus) {
        proxyTestButton.addEventListener("click", async () => {
            proxyTestButton.disabled = true;
            proxyTestStatus.style.display = "block";
            proxyTestStatus.textContent = "Testing connection...";

            try {
                const result = await window.toolboxAPI.troubleshooting.testProxyConnection(collectProxySettingsFromPanel());
                proxyTestStatus.textContent = result.success ? `✅ ${result.message || "Connection successful"}` : `❌ ${result.message || "Connection failed"}`;
            } catch (error) {
                proxyTestStatus.textContent = `❌ ${error instanceof Error ? error.message : "Connection test failed"}`;
            } finally {
                proxyTestButton.disabled = false;
            }
        });
    }

    // Wire up marketplace source add/remove actions
    const addMarketplaceSourceBtn = panel.querySelector("#sidebar-add-marketplace-source-btn") as HTMLButtonElement | null;
    const marketplaceSourcesList = panel.querySelector("#marketplace-sources-list") as HTMLElement | null;
    if (addMarketplaceSourceBtn && marketplaceSourcesList) {
        addMarketplaceSourceBtn.addEventListener("click", () => {
            const nextSourceId = `marketplace-${Date.now()}`;
            marketplaceSourcesList.insertAdjacentHTML("beforeend", renderMarketplaceSourceRow({ id: nextSourceId, enabled: true }));
        });

        const list = marketplaceSourcesList as HTMLElement & { _pptbBound?: boolean };
        if (!list._pptbBound) {
            list._pptbBound = true;
            list.addEventListener("click", (event) => {
                const target = event.target as HTMLElement | null;
                const removeButton = target?.closest("[data-action='remove-marketplace-source']") as HTMLButtonElement | null;
                if (!removeButton) {
                    return;
                }

                removeButton.closest(".settings-vscode-marketplace-source-row")?.remove();
            });

            // The Entra auth fields only apply to Azure Blob Storage URLs; show or hide them as the URL changes.
            // The client/tenant ID inputs are only shown while the Entra sign-in checkbox is checked.
            list.addEventListener("input", (event) => {
                const target = event.target as HTMLElement | null;
                const field = target?.getAttribute("data-field");
                const row = target?.closest(".settings-vscode-marketplace-source-row");
                if (!row) {
                    return;
                }
                if (field === "url") {
                    const authFields = row.querySelector<HTMLElement>(".settings-vscode-marketplace-source-auth-fields");
                    if (authFields) {
                        authFields.style.display = isEntraAuthCapableMarketplaceUrl((target as HTMLInputElement).value || "") ? "" : "none";
                    }
                } else if (field === "authEnabled") {
                    const authInputs = row.querySelector<HTMLElement>(".settings-vscode-marketplace-source-auth-inputs");
                    if (authInputs) {
                        authInputs.style.display = (target as HTMLInputElement).checked ? "" : "none";
                    }
                }
            });
        }
    }

    // Wire up NuGet feed add/remove actions and auth-type field visibility
    const addNuGetFeedBtn = panel.querySelector("#sidebar-add-nuget-feed-btn") as HTMLButtonElement | null;
    const nugetFeedsListContainer = panel.querySelector("#nuget-feeds-list") as HTMLElement | null;
    if (addNuGetFeedBtn && nugetFeedsListContainer) {
        addNuGetFeedBtn.addEventListener("click", () => {
            nugetFeedsListContainer.insertAdjacentHTML("beforeend", renderNuGetFeedRow({ id: `nuget-feed-${Date.now()}` }));
        });

        const feedList = nugetFeedsListContainer as HTMLElement & { _pptbBound?: boolean };
        if (!feedList._pptbBound) {
            feedList._pptbBound = true;
            feedList.addEventListener("click", (event) => {
                const target = event.target as HTMLElement | null;
                const removeButton = target?.closest("[data-action='remove-nuget-feed']") as HTMLButtonElement | null;
                removeButton?.closest(".settings-vscode-nuget-feed-row")?.remove();
            });
            feedList.addEventListener("change", (event) => {
                const target = event.target as HTMLElement | null;
                if (target?.getAttribute("data-field") !== "authType") return;
                const row = target.closest(".settings-vscode-nuget-feed-row");
                const selected = (target as HTMLSelectElement).value;
                row?.querySelectorAll<HTMLElement>("[data-auth-fields]").forEach((fields) => {
                    fields.style.display = fields.getAttribute("data-auth-fields") === selected ? "" : "none";
                });
            });
        }
    }

    // Wire up font help link
    const fontHelpLink = panel.querySelector("#font-help-link") as HTMLAnchorElement | null;
    if (fontHelpLink) {
        fontHelpLink.addEventListener("click", (e) => {
            e.preventDefault();
            window.toolboxAPI.openExternal("https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/terminal-setup.md#font-configuration");
        });
    }

    // Wire up terminal font selector to show/hide custom font input
    const terminalFontSelect = panel.querySelector("#sidebar-terminal-font-select") as HTMLSelectElement | null;
    const customFontInput = panel.querySelector("#sidebar-terminal-font-custom") as HTMLInputElement | null;
    const customFontContainer = panel.querySelector("#custom-font-input-container") as HTMLElement | null;

    const toggleCustomFontVisibility = (): void => {
        if (!customFontContainer) return;
        const isCustomSelected = terminalFontSelect?.value === "custom";
        customFontContainer.style.display = isCustomSelected ? "block" : "none";
        if (isCustomSelected && customFontInput) {
            customFontInput.focus();
        }
    };

    if (terminalFontSelect) {
        terminalFontSelect.addEventListener("change", toggleCustomFontVisibility);
    }

    // Wire up left-nav click-to-scroll navigation
    const scrollArea = panel.querySelector("#settings-tab-scroll-area") as HTMLElement | null;
    const navLinks = panel.querySelectorAll<HTMLAnchorElement>(".settings-nav-link");

    navLinks.forEach((link) => {
        link.addEventListener("click", (e) => {
            e.preventDefault();
            const sectionId = link.getAttribute("href")?.slice(1);
            if (!sectionId || !scrollArea) return;
            const target = panel.querySelector<HTMLElement>(`#${sectionId}`);
            if (target) {
                scrollArea.scrollTo({ top: target.offsetTop - 16, behavior: "smooth" });
            }
        });
    });

    // Wire up IntersectionObserver to highlight the active nav link when sections scroll into view
    if (scrollArea) {
        let currentActiveId: string | null = null;
        const sections = panel.querySelectorAll<HTMLElement>(".settings-vscode-section");
        const observer = new IntersectionObserver(
            (entries) => {
                for (const entry of entries) {
                    if (entry.isIntersecting && entry.target.id !== currentActiveId) {
                        currentActiveId = entry.target.id;
                        navLinks.forEach((link) => {
                            link.classList.toggle("active", link.getAttribute("href") === `#${currentActiveId}`);
                        });
                        break;
                    }
                }
            },
            { root: scrollArea, threshold: 0.3 },
        );
        sections.forEach((s) => observer.observe(s));
    }

    // Load current settings into the panel
    loadSettings()
        .then(() => {
            toggleCustomFontVisibility();
        })
        .catch((err) => {
            logError(err instanceof Error ? err : new Error(String(err)));
        });
}

/**
 * Open settings as a tab in the main content area
 */
export async function openSettingsTab(): Promise<void> {
    registerCloseGuard("app-settings", async () => {
        if (!hasUnsavedChanges()) return true;
        return window.confirm("You have unsaved settings changes. Close anyway and discard them?");
    });
    await openLocalPageAsTab("app-settings", "Settings", renderSettingsContent, "");
}
