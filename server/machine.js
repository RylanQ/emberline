// Emberline — link to a GRBL laser over Wi-Fi (Telnet/TCP) or USB serial.
// No third-party dependencies: uses Node's built-in net, fs and tty modules.

import net from 'node:net';
import fs from 'node:fs';
import tty from 'node:tty';
import { execFile } from 'node:child_process';
import { EventEmitter } from 'node:events';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const RT = { status: '?', hold: '!', resume: '~', reset: '\x18', jogCancel: '\x85' };

// ---------- transports ----------

class TcpTransport extends EventEmitter {
  constructor(host, port) { super(); this.host = host; this.port = port; this.iac = 0; this.sb = false; }
  open() {
    return new Promise((resolve, reject) => {
      const s = net.connect({ host: this.host, port: this.port });
      const timer = setTimeout(() => { s.destroy(); reject(new Error(`No answer from ${this.host}:${this.port} after 6 s. Check the IP address, that the Pixi is on the same Wi-Fi, and that AlgoOS is set to Telnet.`)); }, 6000);
      s.setNoDelay(true);
      s.once('connect', () => { clearTimeout(timer); this.sock = s; s.setKeepAlive(true, 5000); resolve(); });
      s.once('error', (e) => { clearTimeout(timer); reject(e); });
      s.on('data', (buf) => this.emit('data', this.stripTelnet(buf)));
      s.on('close', () => this.emit('close'));
      s.on('error', (e) => this.emit('error', e));
    });
  }
  // Telnet servers may send option negotiation (IAC ...). Strip it so only GRBL text remains.
  stripTelnet(buf) {
    const out = [];
    for (const b of buf) {
      if (this.iac === 1) { // after IAC
        if (b === 255) { out.push(255); this.iac = 0; }
        else if (b === 250) { this.sb = true; this.iac = 0; }
        else if (b === 240) { this.sb = false; this.iac = 0; }
        else if (b >= 251 && b <= 254) { this.iac = 2; }
        else this.iac = 0;
        continue;
      }
      if (this.iac === 2) { this.iac = 0; continue; } // option byte
      if (b === 255) { this.iac = 1; continue; }
      if (this.sb) continue;
      out.push(b);
    }
    return Buffer.from(out).toString('latin1');
  }
  write(str) { this.sock?.write(Buffer.from(str, 'latin1')); }
  close() { this.sock?.destroy(); this.sock = null; }
}

// Windows COM ports: configured with the built-in `mode` command, then read by polling.
class WinSerialTransport extends EventEmitter {
  constructor(name, baud) { super(); this.name = name.replace(/^\\\\\.\\/, ''); this.baud = baud || 115200; }
  async open() {
    await new Promise((resolve) => execFile('mode.com', [`${this.name}:`, `BAUD=${this.baud}`, 'PARITY=n', 'DATA=8', 'STOP=1', 'TO=off', 'DTR=on', 'RTS=on'], { windowsHide: true }, () => resolve()));
    this.fd = fs.openSync(`\\\\.\\${this.name}`, 'r+');
    this.buf = Buffer.alloc(4096);
    this.reading = true;
    const loop = () => {
      if (this.fd == null) return;
      fs.read(this.fd, this.buf, 0, this.buf.length, null, (err, n) => {
        if (this.fd == null) return;
        if (err) { this.emit('error', err); return; }
        if (n > 0) this.emit('data', this.buf.toString('latin1', 0, n));
        setTimeout(loop, n > 0 ? 0 : 8);
      });
    };
    loop();
  }
  write(str) { if (this.fd != null) fs.write(this.fd, Buffer.from(str, 'latin1'), (err) => { if (err) this.emit('error', err); }); }
  close() { const fd = this.fd; this.fd = null; if (fd != null) setTimeout(() => { try { fs.closeSync(fd); } catch {} }, 100); }
}

