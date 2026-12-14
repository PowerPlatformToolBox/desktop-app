# @pptb/types

TypeScript type definitions for Power Platform ToolBox APIs, plus a built-in CLI validator that checks your tool's `package.json` against the official review criteria before you publish to npm.

- [@pptb/types](#pptbtypes)
    - [Installation](#installation)
    - [Tool Validation](#tool-validation)
        - [Quick start](#quick-start)
        - [CLI options](#cli-options)
        - [What is validated](#what-is-validated)
            - [pptb.config.json (optional)](#pptbconfigjson-optional)
    - [Additional Headers and Batch Operations](#additional-headers-and-batch-operations)
    - [Overview](#overview)
    - [Usage](#usage)
        - [Include all type definitions](#include-all-type-definitions)
        - [Include specific API types](#include-specific-api-types)
    - [ToolBox API Examples](#toolbox-api-examples)
        - [Connections](#connections)
        - [Utilities](#utilities)
        - [Terminal Operations](#terminal-operations)
        - [Native Workers](#native-workers)
        - [Events](#events)
        - [Inter-Tool Invocation](#inter-tool-invocation)
            - [Caller: launching another tool with prefill data](#caller-launching-another-tool-with-prefill-data)
            - [Caller: tag-based capability discovery](#caller-tag-based-capability-discovery)
            - [Caller: tag-based capability discovery](#caller-tag-based-capability-discovery-1)
            - [Callee: reading prefill data and returning a result](#callee-reading-prefill-data-and-returning-a-result)
            - [Declaring your invocation contract](#declaring-your-invocation-contract)
    - [Dataverse API Examples](#dataverse-api-examples)
        - [CRUD Operations](#crud-operations)
        - [FetchXML Queries](#fetchxml-queries)
        - [Metadata Operations](#metadata-operations)
        - [Execute Actions/Functions](#execute-actionsfunctions)
        - [Deploy Solutions](#deploy-solutions)
    - [Power Platform API Examples](#power-platform-api-examples)
        - [Using Power Apps API](#using-power-apps-api)
        - [Using Power Automate API](#using-power-automate-api)
        - [Using Environment Management API](#using-environment-management-api)
        - [Using Governance API](#using-governance-api)
        - [Available Categories](#available-categories)
    - [API Reference](#api-reference)
        - [ToolBox API (`window.toolboxAPI`)](#toolbox-api-windowtoolboxapi)
            - [Connections](#connections-1)
            - [Utils](#utils)
            - [Terminal](#terminal)
            - [Workers](#workers)
            - [Events](#events-1)
            - [Invocation](#invocation)
        - [Dataverse API (`window.dataverseAPI`)](#dataverse-api-windowdataverseapi)
            - [CRUD Operations](#crud-operations-1)
            - [Query Operations](#query-operations)
            - [Metadata Operations](#metadata-operations-1)
            - [Advanced Operations](#advanced-operations)
        - [Power Platform API (`window.powerplatformAPI`)](#power-platform-api-windowpowerplatformapi)
            - [Category Methods](#category-methods)
        - [Security Notes](#security-notes)
    - [Publishing the package to npm](#publishing-the-package-to-npm)
    - [License](#license)

## Installation

The local development package also includes `financeOperationsAPI.d.ts` for Dynamics 365 Finance & Operations OData. Declare `features.connectionTypes: ["financeOperations"]` in your tool package and reference `@pptb/types/financeOperationsAPI`. This API is available on the desktop app's `finops-connection` branch; the updated package has not been published. See the [F&O testing and API guide](../../docs/FINANCE_OPERATIONS_MANUAL_TESTING.md) for authentication, paging, composite keys, and a sample tool.

The local `ToolPackageFeatures` contract also supports opt-in `connections: { slots: [...] }` with per-slot `label`, `connectionTypes` and `required`. Integer and `{ min, max }` declarations remain the default/fallback; existing tools need no migration. Explicit slots have fixed zero-based targets and retain optional null holes. Move product choices into the slots and remove tool-level `connectionTypes` when adopting this form. See the [connection author guide](../../docs/N_CONNECTION_TOOL_AUTHOR_GUIDE.md#declare-fixed-typed-slots) and [mixed-product example](https://github.com/OliverFlint/pptb-sample-tools/blob/main/FinOps/dataverse-finance-operations/README.md). Typed manifests require the coordinated supporting app/types/validator release and its actual `features.minAPI`; desktop release **1.3.0** is selected; declare `features.minAPI: "1.3.0"`. Types/validator package versions and publication remain pending.

```bash
npm install --save-dev @pptb/types
```

## Azure Resource Manager and Microsoft Graph

PPTB 1.2.9 builds containing Azure API support expose standalone `window.azureAPI.arm` and
`window.azureAPI.graph`. Enable each optional resource on the existing Dataverse connection;
the host acquires separate tokens using that connection's authentication and proxy settings.
No token or secret is exposed to tool JavaScript.

Declare `features.apis` (e.g. `{ "arm": { "required": true }, "graph": { "required": false, "scopes": ["User.Read"] } }`) and call the resource's
`authenticate()` from a user action for host confirmation. Only read-only GETs and validated
subscription Cost Query POSTs are supported. The original `1.2.9-beta.0` did not contain these types.

`required` defaults to false and controls connection-selector guidance, not whether access is granted.
Use `pp: { "required": true }` for Power Platform requirements. Existing
`features.enabledForPowerPlatformAPI` is deprecated but remains supported for backward compatibility.
Validation warns when it is supplied (true or false); migrate to `features.apis.pp.required` with the same boolean value.
The connection enablement flag of the same name is not deprecated;
conflicting legacy/new PP declarations are rejected. ARM and Graph use only `features.apis`.

See the [setup/API guide](https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/AZURE_API.md),
[public declarations](./azureAPI.d.ts), and [daily-cost example](./examples/azure-costs.ts).

## Tool Validation

The `@pptb/types` package ships with a `pptb-validate` binary that validates your tool's `package.json` against the **same rules** used by the official Power Platform ToolBox review process. Running it before publishing helps you catch configuration problems early, reduces failed reviews, and avoids publishing unnecessary npm versions.

### Quick start

Add a script to your tool's `package.json`:

```json
{
    "scripts": {
        "validate": "pptb-validate"
    }
}
```

Then run:

```bash
npm run validate
```

You can also run it directly (no script entry needed once `@pptb/types` is installed):

```bash
npx pptb-validate
```

Or point it at a specific file:

```bash
npx pptb-validate path/to/package.json
```

### CLI options

| Option              | Description                                                |
| ------------------- | ---------------------------------------------------------- |
| `--skip-url-checks` | Skip URL reachability checks (faster, works offline)       |
| `--json`            | Print results as a JSON object (suitable for CI pipelines) |
| `--help`, `-h`      | Show help information                                      |

### What is validated

The validator checks every field that the official review pipeline inspects:

| Field                            | Required | Rules                                                                                                                                  |
| -------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------- |
| `name`                           | ✅       | Must be a string                                                                                                                       |
| `version`                        | ✅       | Must be a string                                                                                                                       |
| `displayName`                    | ✅       | Must be a string                                                                                                                       |
| `description`                    | ✅       | Must be a string                                                                                                                       |
| `license`                        | ✅       | Must be one of the approved OSS licenses (MIT, Apache-2.0, BSD-2-Clause, BSD-3-Clause, GPL-2.0, GPL-3.0, LGPL-3.0, ISC, AGPL-3.0-only) |
| `contributors`                   | ✅       | Non-empty array; each entry needs a `name`                                                                                             |
| `configurations.repository`      | ✅       | Valid, reachable URL                                                                                                                   |
| `configurations.readmeUrl`       | ✅       | Valid URL; must **not** be hosted on `github.com` (use `raw.githubusercontent.com`)                                                    |
| `configurations.website`         | ❌       | Valid, reachable URL when provided                                                                                                     |
| `configurations.funding`         | ❌       | Valid, reachable URL when provided                                                                                                     |
| `icon`                           | ❌       | Relative path to a `.svg` file bundled under `dist/`; must not be an HTTP URL or an absolute path                                      |
| `cspExceptions`                  | ❌       | When present: must not be empty; only recognised directives; each directive must be a non-empty array                                  |
| `features.connections`           | ❌       | Number `0..10` for an exact count, or `{ min?, max? }` where `0 <= min <= max <= 10`; defaults to exactly one connection               |
| `features.minAPI`                | ❌       | Valid semver string when provided                                                                                                      |
| `features.multiConnection`       | ❌       | **Deprecated.** Legacy cardinality field; use `features.connections` instead. Required with legacy feature declarations only.          |
| `features.connectionRequirement` | ❌       | **Deprecated.** Legacy required/optional field; use `features.connections` instead.                                                    |

Modern and legacy connection fields must not be combined. `connections: 0` means the tool never uses a connection; `{ "min": 0, "max": 1 }` means a connection is optional. Legacy fields remain supported for existing tools and produce a validation warning.

Examples:

```json
{ "features": { "connections": 1 } }
{ "features": { "connections": { "min": 1, "max": 5 } } }
{ "features": { "connections": 0 } }
```

#### pptb.config.json (optional)

In addition to `package.json`, the validator automatically checks a `pptb.config.json` file if one is present in the same directory. This file declares tool-to-tool communication contracts and other PPTB-specific metadata.

| Field                               | Required | Rules                                                                                                                                                                                                                              |
| ----------------------------------- | -------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invocation.version`                | ✅\*\*   | Must be a valid **semantic version** string (e.g. `"1.0.0"`). Tool developers own this version and bump it when the invocation contract changes.                                                                                   |
| `invocation.capabilities`           | ❌       | Array of non-empty string tags (e.g. `["entity-picker"]`). Used by callers to discover this tool via `findToolsByCapability`.                                                                                                      |
| `invocation.prefill`                | ❌       | JSON-schema-style object describing data callers can pre-populate                                                                                                                                                                  |
| `invocation.prefill.properties`     | ❌       | Map of property names to `{ type?, enum?, items? }` descriptors                                                                                                                                                                    |
| `invocation.returnTopic`            | ❌       | JSON-schema-style object describing the data this tool returns to its caller                                                                                                                                                       |
| `invocation.returnTopic.properties` | ❌       | Map of property names to `{ type?, enum?, items? }` descriptors                                                                                                                                                                    |
| `agents`                            | ❌       | Top-level agent contract for external automation; when present, must include `version` and may include `invokable`, `modes`, `defaultMode`, `timeoutMS`, `headless`, `executionModes`, `defaultExecutionMode`, and `headlessEntry` |
| `agents.version`                    | ✅       | Must be a valid semantic version string (e.g. `1.0.0`)                                                                                                                                                                             |
| `agents.invokable`                  | ❌       | Boolean indicating whether an external (non-PPTB) automation agent may launch this tool programmatically                                                                                                                           |
| `agents.modes`                      | ❌       | Array of supported invocation modes (`"one-way"`, `"two-way"`)                                                                                                                                                                     |
| `agents.defaultMode`                | ❌       | Default mode when the agent does not request one explicitly                                                                                                                                                                        |
| `agents.timeoutMS`                  | ❌       | Optional timeout hint in milliseconds for two-way calls                                                                                                                                                                            |
| `agents.executionModes`             | ❌       | Array of supported execution modes (`"windowed"`, `"headless"`)                                                                                                                                                                    |
| `agents.defaultExecutionMode`       | ❌       | Currently ignored: headless is used whenever supported and windowed is the backup. May be removed in a future release                                                                                                              |
| `agents.headlessEntry`              | ❌       | Path to the compiled automated runtime entry point                                                                                                                                                                                 |

> \*\* Required only when the `invocation` object is present.

**Example `pptb.config.json`:**

```json
    "invocation": {
        "version": "1.0.0",
        "capabilities": ["entity-picker"],
        "prefill": {
            "properties": {
                "entityName": { "type": "string" },
                "attributes": { "type": "array", "items": { "type": "string" } }
            }
        },
        "returnTopic": {
            "properties": {
                "result": { "type": "object" },
                "status": { "type": "string", "enum": ["success", "cancelled", "error"] },
                "error": { "type": "string" }
            }
        }
    },
    "agents": {
        "version": "1.0.0",
        "headless": false,
        "invokable": true,
        "modes": ["one-way", "two-way"],
        "defaultMode": "two-way",
        "timeoutMS": 12000
    }
}
```

## Additional Headers and Batch Operations

Network-backed `dataverseAPI` methods accept optional additional headers as their final argument. The desktop app shows the exact header names and values for user consent before sending the first request. Users can allow the request once, allow all future Dataverse headers for that tool, or reject it.

```typescript
await dataverseAPI.update("account", accountId, { name: "Contoso" }, "primary", {
    "If-Match": "*",
    Prefer: "return=minimal",
});

const results = await dataverseAPI.executeBatch([
    { method: "GET", url: "accounts?$select=name&$top=5" },
    { method: "DELETE", url: `contacts(${contactId})`, headers: { "If-Match": "*" } },
]);

await dataverseAPI.executeTransaction([
    { method: "POST", url: "accounts", body: { name: "Contoso" } },
    { method: "POST", url: "contacts", body: { firstname: "Ada" } },
]);
```

`executeBatch` returns an ordered result for every operation, including status, response headers, and an optional body. `executeTransaction` uses one atomic changeset and accepts write operations only. Batch URLs must be relative to the assigned Dataverse connection.

Headless tools can use additional headers only after the user has granted persistent access during a windowed request.

## Overview

The `@pptb/types` package provides TypeScript definitions for three main APIs:

1. **ToolBox API** (`window.toolboxAPI`) - Core platform features (connections, utilities, terminals, events)
2. **Dataverse API** (`window.dataverseAPI`) - Microsoft Dataverse Web API operations
3. **Power Platform API** (`window.powerplatformAPI`) - Power Platform Admin APIs with generic HTTP methods

## Usage

### Include all type definitions

```typescript
/// <reference types="@pptb/types" />

// All APIs are now available
const toolbox = window.toolboxAPI;
const dataverse = window.dataverseAPI;
const powerplatform = window.powerplatformAPI;
```

### Include specific API types

```typescript
// Only ToolBox API types
/// <reference types="@pptb/types/toolboxAPI" />

// Only Dataverse API types
/// <reference types="@pptb/types/dataverseAPI" />

// Only Power Platform API types
/// <reference types="@pptb/types/powerplatformAPI" />
```

## ToolBox API Examples

The ToolBox API provides organized namespaces for different functionality:

### Connections

Declare an exact count or range with `features.connections`, for example `3`, `{ "min": 0, "max": 3 }`, or `{ "min": 1, "max": 4 }`. Exact `0` means no connections. Counts are bounded to 0–10; object defaults are min 1 and max equal to the resolved min. Remove the deprecated `multiConnection` and `connectionRequirement` fields when migrating; existing legacy-only tools remain supported.

```typescript
const slots = await toolboxAPI.connections.getConnections();
const third = await toolboxAPI.connections.getConnection(2);
if (third) {
    const records = await dataverseAPI.queryData("accounts?$select=name&$top=5", 2);
}
```

Targets are zero-based; `"primary"` and `"secondary"` alias 0 and 1. Null slots retain their positions, so never filter the array before routing requests. `getSecondaryConnection()` is deprecated but supported; use `getConnection(1)` or `(await getConnections())[1]`. See the [connection-slot author guide](https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/N_CONNECTION_TOOL_AUTHOR_GUIDE.md) for migration and lifecycle examples.

```typescript
// Get the active Dataverse connection
const connection = await toolboxAPI.connections.getActiveConnection();
if (connection) {
    console.log("Connected to:", connection.url);
    console.log("Environment:", connection.environment);
}
```

### Utilities

```typescript
// Show a notification
await toolboxAPI.utils.showNotification({
    title: "Success",
    body: "Operation completed successfully",
    type: "success",
    duration: 3000,
});

// Copy to clipboard
await toolboxAPI.utils.copyToClipboard("Text to copy");

// Save a file
const filePath = await toolboxAPI.utils.saveFile("output.json", JSON.stringify(data, null, 2));
if (filePath) {
    console.log("File saved to:", filePath);
}

// Select a folder for exporting assets
const targetFolder = await toolboxAPI.utils.selectPath({
    type: "folder",
    title: "Choose export directory",
    defaultPath: "/Users/me/Downloads",
});
if (!targetFolder) {
    console.log("User canceled folder selection");
}

// Get current theme
const theme = await toolboxAPI.utils.getCurrentTheme();
console.log("Current theme:", theme); // "light" or "dark"

// Execute multiple operations in parallel
const [account, contact, opportunities] = await toolboxAPI.utils.executeParallel(
    dataverseAPI.retrieve("account", accountId, ["name"]),
    dataverseAPI.retrieve("contact", contactId, ["fullname"]),
    dataverseAPI.fetchXmlQuery(opportunityFetchXml),
);
console.log("All data fetched:", account, contact, opportunities);

// Show loading screen during operations
await toolboxAPI.utils.showLoading("Processing data...");
try {
    // Perform operations
    await processData();
} finally {
    // Always hide loading
    await toolboxAPI.utils.hideLoading();
}
```

### Terminal Operations

```typescript
// Create a terminal (tool ID is automatically determined)
const terminal = await toolboxAPI.terminal.create({
    name: "My Terminal",
    cwd: "/path/to/directory",
});

// Execute a command (most commands are allowed; shells and privilege-escalation tools are blocked)
const result = await toolboxAPI.terminal.execute(terminal.id, "pac auth list");
console.log("Exit code:", result.exitCode);
console.log("Output:", result.output);

// List all terminals for this tool
const terminals = await toolboxAPI.terminal.list();

// Close a terminal
await toolboxAPI.terminal.close(terminal.id);
```

### Native Workers

If a tool declares a .NET worker in `pptb.config.json`, connect to it through
`toolboxAPI.workers.connect()`. PPTB owns process startup, consent, JSON-RPC
framing, readiness, request correlation, cancellation and cleanup. Tool code only
registers any worker-to-tool callbacks it needs, then calls worker methods by
name:

```typescript
const worker = await toolboxAPI.workers.connect("sample", {
    requests: {
        "dataverse/fetchXml": async (params, context) => {
            if (context.isCancellationRequested) throw new Error("Request cancelled");
            const fetchXml = String(params);
            const result = await dataverseAPI.fetchXmlQuery(fetchXml);
            if (context.isCancellationRequested) throw new Error("Request cancelled");
            return { value: result.value };
        },
    },
    notifications: {
        progress: (message) => setStatus(String(message)),
    },
});

await worker.ready;
const result = await worker.request("query", fetchXml);
await worker.stop();
```

Use `worker.cancel()` to cancel outstanding requests. `worker.stop()` waits for
PPTB's verified process cleanup; if it rejects, keep the session and let the user
retry stop rather than claiming the worker was stopped. Workers are trusted
native code running as the current OS user, not sandboxed. Do not send tokens or
credential material to them; implement narrowly scoped reverse requests through
PPTB APIs instead.

### Events

```typescript
// Subscribe to events
toolboxAPI.events.on((event, payload) => {
    console.log("Event:", payload.event, "Data:", payload.data);

    switch (payload.event) {
        case "connection:updated":
            console.log("Connection updated:", payload.data);
            break;
        case "terminal:output":
            console.log("Terminal output:", payload.data);
            break;
    }
});

// Get event history
const history = await toolboxAPI.events.getHistory(10); // Last 10 events
```

### Inter-Tool Invocation

Tools can launch one another and pass data between them using the `invocation` namespace.

#### Caller: launching another tool with prefill data

```typescript
// Tool A – launches the entity-picker tool and waits for a selection
// The callee automatically inherits this tool's FXS connection
const result = await toolboxAPI.invocation.launchTool("@my-org/entity-picker", { entityName: "account", allowMultiSelect: false });

if (result !== null) {
    console.log("Selected record id:", (result as { selectedId: string }).selectedId);
} else {
    // User dismissed the picker (closed window or clicked "Return to Caller" banner)
}
```

> **One-at-a-time**: only one active callee per caller is supported. A second `launchTool` call while a callee is open throws `"A callee invocation is already in progress"`.

#### Caller: tag-based capability discovery

```typescript
// Find all installed tools that declare the "entity-picker" capability
const pickers = await toolboxAPI.invocation.findToolsByCapability("entity-picker");
if (pickers.length > 0) {
    const picker = pickers[0] as { id: string };
    const result = await toolboxAPI.invocation.launchTool(picker.id, { entityName: "account" });
} else {
    // User dismissed the picker (closed window or clicked "Return to Caller" banner)
}
```

> **One-at-a-time**: only one active callee per caller is supported. A second `launchTool` call while a callee is open throws `"A callee invocation is already in progress"`.

#### Caller: tag-based capability discovery

```typescript
// Find all installed tools that declare the "entity-picker" capability
const pickers = await toolboxAPI.invocation.findToolsByCapability("entity-picker");
if (pickers.length > 0) {
    const picker = pickers[0] as { id: string };
    const result = await toolboxAPI.invocation.launchTool(picker.id, { entityName: "account" });
}
```

#### Callee: reading prefill data and returning a result

```typescript
// Tool B (@my-org/entity-picker) – reads the context provided by Tool A
const ctx = await toolboxAPI.invocation.getLaunchContext();
if (ctx) {
    const entityName = ctx.entityName as string; // "account"
    // … show records from entityName …

    // When the user makes their selection:
    await toolboxAPI.invocation.returnData({ selectedId: "a1b2c3...", selectedName: "Contoso" });
    // PPTB automatically closes this window after delivering the result
}
```

> **Tip:** A tool that was _not_ launched by another tool receives `null` from `getLaunchContext()`.  
> Use this to show a standalone UI or redirect accordingly.

> **Auto-close**: after calling `returnData`, PPTB automatically closes the callee window. The callee does **not** need to close itself.

> **Banner early-return**: PPTB injects a "Return to [CallerToolName]" banner in the callee window. If the user clicks it before `returnData` is called, the caller's Promise resolves with `null` and the callee window is closed.

#### Declaring your invocation contract

Add a `pptb.config.json` alongside your `package.json` to tell callers what data you expect and return:

```json
{
    "invocation": {
        "version": "1.0.0",
        "capabilities": ["entity-picker"],
        "prefill": {
            "properties": {
                "entityName": { "type": "string" },
                "allowMultiSelect": { "type": "boolean" }
            }
        },
        "returnTopic": {
            "properties": {
                "selectedId": { "type": "string" },
                "selectedName": { "type": "string" }
            }
        }
    }
}
```

Run `pptb-validate` to validate both `package.json` and `pptb.config.json` at once.

## Connection Providers

Connection provider extensions are separate from tools. Declare `"pptbExtensionKind": "connection-provider"` and a non-empty `pptbConnectionProviders` array in `package.json`; tools cannot declare either field. Use `ExtensionKind` and `ExtensionPackageManifest` for supported extensions, and `ConnectionProviderPackageManifest`, `ConnectionProvider`, `ConnectionProviderHost`, and related types for provider-specific contracts. These types are exported from `@pptb/types`; extension and provider types can also be imported from `@pptb/types/extension` and `@pptb/types/connectionProvider`, respectively. Connection providers are currently the only supported extension kind. Run `pptb-validate` from the package root to validate the manifest and provider module files. Public marketplace packages must bundle their runtime dependencies. For the full contract, see [docs/CONNECTION_PROVIDERS.md](https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/CONNECTION_PROVIDERS.md).

## Dataverse API Examples

The Dataverse API provides direct access to Microsoft Dataverse operations:

### CRUD Operations

```typescript
// Create a record
const result = await dataverseAPI.create("account", {
    name: "Contoso Ltd",
    emailaddress1: "info@contoso.com",
    telephone1: "555-0100",
});
console.log("Created account ID:", result.id);

// Retrieve a record
const account = await dataverseAPI.retrieve("account", result.id, ["name", "emailaddress1", "telephone1"]);
console.log("Account name:", account.name);

// Update a record
await dataverseAPI.update("account", result.id, {
    name: "Updated Account Name",
    description: "Updated description",
});

// Delete a record
await dataverseAPI.delete("account", result.id);
```

### FetchXML Queries

```typescript
const fetchXml = `
<fetch top="10">
  <entity name="account">
    <attribute name="name" />
    <attribute name="emailaddress1" />
    <filter>
      <condition attribute="statecode" operator="eq" value="0" />
    </filter>
    <order attribute="name" />
  </entity>
</fetch>
`;

const result = await dataverseAPI.fetchXmlQuery(fetchXml);
console.log(`Found ${result.value.length} records`);
result.value.forEach((record) => {
    console.log(record.name);
});
```

### Metadata Operations

```typescript
// Get entity metadata
const metadata = await dataverseAPI.getEntityMetadata("account");
console.log("Display Name:", metadata.DisplayName?.LocalizedLabels[0]?.Label);
console.log("Attributes:", metadata.Attributes?.length);

// Get all entities
const allEntities = await dataverseAPI.getAllEntitiesMetadata();
console.log(`Total entities: ${allEntities.value.length}`);
```

### Execute Actions/Functions

```typescript
// Execute WhoAmI function
const whoAmI = await dataverseAPI.execute({
    operationName: "WhoAmI",
    operationType: "function",
});
console.log("User ID:", whoAmI.UserId);

// Execute bound action
const result = await dataverseAPI.execute({
    entityName: "account",
    entityId: accountId,
    operationName: "CalculateRollupField",
    operationType: "action",
    parameters: {
        FieldName: "total_revenue",
    },
});

// Publish customizations for the active environment
await dataverseAPI.publishCustomizations();

// Publish only a specific table (in this case, the account table)
await dataverseAPI.publishCustomizations("account");
```

### Deploy Solutions

```typescript
// Read solution file (returns Buffer/Uint8Array depending on runtime)
const solutionFile = await toolboxAPI.fileSystem.readBinary("/path/to/MySolution.zip");

// Deploy solution with default options (binary input is accepted)
const result = await dataverseAPI.deploySolution(solutionFile);
console.log("Solution deployment started. Import Job ID:", result.ImportJobId);

// Deploy solution with custom options using the same binary payload
const customResult = await dataverseAPI.deploySolution(solutionFile, {
    publishWorkflows: true,
    overwriteUnmanagedCustomizations: false,
    skipProductUpdateDependencies: false,
    convertToManaged: false,
});
console.log("Import Job ID:", customResult.ImportJobId);

// Deploy with a specific import job ID using an explicitly encoded base64 string
const importJobId = crypto.randomUUID();
const base64Content = btoa(String.fromCharCode(...new Uint8Array(solutionFile)));
const trackedResult = await dataverseAPI.deploySolution(base64Content, {
    importJobId,
    publishWorkflows: true,
});
console.log("Tracking import with job ID:", trackedResult.ImportJobId);

// Track the import progress
const status = await dataverseAPI.getImportJobStatus(result.ImportJobId);
console.log("Import progress:", status.progress + "%");
console.log("Started:", status.startedon);

// Poll for completion
async function waitForImport(importJobId: string) {
    while (true) {
        const status = await dataverseAPI.getImportJobStatus(importJobId);
        console.log(`Progress: ${status.progress}%`);

        if (status.completedon) {
            console.log("Import completed at:", status.completedon);
            if (status.data) {
                console.log("Import details:", status.data);
            }
            break;
        }

        // Wait 2 seconds before checking again
        await new Promise((resolve) => setTimeout(resolve, 2000));
    }
}

await waitForImport(result.ImportJobId);
```

> **Note:** `deploySolution` automatically supplies `PublishWorkflows` and `OverwriteUnmanagedCustomizations` with a default value of `false` when you do not specify them, aligning with Dataverse's ImportSolution requirements.

## Power Platform API Examples

The Power Platform API provides generic HTTP methods for all Power Platform Admin API categories:

### Using Power Apps API

```typescript
// Get an admin app
const app = await powerplatformAPI.PowerApps.Get("environments/{environmentId}/apps/{app}?api-version=2024-10-01");

// List all apps in an environment
const apps = await powerplatformAPI.PowerApps.Get("environments/{environmentId}/apps?api-version=2024-10-01");

// Create a new app
await powerplatformAPI.PowerApps.Post("environments/{environmentId}/apps?api-version=2024-10-01", {
    name: "My App",
    environmentId: "{environmentId}",
});

// Update an app
await powerplatformAPI.PowerApps.Patch("environments/{environmentId}/apps/{appId}?api-version=2024-10-01", {
    name: "Updated App Name",
});

// Delete an app
await powerplatformAPI.PowerApps.Delete("environments/{environmentId}/apps/{appId}?api-version=2024-10-01");
```

### Using Power Automate API

```typescript
// List flows
const flows = await powerplatformAPI.PowerAutomate.Get("environments/{environmentId}/flows?api-version=2024-10-01");

// Get flow details
const flow = await powerplatformAPI.PowerAutomate.Get("environments/{environmentId}/flows/{flowId}?api-version=2024-10-01");
```

### Using Environment Management API

```typescript
// List environments
const environments = await powerplatformAPI.EnvironmentManagement.Get("environments?api-version=2024-10-01");

// Get environment details
const env = await powerplatformAPI.EnvironmentManagement.Get("environments/{environmentId}?api-version=2024-10-01");
```

### Using Governance API

```typescript
// Get governance data
const data = await powerplatformAPI.Governance.Get("environments/{environmentId}/governance?api-version=2024-10-01");
```

### Raw Responses and Binary Downloads

Requires PPTB **1.2.9 or later** and `@pptb/types` **1.2.9 or later**. Set
`features.minAPI` to `"1.2.9"` (or a newer version required by your tool).
No new manifest feature or CSP exception is needed. Older builds, including
prereleases without this capability, do not provide `Raw`.

Opt in per call by adding `.Raw`. Existing parsed methods are unchanged:

```typescript
const client = powerplatformAPI.EnvironmentManagement;
const parsed = await client.Get(path);
const response = await client.Raw.Get(path);

response.status; // HTTP status code
response.headers["location"]; // Header names are always lowercase
response.headers["retry-after"]; // Delay-seconds or HTTP-date, if supplied
response.headers["content-type"];
response.body; // Uint8Array; zero-length for an empty response
```

`Raw` provides `Get`, `Post`, `Put`, `Patch`, and `Delete` with the same argument
order as their parsed counterparts. All accept a final optional
`{ requireDelegatedAuthentication: true }` argument. Connection targets support
`"primary"`, `"secondary"`, and zero-based numeric slots.

The following illustrates the individual requests in an asynchronous export
workflow; `exportPath` and the operation status fields depend on the endpoint:

```typescript
const client = powerplatformAPI.EnvironmentManagement;
const target = "primary";
const options = { requireDelegatedAuthentication: true };
const started = await client.Raw.Post(exportPath, parameters, target, undefined, options);
// An empty 202 body is valid. Read Location and Retry-After, not JSON.
const location = started.headers["location"];
if (!location) throw new Error("The service did not return an operation location.");

// Wait according to Retry-After before each poll; repeat until the operation succeeds.
const operation = await client.Raw.Get(location, target, undefined, options);
const progress = JSON.parse(new TextDecoder().decode(operation.body));

// Only after checking the endpoint-specific succeeded state:
const downloadLocation = operation.headers["location"];
if (!downloadLocation) throw new Error("The service did not return a download location.");
const download = await client.Raw.Get(downloadLocation, target, undefined, options);
const compressedBytes = download.body;
```

Keep the same connection target and delegated requirement throughout the workflow.
The host uses and refreshes the connection's Power Platform token; tokens are never
returned to the tool. A delegated requirement rejects app-only connections for
that request without disabling app-only authentication on other APIs.

Every supplied location is validated **before authentication**: HTTPS, exact host
`api.powerplatform.com`, default HTTPS port, and the same category namespace.
Embedded credentials, fragments, ambiguous paths, and namespace escapes are
rejected. Redirects are not followed automatically. Authorization, host routing,
and framing headers are host-managed and cannot be overridden on raw requests.

`Retry-After` may contain delay-seconds or an HTTP-date. For example:

```typescript
function retryDelayMs(value: string): number {
    if (/^\d+$/.test(value)) return Number(value) * 1000;
    const deadline = Date.parse(value);
    if (!Number.isFinite(deadline)) throw new Error("Invalid Retry-After header.");
    return Math.max(0, deadline - Date.now());
}
```

Use the endpoint's documented polling interval when this header is absent, and
provide a timeout/cancellation policy rather than polling indefinitely.

Binary bodies are not decoded or decompressed automatically. An
`application/gzip` file remains gzip bytes even without `Content-Encoding`.
To decode one in a tool renderer:

```typescript
const stream = new Blob([new Uint8Array(compressedBytes)]).stream().pipeThrough(new DecompressionStream("gzip"));
const text = await new Response(stream).text();
// Use text directly for CSV, or JSON.parse(text) for JSON.
```

Raw methods reject non-2xx responses with a **plain object**, not an `Error`
instance, so HTTP metadata survives Electron context isolation:

```typescript
try {
    await client.Raw.Get(path);
} catch (error: unknown) {
    if (error && typeof error === "object" && "name" in error && error.name === "PowerPlatformHttpError") {
        const failure = error as PowerPlatformAPI.HttpError;
        // Includes 401, 403, 404, 429, and server errors.
        const status = failure.status;
        const retryAfter = failure.headers["retry-after"];
        const message = failure.message; // API code/message when available
        const bytes = failure.body; // Original error body, including detailed API errors
        // Surface a suitable notification; do not log response contents or sensitive URLs.
    } else {
        // Authentication, target validation, or transport failure; no completed HTTP response.
        // Surface the failure using your existing notification/error handling.
    }
}
```

Response headers with repeated values are joined with `", "`. This API is not a
cookie-management interface. Header values are otherwise retained as received.
The same raw client is available through `window.powerplatformAPI` in renderer tools
and `globalThis.powerplatformAPI` in headless tools.

### Available Categories

The Power Platform API exposes the following categories, each with `Get`, `Post`, `Put`, `Patch`, and `Delete` methods:

- **Analytics** - `https://api.powerplatform.com/analytics`
- **AppManagement** - `https://api.powerplatform.com/appmanagement`
- **Authorization** - `https://api.powerplatform.com/authorization`
- **Connectivity** - `https://api.powerplatform.com/connectivity`
- **CopilotStudio** - `https://api.powerplatform.com/copilotstudio`
- **Dynamics** - `https://api.powerplatform.com/dynamics`
- **EnvironmentManagement** - `https://api.powerplatform.com/environmentmanagement`
- **Governance** - `https://api.powerplatform.com/governance`
- **Licensing** - `https://api.powerplatform.com/licensing`
- **PowerApps** - `https://api.powerplatform.com/powerapps`
- **PowerAutomate** - `https://api.powerplatform.com/powerautomate`
- **PowerPages** - `https://api.powerplatform.com/powerpages`
- **ResourceQuery** - `https://api.powerplatform.com/resourcequery`
- **UserManagement** - `https://api.powerplatform.com/usermanagement`
- **WorkflowAgents** - `https://api.powerplatform.com/workflowagents`

## API Reference

The Power Platform ToolBox exposes the ToolBox, Dataverse, Power Platform and optional Azure/Graph APIs to tools.

### Azure API in MCP headless tools

`globalThis.azureAPI` and `window.azureAPI` provide the same typed read-only ARM/Graph clients during `invokeHeadless`. Declare `features.apis.arm` and/or `features.apis.graph` and enable those APIs on the invocation's saved Dataverse connection. Resource authentication occurs on demand in the host, like Power Platform API authentication: no additional PPTB approval dialog, but Entra sign-in/consent may require interaction. Tokens are not exposed.

Connection slots, cancellation, pagination, structured diagnostics and connection-change events work in both run styles. Azure clients and page handles are invocation-bound. See [Azure API setup and headless execution](https://github.com/PowerPlatformToolBox/desktop-app/blob/main/docs/AZURE_API.md).

### ToolBox API (`window.toolboxAPI`)

Core platform features organized into namespaces:

#### Connections

- **getConnections()**: Promise<Array<Connection | null>>
    - Returns configured slots, preserving null gaps; not necessarily padded to the declared maximum.
- **getConnection(target: "primary" | "secondary" | number)**: Promise<Connection | null>
    - Gets one slot by zero-based index or legacy alias. Unassigned slots return null; negative/fractional targets reject.
- **getSecondaryConnection()**: Promise<Connection | null>
    - Deprecated compatibility adapter; prefer `getConnection("secondary")`.

- **getActiveConnection()**: Promise<Connection | null>
    - Returns the currently active connection or null if none is active
    - Includes `enabledForPowerPlatformAPI` so tools can decide whether to use Power Platform API

#### Utils

- **showNotification(options: NotificationOptions)**: Promise<void>
    - Displays a ToolBox notification. `options.type` supports `info | success | warning | error` and `duration` in ms (0 = persistent)

- **copyToClipboard(text: string)**: Promise<void>
    - Copies the provided text into the system clipboard

- **saveFile(defaultPath: string, content: any)**: Promise<string | null>
    - Opens a save dialog and writes the content. Returns the saved file path or null if canceled

- **selectPath(options?: SelectPathOptions)**: Promise<string | null>
    - Opens a native dialog to select either a file or folder (defaults to file)
    - Supports custom titles, button labels, default paths, and filters when selecting files
    - Returns the selected path or null if the user cancels

- **getCurrentTheme()**: Promise<"light" | "dark">
    - Returns the current UI theme setting

- **executeParallel(...operations)**: Promise<T[]>
    - Executes multiple async operations in parallel using Promise.all
    - Accepts promises or functions that return promises as variadic arguments
    - Returns an array of results in the same order as the operations
    - Example:
        ```typescript
        const [account, contact, opportunities] = await toolboxAPI.utils.executeParallel(
            dataverseAPI.retrieve("account", id1),
            dataverseAPI.retrieve("contact", id2),
            dataverseAPI.fetchXmlQuery(fetchXml),
        );
        ```

#### Terminal

- **create(options: TerminalOptions)**: Promise<Terminal>
    - Creates a new terminal attached to the tool (tool ID is auto-determined)
    - Uses the preferred shell specified via `TerminalOptions.shell` if it is installed on the machine, otherwise falls back to the system default shell

- **execute(terminalId: string, command: string)**: Promise<TerminalCommandResult>
    - Executes a command in the specified terminal and returns its result
    - Only commands that are **not** on the blocked list are executed; blocked commands are shell interpreters (`bash`, `sh`, `powershell`, `cmd`, etc.) and privilege-escalation tools (`sudo`, `su`, `runas`, etc.)
    - `npx --shell/-c` flags are blocked to prevent shell pivot via npx; unquoted command substitution (`$(…)` and backticks) is also rejected
    - Compound commands using `&&`, `||`, `;`, or `|` are supported — each segment is individually validated against the blocklist

- **close(terminalId: string)**: Promise<void>
    - Closes the specified terminal

- **get(terminalId: string)**: Promise<Terminal | undefined>
    - Gets a single terminal by id, if it exists

- **list()**: Promise<Terminal[]>
    - Lists all terminals created by this tool

- **setVisibility(terminalId: string, visible: boolean)**: Promise<void>
    - Shows or hides the terminal UI for the specified terminal id

#### Workers

- **connect(workerId: string, options?: WorkerSessionOptions)**: Promise<WorkerSession>
    - Starts the declared worker and returns a JSON-RPC session. `ready` resolves after the protocol initialize handshake.
    - `options.requests` registers worker-initiated requests handled by the tool; `options.notifications` handles worker notifications; `options.onExit` observes process termination.
- **WorkerSession.request<Result>(method: string, params?: unknown)**: Promise<Result>
    - Sends a named request to the worker and resolves with its result.
- **WorkerSession.notify(method: string, params?: unknown)**: Promise<void>
    - Sends a notification to the worker.
- **WorkerSession.cancel()**: void
    - Requests cancellation of outstanding requests. Worker and callback cancellation is cooperative.
- **WorkerSession.stop() / dispose()**: Promise<void>
    - Stops the worker and waits for verified cleanup. A failed stop must remain visible and retryable.
- **WorkerSessionOptions.requests** handlers receive `(params, context)`, where `context.isCancellationRequested` and `context.onCancellationRequested()` expose cancellation without exposing transport details.

#### Events

- **getHistory(limit?: number)**: Promise<ToolBoxEventPayload[]>
    - Returns recent ToolBox events for this tool, newest first. Use `limit` to cap the number of entries

- **on(callback: (event: any, payload: ToolBoxEventPayload) => void)**: void
    - Subscribes to ToolBox events
    - Events available:
        - `tool:loaded` - A tool has been loaded
        - `tool:unloaded` - A tool has been unloaded
        - `connection:created` - A new connection was created; data contains allowlisted connection metadata only
        - `connection:updated` - An existing connection was updated; data contains `id` and optional `updates` (allowlisted metadata), `isActive`, or `tokenRefreshed`
        - `connection:deleted` - A connection was deleted; data contains `id` only
        - `notification:shown` - A notification was displayed
        - `terminal:created` - A new terminal was created
        - `terminal:closed` - A terminal was closed
        - `terminal:output` - Terminal produced output
        - `terminal:command:completed` - A terminal command finished executing
        - `terminal:error` - A terminal error occurred

    Connection events are sanitized before broadcasting or retention in event history. Connection metadata is limited to `id`, `name`, `url`, `environment`, `createdAt`, `lastUsedAt`,
    `isActive`, `category`, `environmentColor`, `categoryColor`, `enabledForPowerPlatformAPI`, and `scopesForPowerPlatformAPI`. Credentials, tokens, authentication details, and unknown fields
    are not included. An update that changes only credentials still emits an event with an empty `updates` object.

- **off(callback: (event: any, payload: ToolBoxEventPayload) => void)**: void
    - Removes a previously registered event listener

#### Invocation

- **getLaunchContext()**: Promise\<Record\<string, unknown\> | null\>
    - Returns the prefill data passed by the tool that launched this tool, or `null` when not launched via inter-tool invocation

- **returnData(returnData: Record\<string, unknown\>)**: Promise\<void\>
    - Sends data back to the caller tool and signals completion; PPTB **automatically closes the callee window** after delivery; no-op if not launched by another tool

- **launchTool(targetToolId, prefillData?, options?)**: Promise\<unknown\>
    - Launches the specified tool, optionally with prefill data
    - Returns a Promise that resolves with the data returned by the callee, or `null` if it closes without returning or the user clicks the "Return to Caller" banner
    - The callee inherits the caller's full positional connection array, bounded by its declared maximum; `options.connectionIds` replaces the array and legacy overrides affect only slots 0/1
    - Only one active callee per caller is allowed; throws `"A callee invocation is already in progress"` if a callee is already open
    - Pass `options.noReturn: true` for one-way "Send To" flows; the banner is suppressed entirely for the callee

- **findToolsByCapability(tag: string)**: Promise\<unknown[]\>
    - Returns all installed tools that declare the given capability tag in their `pptb.config.json`

### Dataverse API (`window.dataverseAPI`)

Complete HTTP client for interacting with Microsoft Dataverse:

#### CRUD Operations

- **create(entityLogicalName: string, record: Record<string, unknown>)**: Promise<{id: string, ...}>
    - Creates a new record in Dataverse
    - Returns the created record ID and any returned fields

- **retrieve(entityLogicalName: string, id: string, columns?: string[])**: Promise<Record<string, unknown>>
    - Retrieves a single record by ID
    - Optional columns array to select specific fields

- **update(entityLogicalName: string, id: string, record: Record<string, unknown>)**: Promise<void>
    - Updates an existing record

- **delete(entityLogicalName: string, id: string)**: Promise<void>
    - Deletes a record

#### Query Operations

- **fetchXmlQuery(fetchXml: string)**: Promise<{value: Record<string, unknown>[], ...}>
    - Executes a FetchXML query
    - Returns object with value array containing matching records

- **retrieveMultiple(fetchXml: string)**: Promise<{value: Record<string, unknown>[], ...}>
    - Alias for fetchXmlQuery for backward compatibility

#### Metadata Operations

- **getEntityMetadata(entityLogicalName: string)**: Promise<EntityMetadata>
    - Retrieves metadata for a specific entity

- **getAllEntitiesMetadata()**: Promise<{value: EntityMetadata[]}>
    - Retrieves metadata for all entities

#### Advanced Operations

- **execute(request: ExecuteRequest)**: Promise<Record<string, unknown>>
    - Executes a Dataverse Web API action or function
    - Supports both bound and unbound operations
- **publishCustomizations(tableLogicalName?: string)**: Promise<void>
    - Publishes pending customizations. When `tableLogicalName` is omitted it runs PublishAllXml; otherwise it publishes only the specified table.
- **deploySolution(base64SolutionContent: string | ArrayBuffer | ArrayBufferView, options?: DeploySolutionOptions, connectionTarget?: "primary" | "secondary" | number)**: Promise<{ImportJobId: string}>
    - Deploys (imports) a solution to the Dataverse environment
    - Accepts either a base64-encoded solution zip string or raw binary data (Buffer, ArrayBuffer, Uint8Array)
    - Always supplies `PublishWorkflows` and `OverwriteUnmanagedCustomizations` booleans to Dataverse, defaulting to `false` when you omit them
    - Supports optional parameters for customizing the import (publishWorkflows, overwriteUnmanagedCustomizations, skipProductUpdateDependencies, convertToManaged)
    - Returns an ImportJobId for tracking the import progress
- **getImportJobStatus(importJobId: string, connectionTarget?: "primary" | "secondary" | number)**: Promise<Record<string, unknown>>
    - Gets the status of a solution import job
    - Returns import job details including progress, completion status, and error information
    - Use to track the progress of a solution deployment initiated with deploySolution

### Power Platform API (`window.powerplatformAPI`)

Generic HTTP client for Power Platform Admin APIs covering all categories:

#### Category Methods

`connectionTarget` accepts zero-based numeric slots plus `"primary"` / `"secondary"`. For example, `powerplatformAPI.PowerApps.Get("apps", 2)` routes to slot 3. Calling an API with an unassigned slot returns a missing-connection error.

Each category (Analytics, AppManagement, Authorization, Connectivity, CopilotStudio, Dynamics, EnvironmentManagement, Governance, Licensing, PowerApps, PowerAutomate, PowerPages, ResourceQuery, UserManagement, WorkflowAgents) exposes:

- **Get(path?, connectionTarget?, headers?)**: Promise<PowerPlatformResponse>
    - Makes a GET request to the category endpoint
    - Example: `powerplatformAPI.PowerApps.Get('environments/{environmentId}/apps/{app}?api-version=2024-10-01')`

- **Post(path?, body?, connectionTarget?, headers?)**: Promise<PowerPlatformResponse>
    - Makes a POST request to the category endpoint

- **Put(path?, body?, connectionTarget?, headers?)**: Promise<PowerPlatformResponse>
    - Makes a PUT request to the category endpoint

- **Patch(path?, body?, connectionTarget?, headers?)**: Promise<PowerPlatformResponse>
    - Makes a PATCH request to the category endpoint

- **Delete(path?, connectionTarget?, headers?, body?)**: Promise<PowerPlatformResponse>
    - Makes a DELETE request to the category endpoint

Available categories and their base URLs:

| Category              | Base URL                                              |
| --------------------- | ----------------------------------------------------- |
| Analytics             | `https://api.powerplatform.com/analytics`             |
| AppManagement         | `https://api.powerplatform.com/appmanagement`         |
| Authorization         | `https://api.powerplatform.com/authorization`         |
| Connectivity          | `https://api.powerplatform.com/connectivity`          |
| CopilotStudio         | `https://api.powerplatform.com/copilotstudio`         |
| Dynamics              | `https://api.powerplatform.com/dynamics`              |
| EnvironmentManagement | `https://api.powerplatform.com/environmentmanagement` |
| Governance            | `https://api.powerplatform.com/governance`            |
| Licensing             | `https://api.powerplatform.com/licensing`             |
| PowerApps             | `https://api.powerplatform.com/powerapps`             |
| PowerAutomate         | `https://api.powerplatform.com/powerautomate`         |
| PowerPages            | `https://api.powerplatform.com/powerpages`            |
| ResourceQuery         | `https://api.powerplatform.com/resourcequery`         |
| UserManagement        | `https://api.powerplatform.com/usermanagement`        |
| WorkflowAgents        | `https://api.powerplatform.com/workflowagents`        |

### Security Notes

- **Access Tokens**: Tools do NOT have direct access to access tokens. All Dataverse operations are authenticated automatically by the platform.
- **Connection Context**: Tools only receive the connection URL, not sensitive credentials.
- **Secure Storage**: All tokens and secrets are encrypted and managed by the platform.

For detailed examples and best practices, see the [Dataverse API Documentation](../docs/DATAVERSE_API.md).

## Publishing the package to npm

This is an organization scoped package so use the following command to deploy to npm

```bash
npm publish --access public
```

## License

GPL-3.0
