// catalog.js
const vscode = require("vscode");
const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const { logger } = require("./logging");
const { pythonCommand } = require("./settings");

/**
 * Katalog všech příkazů nástroje s nápovědou.
 *
 * Rozšíření popis příkazů nemá v sobě – dodá ho nástroj projektu
 * (nastavení `micropython.catalogCommand`, typicky
 * `python .vscode/deska.py commands --json`). Panel tak vždy ukazuje
 * přesně ty příkazy a volby, které nainstalovaná verze nástroje umí.
 *
 * JSON (zkráceně):
 *   { "version": 1,
 *     "groups":   [{ "id": "program", "title": "Program na desce" }, ...],
 *     "commands": [{ "tool": "cpy", "name": "upload", "aliases": [], "group": "soubory",
 *                    "args": "[--all]", "short": "...", "text": "markdown", "note": "...",
 *                    "options": [{ "flag": "--all", "arg": null, "text": "..." }],
 *                    "param": { "label", "required", "placeholder", "files", "choices" } | null,
 *                    "examples": [{ "command": "cpy upload", "text": "..." }],
 *                    "port", "writes", "stops": bool,
 *                    "danger": null | "data" | "firmware", "confirm": "...", "yes": bool,
 *                    "basic": "cpy-upload" | null, "doc": "docs/prikazy/upload.md" }] }
 *
 * Starší nástroj bez katalogu → panel ukáže jen základní tlačítka (status "missing").
 * Katalog se načte znovu, když se změní soubor nástroje (.vscode/deska.py).
 */
class Catalog {
    /**
     * @param {string|undefined} command - příkaz z nastavení (prázdný = bez katalogu)
     * @param {string|undefined} cwd - kořen projektu
     * @param {vscode.OutputChannel} out
     */
    constructor(command, cwd, out) {
        this.command = (command || "").trim();
        this.cwd = cwd;
        this.out = out;
        this.state = this.command ? { status: "loading" } : { status: "missing" };
        this.listeners = new Set();
        this._stamp = null;
        this._loading = null;
    }

