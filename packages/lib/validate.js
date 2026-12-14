// @ts-check
"use strict";
const { hasConnectionSlotDefinitions, validateConnectionSlotDefinitions } = require("./connectionSlots.js");
const { resolveToolApis } = require("./apiFeatures");

/**
 * Tool validation logic for Power Platform ToolBox tools.
 * Mirrors the validation rules used during the official review process.
 */

/** @typedef {{ name: string; url?: string }} Contributor */
/** @typedef {{ "connect-src"?: string[]; "script-src"?: string[]; "style-src"?: string[]; "img-src"?: string[]; "font-src"?: string[]; "frame-src"?: string[]; "media-src"?: string[] }} CspExceptions */
/** @typedef {{ repository?: string; website?: string; funding?: string; readmeUrl?: string }} Configurations */
/** @typedef {{ label?: string; connectionTypes?: Array<"dataverse" | "financeOperations">; required?: boolean }} ConnectionSlotDefinition */
/** @typedef {{ connections?: number | { min?: number; max?: number } | { slots: ConnectionSlotDefinition[] }; connectionTypes?: Array<"dataverse" | "financeOperations">; multiConnection?: "required" | "optional" | "none"; connectionRequirement?: "required" | "optional"; minAPI?: string; enabledForPowerPlatformAPI?: boolean; apis?: { pp?: { required?: boolean }; arm?: { required?: boolean }; graph?: { required?: boolean; scopes: string[] } } }} Features */
/**
 * @typedef {{
 *   name: string;
 *   version: string;
 *   displayName?: string;
 *   description?: string;
 *   contributors?: Contributor[];
 *   cspExceptions?: CspExceptions;
 *   license?: string;
 *   icon?: string;
 *   configurations?: Configurations;
 *   features?: Features;
 *   pptbExtensionKind?: unknown;
 *   pptbConnectionProviders?: unknown;
 * }} ToolPackageJson
 */
/**
 * @typedef {{
 *   valid: boolean;
 *   errors: string[];
 *   warnings: string[];
 *   packageInfo?: object;
 * }} ValidationResult
 */

/**
 * @typedef {{ type?: string; enum?: string[]; items?: object }} JsonSchemaProperty
 * @typedef {{ properties?: Record<string, JsonSchemaProperty> }} JsonSchemaObject
 * @typedef {{
 *   version: string;
 *   capabilities: string[];
 *   prefill?: JsonSchemaObject;
 *   returnTopic?: JsonSchemaObject;
 * }} InvocationConfig
 * @typedef {{
 *   version: string;
 *   invokable?: boolean;
 *   modes?: ("one-way" | "two-way")[];
 *   defaultMode?: "one-way" | "two-way";
 *   timeoutMS?: number;
 * }} AgentsConfig
 * @typedef {{
 *   invocation?: InvocationConfig;
 *   agents?: AgentsConfig;
 * }} PPTBConfig
 */

