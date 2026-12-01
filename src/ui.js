const vscode = require('vscode');
const path = require('path');
const fs = require('fs');
const { logger } = require('./logging');

/**
 * Vytvoří tlačítka ve status baru pro příkazy definované
 * v nastavení `micropython.commands`.
 *
 * Každé tlačítko:
 *  - má text (cmd.name)
 *  - volá dynamicky registrovaný příkaz `micropython.runCommand.<id>`
 *  - může mít vlastní barvu (cmd.color)
 *  - při `statusBar: false` se ve status baru NEzobrazí (jen v panelu)
 *
 * Pokud nejsou definovány žádné příkazy, funkce nic nevytvoří a zapíše varování do logu.
 *
 * @param {vscode.ExtensionContext} context
 *      Kontext rozšíření, používá se pro registraci status bar položek.
 *
 * @param {Array<Object>} commands
 *      Seznam příkazů načtených z nastavení. Každý objekt má strukturu:
 *      {
 *          id: string,
 *          name: string,
 *          command: string,
 *          color?: string,
 *          group?: string,       // nadpis skupiny v panelu
 *          platform?: string,    // "micropython" | "circuitpython"
 *          statusBar?: boolean   // false = jen v panelu
 *      }
 *
 * @param {vscode.OutputChannel} out
 *      Výstupní kanál pro logování.
 */
function createStatusButtons(context, commands, out) {
    if (!commands?.length) {
        logger.warn(out, "No commands configured → status bar not created.");
        return;
    }

    logger.info(out, "Creating status bar buttons…");

    // Priorita určuje pořadí zleva doprava: vyšší číslo = víc vlevo
    let priority = 100;
    for (const cmd of commands) {
        if (cmd.statusBar === false) {
            continue;
        }
        logger.info(out, `Creating status bar item: ${cmd.name} (${cmd.id})`);

        const btn = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, priority--);
        btn.text = cmd.name;
        btn.command = `micropython.runCommand.${cmd.id}`;
        const what = cmd.label ? cmd.label.replace(/^\W+/, "") : cmd.name;
        btn.tooltip = `${cmd.group ? cmd.group + ": " : ""}${what}\n${cmd.command}`;

        if (cmd.color) {
            btn.color = cmd.color;
        }

        btn.show();
        context.subscriptions.push(btn);
    }

    logger.info(out, "Status bar buttons created.");
}

/**
 * Připraví webview (sidebar nebo panel v editoru) a propojí ho s rozšířením.
 *
 * Společné pro oba druhy pohledů:
 *  - načte HTML z `media/panel.html` a vloží do něj cesty k CSS/JS
 *    a bezpečnostní politiku (CSP), která povolí jen soubory rozšíření
 *  - přijímá zprávy z webview: { log }, { ready }, { command }, { refreshDevices },
 *    { selectDevice }, { runCatalog }, { openDoc }, { openDocIndex }
 *  - posílá do webview: { commands }, { devices }, { catalog }, { showHelp }
 *
 * Seznam desek dodává DeviceMonitor (devices.js). Ten příkaz pro zjištění
 * desek spouští jen tehdy, když je některý pohled vidět. Katalog příkazů
 * (catalog.js) se načte znovu, když se pohled ukáže a nástroj se změnil.
 *
 * @param {vscode.Webview} webview - webview, které se má naplnit
 * @param {object} opts
 * @param {vscode.ExtensionContext} opts.context
 * @param {object} opts.shared - { commands, devices, catalog, actions, out }
 * @param {string} opts.label - jméno pohledu pro log ("Sidebar" / "Panel")
 * @param {boolean} opts.visible - je pohled právě vidět?
 * @param {string} [opts.notice] - text místo tlačítek (např. „není projekt pro desku“)
 * @returns {{ setVisible(v: boolean): void, dispose(): void }}
 */
