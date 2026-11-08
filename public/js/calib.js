// Calibration: burn a labelled grid of test squares, then tell the app which ones look right.
// Quick mode: tap the best square. Full mode: rate every square; the whole test is kept.
import { $, esc, toast, store, dialog } from './ui.js';
import { buildText } from './text.js';
import { scanlineFill, estimate, checkBounds, fmtTime } from './gcode.js';
import { emptyBox, addPt } from './geom.js';

export const TESTS = {
  fill: { name: 'Engraving (filled squares)', short: 'Engrave', target: 'fill', cols: 'Power', rows: 'Speed', hint: 'Finds the power and speed for filled engraving and text.' },
  line: { name: 'Line engraving', short: 'Lines', target: 'line', cols: 'Power', rows: 'Speed', hint: 'Finds settings for outlines and line work.' },
  cut: { name: 'Cut through', short: 'Cut', target: 'cut', cols: 'Passes', rows: 'Speed', hint: 'Small squares at full power; find the fastest way to cut cleanly through.' },
  shade: { name: 'Photo shades', short: 'Shades', target: 'image', cols: 'Power', rows: 'Speed', hint: 'A strip of power levels at photo speed: shows where marking starts and where it stops getting darker.' },
};

const RATINGS = {
  fill: [['light', 'Too light', '#a5d8ff'], ['good', 'Good', '#8ce99a'], ['dark', 'Too dark', '#ffc078'], ['burnt', 'Burnt', '#ff8787']],
  line: [['light', 'Too light', '#a5d8ff'], ['good', 'Good', '#8ce99a'], ['dark', 'Too dark', '#ffc078'], ['burnt', 'Burnt', '#ff8787']],
  cut: [['no', 'Not through', '#a5d8ff'], ['yes', 'Cut clean', '#8ce99a'], ['charred', 'Through, charred', '#ffc078']],
  shade: [['none', 'No mark', '#a5d8ff'], ['ok', 'Usable shade', '#8ce99a'], ['dark', 'Too dark / no change', '#ffc078']],
};

const round50 = (v) => Math.max(50, Math.round(v / 50) * 50);

export function defaultSpec(type, material, stock) {
  const m = material.settings;
  const W = Math.min(stock?.w || 100, type === 'shade' ? 80 : 50), H = Math.min(stock?.h || 100, type === 'shade' ? 12 : 32);
  const base = { type, w: W, h: H, place: 'center', x: 5, y: 5, mode: 'quick' };
  if (type === 'fill') return { ...base, pMin: Math.max(5, Math.round((m.fill?.power || 40) * 0.5)), pMax: Math.min(100, Math.round((m.fill?.power || 40) * 1.6)), cols: 5, sMin: round50((m.fill?.speed || 2000) * 0.5), sMax: round50((m.fill?.speed || 2000) * 1.6), rows: 3, interval: m.fill?.interval || 0.1 };
  if (type === 'line') return { ...base, pMin: Math.max(5, Math.round((m.line?.power || 50) * 0.5)), pMax: Math.min(100, Math.round((m.line?.power || 50) * 1.6)), cols: 5, sMin: round50((m.line?.speed || 1500) * 0.5), sMax: round50((m.line?.speed || 1500) * 1.8), rows: 3 };
  if (type === 'cut') return { ...base, cutPower: m.cut?.power || 100, cols: 4, sMin: round50((m.cut?.speed || 300) * 0.6), sMax: round50((m.cut?.speed || 300) * 1.8), rows: 3 };
  return { ...base, pMin: 5, pMax: Math.min(100, Math.round((m.image?.power || 60) * 1.4)), cols: 10, sMin: m.image?.speed || 3000, sMax: m.image?.speed || 3000, rows: 1, interval: m.image?.interval || 0.1 };
}

function lerp(a, b, t) { return a + (b - a) * t; }
function speedsFor(spec) { // top row fastest; even steps on a log scale
  const n = Math.max(1, spec.rows);
  if (n === 1) return [round50(spec.sMax)];
  return Array.from({ length: n }, (_, i) => round50(Math.exp(lerp(Math.log(spec.sMax), Math.log(Math.max(1, spec.sMin)), i / (n - 1)))));
}
function colValues(spec) {
  const n = Math.max(1, spec.cols);
  if (spec.type === 'cut') return Array.from({ length: n }, (_, i) => i + 1);
  if (n === 1) return [Math.round(spec.pMax)];
  return Array.from({ length: n }, (_, i) => Math.round(lerp(spec.pMin, spec.pMax, i / (n - 1))));
}

