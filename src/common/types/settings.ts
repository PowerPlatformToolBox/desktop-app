/**
 * Settings-related type definitions
 */

import { Theme } from "./common";
import { Connection } from "./connection";
import { MyToolRating } from "./tool";

export const MIN_COLOR_BORDER_THICKNESS = 1;
export const MAX_COLOR_BORDER_THICKNESS = 10;

export function isValidColorBorderThickness(value: unknown): value is number {
    return typeof value === "number" && Number.isInteger(value) && value >= MIN_COLOR_BORDER_THICKNESS && value <= MAX_COLOR_BORDER_THICKNESS;
}

/**
 * Sort options for installed tools
 */
export type InstalledToolsSortOption = "name-asc" | "name-desc" | "popularity" | "rating" | "downloads" | "favorite";

/**
 * Sort options for connections
 */
export type ConnectionsSortOption = "last-used" | "name-asc" | "name-desc" | "environment";

/**
 * Sort options for marketplace
 */
export type MarketplaceSortOption = "name-asc" | "name-desc" | "popularity" | "rating" | "downloads";

/**
 * Deprecated tools visibility options
 */
export type DeprecatedToolsVisibility = "hide-all" | "show-all" | "show-installed" | "show-marketplace";

/**
 * Tool display mode options
 */
export type ToolDisplayMode = "standard" | "compact";
export type ProxyMode = "auto" | "manual" | "none";

export interface ProxySettings {
    mode: ProxyMode;
    manualProxyUrl?: string;
    noProxyList?: string[];
    caBundlePath?: string;
}

export const PREVIEW_FEATURE_IDS = {
    MCP_SERVER: "mcp-server",
} as const;

export type PreviewFeatureId = (typeof PREVIEW_FEATURE_IDS)[keyof typeof PREVIEW_FEATURE_IDS];
export type PreviewFeatureFlags = Partial<Record<PreviewFeatureId, boolean>>;
export type TelemetryConsentChoice = "yes" | "no";

export const PREVIEW_FEATURE_DEFAULTS: Record<PreviewFeatureId, boolean> = {
    [PREVIEW_FEATURE_IDS.MCP_SERVER]: false,
};

/**
 * Returns a normalized preview-feature map that always includes all known feature IDs.
 * If an override value is missing for a feature, the legacy fallback (when provided)
 * is used first, then the feature's default value.
 */
export function buildPreviewFeatureFlags(overrides?: PreviewFeatureFlags, legacyFallback?: boolean): Record<PreviewFeatureId, boolean> {
    const normalized = { ...PREVIEW_FEATURE_DEFAULTS };

    (Object.keys(PREVIEW_FEATURE_DEFAULTS) as PreviewFeatureId[]).forEach((featureId) => {
        const overrideValue = overrides?.[featureId];
        if (typeof overrideValue === "boolean") {
            normalized[featureId] = overrideValue;
            return;
        }

        if (typeof legacyFallback === "boolean") {
            normalized[featureId] = legacyFallback;
        }
    });

    return normalized;
}

export interface LastUsedToolConnectionInfo {
    id: string | null;
    name?: string;
    environment?: Connection["environment"];
    url?: string;
}

export interface LastUsedToolEntry {
    toolId: string;
    lastUsedAt: string;
    connections?: Array<LastUsedToolConnectionInfo | null>;
    primaryConnection?: LastUsedToolConnectionInfo | null;
    secondaryConnection?: LastUsedToolConnectionInfo | null;
}

export interface LastUsedToolUpdate {
    toolId: string;
    connections?: Array<LastUsedToolConnectionInfo | null>;
    primaryConnection?: LastUsedToolConnectionInfo | null;
    secondaryConnection?: LastUsedToolConnectionInfo | null;
    lastUsedAt?: string;
}

/**
 * Credentials for a registered NuGet package feed.
 * - "entra": Microsoft Entra ID sign-in (Azure DevOps Artifacts feeds); admin-provided public client app.
 * - "basic": username + personal access token/password sent as HTTP Basic auth (GitHub Packages, Artifactory, Nexus, ProGet, GitLab, MyGet, ...).
 */
export type NuGetFeedAuth =
    | { type: "entra"; clientId: string; tenantId?: string }
    | {
          type: "basic";
          username?: string;
          /** Transient plaintext secret from the settings UI; encrypted into `encryptedPassword` on save and never persisted. */
          password?: string;
          /** safeStorage-encrypted secret (base64). */
          encryptedPassword?: string;
      };

/**
 * A NuGet v3 feed registered by the user. Workers declaring a custom `source` can only be prepared
 * when their feed URL exactly matches a registered feed.
 */
export interface NuGetFeed {
    id: string;
    /** NuGet v3 service index URL (ending in /index.json). */
    url: string;
    auth?: NuGetFeedAuth;
}

/**
 * Microsoft Entra ID authentication configuration for a private marketplace source.
 * Used to answer bearer challenges from storage that requires authentication (no SAS tokens).
 */
export interface MarketplaceSourceAuth {
    type: "entra";
    /** App registration (public client) with delegated Azure Storage user_impersonation permission. */
    clientId: string;
    /** Directory (tenant) ID. When omitted, the tenant is discovered from the WWW-Authenticate challenge or defaults to "organizations". */
    tenantId?: string;
}

export interface MarketplaceSource {
    id: string;
    type: "builtin" | "private";
    label: string;
    url: string;
    enabled: boolean;
    description?: string;
    /** When set, requests to this source (and its downloads) answer authentication challenges with Entra bearer tokens. */
    auth?: MarketplaceSourceAuth;
}

/**
 * Problem encountered while loading a marketplace source.
 * "error" means the source failed to load; "warning" means it loaded from a degraded path (e.g. backup mirror).
 */
