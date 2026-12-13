import { getModalStyles } from "../sharedStyles";

export interface ModalViewTemplate {
    styles: string;
    body: string;
}

/**
 * Returns the view markup (styles + body) for the edit connection modal BrowserWindow.
 */
export function getEditConnectionModalView(isDarkTheme: boolean): ModalViewTemplate {
    const styles = getModalStyles(isDarkTheme);

    const body = `

<div class="modal-panel">
    <div class="modal-header">
        <div>
            <p class="modal-eyebrow">Connections</p>
            <h3>Edit Connection</h3>
        </div>
        <button id="close-connection-modal" class="icon-button" aria-label="Close">&times;</button>
    </div>
    <div class="modal-body">
        <div class="form-group">
            <label for="connection-type">Connection Type</label>
            <select id="connection-type" class="modal-input" disabled>
                <option value="dataverse">Dataverse</option>
                <option value="financeOperations">Dynamics 365 Finance &amp; Operations</option>
            </select>
            <p class="helper-text" id="finance-operations-help" style="display: none">Use the HTTPS environment root or /data URL. Both authentication methods require your own Entra Client ID and Tenant ID. For Microsoft Login, register http://localhost as a mobile/desktop redirect URI and configure Dynamics ERP delegated permissions. For client secret, map the app to a user in F&amp;O with the required security roles.</p>
        </div>
        <div class="form-row-two-col">
            <div class="form-group">
                <label for="connection-name">Connection Name</label>
                <input type="text" id="connection-name" class="modal-input" placeholder="Production" />
            </div>
            <div class="form-group">
                <label for="connection-authentication-type">Authentication Type</label>
                <select id="connection-authentication-type" class="modal-input">
                    <option value="interactive">Microsoft Login (OAuth)</option>
                    <option value="clientSecret">Client ID/Secret</option>
                    <option value="usernamePassword">Username/Password</option>
                    <option value="connectionString">Connection String</option>
                </select>
            </div>
        </div>
        <fieldset class="field-group additional-apis" aria-describedby="additional-apis-help">
            <legend>Additional APIs (Optional)</legend>
            <p class="helper-text" id="additional-apis-help">Choose which APIs tools can use with this connection. Any enabled API requires an explicit client ID. Dataverse remains the primary sign-in.</p>
            <div class="additional-api-option" id="power-platform-api-wrapper">
                <div class="checkbox-wrapper">
                    <input type="checkbox" id="connection-enabled-for-powerplatform-api" class="modal-checkbox" aria-describedby="power-platform-api-help" />
                    <label for="connection-enabled-for-powerplatform-api" class="checkbox-label">Enable Power Platform API</label>
                </div>
                <p class="helper-text" id="power-platform-api-help">Allow tools to use the Power Platform API. Requires a configured client ID.</p>
            </div>
            <div class="additional-api-option">
                <div class="checkbox-wrapper">
                    <input type="checkbox" id="connection-enabled-for-azure-api" class="modal-checkbox" aria-describedby="azure-api-help" />
                    <label for="connection-enabled-for-azure-api" class="checkbox-label">Enable Azure Resource Manager API</label>
                </div>
                <p class="helper-text" id="azure-api-help">Read Azure subscriptions, resources and costs where you have access.</p>
            </div>
            <div class="additional-api-option">
                <div class="checkbox-wrapper">
                    <input type="checkbox" id="connection-enabled-for-graph-api" class="modal-checkbox" aria-describedby="graph-api-help" />
                    <label for="connection-enabled-for-graph-api" class="checkbox-label">Enable Microsoft Graph API</label>
                </div>
                <p class="helper-text" id="graph-api-help">Read Microsoft 365 data using the permissions approved for each tool.</p>
            </div>
            <details class="additional-api-details">
                <summary>Azure and Graph sign-in requirements</summary>
                <p class="helper-text">Uses this connection's account, tenant and application. Additional API consent is requested only when a tool needs it. ARM requires Azure permissions; Graph requires its own delegated or application permissions.</p>
                <p class="helper-text">Provide a client ID for an application configured for the selected APIs. For connection strings, include the client ID in the string. Username/password cannot bypass MFA or Conditional Access. Public cloud only.</p>
            </details>
        </fieldset>
        <div class="form-group">
            <label for="connection-url">Environment URL</label>
            <input type="text" id="connection-url" class="modal-input" placeholder="https://org.crm.dynamics.com" />
        </div>
        <div class="form-row-two-col">
            <div class="form-group">
                <label for="connection-environment">Environment</label>
                <select id="connection-environment" class="modal-input">
                    <option value="Dev">Dev</option>
                    <option value="Test">Test</option>
                    <option value="UAT">UAT</option>
                    <option value="Production">Production</option>
                </select>
            </div>
            <div class="form-group">
                <label for="connection-environment-color">Environment Color (Optional)</label>
                <div class="color-picker-row">
                    <input type="color" id="connection-environment-color" class="modal-color-input" value="#2e7d32" />
                    <span class="color-picker-label" id="connection-environment-color-label">#2e7d32</span>
                    <button type="button" id="clear-environment-color" class="fluent-button fluent-button-secondary color-clear-btn" title="Reset to default" disabled>Reset</button>
                </div>
            </div>
        </div>
        <div class="form-row-two-col">
            <div class="form-group">
                <label for="connection-category-select">Category (Optional)</label>
                <select id="connection-category-select" class="modal-input">
                    <option value="">--</option>
                    <option value="__new__">+ New category...</option>
                </select>
                <input type="text" id="connection-category-new" class="modal-input" placeholder="e.g. Client Name" style="display: none; margin-top: 6px;" />
            </div>
            <div class="form-group" id="category-color-group" style="display: none;">
                <label for="connection-category-color">Category Color (Optional)</label>
                <div class="color-picker-row">
                    <input type="color" id="connection-category-color" class="modal-color-input" value="#2e7d32" />
                    <span class="color-picker-label" id="connection-category-color-label">Pick a color for the category</span>
                    <button type="button" id="clear-category-color" class="fluent-button fluent-button-secondary color-clear-btn" title="Reset to default" style="display: none;">Reset</button>
                </div>
            </div>
        </div>
        <div class="form-row-two-col form-row-sections">
            <div class="field-group">
                <span class="section-label">Browser Settings (Optional)</span>
                <label for="connection-browser-type">Browser</label>
                <select id="connection-browser-type" class="modal-input">
                    <option value="default">System Default</option>
                    <option value="chrome">Google Chrome</option>
                    <option value="edge">Microsoft Edge</option>
                </select>
                <p class="helper-text">Choose which browser to use when opening URLs with authentication. Defaults to your system's default browser.</p>
                <div id="browser-not-installed-warning" class="modal-warning" style="display: none;">
                    <span>⚠️ Selected browser is not installed. URLs will open using the system default browser.</span>
                </div>
                <label for="connection-browser-profile">Browser Profile</label>
                <select id="connection-browser-profile" class="modal-input" disabled>
                    <option value="">No profile needed</option>
                </select>
                <p class="helper-text">Select a browser profile to use. Profiles will be loaded when you select a browser above.</p>
            </div>
            <div class="auth-fields-column">
                <div id="interactive-fields" class="field-group" style="display: none">
                    <span class="section-label">Microsoft Login Options</span>
                    <label for="connection-username">Username / Email (Optional)</label>
                    <input type="text" id="connection-username" class="modal-input" placeholder="user@domain.com" />
                    <p class="helper-text">Pre-fill the login prompt with a specific email address. Leave empty to choose from browser accounts.</p>
                    <label for="connection-optional-client-id" id="connection-optional-client-id-label">Client ID (Optional)</label>
                    <input type="text" id="connection-optional-client-id" class="modal-input" placeholder="51f81489-12ee-4a9e-aaae-a2591f45987d" />
                    <p class="helper-text" id="interactive-client-id-help">Override the default Azure AD App ID if needed. Leave empty to use the development app.</p>
                    <label id="connection-tenant-id-label" for="connection-tenant-id">Tenant ID (Optional)</label>
                    <input type="text" id="connection-tenant-id" class="modal-input" placeholder="organizations" />
                    <p class="helper-text" id="interactive-tenant-id-help">Defaults to 'organizations' for multi-tenant authentication. Specify your tenant ID for single-tenant apps.</p>
                </div>
                <div id="client-secret-fields" class="field-group" style="display: none">
                    <span class="section-label">Client Secret Authentication</span>
                    <label for="connection-client-id">Client ID</label>
                    <input type="text" id="connection-client-id" class="modal-input" placeholder="00000000-0000-0000-0000-000000000000" />
                    <label for="connection-client-secret">Client Secret</label>
                    <div class="password-wrapper">
                        <input type="password" id="connection-client-secret" class="modal-input" placeholder="client-secret" />
                        <button type="button" id="toggle-client-secret" class="password-toggle-btn" aria-label="Toggle visibility">👁️</button>
                    </div>
                    <label for="connection-tenant-id-cs">Tenant ID</label>
                    <input type="text" id="connection-tenant-id-cs" class="modal-input" placeholder="tenant-id" />
                </div>
                <div id="username-password-fields" class="field-group" style="display: none">
                    <span class="section-label">Username &amp; Password</span>
                    <label for="connection-username-up">Username</label>
                    <input type="text" id="connection-username-up" class="modal-input" placeholder="user@domain.com" />
                    <label for="connection-password">Password</label>
                    <div class="password-wrapper">
                        <input type="password" id="connection-password" class="modal-input" placeholder="password" />
                        <button type="button" id="toggle-password" class="password-toggle-btn" aria-label="Toggle visibility">👁️</button>
                    </div>
                    <label for="connection-optional-client-id-up" id="connection-optional-client-id-up-label">Client ID (Optional)</label>
                    <input type="text" id="connection-optional-client-id-up" class="modal-input" placeholder="51f81489-12ee-4a9e-aaae-a2591f45987d" />
                    <p class="helper-text">Override the default Azure AD App ID if needed. Leave empty to use the development app.</p>
                    <label for="connection-tenant-id-up">Tenant ID (Optional)</label>
                    <input type="text" id="connection-tenant-id-up" class="modal-input" placeholder="organizations" />
                    <p class="helper-text">Defaults to 'organizations' for multi-tenant authentication. Specify your tenant ID for single-tenant apps.</p>
                </div>
                <div id="connection-string-fields" class="field-group" style="display: none">
                    <span class="section-label">Connection String</span>
                    <label for="connection-string-input">Connection String</label>
                    <textarea id="connection-string-input" class="modal-input" rows="4" placeholder="AuthType=Office365;Username=user@domain.com;Password=password;Url=https://org.crm.dynamics.com"></textarea>
                    <p class="helper-text">Enter your connection string. Supports Office365, OAuth, and ClientSecret authentication types. URL and authentication details will be extracted automatically.</p>
                </div>
            </div>
        </div>
    </div>
    <div id="connection-test-feedback" class="modal-feedback" role="alert" aria-live="polite"></div>
    <div class="modal-footer connection-modal-footer">
        <div class="connection-modal-footer-actions">
            <button id="test-connection-btn" class="fluent-button fluent-button-ghost" style="display: none">Test Connection</button>
            <button id="cancel-connection-btn" class="fluent-button fluent-button-secondary">Cancel</button>
            <button id="configure-app-btn" class="fluent-button fluent-button-secondary" style="display: none;">Configure App</button>
            <button id="copy-script-save-btn" class="fluent-button fluent-button-secondary" style="display: none;">Copy Script &amp; Update</button>
            <button id="confirm-connection-btn" class="fluent-button fluent-button-primary">Update</button>
        </div>
        <p id="connection-configure-note" class="helper-text connection-modal-footer-note" style="display: none; margin: 0;"></p>
    </div>

    <div id="pp-api-consent-overlay" class="inline-confirm-overlay" role="dialog" aria-modal="true" aria-labelledby="pp-api-consent-title">
        <div class="inline-confirm-dialog">
            <p class="inline-confirm-title" id="pp-api-consent-title">Enable Power Platform API</p>
            <p class="inline-confirm-message">Power Platform API access requires admin-approved privileges and a properly configured Client ID.

If required privileges are missing, tools may not work as expected.

Select OK to Agree and continue.
Select Cancel to keep this option disabled.</p>
            <div class="inline-confirm-actions">
                <button id="pp-api-consent-cancel" class="fluent-button fluent-button-secondary">Cancel</button>
                <button id="pp-api-consent-ok" class="fluent-button fluent-button-primary">OK</button>
            </div>
        </div>
    </div>

</div>`;

    return { styles, body };
}
