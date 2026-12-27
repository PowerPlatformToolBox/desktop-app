/**
 * Helpers for Microsoft Entra ID authentication against private marketplace sources
 * (e.g. Azure Blob Storage containers that disallow anonymous and SAS access).
 */

import type { MarketplaceSource } from "../../common/types";

/** Delegated scope requested for marketplace storage tokens. */
export const AZURE_STORAGE_SCOPE = "https://storage.azure.com/.default";

/** Delegated scope for Azure DevOps (Artifacts feeds); 499b84ac-… is the well-known Azure DevOps resource ID. */
export const AZURE_DEVOPS_SCOPE = "499b84ac-1321-427f-aa17-267ca6975798/.default";

/**
 * Azure Storage service version sent with bearer-authenticated requests.
 * Bearer tokens require x-ms-version 2017-11-09 or later; without the header,
 * anonymous requests to private blobs return 404 instead of a 401 challenge.
 */
export const AZURE_STORAGE_API_VERSION = "2021-12-02";

/** Error code marking failures that an interactive marketplace sign-in can resolve. */
export const MARKETPLACE_SIGN_IN_REQUIRED_CODE = "PPTB_MARKETPLACE_SIGNIN_REQUIRED";

/** Acquires a bearer token for an Entra-authenticated marketplace source. */
export type MarketplaceTokenProvider = (source: MarketplaceSource, options: { interactive: boolean; tenantId?: string }) => Promise<string>;

export function marketplaceSignInRequiredError(tenantId?: string): Error & { code: string } {
    const message = tenantId
        ? `Sign-in required. Set this marketplace source's Tenant ID to ${tenantId} in Settings, then use Sign in to authenticate in that tenant.`
        : "Sign-in required. Use the Sign in action on the Marketplace banner to authenticate this source.";
    return Object.assign(new Error(message), { code: MARKETPLACE_SIGN_IN_REQUIRED_CODE });
}

export function isMarketplaceSignInRequiredError(error: unknown): boolean {
    return !!error && typeof error === "object" && (error as { code?: unknown }).code === MARKETPLACE_SIGN_IN_REQUIRED_CODE;
}

/**
 * Extract the tenant ID from a WWW-Authenticate bearer challenge, e.g.
 * `Bearer authorization_uri=https://login.microsoftonline.com/<tenant>/oauth2/authorize resource_id=...`.
 * Returns undefined for the "common" pseudo-tenant.
 */
export function parseBearerChallengeTenantId(wwwAuthenticate: string | undefined): string | undefined {
    if (!wwwAuthenticate) return undefined;
    const match = /authorization_uri="?https:\/\/login\.microsoftonline\.(?:com|us|cn)\/([^/"\s,]+)/i.exec(wwwAuthenticate);
    const tenant = match?.[1];
    return tenant && tenant.toLowerCase() !== "common" ? tenant : undefined;
}

/** Request headers for a bearer-authenticated request to Azure Storage. */
export function buildMarketplaceAuthHeaders(accessToken: string): Record<string, string> {
    return { Authorization: `Bearer ${accessToken}`, "x-ms-version": AZURE_STORAGE_API_VERSION };
}

/**
 * Whether a bearer token for the given source may be attached to a request to `url`.
 * Tokens are only ever sent over HTTPS to the exact host that serves the source's registry.
 */
export function canSendMarketplaceToken(url: string, source: MarketplaceSource): boolean {
    try {
        const target = new URL(url);
        const registry = new URL(source.url);
        return target.protocol === "https:" && !target.username && !target.password && registry.protocol === "https:" && !registry.username && !registry.password && target.host === registry.host;
    } catch {
        return false;
    }
}
