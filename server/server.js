// Emberline's local server.
// - Listens on 127.0.0.1 only, so other devices on your network can't reach it.
// - Reads (never writes or deletes) files in the design folder you choose.
// - Stores its own data in your user folder.
// - Talks to the laser over Wi-Fi (Telnet) or USB. No other network access.
//
// startServer() is used by both the desktop app (electron/main.js) and the
// browser version (server/cli.js).

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Machine, listSerialPorts } from './machine.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PUBLIC_DIR = path.resolve(HERE, '..', 'public');
export const VERSION = JSON.parse(fs.readFileSync(path.resolve(HERE, '..', 'package.json'), 'utf8')).version;
export const TOKEN_HEADER = 'x-emberline-token';

const EXTS = ['.svg', '.pdf', '.ai', '.dxf', '.png', '.jpg', '.jpeg', '.bmp', '.webp', '.gif', '.eps'];
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png',
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.bmp': 'image/bmp',
  '.pdf': 'application/pdf', '.ai': 'application/pdf', '.dxf': 'text/plain; charset=utf-8', '.eps': 'application/postscript',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.ttf': 'font/ttf', '.otf': 'font/otf', '.md': 'text/plain; charset=utf-8',
};
// The app's own pages may only load code from itself. pdf.js needs blob: workers.
const APP_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; worker-src 'self' blob:; connect-src 'self' data: blob:; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
// Design files are shown as images/data only, never run.
const FILE_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; sandbox";

class HttpError extends Error { constructor(code, msg) { super(msg); this.code = code; } }

function send(res, code, body, type = 'application/json') {
  const data = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body);
  res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' });
  res.end(data);
}
const ok = (res, body = { ok: true }) => send(res, 200, body);
const fail = (res, code, msg) => send(res, code, { error: msg });

async function readBody(req, limit = 60 * 1024 * 1024) {
  const chunks = []; let n = 0;
  for await (const c of req) { n += c.length; if (n > limit) throw new HttpError(413, 'Request too large'); chunks.push(c); }
  const s = Buffer.concat(chunks).toString('utf8');
  if (!s) return {};
  try { return JSON.parse(s); } catch { throw new HttpError(400, 'Bad request body'); }
}

// Resolve rel inside root, following symlinks, and refuse anything that ends up outside it.
export async function safeResolve(root, rel) {
  if (!root || typeof rel !== 'string' || !rel || rel.includes('\0')) return null;
  let realRoot, real;
  try { realRoot = await fsp.realpath(root); } catch { return null; }
  const abs = path.resolve(realRoot, rel);
  try { real = await fsp.realpath(abs); } catch { return null; }
  const inside = (p) => p === realRoot || p.startsWith(realRoot.endsWith(path.sep) ? realRoot : realRoot + path.sep);
  return inside(abs) && inside(real) ? real : null;
}

export async function scanLibrary(root) {
  const files = [];
  const walk = async (dir, depth) => {
    if (depth > 12 || files.length > 50000) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      if (e.name.startsWith('.') || e.name === 'node_modules' || e.name === '__MACOSX' || e.name === '$RECYCLE.BIN') continue;
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) await walk(abs, depth + 1);
      else if (e.isFile()) {
        const ext = path.extname(e.name).toLowerCase();
        if (!EXTS.includes(ext)) continue;
        let st; try { st = await fsp.stat(abs); } catch { continue; }
        const rel = path.relative(root, abs);
        files.push({ rel: rel.split(path.sep).join('/'), name: e.name, ext: ext.slice(1), folder: path.dirname(rel).split(path.sep).join('/').replace(/^\.$/, ''), size: st.size, mtime: Math.round(st.mtimeMs) });
      }
    }
  };
  await walk(root, 0);
  files.sort((a, b) => a.rel.localeCompare(b.rel, undefined, { numeric: true, sensitivity: 'base' }));
  return files;
}

/**
 * Start the local server.
 * @param {object} o
 * @param {number} [o.port=0]          0 picks a free port.
 * @param {string} o.dataDir           where settings etc. are stored.
 * @param {string} [o.token]           if set, every request must carry it in the X-Emberline-Token header.
 * @param {Function} [o.chooseFolder]  async () => path; shows a native folder picker.
 * @param {Function} [o.revealFolder]  (dir) => void; shows a folder in Finder/Explorer.
 * @param {Function} [o.openExternal]  (url) => void; opens a web page in the default browser.
 */
