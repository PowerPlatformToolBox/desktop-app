# Private Marketplace Configuration

This guide explains how to configure a private marketplace for the desktop app and the prerequisites needed for it to work correctly.

> Note: This document describes the current implementation. The app supports configuring additional marketplace sources with either anonymous/SAS access or Microsoft Entra ID authentication (see [Microsoft Entra ID authentication](#microsoft-entra-id-authentication-no-sas-tokens)).

## Overview

The desktop app can load tools from multiple marketplace sources:

- The built-in marketplace (public/default source)
- One or more private marketplace sources

Private marketplace sources are configured through the app settings and are merged with the built-in marketplace. If the same tool ID appears in multiple sources, private sources take precedence over the built-in marketplace.

## Prerequisites

Before enabling a private marketplace, make sure the following are available:

1. A reachable HTTPS endpoint that serves a marketplace registry JSON file.
2. The registry endpoint must return a JSON payload with a top-level `tools` array.
3. The registry should contain tool entries in the same shape expected by the app.
4. The endpoint should be publicly accessible to the desktop app if the app is running outside your internal network.
5. If you plan to host packages from a private storage location, ensure the download URLs are accessible to the app.

## Registry Format

The private registry should look like this:

```json
{
    "tools": [
        {
            "id": "my-private-tool",
            "name": "My Private Tool",
            "description": "Example private tool",
            "authors": ["Contoso Tools Team"],
            "version": "1.0.0",
            "downloadUrl": "https://example.com/packages/my-private-tool.tar.gz",
            "status": "active",
            "icon": "https://<storage-account>.blob.core.windows.net/tools/my-private-tool/icon.svg",
            "readme": "https://<storage-account>.blob.core.windows.net/tools/my-private-tool/README.md",
            "tags": ["dataverse", "example"],
            "minAPI": "1.0.12",
            "repository": "https://github.com/contoso/my-private-tool",
            "homepage": "https://contoso.example/tools/my-private-tool",
            "license": "MIT"
        }
    ]
}
```

Important: the marketplace UI text shown as "by ..." is populated from `authors` in each tool entry.

Each tool entry should include at least:

- `id`
- `name`
- `version`
- `downloadUrl` (when package download is required)
- `status` (recommended: `active`)

Optional fields shown in the marketplace:

- `icon` - full HTTPS URL to the tool icon shown in the marketplace list and detail view. Unlike `downloadUrl`, this is not resolved relative to the registry URL. The host must be allowed by the app's Content Security Policy; in practice, host icons on Azure Blob Storage (`https://*.blob.core.windows.net`). SVG is recommended; monochrome SVGs using `currentColor` follow the app theme.
- `readme` - full HTTPS URL to a Markdown README rendered in the tool detail view. The same Content Security Policy restriction applies; host it on Azure Blob Storage or `raw.githubusercontent.com`.
- `tags` - array of category strings used for the marketplace category filter and badges.
- `minAPI` - minimum ToolBox API version required by the tool; used for compatibility checks.
- `repository`, `homepage`, `license`, `checksum`, `size`, `publishedAt`, `maturity`, `features`, `cspExceptions` - additional metadata shown or used by the app where available.

Analytics and feedback fields (downloads, ratings, MAU) are only available for the built-in marketplace and are not read from private registries.

## Configuration Steps

1. Open the desktop app settings.
2. Go to the marketplace settings section.
3. Add a new marketplace source and choose the appropriate type:
    - `builtin` for the built-in marketplace
    - `private` for your internal/private registry
4. Provide a label for the source.
5. Enter the full HTTPS URL to the registry JSON file.
6. Enable the source.

## Built-in Marketplace Behavior

The built-in marketplace is enabled by default. It can be disabled only when at least one private marketplace source is enabled.

This prevents the app from being left with no marketplace source configured.

## Recommended Hosting Strategy

For a secure private marketplace deployment, the recommended approach is:

- Host the registry JSON over HTTPS.
- Serve tool packages from a dedicated storage location that is readable by the app.
- Use read-only access for registry and package endpoints.
- Prefer a private network or authenticated storage solution when the marketplace is intended only for a specific organization.

## Example: Azure Blob Storage with SAS-Based Access (v1)

For the current v1 implementation, a practical pattern is to host the registry and package files in Azure Blob Storage and let each end user supply their own read-only SAS token when configuring the marketplace URL in the app. The admin can generate and keep the SAS token private, while each user pastes their own token into the marketplace source URL. This is supported in v1.

If you prefer not to distribute SAS tokens at all, use [Microsoft Entra ID authentication](#microsoft-entra-id-authentication-no-sas-tokens) instead.

### Example architecture

- Create an Azure Storage account.
- Create a container such as `tools`.
- Upload:
    - `registry.json`
    - package files such as `my-private-tool-1.0.0.tar.gz`
- Protect the blob container with a read-only shared access signature (SAS) for v1 usage.
- Expose the registry through a secure HTTPS endpoint, such as:
    - Azure Blob URL with a SAS token
    - Azure Front Door, API Management, or a small proxy app for additional control

### Example registry.json

The admin can generate a SAS token for the registry blob (or for the container containing it), keep it safe, and use that SAS token to configure the marketplace source URL in the app settings.

Use the registry URL below as the marketplace source URL in the app settings:

```text
https://<storage-account>.blob.core.windows.net/pptb-tools/registry.json?<sas-token>
```

In the registry file, each tool should point to a package URL that also includes the SAS token so the app can download the package content:

```json
{
    "tools": [
        {
            "id": "my-private-tool",
            "name": "My Private Tool",
            "description": "Example tool hosted in Azure Blob",
            "authors": ["Contoso Tools Team"],
            "version": "1.0.0",
            "downloadUrl": "https://<storage-account>.blob.core.windows.net/pptb-tools/packages/my-private-tool-1.0.0.tar.gz?<sas-token>",
            "status": "active"
        }
    ]
}
```

### Exact configuration recipe for v1

1. Create or use an Azure Storage account and a container named `pptb-tools`.
2. Upload `registry.json` into that container.
3. Upload each tool package into the same container or into a subfolder under it.
4. Generate a read-only SAS token for the container or for the specific blobs.
5. Put the registry URL with the SAS token into the desktop app as the private marketplace source URL.
6. In the `registry.json` file, ensure every `downloadUrl` also includes the SAS token so the app can download the tool packages.
7. If the package files are stored in a subfolder, include that path in the `downloadUrl`.

### Example: generate a SAS token per individual blob and append it to the marketplace URL

Each user appends their own SAS token to the marketplace URL they configure in the app.

Example for generating a read-only SAS token for accessing the marketplace registry blob:

```bash
az storage blob generate-sas \
  --account-name <storage-account-name> \
  --container-name <container-name> \
  --name registry.json \
  --permissions r \
  --expiry 2030-01-01T00:00:00Z \
  --https-only \
  --auth-mode login
```

The command returns a query string similar to:

```text
se=2030-01-01T00%3A00%3A00Z&sp=r&sv=2024-11-04&sr=b&sig=abc123...
```

Append that query string to the full blob URL and use it as the marketplace source URL in the app settings:

```text
https://<storage-account>.blob.core.windows.net/<container-name>/registry.json?se=2030-01-01T00%3A00%3A00Z&sp=r&sv=2024-11-04&sr=b&sig=abc123...
```

This pattern is useful when you want short-lived, per-scope access to a private marketplace while keeping the SAS values private and letting each user configure their own marketplace URL.

### Packaging tools as .tar.gz for the marketplace

The marketplace expects tool packages to be distributed as `.tar.gz` archives. A typical approach is to package the tool folder contents so the archive can be downloaded and extracted by the app.

**npm-published packages work as-is.** Archives produced by `npm pack` or `npm publish` wrap the tool in a single `package/` folder; the app detects this layout and hoists the contents automatically. This means a registry `downloadUrl` can point directly at an npm-hosted tarball, for example:

```text
https://registry.npmjs.org/<package-name>/-/<package-name>-<version>.tgz
```

If you are working from a local tool folder such as:

```text
<your-tool-directory>
```

you can create a package like this. Run the command from the directory that contains the tool's package.json:

```bash
cd <your-tool-directory>

tar -czf my-private-tool-1.0.0.tar.gz .
```

This produces a tarball named `my-private-tool-1.0.0.tar.gz` that contains the tool contents.

If you want the archive to contain the tool in a subfolder rather than the current directory contents, you can first create a staging folder:

```bash
mkdir -p /tmp/pptb-package
cp -R <your-tool-directory> /tmp/pptb-package/my-private-tool
cd /tmp/pptb-package
tar -czf my-private-tool-1.0.0.tar.gz my-private-tool
```

Upload the resulting `.tar.gz` file to your Azure Blob container and use its URL as the package download location.

### Azure deployment example

1. Create a storage account:

```bash
az storage account create \
  --name <storage-account-name> \
  --resource-group <resource-group> \
  --location <region> \
  --sku Standard_LRS \
  --kind StorageV2
```

2. Create a container:

```bash
az storage container create \
  --account-name <storage-account-name> \
  --name tools \
  --auth-mode login
```

3. Upload the registry and package files:

```bash
az storage blob upload \
  --account-name <storage-account-name> \
  --container-name tools \
  --name registry.json \
  --file ./registry.json \
  --auth-mode login

az storage blob upload \
  --account-name <storage-account-name> \
  --container-name tools \
  --name packages/my-private-tool-1.0.0.tar.gz \
  --file ./my-private-tool-1.0.0.tar.gz \
  --auth-mode login
```

4. Generate a read-only SAS token for a limited duration if you need time-bound access:

```bash
az storage blob generate-sas \
  --account-name <storage-account-name> \
  --container-name tools \
  --name registry.json \
  --permissions r \
  --expiry 2030-01-01T00:00:00Z \
  --https-only \
  --auth-mode login
```

5. Use the resulting URL as the marketplace source URL in the app settings.

### Security notes

- SAS and Microsoft Entra ID are both supported approaches for private marketplace access.
- Keep SAS tokens read-only and short-lived, or avoid them entirely with Entra ID authentication.
- Avoid exposing secrets in the registry JSON.
- If the registry is meant for a limited audience, place it behind Azure Front Door, API Management, or a small authenticated proxy — or require Entra ID sign-in on the storage account.

## Microsoft Entra ID authentication (no SAS tokens)

Private marketplace sources can be hosted on Azure Blob Storage containers that disallow anonymous and SAS access entirely. The app answers the storage account's bearer authentication challenges with Microsoft Entra ID tokens acquired through the same sign-in flow used elsewhere in the app (system browser, silent token renewal from a persisted account).

This applies to all four download paths:

- the tools `registry.json` fetch
- tool package downloads
- the connection-provider extension catalog fetch (the `extensions` array in the same registry JSON)
- extension package downloads

### One-time admin setup

1. Create (or reuse) a Microsoft Entra **app registration** for the marketplace:
    - Supported account types: accounts in your organization.
    - Add a **Mobile and desktop applications** platform with the redirect URI `http://localhost` (the app listens on an ephemeral localhost port during sign-in).
    - Under **API permissions**, add the delegated permission **Azure Storage → user_impersonation**, and grant admin consent if your tenant requires it.
2. On the storage account (or container), grant marketplace users the **Storage Blob Data Reader** role.
3. Disable anonymous blob access and, if desired, disallow shared key/SAS authorization on the storage account.

### Per-user configuration

1. In **Settings → Marketplace**, add (or edit) the private source with the plain registry URL — no SAS token:

    ```text
    https://<storage-account>.blob.core.windows.net/pptb-tools/registry.json
    ```

2. Enable **Entra sign-in** on the source and enter the **application (client) ID** from the admin's app registration. The **tenant ID** is optional — when omitted, the app discovers it from the storage account's `WWW-Authenticate` challenge. These fields only appear when the registry URL is hosted on an Azure Blob Storage endpoint (`*.blob.core.windows.net` and sovereign-cloud equivalents); they are hidden and ignored for other hosts.
3. Ensure every `downloadUrl` in the registry is on the **same host** as the registry URL. Bearer tokens are only ever attached to HTTPS requests to that host and are never forwarded across redirects to other hosts.

### Sign-in behavior

- Entra authentication is only accepted for HTTPS Azure Blob Storage URLs (public, US Government, and China clouds), including when settings are imported or edited outside the UI.
- Background registry and catalog loads only attempt **silent** token acquisition. When an interactive sign-in is needed, the marketplace shows a banner naming the source with a **Sign in** button; the browser only opens when the user selects it.
- The signed-in account is persisted (encrypted) per source, so subsequent loads are silent.
- If a guest account receives a challenge for a different tenant and silent authentication fails, the sign-in-required message identifies the Tenant ID to enter in Settings before signing in again.
- The Extensions → Browse view shares the same source sign-in: signing in from the Marketplace banner also authenticates the extension catalog and extension downloads.
- HTTP 403 after sign-in means the account lacks data-plane access — check the **Storage Blob Data Reader** role assignment.

## Notes

- The app merges marketplace sources in order and gives private sources precedence over the built-in marketplace for duplicate tool IDs.
- If a source URL is invalid, unreachable, returns a non-200 status, times out (20 seconds), or returns invalid JSON, the app continues with the other enabled sources and shows a banner above the marketplace tool list naming the failed source and the reason. If every enabled source fails, the marketplace shows the error with **Retry** and **Copy details**. Failures are captured in Sentry with only the error code or HTTP status; the source URL, host, label, and error message are never sent.
- The built-in marketplace URL is derived from the configured Azure Blob environment value when available.

## Troubleshooting

If the private marketplace does not appear as expected:

- Verify the registry URL is reachable from the machine running the app.
- Confirm the endpoint returns HTTP 200 and valid JSON.
- Check that the JSON uses the expected `tools` array format.
- Ensure the source is enabled in settings.
- For Entra-authenticated sources, a "Sign-in required" banner entry means silent authentication failed — select **Sign in** next to the source in the Marketplace view. An HTTP 403 afterwards means the account lacks the Storage Blob Data Reader role.
- Confirm the tool IDs are unique or that private sources are intended to override the built-in marketplace entries.
- If the tool shows a blank "by" label, confirm the tool entry includes `authors` (array or comma-separated string).
