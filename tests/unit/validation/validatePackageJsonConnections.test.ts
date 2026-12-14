import { validatePackageJson, type ToolPackageJson } from "../../../packages/validation/src/validate";

const mirroredValidator = require("../../../packages/lib/validate.js") as {
    validatePackageJson: (packageJson: ToolPackageJson, options: { skipUrlChecks: boolean }) => Promise<{ valid: boolean; errors: string[]; warnings: string[] }>;
};

const validPackage = (features: ToolPackageJson["features"]): ToolPackageJson => ({
    name: "test-tool",
    version: "1.0.0",
    displayName: "Test Tool",
    description: "Validation test tool",
    license: "MIT",
    contributors: [{ name: "Test Author" }],
    configurations: {
        repository: "https://github.com/example/test-tool",
        readmeUrl: "https://raw.githubusercontent.com/example/test-tool/main/README.md",
    },
    features,
});

describe("package.json features.connections validation", () => {
    it.each([true, false])("keeps legacy PP %s valid with a deprecation warning in both validators", async (enabledForPowerPlatformAPI) => {
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            const result = await validate(validPackage({ connections: 1, enabledForPowerPlatformAPI }), { skipUrlChecks: true });
            expect(result.valid).toBe(true);
            expect(result.warnings).toContain("features.enabledForPowerPlatformAPI is deprecated; use features.apis.pp.required instead");
            expect(result.errors).toEqual([]);
        }
    });

    it("warns for matching dual PP declarations but not modern-only or absent declarations", async () => {
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            const matching = await validate(validPackage({ connections: 1, enabledForPowerPlatformAPI: true, apis: { pp: { required: true } } }), { skipUrlChecks: true });
            expect(matching.valid).toBe(true);
            expect(matching.warnings).toContain("features.enabledForPowerPlatformAPI is deprecated; use features.apis.pp.required instead");
            for (const features of [{ connections: 1 }, { connections: 1, apis: { pp: { required: true } } }]) {
                const result = await validate(validPackage(features), { skipUrlChecks: true });
                expect(result.valid).toBe(true);
                expect(result.warnings.some((warning) => warning.includes("features.enabledForPowerPlatformAPI"))).toBe(false);
            }
        }
    });

    it("accepts the preferred API schema in both validator surfaces", async () => {
        const packageJson = validPackage({ connections: 1, apis: { pp: { required: true }, arm: { required: true }, graph: { required: false, scopes: ["Reports.Read.All"] } } });
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            await expect(validate(packageJson, { skipUrlChecks: true })).resolves.toMatchObject({ valid: true });
        }
    });

    it.each([
        { slots: [{}] },
        {
            slots: [
                { label: "Accounts", required: false },
                { label: "Customers", connectionTypes: ["financeOperations"] },
            ],
        },
        { slots: Array.from({ length: 10 }, () => ({ required: false })) },
    ])("accepts explicit slots %p in both validators", async (connections) => {
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            expect((await validate(validPackage({ connections } as ToolPackageJson["features"]), { skipUrlChecks: true })).valid).toBe(true);
        }
    });

    it.each([
        { slots: [] },
        { slots: null },
        { slots: "invalid" },
        { slots: [null] },
        { slots: [[]] },
        { slots: Array.from({ length: 11 }, () => ({})) },
        { slots: [{}], min: 0 },
        { slots: [{}], max: 1 },
        { slots: [{}], typo: 1 },
        { slots: [{ label: " " }] },
        { slots: [{ label: 1 }] },
        { slots: [{ required: "true" }] },
        { slots: [{ connectionTypes: [] }] },
        { slots: [{ connectionTypes: null }] },
        { slots: [{ connectionTypes: ["unknown"] }] },
        { slots: [{ connectionTypes: ["dataverse", "dataverse"] }] },
        { slots: [{ typo: true }] },
        { slots: Array(1) },
        { slots: [{ connectionTypes: Array(1) }] },
    ])("rejects malformed explicit slots %p with matching validator errors", async (connections) => {
        const pkg = validPackage({ connections } as unknown as ToolPackageJson["features"]);
        const result = await validatePackageJson(pkg, { skipUrlChecks: true });
        const mirrored = await mirroredValidator.validatePackageJson(pkg, { skipUrlChecks: true });
        expect(result.valid).toBe(false);
        expect(mirrored.errors).toEqual(result.errors);
    });

    it.each([
        { connections: { slots: [{}] }, connectionTypes: ["dataverse"] },
        { connections: { slots: [{}] }, multiConnection: "optional" },
        { connections: { slots: [{}] }, connectionRequirement: "required" },
        { connections: { slots: [{ connectionTypes: ["dataverse", "financeOperations"] }] }, enabledForPowerPlatformAPI: true },
    ])("rejects conflicting slot features %p", async (features) => {
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            expect((await validate(validPackage(features as ToolPackageJson["features"]), { skipUrlChecks: true })).valid).toBe(false);
        }
    });

    it.each([["dataverse"], ["financeOperations"], ["dataverse", "financeOperations"]].map((types) => [types]))("accepts declared products %p", async (connectionTypes) => {
        const pkg = validPackage({ connections: 1, connectionTypes: connectionTypes as Array<"dataverse" | "financeOperations"> });
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            expect((await validate(pkg, { skipUrlChecks: true })).valid).toBe(true);
        }
    });

    it.each([null, "financeOperations", [], ["unknown"], ["dataverse", "dataverse"]].map((types) => [types]))("rejects invalid declared products %p", async (connectionTypes) => {
        const pkg = validPackage({ connections: 1, connectionTypes } as ToolPackageJson["features"]);
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            expect((await validate(pkg, { skipUrlChecks: true })).errors).toContain("features.connectionTypes must be a non-empty, unique array containing only 'dataverse' and 'financeOperations'");
        }
    });

    it("rejects Power Platform API requirements on F&O-only tools", async () => {
        const pkg = validPackage({ connections: 1, connectionTypes: ["financeOperations"], enabledForPowerPlatformAPI: true });
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            expect((await validate(pkg, { skipUrlChecks: true })).errors).toContain("features.enabledForPowerPlatformAPI requires support for Dataverse connections");
        }
    });

    it.each([
        { apis: { graph: true } },
        { apis: { graph: { required: true } } },
        { apis: { graph: { scopes: ["Mail.Send"] } } },
        { apis: { arm: { required: "true" } } },
        { enabledForPowerPlatformAPI: true, apis: { pp: { required: false } } },
        { azure: { arm: true }, apis: { arm: { required: true } } },
    ])("rejects invalid or conflicting new declarations consistently: %j", async (features) => {
        const packageJson = validPackage({ connections: 1, ...features } as ToolPackageJson["features"]);
        const current = await validatePackageJson(packageJson, { skipUrlChecks: true });
        const mirror = await mirroredValidator.validatePackageJson(packageJson, { skipUrlChecks: true });
        expect(current.valid).toBe(false);
        expect(mirror.errors).toEqual(current.errors);
    });
    it("accepts read-only Azure capabilities in both published validator surfaces", async () => {
        const packageJson = validPackage({ connections: 1, minAPI: "1.2.9", apis: { arm: {}, graph: { scopes: ["User.Read", "Reports.Read.All"] } } });
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            await expect(validate(packageJson, { skipUrlChecks: true })).resolves.toMatchObject({ valid: true });
        }
    });

    it.each(["User.ReadWrite.All", "https://graph.microsoft.com/User.Read", "Mail.Send"])("rejects unsafe Graph capability %s in both validator surfaces", async (permission) => {
        const packageJson = validPackage({ connections: 1, apis: { graph: { scopes: [permission] } } });
        for (const validate of [validatePackageJson, mirroredValidator.validatePackageJson]) {
            const result = await validate(packageJson, { skipUrlChecks: true });
            expect(result.valid).toBe(false);
            expect(result.errors).toEqual(expect.arrayContaining([expect.stringContaining("read-only delegated permission")]));
        }
    });
    it("accepts raw API consumers using minAPI without a new manifest feature", async () => {
        const packageJson = validPackage({ connections: 1, minAPI: "1.2.9", enabledForPowerPlatformAPI: true });
        await expect(validatePackageJson(packageJson, { skipUrlChecks: true })).resolves.toMatchObject({ valid: true });
        await expect(mirroredValidator.validatePackageJson(packageJson, { skipUrlChecks: true })).resolves.toMatchObject({ valid: true });
    });
    it.each([0, 1, 2, 10])("accepts numeric connection count %i", async (connections) => {
        const result = await validatePackageJson(validPackage({ connections }), { skipUrlChecks: true });
        expect(result.valid).toBe(true);
    });

    it.each([[{ min: 0, max: 1 }], [{ min: 1, max: 5 }], [{ min: 3, max: 5 }], [{ max: 5 }], [{ min: 2 }], [{}]])("accepts connection range %p", async (connections) => {
        const result = await validatePackageJson(validPackage({ connections }), { skipUrlChecks: true });
        expect(result.valid).toBe(true);
    });

    it.each([
        [1.5, "features.connections must be an integer between 0 and 10"],
        [-1, "features.connections must be an integer between 0 and 10"],
        [11, "features.connections must be an integer between 0 and 10"],
        [{ min: 3, max: 2 }, "features.connections.min must be less than or equal to features.connections.max"],
        [{ max: 11 }, "features.connections.max must be an integer between 0 and 10"],
        [{ min: -1 }, "features.connections.min must be an integer between 0 and 10"],
        [{ maxx: 2 }, "features.connections can only contain 'min' and 'max' properties. Invalid properties: maxx"],
        [null, "features.connections must be an integer or an object with optional 'min' and 'max' properties"],
    ])("rejects invalid connections value %p", async (connections, expectedError) => {
        const result = await validatePackageJson(validPackage({ connections } as ToolPackageJson["features"]), { skipUrlChecks: true });
        expect(result.valid).toBe(false);
        expect(result.errors).toContain(expectedError);
    });

    it("does not require multiConnection when connections is provided", async () => {
        const result = await validatePackageJson(validPackage({ connections: { min: 1, max: 5 }, minAPI: "1.0.0" }), { skipUrlChecks: true });
        expect(result.errors).not.toContain("features.multiConnection is required when features object is provided without features.connections");
    });

    it.each([[{ connections: 2, multiConnection: "optional" }], [{ connections: 1, connectionRequirement: "required" }]])(
        "rejects modern and legacy connection fields together: %p",
        async (features) => {
            const result = await validatePackageJson(validPackage(features as ToolPackageJson["features"]), { skipUrlChecks: true });
            expect(result.errors).toContain("features.connections cannot be combined with legacy features.multiConnection or features.connectionRequirement; remove the legacy fields");
        },
    );

    it("keeps legacy manifests valid and reports a deprecation warning", async () => {
        const result = await validatePackageJson(validPackage({ multiConnection: "optional", connectionRequirement: "required" }), { skipUrlChecks: true });
        expect(result.valid).toBe(true);
        expect(result.warnings).toContain("Legacy connection feature fields (features.multiConnection, features.connectionRequirement) are deprecated; use features.connections instead");
    });

    it("keeps the JavaScript validator mirror in sync", async () => {
        const modernPackage = validPackage({ connections: { min: 1, max: 5 } });
        const legacyPackage = validPackage({ multiConnection: "optional" });
        const invalidPackage = validPackage({ connections: 5, multiConnection: "optional" });

        await expect(mirroredValidator.validatePackageJson(modernPackage, { skipUrlChecks: true })).resolves.toMatchObject({ valid: true });
        await expect(mirroredValidator.validatePackageJson(legacyPackage, { skipUrlChecks: true })).resolves.toMatchObject({
            valid: true,
            warnings: expect.arrayContaining([expect.stringContaining("deprecated")]),
        });
        await expect(mirroredValidator.validatePackageJson(invalidPackage, { skipUrlChecks: true })).resolves.toMatchObject({
            valid: false,
            errors: expect.arrayContaining([expect.stringContaining("cannot be combined")]),
        });
    });
});