export async function startServer({ port = 0, host = '127.0.0.1', dataDir, publicDir = PUBLIC_DIR, version = VERSION, token = null, chooseFolder, revealFolder, openExternal, log = () => {} } = {}) {
  if (!dataDir) throw new Error('dataDir is required');
  const DATA = dataDir;
  fs.mkdirSync(path.join(DATA, 'thumbs'), { recursive: true });
  let PORT = port;

  const storePath = (n) => /^[a-z0-9-]{1,40}$/.test(n) ? path.join(DATA, `${n}.json`) : null;
  async function loadStore(name, fallback) {
    const p = storePath(name); if (!p) return fallback;
    try { return JSON.parse(await fsp.readFile(p, 'utf8')); } catch { return fallback; }
  }
  // Write to a temp file then rename, so a crash never leaves half a settings file.
  const writing = new Map();
  async function saveStore(name, value) {
    const p = storePath(name); if (!p) throw new HttpError(400, 'Bad store name');
    const prev = writing.get(p) || Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const tmp = `${p}.${process.pid}.tmp`;
      await fsp.writeFile(tmp, JSON.stringify(value, null, 1));
      await fsp.rename(tmp, p);
    });
    writing.set(p, next);
    try { await next; } finally { if (writing.get(p) === next) writing.delete(p); }
  }
  const libraryRoot = async () => (await loadStore('library', {})).root || '';

  // Only accept requests that genuinely come from the app on this computer.
  function trusted(req) {
    const hostH = (req.headers.host || '').toLowerCase();
    if (hostH !== `127.0.0.1:${PORT}` && hostH !== `localhost:${PORT}`) return false;
    const origin = req.headers.origin;
    if (origin && origin !== `http://127.0.0.1:${PORT}` && origin !== `http://localhost:${PORT}`) return false;
    if (token) {
      const got = String(req.headers[TOKEN_HEADER] || '');
      if (got.length !== token.length || !crypto.timingSafeEqual(Buffer.from(got), Buffer.from(token))) return false;
    }
    return true;
  }

  // ---------- machine + live events ----------
  const machine = new Machine();
  const clients = new Set();
  const recentLog = [];
  const broadcast = (event, data) => { const msg = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`; for (const r of clients) r.write(msg); };
  machine.on('state', (s) => broadcast('state', s));
  machine.on('log', (l) => { recentLog.push(l); if (recentLog.length > 300) recentLog.shift(); broadcast('log', l); });
  machine.on('jobEnd', (j) => broadcast('jobEnd', j));
  machine.on('banner', () => broadcast('banner', {}));

  async function machineAction(body) {
    switch (body.action) {
      case 'connect': {
        const s = await loadStore('settings', {});
        await machine.connect({ ...body, bufferSize: body.bufferSize || s.machine?.bufferSize });
        return { ok: true };
      }
      case 'disconnect': await machine.disconnect(); return { ok: true };
      case 'send': machine.send(String(body.line || '')); return { ok: true };
      case 'identify': return { ok: true, grbl: await machine.identify() };
      case 'job': machine.startJob(String(body.gcode || ''), String(body.name || 'Job').slice(0, 120), { returnTo: !!body.returnTo, returnFeed: body.returnFeed, returnOnFinish: !!body.returnOnFinish }); return { ok: true };
      case 'pause': machine.pause(); return { ok: true };
      case 'resume': machine.resume(); return { ok: true };
      case 'stop': machine.stop().catch((e) => log('stop failed', e)); return { ok: true };
      case 'jog': machine.jog(body); return { ok: true };
      case 'jogCancel': machine.realtime('jogCancel'); return { ok: true };
      case 'pointer': machine.pointer(!!body.on, body.power); return { ok: true };
      case 'home': machine.send('$H'); return { ok: true };
      case 'unlock': machine.send('$X'); return { ok: true };
      default: throw new HttpError(400, `Unknown action ${body.action}`);
    }
  }

  async function handleApi(req, res, url) {
    const p = url.pathname, m = req.method;

    if (p === '/api/events' && m === 'GET') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store', Connection: 'keep-alive' });
      res.write(`event: state\ndata: ${JSON.stringify(machine.snapshot())}\n\n`);
      res.write(`event: logs\ndata: ${JSON.stringify(recentLog.slice(-120))}\n\n`);
      clients.add(res);
      const ka = setInterval(() => res.write(': ka\n\n'), 15000);
      req.on('close', () => { clearInterval(ka); clients.delete(res); });
      return;
    }
    if (p === '/api/machine' && m === 'POST') {
      const body = await readBody(req);
      try { return ok(res, await machineAction(body)); } catch (e) { return fail(res, 400, e.message || String(e)); }
    }
    if (p === '/api/serial-ports' && m === 'GET') return ok(res, { ports: await listSerialPorts() });

    const sm = p.match(/^\/api\/store\/([a-z0-9-]+)$/);
    if (sm) {
      if (m === 'GET') return ok(res, { value: await loadStore(sm[1], null) });
      if (m === 'PUT') { const b = await readBody(req); if (b.value === undefined) return fail(res, 400, 'Missing value'); await saveStore(sm[1], b.value); return ok(res); }
    }

    if (p === '/api/library' && m === 'GET') {
      const lib = await loadStore('library', {});
      return ok(res, { root: lib.root || '', files: lib.files || [], scannedAt: lib.scannedAt || 0 });
    }
    if (p === '/api/library/root' && m === 'PUT') {
      const b = await readBody(req);
      const home = process.env.HOME || process.env.USERPROFILE || '~';
      const root = path.resolve(String(b.root || '').trim().replace(/^["']|["']$/g, '').replace(/^~(?=[/\\]|$)/, home));
      let st; try { st = await fsp.stat(root); } catch { return fail(res, 400, `Folder not found: ${root}`); }
      if (!st.isDirectory()) return fail(res, 400, 'That path is not a folder');
      const files = await scanLibrary(root);
      await saveStore('library', { root, files, scannedAt: Date.now() });
      return ok(res, { root, files, scannedAt: Date.now() });
    }
    if (p === '/api/library/scan' && m === 'POST') {
      const root = await libraryRoot();
      if (!root) return fail(res, 400, 'No folder chosen yet');
      const files = await scanLibrary(root);
      await saveStore('library', { root, files, scannedAt: Date.now() });
      return ok(res, { root, files, scannedAt: Date.now() });
    }
    if (p === '/api/library/choose' && m === 'POST') {
      if (!chooseFolder) return fail(res, 400, 'The folder picker isn’t available here. Paste the folder path instead.');
      try { return ok(res, { path: await chooseFolder() }); } catch (e) { return fail(res, 400, e.message); }
    }
    if (p === '/api/library/file' && m === 'GET') {
      const abs = await safeResolve(await libraryRoot(), url.searchParams.get('rel'));
      if (!abs) return fail(res, 404, 'File not found in the design folder');
      try {
        const st = await fsp.stat(abs);
        if (!st.isFile()) return fail(res, 404, 'Not a file');
        res.writeHead(200, { 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'Content-Length': st.size, 'Cache-Control': 'no-store', 'Content-Security-Policy': FILE_CSP, 'X-Content-Type-Options': 'nosniff' });
        fs.createReadStream(abs).on('error', () => res.destroy()).pipe(res);
      } catch { fail(res, 404, 'File not found'); }
      return;
    }
    if (p === '/api/thumb') {
      const key = crypto.createHash('sha1').update(String(url.searchParams.get('key') || '')).digest('hex');
      const tp = path.join(DATA, 'thumbs', `${key}.png`);
      if (m === 'GET') {
        try { return send(res, 200, await fsp.readFile(tp), 'image/png'); } catch { res.writeHead(204); return res.end(); }
      }
      if (m === 'PUT') {
        const b = await readBody(req, 2 * 1024 * 1024);
        const mm = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(b.dataUrl || '');
        if (!mm) return fail(res, 400, 'Bad image');
        await fsp.writeFile(tp, Buffer.from(mm[1], 'base64'));
        return ok(res);
      }
    }
    if (p === '/api/info' && m === 'GET') return ok(res, { app: 'Emberline', platform: process.platform, dataDir: DATA, version, desktop: !!token });
    if (p === '/api/reveal-data' && m === 'POST') { revealFolder?.(DATA); return ok(res, { dataDir: DATA }); }
    if (p === '/api/open-link' && m === 'POST') {
      const b = await readBody(req);
      const u = String(b.url || '');
      if (!/^https:\/\//.test(u)) return fail(res, 400, 'Only https links can be opened');
      openExternal?.(u); return ok(res);
    }
    return fail(res, 404, 'Not found');
  }

  async function serveStatic(req, res, url) {
    let rel;
    try { rel = decodeURIComponent(url.pathname); } catch { return fail(res, 400, 'Bad path'); }
    if (rel === '/') rel = '/index.html';
    const abs = path.resolve(publicDir, '.' + rel);
    if (!abs.startsWith(publicDir + path.sep)) return fail(res, 403, 'Forbidden');
    try {
      const buf = await fsp.readFile(abs);
      const headers = { 'Content-Type': MIME[path.extname(abs).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer' };
      if (abs.endsWith('.html')) Object.assign(headers, { 'Content-Security-Policy': APP_CSP, 'X-Frame-Options': 'DENY' });
      res.writeHead(200, headers);
      res.end(buf);
    } catch { fail(res, 404, 'Not found'); }
  }

  const server = http.createServer(async (req, res) => {
    try {
      if (!trusted(req)) return fail(res, 403, 'Emberline only accepts requests from its own window on this computer.');
      const url = new URL(req.url, `http://${req.headers.host}`);
      if (url.pathname.startsWith('/api/')) return await handleApi(req, res, url);
      if (req.method !== 'GET' && req.method !== 'HEAD') return fail(res, 405, 'Method not allowed');
      return await serveStatic(req, res, url);
    } catch (e) {
      if (!(e instanceof HttpError)) log('request failed', e);
      if (!res.headersSent) fail(res, e instanceof HttpError ? e.code : 500, e.message || String(e));
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.off('error', reject); resolve(); });
  });
  PORT = server.address().port;

  return {
    port: PORT,
    url: `http://127.0.0.1:${PORT}`,
    dataDir: DATA,
    machine,
    // True while the laser could be doing something (a job, or the aiming dot).
    busy: () => !!(machine.job || machine.pointerOn),
    async close() {
      try { if (machine.job || machine.pointerOn) await machine.stop(); } catch { /* ignore */ }
      try { await machine.disconnect(); } catch { /* ignore */ }
      for (const r of clients) r.end();
      await new Promise((r) => { server.close(() => r()); server.closeAllConnections?.(); });
    },
  };
}
