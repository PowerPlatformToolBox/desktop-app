import * as fs from "fs";
import * as path from "path";
import type { ConnectionProviderDeclaration } from "../../common/types";
import { validateConnectionProviderFiles } from "../../../packages/validation/src/extensionFiles";
import { validateConnectionProviderPackageJson } from "../../../packages/validation/src/validate";

export const CONNECTION_PROVIDER_EXTENSION_KIND = "connection-provider";

interface PackageJson {
    name?: unknown;
    version?: unknown;
    pptbExtensionKind?: unknown;
    pptbConnectionProviders?: unknown;
}

export interface ConnectionProviderPackage {
    name: string;
    version: string;
    providers: ConnectionProviderDeclaration[];
}

export function validateConnectionProviderPackage(rootPath: string): ConnectionProviderPackage {
    const root = fs.realpathSync(rootPath);
    const packagePath = path.join(root, "package.json");
    const result = validateConnectionProviderPackageJson(JSON.parse(fs.readFileSync(packagePath, "utf-8")));
    if (!result.packageInfo) throw new Error(result.errors.join("; "));
    const { name, version, pptbConnectionProviders } = result.packageInfo;
    const fileErrors = validateConnectionProviderFiles(root, pptbConnectionProviders);
    if (fileErrors.length) throw new Error(fileErrors.join("; "));
    return {
        name,
        version,
        providers: pptbConnectionProviders.map((provider) => ({ ...provider, displayName: provider.displayName?.trim() ?? provider.id })),
    };
}

export function validateToolPackageKind(packageJson: PackageJson): void {
    if (packageJson.pptbExtensionKind !== undefined || packageJson.pptbConnectionProviders !== undefined) {
        throw new Error("Tool packages cannot declare an extension kind or connection providers");
    }
}