export interface MarketplaceSourceIssue {
    sourceId: string;
    sourceLabel: string;
    sourceType: MarketplaceSource["type"];
    severity: "error" | "warning";
    message: string;
    /** The source requires an interactive Microsoft Entra sign-in before it can be loaded. */
    requiresSignIn?: boolean;
}

/**
 * Per-tool CSP consent record.
 * Stores whether consent was granted, and which required/optional domains were
 * present at the time of consent (used for future re-consent detection).
 */
export interface CspConsentRecord {
    allowed: boolean;
    required: string[];
    optional: string[];
    /** All optional domains that were presented to the user at the time of consent (approved or declined). */
    seenOptional: string[];
}

export interface DataverseHeaderConsentRecord {
    status: "granted" | "revoked";
    grantedAt: string;
    revokedAt?: string;
}

export interface MainWindowState {
    bounds: { x: number; y: number; width: number; height: number };
    isMaximized: boolean;
}

/**
 * User settings for the ToolBox application
 */
export interface UserSettings {
    mainWindowState?: MainWindowState;
    lastAppOpenedAt?: string;
    previousAppOpenedAt?: string;
    theme: Theme;
    language: string;
    autoUpdate: boolean;
    terminalFont: string;
    notificationDuration: number; // Duration in milliseconds (0 = persistent)
    showDebugMenu: boolean;
    deprecatedToolsVisibility?: DeprecatedToolsVisibility;
    toolDisplayMode?: ToolDisplayMode;
    lastUsedTools: LastUsedToolEntry[];
    connections: Connection[];
    installedTools: string[]; // List of installed tool package names
    favoriteTools: string[]; // List of favorite tool IDs
    cspConsents: { [toolId: string]: CspConsentRecord }; // CSP consent records per tool
    dataverseHeaderConsents: { [toolId: string]: DataverseHeaderConsentRecord }; // Dataverse additional-header consent records per tool
    toolConnections: { [toolId: string]: string }; // Map of toolId to connectionId
    toolSecondaryConnections: { [toolId: string]: string }; // Map of toolId to secondary connectionId for multi-connection tools
    toolConnectionSlots?: { [toolId: string]: Array<string | null> };
    installId?: string; // Unique install identifier for analytics
    machineId?: string; // @deprecated - legacy machine identifier retained for migrations
    sentryLastTrackedRelease?: string; // Last app release reported to Sentry for this install
    sentryLastDisabledRelease?: string; // Last release with a one-time telemetry-disabled lifecycle entry
    pendingWhatsNewVersion?: string | null; // Version whose What's New should be shown after restart (auto-update)
    restoreSessionOnStartup?: boolean; // Whether to reopen previously open tools on app start
    enableConnectionDoubleClickConnect?: boolean; // Enable double-click to trigger connection in connection selection modals
    keepMcpServerRunning?: boolean; // Keep MCP server running by auto-starting it when tools open/reopen
    // Sort preferences
    installedToolsSort?: InstalledToolsSortOption;
    connectionsSort?: ConnectionsSortOption;
    marketplaceSort?: MarketplaceSortOption;
    // Appearance - color indicators
    showCategoryColor?: boolean; // Show/hide the category color strip under the tool tab
    showEnvironmentColor?: boolean; // Show/hide the environment color border around the tool panel
    categoryColorThickness?: number; // Thickness in pixels of the category color border under the tab
    environmentColorThickness?: number; // Thickness in pixels of the environment color border around the tool panel
    mcpAccessToken?: string; // Access token for local MCP server authentication
    splitDividerRatio?: number; // Persisted position of the split-pane divider (0.15–0.85)
    enablePreviewFeatures?: boolean; // Show preview/experimental features in the UI
    previewFeatures?: PreviewFeatureFlags; // Per-feature preview toggles keyed by preview feature ID
    marketplaceSources?: MarketplaceSource[]; // Marketplace sources configured for the app
    nugetFeeds?: NuGetFeed[]; // Registered NuGet package feeds for .NET workers declaring a custom source
    sentryTelemetryConsent?: TelemetryConsentChoice | null; // User consent choice for Sentry warning/error telemetry
    proxy?: ProxySettings; // Node-side proxy settings for network calls in the main process
    toolRatings?: { [toolId: string]: MyToolRating }; // This install's own submitted rating/comment per tool
    reportedToolConcernIds?: string[]; // Tool IDs this install has already submitted a concern report for (local dedupe)
}

export function getNewToolsWindow(settings: Pick<UserSettings, "lastAppOpenedAt" | "previousAppOpenedAt">, now = Date.now()): { since: number; label: string } {
    const openedAt = settings.lastAppOpenedAt ? Date.parse(settings.lastAppOpenedAt) : NaN;
    const sessionStart = Number.isFinite(openedAt) && openedAt <= now ? openedAt : now;
    const minimumSince = sessionStart - 7 * 24 * 60 * 60 * 1000;
    const previousOpenedAt = settings.previousAppOpenedAt ? Date.parse(settings.previousAppOpenedAt) : NaN;
    if (Number.isFinite(previousOpenedAt) && previousOpenedAt < minimumSince) {
        return { since: previousOpenedAt, label: `since your last visit on ${new Date(previousOpenedAt).toLocaleDateString()}` };
    }
    return { since: minimumSince, label: "in the last 7 days" };
}

export function isToolPublishedSince(createdAt: string | undefined, since: number, now = Date.now()): boolean {
    if (!createdAt) return false;
    const publishedAt = Date.parse(createdAt);
    return Number.isFinite(publishedAt) && publishedAt >= since && publishedAt <= now;
}