// List of approved open source licenses
const APPROVED_LICENSES = ["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "GPL-2.0", "GPL-3.0", "LGPL-3.0", "ISC", "AGPL-3.0-only"];

// Valid multiConnection values
const VALID_MULTI_CONNECTION_VALUES = ["required", "optional", "none"];

// Valid connectionRequirement values
const VALID_CONNECTION_REQUIREMENT_VALUES = ["required", "optional"];

// Semver regex for minAPI validation
const SEMVER_REGEX = /^\d+\.\d+\.\d+(-[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?(\+[0-9a-zA-Z-]+(\.[0-9a-zA-Z-]+)*)?$/;

/**
 * Built-in list of well-known capability tags.
 * Mirrors the entries in the Supabase `capability_tags` table.
 * New tags are added to Supabase first (configurable without a deploy) and are
 * then reflected here in the next package release so offline validation stays current.
 *
 * When a tool declares a tag that is not in this list the validator emits a warning
 * (not an error) so existing tools are not broken by registry updates.
 *
 * **Keep in sync with `BUILT_IN_CAPABILITY_TAGS` in
 * `src/main/managers/toolRegistryManager.ts`.**  Because this file is a standalone
 * Node.js module that cannot import from the Electron/TypeScript source tree, both
 * lists must be updated together whenever a new tag is added.
 */
const KNOWN_CAPABILITY_TAGS = ["fetchxml", "entity-picker", "record-selector", "solution-selector", "webresource-editor", "plugin-inspector", "pcf-control-builder"];

/**
 * Checks if a string is a valid URL.
 * @param {string} url
 * @returns {boolean}
 */
function isValidUrl(url) {
    try {
        new URL(url);
        return true;
    } catch {
        return false;
    }
}

/**
 * Checks if a URL hostname is a GitHub domain.
 * @param {string} url
 * @returns {boolean}
 */
function isGithubDomain(url) {
    try {
        const hostname = new URL(url).hostname.toLowerCase();
        return hostname === "github.com" || hostname.endsWith(".github.com");
    } catch {
        return false;
    }
}

/**
 * Validates an icon path string.
 * @param {string} fieldName
 * @param {string} iconPath
 * @param {string[]} errors
 */
function validateIconPath(fieldName, iconPath, errors) {
    if (iconPath.startsWith("http://") || iconPath.startsWith("https://")) {
        errors.push(`${fieldName} cannot be an HTTP(S) URL - icons must be bundled under dist`);
        return;
    }
    if (iconPath.startsWith("/")) {
        errors.push(`${fieldName} must be a relative path (e.g., 'icon.svg' or 'icons/icon.svg')`);
        return;
    }
    // Reject Windows absolute paths like "C:\..." or "C:/"
    if (/^[a-zA-Z]:/.test(iconPath)) {
        errors.push(`${fieldName} must be a relative path (e.g., 'icon.svg' or 'icons/icon.svg')`);
        return;
    }
    // Reject backslashes — icon paths must use forward slashes
    if (iconPath.includes("\\")) {
        errors.push(`${fieldName} must use forward slashes, not backslashes (e.g., 'icons/icon.svg')`);
        return;
    }
    if (iconPath.includes("..")) {
        errors.push(`${fieldName} cannot contain '..' (path traversal not allowed)`);
        return;
    }
    if (!iconPath.toLowerCase().endsWith(".svg")) {
        errors.push(`${fieldName} must be an SVG file with .svg extension`);
    }
}

/**
 * Checks if a URL is accessible by making a HEAD request.
 * @param {string} url
 * @returns {Promise<boolean>}
 */
async function isUrlAccessible(url) {
    try {
        const response = await fetch(url, { method: "HEAD", redirect: "follow" });
        return response.ok;
    } catch {
        return false;
    }
}

/**
 * Validates a tool's package.json against the official review criteria.
 *
 * @param {ToolPackageJson} packageJson - The parsed package.json object.
 * @param {{ skipUrlChecks?: boolean }} [options] - Validation options.
 * @returns {Promise<ValidationResult>}
 */
async function validatePackageJson(packageJson, options = {}) {
    const { skipUrlChecks = false } = options;
    const errors = /** @type {string[]} */ ([]);
    const warnings = /** @type {string[]} */ ([]);

    if (packageJson.pptbExtensionKind !== undefined || packageJson.pptbConnectionProviders !== undefined) {
        errors.push("Tool packages cannot declare an extension kind or connection providers");
    }

    // Required fields
    if (!packageJson.name || typeof packageJson.name !== "string") {
        errors.push("Package name is required and must be a string");
    }

    if (!packageJson.version || typeof packageJson.version !== "string") {
        errors.push("Package version is required and must be a string");
    }

    if (!packageJson.displayName || typeof packageJson.displayName !== "string") {
        errors.push("displayName is required and must be a string");
    }

    if (!packageJson.description || typeof packageJson.description !== "string") {
        errors.push("description is required and must be a string");
    }

    // License validation
    if (!packageJson.license) {
        errors.push("license is required");
    } else if (!APPROVED_LICENSES.includes(packageJson.license)) {
        errors.push(`License "${packageJson.license}" is not in the approved list. Approved licenses: ${APPROVED_LICENSES.join(", ")}`);
    }

    // Icon validation (optional, but must be a relative SVG path if provided)
    if (packageJson.icon === undefined || packageJson.icon === null) {
        warnings.push("icon is not set; consider adding a bundled SVG icon so your tool displays properly in the marketplace");
    } else if (typeof packageJson.icon !== "string") {
        errors.push("icon must be a string (relative path to bundled SVG under dist)");
    } else {
        validateIconPath("icon", packageJson.icon, errors);
    }

    // Contributors validation
    if (!packageJson.contributors || !Array.isArray(packageJson.contributors)) {
        errors.push("contributors is required and must be an array");
    } else if (packageJson.contributors.length === 0) {
        errors.push("At least one contributor is required");
    } else {
        packageJson.contributors.forEach((contributor, index) => {
            if (!contributor.name || typeof contributor.name !== "string") {
                errors.push(`Contributor at index ${index} must have a name`);
            }
            if (contributor.url && !isValidUrl(contributor.url)) {
                warnings.push(`Contributor "${contributor.name}" has an invalid URL`);
            }
        });
    }

    // Configurations validation
    if (!packageJson.configurations || typeof packageJson.configurations !== "object") {
        errors.push("configurations is required and must include repository and readmeUrl");
    } else {
        const configs = packageJson.configurations;

        // configurations.iconUrl is no longer supported
        if (/** @type {Record<string, unknown>} */ (configs).iconUrl !== undefined) {
            errors.push("configurations.iconUrl is no longer supported; use top-level 'icon' for bundled SVG path");
        }

        // Repository validation
        if (!configs.repository || typeof configs.repository !== "string") {
            errors.push("configurations.repository is required and must be a URL");
        } else if (!isValidUrl(configs.repository)) {
            errors.push("configurations.repository has an invalid URL format");
        } else if (!skipUrlChecks) {
            const accessible = await isUrlAccessible(configs.repository);
            if (!accessible) {
                errors.push("configurations.repository URL is not accessible");
            }
        }

        // Website validation (optional but recommended)
        if (!configs.website) {
            warnings.push("configurations.website is not set; consider adding a URL where users can learn more about your tool");
        } else if (!isValidUrl(configs.website)) {
            warnings.push("configurations.website has an invalid URL format");
        } else if (!skipUrlChecks) {
            const accessible = await isUrlAccessible(configs.website);
            if (!accessible) {
                warnings.push("configurations.website URL is not accessible");
            }
        }

        // Funding validation (optional but recommended)
        if (configs.funding) {
            if (!isValidUrl(configs.funding)) {
                warnings.push("configurations.funding has an invalid URL format");
            } else if (!skipUrlChecks) {
                const accessible = await isUrlAccessible(configs.funding);
                if (!accessible) {
                    warnings.push("configurations.funding URL is not accessible");
                }
            }
        }

        // ReadmeUrl validation
        if (!configs.readmeUrl || typeof configs.readmeUrl !== "string") {
            errors.push("configurations.readmeUrl is required and must be a URL");
        } else if (!isValidUrl(configs.readmeUrl)) {
            errors.push("configurations.readmeUrl has an invalid URL format");
        } else if (isGithubDomain(configs.readmeUrl)) {
            errors.push("configurations.readmeUrl cannot be hosted on github.com; use raw.githubusercontent.com or another domain");
        } else if (!skipUrlChecks) {
            const accessible = await isUrlAccessible(configs.readmeUrl);
            if (!accessible) {
                errors.push("configurations.readmeUrl is not accessible");
            }
        }
    }

    // CSP Exceptions validation (optional, but validated if present)
    if (packageJson.cspExceptions) {
        const cspExceptions = packageJson.cspExceptions;

        if (typeof cspExceptions !== "object" || cspExceptions === null || Array.isArray(cspExceptions)) {
            errors.push("cspExceptions must be an object mapping CSP directives to arrays of strings");
        } else {
            const validCspDirectives = ["connect-src", "script-src", "style-src", "img-src", "font-src", "frame-src", "media-src"];

            const hasAnyDirectives = Object.keys(cspExceptions).length > 0;
            if (!hasAnyDirectives) {
                errors.push("cspExceptions cannot be empty. If CSP exceptions are not needed, remove the cspExceptions field");
            }

            Object.keys(cspExceptions).forEach((directive) => {
                if (!validCspDirectives.includes(directive)) {
                    warnings.push(`Unknown CSP directive: ${directive}`);
                }
                const values = cspExceptions[/** @type {keyof CspExceptions} */ (directive)];
                if (values && !Array.isArray(values)) {
                    errors.push(`CSP directive "${directive}" must be an array of strings`);
                } else if (values && values.length === 0) {
                    errors.push(`CSP directive "${directive}" cannot be an empty array`);
                }
            });
        }
    }

    // Features validation (optional, but validated if present)
    if (packageJson.features !== undefined) {
        const features = packageJson.features;

        if (features === null || typeof features !== "object" || Array.isArray(features)) {
            errors.push("features must be a non-array object with optional 'connections', 'multiConnection', 'connectionRequirement', 'minAPI', and 'enabledForPowerPlatformAPI' properties");
        } else {
            const VALID_FEATURE_KEYS = ["connections", "connectionTypes", "multiConnection", "connectionRequirement", "minAPI", "enabledForPowerPlatformAPI", "apis"];
            const featureKeys = Object.keys(features);
            const invalidKeys = featureKeys.filter((key) => !VALID_FEATURE_KEYS.includes(key));

            if (invalidKeys.length > 0) {
                errors.push(`features can only contain ${VALID_FEATURE_KEYS.map((k) => `'${k}'`).join(", ")} properties. Invalid properties: ${invalidKeys.join(", ")}`);
            }
            errors.push(...resolveToolApis(features).errors);

            const usesModernConnections = features.connections !== undefined;
            if (features.connectionTypes !== undefined) {
                const types = features.connectionTypes;
                if (!Array.isArray(types) || types.length === 0 || types.some((type) => type !== "dataverse" && type !== "financeOperations") || new Set(types).size !== types.length) {
                    errors.push("features.connectionTypes must be a non-empty, unique array containing only 'dataverse' and 'financeOperations'");
                } else if (features.enabledForPowerPlatformAPI === true && !types.includes("dataverse")) {
                    errors.push("features.enabledForPowerPlatformAPI requires support for Dataverse connections");
                }
            }
            const usesLegacyConnectionFields = features.multiConnection !== undefined || features.connectionRequirement !== undefined;
            if (usesModernConnections && usesLegacyConnectionFields) {
                errors.push("features.connections cannot be combined with legacy features.multiConnection or features.connectionRequirement; remove the legacy fields");
            }
            if (usesLegacyConnectionFields) {
                const legacyFields = [
                    features.multiConnection !== undefined ? "features.multiConnection" : null,
                    features.connectionRequirement !== undefined ? "features.connectionRequirement" : null,
                ].filter(Boolean);
                warnings.push(`Legacy connection feature fields (${legacyFields.join(", ")}) are deprecated; use features.connections instead`);
            }

            if (usesModernConnections) {
                const connections = features.connections;
                if (typeof connections === "number") {
                    if (!Number.isInteger(connections) || connections < 0 || connections > 10) {
                        errors.push("features.connections must be an integer between 0 and 10");
                    }
                } else if (connections === null || typeof connections !== "object" || Array.isArray(connections)) {
                    errors.push("features.connections must be an integer or an object with optional 'min' and 'max' properties");
                } else if (hasConnectionSlotDefinitions(connections)) {
                    errors.push(...validateConnectionSlotDefinitions(connections, features));
                } else {
                    const invalidConnectionKeys = Object.keys(connections).filter((key) => key !== "min" && key !== "max");
                    if (invalidConnectionKeys.length > 0) {
                        errors.push(`features.connections can only contain 'min' and 'max' properties. Invalid properties: ${invalidConnectionKeys.join(", ")}`);
                    }

                    const min = connections.min ?? 1;
                    const max = connections.max ?? min;
                    if (connections.min !== undefined && (!Number.isInteger(connections.min) || connections.min < 0 || connections.min > 10)) {
                        errors.push("features.connections.min must be an integer between 0 and 10");
                    }
                    if (connections.max !== undefined && (!Number.isInteger(connections.max) || connections.max < 0 || connections.max > 10)) {
                        errors.push("features.connections.max must be an integer between 0 and 10");
                    }
                    if (Number.isInteger(min) && Number.isInteger(max) && min > max) {
                        errors.push("features.connections.min must be less than or equal to features.connections.max");
                    }
                }
            } else if (features.multiConnection === undefined) {
                errors.push("features.multiConnection is required when features object is provided without features.connections");
            } else if (!VALID_MULTI_CONNECTION_VALUES.includes(features.multiConnection)) {
                errors.push(`features.multiConnection must be one of: ${VALID_MULTI_CONNECTION_VALUES.join(", ")}`);
            }

            if (features.connectionRequirement !== undefined && !VALID_CONNECTION_REQUIREMENT_VALUES.includes(features.connectionRequirement)) {
                errors.push(`features.connectionRequirement must be one of: ${VALID_CONNECTION_REQUIREMENT_VALUES.join(", ")}`);
            }

            if (features.minAPI !== undefined) {
                if (typeof features.minAPI !== "string" || !SEMVER_REGEX.test(features.minAPI)) {
                    errors.push("features.minAPI must be a valid semantic version string (e.g., '1.0.0')");
                }
            }

            if (features.enabledForPowerPlatformAPI !== undefined) {
                warnings.push("features.enabledForPowerPlatformAPI is deprecated; use features.apis.pp.required instead");
                if (typeof features.enabledForPowerPlatformAPI !== "boolean") {
                    errors.push("features.enabledForPowerPlatformAPI must be a boolean (true or false)");
                }
            }
        }
    }

    const valid = errors.length === 0;

    return {
        valid,
        errors,
        warnings,
        packageInfo: valid
            ? {
                  name: packageJson.name,
                  version: packageJson.version,
                  displayName: packageJson.displayName,
                  description: packageJson.description,
                  license: packageJson.license,
                  contributors: packageJson.contributors,
                  cspExceptions: packageJson.cspExceptions,
                  icon: packageJson.icon,
                  configurations: packageJson.configurations,
                  features: packageJson.features,
              }
            : undefined,
    };
}

module.exports = { validatePackageJson, validatePPTBConfig, isValidUrl, APPROVED_LICENSES, KNOWN_CAPABILITY_TAGS };

/**
 * Validates a tool's pptb.config.json against the official review criteria.
 *
 * @param {PPTBConfig} config - The parsed pptb.config.json object.
 * @returns {ValidationResult}
 */
function validatePPTBConfig(config) {
    const errors = /** @type {string[]} */ ([]);
    const warnings = /** @type {string[]} */ ([]);

    if (config === null || typeof config !== "object" || Array.isArray(config)) {
        errors.push("pptb.config.json must be a JSON object");
        return { valid: false, errors, warnings };
    }

    const VALID_ROOT_KEYS = ["invocation", "agents"];
    const unknownRootKeys = Object.keys(config).filter((k) => !VALID_ROOT_KEYS.includes(k));
    if (unknownRootKeys.length > 0) {
        warnings.push(`pptb.config.json contains unrecognised root keys: ${unknownRootKeys.join(", ")}`);
    }

    // Invocation section
    if (config.invocation !== undefined) {
        const inv = config.invocation;

        if (inv === null || typeof inv !== "object" || Array.isArray(inv)) {
            errors.push("invocation must be a non-array object");
        } else {
            // invocation.version – required, must be a valid semver string
            if (inv.version === undefined || inv.version === null) {
                errors.push("invocation.version is required");
            } else if (typeof inv.version !== "string") {
                errors.push("invocation.version must be a string");
            } else if (!SEMVER_REGEX.test(inv.version)) {
                errors.push(`invocation.version "${inv.version}" is not a valid semantic version string (e.g. "1.0.0")`);
            }

            // invocation.prefill – optional JSON-schema-like object
            if (inv.prefill !== undefined) {
                if (inv.prefill === null || typeof inv.prefill !== "object" || Array.isArray(inv.prefill)) {
                    errors.push("invocation.prefill must be a non-array object");
                } else if (inv.prefill.properties !== undefined) {
                    validateJsonSchemaProperties("invocation.prefill", inv.prefill.properties, errors);
                }
            }

            // invocation.returnTopic – optional JSON-schema-like object
            if (inv.returnTopic !== undefined) {
                if (inv.returnTopic === null || typeof inv.returnTopic !== "object" || Array.isArray(inv.returnTopic)) {
                    errors.push("invocation.returnTopic must be a non-array object");
                } else if (inv.returnTopic.properties !== undefined) {
                    validateJsonSchemaProperties("invocation.returnTopic", inv.returnTopic.properties, errors);
                }
            }

            // invocation.capabilities – optional array of non-empty strings
            if (inv.capabilities !== undefined) {
                if (!Array.isArray(inv.capabilities)) {
                    errors.push("invocation.capabilities must be an array");
                } else {
                    inv.capabilities.forEach((cap, idx) => {
                        if (typeof cap !== "string" || cap.trim().length === 0) {
                            errors.push(`invocation.capabilities[${idx}] must be a non-empty string`);
                        } else if (!KNOWN_CAPABILITY_TAGS.includes(cap.trim())) {
                            warnings.push(
                                `invocation.capabilities[${idx}] "${cap}" is not a recognised capability tag. ` +
                                    `Known tags: ${KNOWN_CAPABILITY_TAGS.join(", ")}. ` +
                                    "If this is a new tag, ensure it has been added to the capability registry.",
                            );
                        }
                    });
                }
            }
        }
    }

    if (config.agents !== undefined) {
        const agents = config.agents;

        if (agents === null || typeof agents !== "object" || Array.isArray(agents)) {
            errors.push("agents must be a non-array object");
        } else {
            if (agents.version === undefined || agents.version === null) {
                errors.push("agents.version is required");
            } else if (typeof agents.version !== "string") {
                errors.push("agents.version must be a string");
            } else if (!SEMVER_REGEX.test(agents.version)) {
                errors.push(`agents.version "${agents.version}" is not a valid semantic version string (e.g. "1.0.0")`);
            }

            if (agents.invokable !== undefined && typeof agents.invokable !== "boolean") {
                errors.push("agents.invokable must be a boolean (true or false)");
            }

            if (agents.modes !== undefined) {
                if (!Array.isArray(agents.modes)) {
                    errors.push("agents.modes must be an array");
                } else {
                    agents.modes.forEach((mode, idx) => {
                        if (mode !== "one-way" && mode !== "two-way") {
                            errors.push(`agents.modes[${idx}] must be either "one-way" or "two-way"`);
                        }
                    });
                }
            }

            if (agents.defaultMode !== undefined) {
                if (agents.defaultMode !== "one-way" && agents.defaultMode !== "two-way") {
                    errors.push('agents.defaultMode must be either "one-way" or "two-way"');
                } else if (agents.modes !== undefined && Array.isArray(agents.modes) && !agents.modes.includes(agents.defaultMode)) {
                    errors.push("agents.defaultMode must be included in agents.modes");
                }
            }

            if (agents.timeoutMS !== undefined) {
                if (typeof agents.timeoutMS !== "number" || !Number.isFinite(agents.timeoutMS) || agents.timeoutMS <= 0) {
                    errors.push("agents.timeoutMS must be a positive number");
                }
            }
        }
    }

    const valid = errors.length === 0;

    return {
        valid,
        errors,
        warnings,
        packageInfo: valid
            ? {
                  invocation: config.invocation,
                  agents: config.agents,
              }
            : undefined,
    };
}

/**
 * Validates a JSON-schema-style `properties` map used inside invocation sections.
 * Only performs basic structural validation; full JSON Schema validation is not required.
 *
 * @param {string} fieldName
 * @param {unknown} properties
 * @param {string[]} errors
 */
function validateJsonSchemaProperties(fieldName, properties, errors) {
    if (properties === null || typeof properties !== "object" || Array.isArray(properties)) {
        errors.push(`${fieldName}.properties must be a non-array object`);
        return;
    }

    const propsRecord = /** @type {Record<string, unknown>} */ (properties);

    for (const [key, value] of Object.entries(propsRecord)) {
        if (value === null || typeof value !== "object" || Array.isArray(value)) {
            errors.push(`${fieldName}.properties.${key} must be an object`);
            continue;
        }
        const prop = /** @type {Record<string, unknown>} */ (value);
        if (prop.type !== undefined && typeof prop.type !== "string") {
            errors.push(`${fieldName}.properties.${key}.type must be a string`);
        }
        if (prop.enum !== undefined) {
            if (!Array.isArray(prop.enum)) {
                errors.push(`${fieldName}.properties.${key}.enum must be an array`);
            } else if (prop.enum.length === 0) {
                errors.push(`${fieldName}.properties.${key}.enum must not be empty`);
            }
        }
    }
}
