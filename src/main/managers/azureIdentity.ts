import { AzureCliCredential, AzureDeveloperCliCredential, AzurePowerShellCredential, ManagedIdentityCredential } from "@azure/identity";
import { azureIdentitySources, AzureIdentitySource, Connection, isAzureIdentitySource } from "../../common/types/connection";

type Source = Exclude<AzureIdentitySource, "automatic">;
const order: Source[] = ["managedIdentity", "azureCli", "azurePowerShell", "azureDeveloperCli"];
const advice: Record<Source, string> = {
    managedIdentity: "Check that a managed identity is available and has access.",
    azureCli: "Run az login and check your tenant.",
    azurePowerShell: "Run Connect-AzAccount and check your tenant.",
    azureDeveloperCli: "Run azd auth login and check your tenant.",
};

function createCredential(source: Source, tenantId?: string) {
    switch (source) {
        case "managedIdentity":
            return new ManagedIdentityCredential();
        case "azureCli":
            return new AzureCliCredential({ tenantId });
        case "azurePowerShell":
            return new AzurePowerShellCredential({ tenantId });
        case "azureDeveloperCli":
            return new AzureDeveloperCliCredential({ tenantId });
    }
}

// Only for displaying the Dataverse account and detecting identity changes. The API validates the token.
export function identityAccount(token?: string) {
    const payload = token?.split(".")[1];
    if (!payload) return null;
    try {
        const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
        if (typeof claims?.oid !== "string" || typeof claims.tid !== "string") return null;
        const name = claims.preferred_username || claims.upn || claims.name || claims.appid;
        return { accountId: claims.oid, tenantId: claims.tid, displayName: typeof name === "string" ? name : claims.oid, application: !claims.scp };
    } catch (error) {
        if (error instanceof SyntaxError) return null;
        throw error;
    }
}

export class AzureIdentitySession {
    private selected?: { source: Source; credential: ReturnType<typeof createCredential> };

    async acquire(connection: Connection, resource?: string, signal?: AbortSignal, claims?: string) {
        const source = connection.azureIdentitySource ?? "automatic";
        if (!isAzureIdentitySource(source)) throw new Error("Unknown Azure Identity source.");
        const url = new URL(connection.url);
        if (url.protocol !== "https:" || url.username || url.password || url.pathname !== "/" || url.search || url.hash) {
            throw new Error("Enter the HTTPS environment URL without a path, query or credentials.");
        }
        if (resource && !this.selected) await this.acquire(connection, undefined, signal);
        // Never switch to another signed-in account just because an additional API refused access.
        const candidates = this.selected ? [this.selected.source] : source === "automatic" ? order : [source];
        const failures: string[] = [];
        for (const candidate of candidates) {
            signal?.throwIfAborted();
            try {
                const credential = this.selected?.credential ?? createCredential(candidate, connection.tenantId);
                const abortSignal = candidate === "managedIdentity" && source === "automatic" && !this.selected && !process.env.IDENTITY_ENDPOINT ? AbortSignal.timeout(2000) : signal;
                const result = await credential.getToken(`${resource ?? url.origin}/.default`, { abortSignal, claims });
                const account = identityAccount(result.token);
                if (!resource && connection.tenantId && source !== "managedIdentity" && account?.tenantId.toLowerCase() !== connection.tenantId.toLowerCase()) {
                    failures.push(`${azureIdentitySources[candidate]}: The signed-in tenant does not match the requested tenant.`);
                    continue;
                }
                const previous = identityAccount(connection.accessToken);
                if (previous && account && (previous.tenantId !== account.tenantId || previous.accountId !== account.accountId)) {
                    failures.push(`${azureIdentitySources[candidate]}: Account changed. Reconnect to Dataverse.`);
                    continue;
                }
                this.selected = { source: candidate, credential };
                return { accessToken: result.token, expiresOn: new Date(result.expiresOnTimestamp), source: azureIdentitySources[candidate], account };
            } catch (error) {
                signal?.throwIfAborted();
                // SDK failures can include raw CLI output or HTTP response bodies.
                const unavailable = error instanceof Error && error.name === "CredentialUnavailableError";
                failures.push(`${azureIdentitySources[candidate]}: ${unavailable ? "Unavailable. " : ""}${advice[candidate]}`);
            }
        }
        throw new Error(`Azure Identity sign-in failed.\n${failures.join("\n")}`);
    }
}
