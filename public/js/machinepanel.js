// Machine tab + live connection state (via server-sent events from the companion server).
import { $, api, esc, toast, segmented } from './ui.js';
import { detectMode } from './rotary.js';

export function friendlyState(st) {
  if (!st) return '';
  if (/^Door:0/i.test(st)) return 'Lid closed, waiting';
  if (/^Door/i.test(st)) return 'Lid open';
  if (/^Hold/i.test(st)) return 'Paused';
  if (/^Run/i.test(st)) return 'Running';
  if (/^Jog/i.test(st)) return 'Moving';
  return st;
}

export class MachinePanel {
  constructor(app) {
    this.app = app;
    this.state = { status: { connected: false, state: 'Disconnected', wpos: [0, 0, 0] }, grbl: {}, job: null };
    this.bind();
    this.listen();
  }

  get connected() { return !!this.state.status?.connected; }
  get busy() { return !!this.state.job; }

  bind() {
    const conn = this.app.settings.connection;
    this.setType = segmented($('#connType'), conn.type || 'tcp', (v) => { conn.type = v; this.showType(); this.app.saveSettings(); if (v === 'serial') this.refreshPorts(); });
    this.showType();
    $('#connHost').value = conn.host || '';
    $('#connPort').value = conn.port || 23;
    $('#connHost').onchange = (e) => { conn.host = e.target.value.trim(); this.app.saveSettings(); };
    $('#connPort').onchange = (e) => { conn.port = Number(e.target.value) || 23; this.app.saveSettings(); };
    $('#connSerial').onchange = (e) => { conn.serialPath = e.target.value; this.app.saveSettings(); };
    $('#btnRefreshPorts').onclick = () => this.refreshPorts();
    $('#btnConnect').onclick = () => this.connect();
    $('#btnDisconnect').onclick = () => this.act({ action: 'disconnect' });
    $('#btnIdentify').onclick = () => this.identify();
    $('#btnHome').onclick = () => this.act({ action: 'home' });
    $('#btnUnlock').onclick = () => this.act({ action: 'unlock' });
    $('#connPill').onclick = () => this.app.showTab('machine');
    $('#btnPointer').onclick = () => {
      const on = !this.state.pointer;
      this.act({ action: 'pointer', on, power: this.app.settings.machine.dotPower || 1 }).then(() => { if (on) toast('Laser dot on at low power (switches off by itself after 2 minutes). Don’t look into the beam: watch through the orange lid.', 'warn', 6000); }).catch(() => {});
    };
    $('.jogpad').onclick = (e) => {
      const b = e.target.closest('button[data-jog]'); if (!b) return;
      if (b.dataset.jog === 'origin') {
        return this.act({ action: 'send', line: 'G90 G0 X0 Y0' });
      }
      const [dx, dy] = b.dataset.jog.split(',').map(Number);
      const step = Number($('#jogStep').value), feed = Number($('#jogFeed').value);
      const flipY = this.app.settings.machine.origin === 'rear-left' ? -1 : 1; // ▲ always means "towards the back"
      this.act({ action: 'jog', dx: dx * step, dy: dy * step * flipY, feed });
    };
    $('#consoleForm').onsubmit = (e) => {
      e.preventDefault();
      const v = $('#consoleInput').value.trim(); if (!v) return;
      $('#consoleInput').value = '';
      this.act({ action: 'send', line: v });
    };
    if ((conn.type || 'tcp') === 'serial') this.refreshPorts();
  }

  showType() {
    const t = this.app.settings.connection.type || 'tcp';
    $('#tcpFields').hidden = t !== 'tcp';
    $('#serialFields').hidden = t !== 'serial';
  }

  async refreshPorts() {
    try {
      const { ports } = await api('/api/serial-ports');
      const sel = $('#connSerial');
      sel.innerHTML = ports.length ? ports.map((p) => `<option>${esc(p)}</option>`).join('') : '<option value="">No USB ports found</option>';
      const want = this.app.settings.connection.serialPath;
      if (want && ports.includes(want)) sel.value = want;
      else { const guess = ports.find((p) => /usbmodem|usbserial|wchusb|SLAB|ACM|USB|^COM\d/i.test(p)); if (guess) sel.value = guess; this.app.settings.connection.serialPath = sel.value; }
    } catch (e) { toast(e.message, 'err'); }
  }

  async act(body, quiet) {
    try { return await api('/api/machine', { method: 'POST', body }); }
    catch (e) { if (!quiet) toast(e.message, 'err'); throw e; }
  }

  async connect() {
    const c = this.app.settings.connection;
    const body = c.type === 'serial'
      ? { action: 'connect', type: 'serial', path: $('#connSerial').value, baud: 115200 }
      : { action: 'connect', type: 'tcp', host: $('#connHost').value.trim(), port: Number($('#connPort').value) || 23 };
    if (body.type === 'tcp' && !body.host) return toast('Enter the Pixi’s IP address first (shown in AlgoOS under Wi-Fi).', 'warn');
    if (body.type === 'serial' && !body.path) return toast('No USB port selected.', 'warn');
    $('#btnConnect').disabled = true; $('#btnConnect').textContent = 'Connecting…';
    try {
      await this.act(body);
      toast('Connected. Reading machine settings…');
      setTimeout(() => this.identify(true), 700);
    } catch {} finally { $('#btnConnect').disabled = false; $('#btnConnect').textContent = 'Connect'; }
  }

