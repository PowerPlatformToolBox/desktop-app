import type { ExtensionCatalogEntry, InstalledExtension } from "../../common/types";
import { logError } from "../../common/logger";
import { compareVersions } from "../../common/utils/version";
import { switchSidebar } from "./sidebarManagement";
import { openLocalPageAsTab } from "./toolManagement";

let view: "installed" | "browse" = "installed";
let renderGeneration = 0;

function text(tag: string, value: string, className?: string): HTMLElement {
    const element = document.createElement(tag);
    element.textContent = value;
    if (className) element.className = className;
    return element;
}

function report(error: unknown): void {
    logError("[Extensions] Operation failed", error);
    void window.toolboxAPI.utils.showNotification({
        title: "Extension operation failed",
        body: error instanceof Error ? error.message : String(error),
        type: "error",
        duration: 0,
    });
}

async function perform(action: () => Promise<void>): Promise<void> {
    try {
        await action();
    } catch (error) {
        report(error);
    } finally {
        await loadExtensions();
    }
}

function createButton(label: string, action: () => Promise<void>, primary = false): HTMLElement {
    const button = document.createElement("button");
    button.type = "button";
    button.className = `fluent-button fluent-button-${primary ? "primary" : "secondary"}`;
    button.textContent = label;
    button.addEventListener("click", () => {
        button.setAttribute("disabled", "");
        void perform(action).finally(() => button.removeAttribute("disabled"));
    });
    return button;
}

function createDetailsLayout(name: string, description: string, version: string, source: string, author?: string): { page: HTMLElement; actions: HTMLElement; body: HTMLElement } {
    const page = text("div", "", "extension-details-page");
    const header = text("div", "", "tool-detail-tab-header");
    const left = text("div", "", "tool-detail-tab-header-left");
    const icon = text("div", "", "tool-detail-tab-icon-shell");
    const glyph = text("span", "", "extension-details-icon");
    glyph.setAttribute("aria-hidden", "true");
    icon.append(glyph);
    const meta = text("div", "", "tool-detail-tab-meta");
    const tags = text("div", "", "tool-detail-tab-tags");
    tags.append(text("span", "Connection provider"));
    const details = text("div", "", "tool-detail-tab-meta-list");
    details.append(text("span", version), text("span", source));
    if (author) details.append(text("span", author));
    const actions = text("div", "", "tool-detail-tab-actions");
    meta.append(tags, text("h1", name, "tool-detail-tab-name"));
    if (description) meta.append(text("p", description, "tool-detail-tab-description"));
    meta.append(details, actions);
    left.append(icon, meta);
    header.append(left);
    const body = text("div", "", "extension-details-body");
    page.append(header, body);
    return { page, actions, body };
}

function appendNotice(container: HTMLElement, message: string, isError = false): void {
    const notice = text("p", message, `extension-details-notice${isError ? " extension-details-error" : ""}`);
    if (isError) notice.setAttribute("role", "alert");
    container.append(notice);
}

async function openExtensionDetails(id: string): Promise<void> {
    const item = (await window.toolboxAPI.extensions.list()).find((extension) => extension.id === id);
    if (!item) throw new Error("Extension is no longer installed");
    await openLocalPageAsTab(`extension-${id}`, item.name, (panel) => renderDetails(panel, item));
}

function renderDetails(panel: HTMLElement, item: InstalledExtension): void {
    const source = item.source === "local" ? "Local development" : item.source === "npm" ? "npm" : (item.sourceLabel ?? "Marketplace");
    const { page, actions, body } = createDetailsLayout(item.name, item.description, item.version, source, item.author);
    appendNotice(body, "Only load extensions you trust. Connection providers run code with Node.js privileges.");
    if (item.error) appendNotice(body, `Error: ${item.error}`, true);
    const providers = text("section", "", "extension-details-section");
    providers.append(text("h2", "Connection providers", "extension-details-section-title"));
    if (!item.providers.length) providers.append(text("p", "No providers are currently available.", "extension-details-muted"));
    for (const provider of item.providers) {
        const row = text("div", "", "extension-provider-card");
        const info = text("div", "", "extension-provider-info");
        const status = text("p", "", "extension-details-muted");
        status.append(text("span", provider.status, `extension-provider-status extension-provider-status-${provider.status}`));
        status.append(document.createTextNode(` · ${provider.connectionCount} ${provider.connectionCount === 1 ? "connection" : "connections"}`));
        info.append(text("h3", provider.displayName), status);
        if (provider.error) appendNotice(info, `Error: ${provider.error}`, true);
        row.append(info);
        row.append(
            createButton("Refresh connections", async () => {
                await window.toolboxAPI.extensions.refreshProvider(provider.id);
                await openExtensionDetails(item.id);
            }),
        );
        providers.append(row);
    }
    body.append(providers);
    actions.append(
        createButton("Reload", async () => {
            await window.toolboxAPI.extensions.reload(item.id);
            await openExtensionDetails(item.id);
        }),
    );
    if (item.source !== "local") {
        actions.append(
            createButton("Update", async () => {
                if (item.source === "public" && !window.confirm("Install the currently selected marketplace release? It may be older than the installed version.")) return;
                await window.toolboxAPI.extensions.update(item.id);
                await openExtensionDetails(item.id);
            }),
        );
    }
    actions.append(
        createButton(item.source === "local" ? "Unload" : "Uninstall", async () => {
            const count = item.providers.reduce((sum, provider) => sum + provider.connectionCount, 0);
            const names = item.providers.map((provider) => provider.displayName).join(", ");
            if (
                !window.confirm(
                    `${item.source === "local" ? "Unload" : "Uninstall"} ${item.name}? ${names ? `Providers: ${names}. ` : ""}Its ${count} supplied connection(s) will become unavailable to open tools.${item.source === "local" ? " Source files will not be deleted." : ""}`,
                )
            )
                return;
            await window.toolboxAPI.extensions.unload(item.id);
            actions.replaceChildren();
            body.replaceChildren(text("p", "This extension has been removed.", "extension-details-notice"));
        }),
    );
    if (item.readmeUrl) actions.append(createButton("Documentation", async () => window.toolboxAPI.openExternal(item.readmeUrl!)));
    panel.replaceChildren(page);
}

