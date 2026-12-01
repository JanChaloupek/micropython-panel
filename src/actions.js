// actions.js
const vscode = require("vscode");
const cp = require("child_process");
const fs = require("fs");
const path = require("path");
const { logger } = require("./logging");
const { pythonCommand } = require("./settings");
const { runEntry, commandLine } = require("./catalog");
const { sendToTerminal } = require("./commands");

/**
 * Akce panelu nad příkazy z katalogu a nad deskami.
 *
 * Volají je dvě cesty se stejným výsledkem:
 *  - zprávy z webview (klik na příkaz, ⓘ, „Podrobný návod“)
 *  - nativní kontextové menu VS Code (pravé tlačítko myši v panelu;
 *    `webview/context` v package.json, data z atributu data-vscode-context)
 *
 * Všechno, co se spouští, jde jako text do terminálu „MicroPython“ – student
 * vidí přesný příkaz a může ho příště napsat sám.
 */
class Actions {
    constructor({ catalog, devices, out, projectDir }) {
        this.catalog = catalog;
        this.devices = devices;
        this.out = out;
        this.cwd = projectDir;
        this.views = new Set();             // funkce post(msg) otevřených webview
    }

    /** Zaregistruje webview pro zprávy (nápověda z kontextového menu). */
    addView(post) {
        this.views.add(post);
        return () => this.views.delete(post);
    }

    broadcast(msg) {
        for (const post of this.views) post(msg);
    }

    async entry(tool, name) {
        await this.catalog.refresh();
        const e = this.catalog.find(tool, name);
        if (!e) vscode.window.showWarningMessage(`Příkaz ${tool} ${name} v katalogu není (starší .vscode/deska.py?).`);
        return e;
    }

    _ctx(extra = {}) {
        const devs = this.devices.state && this.devices.state.status === "ok" ? this.devices.state.devices : [];
        return { devices: devs, cwd: this.cwd, out: this.out, send: sendToTerminal, ...extra };
    }

    /** Spustí příkaz (withParams = zeptá se i na volitelný parametr a volby). */
    async run(tool, name, withParams = false, target = undefined, extra = {}) {
        const e = await this.entry(tool, name);
        if (e) await runEntry(e, this._ctx({ withParams, target, ...extra }));
    }

    /** Ukáže nápovědu k příkazu přímo v panelu. */
    help(tool, name) {
        this.broadcast({ showHelp: { tool, name } });
    }

    /** Otevře podrobný návod docs/prikazy/<prikaz>.md v náhledu Markdownu. */
    async doc(tool, name) {
        const e = await this.entry(tool, name);
        if (!e) return;
        const file = this.cwd ? path.join(this.cwd, e.doc) : null;
        if (file && fs.existsSync(file)) {
            await vscode.commands.executeCommand("markdown.showPreviewToSide", vscode.Uri.file(file));
        } else {
            // Projekt bez složky s návody: aspoň nápověda v terminálu
            sendToTerminal(`${pythonCommand()} .vscode/deska.py ${tool} help ${e.name}`);
        }
    }

    /** Otevře přehled všech příkazů (docs/prikazy/README.md). */
    async docIndex() {
        const file = this.cwd ? path.join(this.cwd, "docs", "prikazy", "README.md") : null;
        if (file && fs.existsSync(file)) {
            await vscode.commands.executeCommand("markdown.showPreviewToSide", vscode.Uri.file(file));
        } else {
            vscode.window.showWarningMessage("V projektu chybí docs/prikazy/README.md – návody se generují příkazem python .vscode/deska.py docs.");
        }
    }

    /** Zkopíruje příkazovou řádku do schránky. */
    async copy(tool, name) {
        const e = await this.entry(tool, name);
        if (!e) return;
        const line = commandLine(e);
        await vscode.env.clipboard.writeText(line);
        vscode.window.setStatusBarMessage(`Zkopírováno: ${line}`, 4000);
    }

    /** Rychlý výběr ze všech příkazů (paleta příkazů → Všechny příkazy…). */
    async pickAny() {
        const state = await this.catalog.refresh();
        if (state.status !== "ok") {
            vscode.window.showWarningMessage("Katalog příkazů není k dispozici (starší .vscode/deska.py?).");
            return;
        }
        const titles = Object.fromEntries((state.groups || []).map(g => [g.id, g.title]));
        const items = [];
        for (const tool of ["mpy", "cpy"]) {
            items.push({ label: tool === "mpy" ? "MicroPython (mpy)" : "CircuitPython (cpy)", kind: vscode.QuickPickItemKind.Separator });
            for (const c of state.commands.filter(x => x.tool === tool)) {
                items.push({
                    label: `${c.danger ? "$(warning) " : ""}${tool} ${c.name}`,
                    description: `${c.args || ""}  ·  ${titles[c.group] || ""}`,
                    detail: c.short,
                    entry: c
                });
            }
        }
        const pick = await vscode.window.showQuickPick(items, { placeHolder: "Příkaz pro desku (hledejte jménem nebo popisem)…", matchOnDescription: true, matchOnDetail: true });
        if (pick && pick.entry) await runEntry(pick.entry, this._ctx({ withParams: true }));
    }

    /**
     * Akce s konkrétní deskou z kontextového menu (bez změny vybrané desky):
     * identify / check / name / open spustí příkaz s --port (a --drive).
     */
    async device(action, ctx) {
        const tool = ctx.mpTool;
        if (action === "select") {
            this.select(tool, ctx.mpTarget);
            return;
        }
        const target = [];
        if (ctx.mpPort) target.push("--port", ctx.mpPort);
        if (tool === "cpy" && ctx.mpDrive) target.push("--drive", ctx.mpDrive);
        await this.run(tool, action, false, target, { askParam: action === "name" });
    }

    /** Vybere desku jako aktivní (cpy/mpy select) na pozadí a obnoví seznam desek. */
    select(tool, target) {
        const arg = target && target !== "auto" ? `"${target}"` : "auto";
        const cmd = `${pythonCommand()} .vscode/deska.py ${tool} select ${arg}`;
        logger.info(this.out, `Selecting device: ${cmd}`);
        cp.exec(cmd, { cwd: this.cwd }, (err, stdout, stderr) => {
            if (err) {
                const msg = (stdout || stderr || err.message).trim().split(/\r?\n/).slice(-1)[0];
                vscode.window.showWarningMessage(`Výběr desky se nepovedl: ${msg}`);
            }
            this.devices.refresh();
        });
    }
}

module.exports = { Actions };
