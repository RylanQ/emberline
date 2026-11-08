#!/usr/bin/env node
// Run Emberline in your web browser instead of the desktop window (useful for development).
//   node server/cli.js [--open] [--port 8765]
// Environment: EMBERLINE_PORT, EMBERLINE_DATA.

import { execFile } from 'node:child_process';
import { startServer, VERSION } from './server.js';
import { defaultDataDir, migrateLegacyData } from './paths.js';

const args = process.argv.slice(2);
const argPort = args.includes('--port') ? Number(args[args.indexOf('--port') + 1]) : NaN;
const PORT = Number.isFinite(argPort) ? argPort : Number(process.env.EMBERLINE_PORT) || 8765;
const DATA = process.env.EMBERLINE_DATA || defaultDataDir();
process.title = 'Emberline';

const run = (cmd, a) => execFile(cmd, a, () => {});
function open(target) {
  if (process.platform === 'darwin') run('open', [target]);
  else if (process.platform === 'win32') run('explorer.exe', [target]);
  else run('xdg-open', [target]);
}

function chooseFolder() {
  return new Promise((resolve, reject) => {
    if (process.platform === 'darwin') {
      const script = 'POSIX path of (choose folder with prompt "Choose the folder that holds your laser designs")';
      execFile('osascript', ['-e', 'tell application "System Events" to activate', '-e', script], { timeout: 300000 }, (err, stdout) => {
        if (err) return reject(new Error(/-128/.test(String(err.message)) ? 'cancelled' : err.message));
        resolve(stdout.trim().replace(/\/$/, ''));
      });
    } else if (process.platform === 'win32') {
      const ps = [
        'Add-Type -AssemblyName System.Windows.Forms',
        '$owner = New-Object System.Windows.Forms.Form -Property @{TopMost=$true; ShowInTaskbar=$false; WindowState="Minimized"}',
        '$f = New-Object System.Windows.Forms.FolderBrowserDialog',
        "$f.Description = 'Choose the folder that holds your laser designs'",
        '$f.ShowNewFolderButton = $false',
        "if ($f.ShowDialog($owner) -eq 'OK') { [Console]::OutputEncoding = [Text.Encoding]::UTF8; Write-Output $f.SelectedPath } else { Write-Output '::cancel::' }",
      ].join('; ');
      execFile('powershell.exe', ['-NoProfile', '-STA', '-NonInteractive', '-Command', ps], { timeout: 300000, windowsHide: true }, (err, stdout) => {
        if (err) return reject(new Error(err.message));
        const out = stdout.trim();
        if (!out || out === '::cancel::') return reject(new Error('cancelled'));
        resolve(out);
      });
    } else reject(new Error('The folder picker isn’t available here. Paste the folder path instead.'));
  });
}

if (!process.env.EMBERLINE_DATA) {
  const from = migrateLegacyData(DATA);
  if (from) console.log(`  Copied your settings from ${from}`);
}

try {
  const srv = await startServer({ port: PORT, dataDir: DATA, chooseFolder, revealFolder: open, openExternal: open, log: console.error });
  console.log(`\n  Emberline ${VERSION} is running at ${srv.url}`);
  console.log(`  Data folder: ${DATA}`);
  console.log('  Leave this window open while you use the app. Press Ctrl+C to quit.\n');
  if (args.includes('--open')) open(srv.url);
  let closing = false;
  const shutdown = async () => { if (closing) return; closing = true; await srv.close().catch(() => {}); process.exit(0); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
} catch (e) {
  if (e.code !== 'EADDRINUSE') { console.error(e); process.exit(1); }
  // Usually Emberline itself is already running. Check which version.
  try {
    const info = await (await fetch(`http://127.0.0.1:${PORT}/api/info`)).json();
    if (info.version && info.version !== VERSION) {
      console.log(`\n  An older Emberline (version ${info.version}) is still running. Quit it, then start this one again.\n`);
      process.exit(1);
    }
    console.log(`Emberline is already running at http://127.0.0.1:${PORT}`);
    if (args.includes('--open')) open(`http://127.0.0.1:${PORT}`);
  } catch {
    console.log(`\n  Port ${PORT} is being used by another program. Try: node server/cli.js --port 8766\n`);
    process.exit(1);
  }
}