async function openCatalogDetails(item: ExtensionCatalogEntry): Promise<void> {
    await openLocalPageAsTab(`catalog-extension-${item.sourceId}-${item.id}`, item.name, (panel) => {
        const { page, actions, body } = createDetailsLayout(item.name, item.description, item.version, item.sourceLabel, item.author || "Unknown publisher");
        appendNotice(body, "Only install extensions you trust. Connection providers run code with Node.js privileges.");
        if (item.status === "deprecated") appendNotice(body, "This extension is deprecated.");
        if (item.compatibilityError) appendNotice(body, item.compatibilityError, true);
        if (!item.compatibilityError)
            actions.append(
                createButton(
                    "Install",
                    async () => {
                        if (!window.confirm(`Install ${item.name} ${item.version} from ${item.sourceLabel}? This may replace an existing version. This provider can run code with Node.js privileges.`))
                            return;
                        const installed = await window.toolboxAPI.extensions.install(item.sourceId, item.id, item.version);
                        await openExtensionDetails(installed.id);
                    },
                    true,
                ),
            );
        if (item.readmeUrl) actions.append(createButton("Documentation", async () => window.toolboxAPI.openExternal(item.readmeUrl!)));
        panel.replaceChildren(page);
    });
}

export async function loadExtensions(): Promise<void> {
    const container = document.getElementById("extensions-list");
    if (!container) return;
    const generation = ++renderGeneration;
    document.getElementById("extensions-installed")?.setAttribute("aria-pressed", String(view === "installed"));
    document.getElementById("extensions-browse")?.setAttribute("aria-pressed", String(view === "browse"));
    try {
        container.replaceChildren();
        const search = (document.getElementById("extensions-search") as HTMLInputElement | null)?.value.toLowerCase().trim() ?? "";
        if (view === "browse") {
            container.append(text("p", "Loading extension catalogs...", "extension-message"));
            const [catalog, installed] = await Promise.all([window.toolboxAPI.extensions.catalog(), window.toolboxAPI.extensions.list()]);
            if (generation !== renderGeneration) return;
            container.replaceChildren();
            for (const issue of catalog.issues) container.append(text("p", issue, "extension-message extension-issue"));
            const sourceFilter = document.createElement("select");
            sourceFilter.className = "fluent-input";
            sourceFilter.setAttribute("aria-label", "Filter by marketplace source");
            sourceFilter.append(new Option("All sources", ""));
            for (const source of [...new Map(catalog.entries.map((entry) => [entry.sourceId, entry.sourceLabel])).entries()]) sourceFilter.append(new Option(source[1], source[0]));
            container.append(sourceFilter);
            const results = document.createElement("div");
            results.className = "extension-results";
            container.append(results);
            const renderResults = () => {
                results.replaceChildren();
                const filtered = catalog.entries.filter(
                    (item) => (!sourceFilter.value || item.sourceId === sourceFilter.value) && `${item.name} ${item.packageName} ${item.description} ${item.author}`.toLowerCase().includes(search),
                );
                if (!filtered.length) results.append(text("p", "No extensions found in the available catalogs.", "extension-message"));
                for (const item of filtered) {
                    const card = document.createElement("button");
                    card.type = "button";
                    card.className = "extension-card";
                    const existing = installed.find((extension) => extension.packageName === item.packageName);
                    const state =
                        item.compatibilityError ??
                        (existing
                            ? existing.sourceId !== item.sourceId
                                ? "Installed from another source"
                                : item.version !== existing.version
                                  ? "Different version available"
                                  : "Installed"
                            : "Available");
                    card.append(
                        text("strong", item.name),
                        text("span", `${item.author || "Unknown publisher"} · ${item.sourceLabel}`),
                        text("span", `${item.version} · ${state}${item.status === "deprecated" ? " · Deprecated" : ""}`),
                        text("span", item.description),
                    );
                    card.addEventListener("click", () => void openCatalogDetails(item).catch(report));
                    results.append(card);
                }
            };
            sourceFilter.addEventListener("change", renderResults);
            renderResults();
            return;
        }
        const items = await window.toolboxAPI.extensions.list();
        if (generation !== renderGeneration) return;
        const filtered = items.filter((item) => `${item.name} ${item.packageName} ${item.description}`.toLowerCase().includes(search));
        if (!filtered.length) container.append(text("p", search ? "No extensions match your search." : "No extensions installed. Browse to find extensions.", "extension-message"));
        for (const item of filtered) {
            const card = document.createElement("button");
            card.type = "button";
            card.className = "extension-card";
            card.dataset.extensionId = item.id;
            const status = item.error ? "Error" : item.providers.length ? item.providers.map((provider) => provider.status).join(", ") : "Starting";
            card.append(text("strong", item.name), text("span", `${item.version} · ${status}`), text("span", item.description));
            card.addEventListener("click", () => void openExtensionDetails(item.id).catch(report));
            container.append(card);
        }
        if (filtered.some((item) => item.source === "private" || item.source === "public"))
            void window.toolboxAPI.extensions
                .catalog()
                .then((catalog) => {
                    if (generation !== renderGeneration) return;
                    for (const item of filtered) {
                        if (item.source !== "private" && item.source !== "public") continue;
                        const newer = catalog.entries.find(
                            (entry) =>
                                entry.packageName === item.packageName &&
                                entry.sourceId === item.sourceId &&
                                !entry.compatibilityError &&
                                (item.source === "public" ? entry.version !== item.version : compareVersions(entry.version, item.version) > 0),
                        );
                        if (!newer) continue;
                        const button = Array.from(container.querySelectorAll<HTMLButtonElement>(".extension-card")).find((candidate) => candidate.dataset.extensionId === item.id);
                        button?.append(text("span", `Marketplace version available: ${newer.version}`));
                    }
                })
                .catch((error) => logError("[Extensions] Could not check for updates", error));
    } catch (error) {
        if (generation !== renderGeneration) return;
        container.replaceChildren(text("p", `Unable to load extensions: ${error instanceof Error ? error.message : String(error)}`, "extension-message extension-issue"));
        logError("[Extensions] Failed to list extensions", error);
    }
}