class SerialTransport extends EventEmitter {
  constructor(path, baud) { super(); this.path = path; this.baud = baud || 115200; }
  async open() {
    const flag = process.platform === 'darwin' ? '-f' : '-F';
    // Configure the port: raw mode, no echo, correct speed. (USB-CDC devices mostly ignore baud.)
    await new Promise((resolve) => execFile('stty', [flag, this.path, String(this.baud), 'raw', '-echo', '-echoe', '-echok', '-hupcl', 'clocal', 'cs8', '-cstopb', '-parenb'], () => resolve()));
    const fd = fs.openSync(this.path, fs.constants.O_RDWR | fs.constants.O_NOCTTY | (fs.constants.O_NONBLOCK || 0));
    this.fd = fd;
    let rs;
    try { rs = new tty.ReadStream(fd); } catch { rs = fs.createReadStream(null, { fd, autoClose: false }); }
    this.rs = rs;
    rs.on('data', (b) => this.emit('data', Buffer.isBuffer(b) ? b.toString('latin1') : String(b)));
    rs.on('error', (e) => { if (this.fd != null) this.emit('error', e); });
    rs.on('close', () => this.emit('close'));
  }
  write(str) {
    if (this.fd == null) return;
    const buf = Buffer.from(str, 'latin1');
    const tryWrite = (off) => {
      fs.write(this.fd, buf, off, buf.length - off, null, (err, n) => {
        if (err) { if (err.code === 'EAGAIN') return setTimeout(() => tryWrite(off), 2); return this.emit('error', err); }
        if (off + n < buf.length) tryWrite(off + n);
      });
    };
    tryWrite(0);
  }
  close() {
    const fd = this.fd; this.fd = null;
    try { this.rs?.destroy(); } catch {}
    if (fd != null) setTimeout(() => { try { fs.closeSync(fd); } catch {} }, 50);
  }
}

export async function listSerialPorts() {
  if (process.platform === 'win32') {
    return new Promise((resolve) => execFile('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', '[System.IO.Ports.SerialPort]::GetPortNames() | Sort-Object -Unique'], { windowsHide: true, timeout: 10000 }, (err, out) => {
      resolve(err ? [] : String(out).split(/\r?\n/).map((x) => x.trim()).filter((x) => /^COM\d+$/i.test(x)));
    }));
  }
  let names = [];
  try { names = fs.readdirSync('/dev'); } catch { return []; }
  const pick = process.platform === 'darwin'
    ? names.filter((n) => n.startsWith('cu.') && !/Bluetooth|debug-console|wlan/i.test(n))
    : names.filter((n) => /^tty(ACM|USB)\d+/.test(n));
  return pick.map((n) => `/dev/${n}`);
}

// ---------- GRBL protocol ----------

function cleanLine(raw) {
  let l = raw.replace(/\(.*?\)/g, '');
  const sc = l.indexOf(';');
  if (sc >= 0) l = l.slice(0, sc);
  return l.trim();
}

export class Machine extends EventEmitter {
  constructor() {
    super();
    this.t = null;
    this.rx = '';
    this.bufSize = 127;
    this.queue = [];       // { line, job:boolean }
    this.inFlight = [];    // { len, line, job }
    this.job = null;       // { total, sent, done, startedAt, errors: [] }
    this.status = { connected: false, state: 'Disconnected', wpos: [0, 0, 0], mpos: [0, 0, 0], wco: [0, 0, 0], feed: 0, spindle: 0 };
    this.grbl = { version: '', settings: {}, info: [] };
    this.collect = null;   // capture lines for identify
    this.pollTimer = null;
    this.paused = false;
  }

  snapshot() {
    return {
      status: this.status,
      grbl: this.grbl,
      link: this.link || null,
      job: this.job ? { total: this.job.total, sent: this.job.sent, done: this.job.done, startedAt: this.job.startedAt, errors: this.job.errors.slice(-5), name: this.job.name } : null,
      paused: this.paused,
      pointer: !!this.pointerOn,
    };
  }

  push() { this.emit('state', this.snapshot()); }
  log(dir, text) { this.emit('log', { dir, text, t: Date.now() }); }

