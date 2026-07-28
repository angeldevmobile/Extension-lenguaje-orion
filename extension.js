'use strict';
const vscode = require('vscode');
const path = require('path');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const os = require('os');
const fs = require('fs');
const { LanguageClient, TransportKind } = require('vscode-languageclient/node');

let client;
let watchProcess = null;
let watchChannel = null;
let watchStatusItem = null;
let testController = null;
let compilerDiagnostics;
let extensionContext = null;

// GitHub Release que hospeda el binario del compilador (descarga on-demand).
// Usamos el Release "latest" para que los usuarios reciban automáticamente el
// binario más reciente cuando se publica una versión nueva del lenguaje, sin
// necesidad de republicar la extensión.
const ORION_RELEASE_REPO = 'angeldevmobile/Orion';

//   ANSI / helpers                     

function stripAnsi(str) {
    return str.replace(/\x1b\[[0-9;]*[mGKHFJSTu]/g, '');
}

function _findVmPath(filePath) {
    const platform = process.platform;  // 'win32' | 'linux' | 'darwin'
    const arch     = process.arch;      // 'x64' | 'arm64'
    const ext      = platform === 'win32' ? '.exe' : '';

    const ws = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath;
    const bundled = path.join(__dirname, 'bin', `${platform}-${arch}`, `orion${ext}`);

    const candidates = [
        _downloadedBinaryPath(),   // binario descargado on-demand (almacenamiento global)
        bundled,                   // por compatibilidad si algún día se vuelve a bundlear
        ws && path.join(ws, 'orion-vm', 'target', 'release', `orion${ext}`),
        ws && path.join(ws, `orion${ext}`),
        filePath && path.join(path.dirname(filePath), '..', 'orion-vm', 'target', 'release', `orion${ext}`),
    ].filter(Boolean);

    const found = candidates.find(p => { try { fs.accessSync(p); return true; } catch { return false; } });
    return found || (ws ? path.join(ws, 'orion-vm', 'target', 'release', `orion${ext}`) : `orion${ext}`);
}

//   Descarga on-demand del compilador desde el GitHub Release

// Ruta donde guardamos el binario descargado (persistente entre sesiones).
function _downloadedBinaryPath() {
    if (!extensionContext) return null;
    const ext = process.platform === 'win32' ? '.exe' : '';
    return path.join(extensionContext.globalStorageUri.fsPath, `orion${ext}`);
}

// Nombre del asset del release según plataforma/arquitectura (null si no hay binario).
function _assetName() {
    const p = process.platform, a = process.arch;
    if (p === 'win32'  && a === 'x64')   return 'orion-win32-x64.exe';
    if (p === 'linux'  && a === 'x64')   return 'orion-linux-x64';
    if (p === 'darwin' && a === 'arm64') return 'orion-darwin-arm64';
    return null;
}

function _fileExists(p) {
    try { fs.accessSync(p); return true; } catch { return false; }
}

// ¿Hay ya un orion utilizable? (config del usuario, descargado, o build en el workspace)
function _resolveExistingOrion() {
    const configured = vscode.workspace.getConfiguration('orion').get('executablePath');
    if (configured && _fileExists(configured)) return configured;
    const dl = _downloadedBinaryPath();
    if (dl && _fileExists(dl)) return dl;
    const p = _findVmPath(vscode.window.activeTextEditor?.document?.fileName || '');
    if (_fileExists(p)) return p;
    return null;
}

// ¿Está 'orion' disponible en el PATH del sistema?
function _orionOnPath() {
    return new Promise((resolve) => {
        const ext = process.platform === 'win32' ? '.exe' : '';
        try {
            const proc = spawn(`orion${ext}`, ['--version'], { windowsHide: true });
            proc.on('error', () => resolve(false));
            proc.on('close', () => resolve(true));
        } catch { resolve(false); }
    });
}

// Descarga una URL a un archivo, siguiendo redirecciones (GitHub → objects.githubusercontent.com).
function _downloadToFile(url, dest, onProgress) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { 'User-Agent': 'orion-vscode-extension' } }, (res) => {
            if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
                res.resume();
                _downloadToFile(res.headers.location, dest, onProgress).then(resolve, reject);
                return;
            }
            if (res.statusCode !== 200) {
                res.resume();
                reject(new Error(`HTTP ${res.statusCode}`));
                return;
            }
            const total = parseInt(res.headers['content-length'] || '0', 10);
            let received = 0;
            const file = fs.createWriteStream(dest);
            res.on('data', (chunk) => {
                received += chunk.length;
                if (onProgress && total) onProgress(received / total);
            });
            res.pipe(file);
            file.on('finish', () => file.close(() => resolve()));
            file.on('error', (e) => { try { fs.unlinkSync(dest); } catch {} reject(e); });
        });
        req.on('error', reject);
        req.setTimeout(120000, () => req.destroy(new Error('timeout de descarga')));
    });
}

function _showManualInstallMessage(reason) {
    const OPEN = 'Download the CLI';
    const SET  = 'Set the path';
    vscode.window.showWarningMessage(
        `${reason} Install the Orion CLI and set "orion.executablePath" in Settings.`,
        OPEN, SET,
    ).then((choice) => {
        if (choice === OPEN) {
            vscode.env.openExternal(vscode.Uri.parse(`https://github.com/${ORION_RELEASE_REPO}/releases/latest`));
        } else if (choice === SET) {
            vscode.commands.executeCommand('workbench.action.openSettings', 'orion.executablePath');
        }
    });
}

// Garantiza que el compilador esté disponible; si no, lo descarga del Release.
// Nunca lanza: en el peor caso muestra un aviso con salida manual.
async function ensureOrionBinary(context) {
    // 1. ¿Ya está resuelto localmente o en el PATH? No descargamos nada.
    if (_resolveExistingOrion()) return;
    if (await _orionOnPath()) return;

    // 2. ¿Hay binario para esta plataforma?
    const asset = _assetName();
    if (!asset) {
        _showManualInstallMessage(`No hay binario precompilado para tu plataforma (${process.platform}-${process.arch}).`);
        return;
    }

    // 3. Descargar al almacenamiento global.
    const destDir = context.globalStorageUri.fsPath;
    const dest    = _downloadedBinaryPath();
    const tmp     = dest + '.download';
    const url     = `https://github.com/${ORION_RELEASE_REPO}/releases/latest/download/${asset}`;

    try {
        fs.mkdirSync(destDir, { recursive: true });
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Orion: downloading the compiler…',
            cancellable: false,
        }, async (progress) => {
            let last = 0;
            await _downloadToFile(url, tmp, (frac) => {
                const pct = Math.round(frac * 100);
                if (pct > last) { progress.report({ increment: pct - last, message: `${pct}%` }); last = pct; }
            });
        });

        try { fs.unlinkSync(dest); } catch {}
        fs.renameSync(tmp, dest);

        if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
        if (process.platform === 'darwin') {
            // Evita que Gatekeeper bloquee un binario sin firmar bajado de internet.
            try { spawn('xattr', ['-dr', 'com.apple.quarantine', dest], { windowsHide: true }); } catch {}
        }
        vscode.window.showInformationMessage('Orion: compiler ready ✔');
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        _showManualInstallMessage(`No se pudo descargar el compilador (${e && e.message ? e.message : e}).`);
    }
}


//   Actualización del compilador descargado

// El .vsix no lleva el binario: se descarga aparte al globalStorage. VS Code
// actualiza la EXTENSIÓN desde el Marketplace, pero nunca ese archivo, así que
// sin esto un usuario se queda con el compilador del día que lo instaló y no
// recibe ningún arreglo posterior.
//
// Solo se gestiona el binario que descargamos nosotros. Si el usuario configuró
// `orion.executablePath` o tiene orion en el PATH, ese es suyo y no se toca.
//
// La versión se lee con `orion --version`, no de un archivo marcador: un
// marcador solo existiría en descargas hechas de aquí en adelante, y los que
// hay que rescatar son justo los que YA tienen un binario viejo.

const UPDATE_LAST_CHECK_KEY = 'orion.compiler.lastUpdateCheck';
const UPDATE_SKIPPED_KEY    = 'orion.compiler.skippedVersion';
const UPDATE_INTERVAL_MS    = 24 * 60 * 60 * 1000;   // una vez al día, no en cada arranque

// "Orion VM v0.1.2 (Rust) — …" → "0.1.2"
function _parseVersion(text) {
    const m = /v(\d+)\.(\d+)\.(\d+)/.exec(text || '');
    return m ? `${m[1]}.${m[2]}.${m[3]}` : null;
}

// -1 si a < b, 0 si iguales, 1 si a > b. Numérico por componente: comparar como
// strings haría que "0.10.0" pareciera anterior a "0.9.0".
function _cmpVersions(a, b) {
    const pa = a.split('.').map(Number);
    const pb = b.split('.').map(Number);
    for (let i = 0; i < 3; i++) {
        const x = pa[i] || 0, y = pb[i] || 0;
        if (x !== y) return x < y ? -1 : 1;
    }
    return 0;
}

function _binaryVersion(exe) {
    return new Promise((resolve) => {
        try {
            const proc = spawn(exe, ['--version'], { windowsHide: true });
            let out = '';
            proc.stdout.on('data', (d) => { out += d; });
            proc.on('error', () => resolve(null));
            proc.on('close', () => resolve(_parseVersion(out)));
        } catch { resolve(null); }
    });
}

function _latestReleaseTag() {
    return new Promise((resolve) => {
        const req = https.get(
            `https://api.github.com/repos/${ORION_RELEASE_REPO}/releases/latest`,
            { headers: { 'User-Agent': 'orion-vscode-extension', 'Accept': 'application/vnd.github+json' } },
            (res) => {
                if (res.statusCode !== 200) { res.resume(); resolve(null); return; }
                let body = '';
                res.on('data', (d) => { body += d; });
                res.on('end', () => {
                    try { resolve(JSON.parse(body).tag_name || null); } catch { resolve(null); }
                });
            },
        );
        req.on('error', () => resolve(null));
        // destroy() con Error para garantizar que salte 'error' y la promesa resuelva.
        req.setTimeout(10000, () => req.destroy(new Error('timeout')));
    });
}

// Descarga el asset del tag dado y lo deja como binario activo.
async function _installCompiler(context, tag) {
    const asset = _assetName();
    if (!asset) {
        _showManualInstallMessage(`No hay binario precompilado para tu plataforma (${process.platform}-${process.arch}).`);
        return false;
    }
    const destDir = context.globalStorageUri.fsPath;
    const dest    = _downloadedBinaryPath();
    const tmp     = dest + '.download';
    const url     = tag
        ? `https://github.com/${ORION_RELEASE_REPO}/releases/download/${tag}/${asset}`
        : `https://github.com/${ORION_RELEASE_REPO}/releases/latest/download/${asset}`;

    try {
        fs.mkdirSync(destDir, { recursive: true });
        await vscode.window.withProgress({
            location: vscode.ProgressLocation.Notification,
            title: 'Orion: downloading the compiler…',
            cancellable: false,
        }, async (progress) => {
            let last = 0;
            await _downloadToFile(url, tmp, (frac) => {
                const pct = Math.round(frac * 100);
                if (pct > last) { progress.report({ increment: pct - last, message: `${pct}%` }); last = pct; }
            });
        });

        try { fs.unlinkSync(dest); } catch {}
        fs.renameSync(tmp, dest);

        if (process.platform !== 'win32') fs.chmodSync(dest, 0o755);
        if (process.platform === 'darwin') {
            try { spawn('xattr', ['-dr', 'com.apple.quarantine', dest], { windowsHide: true }); } catch {}
        }
        return true;
    } catch (e) {
        try { fs.unlinkSync(tmp); } catch {}
        _showManualInstallMessage(`No se pudo instalar el compilador (${e && e.message ? e.message : e}).`);
        return false;
    }
}