// Where the test area sits on the bed (bed coordinates: mm from the back-left, y down).
export function areaRect(spec, machine, stock) {
  const s = stock || { x: 0, y: 0, w: machine.bedW, h: machine.bedH };
  const w = Math.min(spec.w, machine.bedW), h = Math.min(spec.h, machine.bedH);
  if (spec.place === 'material-back-left') return { x: s.x + 2, y: s.y + 2, w, h };
  if (spec.place === 'material-front-left') return { x: s.x + 2, y: s.y + s.h - h - 2, w, h };
  if (spec.place === 'custom') return { x: spec.x, y: machine.origin === 'rear-left' ? spec.y : machine.bedH - spec.y - h, w, h };
  return { x: s.x + (s.w - w) / 2, y: s.y + (s.h - h) / 2, w, h };
}

// Build the test: cells, labels and the laser moves.
export async function buildTest(spec, material, machine, stock) {
  const area = areaRect(spec, machine, stock);
  const cols = colValues(spec), speeds = speedsFor(spec);
  const labelH = 1.8, top = spec.rows > 1 || spec.type !== 'shade' ? labelH + 1.6 : labelH + 1.6;
  const left = spec.rows > 1 ? 9 : 0, gap = 1.2;
  const cell = Math.min((area.w - left - gap * (cols.length - 1)) / cols.length, (area.h - top - gap * (speeds.length - 1)) / speeds.length);
  if (!(cell >= 3)) throw new Error(`The squares would be only ${Math.max(0, cell).toFixed(1)} mm. Make the test area bigger or use fewer rows/columns.`);
  const cells = [];
  speeds.forEach((sp, r) => cols.forEach((cv, c) => {
    const x = area.x + left + c * (cell + gap), y = area.y + top + r * (cell + gap);
    cells.push({ r, c, x, y, w: cell, h: cell, speed: sp, power: spec.type === 'cut' ? spec.cutPower : cv, passes: spec.type === 'cut' ? cv : 1 });
  }));

  // Labels, engraved lightly with the material's engraving settings.
  const lab = material.settings.fill || { power: 40, speed: 2000 };
  const labSet = { power: lab.power, speed: Math.min(4000, lab.speed * 1.3) };
  const labels = [];
  const addLabel = async (text, cx, cy, align) => {
    const d = await buildText({ text, font: 'heros', style: 'Bold', height: labelH, mode: 'fill', align: 'left', spacing: 0.1 });
    const ox = align === 'right' ? cx - d.width : cx - d.width / 2, oy = cy - d.height / 2;
    for (const p of d.paths) labels.push(p.subpaths.map((s) => ({ pts: s.pts.map((v, i) => v + (i % 2 ? oy : ox)), closed: true })));
  };
  for (let c = 0; c < cols.length; c++) await addLabel(spec.type === 'cut' ? `${cols[c]}x` : `${cols[c]}%`, area.x + left + c * (cell + gap) + cell / 2, area.y + top / 2 - 0.3, 'center');
  if (left) for (let r = 0; r < speeds.length; r++) await addLabel(String(speeds[r]), area.x + left - 1.2, area.y + top + r * (cell + gap) + cell / 2, 'right');

  // Laser moves
  const ops = [];
  const mv = (x, y) => ops.push({ t: 'move', x, y });
  const bn = (x, y, p, f, k = 'v') => ops.push({ t: 'burn', x, y, p, f, k });
  const rows = scanlineFill(labels, 0.1);
  let dir = 1;
  for (const row of rows) { for (const [a, b] of (dir > 0 ? row.segs : row.segs.slice().reverse())) { mv(dir > 0 ? a : b, row.y); bn(dir > 0 ? b : a, row.y, labSet.power, labSet.speed, 'r'); } dir = -dir; }
  const order = [...cells].sort((a, b) => a.r - b.r || a.c - b.c);
  for (const ce of order) {
    if (spec.type === 'fill' || spec.type === 'shade') {
      const step = Math.max(0.03, spec.interval || 0.1);
      let d = 1;
      if (machine.rotaryState?.mode === 'v') { // rotary Vertical: scan along the object, not around it
        for (let x = ce.x + step / 2; x < ce.x + ce.w; x += step) {
          const [y0, y1] = d > 0 ? [ce.y + ce.h, ce.y] : [ce.y, ce.y + ce.h];
          mv(x, y0); bn(x, y1, ce.power, ce.speed, 'r'); d = -d;
        }
      } else for (let y = ce.y + step / 2; y < ce.y + ce.h; y += step) {
        const [x0, x1] = d > 0 ? [ce.x, ce.x + ce.w] : [ce.x + ce.w, ce.x];
        mv(x0, y); bn(x1, y, ce.power, ce.speed, 'r'); d = -d;
      }
    } else if (spec.type === 'line') {
      const n = Math.max(3, Math.min(6, Math.floor(ce.h / 1.5)));
      for (let i = 0; i < n; i++) { const y = ce.y + (i + 0.5) * ce.h / n; const [x0, x1] = i % 2 ? [ce.x + ce.w, ce.x] : [ce.x, ce.x + ce.w]; mv(x0, y); bn(x1, y, ce.power, ce.speed); }
      mv(ce.x, ce.y); bn(ce.x + ce.w, ce.y + ce.h, ce.power, ce.speed); // one diagonal shows corners and wobble
    } else { // cut: square outline, all passes
      const i = 0.4, x0 = ce.x + i, y0 = ce.y + i, x1 = ce.x + ce.w - i, y1 = ce.y + ce.h - i;
      for (let p = 0; p < ce.passes; p++) { mv(x0, y0); bn(x1, y0, ce.power, ce.speed); bn(x1, y1, ce.power, ce.speed); bn(x0, y1, ce.power, ce.speed); bn(x0, y0, ce.power, ce.speed); }
    }
  }
  const box = emptyBox();
  for (const o of ops) if (o.t === 'burn') addPt(box, o.x, o.y);
  return { spec, area, cols, speeds, cells, labels, ops, box, cell };
}

