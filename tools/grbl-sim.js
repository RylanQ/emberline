// A pretend GRBL 1.1 laser on a TCP port, for trying Emberline without the real machine.
// Run:  node tools/grbl-sim.js [port] [speedup]
// Then connect Emberline over Wi-Fi to 127.0.0.1 and that port (default 2323).
// Tests import startSim() instead.

import net from 'node:net';
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const RX = 128, PLANNER = 15;

// mode: 'off' | 'h' | 'v' pretends AlgoOS is in XY, ARR Horizontal or ARR Vertical (roller on Y / X).
export function startSim({ port = 2323, speedup = 20, mode = process.env.SIM_MODE || 'off', log = process.env.SIM_LOG || '', quiet = false } = {}) {
const MODE = mode, LOG = log, SPEEDUP = speedup;
const settings = { 0: 10, 1: 25, 2: 0, 3: 0, 4: 0, 5: 0, 6: 0, 10: 1, 11: 0.010, 12: 0.002, 13: 0, 20: 0, 21: 0, 22: 1, 23: 3, 24: 25, 25: 1000, 26: 250, 27: 1, 30: 1000, 31: 0, 32: 1, 100: 100, 101: 100, 102: 100, 110: 6000, 111: 6000, 112: 1000, 120: 1000, 121: 1000, 122: 100, 130: 100, 131: 100, 132: 10 };

if (MODE === 'h') Object.assign(settings, { 101: 80, 22: 0, 20: 0 });
if (MODE === 'v') Object.assign(settings, { 100: 80, 22: 0, 20: 0 });

const socks = new Set();
const server = net.createServer((sock) => {
  socks.add(sock); sock.on('close', () => socks.delete(sock));
  let pos = [0, 0], feed = 1000, s = 0, laser = 'M5', absolute = true, off = [0, 0];
  let state = 'Idle', hold = !!process.env.START_HOLD, alarm = false, rx = '';
  const planner = []; let busy = false;
  const out = (t) => sock.write(t + '\r\n');
  const hello = () => out("Grbl 1.1h ['$' for help]");
  setTimeout(hello, 100);

  // The move in progress can be interrupted (feed hold / reset) part-way, like a real machine.
  let cur = null;
  const here = () => {
    if (!cur) return pos;
    const k = Math.min(1, (Date.now() - cur.t0) / cur.ms);
    return [cur.from[0] + (cur.mv.x - cur.from[0]) * k, cur.from[1] + (cur.mv.y - cur.from[1]) * k];
  };
  const interrupt = (requeue) => {
    if (!cur) return;
    pos = here(); clearTimeout(cur.timer);
    if (requeue) planner.unshift(cur.mv);
    cur = null; busy = false;
  };
  const run = () => {
    if (busy || hold || !planner.length) { if (!planner.length && !busy && !hold && !alarm) state = 'Idle'; return; }
    busy = true; state = 'Run';
    const mv = planner.shift();
    const d = Math.hypot(mv.x - pos[0], mv.y - pos[1]);
    const ms = Math.max(1, d / ((mv.rapid ? 6000 : mv.f) / 60) * 1000 / SPEEDUP);
    cur = { mv, from: [...pos], t0: Date.now(), ms };
    cur.timer = setTimeout(() => { pos = [mv.x, mv.y]; cur = null; busy = false; run(); pump(); }, ms);
  };

  const exec = (line) => {
    const u = line.toUpperCase().replace(/\s+/g, '');
    if (u === '$$') { for (const [k, v] of Object.entries(settings)) out(`$${k}=${v}`); return 'ok'; }
    if (u === '$I') { out('[VER:1.1h.20190825:Pixi-Sim]'); out('[OPT:VZL,35,254]'); return 'ok'; }
    if (u === '$X') { alarm = false; state = 'Idle'; out('[MSG:Caution: Unlocked]'); return 'ok'; }
    if (u === '$H') { planner.push({ x: 0, y: 0, rapid: true }); run(); return 'ok'; }
    if (/^\$\d+=/.test(u)) { const [k, v] = u.slice(1).split('='); settings[k] = Number(v); return 'ok'; }
    if (u.startsWith('$J=')) { const g = u.slice(3); const dx = +(g.match(/X(-?[\d.]+)/)?.[1] || 0), dy = +(g.match(/Y(-?[\d.]+)/)?.[1] || 0); planner.push({ x: pos[0] + dx, y: pos[1] + dy, f: +(g.match(/F([\d.]+)/)?.[1] || 1000) }); run(); return 'ok'; }
    if (alarm) return 'error:9';
    if (/^\$/.test(u)) return 'ok';
    if (LOG) fs.appendFileSync(LOG, line + '\n');
    let target = null, rapid = false, g92 = false, g53 = /(^|[^\d.])G53(?![\d.])/.test(u);
    for (const [, c, v] of u.matchAll(/([A-Z])(-?[\d.]+)/g)) {
      const n = Number(v);
      if (c === 'G') { if (n === 0) rapid = true; if (n === 1) rapid = false; if (n === 90) absolute = true; if (n === 91) absolute = false; if (n === 92) g92 = true; if (n === 92.1) off = [0, 0]; }
      else if (c === 'P') { /* dwell time */ }
      else if (c === 'M') laser = `M${n}`;
      else if (c === 'F') feed = n;
      else if (c === 'S') s = n;
      else if (c === 'X' || c === 'Y') {
        target = target || [...pos];
        const i = c === 'X' ? 0 : 1;
        target[i] = g92 ? n : g53 ? n : absolute ? n + off[i] : pos[i] + n;
      } else if (!'NZ'.includes(c)) return 'error:20';
    }
    if (target && g92) { off = [pos[0] - target[0], pos[1] - target[1]]; target = null; }
    if (target) {
      const free = MODE === 'h' ? [false, true] : MODE === 'v' ? [true, false] : [false, false];
      if (!free[0] && (target[0] < -0.01 || target[0] > 100.01) || !free[1] && (target[1] < -0.01 || target[1] > 100.01)) { alarm = true; state = 'Alarm'; out('ALARM:2'); return null; }
      if (false && target[0] < -0.01 || target[1] < -0.01 || target[0] > 100.01 || target[1] > 100.01) { alarm = true; state = 'Alarm'; out('ALARM:2'); return null; }
      planner.push({ x: target[0], y: target[1], f: feed, rapid }); run();
    }
    return 'ok';
  };

  let lineQueue = [];
  const pump = () => {
    while (lineQueue.length && planner.length < PLANNER) {
      const r = exec(lineQueue.shift());
      if (r) out(r);
    }
  };

  sock.on('data', (buf) => {
    for (const ch of buf.toString('latin1')) {
      if (ch === '?') { const p = here(); out(`<${hold ? 'Hold:0' : state}|MPos:${p[0].toFixed(3)},${p[1].toFixed(3)},0.000|FS:${busy ? feed : 0},${laser === 'M5' ? 0 : s}|WCO:${off[0].toFixed(3)},${off[1].toFixed(3)},0.000>`); continue; }
      if (ch === '!') { hold = true; state = 'Hold:0'; interrupt(true); continue; }
      if (ch === '~') { if (process.env.IGNORE_RESUMES > 0) { process.env.IGNORE_RESUMES--; continue; } hold = false; run(); continue; }
      if (ch === '\x18') {
        const moving = busy && !hold; interrupt(false); planner.length = 0; lineQueue = []; hold = false; busy = false; rx = '';
        if (moving) { alarm = true; state = 'Alarm'; } else state = alarm ? 'Alarm' : 'Idle';
        setTimeout(() => { hello(); if (moving) out('[MSG:Reset to continue]'); }, 50); continue; }
      if (ch === '\x85') { planner.length = 0; continue; }
      if (ch === '\n') { const l = rx.trim(); rx = ''; if (l) { lineQueue.push(l); pump(); } else out('ok'); continue; }
      if (ch !== '\r') rx += ch;
      if (rx.length > RX) { out('error:11'); rx = ''; }
    }
  });
  sock.on('error', () => {});
});
return new Promise((resolve) => server.listen(port, '127.0.0.1', () => {
  const p = server.address().port;
  if (!quiet) console.log(`Simulated GRBL laser (${MODE}) listening on 127.0.0.1:${p} (speed ×${SPEEDUP})`);
  resolve({ port: p, close: () => new Promise((r) => { server.close(() => r()); for (const s of socks) s.destroy(); }) });
}));
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  startSim({ port: process.argv[2] !== undefined ? Number(process.argv[2]) : 2323, speedup: Number(process.argv[3]) || 20 });
}
