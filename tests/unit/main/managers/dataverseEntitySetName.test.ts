/// <reference types="jest" />

import { DataverseManager } from "../../../../src/main/managers/dataverseManager";
import type { AuthManager } from "../../../../src/main/managers/authManager";
import type { ConnectionsManager } from "../../../../src/main/managers/connectionsManager";

describe("Dataverse entity set names", () => {
    const manager = new DataverseManager({} as ConnectionsManager, {} as AuthManager);

    it("uses the team profiles collection override", () => {
        expect(manager.getEntitySetName("teamprofiles")).toBe("teamprofilescollection");
    });
});