    /** Zavolá fn(state) po každém načtení katalogu. Vrací funkci pro odhlášení. */
    onChange(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    /** Čas změny nástroje – podle něj se pozná, že je potřeba katalog načíst znovu. */
    _toolStamp() {
        try {
            return fs.statSync(path.join(this.cwd || "", ".vscode", "deska.py")).mtimeMs;
        } catch (e) {
            return null;
        }
    }

    /** Načte katalog, když ještě není, nebo se nástroj od posledního načtení změnil. */
    refresh(force = false) {
        if (!this.command) return Promise.resolve(this.state);
        const stamp = this._toolStamp();
        if (!force && this.state.status === "ok" && stamp === this._stamp) return Promise.resolve(this.state);
        if (this._loading) return this._loading;
        this._loading = new Promise(resolve => {
            const options = {
                cwd: this.cwd, timeout: 20000, windowsHide: true, maxBuffer: 4 * 1024 * 1024,
                env: { ...process.env, PYTHONIOENCODING: "utf-8", PYTHONUTF8: "1", NO_COLOR: "1" }
            };
            cp.exec(this.command, options, (err, stdout, stderr) => {
                this._loading = null;
                this._stamp = stamp;
                this.state = parseCatalog(err, stdout, stderr);
                if (this.state.status === "ok") {
                    logger.info(this.out, `Command catalog loaded: ${this.state.commands.length} commands`);
                } else {
                    logger.warn(this.out, `Command catalog not available: ${this.state.message}`);
                }
                for (const fn of this.listeners) fn(this.state);
                resolve(this.state);
            });
        });
        return this._loading;
    }

    /** Příkaz katalogu podle nástroje a jména (nebo zkratky), jinak null. */
    find(tool, name) {
        if (this.state.status !== "ok") return null;
        return this.state.commands.find(c => c.tool === tool && (c.name === name || (c.aliases || []).includes(name))) || null;
    }
}

/** Výstup příkazu katalogu → stav: { status: "ok", groups, commands } | { status: "missing"|"error", message }. */
function parseCatalog(err, stdout, stderr) {
    const text = String(stdout || "");
    const start = text.indexOf("{");
    if (start >= 0) {
        try {
            const data = JSON.parse(text.slice(start));
            if (Array.isArray(data.commands)) {
                return { status: "ok", groups: data.groups || [], commands: data.commands };
            }
        } catch (e) {
            // pokračujeme na chybové hlášení níže
        }
    }
    const detail = String(stderr || "").trim() || (err && err.message) || text.trim() || "neznámá chyba";
    // Starší deska.py příkaz "commands" nezná – vypíše nápovědu (není to chyba projektu)
    const missing = /Pouziti|Neznamy/.test(text);
    return { status: missing ? "missing" : "error", message: detail.split(/\r?\n/).slice(-3).join(" ") };
}

/** Argument pro příkazovou řádku: s mezerou nebo zvláštním znakem v uvozovkách. */
function quoteArg(arg) {
    const s = String(arg);
    return /^[\w.:\\/=,+@-]+$/.test(s) ? s : `"${s.replace(/"/g, "")}"`;
}

/** Celá příkazová řádka pro terminál: python .vscode/deska.py cpy upload --all */
function commandLine(entry, args = []) {
    return [pythonCommand(), ".vscode/deska.py", entry.tool, entry.name, ...args.map(quoteArg)].join(" ");
}

/**
 * Zeptá se na parametr příkazu (soubor, deska, jméno…). Vrací:
 *  - pole argumentů (může být prázdné = bez parametru)
 *  - undefined = uživatel to zrušil
 */
async function askParam(entry, param, ctx) {
    const title = `${entry.tool} ${entry.name}: ${param.label}`;
    // Výběr ze seznamu: pevný seznam, nebo připojené desky
    if (param.choices) {
        let items;
        if (param.choices === "devices") {
            const platform = entry.tool === "cpy" ? "circuitpython" : "micropython";
            items = (ctx.devices || []).filter(d => d.platform === platform).map(d => ({
                label: d.label || d.port || d.drive,
                description: [d.port, d.drive].filter(Boolean).join(" · "),
                detail: d.name,
                value: d.label || d.port || d.drive
            }));
            items.push({ label: "auto", description: "zrušit výběr (první nalezená deska)", value: "auto" });
        } else {
            items = param.choices.map(c => ({ label: c, value: c }));
        }
        if (!param.required) items.unshift({ label: "(bez parametru)", value: null });
        const pick = await vscode.window.showQuickPick(items, { title, placeHolder: `Vyberte: ${param.label}` });
        if (!pick) return undefined;
        return pick.value ? [pick.value] : [];
    }
    // Soubor z projektu (a s `browse` i odkudkoli z disku - např. firmware ve Stažených souborech)
    if (param.files && ctx.cwd) {
        const pattern = new vscode.RelativePattern(ctx.cwd, param.files);
        const found = await vscode.workspace.findFiles(pattern, "{**/.venv/**,**/node_modules/**,**/.git/**}", 300);
        const rel = found.map(u => path.relative(ctx.cwd, u.fsPath).split(path.sep).join("/")).sort();
        const items = rel.map(r => ({ label: r, value: r }));
        if (!param.required) items.unshift({ label: "(bez souboru – výchozí)", value: null });
        if (param.browse) items.push({ label: "$(folder-opened) Vybrat soubor…", description: "i mimo projekt", browse: true });
        if (!items.length) {
            vscode.window.showWarningMessage(`V projektu není žádný soubor ${param.files}.`);
            return undefined;
        }
        // Jediná možnost je „Vybrat soubor…“ → rovnou okno, bez zbytečného seznamu
        const pick = items.length === 1 && items[0].browse
            ? items[0]
            : await vscode.window.showQuickPick(items, { title, placeHolder: `Vyberte ${param.label}` });
        if (!pick) return undefined;
        if (pick.browse) {
            const file = await browseFile(title, param.files);
            return file ? [file] : undefined;
        }
        return pick.value ? [pick.value] : [];
    }
    // Volný text
    const value = await vscode.window.showInputBox({
        title, prompt: param.label, placeHolder: param.placeholder || "",
        validateInput: v => (param.required && !v.trim() ? "Tento parametr je povinný." : null)
    });
    if (value === undefined) return undefined;
    const v = value.trim();
    if (!v) return [];
    // Jméno desky může mít mezery (jeden argument), jinak víc slov = víc argumentů (lib install X)
    return entry.name === "name" ? [v] : v.split(/\s+/);
}

/**
 * Okno pro výběr souboru kdekoli na disku (začne ve Stažených souborech).
 * Přípony pro filtr se vezmou z masky: "**\/*.uf2" → uf2, "**\/*.{py,txt}" → py, txt.
 */
async function browseFile(title, glob) {
    const m = /\*\.\{?([\w,]+)\}?$/.exec(glob || "");
    const exts = m ? m[1].split(",") : [];
    const home = process.env.USERPROFILE || process.env.HOME || "";
    const downloads = path.join(home, "Downloads");
    const uris = await vscode.window.showOpenDialog({
        title, canSelectMany: false, openLabel: "Vybrat",
        defaultUri: fs.existsSync(downloads) ? vscode.Uri.file(downloads) : undefined,
        filters: exts.length ? { [exts.map(e => "." + e).join(", ")]: exts } : undefined
    });
    return uris && uris[0] ? uris[0].fsPath : undefined;
}

/** Volby příkazu: výběr (více najednou), u voleb s hodnotou se zeptá na hodnotu. */
async function askOptions(entry) {
    const options = (entry.options || []).filter(o => o.flag !== "--json");
    if (!options.length) return [];
    const picks = await vscode.window.showQuickPick(
        options.map(o => ({ label: o.flag + (o.arg ? `=${o.arg}` : ""), detail: o.text, option: o })),
        { title: `${entry.tool} ${entry.name}: volby`, placeHolder: "Zaškrtněte volby (Enter = bez voleb)", canPickMany: true }
    );
    if (!picks) return undefined;
    const args = [];
    for (const p of picks) {
        const o = p.option;
        if (!o.arg) {
            args.push(o.flag);
            continue;
        }
        const value = await vscode.window.showInputBox({
            title: `${entry.tool} ${entry.name} ${o.flag}`, prompt: o.text,
            placeHolder: o.flag === "--file" ? "last" : o.arg,
            validateInput: v => (v.trim() ? null : "Zadejte hodnotu.")
        });
        if (value === undefined) return undefined;
        args.push(`${o.flag}=${value.trim()}`);
    }
    return args;
}

/**
 * Potvrzení nebezpečného příkazu (smazání dat, změna firmwaru) v modálním dialogu.
 * Firmware má důraznější varování a tlačítko, které říká, co se stane.
 */
async function confirmDanger(entry) {
    if (!entry.danger) return true;
    const firmware = entry.danger === "firmware";
    const message = entry.confirm || (firmware ? "Změnit firmware desky?" : "Smazat data na desce?");
    const detail = firmware
        ? "POZOR: Příkaz mění firmware desky. Se špatným souborem nebo při přerušení přestane deska " +
          "fungovat, dokud nenahrajete správný firmware. Pokračujte jen tehdy, když víte, proč to děláte " +
          "(nebo vám to řekl vyučující)."
        : "Smazaná data nejde vrátit. Co nemáte v projektu na počítači, bude pryč.";
    const button = firmware ? "Ano, změnit firmware" : "Smazat";
    const answer = await vscode.window.showWarningMessage(message, { modal: true, detail }, button);
    return answer === button;
}

/**
 * Spustí příkaz z katalogu v terminálu.
 *
 * @param {object} entry - příkaz z katalogu
 * @param {object} ctx
 * @param {boolean} [ctx.withParams] - zeptat se na parametr i volby (jinak jen na povinný parametr)
 * @param {boolean} [ctx.askParam] - zeptat se na parametr (i nepovinný), ale ne na volby
 * @param {string[]} [ctx.target] - argumenty pro konkrétní desku (--port COM5 --drive F:)
 * @param {string[]} [ctx.args] - argumenty, které už jsou známé (pak se na parametr neptá)
 * @param {Array} [ctx.devices] - připojené desky (pro výběr desky)
 * @param {string} [ctx.cwd] - kořen projektu (pro výběr souboru)
 * @param {(text: string) => void} ctx.send - pošle text do terminálu
 * @param {vscode.OutputChannel} ctx.out
 */
async function runEntry(entry, ctx) {
    let args = ctx.args ? [...ctx.args] : [];
    if (!ctx.args && entry.param && (ctx.withParams || ctx.askParam || entry.param.required)) {
        const p = await askParam(entry, entry.param, ctx);
        if (p === undefined) return false;
        args.push(...p);
    }
    if (ctx.withParams) {
        const o = await askOptions(entry);
        if (o === undefined) return false;
        args.push(...o);
    }
    if (!(await confirmDanger(entry))) {
        logger.info(ctx.out, `Cancelled by user: ${entry.tool} ${entry.name}`);
        return false;
    }
    if (entry.danger && entry.yes && !args.includes("--yes")) args.push("--yes");
    const line = commandLine(entry, [...(ctx.target || []), ...args]);
    ctx.send(line);
    logger.info(ctx.out, `Running catalog command: ${line}`);
    return true;
}

module.exports = { Catalog, parseCatalog, commandLine, quoteArg, runEntry };