function attachWebview(webview, { context, shared, label, visible, notice }) {
    const { commands, devices, catalog, actions, out } = shared;
    const media = vscode.Uri.joinPath(context.extensionUri, 'media');
    webview.options = {
        enableScripts: true,
        localResourceRoots: [media]
    };

    // Načtení HTML šablony a nahrazení placeholderů
    const htmlPath = path.join(context.extensionPath, 'media', 'panel.html');
    let html = fs.readFileSync(htmlPath, 'utf8');
    html = html.replace(/{{CSP}}/g, webview.cspSource);
    html = html.replace('{{CSS}}', webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css')).toString());
    html = html.replace('{{JS}}', webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js')).toString());
    webview.html = html;

    let deviceHandle = null;
    let removeView = null;
    let removeCatalog = null;
    const post = (msg) => webview.postMessage(msg);

    const listener = webview.onDidReceiveMessage(msg => {
        if (msg.log) {
            logger.info(out, msg.log.message);
            return;
        }

        if (msg.ready) {
            // „ready“ přijde pokaždé, když se obsah webview načte – i znovu: VS Code obsah
            // skrytého postranního panelu zahodí a při dalším zobrazení ho vytvoří znovu.
            // Proto se při KAŽDÉM ready pošle všechno (tlačítka, desky, katalog);
            // posluchači se registrují jen jednou.
            logger.info(out, `${label} webview is ready → sending commands`);
            post({ commands, notice, os: process.platform });
            // Seznam desek a katalog začnou chodit až teď, kdy webview umí zprávy přijímat
            if (!deviceHandle) {
                deviceHandle = devices.addView(post, visible);
            } else {
                post({ devices: devices.state });
            }
            if (catalog) {
                if (!removeCatalog) {
                    removeView = actions.addView(post);
                    removeCatalog = catalog.onChange(state => post({ catalog: state }));
                }
                post({ catalog: catalog.state });
                catalog.refresh();
            }
            return;
        }

        if (msg.refreshDevices) {
            devices.refresh();
            return;
        }

        if (!actions) return;           // složka není projekt pro desku - jen vysvětlení

        if (msg.selectDevice) {
            const { platform, target } = msg.selectDevice;
            actions.select(platform === "circuitpython" ? "cpy" : "mpy", target);
            return;
        }

        if (msg.runCatalog) {
            const { tool, name, withParams } = msg.runCatalog;
            actions.run(tool, name, !!withParams);
            return;
        }

        if (msg.openDoc) {
            actions.doc(msg.openDoc.tool, msg.openDoc.name);
            return;
        }

        if (msg.openDocIndex) {
            actions.docIndex();
            return;
        }

        if (msg.command) {
            const targetCmd = msg.command.startsWith("micropython.")
                ? msg.command
                : `micropython.runCommand.${msg.command}`;
            logger.info(out, `${label} requested command execution: ${targetCmd}`);
            vscode.commands.executeCommand(targetCmd);
        }
    });

    return {
        setVisible(v) {
            visible = v;
            if (deviceHandle) deviceHandle.setVisible(v);
            if (v && catalog) catalog.refresh();     // nový deska.py → nový katalog
        },
        dispose() {
            listener.dispose();
            if (deviceHandle) deviceHandle.dispose();
            if (removeView) removeView();
            if (removeCatalog) removeCatalog();
        }
    };
}

/**
 * Otevře panel jako záložku v editoru (příkaz „Open Panel“).
 *
 * Panel se po restartu VS Code obnoví (viz serializer v extension.js).
 * Obsah je stejný jako v postranní liště.
 *
 * @param {vscode.ExtensionContext} context
 * @param {object} shared - { commands, devices, catalog, actions, out }
 * @param {vscode.WebviewPanel|null} existingPanel - panel předaný serializerem
 */
function openPanel(context, shared, existingPanel = null) {
    const { out } = shared;
    // Pokud serializer předal panel → použijeme ho, jinak vytvoříme nový
    const panel = existingPanel ?? vscode.window.createWebviewPanel(
        "micropythonPanel",
        "MicroPython & CircuitPython",
        vscode.ViewColumn.Beside,
        { enableScripts: true }
    );

    // Ukládáme stav panelu pouze u nově vytvořeného panelu
    if (!existingPanel) {
        context.workspaceState.update("micropython.panelOpen", true);
    }

    const handle = attachWebview(panel.webview, {
        context, shared, label: "Panel", visible: panel.visible
    });

    panel.onDidChangeViewState(e => handle.setVisible(e.webviewPanel.visible));
    panel.onDidDispose(() => {
        handle.dispose();
        context.workspaceState.update("micropython.panelOpen", false);
        logger.info(out, "Panel closed → state saved");
    });

    logger.info(out, existingPanel ? "Panel restored from previous session." : "Panel opened.");
}

/**
 * WebviewViewProvider pro panel v postranní liště (ikona v Activity Baru).
 *
 * Na rozdíl od panelu v editoru je postranní panel:
 *  - vždy snadno dostupný přes ikonu v Activity Baru
 *  - nezabírá místo v editoru
 *  - obnovuje ho po restartu sám VS Code
 */
class MicroPythonSidebarProvider {
    /**
     * @param {vscode.ExtensionContext} context - kontext rozšíření
     * @param {object} shared - { commands, devices, catalog, actions, out }
     * @param {string} [notice] - text místo tlačítek (např. složka není projekt pro desku)
     */
    constructor(context, shared, notice) {
        this._context = context;
        this._shared = shared;
        this._notice = notice;
    }

    /**
     * Vyvolá se automaticky, když VS Code zobrazí sidebar view.
     *
     * @param {vscode.WebviewView} webviewView - instance sidebar view
     */
    resolveWebviewView(webviewView) {
        const handle = attachWebview(webviewView.webview, {
            context: this._context,
            shared: this._shared,
            label: "Sidebar",
            visible: webviewView.visible,
            notice: this._notice
        });

        webviewView.onDidChangeVisibility(() => handle.setVisible(webviewView.visible));
        webviewView.onDidDispose(() => handle.dispose());

        logger.info(this._shared.out, "Sidebar panel resolved.");
    }
}

module.exports = { createStatusButtons, openPanel, MicroPythonSidebarProvider };