  async identify(auto) {
    try {
      const r = await this.act({ action: 'identify' }, auto);
      const s = r.grbl.settings || {};
      const m = this.app.settings.machine;
      if (s['30']) m.smax = Number(s['30']) || m.smax;
      m.laserMode = s['32'];
      this.app.saveSettings();
      this.app.onMachineMode?.(detectMode(s));
      this.renderMachine();
      if (!auto) toast(`Firmware: ${r.grbl.version || 'unknown'} · max power value S${m.smax}`);
    } catch {}
  }

  listen() {
    const es = new EventSource('/api/events');
    es.addEventListener('state', (e) => { this.state = JSON.parse(e.data); this.render(); });
    es.addEventListener('logs', (e) => { for (const l of JSON.parse(e.data)) this.log(l); });
    es.addEventListener('log', (e) => this.log(JSON.parse(e.data)));
    es.addEventListener('jobEnd', (e) => this.app.onJobEnd(JSON.parse(e.data)));
    // The Pixi restarted (for example after changing Working Mode): read its settings again.
    es.addEventListener('banner', () => { if (!this.busy) setTimeout(() => this.identify(true), 900); });
    es.onerror = () => {
      $('#connText').textContent = 'App server stopped';
      $('#connPill').className = 'conn alarm';
    };
  }

  log(l) {
    const box = $('#console');
    const div = document.createElement('div');
    div.className = l.dir;
    div.textContent = (l.dir === 'out' ? '› ' : '') + l.text;
    box.appendChild(div);
    while (box.childElementCount > 400) box.firstChild.remove();
    box.scrollTop = box.scrollHeight;
  }

  render() {
    const st = this.state.status || {};
    const pill = $('#connPill');
    const alarm = /Alarm/i.test(st.state || '');
    pill.className = 'conn' + (st.connected ? (alarm ? ' alarm' : this.busy ? ' busy' : ' on') : '');
    $('#connText').textContent = st.connected ? (this.state.link?.type === 'serial' ? 'USB' : 'Wi-Fi') + ' · ' + friendlyState(st.state) : 'Not connected';
    const p = this.machinePos();
    $('#connPos').textContent = st.connected ? `X${p[0].toFixed(1)} Y${p[1].toFixed(1)}` : '';
    $('#btnConnect').hidden = !!st.connected;
    $('#btnDisconnect').hidden = !st.connected;
    this.renderMachine();
    this.app.onMachineState(this.state);
  }

  // Position as the user sees it on the bed (front-left origin shows Y from the front).
  machinePos() { const w = this.state.status?.wpos || [0, 0, 0]; return [w[0] || 0, w[1] || 0]; }

  renderMachine() {
    const st = this.state.status || {};
    $('#mState').textContent = st.connected ? `${friendlyState(st.state)}${friendlyState(st.state) !== st.state ? ` (${st.state})` : ''}` : '—';
    const p = this.machinePos();
    $('#mPos').textContent = st.connected ? `X ${p[0].toFixed(2)}  Y ${p[1].toFixed(2)}` : '—';
    $('#mFw').textContent = this.state.grbl?.version || '—';
    const warn = [];
    const lm = this.app.settings.machine.laserMode;
    if (st.connected && lm !== undefined && lm !== null && String(lm) !== '1') warn.push('<div class="warn err"><b>Laser mode is off ($32=0).</b> The laser could stay on while moving between shapes. Send <code>$32=1</code> in the console to turn it on.</div>');
    if (/^Door:[12]/i.test(st.state || '')) warn.push('<div class="warn">The lid is open. Close it before starting or resuming a job.</div>');
    if (/Alarm/i.test(st.state || '')) warn.push('<div class="warn err">The machine is in <b>Alarm</b>. Check the lid and the work area, then press Unlock (or Home).</div>');
    $('#mWarn').innerHTML = warn.join('');
    for (const id of ['#btnIdentify', '#btnHome', '#btnUnlock']) $(id).disabled = !st.connected || this.busy;
    // In ARR (rotary) modes there's no homing: jobs start where the laser points.
    const rot = (this.app.project.rotary?.mode || 'off') !== 'off' || ['h', 'v'].includes(this.app.machineMode);
    $('#btnHome').hidden = rot; $('#homeNote').hidden = !rot;
    const originBtn = document.querySelector('.jogpad [data-jog="origin"]'); if (originBtn) originBtn.style.visibility = rot ? 'hidden' : '';
    const pb = $('#btnPointer');
    pb.disabled = !st.connected || this.busy;
    pb.classList.toggle('on', !!this.state.pointer);
    pb.textContent = this.state.pointer ? 'Laser dot: ON (click to turn off)' : 'Laser dot: off';
    for (const b of document.querySelectorAll('.jogpad button')) b.disabled = !st.connected || this.busy;
  }
}