// Best settings from full ratings (or null).
export function recommend(type, cells, ratings) {
  const rated = cells.map((c, i) => ({ ...c, rating: ratings[i] }));
  if (type === 'fill' || type === 'line') {
    const good = rated.filter((c) => c.rating === 'good');
    if (!good.length) return null;
    good.sort((a, b) => b.speed - a.speed || a.power - b.power);
    return good[0];
  }
  if (type === 'cut') {
    const clean = rated.filter((c) => c.rating === 'yes'), any = clean.length ? clean : rated.filter((c) => c.rating === 'charred');
    if (!any.length) return null;
    any.sort((a, b) => a.passes / a.speed - b.passes / b.speed);
    return any[0];
  }
  const ok = rated.filter((c) => c.rating === 'ok');
  if (!ok.length) return null;
  return { minPower: Math.min(...ok.map((c) => c.power)), power: Math.max(...ok.map((c) => c.power)), speed: ok[0].speed };
}

// ---------- panel UI ----------

export class Calibrator {
  constructor(app, machinePanel) {
    this.app = app; this.machine = machinePanel;
    this.type = 'fill'; this.spec = null; this.test = null; this.record = null; this.history = [];
    this.el = $('#tab-calibrate');
    this.el.addEventListener('change', (e) => this.onChange(e));
    this.el.addEventListener('click', (e) => this.onClick(e));
  }

  async init() { this.history = await store.get('calibrations', []); }

  material() { return this.app.material(); }

  async activate() {
    if (!this.spec || this.spec.materialId !== this.material().id) this.newSpec(this.type);
    await this.rebuild();
  }

  newSpec(type) {
    this.type = type;
    this.spec = { ...defaultSpec(type, this.material(), this.app.stockRect()), materialId: this.material().id };
    this.record = null;
  }

  async rebuild() {
    try { this.test = await buildTest(this.spec, this.material(), this.app.machine(), this.app.stockRect()); this.error = null; }
    catch (e) { this.test = null; this.error = e.message; }
    this.render();
    this.app.redraw();
  }