// Comprueba si hay compilador nuevo y ofrece actualizarlo.
// `force` (comando manual) ignora el intervalo y la versión omitida, e informa
// también cuando ya está al día.
async function checkCompilerUpdate(context, force = false) {
    // Si el usuario apunta a su propio binario, no es cosa nuestra.
    const configured = vscode.workspace.getConfiguration('orion').get('executablePath');
    if (configured) {
        if (force) vscode.window.showInformationMessage('Orion: you are using your own compiler (orion.executablePath); it is not updated from here.');
        return;
    }
    const dest = _downloadedBinaryPath();
    if (!dest || !_fileExists(dest)) {
        if (force) vscode.window.showInformationMessage('Orion: the extension has not downloaded any compiler.');
        return;
    }

    if (!force) {
        const last = context.globalState.get(UPDATE_LAST_CHECK_KEY, 0);
        if (Date.now() - last < UPDATE_INTERVAL_MS) return;
    }
    await context.globalState.update(UPDATE_LAST_CHECK_KEY, Date.now());

    const [current, tag] = await Promise.all([_binaryVersion(dest), _latestReleaseTag()]);
    const latest = _parseVersion(tag);
    // Sin red, sin release o binario ilegible: silencio, salvo comando manual.
    if (!current || !latest) {
        if (force) vscode.window.showWarningMessage('Orion: could not check for a newer compiler.');
        return;
    }
    if (_cmpVersions(current, latest) >= 0) {
        if (force) vscode.window.showInformationMessage(`Orion: the compiler is up to date (v${current}).`);
        return;
    }
    if (!force && context.globalState.get(UPDATE_SKIPPED_KEY) === latest) return;

    const UPDATE = 'Update';
    const LATER  = 'Not now';
    const SKIP   = 'Skip this version';
    const choice = await vscode.window.showInformationMessage(
        `Orion: a newer compiler is available (v${latest}). You have v${current}.`,
        UPDATE, LATER, SKIP,
    );
    if (choice === SKIP) { await context.globalState.update(UPDATE_SKIPPED_KEY, latest); return; }
    if (choice !== UPDATE) return;

    if (await _installCompiler(context, tag)) {
        await context.globalState.update(UPDATE_SKIPPED_KEY, undefined);
        vscode.window.showInformationMessage(`Orion: compiler updated to v${latest} ✔`);
        // El LSP lee los builtins del compilador AL ARRANCAR: sin reiniciar, el
        // autocompletado seguiría mostrando la superficie de la versión vieja.
        try { await vscode.commands.executeCommand('orion-lang.restartLanguageServer'); } catch {}
    }
}


function killProcess(proc) {
    if (!proc) return;
    try {
        if (process.platform === 'win32') {
            spawn('taskkill', ['/pid', String(proc.pid), '/f', '/t'], { windowsHide: true });
        } else {
            proc.kill('SIGTERM');
        }
    } catch { /* already dead */ }
}

//   1. Real compiler diagnostics (usa --check-json del compilador Rust)

function runCompilerCheck(document) {
    const config = vscode.workspace.getConfiguration('orion');
    if (!config.get('enableCompilerDiagnostics', true)) return;
    const vmPath = config.get('executablePath') || _findVmPath(document.fileName);

    return new Promise(resolve => {
        let stdout = '';
        const proc = spawn(vmPath, ['--check-json', '--types', document.fileName], { windowsHide: true });
        proc.stdout.on('data', d => { stdout += d.toString(); });
        proc.on('close', () => {
            let result;
            try { result = JSON.parse(stdout); } catch { result = null; }
            if (!result || !Array.isArray(result.diagnostics)) {
                compilerDiagnostics.set(document.uri, []);
                resolve(); return;
            }
            const diags = result.diagnostics.map(d => {
                const line = Math.max(0, (d.line || 1) - 1);
                const col  = Math.max(0, (d.col  || 1) - 1);
                const len  = Math.max(1, d.len || 1);
                const severity = d.severity === 1
                    ? vscode.DiagnosticSeverity.Error
                    : vscode.DiagnosticSeverity.Warning;
                const msg  = d.hint ? `${d.message}\n💡 ${d.hint}` : d.message;
                const diag = new vscode.Diagnostic(
                    new vscode.Range(line, col, line, col + len), msg, severity);
                diag.source = 'orion';
                return diag;
            });
            compilerDiagnostics.set(document.uri, diags);
            resolve();
        });
        proc.on('error', () => { compilerDiagnostics.set(document.uri, []); resolve(); });
    });
}

//   2. Watch Mode                     

function startWatchMode(filePath, vmPath) {
    killProcess(watchProcess);
    watchProcess = null;

    if (!watchChannel) watchChannel = vscode.window.createOutputChannel('Orion Watch');
    watchChannel.clear();
    watchChannel.show(true);
    watchChannel.appendLine(`Orion Watch — ${path.basename(filePath)}`);
    watchChannel.appendLine(' '.repeat(50));

    watchProcess = spawn(vmPath, ['--watch', filePath], { windowsHide: true });
    watchProcess.stdout.on('data', d => watchChannel.append(stripAnsi(d.toString())));
    watchProcess.stderr.on('data', d => watchChannel.append(stripAnsi(d.toString())));
    watchProcess.on('close', code => {
        watchChannel.appendLine(`\n  Proceso terminado (${code ?? ''})  `);
        watchProcess = null;
        _updateWatchBar(false);
    });
    watchProcess.on('error', err => {
        watchChannel.appendLine(`\n[Error] ${err.message}`);
        watchProcess = null;
        _updateWatchBar(false);
    });
    _updateWatchBar(true, path.basename(filePath));
}

function stopWatchMode() {
    killProcess(watchProcess);
    watchProcess = null;
    _updateWatchBar(false);
}

function _updateWatchBar(active, fileName = '') {
    if (!watchStatusItem) return;
    if (active) {
        watchStatusItem.text = `$(sync~spin) Watch: ${fileName}`;
        watchStatusItem.tooltip = 'Orion Watch activo — click para detener';
        watchStatusItem.command = 'orion-lang.stopWatch';
        watchStatusItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    } else {
        watchStatusItem.text = '$(eye) Watch';
        watchStatusItem.tooltip = 'Iniciar Orion Watch Mode';
        watchStatusItem.command = 'orion-lang.watchFile';
        watchStatusItem.backgroundColor = undefined;
    }
}

//   3. Test Explorer                    

function setupTestExplorer(context, getVmPath) {
    testController = vscode.tests.createTestController('orionTests', 'Orion Tests');
    context.subscriptions.push(testController);

    const profile = testController.createRunProfile('Run', vscode.TestRunProfileKind.Run, async (request, token) => {
        const run = testController.createTestRun(request);
        const vmPath = getVmPath();
        const items = [];
        if (request.include) {
            request.include.forEach(i => items.push(i));
        } else {
            testController.items.forEach(i => items.push(i));
        }

        for (const item of items) {
            if (token.isCancellationRequested) break;
            run.started(item);
            const folder = path.dirname(item.uri.fsPath);
            const t0 = Date.now();
            await new Promise(res => {
                let out = '';
                const proc = spawn(vmPath, ['--test', folder], { windowsHide: true });
                proc.stdout.on('data', d => { out += d.toString(); });
                proc.stderr.on('data', d => { out += d.toString(); });
                proc.on('close', code => {
                    const clean = stripAnsi(out);
                    const base = path.basename(item.uri.fsPath, '.orx').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                    const passRe = new RegExp(`[✓✔]\\s+${base}`);
                    const failRe = new RegExp(`[✗✘×]\\s+${base}`);
                    const dur = Date.now() - t0;
                    if (failRe.test(clean)) run.failed(item, new vscode.TestMessage(clean), dur);
                    else if (passRe.test(clean) || code === 0) run.passed(item, dur);
                    else run.failed(item, new vscode.TestMessage(clean || `exit ${code}`), dur);
                    res();
                });
                proc.on('error', () => { run.errored(item, new vscode.TestMessage('orion.exe no encontrado')); res(); });
            });
        }
        run.end();
    });
    context.subscriptions.push(profile);

    async function refresh() {
        const uris = await vscode.workspace.findFiles('**/test_*.orx', '**/node_modules/**');
        testController.items.replace([]);
        for (const uri of uris) {
            const item = testController.createTestItem(uri.toString(), path.basename(uri.fsPath, '.orx'), uri);
            item.description = path.dirname(vscode.workspace.asRelativePath(uri));
            testController.items.add(item);
        }
    }
    refresh();
    const w = vscode.workspace.createFileSystemWatcher('**/test_*.orx');
    w.onDidCreate(refresh); w.onDidDelete(refresh);
    context.subscriptions.push(w);
}

//   4. HTTP Route Explorer                  

function parseRoutes(text) {
    const routes = [];
    let port = null;
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i++) {
        const p = lines[i].match(/serve\s+en\s+(\d+)/i);
        if (p && !port) port = p[1];
        const m = lines[i].match(/route\s+"(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)\s+([^"]+)"/i);
        if (m) routes.push({ method: m[1].toUpperCase(), path: m[2].trim(), line: i + 1 });
    }
    return { routes, port };
}

function makeHttpRequest(method, url, body, extraHeaders) {
    return new Promise((resolve, reject) => {
        let parsed;
        try { parsed = new URL(url); } catch { return reject(new Error(`URL inválida: ${url}`)); }
        const lib = parsed.protocol === 'https:' ? https : http;
        const headers = Object.assign({}, extraHeaders || {});
        if (body) {
            if (!headers['Content-Type']) headers['Content-Type'] = 'application/json';
            headers['Content-Length'] = Buffer.byteLength(body);
        }
        const opts = {
            hostname: parsed.hostname,
            port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
            path: parsed.pathname + (parsed.search || ''),
            method, headers, timeout: 8000,
        };
        const t0 = Date.now();
        const req = lib.request(opts, res => {
            let data = '';
            res.on('data', d => { data += d; });
            res.on('end', () => resolve({
                status: res.statusCode, statusMessage: res.statusMessage,
                headers: res.headers, body: data, ms: Date.now() - t0,
            }));
        });
        req.on('error', reject);
        req.on('timeout', () => { req.destroy(); reject(new Error('Timeout (8s)')); });
        if (body) req.write(body);
        req.end();
    });
}

function buildRouteHtml(parsed) {
    const { routes, port } = parsed;
    const mc = { GET: '#28a745', POST: '#0a84ff', PUT: '#fd7e14', DELETE: '#dc3545', PATCH: '#6610f2', HEAD: '#6c757d', OPTIONS: '#17a2b8' };
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    // Resalta los parámetros :id y wildcards *ruta del path
    const prettyPath = p => esc(p)
        .replace(/(:\w+)/g, '<span class="param">$1</span>')
        .replace(/(\*\w+)/g, '<span class="param">$1</span>');

    const rows = routes.map((r, idx) => `
        <div class="route" data-path="${esc(r.path).toLowerCase()}" data-method="${r.method}"
             onclick="sel(${idx})">
            <span class="badge" style="background:${mc[r.method] || '#888'}">${r.method}</span>
            <code class="rpath">${prettyPath(r.path)}</code>
            <span class="ln" onclick="event.stopPropagation();goLine(${r.line})" title="Ir a la línea">L${r.line}</span>
        </div>`).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);padding:14px;font-size:13px}
