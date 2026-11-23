import type { ConnectionProviderInfo } from "./connectionProvider";

export interface InstalledExtension {
    id: string;
    kind: "connection-provider";
    packageName: string;
    name: string;
    version: string;
    description: string;
    source: "local" | "npm" | "private" | "public";
    sourceLabel?: string;
    sourceId?: string;
    author?: string;
    readmeUrl?: string;
    latestVersion?: string;
    providers: ConnectionProviderInfo[];
    error?: string;
}

export interface ExtensionCatalogEntry {
    id: string;
    kind: "connection-provider";
    name: string;
    packageName: string;
    version: string;
    description: string;
    author: string;
    sourceId: string;
    sourceLabel: string;
    readmeUrl?: string;
    status?: "active" | "deprecated";
    minAppVersion?: string;
    compatibilityError?: string;
}

export interface ExtensionCatalog {
    entries: ExtensionCatalogEntry[];
    issues: string[];
}