  async connect(opts) {
    if (this.t) await this.disconnect();
    const t = opts.type === 'serial'
      ? (process.platform === 'win32' ? new WinSerialTransport(opts.path, opts.baud) : new SerialTransport(opts.path, opts.baud))
      : new TcpTransport(opts.host, Number(opts.port) || 23);
    this.bufSize = Number(opts.bufferSize) || 127;
    await t.open();
    this.t = t;
    this.link = opts.type === 'serial' ? { type: 'serial', path: opts.path } : { type: 'tcp', host: opts.host, port: Number(opts.port) || 23 };
    this.rx = ''; this.queue = []; this.inFlight = []; this.job = null; this.paused = false;
    t.on('data', (d) => this.onData(d));
    t.on('close', () => this.onClosed('Connection closed'));
    t.on('error', (e) => { this.log('err', e.message); this.onClosed(e.message); });
    this.status = { ...this.status, connected: true, state: 'Connecting' };
    this.log('info', `Connected to ${opts.type === 'serial' ? opts.path : `${opts.host}:${this.link.port}`}`);
    this.push();
    // Wake GRBL and ask for status; some boards need a newline first.
    t.write('\n');
    setTimeout(() => this.realtime('status'), 300);
    this.pollTimer = setInterval(() => this.realtime('status'), 300);
  }

  onClosed(reason) {
    if (!this.t) return;
    clearTimeout(this.pointerTimer); this.pointerOn = false;
    clearInterval(this.pollTimer);
    this.t = null; this.link = null;
    const wasJob = this.job && this.job.done < this.job.total;
    this.queue = []; this.inFlight = [];
    if (wasJob) { this.job.errors.push(`Connection lost during job: ${reason}`); this.emit('jobEnd', { ok: false, reason: 'Connection lost', name: this.job.name }); }
    this.job = null;
    this.status = { ...this.status, connected: false, state: 'Disconnected' };
    this.log('info', `Disconnected (${reason})`);
    this.push();
  }

  // If the laser might be running (a job, or the aiming dot), stop it before letting go.
  async disconnect() {
    if (!this.t) return;
    const t = this.t;
    if (this.job || this.pointerOn) { t.write(RT.hold); await sleep(300); t.write(RT.reset); await sleep(150); }
    this.onClosed('by user');
    t.close();
  }

  realtime(name) {
    if (!this.t) return;
    const ch = RT[name];
    if (!ch) return;
    this.t.write(ch);
    if (name !== 'status') this.log('out', `[${name}]`);
  }

  onData(d) {
    this.rx += d;
    let idx;
    while ((idx = this.rx.search(/\r?\n/)) >= 0) {
      const line = this.rx.slice(0, idx).trim();
      this.rx = this.rx.slice(idx + (this.rx[idx] === '\r' ? 2 : 1));
      if (line) this.onLine(line);
    }
    // Status reports sometimes arrive without newline at the very end of a packet.
    const m = this.rx.match(/^<[^>]*>/);
    if (m) { this.rx = this.rx.slice(m[0].length); this.onLine(m[0]); }
  }