.head{display:flex;align-items:center;gap:10px;margin-bottom:12px}
.head h2{font-size:14px;opacity:.85;flex:1}
.port{font-size:10px;padding:2px 8px;border-radius:10px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
#filter{width:100%;margin-bottom:10px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);padding:6px 10px;border-radius:5px;font-size:12px}
.route{display:flex;align-items:center;gap:8px;padding:7px 10px;margin:3px 0;border-radius:6px;cursor:pointer;border:1px solid transparent}
.route:hover{background:var(--vscode-list-hoverBackground);border-color:var(--vscode-focusBorder)}
.route.active{background:var(--vscode-list-activeSelectionBackground);border-color:var(--vscode-focusBorder)}
.badge{padding:2px 7px;border-radius:4px;font-size:10px;font-weight:700;color:#fff;min-width:58px;text-align:center;flex-shrink:0;letter-spacing:.5px}
.rpath{flex:1;font-size:12px;font-family:var(--vscode-editor-font-family,monospace)}
.param{color:var(--vscode-symbolIcon-variableForeground,#e5c07b);font-weight:600}
.ln{font-size:10px;color:var(--vscode-descriptionForeground);flex-shrink:0;padding:2px 6px;border-radius:3px}
.ln:hover{background:var(--vscode-badge-background);color:var(--vscode-badge-foreground)}
.rest{margin-top:16px;padding-top:14px;border-top:1px solid var(--vscode-panel-border)}
.rest h3{font-size:12px;margin-bottom:10px;opacity:.7;text-transform:uppercase;letter-spacing:1px}
.row{display:flex;align-items:center;gap:6px;margin-bottom:8px}
#sel-method{font-size:11px;font-weight:700;padding:5px 8px;border-radius:4px;min-width:58px;text-align:center;color:#fff;background:#28a745}
input,textarea{background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);padding:6px 9px;border-radius:5px;font-family:var(--vscode-editor-font-family,monospace);font-size:12px}
#url-inp{flex:1}
button{padding:6px 14px;background:var(--vscode-button-background);color:var(--vscode-button-foreground);border:none;border-radius:5px;cursor:pointer;font-size:12px}
button:hover{background:var(--vscode-button-hoverBackground)}
button.sec{background:var(--vscode-button-secondaryBackground,#3a3d41);color:var(--vscode-button-secondaryForeground,#ccc)}
textarea{width:100%;height:64px;resize:vertical}
.lbl{font-size:10px;opacity:.6;margin:6px 0 3px;text-transform:uppercase;letter-spacing:.5px}
#resp-box{margin-top:12px;display:none;border:1px solid var(--vscode-panel-border);border-radius:6px;overflow:hidden}
#resp-status{display:flex;align-items:center;gap:10px;padding:7px 10px;font-size:12px;font-weight:600;background:var(--vscode-editorWidget-background)}
#resp-code{padding:1px 8px;border-radius:4px;color:#fff;font-size:11px}
#resp-ms{font-size:10px;opacity:.6;font-weight:400}
#resp-headers{font-size:10px;padding:6px 10px;border-top:1px solid var(--vscode-panel-border);color:var(--vscode-descriptionForeground);white-space:pre-wrap;display:none;font-family:monospace}
#resp-body{padding:10px;font-family:var(--vscode-editor-font-family,monospace);font-size:11px;white-space:pre-wrap;max-height:260px;overflow:auto;border-top:1px solid var(--vscode-panel-border)}
.toggler{cursor:pointer;font-size:10px;opacity:.6;margin-left:auto}
.toggler:hover{opacity:1}
.empty{opacity:.45;margin-top:14px;font-size:12px}
</style></head><body>
<div class="head">
  <h2>⚡ Rutas HTTP — ${routes.length}</h2>
  ${port ? `<span class="port">serve en :${port}</span>` : ''}
</div>
<input id="filter" type="text" placeholder="Filtrar rutas…  (path o método)" oninput="filtra(this.value)">
<div id="routes">${rows || '<p class="empty">No hay rutas <code>serve { route "GET /..." }</code> en este archivo.</p>'}</div>
<div class="rest">
  <h3>REST Client</h3>
  <div class="row">
    <span id="sel-method">GET</span>
    <input id="url-inp" type="text" value="http://localhost:${port || 8080}">
    <button onclick="send()">Enviar ▶</button>
    <button class="sec" onclick="copyCurl()" title="Copiar como curl">curl</button>
  </div>
  <div class="lbl">Headers (uno por línea, "Clave: Valor")</div>
  <textarea id="hdr-inp" style="height:36px" placeholder="Authorization: Bearer …"></textarea>
  <div id="body-wrap" style="display:none">
    <div class="lbl">Body (JSON)</div>
    <textarea id="body-inp" placeholder='{"clave": "valor"}'></textarea>
  </div>
  <div id="resp-box">
    <div id="resp-status">
      <span id="resp-code">—</span><span id="resp-txt"></span><span id="resp-ms"></span>
      <span class="toggler" onclick="tgl()">headers ▾</span>
    </div>
    <div id="resp-headers"></div>
    <pre id="resp-body"></pre>
  </div>
</div>
<script>
const vscode = acquireVsCodeApi();
const ROUTES = ${JSON.stringify(routes)};
const MC = ${JSON.stringify(mc)};
let curMethod = 'GET';
const $ = id => document.getElementById(id);
function filtra(q) {
  q = q.toLowerCase();
  document.querySelectorAll('.route').forEach(el => {
    const hit = el.dataset.path.includes(q) || el.dataset.method.toLowerCase().includes(q);
    el.style.display = hit ? 'flex' : 'none';
  });
}
function sel(idx) {
  const r = ROUTES[idx];
  curMethod = r.method;
  $('sel-method').textContent = r.method;
  $('sel-method').style.background = MC[r.method] || '#888';
  const base = $('url-inp').value.replace(/\\/+$/, '').split('/').slice(0,3).join('/');
  $('url-inp').value = base + r.path;
  $('body-wrap').style.display = ['POST','PUT','PATCH'].includes(r.method) ? 'block' : 'none';
  $('resp-box').style.display = 'none';
  document.querySelectorAll('.route').forEach((el,i) => el.classList.toggle('active', i === idx));
}
function goLine(line) { vscode.postMessage({ type: 'goToLine', line: line - 1 }); }
function parseHdrs() {
  const out = {};
  $('hdr-inp').value.split('\\n').forEach(l => {
    const i = l.indexOf(':');
    if (i > 0) out[l.slice(0,i).trim()] = l.slice(i+1).trim();
  });
  return out;
}
function send() {
  vscode.postMessage({ type:'sendRequest', method:curMethod, url:$('url-inp').value,
    body:$('body-inp').value, headers:parseHdrs() });
  $('resp-box').style.display = 'block';
  $('resp-code').textContent = '…'; $('resp-code').style.background = '#888';
  $('resp-txt').textContent = 'enviando'; $('resp-ms').textContent = '';
  $('resp-body').textContent = ''; $('resp-headers').style.display = 'none';
}
function copyCurl() {
  let c = 'curl -X ' + curMethod + " '" + $('url-inp').value + "'";
  Object.entries(parseHdrs()).forEach(([k,v]) => { c += " -H '" + k + ": " + v + "'"; });
  const b = $('body-inp').value.trim();
  if (b && ['POST','PUT','PATCH'].includes(curMethod)) c += " -H 'Content-Type: application/json' -d '" + b.replace(/'/g,"'\\\\''") + "'";
  navigator.clipboard.writeText(c);
  vscode.postMessage({ type:'toast', text:'curl copiado al portapapeles' });
}
function tgl() {
  const h = $('resp-headers');
  h.style.display = h.style.display === 'block' ? 'none' : 'block';
}
window.addEventListener('message', e => {
  const d = e.data;
  if (d.type === 'response') {
    $('resp-box').style.display = 'block';
    const s = d.status || 0;
    $('resp-code').textContent = s || 'ERR';
    $('resp-code').style.background = s >= 500 ? '#dc3545' : s >= 400 ? '#fd7e14' : s >= 300 ? '#6c757d' : s >= 200 ? '#28a745' : '#dc3545';
    $('resp-txt').textContent = d.statusMessage || d.error || '';
    $('resp-ms').textContent = d.ms != null ? d.ms + ' ms' : '';
    $('resp-headers').textContent = d.headers ? Object.entries(d.headers).map(([k,v]) => k + ': ' + v).join('\\n') : '';
    let body = d.body || '';
    try { body = JSON.stringify(JSON.parse(body), null, 2); } catch {}
    $('resp-body').textContent = body || (d.error ? '(' + d.error + ')' : '(sin cuerpo)');
  }
});
</script>
</body></html>`;
}

function showRouteExplorer(context) {
    const editor = vscode.window.activeTextEditor;
    const doc = editor?.document;
    const panel = vscode.window.createWebviewPanel(
        'orionRoutes', 'Orion Routes', vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true });
    panel.webview.html = buildRouteHtml(parseRoutes(doc?.getText() || ''));

    panel.webview.onDidReceiveMessage(async msg => {
        if (msg.type === 'goToLine' && doc) {
            vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false }).then(ed => {
                const pos = new vscode.Position(msg.line, 0);
                ed.selection = new vscode.Selection(pos, pos);
                ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
            });
            return;
        }
        if (msg.type === 'toast') { vscode.window.setStatusBarMessage(msg.text, 3000); return; }
        if (msg.type !== 'sendRequest') return;
        try {
            const r = await makeHttpRequest(msg.method, msg.url, msg.body || null, msg.headers);
            panel.webview.postMessage({ type: 'response', ...r });
        } catch (e) {
            panel.webview.postMessage({ type: 'response', error: e.message, status: 0 });
        }
    }, null, context.subscriptions);

    const sub = vscode.workspace.onDidChangeTextDocument(e => {
        if (e.document === vscode.window.activeTextEditor?.document) {
            panel.webview.html = buildRouteHtml(parseRoutes(e.document.getText()));
        }
    });
    panel.onDidDispose(() => sub.dispose());
}

//   5. Shape Diagram                    

function parseShapes(text) {
    const shapes = {};
    const lines = text.split(/\r?\n/);
    const BLOCK_KW = new Set(['fn','act','if','else','while','for','match','attempt','handle','using','on_create','on_event','on_error']);
    let i = 0;
    while (i < lines.length) {
        const m = lines[i].match(/^shape\s+([A-Za-z_]\w*)/);
        if (!m) { i++; continue; }
        const name = m[1];
        const defLine = i;
        const bases = [], fields = [], acts = [];
        let ctor = null;
        let depth = 0, started = false, j = i;
        while (j < lines.length) {
            const t = lines[j].trim();
            // llaves fuera de strings (heurística): no contar { } de "..."
            const sinStr = t.replace(/"(?:[^"\\]|\\.)*"/g, '');
            const depthBefore = depth;
            depth += (sinStr.match(/\{/g) || []).length - (sinStr.match(/\}/g) || []).length;
            if (!started) {
                if (sinStr.includes('{')) started = true;
                j++;
                if (started && depth <= 0) break;
                continue;
            }
            if (depthBefore === 1) {
                // herencia real de Orion: `using Base` DENTRO del cuerpo
                const um = t.match(/^using\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)/);
                if (um) bases.push(...um[1].split(',').map(s => s.trim()));
                const oc = t.match(/^on_create\s*\(([^)]*)\)/);
                if (oc) ctor = oc[1].trim();
                const am = t.match(/^act\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?/);
                if (am) {
                    acts.push({ name: am[1], params: am[2].trim(), ret: am[3] || '' });
                } else {
                    const fm = t.match(/^([a-z_]\w*)\s*:\s*(.+)$/);
                    if (fm && !BLOCK_KW.has(fm[1])) {
                        fields.push({ name: fm[1], def: fm[2].trim().slice(0, 16) });
                    }
                }
            }
            if (depth <= 0) { j++; break; }
            j++;
        }
        shapes[name] = { name, bases, defLine, fields, acts, ctor };
        i = j;
    }
    return shapes;
}

function buildShapeHtml(shapes) {
    const list = Object.values(shapes);
    const esc = s => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    if (list.length === 0) {
        return `<!DOCTYPE html><html><body style="background:#0b1120;color:#556;padding:32px;font-family:monospace;font-size:13px">
            <div style="border:1px dashed #2d4a6a;padding:24px;border-radius:8px;text-align:center">
            No se encontraron shapes en este archivo.</div></body></html>`;
    }

    const HEADER_H = 40;
    const ROW_H   = 18;
    const PAD_V   = 12;
    const NW      = 230;
    const GX      = 280;
    const GY      = 70;

    // Altura de cada carta (ctor cuenta como fila)
    list.forEach(s => {
        const nRows = s.fields.length + s.acts.length + (s.ctor ? 1 : 0);
        const seps = (s.fields.length || s.ctor ? 1 : 0) + (s.acts.length ? 1 : 0);
        s._h = Math.max(HEADER_H + seps * 8 + nRows * ROW_H + PAD_V, 58);
    });

    // Layout JERÁRQUICO: las bases arriba, quien las usa debajo.
    // nivel(s) = 0 si no usa nada (o su base no está en el archivo);
    // nivel(s) = max(nivel(base)) + 1 si compone otras shapes.
    const byName = Object.fromEntries(list.map(s => [s.name, s]));
    const nivel = {};
    const calcNivel = (s, vistos = new Set()) => {
        if (nivel[s.name] != null) return nivel[s.name];
        if (vistos.has(s.name)) return 0; // ciclo defensivo
        vistos.add(s.name);
        const padres = s.bases.filter(b => byName[b]);
        nivel[s.name] = padres.length === 0 ? 0
            : Math.max(...padres.map(b => calcNivel(byName[b], vistos))) + 1;
        return nivel[s.name];
    };
    list.forEach(s => calcNivel(s));

    const porNivel = {};
    list.forEach(s => { (porNivel[nivel[s.name]] ||= []).push(s); });
    const niveles = Object.keys(porNivel).map(Number).sort((a, b) => a - b);

    const pos = {};
    let yCursor = 24;
    let svgW = 0;
    for (const lv of niveles) {
        const fila = porNivel[lv];
        const maxH = Math.max(...fila.map(s => s._h));
        fila.forEach((s, c) => { pos[s.name] = { x: 24 + c * GX, y: yCursor }; });
        svgW = Math.max(svgW, 24 + fila.length * GX);
        yCursor += maxH + GY;
    }
    const svgH = yCursor - GY + 40; // yCursor ya incluye la última fila

    // Flechas de composición: del hijo (borde superior) a la base (borde inferior)
    const edges = list.flatMap(s =>
        s.bases.filter(b => pos[b]).map(b => {
            const f = pos[s.name], t = pos[b];
            const x1 = f.x + NW / 2, y1 = f.y;
            const x2 = t.x + NW / 2, y2 = t.y + byName[b]._h;
            const cy = (y1 + y2) / 2;
            return `<g class="edge">
              <path d="M${x1},${y1} C${x1},${cy} ${x2},${cy} ${x2},${y2}"
                fill="none" stroke="#4fc3f7" stroke-width="1.6" stroke-dasharray="6,4" marker-end="url(#tri)"/>
              <text x="${(x1 + x2) / 2 + 8}" y="${cy - 5}" fill="#4fc3f7aa" font-size="9" font-style="italic">using</text>
            </g>`;
        })
    ).join('');

    // Cartas UML
    const nodes = list.map(s => {
        const { x, y } = pos[s.name];
        const h = s._h;
        const inner = [];
        let cy = HEADER_H;

        if (s.ctor || s.fields.length > 0) {
            inner.push(`<line x1="${x + 1}" y1="${y + cy}" x2="${x + NW - 1}" y2="${y + cy}" stroke="#1e3a55"/>`);
            cy += 5;
            if (s.ctor != null) {
                inner.push(`<text x="${x + 12}" y="${y + cy + 12}" fill="#ffcc80" font-size="10">⚙ on_create(${esc(s.ctor.slice(0, 24))})</text>`);
                cy += ROW_H;
            }
            for (const f of s.fields) {
                inner.push(`<text x="${x + 12}" y="${y + cy + 12}" font-size="10">` +
                    `<tspan fill="#90caf9">◦ ${esc(f.name)}</tspan>` +
                    `<tspan fill="#5a7a9a"> = ${esc(f.def)}</tspan></text>`);
                cy += ROW_H;
            }
            cy += 3;
        }

        if (s.acts.length > 0) {
            inner.push(`<line x1="${x + 1}" y1="${y + cy}" x2="${x + NW - 1}" y2="${y + cy}" stroke="#1e3a55"/>`);
            cy += 5;
            for (const a of s.acts) {
                const ret = a.ret ? ` → ${a.ret}` : '';
                inner.push(`<text x="${x + 12}" y="${y + cy + 12}" font-size="10">` +
                    `<tspan fill="#a5d6a7">⬡ ${esc(a.name)}(${esc(a.params.slice(0, 20))})</tspan>` +
                    `<tspan fill="#6a9a6a">${esc(ret)}</tspan></text>`);
                cy += ROW_H;
            }
        }

        if (!s.ctor && s.fields.length === 0 && s.acts.length === 0) {
            inner.push(`<text x="${x + NW / 2}" y="${y + HEADER_H + 16}" text-anchor="middle" fill="#2d5a8a" font-size="10" font-style="italic">(vacío)</text>`);
        }

        const badge = s.bases.length
            ? `<text x="${x + NW / 2}" y="${y + 31}" text-anchor="middle" fill="#4fc3f7bb" font-size="8.5" font-style="italic">«using ${esc(s.bases.join(', '))}»</text>`
            : '';
        const nameY = s.bases.length ? y + 19 : y + 25;
        const stats = `${s.fields.length}c · ${s.acts.length}m`;

        return `<g class="snode" onclick="navigate(${s.defLine})" style="cursor:pointer">
          <rect x="${x}" y="${y}" width="${NW}" height="${h}" rx="10" fill="#0d1f2d" stroke="#2d5a8a" stroke-width="1.5"/>
          <rect x="${x}" y="${y}" width="${NW}" height="${HEADER_H}" rx="10" fill="url(#hdr)"/>
          <rect x="${x}" y="${y + 18}" width="${NW}" height="${HEADER_H - 18}" fill="#112240"/>
          <text x="${x + NW / 2}" y="${nameY}" text-anchor="middle" fill="#e8f4ff" font-size="13" font-weight="bold">${esc(s.name)}</text>
          ${badge}
          <text x="${x + NW - 8}" y="${y + 13}" text-anchor="end" fill="#3d6a9a" font-size="8">${stats}</text>
          ${inner.join('\n          ')}
        </g>`;
    }).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
body{background:#0b1120;margin:0;font-family:'Consolas','Courier New',monospace;overflow:hidden;user-select:none}
.bar{display:flex;align-items:center;gap:10px;padding:10px 16px;border-bottom:1px solid #1a2940}
.bar h3{color:#4fc3f7;font-size:11px;letter-spacing:1.5px;text-transform:uppercase;opacity:.85;margin:0;flex:1}
.bar .hint{opacity:.35;font-size:9px;color:#8ab}
.bar button{background:#13233d;color:#7fb3d5;border:1px solid #24466b;border-radius:5px;padding:3px 10px;font-size:11px;cursor:pointer;font-family:inherit}
.bar button:hover{background:#1a3454;color:#aed6f1}
#lienzo{width:100vw;height:calc(100vh - 41px);overflow:hidden;cursor:grab}
#lienzo.pan{cursor:grabbing}
#mundo{transform-origin:0 0}
.snode{transition:filter .15s}
.snode:hover rect:first-child{stroke:#4fc3f7;stroke-width:2;filter:drop-shadow(0 0 10px #4fc3f755)}
.leyenda{position:fixed;bottom:10px;left:16px;font-size:9px;color:#5a7a9a;display:flex;gap:16px}
.leyenda span{display:flex;align-items:center;gap:5px}
</style></head><body>
<div class="bar">
  <h3>◈ Shape Diagram · ${list.length} shape${list.length > 1 ? 's' : ''}</h3>
  <span class="hint">clic = ir al código · arrastra = mover · rueda = zoom</span>
  <button onclick="zoom(-0.15)">−</button><span id="zpct" style="color:#7fb3d5;font-size:10px;min-width:36px;text-align:center">100%</span><button onclick="zoom(0.15)">+</button>
  <button onclick="reset()">reset</button>
</div>
<div id="lienzo"><div id="mundo">
<svg width="${Math.max(svgW, 400)}" height="${Math.max(svgH, 200)}">
<defs>
  <marker id="tri" markerWidth="10" markerHeight="10" refX="7" refY="3.5" orient="auto">
    <path d="M0,0 L0,7 L7,3.5 z" fill="none" stroke="#4fc3f7" stroke-width="1.2"/>
  </marker>
  <linearGradient id="hdr" x1="0" y1="0" x2="0" y2="1">
    <stop offset="0%" stop-color="#16304f"/><stop offset="100%" stop-color="#112240"/>
  </linearGradient>
</defs>
${edges}
${nodes}
</svg>
</div></div>
<div class="leyenda">
  <span><svg width="22" height="10"><line x1="0" y1="5" x2="22" y2="5" stroke="#4fc3f7" stroke-dasharray="6,4"/></svg> using (composición)</span>
  <span style="color:#ffcc80">⚙ constructor</span>
  <span style="color:#90caf9">◦ campo</span>
  <span style="color:#a5d6a7">⬡ método</span>
</div>
<script>
const vscode = acquireVsCodeApi();
function navigate(line) { if (!arrastrado) vscode.postMessage({ command: 'goToLine', line }); }

// Pan + zoom del lienzo
const lienzo = document.getElementById('lienzo');
const mundo  = document.getElementById('mundo');
let sc = 1, tx = 0, ty = 0;
let panning = false, arrastrado = false, px = 0, py = 0;
function aplica() {
  mundo.style.transform = \`translate(\${tx}px,\${ty}px) scale(\${sc})\`;
  document.getElementById('zpct').textContent = Math.round(sc * 100) + '%';
}
function zoom(d) { sc = Math.min(2.5, Math.max(0.3, sc + d)); aplica(); }
function reset() { sc = 1; tx = 0; ty = 0; aplica(); }
lienzo.addEventListener('wheel', e => {
  e.preventDefault();
  zoom(e.deltaY < 0 ? 0.1 : -0.1);
}, { passive: false });
lienzo.addEventListener('mousedown', e => { panning = true; arrastrado = false; px = e.clientX; py = e.clientY; lienzo.classList.add('pan'); });
window.addEventListener('mousemove', e => {
  if (!panning) return;
  const dx = e.clientX - px, dy = e.clientY - py;
  if (Math.abs(dx) + Math.abs(dy) > 3) arrastrado = true;
  tx += dx; ty += dy; px = e.clientX; py = e.clientY; aplica();
});
window.addEventListener('mouseup', () => { panning = false; lienzo.classList.remove('pan'); setTimeout(() => arrastrado = false, 50); });
</script>
</body></html>`;
}

function showShapeDiagram() {
    const editor = vscode.window.activeTextEditor;
    const doc = editor?.document;
    if (!doc) return;
    const panel = vscode.window.createWebviewPanel(
        'orionShapes', 'Shape Diagram', vscode.ViewColumn.Beside,
        { enableScripts: true, retainContextWhenHidden: true });
    panel.webview.html = buildShapeHtml(parseShapes(doc.getText()));

    // Click → navigate to shape definition
    panel.webview.onDidReceiveMessage(msg => {
        if (msg.command !== 'goToLine') return;
        vscode.window.showTextDocument(doc, { viewColumn: vscode.ViewColumn.One, preview: false }).then(ed => {
            const pos = new vscode.Position(msg.line, 0);
            ed.selection = new vscode.Selection(pos, pos);
            ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
        });
    });

    // Live-update on edit
    const sub = vscode.workspace.onDidChangeTextDocument(e => {
        if (e.document === doc) {
            panel.webview.html = buildShapeHtml(parseShapes(e.document.getText()));
        }
    });
    panel.onDidDispose(() => sub.dispose());
}

//   7. Natural Language Error Translator              

const _NL_RULES = [
    [/variable ['"]?(\w+)['"]? (is )?not defined/i,
     m => `Variable \`${m[1]}\` no definida. Declárala antes de usarla: \`${m[1]} = valor\``],
    [/function ['"]?(\w+)['"]? (is )?not found/i,
     m => `Función \`${m[1]}\` no existe. Define \`fn ${m[1]}(params) { ... }\` o importa el módulo correcto.`],
    [/unexpected token ['"]?([^\n'"]{1,30})['"]?/i,
     m => `Token inesperado: \`${m[1].trim()}\`. ¿Falta un \`{\`, \`}\` o \`)\` en esta línea?`],
    [/expected ['"]?([^'"\n]{1,20})['"]? but got ['"]?([^'"\n]{1,20})['"]?/i,
     m => `Se esperaba \`${m[1]}\` pero se encontró \`${m[2]}\`. Revisa la sintaxis del bloque.`],
    [/type mismatch/i,
     () => `Tipos incompatibles. Usa \`int(x)\`, \`str(x)\` o \`float(x)\` para convertir.`],
    [/module ['"]?([^'"\n]{1,30})['"]? not found/i,
     m => `Módulo \`${m[1]}\` no encontrado. ¿Existe \`packages/${m[1]}.orx\`? Prueba: orion add ${m[1]}`],
    [/division by zero/i,
     () => `División por cero. Protege con \`if divisor != 0 { resultado = a / divisor }\`.`],
    [/index.*out of.*(bounds|range)/i,
     () => `Índice fuera de rango. Verifica con \`if i < len(lista)\` antes de acceder.`],
    [/stack overflow|recursion limit/i,
     () => `Recursión infinita probable. Asegúrate de tener un caso base en tu función.`],
    [/cannot (assign|mutate).*const/i,
     () => `No puedes modificar una constante (\`const\`). Usa \`let\` o una variable normal.`],
    [/argument.*mismatch|wrong.*argument/i,
     () => `Número de argumentos incorrecto. Revisa la firma de la función (hover para ver params).`],
];

function translateError(msg) {
    if (!msg) return null;
    for (const [pat, fn] of _NL_RULES) {
        const m = msg.match(pat);
        if (m) return fn(m);
    }
    return null;
}

//   8. Function Complexity Analysis               

function computeComplexity(lines, startLine) {
    let depth = 0, started = false, lineCount = 0, complexity = 1, branches = 0;
    for (let i = startLine; i < lines.length; i++) {
        const t = lines[i].trim();
        if (i === startLine) {
            if (t.includes('{')) { depth = 1; started = true; }
            continue;
        }
        if (!started) { if (t.endsWith('{')) { depth = 1; started = true; } continue; }
        lineCount++;
        if (/^if\b/.test(t))     { complexity++; }
        // La rama intermedia es `else if`, y en la práctica va pegada al cierre
        // del bloque anterior: `} else if cond {`. Un patrón anclado a `^elsif`
        // no coincidía nunca, así que estas ramas no contaban para la métrica.
        if (/(^|\})\s*else\s+if\b/.test(t)) { complexity++; branches++; }
        if (/^while\b/.test(t))  { complexity++; }
        if (/^for\b/.test(t))    { complexity++; }
        if (/^\w.*=>\s*\{?$/.test(t)) { complexity++; branches++; } // match arm
        complexity += (t.match(/\band\b|\bor\b/g) || []).length;
        depth += (t.match(/\{/g) || []).length - (t.match(/\}/g) || []).length;
        if (depth <= 0) break;
    }
    return { complexity, lineCount, branches };
}

function _ccInfo(n) {
    if (n <= 3) return { icon: '$(pass-filled)', label: `CC:${n} simple`,    tip: 'Complejidad baja — fácil de testear' };
    if (n <= 7) return { icon: '$(warning)',     label: `CC:${n} moderado`,  tip: 'Complejidad media — considera refactorizar' };
    return           { icon: '$(error)',         label: `CC:${n} complejo`,  tip: 'Complejidad alta — difícil de mantener y testear' };
}

//   9. Package Manager Panel                  

let _pkgPanel = null;

function _loadJson(filePath) {
    try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return {}; }
}

function buildPackageManagerHtml(registry, installed, ws) {
    const pkgs = Object.entries(registry.packages || {});
    const instNames = new Set(Object.keys(installed || {}));
    const cards = pkgs.map(([name, pkg]) => {
        const isInst = instNames.has(name);
        const tags = (pkg.tags || []).map(t => `<span class="tag">${t}</span>`).join('');
        const typeColor = pkg.type === 'builtin' ? '#4fc3f7' : '#ce93d8';
        const typeLabel = pkg.type === 'builtin' ? 'stdlib' : 'community';
        return `<div class="card ${isInst ? 'inst' : ''}" id="card-${name}">
  <div class="ch">
    <div>
      <span class="pname">${name}</span>
      <span class="ver">v${pkg.version || '1.0.0'}</span>
      <span class="badge" style="background:${typeColor}">${typeLabel}</span>
      ${isInst ? '<span class="badge bi">✓ instalado</span>' : ''}
    </div>
    <button class="${isInst ? 'brm' : 'badd'}" onclick="toggle('${name}',${isInst})">${isInst ? '− Remover' : '+ Instalar'}</button>
  </div>
  <p class="desc">${pkg.description || ''}</p>
  <div class="tags">${tags}</div>
</div>`;
    }).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8">
<style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);padding:16px;font-size:13px}
.hdr{display:flex;align-items:center;gap:12px;margin-bottom:16px;padding-bottom:12px;border-bottom:1px solid var(--vscode-panel-border)}
.hdr h2{font-size:16px;font-weight:700;background:linear-gradient(90deg,#7c3aed,#4fc3f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.stats{font-size:11px;color:var(--vscode-descriptionForeground);margin-left:auto}
.search{width:100%;padding:7px 12px;background:var(--vscode-input-background);color:var(--vscode-input-foreground);border:1px solid var(--vscode-input-border);border-radius:6px;font-size:13px;margin-bottom:14px;outline:none}
.search:focus{border-color:#7c3aed}
.section-title{font-size:11px;font-weight:700;color:var(--vscode-descriptionForeground);text-transform:uppercase;letter-spacing:.6px;margin-bottom:8px;margin-top:14px}
.card{background:var(--vscode-list-inactiveSelectionBackground);border:1px solid var(--vscode-panel-border);border-radius:8px;padding:12px 14px;margin-bottom:8px;transition:border-color .15s}
.card:hover{border-color:#7c3aed}
.card.inst{border-color:#4caf5044}
.ch{display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:6px}
.pname{font-weight:700;font-size:14px;color:var(--vscode-editor-foreground)}
.ver{font-size:10px;color:var(--vscode-descriptionForeground);margin-left:6px}
.badge{display:inline-block;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600;color:#fff;margin-left:5px;vertical-align:middle}
.bi{background:#4caf50}
.desc{font-size:12px;color:var(--vscode-descriptionForeground);line-height:1.5;margin-bottom:7px}
.tags{display:flex;flex-wrap:wrap;gap:4px}
.tag{padding:2px 7px;background:var(--vscode-badge-background);color:var(--vscode-badge-foreground);border-radius:10px;font-size:10px}
.badd{padding:4px 12px;background:linear-gradient(135deg,#7c3aed,#4fc3f7);color:#fff;border:none;border-radius:5px;cursor:pointer;font-size:11px;font-weight:600;white-space:nowrap;flex-shrink:0}
.badd:hover{opacity:.85}
.brm{padding:4px 12px;background:transparent;color:#f44336;border:1px solid #f4433666;border-radius:5px;cursor:pointer;font-size:11px;white-space:nowrap;flex-shrink:0}
.brm:hover{background:#f4433622}
.toast{position:fixed;bottom:16px;right:16px;background:#1e1e1e;border:1px solid #7c3aed;color:#e8e8e8;padding:10px 16px;border-radius:8px;font-size:12px;display:none;z-index:99;max-width:280px}
.loading{opacity:.4;pointer-events:none}
</style></head>
<body>
<div class="hdr">
  <h2>⬡ Orion Package Manager</h2>
  <div class="stats">${pkgs.length} paquetes disponibles · ${instNames.size} instalados</div>
</div>
<input class="search" id="q" type="text" placeholder="🔍  Buscar paquetes..." oninput="filterCards(this.value)">
<div id="pkg-list">${cards}</div>
<div class="toast" id="toast"></div>
<script>
const vscode = acquireVsCodeApi();
function filterCards(q) {
  const ql = q.toLowerCase();
  document.querySelectorAll('.card').forEach(c => {
    c.style.display = c.textContent.toLowerCase().includes(ql) ? '' : 'none';
  });
}
function toggle(name, installed) {
  const card = document.getElementById('card-' + name);
  card.classList.add('loading');
  vscode.postMessage({ type: installed ? 'remove' : 'add', name });
}
window.addEventListener('message', e => {
  const { type, name, success, error } = e.data;
  const card = document.getElementById('card-' + name);
  if (!card) return;
  card.classList.remove('loading');
  if (!success) { showToast('❌ ' + (error || 'Error'), '#f44336'); return; }
  if (type === 'add') {
    card.classList.add('inst');
    card.querySelector('button').className = 'brm';
    card.querySelector('button').textContent = '− Remover';
    card.querySelector('button').onclick = () => toggle(name, true);
    // insert installed badge
    const pname = card.querySelector('.pname');
    if (!card.querySelector('.bi')) {
      const b = document.createElement('span'); b.className = 'badge bi'; b.textContent = '✓ instalado';
      pname.parentNode.insertBefore(b, pname.nextSibling.nextSibling);
    }
    showToast('✓ ' + name + ' instalado correctamente', '#4caf50');
  } else {
    card.classList.remove('inst');
    const btn = card.querySelector('button');
    btn.className = 'badd'; btn.textContent = '+ Instalar';
    btn.onclick = () => toggle(name, false);
    const bi = card.querySelector('.bi'); if (bi) bi.remove();
    showToast('✓ ' + name + ' removido', '#ff9800');
  }
});
function showToast(msg, color) {
  const t = document.getElementById('toast');
  t.style.borderColor = color; t.textContent = msg; t.style.display = 'block';
  setTimeout(() => t.style.display = 'none', 3000);
}
</script>
</body></html>`;
}

async function showPackageManager(context) {
    const ws = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
    const regPath  = path.join(ws, 'packages', 'registry.json');
    const instPath = path.join(ws, 'packages', 'installed.json');
    const registry  = _loadJson(regPath);
    const installed = _loadJson(instPath);

    if (_pkgPanel) { _pkgPanel.reveal(vscode.ViewColumn.Beside); }
    else {
        _pkgPanel = vscode.window.createWebviewPanel(
            'orionPkg', '⬡ Package Manager', vscode.ViewColumn.Beside,
            { enableScripts: true, retainContextWhenHidden: true });
        _pkgPanel.onDidDispose(() => { _pkgPanel = null; });
    }
    _pkgPanel.webview.html = buildPackageManagerHtml(registry, installed, ws);

    _pkgPanel.webview.onDidReceiveMessage(async msg => {
        const { type, name } = msg;
        const vmExe = vscode.workspace.getConfiguration('orion').get('executablePath') || _findVmPath('');
        const flag = type === 'add' ? '--add' : '--remove';
        const cmd = `"${vmExe}" ${flag} ${name}`;
        const { exec } = require('child_process');
        exec(cmd, { cwd: ws }, (err, stdout, stderr) => {
            if (err) {
                _pkgPanel?.webview.postMessage({ type, name, success: false, error: stderr || err.message });
            } else {
                _pkgPanel?.webview.postMessage({ type, name, success: true });
            }
        });
    }, null, context.subscriptions);
}

//   10. Documentation Generator                 

function parseDocItems(text) {
    const lines = text.split('\n');
    const items = [];
    let docBuf = [];
    for (let i = 0; i < lines.length; i++) {
        const t = lines[i].trim();
        if (t.startsWith('--')) { docBuf.push(t.slice(2).trim()); continue; }
        const fnM = t.match(/^(?:async\s+)?fn\s+(\w+)\s*\(([^)]*)\)(?:\s*->\s*(\w+))?/);
        if (fnM) {
            items.push({ kind: 'fn', name: fnM[1], params: fnM[2], ret: fnM[3] || '', doc: docBuf.join(' '), line: i + 1 });
            docBuf = []; continue;
        }
        const shM = t.match(/^shape\s+([A-Za-z_]\w*)(?:\s+using\s+\[([^\]]*)\])?/);
        if (shM) {
            items.push({ kind: 'shape', name: shM[1], bases: shM[2] || '', doc: docBuf.join(' '), line: i + 1 });
            docBuf = []; continue;
        }
        const cM = t.match(/^const\s+(\w+)\s*(?::\s*(\w+))?\s*=\s*(.+)/);
        if (cM) {
            items.push({ kind: 'const', name: cM[1], type: cM[2] || 'auto', value: cM[3], doc: docBuf.join(' '), line: i + 1 });
            docBuf = []; continue;
        }
        if (t && !t.startsWith('--')) docBuf = [];
    }
    return items;
}

function buildDocsHtml(items, fileName) {
    const fns     = items.filter(i => i.kind === 'fn');
    const shapes  = items.filter(i => i.kind === 'shape');
    const consts  = items.filter(i => i.kind === 'const');
    const base    = path.basename(fileName, path.extname(fileName));

    const fnRows = fns.map(f => `
<div class="item">
  <div class="item-sig">
    <span class="kw">fn</span>
    <span class="item-name">${f.name}</span><span class="paren">(</span><span class="params">${f.params}</span><span class="paren">)</span>
    ${f.ret ? `<span class="arrow"> → </span><span class="ret-type">${f.ret}</span>` : ''}
    <span class="ln">L${f.line}</span>
  </div>
  ${f.doc ? `<p class="item-doc">${f.doc}</p>` : '<p class="item-doc nodoc">Sin documentación — añade un comentario <code>-- descripción</code> antes de la función.</p>'}
</div>`).join('');

    const shapeRows = shapes.map(s => `
<div class="item">
  <div class="item-sig">
    <span class="kw">shape</span>
    <span class="item-name">${s.name}</span>
    ${s.bases ? `<span class="using"> using [${s.bases}]</span>` : ''}
    <span class="ln">L${s.line}</span>
  </div>
  ${s.doc ? `<p class="item-doc">${s.doc}</p>` : '<p class="item-doc nodoc">Sin documentación.</p>'}
</div>`).join('');

    const constRows = consts.map(c => `
<div class="item const-item">
  <span class="kw">const</span>
  <span class="item-name">${c.name}</span>
  ${c.type !== 'auto' ? `<span class="type-ann">: ${c.type}</span>` : ''}
  <span class="eq"> = </span><span class="const-val">${c.value}</span>
  ${c.doc ? `<span class="cdoc"> — ${c.doc}</span>` : ''}
</div>`).join('');

    const now = new Date().toLocaleDateString('es-MX', { year: 'numeric', month: 'long', day: 'numeric' });

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);padding:24px 32px;line-height:1.6;font-size:13px}
h1{font-size:22px;font-weight:800;background:linear-gradient(90deg,#7c3aed,#4fc3f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:4px}
.meta{font-size:11px;color:var(--vscode-descriptionForeground);margin-bottom:24px}
.section{margin-bottom:28px}
.section-hdr{font-size:13px;font-weight:700;color:var(--vscode-descriptionForeground);text-transform:uppercase;letter-spacing:.6px;border-bottom:1px solid var(--vscode-panel-border);padding-bottom:6px;margin-bottom:12px}
.section-hdr .count{font-weight:400;margin-left:6px;color:var(--vscode-descriptionForeground)}
.item{padding:10px 14px;border:1px solid var(--vscode-panel-border);border-radius:7px;margin-bottom:8px;transition:border-color .15s}
.item:hover{border-color:#7c3aed}
.item-sig{font-family:'Consolas','Courier New',monospace;font-size:13px;margin-bottom:5px;display:flex;align-items:center;flex-wrap:wrap;gap:2px}
.kw{color:#c792ea;font-weight:700}
.item-name{color:#82aaff;font-weight:700;margin-left:5px}
.paren{color:#89ddff}
.params{color:#f07178}
.arrow{color:#89ddff;margin:0 2px}
.ret-type{color:#ffcb6b}
.using{color:#c3e88d;font-size:12px;margin-left:6px}
.ln{margin-left:auto;font-size:10px;color:var(--vscode-descriptionForeground);background:var(--vscode-badge-background);padding:1px 6px;border-radius:3px}
.item-doc{font-size:12px;color:var(--vscode-descriptionForeground);margin-top:4px}
.nodoc{font-style:italic;opacity:.5}
.const-item{display:flex;align-items:center;flex-wrap:wrap;gap:4px;font-family:monospace;font-size:12px}
.type-ann{color:#ffcb6b}.eq{color:#89ddff}.const-val{color:#c3e88d}.cdoc{color:var(--vscode-descriptionForeground)}
.empty{opacity:.4;font-size:12px;padding:12px 0}
.toc{background:var(--vscode-list-inactiveSelectionBackground);border-radius:8px;padding:12px 16px;margin-bottom:24px;font-size:12px}
.toc a{color:#7c3aed;text-decoration:none;margin-right:12px}
.toc a:hover{text-decoration:underline}
.badge-count{display:inline-block;background:#7c3aed;color:#fff;padding:1px 7px;border-radius:10px;font-size:10px;margin-left:5px}
</style></head><body>
<h1>⬡ ${base}</h1>
<p class="meta">Documentación generada automáticamente · ${now} · ${items.length} símbolos</p>
<div class="toc">
  <strong>Índice:</strong>
  ${fns.length    ? `<a href="#fns">Funciones <span class="badge-count">${fns.length}</span></a>` : ''}
  ${shapes.length ? `<a href="#shapes">Shapes <span class="badge-count">${shapes.length}</span></a>` : ''}
  ${consts.length ? `<a href="#consts">Constantes <span class="badge-count">${consts.length}</span></a>` : ''}
</div>
${fns.length ? `<div class="section" id="fns"><div class="section-hdr">Funciones <span class="count">(${fns.length})</span></div>${fnRows}</div>` : ''}
${shapes.length ? `<div class="section" id="shapes"><div class="section-hdr">Shapes <span class="count">(${shapes.length})</span></div>${shapeRows}</div>` : ''}
${consts.length ? `<div class="section" id="consts"><div class="section-hdr">Constantes <span class="count">(${consts.length})</span></div>${constRows}</div>` : ''}
${items.length === 0 ? '<p class="empty">No se encontraron símbolos documentables en este archivo.</p>' : ''}
</body></html>`;
}

function generateDocs(context) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showErrorMessage('Open an Orion file first'); return; }
    const text = editor.document.getText();
    const items = parseDocItems(text);
    const panel = vscode.window.createWebviewPanel(
        'orionDocs', `Docs: ${path.basename(editor.document.fileName)}`,
        vscode.ViewColumn.Beside, { enableScripts: false });
    panel.webview.html = buildDocsHtml(items, editor.document.fileName);

    const sub = vscode.workspace.onDidChangeTextDocument(e => {
        if (e.document === editor.document)
            panel.webview.html = buildDocsHtml(parseDocItems(e.document.getText()), e.document.fileName);
    });
    panel.onDidDispose(() => sub.dispose());
}

//   11. Import Graph                    

async function collectImportGraph(rootFile, ws) {
    const nodes = new Map(); // path → label
    const edges = [];
    const queue = [rootFile];
    const visited = new Set();
    while (queue.length) {
        const f = queue.shift();
        if (visited.has(f)) continue;
        visited.add(f);
        const label = path.basename(f, path.extname(f));
        nodes.set(f, label);
        let text = '';
        try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
        for (const m of text.matchAll(/^use\s+["']?([^"'\s]+)["']?/gm)) {
            const raw = m[1].trim();
            const candidates = [
                path.resolve(path.dirname(f), raw + '.orx'),
                path.resolve(path.dirname(f), raw),
                ws && path.join(ws, 'packages', raw + '.orx'),
                ws && path.join(ws, raw + '.orx'),
            ].filter(Boolean);
            const found = candidates.find(p => { try { fs.accessSync(p); return true; } catch { return false; } });
            if (found) {
                const tLabel = path.basename(found, path.extname(found));
                if (!nodes.has(found)) nodes.set(found, tLabel);
                edges.push({ from: label, to: tLabel });
                if (!visited.has(found)) queue.push(found);
            } else {
                const stub = raw.replace(/[^a-zA-Z0-9_]/g, '_');
                if (!nodes.has(stub)) nodes.set(stub, raw);
                edges.push({ from: label, to: raw });
            }
        }
    }
    return { nodes: [...nodes.values()], edges };
}

function buildImportGraphHtml(nodes, edges, rootLabel) {
    const W = 800, H = 480, CX = W / 2, CY = H / 2;
    const R = Math.min(CX, CY) - 70;
    const n = nodes.length;

    // Lay out nodes in a circle, root at center
    const posMap = {};
    const others = nodes.filter(l => l !== rootLabel);
    others.forEach((label, i) => {
        const angle = (2 * Math.PI * i) / Math.max(others.length, 1) - Math.PI / 2;
        posMap[label] = { x: CX + R * Math.cos(angle), y: CY + R * Math.sin(angle) };
    });
    posMap[rootLabel] = { x: CX, y: CY };

    const edgeSvg = edges.map(e => {
        const f = posMap[e.from], t = posMap[e.to];
        if (!f || !t) return '';
        return `<line x1="${f.x}" y1="${f.y}" x2="${t.x}" y2="${t.y}" stroke="#7c3aed" stroke-width="1.5" stroke-opacity=".6" marker-end="url(#arr)"/>`;
    }).join('');

    const nodeSvg = nodes.map(label => {
        const p = posMap[label];
        if (!p) return '';
        const isRoot = label === rootLabel;
        const fill   = isRoot ? '#7c3aed' : '#1e2a3a';
        const stroke = isRoot ? '#c4b5fd' : '#4fc3f7';
        const tw = Math.max(label.length * 7 + 14, 50);
        return `<g class="node" onclick="pick('${label}')">
  <rect x="${p.x - tw / 2}" y="${p.y - 14}" width="${tw}" height="28" rx="7" fill="${fill}" stroke="${stroke}" stroke-width="${isRoot ? 2 : 1.5}"/>
  <text x="${p.x}" y="${p.y + 5}" text-anchor="middle" fill="${isRoot ? '#fff' : '#cde'}" font-size="12" font-weight="${isRoot ? 700 : 500}">${label}</text>
</g>`;
    }).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{background:#0d1117;color:#c9d1d9;font-family:var(--vscode-font-family);padding:12px;font-size:13px}
h2{font-size:14px;font-weight:700;background:linear-gradient(90deg,#7c3aed,#4fc3f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent;margin-bottom:10px}
svg{display:block;border-radius:10px;border:1px solid #21262d;background:#0d1117}
.node{cursor:pointer}
.node rect{transition:filter .15s}
.node:hover rect{filter:brightness(1.3)}
#info{margin-top:12px;font-size:12px;color:#8b949e;padding:8px 12px;background:#161b22;border-radius:6px;border:1px solid #21262d;min-height:36px}
.stat{display:inline-block;margin-right:16px;font-size:11px;color:#8b949e}
.stat strong{color:#c9d1d9}
</style></head><body>
<h2>⬡ Import Graph — ${rootLabel}</h2>
<div style="margin-bottom:8px">
  <span class="stat">Módulos: <strong>${nodes.length}</strong></span>
  <span class="stat">Conexiones: <strong>${edges.length}</strong></span>
</div>
<svg width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">
<defs>
  <marker id="arr" markerWidth="8" markerHeight="8" refX="6" refY="3" orient="auto">
    <path d="M0,0 L0,6 L9,3 z" fill="#7c3aed"/>
  </marker>
</defs>
${edgeSvg}${nodeSvg}
</svg>
<div id="info">Haz click en un nodo para ver sus conexiones.</div>
<script>
const edges = ${JSON.stringify(edges)};
function pick(label) {
  const from = edges.filter(e => e.from === label).map(e => e.to);
  const to   = edges.filter(e => e.to   === label).map(e => e.from);
  const msg  = [];
  if (from.length) msg.push('→ importa: <strong>' + from.join(', ') + '</strong>');
  if (to.length)   msg.push('← importado por: <strong>' + to.join(', ') + '</strong>');
  document.getElementById('info').innerHTML = msg.length
    ? '<strong>' + label + '</strong> &nbsp;' + msg.join(' &nbsp;|&nbsp; ')
    : '<strong>' + label + '</strong> — sin conexiones directas';
}
</script>
</body></html>`;
}

async function showImportGraph(context) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) { vscode.window.showErrorMessage('Open an Orion file first'); return; }
    const ws   = vscode.workspace.workspaceFolders?.[0]?.uri?.fsPath || '';
    const root = editor.document.fileName;
    const { nodes, edges } = await collectImportGraph(root, ws);
    const rootLabel = path.basename(root, path.extname(root));

    const panel = vscode.window.createWebviewPanel(
        'orionGraph', `Import Graph: ${rootLabel}`, vscode.ViewColumn.Beside,
        { enableScripts: true });
    panel.webview.html = buildImportGraphHtml(nodes, edges, rootLabel);
}

//   12. Jupyter-style Selection Runner              

let _jupyterPanel = null;
let _jupyterCells = [];

function buildJupyterHtml(cells) {
    const cellsHtml = cells.map((c, i) => `
<div class="cell" id="cell-${i}">
  <div class="cell-hdr">
    <span class="cell-num">[${i + 1}]</span>
    <span class="cell-time">${c.time}</span>
    <span class="cell-status ${c.ok ? 'ok' : 'err'}">${c.ok ? '✓' : '✗'}</span>
  </div>
  <pre class="cell-code">${escHtml(c.code)}</pre>
  ${c.output ? `<pre class="cell-out ${c.ok ? '' : 'cell-err'}">${escHtml(c.output)}</pre>` : ''}
</div>`).join('');

    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
*{box-sizing:border-box;margin:0;padding:0}
body{font-family:var(--vscode-font-family);background:var(--vscode-editor-background);color:var(--vscode-editor-foreground);padding:16px;font-size:13px}
.hdr{display:flex;align-items:center;gap:10px;margin-bottom:16px;padding-bottom:10px;border-bottom:1px solid var(--vscode-panel-border)}
.hdr h2{font-size:15px;font-weight:700;background:linear-gradient(90deg,#7c3aed,#4fc3f7);-webkit-background-clip:text;-webkit-text-fill-color:transparent}
.hdr button{padding:4px 12px;background:transparent;color:var(--vscode-descriptionForeground);border:1px solid var(--vscode-panel-border);border-radius:4px;cursor:pointer;font-size:11px;margin-left:auto}
.hdr button:hover{border-color:#f44336;color:#f44336}
.empty{color:var(--vscode-descriptionForeground);font-size:12px;font-style:italic;padding:24px 0;text-align:center;opacity:.6}
.cell{margin-bottom:12px;border:1px solid var(--vscode-panel-border);border-radius:8px;overflow:hidden}
.cell-hdr{display:flex;align-items:center;gap:8px;padding:5px 10px;background:var(--vscode-list-inactiveSelectionBackground);font-size:11px}
.cell-num{font-weight:700;color:#7c3aed;font-family:monospace}
.cell-time{color:var(--vscode-descriptionForeground);margin-left:4px}
.cell-status{margin-left:auto;font-weight:700}
.ok{color:#4caf50}.err{color:#f44336}
.cell-code{padding:10px 14px;font-family:'Consolas','Courier New',monospace;font-size:12px;line-height:1.5;background:var(--vscode-editor-background);white-space:pre-wrap;border-bottom:1px solid var(--vscode-panel-border)}
.cell-out{padding:8px 14px;font-family:'Consolas','Courier New',monospace;font-size:12px;line-height:1.5;background:#0d0d1a;white-space:pre-wrap;color:#c3e88d}
.cell-err{color:#ff5370}
.hint{font-size:11px;color:var(--vscode-descriptionForeground);text-align:center;margin-top:20px;padding:10px;border:1px dashed var(--vscode-panel-border);border-radius:6px}
</style></head><body>
<div class="hdr">
  <h2>⬡ Orion — Ejecución Interactiva</h2>
  <button onclick="clearAll()">🗑 Limpiar</button>
</div>
${cells.length === 0
    ? `<p class="empty">Selecciona código en el editor y presiona <strong>Shift+Enter</strong> para ejecutarlo aquí.</p>`
    : cellsHtml}
${cells.length > 0 ? `<p class="hint">Selecciona más código y presiona <strong>Shift+Enter</strong> para añadir celdas.</p>` : ''}
<script>
const vscode = acquireVsCodeApi();
function clearAll() { vscode.postMessage({ type: 'clear' }); }
window.addEventListener('message', e => {
  if (e.data.type === 'reload') location.reload();
});
</script>
</body></html>`;
}

function escHtml(s) {
    return String(s || '').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

async function runSelectionJupyter(context, getVmPath) {
    const editor = vscode.window.activeTextEditor;
    if (!editor) return;
    const selection = editor.document.getText(editor.selection);
    const code = selection.trim() || editor.document.getText();
    if (!code) { vscode.window.showWarningMessage('Select some code to run'); return; }

    // Create/show panel
    if (!_jupyterPanel) {
        _jupyterPanel = vscode.window.createWebviewPanel(
            'orionJupyter', '⬡ Orion Interactive', vscode.ViewColumn.Beside,
            { enableScripts: true, retainContextWhenHidden: true });
        _jupyterPanel.onDidDispose(() => { _jupyterPanel = null; _jupyterCells = []; });
        _jupyterPanel.webview.onDidReceiveMessage(msg => {
            if (msg.type === 'clear') { _jupyterCells = []; _jupyterPanel.webview.html = buildJupyterHtml([]); }
        }, null, context.subscriptions);
    }

    // Write temp file, run directly with Rust binary
    const tmpOrx = path.join(os.tmpdir(), `__orion_jupyter_${Date.now()}.orx`);
    fs.writeFileSync(tmpOrx, code + '\n');

    const vmPath  = getVmPath();
    const timeStr = new Date().toLocaleTimeString('es-MX', { hour: '2-digit', minute: '2-digit', second: '2-digit' });

    const output = await new Promise(resolve => {
        let out = '';
        const run = spawn(vmPath, [tmpOrx], { windowsHide: true });
        run.stdout.on('data', d => { out += d.toString(); });
        run.stderr.on('data', d => { out += d.toString(); });
        run.on('close', code => resolve({ text: stripAnsi(out).trim() || '(sin output)', ok: code === 0 }));
        run.on('error', () => resolve({ text: 'orion.exe no encontrado', ok: false }));
    });

    try { fs.unlinkSync(tmpOrx); } catch { /* ignore */ }

    _jupyterCells.push({ code, output: output.text, ok: output.ok, time: timeStr });
    _jupyterPanel.webview.html = buildJupyterHtml(_jupyterCells);
    _jupyterPanel.reveal(vscode.ViewColumn.Beside, true);
}

//   6. think / sense preview                  

async function previewThink(expression, vmPath) {
    const tmpFile = path.join(os.tmpdir(), `__orion_preview_${Date.now()}.orx`);
    try {
        fs.writeFileSync(tmpFile, `${expression}\n`);
        return await new Promise(resolve => {
            let out = '';
            const proc = spawn(vmPath, ['--run', tmpFile], { windowsHide: true });
            proc.stdout.on('data', d => { out += d; });
            proc.stderr.on('data', d => { out += d; });
            proc.on('close', () => resolve(stripAnsi(out).trim() || '(sin output)'));
            proc.on('error', () => resolve('Error: orion.exe no encontrado'));
        });
    } finally {
        try { fs.unlinkSync(tmpFile); } catch { /* ignore */ }
    }
}

//   activate                       

async function activate(context) {
    console.log('Orion Extension Activated');
    extensionContext = context;

    compilerDiagnostics = vscode.languages.createDiagnosticCollection('orion-compiler');
    context.subscriptions.push(compilerDiagnostics);

    // Asegura el compilador (descarga on-demand desde el GitHub Release si hace falta).
    await ensureOrionBinary(context);

    // Y comprueba si el ya descargado quedó atrás. Sin await: es una petición de
    // red y no debe retrasar el arranque del LSP ni bloquear la activación.
    checkCompilerUpdate(context).catch(() => {});

    //    LSP Client
    const serverModule = context.asAbsolutePath(path.join('server', 'server.js'));
    const orionExePath = (() => {
        const configured = vscode.workspace.getConfiguration('orion').get('executablePath');
        if (configured) return configured;
        return _findVmPath(vscode.window.activeTextEditor?.document?.fileName || '');
    })();
    client = new LanguageClient('orionLanguageServer', 'Orion Language Server', {
        run:   { module: serverModule, transport: TransportKind.ipc },
        debug: { module: serverModule, transport: TransportKind.ipc, options: { execArgv: ['--nolazy', '--inspect=6009'] } },
    }, {
        documentSelector: [{ scheme: 'file', language: 'orion' }],
        synchronize: {
            configurationSection: 'orion',
            fileEvents: vscode.workspace.createFileSystemWatcher('**/*.{orx,or,orion}'),
        },
        initializationOptions: { orionPath: orionExePath },
    });
    client.start();

    //    VM path resolver
    const getVmPath = () => {
        const config = vscode.workspace.getConfiguration('orion');
        return config.get('executablePath') || _findVmPath(vscode.window.activeTextEditor?.document?.fileName || '');
    };

    //    Formatter — orion fmt
    // Habilita "Format Document" (Shift+Alt+F) y, si el usuario activa
    // "editor.formatOnSave", el archivo se normaliza en cada guardado.
    // Corre el fmt del compilador sobre una copia temporal del buffer (para
    // formatear también cambios sin guardar) y reemplaza el documento entero.
    context.subscriptions.push(
        vscode.languages.registerDocumentFormattingEditProvider('orion', {
            provideDocumentFormattingEdits(document) {
                return new Promise(resolve => {
                    const vmPath = getVmPath();
                    if (!vmPath) return resolve([]);
                    const tmp = path.join(os.tmpdir(), `orion_fmt_${process.pid}_${Date.now()}.orx`);
                    try { fs.writeFileSync(tmp, document.getText(), 'utf8'); }
                    catch { return resolve([]); }
                    const proc = spawn(vmPath, ['--format', tmp], { windowsHide: true });
                    let out = '';
                    proc.stdout.on('data', d => { out += d.toString(); });
                    proc.on('close', code => {
                        try { fs.unlinkSync(tmp); } catch {}
                        // Sintaxis rota o fmt falló: no tocar el documento
                        if (code !== 0 || !out.trim()) return resolve([]);
                        const full = new vscode.Range(
                            document.positionAt(0),
                            document.positionAt(document.getText().length)
                        );
                        resolve([vscode.TextEdit.replace(full, out)]);
                    });
                    proc.on('error', () => {
                        try { fs.unlinkSync(tmp); } catch {}
                        resolve([]);
                    });
                });
            }
        })
    );

    //    Compiler diagnostics on save / open
    context.subscriptions.push(
        vscode.workspace.onDidSaveTextDocument(doc => {
            if (doc.languageId === 'orion') runCompilerCheck(doc);
        }),
        vscode.workspace.onDidOpenTextDocument(doc => {
            if (doc.languageId === 'orion') runCompilerCheck(doc);
        }),
        vscode.workspace.onDidCloseTextDocument(doc => compilerDiagnostics.delete(doc.uri)),
    );

    //    Commands                     

    const runOrion = vscode.commands.registerCommand('orion-lang.runOrionFile', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) { vscode.window.showErrorMessage('No active editor'); return; }
        const filePath = editor.document.fileName;
        if (!['.orx', '.or', '.orion'].some(ext => filePath.endsWith(ext))) {
            vscode.window.showErrorMessage('Not an Orion file'); return;
        }
        editor.document.save().then(() => {
            const config = vscode.workspace.getConfiguration('orion');
            const vmPath = config.get('executablePath') || _findVmPath(filePath);
            const isWin = process.platform === 'win32';
            // En Windows usamos cmd.exe + chcp 65001 para forzar UTF-8 en la salida.
            // En macOS/Linux usamos el shell por defecto del usuario (sin chcp).
            const command = isWin
                ? `chcp 65001 >nul & "${vmPath}" "${filePath}"`
                : `"${vmPath}" "${filePath}"`;
            let terminal = vscode.window.terminals.find(t => t.name === 'Orion Runner');
            if (!terminal) {
                const opts = { name: 'Orion Runner' };
                if (isWin) opts.shellPath = 'cmd.exe';
                terminal = vscode.window.createTerminal(opts);
            }
            terminal.show();
            terminal.sendText(command);
        });
    });

    const restartCmd = vscode.commands.registerCommand('orion-lang.restartLanguageServer', async () => {
        if (client) {
            vscode.window.showInformationMessage('Restarting the Orion language server...');
            await client.stop();
            await client.start();
            vscode.window.showInformationMessage('Orion language server restarted');
        }
    });

    const watchCmd = vscode.commands.registerCommand('orion-lang.watchFile', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor || !['.orx', '.or', '.orion'].some(e => editor.document.fileName.endsWith(e))) {
            vscode.window.showErrorMessage('Open an Orion file first'); return;
        }
        editor.document.save().then(() => startWatchMode(editor.document.fileName, getVmPath()));
    });

    const stopWatchCmd = vscode.commands.registerCommand('orion-lang.stopWatch', () => stopWatchMode());

    const openReplCmd = vscode.commands.registerCommand('orion-lang.openRepl', () => {
        const vmPath = getVmPath();
        let term = vscode.window.terminals.find(t => t.name === 'Orion REPL');
        if (!term) term = vscode.window.createTerminal({ name: 'Orion REPL' });
        term.show();
        term.sendText(`"${vmPath}" --repl`);
    });

    const sendToReplCmd = vscode.commands.registerCommand('orion-lang.sendToRepl', () => {
        const editor = vscode.window.activeTextEditor;
        if (!editor) return;
        const selection = editor.document.getText(editor.selection);
        if (!selection.trim()) { vscode.window.showWarningMessage('Select some code to send to the REPL'); return; }
        let term = vscode.window.terminals.find(t => t.name === 'Orion REPL');
        if (!term) {
            term = vscode.window.createTerminal({ name: 'Orion REPL' });
            term.sendText(`"${getVmPath()}" --repl`);
        }
        term.show();
        for (const line of selection.split('\n').filter(l => l.trim())) term.sendText(line, true);
    });

    const showRoutesCmd = vscode.commands.registerCommand('orion-lang.showRoutes', () => showRouteExplorer(context));
    const showShapesCmd = vscode.commands.registerCommand('orion-lang.showShapeDiagram', () => showShapeDiagram());

    const previewThinkCmd = vscode.commands.registerCommand('orion-lang.previewThink', async (expression) => {
        vscode.window.withProgress(
            { location: vscode.ProgressLocation.Notification, title: 'Ejecutando think...', cancellable: false },
            async () => {
                const result = await previewThink(expression, getVmPath());
                vscode.window.showInformationMessage(`think → ${result}`);
            }
        );
    });

    const checkCmd = vscode.commands.registerCommand('orion-lang.checkFile', () => {
        const editor = vscode.window.activeTextEditor;
        if (editor?.document?.languageId === 'orion') runCompilerCheck(editor.document);
    });

    //    New commands (Phase 2 features)              
    const pkgMgrCmd = vscode.commands.registerCommand('orion-lang.openPackageManager',
        () => showPackageManager(context));

    const genDocsCmd = vscode.commands.registerCommand('orion-lang.generateDocs',
        () => generateDocs(context));

    const importGraphCmd = vscode.commands.registerCommand('orion-lang.showImportGraph',
        () => showImportGraph(context));

    const jupyterCmd = vscode.commands.registerCommand('orion-lang.runSelectionJupyter',
        () => runSelectionJupyter(context, getVmPath));

    //    Code Lens: ▶ Ejecutar + ▶ Probar think/sense + Complexity      
    const codeLensProvider = vscode.languages.registerCodeLensProvider({ language: 'orion' }, {
        provideCodeLenses(document) {
            const lenses = [];
            const lines = document.getText().split('\n');
            for (let i = 0; i < lines.length; i++) {
                const trimmed = lines[i].trim();
                const range = new vscode.Range(i, 0, i, lines[i].length);

                if (/^(?:async\s+)?fn\s+\w+\s*\(/.test(trimmed)) {
                    lenses.push(new vscode.CodeLens(range, {
                        title: '▶ Ejecutar archivo',
                        command: 'orion-lang.runOrionFile',
                        tooltip: `Ejecutar ${document.fileName}`,
                    }));
                    // Complexity metric lens
                    const { complexity, lineCount, branches } = computeComplexity(lines, i);
                    const cc = _ccInfo(complexity);
                    lenses.push(new vscode.CodeLens(range, {
                        title: `${cc.icon} ${cc.label} · ${lineCount} líneas · ${branches} branches`,
                        command: '',
                        tooltip: cc.tip,
                    }));
                }

                // think "expr" → ▶ Probar
                const thinkM = trimmed.match(/^(think\s+(?:"[^"]*"|'[^']*'|\S+))/);
                if (thinkM) {
                    lenses.push(new vscode.CodeLens(range, {
                        title: '▶ Probar think',
                        command: 'orion-lang.previewThink',
                        arguments: [thinkM[1]],
                        tooltip: 'Ejecutar este think y mostrar resultado',
                    }));
                }

                // sense "expr" → ▶ Probar sense
                const senseM = trimmed.match(/^(sense\s+(?:"[^"]*"|'[^']*'|\S+))/);
                if (senseM) {
                    lenses.push(new vscode.CodeLens(range, {
                        title: '▶ Probar sense',
                        command: 'orion-lang.previewThink',
                        arguments: [senseM[1]],
                        tooltip: 'Ejecutar este sense y mostrar resultado',
                    }));
                }
            }
            return lenses;
        }
    });

    // El formatter es provisto por el servidor LSP (orion --format) vía onDocumentFormatting

    //    Document Symbol Provider (Outline)             
    const symbolProvider = vscode.languages.registerDocumentSymbolProvider('orion', {
        provideDocumentSymbols(document) {
            const symbols = [];
            const lines = document.getText().split('\n');
            for (let i = 0; i < lines.length; i++) {
                const line = lines[i].trim();
                const fnMatch = line.match(/^(?:async\s+)?fn\s+(\w+)/);
                if (fnMatch) {
                    const r = new vscode.Range(i, 0, i, lines[i].length);
                    symbols.push(new vscode.DocumentSymbol(fnMatch[1], 'función', vscode.SymbolKind.Function, r, r));
                }
                const shapeMatch = line.match(/^shape\s+([A-Za-z_]\w*)/);
                if (shapeMatch) {
                    const r = new vscode.Range(i, 0, i, lines[i].length);
                    symbols.push(new vscode.DocumentSymbol(shapeMatch[1], 'shape', vscode.SymbolKind.Class, r, r));
                }
                const actMatch = line.match(/^act\s+(\w+)/);
                if (actMatch) {
                    const r = new vscode.Range(i, 0, i, lines[i].length);
                    symbols.push(new vscode.DocumentSymbol(actMatch[1], 'act', vscode.SymbolKind.Method, r, r));
                }
                const constMatch = line.match(/^const\s+(\w+)/);
                if (constMatch) {
                    const r = new vscode.Range(i, 0, i, lines[i].length);
                    symbols.push(new vscode.DocumentSymbol(constMatch[1], 'const', vscode.SymbolKind.Constant, r, r));
                }
            }
            return symbols;
        }
    });

    //    Status bar                     
    const mainBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 100);
    mainBar.text = '$(rocket) Orion';
    mainBar.tooltip = 'Orion Language — click para ejecutar';
    mainBar.command = 'orion-lang.runOrionFile';
    mainBar.show();

    watchStatusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Right, 99);
    _updateWatchBar(false);
    watchStatusItem.show();

    vscode.window.onDidChangeActiveTextEditor(editor => {
        const isOrion = editor?.document?.languageId === 'orion';
        mainBar.text = isOrion ? '$(rocket) Orion Ready' : '$(rocket) Orion';
        isOrion ? watchStatusItem.show() : watchStatusItem.hide();
    });

    vscode.workspace.onDidChangeConfiguration(e => {
        if (e.affectsConfiguration('orion')) vscode.window.showInformationMessage('Orion settings updated');
    });

    //    Test Explorer
    setupTestExplorer(context, getVmPath);

    // Fuerza la comprobación saltándose el intervalo diario y la versión omitida.
    const updateCompilerCmd = vscode.commands.registerCommand(
        'orion-lang.updateCompiler', () => checkCompilerUpdate(context, true));

    context.subscriptions.push(
        runOrion, restartCmd, watchCmd, stopWatchCmd,
        openReplCmd, sendToReplCmd, showRoutesCmd, showShapesCmd,
        previewThinkCmd, checkCmd,
        pkgMgrCmd, genDocsCmd, importGraphCmd, jupyterCmd,
        updateCompilerCmd,
        codeLensProvider, symbolProvider,
        mainBar, watchStatusItem,
    );

    // ─── DAP: Debug Adapter (orion --dap) ───────────────────────────────────
    const debugAdapterFactory = vscode.debug.registerDebugAdapterDescriptorFactory(
        'orion',
        {
            createDebugAdapterDescriptor(session) {
                const config   = vscode.workspace.getConfiguration('orion');
                const program  = session.configuration.program || session.workspaceFolder?.uri.fsPath || '';
                const vmExe    = config.get('executablePath') || _findVmPath(program);
                return new vscode.DebugAdapterExecutable(vmExe, ['--dap', program]);
            }
        }
    );
    context.subscriptions.push(debugAdapterFactory);

    vscode.window.showInformationMessage('Orion language support activated');
}

function deactivate() {
    stopWatchMode();
    return client?.stop();
}

module.exports = { activate, deactivate };
