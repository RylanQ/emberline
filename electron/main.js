// Emberline desktop app: a native window around the local server in ../server.
//
// Security model
// - The server listens on 127.0.0.1 on a random port and requires a secret token that only this
//   window sends (added to every request below), so other programs and web pages can't use it.
// - The window runs with contextIsolation + sandbox and no Node access; it can't navigate away
//   from the app, open new windows, or ask for camera/microphone/etc.
// - The only outside connection the app ever makes on its own is the optional "Check for
//   Updates" request to GitHub, and only when you ask for it (or turn on the automatic check).

import { app, BrowserWindow, Menu, dialog, shell, session, net, screen } from 'electron';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer, TOKEN_HEADER } from '../server/server.js';
import { migrateLegacyData } from '../server/paths.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PKG = JSON.parse(fs.readFileSync(path.join(HERE, '..', 'package.json'), 'utf8'));
const isMac = process.platform === 'darwin';
// Set at release time from the GitHub repository the build came from (see release.yml).
const UPDATE_REPO = PKG.updateRepo || (/github\.com\/([^/]+\/[^/]+?)(?:\.git)?$/.exec(PKG.homepage || '')?.[1] ?? '');

app.setName('Emberline');
// --smoke-test: start up, check that the window loads and the page works, then exit.
// Used by CI to prove the packaged pieces work together on each system. Uses a throwaway data folder.
const SMOKE = process.argv.includes('--smoke-test');
if (SMOKE) app.setPath('userData', fs.mkdtempSync(path.join(os.tmpdir(), 'emberline-smoke-')));
if (!app.requestSingleInstanceLock()) app.quit();

let win = null;
let srv = null;
let quitting = false;
const TOKEN = crypto.randomBytes(32).toString('hex');
const prefsFile = () => path.join(app.getPath('userData'), 'window.json');

function readPrefs() { try { return JSON.parse(fs.readFileSync(prefsFile(), 'utf8')); } catch { return {}; } }
function writePrefs(p) { try { fs.writeFileSync(prefsFile(), JSON.stringify({ ...readPrefs(), ...p }, null, 1)); } catch { /* not important */ } }

// Keep a remembered window position only if it is still on a connected screen.
function initialBounds() {
  const b = readPrefs().bounds;
  const fallback = { width: 1440, height: 900 };
  if (!b) return fallback;
  const visible = screen.getAllDisplays().some(({ workArea: w }) => b.x < w.x + w.width - 80 && b.x + b.width > w.x + 80 && b.y >= w.y - 10 && b.y < w.y + w.height - 80);
  return visible ? b : { width: b.width || fallback.width, height: b.height || fallback.height };
}