  render() {
    const s = this.spec, T = TESTS[s.type], mat = this.material();
    const est = this.test ? estimate(this.test.ops, this.app.machine(), this.app.estModel).seconds : 0;
    const num = (k, label, step, min, max, unit = '') => `<label><span>${label}${unit ? ` <span class="muted">${unit}</span>` : ''}</span><input type="number" data-spec="${k}" step="${step}" min="${min}" max="${max}" value="${s[k]}"></label>`;
    const hist = this.history.filter((h) => h.materialId === mat.id).slice(-8).reverse();
    this.el.innerHTML = `${this.renderRotaryChecks()}
      <div class="card">
        <h3>Calibrate: ${esc(mat.name)}</h3>
        <p class="hint">Change the material in the right-hand panel. Results are saved to that material.</p>
        <label>Test<select data-spec="type">${Object.entries(TESTS).map(([k, t]) => `<option value="${k}" ${k === s.type ? 'selected' : ''}>${t.name}</option>`).join('')}</select></label>
        <p class="hint">${T.hint}${s.type === 'cut' && !mat.canCut ? ' <b>This material can’t be cut with this laser.</b>' : ''}</p>
        <div class="calib-grid">
          ${num('w', 'Test width', 1, 15, 100, 'mm')}${num('h', 'Test depth', 1, 8, 100, 'mm')}
          <label style="grid-column: span 2"><span>Where on the material</span><select data-spec="place">
            ${[['center', 'Centre of the material'], ['material-back-left', 'Back-left corner of the material'], ['material-front-left', 'Front-left corner of the material'], ['custom', 'Custom X / Y']].map(([v, l]) => `<option value="${v}" ${s.place === v ? 'selected' : ''}>${l}</option>`).join('')}</select></label>
          ${s.place === 'custom' ? num('x', 'X (left edge)', 0.5, 0, 100, 'mm') + num('y', 'Y (front edge)', 0.5, 0, 100, 'mm') : ''}
          ${s.type === 'cut' ? num('cutPower', 'Power', 1, 10, 100, '%') + num('cols', 'Passes up to', 1, 1, 8) : num('pMin', 'Power from', 1, 1, 100, '%') + num('pMax', 'to', 1, 1, 100, '%') + num('cols', 'Columns', 1, 1, 15)}
          ${s.type === 'shade' ? num('sMax', 'Speed', 50, 100, 12000, 'mm/min') + num('rows', 'Rows', 1, 1, 1) : num('sMax', 'Fastest', 50, 50, 12000, 'mm/min') + num('sMin', 'Slowest', 50, 50, 12000, 'mm/min') + num('rows', 'Rows', 1, 1, 12)}
          ${s.type === 'fill' || s.type === 'shade' ? num('interval', 'Line gap', 0.01, 0.03, 1, 'mm') : ''}
        </div>
        ${this.error ? `<div class="warn err">${esc(this.error)}</div>` : `<p class="hint">${this.test.cells.length} squares of ${this.test.cell.toFixed(1)} mm · about <b>${fmtTime(est)}</b>. The test shows on the bed in orange.</p>`}
        <div class="row gap wrap">
          <button class="btn small" data-act="frame" ${this.error ? 'disabled' : ''}>Frame test</button>
          <button class="btn small primary" data-act="run" ${this.error ? 'disabled' : ''}>Run test</button>
          <button class="btn small ghost" data-act="reset">Reset values</button>
        </div>
      </div>
      ${this.test ? this.renderResults() : ''}
      <div class="card">
        <h3>Earlier tests on this material</h3>
        ${hist.length ? hist.map((h) => `<div class="hist-row"><button class="linklike" data-open="${h.id}">${esc(TESTS[h.spec.type].short)} · ${new Date(h.at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${new Date(h.at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' })}</button><span class="muted">${h.applied ? esc(h.applied) : 'not applied'}</span><button class="icon-btn small" data-del="${h.id}" title="Delete">✕</button></div>`).join('') : '<p class="hint">None yet. Full-mode tests are kept here so you can look back or re-pick later.</p>'}
      </div>`;
  }

  renderResults() {
    const t = this.test, s = this.spec, rec = this.record;
    const ratings = rec?.ratings || [];
    const R = RATINGS[s.type];
    const color = (i) => (R.find((r) => r[0] === ratings[i]) || [])[2] || '';
    const picks = rec?.picks || [];
    const head = `<tr><th class="corner">${s.rows > 1 ? (s.type === 'cut' ? 'mm/min · passes' : 'mm/min · power') : ''}</th>${t.cols.map((c) => `<th>${s.type === 'cut' ? c + '×' : c + '%'}</th>`).join('')}</tr>`;
    const body = t.speeds.map((sp, r) => `<tr><th>${s.rows > 1 ? sp : ''}</th>${t.cols.map((c, ci) => { const i = r * t.cols.length + ci; const pk = picks.indexOf(i); return `<td><button class="cell ${pk >= 0 ? 'picked' : ''}" data-cell="${i}" style="${color(i) ? `background:${color(i)}` : ''}" title="${t.cells[i].power}% · ${t.cells[i].speed} mm/min${t.cells[i].passes > 1 ? ` · ${t.cells[i].passes} passes` : ''}">${pk >= 0 ? (s.type === 'shade' ? (pk === 0 ? 'min' : 'max') : '✓') : ''}</button></td>`; }).join('')}</tr>`).join('');
    const quick = s.mode === 'quick';
    const shadeQuick = s.type === 'shade' && quick;
    const rec2 = this.currentPick();
    return `<div class="card">
      <h3>Results</h3>
      <div class="seg small" data-seg="mode"><button data-v="quick" class="${quick ? 'active' : ''}">Quick</button><button data-v="full" class="${!quick ? 'active' : ''}">Full</button></div>
      <p class="hint">${quick ? (shadeQuick ? 'Tap the <b>lightest square that shows a mark</b>, then the <b>darkest one worth using</b>.' : 'After the test has burnt, tap the square that looks best.') : 'Tap each square to rate it; tap again to change. Your ratings are saved with the test.'}</p>
      ${!quick ? `<div class="legend">${R.map((r) => `<span><i style="background:${r[2]}"></i>${r[1]}</span>`).join('')}</div>` : ''}
      <div class="calib-table-wrap"><table class="calib-table">${head}${body}</table></div>
      ${rec2 ? `<div class="pick">${esc(this.describe(rec2))}</div>` : (!quick && ratings.some(Boolean) ? '<div class="warn">No square is rated good yet. If they’re all too light, run another test with more power or slower speeds.</div>' : '')}
      <div class="row gap wrap"><button class="btn small primary" data-act="apply" ${rec2 ? '' : 'disabled'}>Save to ${esc(this.material().name)}</button>${!quick ? '<button class="btn small ghost" data-act="clear">Clear ratings</button>' : ''}</div>
    </div>`;
  }

  currentPick() {
    const s = this.spec, rec = this.record, t = this.test;
    if (!rec || !t) return null;
    if (s.mode === 'quick') {
      const p = rec.picks || [];
      if (s.type === 'shade') { if (p.length < 2) return null; const a = t.cells[p[0]], b = t.cells[p[1]]; return { minPower: Math.min(a.power, b.power), power: Math.max(a.power, b.power), speed: a.speed }; }
      return p.length ? t.cells[p[0]] : null;
    }
    return recommend(s.type, t.cells, rec.ratings || []);
  }

  describe(r) {
    const s = this.spec;
    if (s.type === 'shade') return `Photos: ${r.minPower}–${r.power}% power at ${r.speed} mm/min.`;
    if (s.type === 'cut') return `Cut: ${r.power}% at ${r.speed} mm/min, ${r.passes} pass${r.passes > 1 ? 'es' : ''}.`;
    return `${TESTS[s.type].short}: ${r.power}% at ${r.speed} mm/min${s.type === 'fill' ? `, line gap ${s.interval} mm` : ''}.`;
  }

  ensureRecord() {
    if (!this.record) this.record = { id: `c${Date.now().toString(36)}`, at: new Date().toISOString(), materialId: this.material().id, spec: { ...this.spec }, cells: this.test.cells.map(({ power, speed, passes, r, c }) => ({ power, speed, passes, r, c })), ratings: [], picks: [] };
    return this.record;
  }

  async saveRecord() {
    const rec = this.record; if (!rec) return;
    if (this.spec.mode !== 'full' && !rec.applied) return; // quick picks are only kept once applied
    rec.spec = { ...this.spec };
    const i = this.history.findIndex((h) => h.id === rec.id);
    if (i >= 0) this.history[i] = rec; else this.history.push(rec);
    this.history = this.history.slice(-200);
    await store.set('calibrations', this.history);
  }

  async onChange(e) {
    const el = e.target;
    const k = el.dataset.spec;
    if (!k) return;
    if (k === 'type') { this.newSpec(el.value); return this.rebuild(); }
    if (k === 'place') this.spec.place = el.value;
    else { const v = Number(el.value); if (Number.isNaN(v)) return; this.spec[k] = Math.min(Number(el.max) || v, Math.max(Number(el.min) || v, v)); if (k === 'sMax' && this.spec.type === 'shade') this.spec.sMin = this.spec[k]; }
    this.record = null;
    await this.rebuild();
  }

  async onClick(e) {
    const b = e.target.closest('button'); if (!b) return;
    if (b.dataset.v && b.parentElement.dataset.seg === 'mode') { this.spec.mode = b.dataset.v; if (this.record) { this.record.picks = []; } this.render(); this.app.redraw(); return; }
    if (b.dataset.cell !== undefined) {
      const i = Number(b.dataset.cell), rec = this.ensureRecord();
      if (this.spec.mode === 'quick') {
        if (this.spec.type === 'shade') { rec.picks = rec.picks.length >= 2 ? [i] : [...rec.picks.filter((x) => x !== i), i]; }
        else rec.picks = [i];
      } else {
        const R = RATINGS[this.spec.type].map((r) => r[0]);
        const cur = rec.ratings[i]; const next = cur ? R[R.indexOf(cur) + 1] : R[0];
        rec.ratings[i] = next || undefined;
        await this.saveRecord();
      }
      this.render(); this.app.redraw(); return;
    }
    if (b.dataset.open) { const h = this.history.find((x) => x.id === b.dataset.open); if (h) { this.spec = { ...h.spec, materialId: h.materialId }; this.type = h.spec.type; await this.rebuild(); this.record = h; this.render(); this.app.redraw(); } return; }
    if (b.dataset.del) { this.history = this.history.filter((x) => x.id !== b.dataset.del); await store.set('calibrations', this.history); if (this.record?.id === b.dataset.del) this.record = null; this.render(); return; }
    if (b.dataset.rot) return this.rotaryAction(b.dataset.rot);
    const act = b.dataset.act;
    if (act === 'reset') { this.newSpec(this.spec.type); return this.rebuild(); }
    if (act === 'clear') { if (this.record) { this.record.ratings = []; await this.saveRecord(); } this.render(); this.app.redraw(); return; }
    if (act === 'apply') return this.apply();
    if (act === 'frame') return this.frame();
    if (act === 'run') return this.run();
  }

  async apply() {
    const r = this.currentPick(); if (!r) return;
    const mat = this.material(), s = this.spec;
    const key = TESTS[s.type].target;
    const cur = mat.settings[key] || {};
    if (s.type === 'shade') mat.settings.image = { ...cur, minPower: r.minPower, power: r.power, speed: r.speed, interval: s.interval };
    else if (s.type === 'cut') mat.settings.cut = { ...cur, power: r.power, speed: r.speed, passes: r.passes };
    else mat.settings[key] = { ...cur, power: r.power, speed: r.speed, ...(s.type === 'fill' ? { interval: s.interval } : {}) };
    mat.custom = true; mat.calibrated = { ...(mat.calibrated || {}), [key]: new Date().toISOString() };
    await this.app.saveMaterials();
    const rec = this.ensureRecord(); rec.applied = this.describe(r);
    await this.saveRecord();
    this.app.applyMaterialToLayers(key);
    this.render();
    toast(`Saved to ${mat.name}. ${rec.applied}`);
  }

  check() {
    if (!this.test) return 'Fix the test settings first.';
    return this.app.preflight(this.test.box);
  }

  async frame() {
    if (!this.machine.connected) return toast('Connect to the Pixi first (Machine tab).', 'warn');
    const err = this.check(); if (err) return toast(err, 'err');
    await this.app.sendFrame(this.test.box);
  }

  async run() {
    if (!this.machine.connected) return toast('Connect to the Pixi first (Machine tab).', 'warn');
    const err = this.check(); if (err) return toast(err, 'err');
    const est = estimate(this.test.ops, this.app.machine(), this.app.estModel);
    const r = await dialog(`<h2>Run calibration test?</h2>
      <p class="hint">${esc(TESTS[this.spec.type].name)} on <b>${esc(this.material().name)}</b>: ${this.test.cells.length} squares, about <b>${fmtTime(est.seconds)}</b>. Use a spare piece or an unused corner.</p>
      ${this.app.rotary() ? '<p class="hint">Rotary: the test starts where the laser is pointing now (that spot is the test’s lower-left corner).</p>' : ''}
      <label class="check"><input type="checkbox" required> Lid is closed, the material is ${this.app.rotary() ? 'level on the rollers' : 'flat'} and focused, ventilation is on</label>
      <label class="check"><input type="checkbox" required> I’ve run Frame to check where it will burn</label>
      <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="go">Start test</button></div>`);
    if (r.value !== 'go') return;
    const name = `Calibration: ${TESTS[this.spec.type].short}`;
    this.app.runningJob = { name, estimate: est.seconds, parts: est.parts, startedAt: Date.now() };
    try { await this.machine.act({ action: 'job', gcode: this.app.makeGcode(this.test.ops, this.test.box, name), name, ...this.app.jobOpts() }); }
    catch { this.app.runningJob = null; }
  }

  // ---------- rotary checks ----------

  renderRotaryChecks() {
    const st = this.app.rotary();
    if (!st) return '';
    const rs = this.app.settings.machine.rotary;
    const L = 40;
    return `<div class="card">
      <h3>Rotary checks (${st.mode === 'h' ? 'Horizontal' : 'Vertical'})</h3>
      <p class="hint">Do these once with the roller set up, in order. Each starts where the laser is pointing.</p>
      <div class="rot-check"><b>1. Spin</b><span>Laser off. Put a strip of tape on the <i>roller</i> (not the bottle) lined up with something fixed. It should turn exactly once and come back.</span><button class="btn small" data-rot="spin">Spin one turn</button></div>
      <div class="rot-check"><b>2. Ruler</b><span>Burns a ${L} mm line around the object with marks every 10 mm. Measure it with a soft tape or a strip of paper, then type what you measured.</span>
        <div class="row gap"><button class="btn small" data-rot="ruler">Burn ruler</button><input type="number" id="rotMeasured" placeholder="measured mm" step="0.1" min="10" max="120" style="width:110px"><button class="btn small primary" data-rot="applyRuler">Correct scale</button></div>
        <small class="muted">Now ${rs.mmPerTurn} mm per roller turn.</small></div>
      <div class="rot-check"><b>3. Direction</b><span>Burns a letter F with an arrow pointing to the back of the machine. Look at it from the front, from above.</span>
        <div class="row gap wrap"><button class="btn small" data-rot="arrow">Burn F + arrow</button><button class="btn small ghost" data-rot="arrowOk">F looks right</button><button class="btn small ghost" data-rot="arrowFlip">F is backwards or upside down</button></div>
        <small class="muted">Mirror rotation is ${st.mirror ? 'on' : 'off'} for ${st.mode === 'h' ? 'Horizontal' : 'Vertical'}.</small></div>
    </div>`;
  }

  // Line work from outline shapes (design coordinates) to laser moves.
  static pathOps(subs, power, speed) {
    const ops = [];
    for (const sp of subs) {
      ops.push({ t: 'move', x: sp.pts[0], y: sp.pts[1] });
      for (let i = 2; i < sp.pts.length; i += 2) ops.push({ t: 'burn', x: sp.pts[i], y: sp.pts[i + 1], p: power, f: speed, k: 'v' });
      if (sp.closed) ops.push({ t: 'burn', x: sp.pts[0], y: sp.pts[1], p: power, f: speed, k: 'v' });
    }
    return ops;
  }

  async rotaryJob(ops, name) {
    if (!this.machine.connected) return toast('Connect to the Pixi first (Machine tab).', 'warn');
    const box = emptyBox(); for (const o of ops) addPt(box, o.x, o.y);
    const err = this.app.preflight(box); if (err) return toast(err, 'err');
    const ok = await dialog(`<h2>${esc(name)}</h2><p class="hint">Starts where the laser is pointing now. Make sure the object is level on the rollers and the laser is focused on its top.</p>
      <label class="check"><input type="checkbox" required> Lid is closed and ventilation is on</label>
      <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="go">Start</button></div>`);
    if (ok.value !== 'go') return;
    try { await this.machine.act({ action: 'job', gcode: this.app.makeGcode(ops, box, name), name: `Rotary check: ${name}`, ...this.app.jobOpts() }); } catch {}
  }

  async rotaryAction(what) {
    const st = this.app.rotary(); if (!st) return;
    const rs = this.app.settings.machine.rotary;
    const vm = this.app.machine();
    const line = this.material().settings.line || { power: 50, speed: 1200 };
    const L = 40;
    const cx = vm.bedW / 2, cy = vm.bedH / 2;
    if (what === 'spin') {
      if (!this.machine.connected) return toast('Connect to the Pixi first (Machine tab).', 'warn');
      const err = this.app.preflight({ minX: 0, minY: 0, maxX: 1, maxY: 1 }); if (err) return toast(err, 'err');
      const ax = st.mode === 'h' ? 'Y' : 'X', f = 600;
      const g = ['G21', 'M5 S0', 'G91', `G1 ${ax}${rs.mmPerTurn} F${f}`, 'G4 P1', `G1 ${ax}-${rs.mmPerTurn} F${f}`, 'G90'].join('\n') + '\n';
      try { await this.machine.act({ action: 'job', gcode: g, name: 'Rotary check: spin', ...this.app.jobOpts() }); toast('Spinning one roller turn, a pause, then back.'); } catch {}
      return;
    }
    if (what === 'ruler') {
      const subs = [];
      if (st.mode === 'h') { // around = up the screen
        const x = cx - 3, y0 = cy + L / 2;
        subs.push({ pts: [x, y0, x, y0 - L], closed: false });
        for (let i = 0; i <= L; i += 10) subs.push({ pts: [x, y0 - i, x + (i % 20 === 0 ? 5 : 3), y0 - i], closed: false });
      } else { // around = across the screen
        const y = cy + 3, x0 = cx - L / 2;
        subs.push({ pts: [x0, y, x0 + L, y], closed: false });
        for (let i = 0; i <= L; i += 10) subs.push({ pts: [x0 + i, y, x0 + i, y - (i % 20 === 0 ? 5 : 3)], closed: false });
      }
      return this.rotaryJob(Calibrator.pathOps(subs, line.power, line.speed), 'Ruler');
    }
    if (what === 'applyRuler') {
      const m = Number($('#rotMeasured')?.value);
      if (!(m > 0)) return toast('Type the length you measured first.', 'warn');
      if (m < L * 0.5 || m > L * 1.5) return toast(`${m} mm is a long way from ${L} mm. Check you measured the line around the object, from the first mark to the last.`, 'err');
      const old = rs.mmPerTurn;
      rs.mmPerTurn = Math.round(old * L / m * 100) / 100;
      this.app.saveSettings(); this.app.changed(true); this.render();
      toast(`Scale corrected: ${old} → ${rs.mmPerTurn} mm per roller turn. Burn the ruler again to check.`);
      return;
    }
    if (what === 'arrow') {
      const d = await buildText({ text: 'F', font: 'heros', style: 'Bold', height: 12, mode: 'outline' });
      const subs = [];
      const ox = cx - 9, oy = cy - 6;
      for (const p of d.paths) for (const sp of p.subpaths) subs.push({ pts: sp.pts.map((v, i) => v + (i % 2 ? oy : ox)), closed: true });
      const ax = cx + 7, top = cy - 7, bot = cy + 7; // arrow pointing to the back (up the screen)
      subs.push({ pts: [ax, bot, ax, top], closed: false }, { pts: [ax - 3, top + 4, ax, top, ax + 3, top + 4], closed: false });
      return this.rotaryJob(Calibrator.pathOps(subs, line.power, line.speed), 'Direction check');
    }
    if (what === 'arrowOk') { toast('Great: rotary direction is set up correctly.'); return; }
    if (what === 'arrowFlip') {
      if (st.mode === 'h') rs.mirrorH = !rs.mirrorH; else rs.mirrorV = !rs.mirrorV;
      this.app.saveSettings(); this.app.changed(true); this.render();
      toast(`Mirror rotation is now ${(st.mode === 'h' ? rs.mirrorH : rs.mirrorV) ? 'on' : 'off'} for ${st.mode === 'h' ? 'Horizontal' : 'Vertical'}. Burn the F again to check.`);
    }
  }

  // Bed overlay while the Calibrate tab is open.
  paint(ctx, B, scale) {
    const t = this.test; if (!t) return;
    const ratings = this.record?.ratings || [], picks = this.record?.picks || [];
    const R = RATINGS[this.spec.type];
    const maxE = Math.max(...t.cells.map((c) => c.power * c.passes / c.speed));
    B();
    const px = 1 / scale;
    ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.fillRect(t.area.x, t.area.y, t.area.w, t.area.h);
    ctx.strokeStyle = 'rgba(232,89,12,.8)'; ctx.lineWidth = px; ctx.setLineDash([4 * px, 3 * px]); ctx.strokeRect(t.area.x, t.area.y, t.area.w, t.area.h); ctx.setLineDash([]);
    t.cells.forEach((c, i) => {
      const e = c.power * c.passes / c.speed / maxE;
      const g = Math.round(235 - e * 190);
      ctx.fillStyle = this.spec.type === 'cut' || this.spec.type === 'line' ? '#fff' : `rgb(${g + 10},${Math.round(g * 0.82)},${Math.round(g * 0.6)})`;
      ctx.fillRect(c.x, c.y, c.w, c.h);
      if (this.spec.type === 'line' || this.spec.type === 'cut') { ctx.strokeStyle = `rgb(${Math.round(200 - e * 150)},${Math.round(110 - e * 80)},${Math.round(40 - e * 30)})`; ctx.lineWidth = Math.max(px, e * 0.35); ctx.strokeRect(c.x + 0.4, c.y + 0.4, c.w - 0.8, c.h - 0.8); }
      const col = (R.find((r) => r[0] === ratings[i]) || [])[2];
      if (col || picks.includes(i)) { ctx.strokeStyle = col || '#e8590c'; ctx.lineWidth = 3 * px; ctx.strokeRect(c.x - 0.6, c.y - 0.6, c.w + 1.2, c.h + 1.2); }
    });
    ctx.fillStyle = '#222';
    const lp = new Path2D();
    for (const el of t.labels) for (const s of el) { lp.moveTo(s.pts[0], s.pts[1]); for (let k = 2; k < s.pts.length; k += 2) lp.lineTo(s.pts[k], s.pts[k + 1]); lp.closePath(); }
    ctx.fill(lp, 'evenodd');
  }
}
