import * as fs from "fs";
import * as path from "path";
import type { ConnectionProviderDeclaration } from "./validate";

export function validateConnectionProviderFiles(rootPath: string, providers: ConnectionProviderDeclaration[]): string[] {
    const root = fs.realpathSync(rootPath);
    const errors: string[] = [];
    for (const provider of providers) {
        const resolved = path.resolve(root, provider.main);
        const relative = path.relative(root, resolved);
        if (!relative || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
            errors.push(`Provider ${provider.id} module must be inside the package`);
            continue;
        }
        let modulePath: string;
        try {
            modulePath = fs.realpathSync(resolved);
        } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            errors.push(`Provider ${provider.id} module was not found`);
            continue;
        }
        const realRelative = path.relative(root, modulePath);
        if (!realRelative || realRelative === ".." || realRelative.startsWith(`..${path.sep}`) || path.isAbsolute(realRelative) || !fs.statSync(modulePath).isFile()) {
            errors.push(`Provider ${provider.id} module must be a file inside the package`);
        }
    }
    return errors;
}