  onLine(line) {
    if (line.startsWith('<')) return this.parseStatus(line);
    if (this.collect) this.collect.push(line);
    if (line === 'ok' || line.startsWith('error')) {
      const done = this.inFlight.shift();
      if (line.startsWith('error')) {
        this.log('err', `${line}${done ? ` ← ${done.line}` : ''}`);
        if (done?.job && this.job) {
          this.job.errors.push(`${line} on: ${done.line}`);
          // Stop on error rather than burning something unexpected.
          this.abortJob(`GRBL reported ${line} on line "${done.line}". Job stopped for safety.`).catch(() => {});
        }
      } else if (!done?.job) this.log('in', 'ok');
      if (done?.job && this.job) {
        this.job.done++;
        if (this.job.done >= this.job.total) { this.job.allAcked = Date.now(); this.realtime('status'); }
        else if (this.job.done % 25 === 0) this.push();
      }
      this.pump();
      return;
    }
    if (/^ALARM/.test(line)) {
      this.log('err', line);
      if (this.job) this.abortJob(`Machine alarm (${line}). Job stopped.`, { alarm: true }).catch(() => {});
      return;
    }
    if (/^Grbl|^GrblHAL/i.test(line)) {
      this.grbl.version = line;
      if (this.pointerOn) { clearTimeout(this.pointerTimer); this.pointerOn = false; } // a restart turns the laser off
      this.bannerSeen = true;
      this.emit('banner');
      this.inFlight = []; // reset clears GRBL's buffer
      this.log('in', line);
      // The laser restarted by itself in the middle of a job (power blip, firmware reset):
      // the rest of the job can't continue, so end it rather than wait forever.
      if (this.job && !this.halting) {
        const job = this.job; this.job = null; this.queue = []; this.paused = false;
        this.log('err', 'The laser restarted during the job, so the job was stopped.');
        this.emit('jobEnd', { ok: false, reason: 'The laser restarted', name: job.name });
        this.push();
      }
      this.pump();
      return;
    }
    if (/^\$\d+=/.test(line)) {
      const [k, v] = line.slice(1).split('=');
      this.grbl.settings[k] = v;
    }
    this.log('in', line);
  }

  parseStatus(s) {
    const body = s.slice(1, -1).split('|');
    const st = { ...this.status };
    st.state = body[0];
    for (const part of body.slice(1)) {
      const [k, v] = part.split(':');
      if (!v) continue;
      const nums = v.split(',').map(Number);
      if (k === 'MPos') { st.mpos = nums; st.wpos = nums.map((n, i) => n - (st.wco[i] || 0)); }
      else if (k === 'WPos') { st.wpos = nums; st.mpos = nums.map((n, i) => n + (st.wco[i] || 0)); }
      else if (k === 'WCO') { st.wco = nums; st.wpos = st.mpos.map((n, i) => n - (nums[i] || 0)); }
      else if (k === 'FS') { st.feed = nums[0]; st.spindle = nums[1]; }
      else if (k === 'F') { st.feed = nums[0]; }
    }
    const changed = st.state !== this.status.state || st.wpos.some((n, i) => Math.abs(n - this.status.wpos[i]) > 0.001);
    const prev = this.status.state;
    this.status = st;
    if (this.job) this.watchJob(prev, st.state);
    if (changed) this.push();
  }

  pump() {
    if (!this.t || this.paused) return;
    let used = this.inFlight.reduce((a, b) => a + b.len, 0);
    while (this.queue.length) {
      const next = this.queue[0];
      const len = next.line.length + 1;
      if (used + len > this.bufSize && this.inFlight.length) break;
      this.queue.shift();
      this.t.write(next.line + '\n');
      this.inFlight.push({ len, line: next.line, job: next.job });
      used += len;
      if (next.job && this.job) this.job.sent++;
      else this.log('out', next.line);
    }
  }

  send(line) {
    if (!this.t) throw new Error('Not connected');
    const l = cleanLine(line);
    if (!l) return;
    if (this.job && l !== '$X') throw new Error('A job is running. Stop it first.');
    this.queue.push({ line: l, job: false });
    this.pump();
  }

  async identify() {
    if (!this.t) throw new Error('Not connected');
    if (this.job) throw new Error('A job is running.');
    this.collect = [];
    this.grbl.settings = {};
    this.send('$I');
    this.send('$$');
    const t0 = Date.now();
    await new Promise((r) => {
      const check = () => {
        const oks = this.collect.filter((l) => l === 'ok' || l.startsWith('error')).length;
        if (oks >= 2 || Date.now() - t0 > 4000) return r();
        setTimeout(check, 100);
      };
      check();
    });
    this.grbl.info = this.collect.filter((l) => l.startsWith('['));
    this.collect = null;
    this.push();
    return this.grbl;
  }

