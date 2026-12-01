const vscode = acquireVsCodeApi();

/**
 * Klientský skript panelu (běží uvnitř webview).
 *
 * Panel je RYCHLÝ PŘÍSTUP pro studenty. Skládá se z bloků – jeden blok na
 * platformu (MicroPython, CircuitPython) a blok „Na PC bez desky“. Každý blok
 * ukazuje:
 *  - připojené desky té platformy (port, disk, jméno, firmware),
 *  - pár základních tlačítek (pole `group` a `platform` v nastavení),
 *  - „Další příkazy“: všechny ostatní příkazy nástroje podle skupin, s hledáním
 *    (z katalogu příkazů – deska.py commands --json),
 *  - u každého příkazu ⓘ: nápověda přímo v panelu (popis, volby, příklady)
 *    a odkaz na podrobný návod docs/prikazy/<prikaz>.md.
 * Pravé tlačítko myši na příkazu nebo desce otevře nativní menu VS Code
 * (data v atributu data-vscode-context, položky v package.json).
 * Blok, pro který není připojená žádná deska, je ztlumený (tlačítka fungují dál).
 *
 * Zprávy z rozšíření:
 *  - { commands, notice, os }  tlačítka; notice = text místo tlačítek; os = process.platform
 *  - { devices }               seznam připojených desek (devices.js)
 *  - { catalog }               katalog příkazů { status, groups, commands } (catalog.js)
 *  - { showHelp: {tool, name} } ukázat nápovědu k příkazu (z kontextového menu)
 *
 * Zprávy do rozšíření:
 *  - { ready: true }                          webview je připravené
 *  - { command: id }                          klik na základní tlačítko
 *  - { refreshDevices: true }                 klik na „↻“
 *  - { selectDevice: {platform, target} }     klik na desku (výběr)
 *  - { runCatalog: {tool, name, withParams} } spustit příkaz z katalogu
 *  - { openDoc: {tool, name} }, { openDocIndex: true }  návody
 *  - { log: { message } }                     ladicí zprávy do Output kanálu
 *
 * Všechny texty z nastavení, seznamu desek i katalogu se vkládají přes
 * textContent (nikdy jako HTML), takže nemohou rozbít stránku.
 */

let commands = [];
let notice = null;
let os = "win32";
let devicesState = { status: "disabled" };
let catalog = { status: "loading" };

// Stav, který přežije překreslení i skrytí panelu
const saved = vscode.getState() || {};
const ui = {
    more: saved.more || {},         // { mpy: true } = „Další příkazy“ rozbalené
    query: saved.query || {},       // hledaný text v bloku
    help: new Set(saved.help || []) // otevřené nápovědy "cpy:upload"
};
function saveState() {
    vscode.setState({ more: ui.more, query: ui.query, help: [...ui.help] });
}

function logToExtension(message) {
    vscode.postMessage({ log: { message: `[Webview] ${message}` } });
}

/** Pomocná funkce: vytvoří element s třídou a textem. */
function el(tag, className, text) {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
}

/** Data pro nativní kontextové menu VS Code (pravé tlačítko myši). */
function setContext(element, data) {
    element.dataset.vscodeContext = JSON.stringify({ ...data, preventDefaultContextMenuItems: true });
}

window.addEventListener("message", event => {
    const msg = event.data || {};
    if (msg.commands) {
        commands = msg.commands;
        notice = msg.notice || null;
        os = msg.os || os;
    }
    if (msg.devices) devicesState = msg.devices;
    if (msg.catalog) catalog = msg.catalog;
    if (msg.showHelp) {
        openHelp(msg.showHelp.tool, msg.showHelp.name);
        return;
    }
    if (msg.commands || msg.devices || msg.catalog) render();
});

// Po načtení webview dáme rozšíření vědět, že jsme připraveni
vscode.postMessage({ ready: true });
logToExtension("panel.js loaded, sent ready");

// ---------------- Katalog ----------------

const TOOL_OF = { micropython: "mpy", circuitpython: "cpy" };

function catalogOk() {
    return catalog && catalog.status === "ok" && Array.isArray(catalog.commands);
}

function findEntry(tool, name) {
    if (!catalogOk() || !tool) return null;
    return catalog.commands.find(c => c.tool === tool && (c.name === name || (c.aliases || []).includes(name))) || null;
}

