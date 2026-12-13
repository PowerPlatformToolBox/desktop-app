import type { ConnectionProviderPackageManifest } from "./connectionProvider";

/** Extension kinds currently supported by Power Platform ToolBox. */
export type ExtensionKind = "connection-provider";

/** Fields shared by extension package manifests. */
export interface ExtensionPackageManifestBase {
    name: string;
    version: string;
    pptbExtensionKind: ExtensionKind;
}

/** Manifest for any supported extension kind. */
export type ExtensionPackageManifest = ConnectionProviderPackageManifest;