export function initializeExtensions(): void {
    const bindAction = (id: string, busyLabel: string, action: () => Promise<void>) => {
        const button = document.getElementById(id) as HTMLButtonElement | null;
        button?.addEventListener("click", () => {
            const label = button.textContent;
            button.disabled = true;
            button.textContent = busyLabel;
            void perform(action).finally(() => {
                button.disabled = false;
                button.textContent = label;
            });
        });
    };
    const localPath = document.getElementById("extensions-local-path") as HTMLInputElement | null;
    document.getElementById("extensions-browse-local")?.addEventListener("click", () => {
        void (async () => {
            try {
                const root = await window.toolboxAPI.openDirectoryPicker();
                if (root && localPath) localPath.value = root;
            } catch (error) {
                report(error);
            }
        })();
    });
    bindAction("extensions-load-local", "Loading...", async () => {
        const root = localPath?.value.trim();
        if (!root) throw new Error("Select an extension directory first");
        if (!window.confirm("Only load extensions you trust. Connection providers run code with Node.js privileges. Continue?")) return;
        const extension = await window.toolboxAPI.extensions.loadLocal(root);
        if (localPath) localPath.value = "";
        await openExtensionDetails(extension.id);
    });
    bindAction("extensions-install-npm", "Installing...", async () => {
        const npmInput = document.getElementById("extensions-npm-input") as HTMLInputElement | null;
        const spec = npmInput?.value.trim();
        if (!spec) throw new Error("Enter an npm extension package name");
        if (!window.confirm(`Install ${spec}? Connection providers run code with Node.js privileges.`)) return;
        const extension = await window.toolboxAPI.extensions.installNpm(spec);
        if (npmInput) npmInput.value = "";
        await openExtensionDetails(extension.id);
    });
    document.getElementById("extensions-npm-input")?.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
            event.preventDefault();
            document.getElementById("extensions-install-npm")?.click();
        }
    });
    document.getElementById("extensions-installed")?.addEventListener("click", () => {
        view = "installed";
        void loadExtensions();
    });
    document.getElementById("extensions-browse")?.addEventListener("click", () => {
        view = "browse";
        void loadExtensions();
    });
    document.getElementById("extensions-search")?.addEventListener("input", () => void loadExtensions());
    document.getElementById("manage-connection-providers-btn")?.addEventListener("click", () => {
        view = "installed";
        if (!document.getElementById("sidebar-extensions")?.classList.contains("active") || document.getElementById("sidebar")?.classList.contains("collapsed")) switchSidebar("extensions");
        void loadExtensions();
    });
    document.getElementById("debug-manage-providers-btn")?.addEventListener("click", () => {
        view = "installed";
        if (!document.getElementById("sidebar-extensions")?.classList.contains("active") || document.getElementById("sidebar")?.classList.contains("collapsed")) switchSidebar("extensions");
        else void loadExtensions();
    });
}