/** Příkaz základního tlačítka → (nástroj, jméno), např. "python .vscode/deska.py mpy wipe --yes". */
function entryOfButton(cmd) {
    const m = /deska\.py["']?\s+(cpy|mpy)\s+(\S+)/.exec(cmd.command || "");
    return m ? findEntry(m[1], m[2]) : null;
}

function hasParams(entry) {
    return !!entry.param || (entry.options || []).some(o => o.flag !== "--json");
}

function commandContext(entry) {
    return { webviewSection: "mpCommand", mpTool: entry.tool, mpCmd: entry.name,
             mpHasParams: hasParams(entry), mpInCatalog: true };
}

/** Text bez diakritiky a malými písmeny – pro hledání. */
function plain(s) {
    return String(s || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase();
}

function shellLine(line) {
    // "cpy plot --y2=3" → ".\cpy plot --y2=3" (Windows) / "./cpy.sh plot --y2=3"
    const [tool, ...rest] = line.split(" ");
    return (os === "win32" ? `.\\${tool}` : `./${tool}.sh`) + (rest.length ? " " + rest.join(" ") : "");
}

// ---------------- Vykreslení ----------------

/** Vykreslí celý panel: záhlaví, bloky, patičku. */
function render() {
    // Překreslení (např. nový seznam desek každých pár sekund) nesmí vzít kurzor z hledání
    const active = document.activeElement;
    const typing = active && active.classList && active.classList.contains("more-search")
        ? { tool: active.dataset.tool, pos: active.selectionStart } : null;

    renderBlocks();

    if (typing) {
        const search = document.querySelector(`.more-search[data-tool="${typing.tool}"]`);
        if (search) {
            search.focus();
            search.setSelectionRange(typing.pos, typing.pos);
        }
    }
}

function renderBlocks() {
    renderHeader();

    const root = document.getElementById("toolbar");
    root.textContent = "";

    if (notice) {
        root.appendChild(el("div", "hint notice", notice));
        return;
    }
    if (!commands || commands.length === 0) {
        root.appendChild(el("div", "hint", "Žádné příkazy nejsou k dispozici."));
        return;
    }

    for (const block of groupCommands()) {
        root.appendChild(renderBlock(block));
    }
    root.appendChild(renderFooter());
}

/**
 * Záhlaví „Desky ↻“ se stavem zjišťování desek.
 * Když seznam desek není zapnutý (devicesCommand), záhlaví se skryje.
 */
function renderHeader() {
    const box = document.getElementById("devices");
    box.textContent = "";
    if (devicesState.status === "disabled" || notice) {
        box.hidden = true;
        return;
    }
    box.hidden = false;

    const head = el("div", "section-head");
    head.appendChild(el("span", "section-title", "Desky"));
    let state = "";
    if (devicesState.status === "loading") state = "hledám…";
    else if (devicesState.status === "ok" && devicesState.updated) state = devicesState.updated;
    head.appendChild(el("span", "header-state", state));
    const refresh = el("button", "icon-button", devicesState.refreshing ? "…" : "↻");
    refresh.title = "Znovu zjistit připojené desky";
    refresh.onclick = () => vscode.postMessage({ refreshDevices: true });
    head.appendChild(refresh);
    box.appendChild(head);

    if (devicesState.status === "error") {
        box.appendChild(el("div", "hint error", "Připojené desky se nepodařilo zjistit."));
        box.appendChild(el("div", "hint small", devicesState.message || ""));
    }
}

/** Seskupí tlačítka do bloků podle pole `group` (v pořadí z nastavení). */
function groupCommands() {
    const blocks = [];
    const byName = new Map();
    for (const cmd of commands) {
        const name = cmd.group || "";
        if (!byName.has(name)) {
            const b = { name, platform: cmd.platform, items: [] };
            byName.set(name, b);
            blocks.push(b);
        }
        byName.get(name).items.push(cmd);
    }
    return blocks;
}

/** Jeden blok: název platformy, připojené desky, tlačítka, další příkazy. */
function renderBlock(block) {
    const section = el("section", "block" + (block.platform ? ` platform-${block.platform}` : ""));
    const devices = devicesOf(block.platform);
    if (devices && devices.length === 0) section.classList.add("inactive");
    const tool = TOOL_OF[block.platform];

    // Záhlaví bloku: název + stav připojení
    const head = el("div", "block-head");
    head.appendChild(el("span", "block-title", block.name || "Příkazy"));
    if (devices) {
        head.appendChild(el("span", "block-state", devices.length ? "připojena" : "nepřipojena"));
    }
    section.appendChild(head);

    // Připojené desky této platformy
    const hasMultiple = devices && devices.length > 1;
    for (const d of devices || []) {
        section.appendChild(renderDevice(d, block.platform, tool, hasMultiple));
        if (d.firmware) section.appendChild(el("div", "device-sub small", d.firmware));
        if (d.note) section.appendChild(el("div", "device-sub warn", d.note));
    }

    // Základní tlačítka (v panelu text `label`, jinak `name`) s ⓘ
    for (const cmd of block.items) {
        const entry = entryOfButton(cmd);
        const row = el("div", "cmd-row");
        const btn = el("button", "command", cmd.label || cmd.name);
        btn.title = (entry ? entry.short + "\n" : "") + (cmd.command || "");
        if (cmd.confirm) {
            // Nevratná akce: odsazená od ostatních, rozšíření se před spuštěním zeptá
            row.classList.add("danger");
            btn.title += "\n(před spuštěním se zeptá)";
        }
        if (cmd.color) btn.style.setProperty("--btn-color", cmd.color);
        btn.onclick = () => {
            logToExtension(`Button clicked → ${cmd.id}`);
            vscode.postMessage({ command: cmd.id });
        };
        row.appendChild(btn);
        if (entry) {
            setContext(row, commandContext(entry));
            row.appendChild(infoButton(entry));
        }
        section.appendChild(row);
        if (entry && ui.help.has(helpKey(entry))) section.appendChild(renderHelp(entry));
    }

    // Další příkazy z katalogu (jen bloky platforem)
    if (tool && catalogOk()) section.appendChild(renderMore(tool, block.items));
    return section;
}

/** Řádek desky: výběr kliknutím, pravé tlačítko = akce s deskou. */
function renderDevice(d, platform, tool, hasMultiple) {
    const dev = el("div", "block-device" + (hasMultiple ? " selectable" : "") + (d.active ? " is-active" : ""));
    if (hasMultiple) {
        dev.appendChild(el("span", "device-radio", d.active ? "●" : "○"));
        dev.title = d.active
            ? (d.selected ? "Ručně vybraná deska. Kliknutím vrátíte na automatický výběr." : "Aktivní deska (výchozí). Kliknutím potvrdíte ruční výběr.")
            : "Kliknutím vyberete tuto desku jako aktivní.";
        dev.onclick = () => {
            const target = (d.active && d.selected) ? "auto" : (d.port || d.drive);
            vscode.postMessage({ selectDevice: { platform, target } });
        };
    } else if (d.active) {
        const dot = el("span", "device-dot", "●");
        dot.title = "Aktivní deska";
        dev.appendChild(dot);
    }
    dev.title = (dev.title ? dev.title + "\n" : "") + "Pravé tlačítko myši: která to je, pojmenovat, diagnostika…";
    if (tool) {
        setContext(dev, {
            webviewSection: "mpDevice", mpTool: tool, mpPort: d.port || "", mpDrive: d.drive || "",
            mpTarget: d.label || d.port || d.drive || "", mpHasDrive: !!d.drive
        });
    }

    const where = [d.port, d.drive].filter(Boolean).join(" · ");
    dev.appendChild(el("span", "where", where));
    if (d.name) dev.appendChild(el("span", "device-name", d.name));
    if (d.selected) dev.appendChild(el("span", "device-badge", "vybrána"));
    return dev;
}

function helpKey(entry) {
    return `${entry.tool}:${entry.name}`;
}

/** Tlačítko ⓘ: otevře / zavře nápovědu k příkazu přímo v panelu. */
function infoButton(entry) {
    const b = el("button", "icon-button info-button", "ⓘ");
    b.title = `Nápověda: ${entry.tool} ${entry.name}`;
    b.onclick = (ev) => {
        ev.stopPropagation();
        toggleHelp(entry);
    };
    return b;
}

function toggleHelp(entry) {
    const key = helpKey(entry);
    if (ui.help.has(key)) ui.help.delete(key);
    else ui.help.add(key);
    saveState();
    render();
}

/** Otevře nápovědu (z kontextového menu) a posune panel k ní. */
function openHelp(tool, name) {
    const entry = findEntry(tool, name);
    if (!entry) return;
    ui.help.add(helpKey(entry));
    if (!entry.basic) ui.more[tool] = true;
    saveState();
    render();
    const card = document.querySelector(`[data-help="${helpKey(entry)}"]`);
    if (card) card.scrollIntoView({ block: "nearest", behavior: "smooth" });
}

/** „Další příkazy“: všechny příkazy nástroje kromě základních tlačítek, podle skupin. */
function renderMore(tool, buttons) {
    const basicNames = new Set(buttons.map(entryOfButton).filter(Boolean).map(e => e.name));
    const entries = catalog.commands.filter(c => c.tool === tool && !basicNames.has(c.name));
    const box = el("div", "more");
    const open = !!ui.more[tool];

    const head = el("button", "more-head", `${open ? "▾" : "▸"} Další příkazy (${entries.length})`);
    head.title = "Všechny ostatní příkazy s nápovědou";
    head.onclick = () => {
        ui.more[tool] = !open;
        saveState();
        render();
    };
    box.appendChild(head);
    if (!open) return box;

    const search = el("input", "more-search");
    search.type = "search";
    search.dataset.tool = tool;
    search.placeholder = "hledat příkaz…";
    search.value = ui.query[tool] || "";
    box.appendChild(search);

    const list = el("div", "more-list");
    for (const g of catalog.groups || []) {
        const items = entries.filter(c => c.group === g.id);
        if (!items.length) continue;
        const group = el("div", "more-group");
        group.appendChild(el("div", "more-group-title", g.title));
        for (const entry of items) {
            group.appendChild(renderMoreItem(entry));
            if (ui.help.has(helpKey(entry))) group.appendChild(renderHelp(entry));
        }
        list.appendChild(group);
    }
    box.appendChild(list);

    const filter = () => {
        ui.query[tool] = search.value;
        saveState();
        const q = plain(search.value.trim());
        for (const item of list.querySelectorAll(".more-item")) {
            item.hidden = !!q && !item.dataset.search.includes(q);
        }
        for (const group of list.querySelectorAll(".more-group")) {
            group.hidden = ![...group.querySelectorAll(".more-item")].some(i => !i.hidden);
        }
    };
    search.oninput = filter;
    filter();
    return box;
}

function renderMoreItem(entry) {
    const item = el("div", "more-item" + (entry.danger ? " danger" : ""));
    item.tabIndex = 0;
    item.dataset.search = plain([entry.name, ...(entry.aliases || []), entry.short, entry.text].join(" "));
    item.title = `${entry.short}\nKlik = spustit · pravé tlačítko = volby, nápověda, návod`;
    setContext(item, commandContext(entry));

    const name = el("span", "more-name");
    name.appendChild(el("span", "more-cmd", (entry.danger ? "⚠ " : "") + entry.name));
    if (entry.args) name.appendChild(el("span", "more-args", " " + entry.args));
    item.appendChild(name);
    item.appendChild(el("span", "more-short", entry.short));
    item.appendChild(infoButton(entry));

    const run = () => vscode.postMessage({ runCatalog: { tool: entry.tool, name: entry.name, withParams: false } });
    item.onclick = run;
    item.onkeydown = (ev) => {
        if (ev.key === "Enter") run();
    };
    return item;
}

/** Nápověda k příkazu: popis, vlastnosti, volby, příklady a tlačítka. */
function renderHelp(entry) {
    const card = el("div", "help-card" + (entry.danger ? " danger" : ""));
    card.dataset.help = helpKey(entry);

    const title = el("div", "help-title");
    title.appendChild(el("code", "", `${entry.tool} ${entry.name}${entry.args ? " " + entry.args : ""}`));
    const close = el("button", "icon-button", "✕");
    close.title = "Zavřít nápovědu";
    close.onclick = () => toggleHelp(entry);
    title.appendChild(close);
    card.appendChild(title);
    card.appendChild(el("div", "help-short", entry.short));

    if (entry.danger) {
        card.appendChild(el("div", "help-danger", entry.danger === "firmware"
            ? "⚠ Mění firmware desky – před spuštěním se zeptá."
            : "⚠ Nevratně smaže data na desce – před spuštěním se zeptá."));
    }
    renderMarkdown(entry.text, card);
    if (entry.note) renderMarkdown(entry.note, card);

    const facts = [];
    if (entry.port) facts.push("sériový port");
    if (entry.writes) facts.push("zapisuje na desku");
    if (entry.stops) facts.push("zastaví program");
    if (facts.length) {
        const badges = el("div", "badges");
        for (const f of facts) badges.appendChild(el("span", "badge", f));
        card.appendChild(badges);
    }

    const opts = (entry.options || []);
    if (opts.length) {
        card.appendChild(el("div", "help-sub", "Volby"));
        const dl = el("dl", "help-options");
        for (const o of opts) {
            dl.appendChild(el("dt", "", o.flag + (o.arg ? `=${o.arg}` : "")));
            const dd = el("dd");
            renderInline(o.text, dd);
            dl.appendChild(dd);
        }
        card.appendChild(dl);
    }
    if ((entry.examples || []).length) {
        card.appendChild(el("div", "help-sub", "Příklady"));
        for (const ex of entry.examples) {
            const row = el("div", "help-example");
            row.appendChild(el("code", "", shellLine(ex.command)));
            if (ex.text) row.appendChild(el("span", "small", " " + ex.text));
            card.appendChild(row);
        }
    }

    const actions = el("div", "help-actions");
    const run = el("button", "small-button", "▶ Spustit");
    run.onclick = () => vscode.postMessage({ runCatalog: { tool: entry.tool, name: entry.name, withParams: false } });
    actions.appendChild(run);
    if (hasParams(entry)) {
        const withP = el("button", "small-button", "Spustit s volbami…");
        withP.onclick = () => vscode.postMessage({ runCatalog: { tool: entry.tool, name: entry.name, withParams: true } });
        actions.appendChild(withP);
    }
    const doc = el("button", "small-button", "📖 Podrobný návod");
    doc.onclick = () => vscode.postMessage({ openDoc: { tool: entry.tool, name: entry.name } });
    actions.appendChild(doc);
    card.appendChild(actions);
    return card;
}

/** Jednoduchý Markdown z katalogu: odstavce, odrážky "- ", `kód`, **tučně**. Bez HTML. */
function renderMarkdown(text, parent) {
    for (const block of String(text || "").split(/\n\s*\n/)) {
        const lines = block.split("\n").filter(l => l.trim());
        if (!lines.length) continue;
        if (lines.every(l => l.trim().startsWith("- "))) {
            const ul = el("ul", "help-list");
            for (const l of lines) {
                const li = el("li");
                renderInline(l.trim().slice(2), li);
                ul.appendChild(li);
            }
            parent.appendChild(ul);
        } else {
            const p = el("p", "help-text");
            renderInline(lines.join(" "), p);
            parent.appendChild(p);
        }
    }
}

function renderInline(text, parent) {
    for (const part of String(text || "").split(/(`[^`]+`|\*\*[^*]+\*\*)/)) {
        if (!part) continue;
        if (part.startsWith("`") && part.endsWith("`")) parent.appendChild(el("code", "", part.slice(1, -1)));
        else if (part.startsWith("**") && part.endsWith("**")) parent.appendChild(el("strong", "", part.slice(2, -2)));
        else parent.appendChild(document.createTextNode(part));
    }
}

/** Patička: deska v bootloaderu (pokud je), návody a nápověda v terminálu. */
function renderFooter() {
    const foot = el("div", "footer");
    for (const d of devicesOf("bootloader") || []) {
        foot.appendChild(el("div", "hint warn",
            `Deska v režimu bootloaderu (${d.drive}): stiskněte RESET, nebo nahrajte firmware.`));
    }
    const win = os === "win32";
    const help = win ? ".\\cpy help <příkaz>" : "./cpy.sh help <příkaz>";
    if (catalogOk()) {
        const docs = el("button", "link-button", "📖 Návody ke všem příkazům");
        docs.title = "docs/prikazy/README.md";
        docs.onclick = () => vscode.postMessage({ openDocIndex: true });
        foot.appendChild(docs);
        foot.appendChild(el("div", "hint small",
            `ⓘ = nápověda u příkazu · pravé tlačítko myši = další akce · v terminálu: ${help}`));
    } else {
        const mpy = win ? ".\\mpy help" : "./mpy.sh help";
        const cpy = win ? ".\\cpy help" : "./cpy.sh help";
        foot.appendChild(el("div", "hint small", `Další příkazy v terminálu: ${mpy}  ·  ${cpy}`));
        if (catalog.status === "error") {
            foot.appendChild(el("div", "hint small error", `Katalog příkazů se nepodařilo načíst: ${catalog.message || ""}`));
        }
    }
    return foot;
}

/**
 * Připojené desky dané platformy.
 *  - undefined: nevíme (blok nemá platformu, nebo seznam desek není k dispozici)
 *  - pole (může být prázdné): připojené desky
 */
function devicesOf(platform) {
    if (!platform || devicesState.status !== "ok") return undefined;
    return (devicesState.devices || []).filter(d => d.platform === platform);
}
