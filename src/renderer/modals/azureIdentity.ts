import { azureIdentitySources } from "../../common/types/connection";

export const azureIdentityFields = `
<div id="azure-identity-fields" class="field-group" style="display:none">
    <span class="section-label">Azure Identity</span>
    <p class="helper-text">Use an existing sign-in on this computer or a managed identity. No password or client secret is saved with this connection.</p>
    <label for="azure-identity-source">Sign-in source</label>
    <select id="azure-identity-source" class="modal-input">
        ${Object.entries(azureIdentitySources)
            .map(([value, label]) => `<option value="${value}">${label}</option>`)
            .join("")}
    </select>
    <div id="azure-identity-tenant-group" class="form-group">
        <label for="azure-identity-tenant">Tenant ID (Optional)</label>
        <input id="azure-identity-tenant" class="modal-input" placeholder="Use the signed-in tenant" />
    </div>
    <p class="helper-text" id="azure-identity-order">Automatic tries Managed Identity, Azure CLI, Azure PowerShell, then Azure Developer CLI.</p>
</div>`;

export const azureIdentityController = `
    const identitySource = document.getElementById("azure-identity-source");
    const identityTenant = document.getElementById("azure-identity-tenant");
    const apiHelp = document.getElementById("additional-apis-help");
    const defaultApiHelp = apiHelp.textContent;
    const updateIdentityFields = () => {
        const enabled = authTypeSelect.value === "azureIdentity";
        document.getElementById("azure-identity-fields").style.display = enabled ? "flex" : "none";
        document.getElementById("azure-identity-tenant-group").style.display = identitySource.value === "managedIdentity" ? "none" : "flex";
        document.getElementById("azure-identity-order").hidden = identitySource.value !== "automatic";
        apiHelp.textContent = enabled ? "Additional APIs use the same sign-in source. Access depends on its existing permissions." : defaultApiHelp;
        document.getElementById("power-platform-api-help").hidden = enabled;
        document.querySelector(".additional-api-details").hidden = enabled;
    };
    identitySource.addEventListener("change", updateIdentityFields);
    document.getElementById("connection-test-feedback").style.whiteSpace = "pre-line";
`;