  // opts.returnTo: if the job is stopped part-way (or opts.returnOnFinish and it finishes),
  // drive back to where the head was when it started. Used for frames and rotary jobs, where
  // that spot is the start point for the next job.
  startJob(gcode, name, opts = {}) {
    if (!this.t) throw new Error('Not connected');
    if (this.job) throw new Error('A job is already running');
    if (this.halting) throw new Error('Still stopping the last job. Try again in a moment.');
    if (/^(Run|Jog|Home)/i.test(this.status.state)) throw new Error('Wait for the head to stop moving, then try again.');
    if (/Alarm/i.test(this.status.state)) throw new Error('Machine is in Alarm state. Unlock or home it first.');
    if (/^Door:[12]/i.test(this.status.state)) throw new Error('The lid is open. Close it, then press Start again.');
    const lines = gcode.split(/\r?\n/).map(cleanLine).filter(Boolean);
    if (!lines.length) throw new Error('Nothing to send');
    clearTimeout(this.pointerTimer); this.pointerOn = false;
    const mp = this.status.mpos || [0, 0, 0];
    this.job = {
      total: lines.length, sent: 0, done: 0, startedAt: Date.now(), errors: [], name: name || 'Job', heldMs: 0, lastTick: Date.now(), sawRun: false, autoResumes: 0, lastResume: Date.now(),
      returnTo: opts.returnTo ? { x: mp[0], y: mp[1], feed: Number(opts.returnFeed) || 1500 } : null, returnOnFinish: !!opts.returnOnFinish,
    };
    this.paused = false;
    // Opening and closing the lid leaves GRBL in a held state ("Door:0" or "Hold"), where it
    // accepts commands but won't move until it gets a cycle-start. The user has just confirmed
    // the lid is closed, so release any hold first. On an idle machine this does nothing.
    this.t.write(RT.resume);
    for (const l of lines) this.queue.push({ line: l, job: true });
    this.log('info', `Job started: ${lines.length} lines (was ${this.status.state})`);
    this.push();
    this.pump();

  }

  // Called on every status report while a job is active.
  watchJob(prev, state) {
    const j = this.job, now = Date.now();
    // Time spent held (paused by you, or waiting on the lid) doesn't count towards job time.
    if (/^(Hold|Door)/i.test(prev || '')) j.heldMs += now - j.lastTick;
    j.lastTick = now;
    if (/^Run/i.test(state)) j.sawRun = true;
    // At the start of a job, the Pixi can sit in a held state after the lid has been opened
    // and closed. Until it has started moving, keep releasing that hold (only when the lid
    // reports closed: Hold:0 / Door:0), unless you pressed Pause yourself.
    if (!j.sawRun && !this.paused && /^(Hold:0|Door:0|Hold$)/i.test(state) && now - j.lastResume > 1200 && j.autoResumes < 8) {
      j.lastResume = now; j.autoResumes++;
      this.t?.write(RT.resume);
      this.log('info', `Machine was waiting (${state}); sent resume`);
    }
    // All lines acknowledged and the machine has come to rest: the job is done.
    if (j.allAcked && /^Idle/i.test(state) && now - j.allAcked > 250) this.finishJob();
  }

  pause() {
    if (!this.t) return;
    this.paused = true;
    this.realtime('hold');
    this.push();
  }

  resume() {
    if (!this.t) return;
    this.paused = false;
    this.realtime('resume');
    this.push();
    this.pump();
  }

  finishJob() {
    const job = this.job;
    const secs = Math.round((Date.now() - job.startedAt - job.heldMs) / 1000);
    this.log('info', `Job finished in ${secs} s${job.heldMs > 1500 ? ` (plus ${Math.round(job.heldMs / 1000)} s paused)` : ''}`);
    this.job = null;
    this.emit('jobEnd', { ok: true, seconds: secs, heldSeconds: Math.round(job.heldMs / 1000), name: job.name });
    this.push();
    if (job.returnTo && job.returnOnFinish) this.returnTo(job.returnTo);
  }