async function startBackend() {
  const dataDir = path.join(app.getPath('userData'), 'data');
  const from = SMOKE ? null : migrateLegacyData(dataDir);
  if (from) console.log(`Copied settings from ${from}`);
  srv = await startServer({
    port: 0,
    dataDir,
    token: TOKEN,
    version: app.getVersion(),
    chooseFolder: async () => {
      const r = await dialog.showOpenDialog(win, { title: 'Choose the folder that holds your laser designs', properties: ['openDirectory'] });
      if (r.canceled || !r.filePaths[0]) throw new Error('cancelled');
      return r.filePaths[0];
    },
    revealFolder: (dir) => { shell.openPath(dir); },
    openExternal: (url) => { if (/^https:\/\//.test(url)) shell.openExternal(url); },
    log: (...a) => console.error(...a),
  });
}

function lockDownSession() {
  const s = session.defaultSession;
  const origin = srv.url;
  // Only our own server gets the token.
  s.webRequest.onBeforeSendHeaders({ urls: [`${origin}/*`] }, (details, cb) => {
    details.requestHeaders[TOKEN_HEADER] = TOKEN;
    cb({ requestHeaders: details.requestHeaders });
  });
  // The app never needs any outside web content.
  s.webRequest.onBeforeRequest({ urls: ['http://*/*', 'https://*/*', 'ws://*/*', 'wss://*/*'] }, (details, cb) => {
    cb({ cancel: !details.url.startsWith(origin + '/') });
  });
  // Save G-code: ask where to save it.
  s.on('will-download', (_e, item) => {
    item.setSaveDialogOptions({ title: 'Save G-code', defaultPath: path.join(app.getPath('documents'), item.getFilename()) });
  });
  s.setPermissionRequestHandler((_wc, permission, cb) => cb(permission === 'clipboard-sanitized-write'));
  s.setPermissionCheckHandler((_wc, permission) => permission === 'clipboard-sanitized-write');
}

function createWindow() {
  const prefs = readPrefs();
  win = new BrowserWindow({
    ...initialBounds(),
    minWidth: 1024,
    minHeight: 640,
    title: 'Emberline',
    show: false,
    backgroundColor: '#f4f5f7',
    autoHideMenuBar: false,
    webPreferences: {
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: true,
    },
  });
  if (prefs.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());

  const wc = win.webContents;
  wc.setWindowOpenHandler(({ url }) => {
    if (/^https:\/\//.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => { if (!url.startsWith(srv.url + '/')) e.preventDefault(); });
  wc.on('will-attach-webview', (e) => e.preventDefault());
  wc.on('render-process-gone', (_e, d) => {
    if (d.reason === 'clean-exit') return;
    dialog.showMessageBox(win, { type: 'error', message: 'Emberline’s window stopped unexpectedly.', detail: `Reason: ${d.reason}. The window will reload. If a job was running, check the laser.`, buttons: ['Reload'] }).then(() => wc.reload());
  });

  const saveBounds = () => { if (!win.isDestroyed() && !win.isMinimized()) writePrefs({ bounds: win.isMaximized() ? readPrefs().bounds : win.getBounds(), maximized: win.isMaximized() }); };
  win.on('resize', debounce(saveBounds, 500));
  win.on('move', debounce(saveBounds, 500));

  // Don't close in the middle of a job without asking; stop the laser first.
  win.on('close', async (e) => {
    saveBounds();
    if (quitting || !srv?.busy()) return;
    e.preventDefault();
    const r = await dialog.showMessageBox(win, {
      type: 'warning',
      message: 'The laser is still working.',
      detail: 'Quitting now stops the job and switches the laser off.',
      buttons: ['Keep Working', 'Stop Laser and Quit'],
      defaultId: 0, cancelId: 0,
    });
    if (r.response === 1) { quitting = true; await srv.close().catch(() => {}); srv = null; app.quit(); }
  });
  win.on('closed', () => { win = null; });

  wc.loadURL(srv.url + '/');
}

async function smokeTest() {
  const fail = (msg) => { console.error(`SMOKE FAIL: ${msg}`); app.exit(1); };
  setTimeout(() => fail('timed out after 60 s'), 60000);
  const wc = win.webContents;
  const errors = [];
  wc.on('console-message', (e) => { if (e.level === 'error') errors.push(e.message); });
  wc.on('did-fail-load', (_e, _code, desc) => fail(`the page failed to load: ${desc}`));
  wc.on('render-process-gone', (_e, d) => fail(`the window crashed: ${d.reason}`));
  await new Promise((r) => wc.once('did-finish-load', r));
  try {
    const r = await wc.executeJavaScript(`(async () => {
      for (let i = 0; i < 150 && !window.emberline?.command; i++) await new Promise((r) => setTimeout(r, 100));
      const info = await (await fetch('/api/info')).json();
      return { ready: typeof window.emberline?.command === 'function', version: info.version, desktop: info.desktop };
    })()`, true);
    if (!r.ready) return fail('the app page did not finish starting');
    if (!r.desktop) return fail('the server is not in desktop (token) mode');
    if (r.version !== app.getVersion()) return fail(`version mismatch: page ${r.version}, app ${app.getVersion()}`);
    if (errors.length) return fail(`errors in the page: ${errors.slice(0, 3).join(' | ')}`);
    // The window must not be able to reach outside websites.
    const outsideBlocked = await wc.executeJavaScript(`fetch('https://example.com/', { mode: 'no-cors' }).then(() => false, () => true)`, true);
    if (!outsideBlocked) return fail('a request to an outside website was not blocked');
    console.log(`SMOKE OK: Emberline ${r.version} on Electron ${process.versions.electron} (${process.platform} ${process.arch})`);
    app.exit(0);
  } catch (e) { fail(String(e?.message || e)); }
}

function debounce(fn, ms) { let t; return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); }; }

// Run a menu command in the page; text-box commands fall back to the normal native behaviour.
async function command(name, native) {
  if (!win) return;
  const wc = win.webContents;
  try {
    const r = await wc.executeJavaScript(`window.emberline?.command?.(${JSON.stringify(name)}) ?? 'native'`, true);
    if (r === 'native' && native) wc[native]();
  } catch { if (native) wc[native](); }
}

function compareVersions(a, b) {
  const pa = String(a).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  const pb = String(b).replace(/^v/, '').split(/[.-]/).map((x) => parseInt(x, 10) || 0);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  return 0;
}

async function checkForUpdates({ quiet = false } = {}) {
  if (!UPDATE_REPO) {
    if (!quiet) dialog.showMessageBox(win, { message: 'Update checks aren’t set up for this copy.', detail: 'This build doesn’t know which GitHub repository it came from.' });
    return;
  }
  try {
    const res = await net.fetch(`https://api.github.com/repos/${UPDATE_REPO}/releases/latest`, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Emberline-update-check' } });
    if (res.status === 404) throw new Error('No releases have been published yet.');
    if (!res.ok) throw new Error(`GitHub answered ${res.status}.`);
    const rel = await res.json();
    const latest = String(rel.tag_name || '').replace(/^v/, '');
    if (latest && compareVersions(latest, app.getVersion()) > 0) {
      const r = await dialog.showMessageBox(win, { type: 'info', message: `Emberline ${latest} is available.`, detail: `You have ${app.getVersion()}. Download the new version from GitHub and install it over this one; your settings are kept.`, buttons: ['Open Download Page', 'Later'], defaultId: 0, cancelId: 1 });
      if (r.response === 0 && /^https:\/\/github\.com\//.test(rel.html_url)) shell.openExternal(rel.html_url);
    } else if (!quiet) {
      dialog.showMessageBox(win, { message: 'You have the latest version.', detail: `Emberline ${app.getVersion()}` });
    }
  } catch (e) {
    if (!quiet) dialog.showMessageBox(win, { type: 'warning', message: 'Couldn’t check for updates.', detail: e.message });
  }
}

function buildMenu() {
  const autoCheck = !!readPrefs().autoUpdateCheck;
  const cmd = (label, accelerator, name, native) => ({ label, accelerator, click: () => command(name, native) });
  const repoUrl = UPDATE_REPO ? `https://github.com/${UPDATE_REPO}` : null;
  const template = [
    ...(isMac ? [{
      label: app.name,
      submenu: [
        { role: 'about' },
        { label: 'Check for Updates…', click: () => checkForUpdates() },
        { type: 'separator' },
        cmd('Settings…', 'Cmd+,', 'settings'),
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    }] : []),
    {
      label: 'File',
      submenu: [
        cmd('Import Design…', 'CmdOrCtrl+O', 'import'),
        cmd('Add Text', 'CmdOrCtrl+Shift+T', 'addText'),
        { type: 'separator' },
        cmd('Save G-code for SD Card…', 'CmdOrCtrl+S', 'exportGcode'),
        ...(isMac ? [] : [{ type: 'separator' }, cmd('Settings…', 'Ctrl+,', 'settings')]),
        { type: 'separator' },
        { label: 'Show Data Folder', click: () => srv && shell.openPath(srv.dataDir) },
        { type: 'separator' },
        isMac ? { role: 'close' } : { role: 'quit', label: 'Exit' },
      ],
    },
    {
      label: 'Edit',
      submenu: [
        cmd('Undo', 'CmdOrCtrl+Z', 'undo', 'undo'),
        cmd('Redo', isMac ? 'Shift+Cmd+Z' : 'Ctrl+Y', 'redo', 'redo'),
        { type: 'separator' },
        cmd('Cut', 'CmdOrCtrl+X', 'cut', 'cut'),
        cmd('Copy', 'CmdOrCtrl+C', 'copy', 'copy'),
        cmd('Paste', 'CmdOrCtrl+V', 'paste', 'paste'),
        cmd('Duplicate', 'CmdOrCtrl+D', 'duplicate'),
        cmd('Select All', 'CmdOrCtrl+A', 'selectAll', 'selectAll'),
      ],
    },
    {
      label: 'Laser',
      submenu: [
        cmd('Frame', 'CmdOrCtrl+Shift+F', 'frame'),
        cmd('Start…', 'CmdOrCtrl+Enter', 'start'),
        cmd('Stop', 'CmdOrCtrl+.', 'stop'),
        { type: 'separator' },
        cmd('Machine Panel', 'CmdOrCtrl+3', 'tab:machine'),
        cmd('Calibrate Panel', 'CmdOrCtrl+2', 'tab:calibrate'),
        cmd('Library Panel', 'CmdOrCtrl+1', 'tab:library'),
      ],
    },
    {
      label: 'View',
      submenu: [
        cmd('Design View', 'CmdOrCtrl+Shift+D', 'design'),
        cmd('Play Job Preview', 'CmdOrCtrl+P', 'preview'),
        { type: 'separator' },
        cmd('Zoom to Fit', 'CmdOrCtrl+0', 'zoomFit'),
        cmd('Zoom In', 'CmdOrCtrl+=', 'zoomIn'),
        cmd('Zoom Out', 'CmdOrCtrl+-', 'zoomOut'),
        { type: 'separator' },
        { role: 'reload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
    {
      role: 'help',
      submenu: [
        ...(repoUrl ? [
          { label: 'User Guide', click: () => shell.openExternal(`${repoUrl}/blob/main/docs/USER_GUIDE.md`) },
          { label: 'Report a Problem', click: () => shell.openExternal(`${repoUrl}/issues`) },
          { type: 'separator' },
        ] : []),
        ...(isMac ? [] : [{ label: 'Check for Updates…', click: () => checkForUpdates() }]),
        { label: 'Check for Updates Automatically', type: 'checkbox', checked: autoCheck, click: (item) => writePrefs({ autoUpdateCheck: item.checked }) },
        ...(isMac ? [] : [{ type: 'separator' }, { role: 'about' }]),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.on('second-instance', () => { if (win) { if (win.isMinimized()) win.restore(); win.focus(); } });

app.whenReady().then(async () => {
  app.setAboutPanelOptions({ applicationName: 'Emberline', applicationVersion: app.getVersion(), copyright: PKG.build?.copyright || '', website: UPDATE_REPO ? `https://github.com/${UPDATE_REPO}` : undefined });
  try {
    await startBackend();
  } catch (e) {
    dialog.showErrorBox('Emberline couldn’t start', String(e?.stack || e));
    app.quit();
    return;
  }
  lockDownSession();
  buildMenu();
  createWindow();
  if (SMOKE) { smokeTest(); return; }
  if (readPrefs().autoUpdateCheck) setTimeout(() => checkForUpdates({ quiet: true }), 5000);
  app.on('activate', () => { if (!win) createWindow(); });
});

// One window is the whole app, so closing it quits (on Mac too).
app.on('window-all-closed', () => app.quit());

app.on('before-quit', (e) => {
  if (quitting || !srv) return;
  if (srv.busy() && win) { e.preventDefault(); win.close(); return; } // asks first
  e.preventDefault();
  quitting = true;
  const s = srv; srv = null;
  s.close().catch(() => {}).finally(() => app.quit());
});

// Any web contents created anywhere (e.g. devtools) also can't open windows or navigate out.
app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
});
