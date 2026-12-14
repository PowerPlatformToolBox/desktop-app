/** Whether a registry URL supports Azure Blob Storage Entra authentication. */
export function isEntraAuthCapableMarketplaceUrl(value: string): boolean {
    try {
        const url = new URL(value.trim());
        return url.protocol === "https:" && !url.username && !url.password && /^[a-z0-9]+\.blob\.core\.(windows\.net|usgovcloudapi\.net|chinacloudapi\.cn)$/i.test(url.hostname);
    } catch {
        return false;
    }
}