  // Stop without losing position: feed hold, wait until the head has actually stopped, then a
  // soft reset (clears GRBL's buffer and switches the laser off). Resetting while still moving
  // makes GRBL forget where it is (ALARM:3), which is what used to spoil the start point.
  async haltSafely() {
    if (!this.t) return;
    this.halting = true;
    try {
      this.t.write(RT.hold);
      const t0 = Date.now();
      while (this.t && Date.now() - t0 < 3000) {
        await sleep(60); this.realtime('status'); await sleep(60);
        if (/^(Hold:0|Idle|Door|Alarm|Check)/i.test(this.status.state)) break;
      }
      if (!this.t) return;
      this.bannerSeen = false;
      this.queue = []; this.inFlight = [];
      this.t.write(RT.reset);
      const t1 = Date.now();
      while (this.t && !this.bannerSeen && Date.now() - t1 < 2500) await sleep(80);
      await sleep(120); this.realtime('status'); await sleep(200);
    } finally { this.halting = false; }
  }

  returnTo(p) {
    if (!this.t) return;
    if (/Alarm/i.test(this.status.state)) {
      this.log('err', 'The machine lost its position while stopping, so it can’t go back to the start point. Re-aim the laser before the next job.');
      return;
    }
    const f = Math.max(50, Math.round(p.feed));
    for (const l of ['G90', `G53 G1 X${p.x.toFixed(3)} Y${p.y.toFixed(3)} F${f}`, 'G92.1']) this.queue.push({ line: l, job: false });
    this.log('info', 'Moving back to where the job started');
    this.pump();
  }

  // opts.alarm: the machine stopped itself with an alarm, so it can't be driven back to the start.
  async abortJob(reason, opts = {}) {
    const job = this.job;
    this.job = null; this.queue = []; this.paused = false;
    this.log('err', reason);
    const canReturn = !!job?.returnTo && !opts.alarm;
    if (job) this.emit('jobEnd', { ok: false, reason, name: job.name, returning: canReturn });
    this.push();
    if (!this.t) return;
    await this.haltSafely();
    if (canReturn) this.returnTo(job.returnTo);
    else if (job?.returnTo) this.log('err', 'The machine is in an alarm state, so the head was not moved back to the start point. Press Unlock, then re-aim the laser before the next job.');
  }

  async stop() {
    clearTimeout(this.pointerTimer); this.pointerOn = false;
    if (this.job) return this.abortJob('Stopped by user');
    this.queue = []; this.paused = false;
    this.log('info', 'Stop sent');
    this.push();
    await this.haltSafely();
  }

  // Laser dot for aiming: the laser at a very low power while the head is still.
  // Capped at 3% here so nothing can ask for more, and it switches itself off after 2 minutes.
  pointer(on, pct = 1) {
    if (!this.t) throw new Error('Not connected');
    clearTimeout(this.pointerTimer);
    if (!on) {
      if (this.pointerOn) { this.queue.push({ line: 'M5 S0', job: false }); this.pump(); }
      this.pointerOn = false; this.push(); return;
    }
    if (this.job) throw new Error('A job is running.');
    if (/Alarm/i.test(this.status.state)) throw new Error('Machine is in Alarm state. Unlock it first.');
    const smax = Number(this.grbl.settings['30']) || 1000;
    const S = Math.max(1, Math.round(Math.min(3, Math.max(0.1, Number(pct) || 1)) / 100 * smax));
    // In laser mode the beam only stays on in a feed-move mode (G1), so set that first.
    for (const l of ['G90', 'G1 F1000', `M3 S${S}`]) this.queue.push({ line: l, job: false });
    this.pump();
    this.pointerOn = true;
    this.pointerTimer = setTimeout(() => { if (this.pointerOn) { this.log('info', 'Laser dot switched off after 2 minutes'); this.pointer(false); } }, 120000);
    this.push();
  }

  jog({ dx = 0, dy = 0, feed = 1500 }) {
    if (this.job) throw new Error('A job is running');
    const parts = [];
    if (dx) parts.push(`X${(+dx).toFixed(3)}`);
    if (dy) parts.push(`Y${(+dy).toFixed(3)}`);
    if (!parts.length) return;
    this.send(`$J=G91 G21 ${parts.join(' ')} F${Math.round(feed)}`);
  }
}
