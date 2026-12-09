// Emberline — app state and wiring.
import { $, $$, api, store, toast, esc, debounce, dialog, segmented, download } from './ui.js';
import { importFile, extOf, SUPPORTED } from './import/index.js';
import { makeObject, objectBox, newId } from './project.js';
import { computeLayers, settingsFromPreset, sortLayers, BUILTIN_PRESETS, MODES, DEFAULTS } from './layers.js';
import { planJob, estimate, fmtTime, toGcode, frameOps, traceLoops, checkBounds, processedImage, learnEstimates, DEFAULT_MODEL, effectiveSettings, QUALITY_STEPS } from './gcode.js';
import { colorName, boxValid, emptyBox, addPt } from './geom.js';
import { Bed } from './bed.js';
import { Library } from './library.js';
import { MachinePanel } from './machinepanel.js';
import { drawDesignThumb } from './library.js';
import { buildText, fontIndex, TEXT_DEFAULTS } from './text.js';
import { offsetOutline, weld } from './rasterops.js';
import { DITHERS, previewCanvas } from './imageproc.js';
import { BUILTIN_MATERIALS, applyMaterial, captureMaterial } from './materials.js';
import { Calibrator } from './calib.js';
import { Preview } from './preview.js';
import { findPieces, splitObject, groupObjects, pack, boxOfList } from './split.js';
import { ROTARY_DEFAULTS, PROJECT_ROTARY_DEFAULTS, rotaryState, virtualMachine, toRotaryOps, rotaryWrap, travelNote, jobOrigin, MODE_NAMES } from './rotary.js';

const SETTINGS_VERSION = 2;
const DEFAULT_SETTINGS = {
  settingsVersion: SETTINGS_VERSION,
  machine: { bedW: 100, bedH: 100, origin: 'front-left', smax: 1000, travelSpeed: 3000, overscan: 2, framePower: 0, dotPower: 1, frameSpeed: 3000, returnHome: true, bufferSize: 127, constantPower: false, rotary: { ...ROTARY_DEFAULTS } },
  connection: { type: 'tcp', host: '', port: 23, serialPath: '' },
  matching: { mode: 'nearest', tolerance: 12 },
  presetId: 'black-engrave-red-cut',
  svgPPI: 'auto',
  frameMode: 'off',
};
const DEFAULT_STOCK = { show: true, w: 100, h: 100, pos: 'center', x: 0, y: 0 };

const app = {
  settings: structuredClone(DEFAULT_SETTINGS),
  presets: [],
  materials: [],
  project: { objects: [], layerSettings: {}, stock: { ...DEFAULT_STOCK }, materialId: 'plywood-3', rotary: { ...PROJECT_ROTARY_DEFAULTS } },
  sel: new Set(),
  viewMode: 'design',
  plan: null,
  estModel: { ...DEFAULT_MODEL },
  layerInfo: { layers: [], keyOf: () => '' },

  // The design canvas: the bed, or in rotary mode the object's unrolled surface.
  machine() { return virtualMachine(this.settings.machine, this.rotary()); },
  rotary() { return rotaryState(this.project, this.settings.machine); },
  // G-code for planned ops (bed/design coordinates). Rotary jobs start where the laser points.
  makeGcode(ops, box, name) {
    const real = this.settings.machine, st = this.rotary();
    if (!st) return toGcode(ops, real, { name });
    return toGcode(toRotaryOps(ops, box, st, real.travelSpeed), { ...real, ...rotaryWrap(st) }, { name });
  },
  // Trace a box: laser off, a faint dot, or a dot going round and round until you press Stop.
  frameGcode(box, mode = this.settings.frameMode) {
    const real = this.settings.machine, st = this.rotary();
    const dot = mode === 'off' ? 0 : Math.min(3, Math.max(0.1, real.dotPower || 1));
    const speed = real.frameSpeed || 3000;
    const ops = frameOps(box, dot, speed, mode === 'loop' ? traceLoops(box, speed) : 1);
    const m = { ...real, constantPower: true, returnHome: false };
    if (!st) return toGcode(ops, m, { name: 'Frame' });
    return toGcode(toRotaryOps(ops, box, st, real.travelSpeed), { ...m, ...rotaryWrap(st) }, { name: 'Frame' });
  },
  // If a frame or a rotary job is stopped part-way, the head drives back to where it started,
  // so the start point stays put for the next job. Rotary moves are speed-limited (heavy bottles).
  jobOpts(isFrame = false) {
    const st = this.rotary();
    if (!st && !isFrame) return {};
    return { returnTo: true, returnFeed: st ? Math.max(10, Math.round(st.maxRot * st.k)) : (this.settings.machine.travelSpeed || 3000) };
  },
  // Problems that must stop a job or frame from being sent.
  preflight(box) {
    if (!boxValid(box)) return 'Nothing to burn yet.';
    const oob = checkBounds(box, this.machine());
    if (oob) return this.rotary() ? `The design is bigger than the object's surface (${this.machine().bedW} × ${this.machine().bedH} mm unrolled). Shrink it, or check the diameter.` : oob;
    const want = this.project.rotary?.mode || 'off', have = this.machineMode;
    if (machine?.connected && have && want !== have) return `The Pixi is in ${MODE_NAMES[have]} mode but Emberline is set to ${MODE_NAMES[want]}. Change Working Mode on the Pixi (Settings → System → Working Mode), or change the Rotary setting here.`;
    return null;
  },
  onMachineMode(mode) {
    if (!mode) return;
    this.machineMode = mode;
    const want = this.project.rotary?.mode || 'off';
    if (mode !== want) { setRotaryMode(mode); toast(`The Pixi is in ${MODE_NAMES[mode]} mode, so Emberline has switched to match.`, '', 6000); }
    machine?.renderMachine(); refreshPlan();
  },
  objects() { return this.project.objects; },
  selection() { return this.project.objects.filter((o) => this.sel.has(o.id)); },
  selected() { const s = this.selection(); return s.length === 1 ? s[0] : null; },
  isSelected(id) { return this.sel.has(id); },
  select(ids) { this.sel = new Set(ids); renderObjBar(); bed.draw(); },
  toggleSelect(id) { if (this.sel.has(id)) this.sel.delete(id); else this.sel.add(id); renderObjBar(); bed.draw(); },
  preset() { return this.presets.find((p) => p.id === this.settings.presetId) || this.presets[0]; },
  material() { return this.materials.find((m) => m.id === this.project.materialId) || this.materials[0]; },
  modeFor(kind, color, objId) {
    const key = kind === 'image' ? `image|${objId}` : this.layerInfo.keyOf(kind, color);
    return this.project.layerSettings[key]?.mode || 'off';
  },
  changed(final) { renderObjBar(); bed.draw(); if (final) { this.planDirty(); saveProject(); updateUndo(); } },
  showCursor(x, y) {
    const m = this.machine();
    if (x < 0 || y < 0 || x > m.bedW || y > m.bedH) { $('#cursorPos').textContent = ''; return; }
    $('#cursorPos').textContent = `X ${x.toFixed(1)}  Y ${(m.origin === 'rear-left' ? y : m.bedH - y).toFixed(1)} mm`;
  },
  saveSettings: debounce(() => store.set('settings', app.settings), 400),
  showTab(name) {
    $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.tab === name));
    for (const t of ['library', 'calibrate', 'machine']) $(`#tab-${t}`).hidden = name !== t;
    const calibMode = name === 'calibrate';
    if (calibMode !== !!app.calibOverlay) {
      app.calibOverlay = calibMode ? (ctx, B, scale) => calib.paint(ctx, B, scale) : null;
      if (calibMode) calib.activate(); else bed.draw();
      updatePreviewBar();
      renderObjBar();
      $('#btnStart').textContent = calibMode ? 'Run test' : 'Start job';
      $('#btnFrame').title = calibMode ? 'Trace the outline of the calibration test with the laser off' : 'Trace the outline of the job with the laser off';
      updateJobButtons();
    }
  },
  redraw() { bed.draw(); },
  async saveMaterials() { await store.set('materials', app.materials.filter((m) => m.custom || !BUILTIN_MATERIALS.some((b) => b.id === m.id))); renderMaterial(); },
  applyMaterialToLayers(mode) {
    const m = app.material().settings[mode]; if (!m) return;
    let n = 0;
    for (const s of Object.values(app.project.layerSettings)) if (s.mode === mode) { Object.assign(s, m); n++; }
    if (n) { renderLayers(); app.changed(true); }
  },
  planDirty: debounce(() => refreshPlan(), 350),
  onMachineState: () => updateJobButtons(),
  onJobEnd: (j) => onJobEnd(j),
  // Material rectangle on the bed (bed coordinates, y down from the back), or null.
  stockRect() {
    const s = this.project.stock, m = this.machine();
    if (!s?.show || this.rotary()) return null;
    const w = Math.min(s.w, m.bedW), h = Math.min(s.h, m.bedH);
    let x, y;
    if (s.pos === 'front-left') { x = 0; y = m.bedH - h; }
    else if (s.pos === 'back-left') { x = 0; y = 0; }
    else if (s.pos === 'custom') { x = s.x; y = m.origin === 'rear-left' ? s.y : m.bedH - s.y - h; }
    else { x = (m.bedW - w) / 2; y = (m.bedH - h) / 2; }
    return { x, y, w, h, label: this.material()?.name };
  },
  adjust() { return { quality: this.project.quality || 0, darkness: this.project.darkness || 0 }; },
  imagePreview(o, im) {
    const raw = this.project.layerSettings[`image|${o.id}`];
    if (!raw) return null;
    const s = effectiveSettings(raw, this.adjust());
    const key = JSON.stringify([o.w.toFixed(2), o.h.toFixed(2), s]);
    const c = previewCache.get(im);
    if (c && c.key === key) return c.canvas;
    if (!c || c.key !== key) {
      previewCache.set(im, { key, canvas: c?.canvas || null });
      processedImage(o, im, s).then((res) => { const e = previewCache.get(im); if (e?.key === key) { e.canvas = previewCanvas(res); bed.draw(); } }).catch(() => {});
    }
    return c?.canvas || null;
  },
};
const previewCache = new WeakMap();

let bed, library, machine, calib;
const saveProject = debounce(() => store.set('project', app.project).catch((e) => toast('Could not save project: ' + e.message, 'err')), 700);

// ---------- undo / redo ----------

const history = { past: [], future: [] };
function snapshot() {
  return {
    objects: app.project.objects.map((o) => ({ ...o, text: o.text ? { ...o.text } : undefined, source: o.source ? { ...o.source } : o.source })),
    layerSettings: structuredClone(app.project.layerSettings),
    stock: { ...app.project.stock }, materialId: app.project.materialId, quality: app.project.quality, darkness: app.project.darkness, rotary: { ...app.project.rotary },
  };
}
function restore(s) {
  app.project.objects = s.objects.map((o) => ({ ...o }));
  app.project.layerSettings = structuredClone(s.layerSettings);
  app.project.stock = { ...s.stock }; app.project.materialId = s.materialId; app.project.quality = s.quality || 0; app.project.darkness = s.darkness || 0; renderSliders();
  if (s.rotary) { app.project.rotary = { ...s.rotary }; renderRotary(); bed.fit(); }
  app.sel = new Set([...app.sel].filter((id) => app.project.objects.some((o) => o.id === id)));
  rebuildLayers(); renderMaterial(); app.changed(true);
}
app.checkpoint = () => { history.past.push(snapshot()); if (history.past.length > 80) history.past.shift(); history.future = []; updateUndo(); };
app.discardCheckpoint = () => { history.past.pop(); updateUndo(); };
// Group rapid edits (typing, sliders) into one undo step.
let lastCheckpoint = 0;
function softCheckpoint() { if (Date.now() - lastCheckpoint > 1200) app.checkpoint(); lastCheckpoint = Date.now(); }
function undo() { if (!history.past.length) return; history.future.push(snapshot()); restore(history.past.pop()); }
function redo() { if (!history.future.length) return; history.past.push(snapshot()); restore(history.future.pop()); }
function updateUndo() { $('#btnUndo').disabled = !history.past.length; $('#btnRedo').disabled = !history.future.length; }
$('#btnUndo').onclick = undo; $('#btnRedo').onclick = redo;

// ---------- layers ----------

function rebuildLayers() {
  app.layerInfo = computeLayers(app.project.objects, app.settings.matching, app.preset());
  const ls = app.project.layerSettings;
  for (const L of app.layerInfo.layers) if (!ls[L.key]) {
    ls[L.key] = settingsFromPreset(app.preset(), L.kind, L.color, app.settings.matching);
    const mat = app.material()?.settings[ls[L.key].mode];
    if (mat) Object.assign(ls[L.key], mat); // new layers start from the material's numbers
  }
  renderLayers();
}

function reapplyPreset() {
  app.checkpoint();
  const ls = app.project.layerSettings;
  for (const k of Object.keys(ls)) delete ls[k];
  rebuildLayers();
  app.changed(true);
}

function renderLayers() {
  const list = $('#layerList');
  const layers = sortLayers(app.layerInfo.layers, app.project.layerSettings);
  if (!layers.length) { list.innerHTML = '<div class="empty-layers">Colours in your design will appear here. Each colour can be set to fill engrave, line engrave, cut or ignore.</div>'; return; }
  list.innerHTML = layers.map((L) => {
    const s = app.project.layerSettings[L.key];
    const isImg = L.kind === 'image';
    const modes = isImg ? ['image', 'off'] : ['fill', 'line', 'cut', 'off'];
    const title = isImg ? `Photo: ${esc(L.name)}` : `${esc(colorName(L.color))} ${L.kind === 'stroke' ? 'outline' : 'fill'}`;
    const sub = isImg ? 'Picture' : `${L.color}${L.members.length > 1 ? ` + ${L.members.length - 1} similar` : ''} · ${L.count} shape${L.count === 1 ? '' : 's'}`;
    const num = (k, label, step, min, max, unit = '') => `<label><span>${label}${unit ? ` <span class="muted">${unit}</span>` : ''}</span><input type="number" data-k="${k}" step="${step}" min="${min}" max="${max}" value="${s[k] ?? ''}"></label>`;
    let fields = '', extra = '';
    if (s.mode === 'fill') fields = num('power', 'Power', 1, 0, 100, '%') + num('speed', 'Speed', 50, 10, 20000, 'mm/min') + num('interval', 'Line gap', 0.01, 0.02, 2, 'mm') + num('passes', 'Passes', 1, 1, 50);
    else if (s.mode === 'line' || s.mode === 'cut') fields = num('power', 'Power', 1, 0, 100, '%') + num('speed', 'Speed', 50, 10, 20000, 'mm/min') + num('passes', 'Passes', 1, 1, 50);
    else if (s.mode === 'image') {
      const dither = s.imageMode !== 'grey';
      fields = `<label style="grid-column: span 3"><span>Style</span><select data-k="imageMode">${Object.entries(DITHERS).map(([k, v]) => `<option value="${k}" ${s.imageMode === k ? 'selected' : ''}>${v}</option>`).join('')}</select></label>`
        + num('power', dither ? 'Power' : 'Max power', 1, 0, 100, '%') + (dither ? '' : num('minPower', 'Min power', 1, 0, 100, '%')) + num('speed', 'Speed', 50, 10, 20000, 'mm/min') + num('interval', dither ? 'Dot size' : 'Line gap', 0.01, 0.03, 2, 'mm')
        + (s.imageMode === 'threshold' ? num('threshold', 'Threshold', 1, 1, 254) : '');
      extra = `<details ${s.brightness || s.contrast || (s.gamma && s.gamma !== 1) || s.invert ? 'open' : ''}><summary>Picture adjustments</summary><div class="layer-grid">
        ${num('brightness', 'Brightness', 5, -100, 100)}${num('contrast', 'Contrast', 5, -100, 100)}${num('gamma', 'Gamma', 0.1, 0.2, 3)}
        <label class="check-inline"><input type="checkbox" data-k="invert" ${s.invert ? 'checked' : ''}> Invert</label></div></details>`;
    }
    return `<div class="layer ${s.mode === 'off' ? 'off' : ''}" data-key="${esc(L.key)}">
      <div class="layer-head">
        <span class="swatch ${L.kind}" style="background:${L.color};border-color:${L.color}"></span>
        <div class="layer-title"><b>${title}</b><small>${esc(sub)}</small></div>
        <select class="mode" data-k="mode">${modes.map((m) => `<option value="${m}" ${s.mode === m ? 'selected' : ''}>${MODES[m].label}</option>`).join('')}</select>
      </div>
      ${fields ? `<div class="layer-grid">${fields}</div>` : ''}${extra}
    </div>`;
  }).join('');
}

$('#layerList').addEventListener('change', (e) => {
  const el = e.target.closest('[data-k]'); const card = e.target.closest('.layer');
  if (!el || !card) return;
  app.checkpoint();
  const s = app.project.layerSettings[card.dataset.key];
  const k = el.dataset.k;
  if (k === 'mode') {
    const keep = { order: s.order };
    Object.assign(s, { ...(DEFAULTS[el.value] || {}), ...(app.material()?.settings[el.value] || {}), ...keep, mode: el.value });
    renderLayers();
  } else if (k === 'imageMode') { s.imageMode = el.value; renderLayers(); }
  else if (k === 'invert') { s.invert = el.checked; }
  else {
    let v = Number(el.value);
    if (Number.isNaN(v)) return;
    const min = Number(el.min), max = Number(el.max);
    v = Math.min(max, Math.max(min, v)); el.value = v;
    s[k] = v;
  }
  app.changed(true);
});

function renderPresets() {
  const sel = $('#presetSelect');
  sel.innerHTML = app.presets.map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('');
  sel.value = app.preset()?.id;
  $('#btnDeletePreset').hidden = !!app.preset()?.builtin;
}

$('#presetSelect').onchange = (e) => { app.settings.presetId = e.target.value; app.saveSettings(); renderPresets(); reapplyPreset(); };
$('#btnSavePreset').onclick = async () => {
  if (!app.layerInfo.layers.length) return toast('Import a design first, set up its colours, then save them as a preset.', 'warn');
  const r = await dialog(`<h2>Save colour preset</h2><p class="hint">Saves which colour does what (engrave, cut, ignore) so you can reuse it on other designs.</p>
    <label>Name<input name="name" required autofocus value="${esc(app.preset()?.builtin ? '' : app.preset()?.name || '')}" placeholder="e.g. Plywood baubles"></label>
    <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="save">Save</button></div>`);
  if (r.value !== 'save' || !r.data.name.trim()) return;
  const rules = app.layerInfo.layers.filter((L) => L.kind !== 'image').map((L) => {
    const { order, ...s } = app.project.layerSettings[L.key];
    return { color: L.color, target: L.kind, ...s };
  });
  const existing = app.presets.find((p) => !p.builtin && p.name === r.data.name.trim());
  if (existing) existing.rules = rules;
  else app.presets.push({ id: `u${Date.now().toString(36)}`, name: r.data.name.trim(), rules });
  app.settings.presetId = (existing || app.presets[app.presets.length - 1]).id;
  await store.set('presets', app.presets.filter((p) => !p.builtin));
  app.saveSettings(); renderPresets();
  toast('Preset saved');
};
$('#btnDeletePreset').onclick = async () => {
  const p = app.preset(); if (!p || p.builtin) return;
  app.presets = app.presets.filter((x) => x !== p);
  app.settings.presetId = app.presets[0].id;
  await store.set('presets', app.presets.filter((x) => !x.builtin));
  app.saveSettings(); renderPresets(); reapplyPreset();
};

function initMatching() {
  const m = app.settings.matching;
  segmented($('#matchMode'), m.mode, (v) => { m.mode = v; $('#tolWrap').hidden = v !== 'nearest'; app.saveSettings(); reapplyPreset(); });
  $('#tolWrap').hidden = m.mode !== 'nearest';
  $('#tolerance').value = m.tolerance; $('#tolVal').textContent = m.tolerance;
  $('#tolerance').oninput = (e) => { $('#tolVal').textContent = e.target.value; };
  $('#tolerance').onchange = (e) => { m.tolerance = Number(e.target.value); app.saveSettings(); reapplyPreset(); };
}

// ---------- materials ----------

function renderMaterial() {
  const mat = app.material();
  $('#matSelect').innerHTML = app.materials.map((m) => `<option value="${esc(m.id)}">${esc(m.name)}</option>`).join('');
  $('#matSelect').value = mat.id;
  const s = app.project.stock;
  $('#stockW').value = s.w; $('#stockH').value = s.h; $('#stockPos').value = s.pos;
  $('#stockShow').checked = s.show;
  const rot = !!app.rotary();
  $('#stockSize').hidden = rot; $('#stockShow').closest('label').hidden = rot;
  $('#stockXY').hidden = rot || s.pos !== 'custom';
  $('#stockX').value = s.x; $('#stockY').value = s.y;
  $('#matNotes').textContent = (mat.notes || '') + (mat.custom ? ' (Settings saved from your layers.)' : ' Settings are starting points until you calibrate.');
}
$('#matSelect').onchange = (e) => {
  app.checkpoint();
  app.project.materialId = e.target.value;
  const mat = app.material();
  app.project.stock.w = mat.stock.w; app.project.stock.h = mat.stock.h;
  applyMaterial(mat, app.project.layerSettings);
  renderMaterial(); renderLayers(); app.changed(true);
  if (app.calibOverlay) calib.activate();
  toast(`Layers now use ${mat.name} settings.`);
};
function stockInput(id, fn) { $(id).addEventListener('change', (e) => { app.checkpoint(); fn(e.target); renderMaterial(); app.changed(true); }); }
stockInput('#stockW', (el) => { app.project.stock.w = Math.max(5, Number(el.value) || 100); });
stockInput('#stockH', (el) => { app.project.stock.h = Math.max(5, Number(el.value) || 100); });
stockInput('#stockPos', (el) => { app.project.stock.pos = el.value; });
stockInput('#stockX', (el) => { app.project.stock.x = Number(el.value) || 0; });
stockInput('#stockY', (el) => { app.project.stock.y = Number(el.value) || 0; });
stockInput('#stockShow', (el) => { app.project.stock.show = el.checked; });
$('#btnMatApply').onclick = () => { app.checkpoint(); applyMaterial(app.material(), app.project.layerSettings); renderLayers(); app.changed(true); toast('Material settings applied to the layers.'); };
$('#btnMatSave').onclick = async () => {
  const mat = app.material();
  mat.settings = captureMaterial(mat, app.project.layerSettings);
  mat.custom = true;
  await store.set('materials', app.materials.filter((m) => m.custom || !BUILTIN_MATERIALS.some((b) => b.id === m.id)));
  renderMaterial();
  toast(`Saved these layer settings to “${mat.name}”.`);
};

// ---------- rotary ----------

function setRotaryMode(mode) {
  const r = app.project.rotary;
  if (r.mode === mode) return;
  app.checkpoint();
  const was = r.mode;
  r.mode = mode;
  // Switch to a matching material (rotary materials only make sense on the roller).
  const mat = app.material();
  if (mode !== 'off' && !mat.rotary) { app.project.materialId = 'glass-painted-rotary'; applyMaterial(app.material(), app.project.layerSettings); renderLayers(); }
  if (mode === 'off' && mat.rotary) { app.project.materialId = 'plywood-3'; applyMaterial(app.material(), app.project.layerSettings); renderLayers(); }
  // Rotating between Horizontal and Vertical: turn the designs too, so text still runs around the object.
  if ((was === 'h' && mode === 'v') || (was === 'v' && mode === 'h')) for (const o of app.project.objects) o.rot = (o.rot + (mode === 'v' ? 270 : 90)) % 360;
  bed.fit();
  const objs = app.project.objects;
  if (objs.length) {
    const m = app.machine(), b = boxOfList(objs);
    if (b && (b.minX < 0 || b.minY < 0 || b.maxX > m.bedW || b.maxY > m.bedH)) { moveGroup(objs, m.bedW / 2 - (b.minX + b.maxX) / 2, m.bedH / 2 - (b.minY + b.maxY) / 2); }
  }
  renderRotary(); renderMaterial(); machine?.renderMachine();
  if (app.calibOverlay) calib.activate();
  app.changed(true);
}
app.setRotaryMode = setRotaryMode;

let setRotSeg;
function renderRotary() {
  const r = app.project.rotary, rs = app.settings.machine.rotary, st = app.rotary();
  setRotSeg?.(r.mode);
  $('#rotaryCard').classList.toggle('on', !!st);
  $('#rotFields').hidden = !st;
  if (!st) return;
  const setv = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  setv('#rotDia', r.diameter); setv('#rotEngDia', r.engraveDia || 0); $('#rotOrigin').value = r.origin;
  $('#rotMirror').checked = st.mirror;
  setv('#rotRoller', rs.rollerDia); setv('#rotMPT', rs.mmPerTurn); setv('#rotMax', rs.maxRotSpeed);
  const lie = st.mode === 'h' ? 'lies left to right' : 'lies front to back';
  const have = app.machineMode && machine?.connected ? (app.machineMode === r.mode ? ' The Pixi is in the same mode.' : ` <b>The Pixi is in ${MODE_NAMES[app.machineMode]} mode.</b>`) : ' Set the Pixi to the same ARR mode (Settings → System → Working Mode).';
  $('#rotHint').innerHTML = `The object ${lie}. The bed now shows its unrolled surface: <b>${st.circ.toFixed(1)} mm</b> around × ${st.along} mm along.${have}`;
}

function rotInput(id, fn, rebuild = true) {
  $(id).addEventListener('change', (e) => {
    softCheckpoint(); fn(e.target);
    app.saveSettings(); renderRotary();
    if (rebuild) bed.fit();
    if (app.calibOverlay) calib.activate();
    app.changed(true);
  });
}
const clampNum = (el, lo, hi, def) => { const v = Number(el.value); return Number.isFinite(v) ? Math.min(hi, Math.max(lo, v)) : def; };
rotInput('#rotDia', (el) => { app.project.rotary.diameter = clampNum(el, 5, 300, 70); });
rotInput('#rotEngDia', (el) => { const v = clampNum(el, 0, 300, 0); app.project.rotary.engraveDia = v && v < app.project.rotary.diameter ? v : 0; if (v && v >= app.project.rotary.diameter) toast('The engraving diameter only matters when it’s narrower than where the object sits on the rollers.', 'warn'); });
rotInput('#rotOrigin', (el) => { app.project.rotary.origin = el.value; }, false);
rotInput('#rotMirror', (el) => { const rs = app.settings.machine.rotary; if (app.project.rotary.mode === 'h') rs.mirrorH = el.checked; else rs.mirrorV = el.checked; }, false);
rotInput('#rotRoller', (el) => { app.settings.machine.rotary.rollerDia = clampNum(el, 5, 60, ROTARY_DEFAULTS.rollerDia); }, false);
rotInput('#rotMPT', (el) => { app.settings.machine.rotary.mmPerTurn = clampNum(el, 5, 200, ROTARY_DEFAULTS.mmPerTurn); }, false);
rotInput('#rotMax', (el) => { app.settings.machine.rotary.maxRotSpeed = clampNum(el, 200, 6000, ROTARY_DEFAULTS.maxRotSpeed); }, false);
$('#rotReset').onclick = () => { Object.assign(app.settings.machine.rotary, { rollerDia: ROTARY_DEFAULTS.rollerDia, mmPerTurn: ROTARY_DEFAULTS.mmPerTurn, maxRotSpeed: ROTARY_DEFAULTS.maxRotSpeed }); app.saveSettings(); renderRotary(); app.changed(true); toast('Roller settings reset to the ARR defaults (15.6 mm roller, 39.82 mm per turn).'); };

// ---------- objects ----------

function placeNew(o, at) {
  const m = app.machine();
  const st = app.stockRect();
  const area = st || { x: 0, y: 0, w: m.bedW, h: m.bedH };
  const k = Math.min(1, (area.w - 2) / Math.max(o.w, 0.001), (area.h - 2) / Math.max(o.h, 0.001));
  if (k < 1) { o.w *= k; o.h *= k; toast(`${o.name} was larger than the ${st ? 'material' : 'bed'} and has been scaled to ${o.w.toFixed(1)} × ${o.h.toFixed(1)} mm.`, 'warn'); }
  o.cx = at ? at[0] : area.x + area.w / 2; o.cy = at ? at[1] : area.y + area.h / 2;
  clampInside(o);
}

async function addDesign(name, buffer, source, at) {
  const ppi = app.settings.svgPPI === 'auto' ? undefined : Number(app.settings.svgPPI);
  try {
    const design = await importFile(name, buffer, { svgPPI: ppi, page: source.page });
    const o = makeObject(design, name.replace(/\.[^.]+$/, ''), source);
    app.checkpoint();
    placeNew(o, at);
    app.project.objects.push(o);
    app.sel = new Set([o.id]);
    for (const w of design.warnings || []) toast(w, 'warn', 7000);
    rebuildLayers();
    app.changed(true);
    // A sheet with several designs on it: offer to split it into pieces.
    const pieces = findPieces(design);
    if (pieces.length >= 2 && pieces.length <= 400) {
      const shrunk = o.w < design.width - 0.01;
      const r = await dialog(`<h2>${pieces.length} separate designs</h2>
        <p class="hint"><b>${esc(o.name)}</b> looks like a sheet of ${pieces.length} designs.${shrunk ? ` The sheet is bigger than the ${app.stockRect() ? 'material' : 'bed'}, so it was shrunk to fit.` : ''}</p>
        <ul class="hint"><li><b>Pick designs</b>: choose the ones you want; they come in at their original size, arranged on the material.</li>
        <li><b>Split all</b>: every design becomes its own piece where it is now, ready to select, move or delete.</li></ul>
        <div class="actions"><button class="btn" value="">Keep as one</button><button class="btn" value="split">Split all</button><button class="btn primary" value="pick" autofocus>Pick designs…</button></div>`);
      if (r.value === 'split') doSplit(o, pieces, false);
      if (r.value === 'pick') await pickPieces(o, pieces);
    }
  } catch (e) {
    console.error(e);
    toast(`${name}: ${e.message}`, 'err');
  }
}

function clampInside(o) {
  const m = app.machine();
  const b = objectBox(o);
  if (b.maxX - b.minX <= m.bedW) { if (b.minX < 0) o.cx -= b.minX; if (b.maxX > m.bedW) o.cx -= b.maxX - m.bedW; }
  if (b.maxY - b.minY <= m.bedH) { if (b.minY < 0) o.cy -= b.minY; if (b.maxY > m.bedH) o.cy -= b.maxY - m.bedH; }
}

async function openLibraryFile(f) {
  try {
    const buf = await (await fetch(`/api/library/file?rel=${encodeURIComponent(f.rel)}`)).arrayBuffer();
    await addDesign(f.name, buf, { kind: 'library', rel: f.rel });
  } catch (e) { toast(e.message, 'err'); }
}

function selBox(list = app.selection()) {
  const b = emptyBox();
  for (const o of list) { const ob = objectBox(o); addPt(b, ob.minX, ob.minY); addPt(b, ob.maxX, ob.maxY); }
  return boxValid(b) ? b : null;
}
function targetArea() { const st = app.stockRect(); const m = app.machine(); return st || { x: 0, y: 0, w: m.bedW, h: m.bedH }; }
function moveGroup(list, dx, dy) { for (const o of list) { o.cx += dx; o.cy += dy; } }

let lockAspect = true;
function renderObjBar() {
  const list = app.selection();
  const o = list.length === 1 ? list[0] : null;
  $('#objBar').hidden = !list.length || !!app.calibOverlay;
  $('#emptyHint').hidden = app.project.objects.length > 0;
  if (!list.length) return;
  const b = selBox(list), m = app.machine();
  $('#objName').textContent = o ? o.name + (o.design.pageCount > 1 ? ` (page ${o.design.page} of ${o.design.pageCount})` : '') : `${list.length} items selected`;
  const setv = (id, v) => { const el = $(id); if (document.activeElement !== el) el.value = (Math.round(v * 100) / 100).toString(); };
  setv('#objX', b.minX);
  setv('#objY', m.origin === 'rear-left' ? b.minY : m.bedH - b.maxY);
  setv('#objW', b.maxX - b.minX); setv('#objH', b.maxY - b.minY);
  $('#objRot').disabled = !o; setv('#objRot', o ? o.rot : 0);
  $('#objLock').setAttribute('aria-pressed', String(lockAspect));
  const pages = o?.design.pageCount || 1;
  $('#objPageWrap').hidden = pages <= 1;
  if (pages > 1) { $('#objPage').innerHTML = Array.from({ length: pages }, (_, i) => `<option ${i + 1 === o.design.page ? 'selected' : ''}>${i + 1}</option>`).join(''); }
  $('#objWeld').disabled = !list.some((x) => x.design.paths.length);
  $('#objGroup').hidden = list.length < 2;
  $('#objKeep').hidden = list.length === app.project.objects.length;
  $('#objOffset').disabled = !list.some((x) => x.design.paths.length);
  renderTextPanel(o);
}

// Size and position fields work on the whole selection.
function selInput(id, fn) {
  $(id).addEventListener('change', (e) => {
    const list = app.selection(); if (!list.length) return;
    const v = Number(e.target.value); if (Number.isNaN(v)) return;
    app.checkpoint(); fn(list, v, selBox(list)); app.changed(true);
  });
}
selInput('#objX', (list, v, b) => moveGroup(list, v - b.minX, 0));
selInput('#objY', (list, v, b) => { const m = app.machine(); moveGroup(list, 0, m.origin === 'rear-left' ? v - b.minY : -(v - (m.bedH - b.maxY))); });
function scaleGroup(list, fx, fy, b) {
  const c = [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2];
  for (const o of list) {
    if (o.rot % 180 === 0) { o.w *= fx; o.h *= fy; } else if (o.rot % 90 === 0) { o.w *= fy; o.h *= fx; } else { o.w *= fx; o.h *= fx; }
    o.cx = c[0] + (o.cx - c[0]) * fx; o.cy = c[1] + (o.cy - c[1]) * fy;
  }
}
selInput('#objW', (list, v, b) => { const f = Math.max(0.1, v) / Math.max(0.01, b.maxX - b.minX); scaleGroup(list, f, lockAspect ? f : 1, b); });
selInput('#objH', (list, v, b) => { const f = Math.max(0.1, v) / Math.max(0.01, b.maxY - b.minY); scaleGroup(list, lockAspect ? f : 1, f, b); });
selInput('#objRot', (list, v) => { if (list.length === 1) list[0].rot = ((v % 360) + 360) % 360; });
$('#objLock').onclick = () => { lockAspect = !lockAspect; renderObjBar(); };
function centreOn(list, area) { const b = selBox(list); moveGroup(list, area.x + area.w / 2 - (b.minX + b.maxX) / 2, area.y + area.h / 2 - (b.minY + b.maxY) / 2); }
$('#objCenter').onclick = () => { const l = app.selection(); if (!l.length) return; app.checkpoint(); centreOn(l, targetArea()); app.changed(true); };
$('#objFit').onclick = () => {
  const l = app.selection(); if (!l.length) return; app.checkpoint();
  const a = targetArea(), b = selBox(l);
  const f = Math.min((a.w - 2) / (b.maxX - b.minX), (a.h - 2) / (b.maxY - b.minY));
  scaleGroup(l, f, f, b); centreOn(l, a); app.changed(true);
};
$('#objFlip').onclick = () => {
  const l = app.selection(); if (!l.length) return; app.checkpoint();
  const b = selBox(l), cx = (b.minX + b.maxX) / 2;
  for (const o of l) { o.flipX = !o.flipX; o.rot = (360 - o.rot) % 360; o.cx = 2 * cx - o.cx; }
  app.changed(true);
};
$('#objRot90').onclick = () => {
  const l = app.selection(); if (!l.length) return; app.checkpoint();
  const b = selBox(l), c = [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2];
  for (const o of l) { o.rot = (o.rot + 90) % 360; const dx = o.cx - c[0], dy = o.cy - c[1]; o.cx = c[0] - dy; o.cy = c[1] + dx; }
  app.changed(true);
};
$('#objAlign').onchange = (e) => {
  const how = e.target.value; e.target.value = '';
  const l = app.selection(); if (!l.length || !how) return;
  app.checkpoint();
  if (how === 'stock' || how === 'bed') { const m = app.machine(); centreOn(l, how === 'stock' ? targetArea() : { x: 0, y: 0, w: m.bedW, h: m.bedH }); return app.changed(true); }
  // One item: align to the material (or bed). Several: align to each other.
  const ref = l.length > 1 ? selBox(l) : (() => { const a = targetArea(); return { minX: a.x, maxX: a.x + a.w, minY: a.y, maxY: a.y + a.h }; })();
  for (const o of l) {
    const b = objectBox(o);
    if (how === 'left') o.cx += ref.minX - b.minX;
    if (how === 'right') o.cx += ref.maxX - b.maxX;
    if (how === 'hcenter') o.cx += (ref.minX + ref.maxX) / 2 - (b.minX + b.maxX) / 2;
    if (how === 'top') o.cy += ref.minY - b.minY;
    if (how === 'bottom') o.cy += ref.maxY - b.maxY;
    if (how === 'vcenter') o.cy += (ref.minY + ref.maxY) / 2 - (b.minY + b.maxY) / 2;
  }
  app.changed(true);
};

function cloneObj(o, dx = 0, dy = 0) {
  const c = { ...o, id: newId(), cx: o.cx + dx, cy: o.cy + dy, text: o.text ? { ...o.text } : undefined, source: o.source ? { ...o.source } : o.source };
  if (o.design.images?.length) app.project.layerSettings[`image|${c.id}`] = { ...(app.project.layerSettings[`image|${o.id}`] || {}) };
  return c;
}
function duplicate() {
  const l = app.selection(); if (!l.length) return;
  app.checkpoint();
  const copies = l.map((o) => cloneObj(o, 5, 5));
  app.project.objects.push(...copies);
  app.sel = new Set(copies.map((c) => c.id));
  rebuildLayers(); app.changed(true);
}
$('#objDup').onclick = duplicate;

let clipboard = [];
function copySel() { clipboard = app.selection().map((o) => ({ ...o, text: o.text ? { ...o.text } : undefined, ls: app.project.layerSettings[`image|${o.id}`] })); if (clipboard.length) toast(`Copied ${clipboard.length} item${clipboard.length > 1 ? 's' : ''}`, '', 1500); }
function paste() {
  if (!clipboard.length) return;
  app.checkpoint();
  const copies = clipboard.map((o) => { const c = { ...o, id: newId(), cx: o.cx + 5, cy: o.cy + 5, text: o.text ? { ...o.text } : undefined }; delete c.ls; if (o.ls) app.project.layerSettings[`image|${c.id}`] = { ...o.ls }; return c; });
  clipboard = copies.map((c) => ({ ...c }));
  app.project.objects.push(...copies);
  app.sel = new Set(copies.map((c) => c.id));
  rebuildLayers(); app.changed(true);
}

$('#objGrid').onclick = async () => {
  const l = app.selection(); if (!l.length) return;
  const b = selBox(l), w = b.maxX - b.minX, h = b.maxY - b.minY, a = targetArea();
  const r = await dialog(`<h2>Grid copies</h2><p class="hint">Copies the selection (${w.toFixed(1)} × ${h.toFixed(1)} mm) into rows and columns.</p>
    <div class="grid2">
      <label>Columns (left–right)<input name="cols" type="number" min="1" max="50" value="2"></label>
      <label>Rows (back–front)<input name="rows" type="number" min="1" max="50" value="2"></label>
      <label>Gap between columns <span class="muted">mm</span><input name="gx" type="number" min="0" step="0.5" value="2"></label>
      <label>Gap between rows <span class="muted">mm</span><input name="gy" type="number" min="0" step="0.5" value="2"></label>
    </div>
    <label class="check"><input type="checkbox" name="fill"> Fit as many as possible on the ${app.stockRect() ? 'material' : 'bed'} (ignores the counts above)</label>
    <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="ok">Make copies</button></div>`);
  if (r.value !== 'ok') return;
  const gx = Math.max(0, Number(r.data.gx) || 0), gy = Math.max(0, Number(r.data.gy) || 0);
  let cols = Math.max(1, Math.min(50, Number(r.data.cols) || 1)), rows = Math.max(1, Math.min(50, Number(r.data.rows) || 1));
  let x0 = b.minX, y0 = b.minY;
  if (r.data.fill) {
    cols = Math.max(1, Math.floor((a.w + gx) / (w + gx))); rows = Math.max(1, Math.floor((a.h + gy) / (h + gy)));
    x0 = a.x + (a.w - (cols * w + (cols - 1) * gx)) / 2; y0 = a.y + (a.h - (rows * h + (rows - 1) * gy)) / 2;
  }
  if (cols * rows > 400) return toast('That would be more than 400 copies.', 'err');
  app.checkpoint();
  moveGroup(l, x0 - b.minX, y0 - b.minY);
  const made = [];
  for (let ri = 0; ri < rows; ri++) for (let ci = 0; ci < cols; ci++) {
    if (!ri && !ci) continue;
    for (const o of l) made.push(cloneObj(o, ci * (w + gx), ri * (h + gy)));
  }
  app.project.objects.push(...made);
  app.sel = new Set([...l, ...made].map((o) => o.id));
  rebuildLayers(); app.changed(true);
  toast(`${cols} × ${rows} = ${cols * rows} copies`);
};

$('#objOffset').onclick = async () => {
  const l = app.selection().filter((o) => o.design.paths.length); if (!l.length) return;
  const r = await dialog(`<h2>Outline around the design</h2><p class="hint">Adds a new outline a set distance outside the selection, for example a cut line around an engraving. It's drawn in red so the “Black = engrave, red = cut” preset cuts it.</p>
    <div class="grid2"><label>Distance <span class="muted">mm</span><input name="d" type="number" min="0" max="30" step="0.5" value="2" autofocus></label>
    <label>Colour<select name="color"><option value="#ff0000">Red (cut)</option><option value="#0000ff">Blue (line)</option><option value="#000000">Black</option></select></label></div>
    <label class="check"><input type="checkbox" name="holes"> Also outline holes inside the design</label>
    <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add outline</button></div>`);
  if (r.value !== 'ok') return;
  try {
    const res = offsetOutline(l, Math.max(0, Number(r.data.d) || 0), { keepHoles: !!r.data.holes, color: r.data.color });
    app.checkpoint();
    const o = makeObject(res.design, `Outline (${r.data.d} mm)`, { kind: 'generated' });
    o.cx = res.cx; o.cy = res.cy;
    app.project.objects.push(o);
    app.sel = new Set([o.id]);
    rebuildLayers(); app.changed(true);
  } catch (e) { toast(e.message, 'err'); }
};

$('#objWeld').onclick = () => {
  const l = app.selection().filter((o) => o.design.paths.length); if (!l.length) return;
  try {
    const res = weld(l);
    app.checkpoint();
    const o = makeObject(res.design, l.length === 1 ? `${l[0].name} (welded)` : 'Welded shape', { kind: 'generated' });
    o.cx = res.cx; o.cy = res.cy;
    const idx = app.project.objects.indexOf(l[0]);
    app.project.objects = app.project.objects.filter((x) => !l.includes(x));
    app.project.objects.splice(Math.max(0, Math.min(idx, app.project.objects.length)), 0, o);
    app.sel = new Set([o.id]);
    rebuildLayers(); app.changed(true);
    if (l.some((x) => x.text)) toast('Welded text can no longer be edited as text. Undo (⌘Z) to get it back.', 'warn');
  } catch (e) { toast(e.message, 'err'); }
};

$('#objDelete').onclick = () => removeSelected();

function doSplit(o, pieces, checkpoint = true) {
  if (checkpoint) app.checkpoint();
  const parts = splitObject(o, pieces);
  const i = app.project.objects.indexOf(o);
  app.project.objects.splice(i, 1, ...parts);
  delete app.project.layerSettings[`image|${o.id}`];
  app.sel = new Set(parts.map((p) => p.id));
  rebuildLayers(); app.changed(true);
  toast(`Split into ${parts.length} pieces. Click one to select it, Shift-click or drag a box for several, then Delete or “Keep only these”.`, '', 7000);
}
// Show every piece as a thumbnail; bring the ticked ones in at original size, packed on the material.
async function pickPieces(o, pieces) {
  const previews = splitObject(o, pieces, { scale: 1 });
  const thumbs = previews.map((p) => drawDesignThumb(p.design, 96).toDataURL());
  const r = await dialog(`<h2>Pick designs</h2>
    <p class="hint">Tick the designs you want. They’ll be placed at their original size and arranged on the ${app.stockRect() ? 'material' : 'bed'}.</p>
    <div class="row gap"><button type="button" class="btn small ghost" onclick="this.form.querySelectorAll('.pick-grid input').forEach(c=>c.checked=true)">Select all</button><button type="button" class="btn small ghost" onclick="this.form.querySelectorAll('.pick-grid input').forEach(c=>c.checked=false)">Select none</button></div>
    <label style="max-width:340px">Size<select name="size"><option value="orig">Original size (extra ones may not fit)</option><option value="fit">Shrink them equally so they all fit</option></select></label>
    <div class="pick-grid">${previews.map((p, i) => `<label class="pick-item"><input type="checkbox" name="p${i}"><img src="${thumbs[i]}" alt=""><span>${p.w.toFixed(0)}×${p.h.toFixed(0)} mm</span></label>`).join('')}</div>
    <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="ok">Add selected</button></div>`);
  if (r.value !== 'ok') return;
  const chosen = previews.filter((_, i) => r.data[`p${i}`]);
  if (!chosen.length) return toast('Nothing was ticked.', 'warn');
  app.checkpoint();
  const i = app.project.objects.indexOf(o);
  app.project.objects.splice(i, 1, ...chosen);
  delete app.project.layerSettings[`image|${o.id}`];
  let over = pack(chosen, targetArea()), shrunkTo = 0;
  if (over && r.data.size === 'fit') {
    const base = chosen.map((c) => [c.w, c.h]);
    let k = 1;
    for (let n = 0; n < 80 && over; n++) { k *= 0.96; chosen.forEach((c, j) => { c.w = base[j][0] * k; c.h = base[j][1] * k; }); over = pack(chosen, targetArea()); }
    shrunkTo = Math.round(k * 100);
  }
  app.sel = new Set(chosen.map((p) => p.id));
  rebuildLayers(); app.changed(true);
  toast(over ? `Added ${chosen.length}; ${over} don’t fit on the ${app.stockRect() ? 'material' : 'bed'} (shown outside). Remove some or shrink them.` : `Added ${chosen.length} design${chosen.length > 1 ? 's' : ''} at ${shrunkTo ? `${shrunkTo}% of` : ''} original size.`, over ? 'warn' : '', 7000);
}

$('#objSplit').onclick = () => {
  const l = app.selection(); if (!l.length) return;
  let done = 0;
  app.checkpoint();
  for (const o of l) {
    const pieces = findPieces(o.design);
    if (pieces.length < 2) continue;
    if (pieces.length > 1000) { toast(`${o.name} would split into ${pieces.length} bits, which is too many to be useful.`, 'warn'); continue; }
    doSplit(o, pieces, false); done++;
  }
  if (!done) { app.discardCheckpoint(); toast('Nothing to break apart: the selection is already a single piece.', 'warn'); }
  else if (l.some((o) => o.text)) toast('Broken-apart text can no longer be edited as text. Undo (⌘Z) to get it back.', 'warn');
};
$('#objGroup').onclick = () => {
  const l = app.selection(); if (l.length < 2) return toast('Select two or more items to group.', 'warn');
  try {
    const g = groupObjects(l, `Group of ${l.length}`);
    app.checkpoint();
    const i = Math.min(...l.map((o) => app.project.objects.indexOf(o)));
    app.project.objects = app.project.objects.filter((o) => !l.includes(o));
    app.project.objects.splice(i, 0, g);
    for (const o of l) delete app.project.layerSettings[`image|${o.id}`];
    app.sel = new Set([g.id]);
    rebuildLayers(); app.changed(true);
  } catch (e) { toast(e.message, 'err'); }
};
$('#objKeep').onclick = () => {
  const l = app.selection(); if (!l.length) return;
  const others = app.project.objects.filter((o) => !l.includes(o));
  if (!others.length) return toast('Everything is already selected.', 'warn');
  app.checkpoint();
  app.project.objects = l.slice();
  for (const o of others) delete app.project.layerSettings[`image|${o.id}`];
  rebuildLayers(); app.changed(true);
  toast(`Removed ${others.length} item${others.length > 1 ? 's' : ''}. Undo (⌘Z) if that was too many.`);
};
$('#objPack').onclick = () => {
  const l = app.selection().length ? app.selection() : app.project.objects; if (!l.length) return;
  app.checkpoint();
  const over = pack(l, targetArea());
  app.changed(true);
  if (over) toast(`${over} item${over > 1 ? 's don’t' : ' doesn’t'} fit on the ${app.stockRect() ? 'material' : 'bed'}. Remove some or make them smaller.`, 'warn');
};
$('#objPage').onchange = async (e) => {
  const o = app.selected(); if (!o || o.source?.kind !== 'library') return toast('Re-import the file from the library to change page.', 'warn');
  const page = Number(e.target.value);
  const buf = await (await fetch(`/api/library/file?rel=${encodeURIComponent(o.source.rel)}`)).arrayBuffer();
  try {
    const d = await importFile(o.source.rel, buf, { page });
    app.checkpoint();
    const k = Math.min(1, (app.machine().bedW - 4) / d.width, (app.machine().bedH - 4) / d.height);
    o.design = d; o.w = d.width * k; o.h = d.height * k; o.source.page = page;
    rebuildLayers(); app.changed(true);
  } catch (err) { toast(err.message, 'err'); }
};

function removeSelected() {
  const l = app.selection(); if (!l.length) return;
  app.checkpoint();
  app.project.objects = app.project.objects.filter((x) => !l.includes(x));
  for (const o of l) delete app.project.layerSettings[`image|${o.id}`];
  app.sel = new Set();
  rebuildLayers(); app.changed(true);
}

// ---------- text ----------

let fonts = [];
async function addText() {
  fonts = fonts.length ? fonts : await fontIndex();
  const t = { ...TEXT_DEFAULTS, ...(app.lastText || {}), text: 'Merry Christmas' };
  const design = await buildText(t);
  const o = makeObject(design, 'Text', { kind: 'text' });
  o.text = t;
  app.checkpoint();
  placeNew(o);
  app.project.objects.push(o);
  app.sel = new Set([o.id]);
  rebuildLayers(); app.changed(true);
  setTimeout(() => { $('#txtText').focus(); $('#txtText').select(); }, 50);
}
$('#btnAddText').onclick = () => addText().catch((e) => toast(e.message, 'err'));

async function regenText(o, resetScale) {
  const old = o.design;
  const d = await buildText(o.text);
  if (!d.paths.length) { o.design = { ...d, width: 0.01, height: 0.01 }; o.w = 0.01; o.h = 0.01; }
  else {
    const k = resetScale || !old.width || !old.paths.length ? 1 : o.w / old.width;
    o.design = d; o.w = d.width * k; o.h = d.height * k;
  }
  o.name = (o.text.text || 'Text').split('\n')[0].slice(0, 30) || 'Text';
  app.lastText = { ...o.text, text: undefined };
  for (const w of d.warnings) toast(w, 'warn', 3000);
  rebuildLayers(); app.changed(true);
}

function renderTextPanel(o) {
  const show = !!o?.text;
  $('#textPanel').hidden = !show;
  if (!show) return;
  const t = o.text;
  if (document.activeElement !== $('#txtText')) $('#txtText').value = t.text;
  if (!$('#txtFont').options.length || $('#txtFont').dataset.n !== String(fonts.length)) {
    $('#txtFont').innerHTML = fonts.map((f) => `<option value="${f.id}">${esc(f.name)} · ${esc(f.desc)}</option>`).join('');
    $('#txtFont').dataset.n = String(fonts.length);
  }
  $('#txtFont').value = t.font;
  const fam = fonts.find((f) => f.id === t.font);
  $('#txtStyle').innerHTML = (fam?.styles || []).map((s) => `<option>${s.style}</option>`).join('');
  $('#txtStyle').value = t.style;
  const setIf = (id, v) => { if (document.activeElement !== $(id)) $(id).value = v; };
  setIf('#txtHeight', t.height); setIf('#txtSpacing', t.spacing); setIf('#txtLine', t.lineSpacing);
  $('#txtAlign').value = t.align; $('#txtMode').value = t.mode;
  setIf('#txtBend', t.bend); $('#txtBendVal').textContent = t.bend ? `${t.bend > 0 ? 'arch' : 'smile'} ${Math.abs(t.bend)}°` : 'straight';
}
const textEdit = (fn, resetScale) => async (e) => {
  const o = app.selected(); if (!o?.text) return;
  softCheckpoint();
  fn(o.text, e.target);
  if (o.text.font && !fonts.find((f) => f.id === o.text.font)?.styles.some((s) => s.style === o.text.style)) o.text.style = fonts.find((f) => f.id === o.text.font)?.styles[0].style;
  try { await regenText(o, resetScale); } catch (err) { toast(err.message, 'err'); }
};
const debouncedText = debounce((fn, e) => fn(e), 180);
$('#txtText').addEventListener('input', (e) => debouncedText(textEdit((t, el) => { t.text = el.value; }), e));
$('#txtFont').addEventListener('change', textEdit((t, el) => { t.font = el.value; }));
$('#txtStyle').addEventListener('change', textEdit((t, el) => { t.style = el.value; }));
$('#txtHeight').addEventListener('change', textEdit((t, el) => { t.height = Math.max(1, Number(el.value) || 8); }, true));
$('#txtSpacing').addEventListener('change', textEdit((t, el) => { t.spacing = Number(el.value) || 0; }));
$('#txtLine').addEventListener('change', textEdit((t, el) => { t.lineSpacing = Math.max(0.6, Number(el.value) || 1.25); }));
$('#txtAlign').addEventListener('change', textEdit((t, el) => { t.align = el.value; }));
$('#txtMode').addEventListener('change', textEdit((t, el) => { t.mode = el.value; }));
$('#txtBend').addEventListener('input', (e) => { $('#txtBendVal').textContent = Number(e.target.value) ? `${e.target.value > 0 ? 'arch' : 'smile'} ${Math.abs(e.target.value)}°` : 'straight'; debouncedText(textEdit((t, el) => { t.bend = Number(el.value); }), e); });

// ---------- planning / job ----------

async function refreshPlan() {
  const objs = app.project.objects;
  $('#jobWarn').innerHTML = '';
  if (!objs.length) { app.plan = null; app.preview?.setPlan(null, app.machine(), app.estModel); $('#estTime').textContent = '—'; $('#estSize').textContent = '—'; bed.draw(); updateJobButtons(); return null; }
  try {
    const rst = app.rotary();
    const plan = await planJob(objs, app.layerInfo, app.project.layerSettings, app.machine(), app.adjust(), { swap: rst?.mode === 'v' });
    app.plan = plan;
    const est = estimate(plan.ops, app.machine(), app.estModel);
    plan.est = est;
    app.preview?.setPlan(plan, app.machine(), app.estModel);
    $('#estTime').textContent = plan.ops.length ? fmtTime(est.seconds) : '—';
    $('#estSize').textContent = boxValid(plan.box) ? `${(plan.box.maxX - plan.box.minX).toFixed(1)} × ${(plan.box.maxY - plan.box.minY).toFixed(1)} mm` : '—';
    const warns = [];
    const oob = boxValid(plan.box) && app.preflight(plan.box);
    if (oob) warns.push(`<div class="warn err">${esc(oob)}</div>`);
    if (rst && boxValid(plan.box)) warns.push(`<p class="hint">${esc(travelNote(plan.box, rst))}</p>`);
    const st = app.stockRect();
    if (st && boxValid(plan.box) && !oob && (plan.box.minX < st.x - 0.05 || plan.box.minY < st.y - 0.05 || plan.box.maxX > st.x + st.w + 0.05 || plan.box.maxY > st.y + st.h + 0.05)) warns.push('<div class="warn">Part of the job is off the material outline. Move the design, or update the material size and position.</div>');
    if (!plan.ops.length) warns.push('<div class="warn">Every colour is set to Ignore, so there is nothing to burn.</div>');
    const s = app.project.layerSettings;
    const mat = app.material();
    if (!mat.canCut && plan.layersUsed.some((k) => s[k]?.mode === 'cut')) warns.push(`<div class="warn">${esc(mat.name)} can’t be cut with this laser; cut layers will only mark the surface.</div>`);
    else if (plan.layersUsed.some((k) => s[k]?.mode === 'cut' && s[k].power >= 80)) warns.push('<div class="warn">Cut layers run at high power. Make sure the material is supported so cut-out parts can’t drop into the head’s path.</div>');
    $('#jobWarn').innerHTML = warns.join('');
    bed.draw();
    updateJobButtons();
    return plan;
  } catch (e) {
    console.error(e);
    $('#jobWarn').innerHTML = `<div class="warn err">${esc(e.message)}</div>`;
    app.plan = null; app.preview?.setPlan(null, app.machine(), app.estModel); updateJobButtons();
    return null;
  }
}

function renderSliders() {
  const q = app.project.quality || 0, d = app.project.darkness || 0;
  $('#quality').value = q; $('#darkness').value = d;
  $('#qualVal').textContent = QUALITY_STEPS[q + 2].name;
  $('#darkVal').textContent = d ? `${d > 0 ? '+' : ''}${d}%` : '±0%';
}
for (const [id, key] of [['#quality', 'quality'], ['#darkness', 'darkness']]) {
  $(id).addEventListener('input', (e) => { app.project[key] = Number(e.target.value); renderSliders(); });
  $(id).addEventListener('change', (e) => { softCheckpoint(); app.project[key] = Number(e.target.value); renderSliders(); app.changed(true); });
  $(id).addEventListener('dblclick', () => { app.checkpoint(); app.project[key] = 0; renderSliders(); app.changed(true); });
}

function renderEstHint() {
  const m = app.estModel;
  $('#estHint').textContent = m.n ? `Estimates tuned to your machine from ${m.n} finished job${m.n > 1 ? 's' : ''}.` : 'Estimates tune themselves as you finish jobs.';
}

function jobName() { const n = app.project.objects.map((o) => o.name); return n.length ? (n.length > 2 ? `${n[0]} + ${n.length - 1} more` : n.join(' + ')) : 'job'; }

$('#btnExport').onclick = async () => {
  const plan = await refreshPlan();
  if (!plan || !plan.ops.length) return toast('Nothing to export yet.', 'warn');
  const oob = checkBounds(plan.box, app.machine());
  if (oob) return toast(oob, 'err');
  const g = app.makeGcode(plan.ops, plan.box, jobName());
  const fname = jobName().replace(/[^\w\- ]+/g, '').trim().replace(/\s+/g, '-').slice(0, 40) || 'job';
  download(`${fname}.gcode`, g);
  toast(`Saved ${fname}.gcode (${g.split('\n').length.toLocaleString()} lines). Copy it to the Pixi’s microSD card.${app.rotary() ? ' Rotary files start from wherever the laser is pointing.' : ''}`);
};

$('#btnFrame').onclick = async () => {
  if (app.calibOverlay) return calib.frame();
  if (!machine.connected) return toast('Connect to the Pixi first (Machine tab).', 'warn');
  const plan = await refreshPlan();
  if (!plan || !boxValid(plan.box)) return toast('Nothing to frame yet.', 'warn');
  const err = app.preflight(plan.box);
  if (err) return toast(err, 'err');
  await sendFrame(plan.box);
};
async function sendFrame(box) {
  const mode = app.settings.frameMode;
  try {
    await machine.act({ action: 'job', gcode: app.frameGcode(box, mode), name: 'Frame', ...app.jobOpts(true) });
    if (mode === 'loop') toast('Tracing the outline with the laser dot for up to 2 minutes. Adjust the material, then press Stop.', '', 7000);
  } catch {}
}
app.sendFrame = sendFrame;
$('#frameMode').onchange = (e) => { app.settings.frameMode = e.target.value; app.saveSettings(); };

$('#btnStart').onclick = async () => {
  if (app.calibOverlay) return calib.run();
  if (!machine.connected) { app.showTab('machine'); return toast('Connect to the Pixi first.', 'warn'); }
  const plan = await refreshPlan();
  if (!plan || !plan.ops.length) return toast('Nothing to burn yet.', 'warn');
  const err = app.preflight(plan.box);
  if (err) return toast(err, 'err');
  const rst = app.rotary();
  const lm = app.settings.machine.laserMode;
  const adj = app.adjust();
  const adjNote = adj.quality || adj.darkness ? `<p class="hint">Quality <b>${QUALITY_STEPS[adj.quality + 2].name}</b>, darkness <b>${adj.darkness > 0 ? '+' : ''}${adj.darkness}%</b> are applied to the numbers below.</p>` : '';
  const layers = plan.layersUsed.map((k) => { const s = effectiveSettings(app.project.layerSettings[k], adj); const L = app.layerInfo.layers.find((x) => x.key === k); return `<li>${L?.kind === 'image' ? 'Photo' : esc(colorName(L?.color || '#000'))}: ${MODES[s.mode].label}, ${s.power}% at ${s.speed} mm/min${s.passes > 1 ? `, ${s.passes} passes` : ''}</li>`; }).join('');
  const r = await dialog(`<h2>Ready to start?</h2>
    <p class="hint">Material: <b>${esc(app.material().name)}</b>. Estimated time <b>${fmtTime(plan.est.seconds)}</b>. Stay with the machine while it runs; you can press <b>Stop</b> or <b>Esc</b> at any time.</p>
    ${adjNote}<ul class="hint">${layers}</ul>
    ${lm !== undefined && String(lm) !== '1' ? '<div class="warn err">Laser mode looks off ($32=0). See the Machine tab before starting.</div>' : ''}
    ${rst ? `<div class="warn">Rotary (${rst.mode === 'h' ? 'Horizontal' : 'Vertical'}), ${rst.dia} mm object. The job starts where the laser is pointing now: that spot becomes the design's ${rst.origin === 'center' ? 'centre' : 'lower-left corner'}. ${esc(travelNote(plan.box, rst))}</div>
    <label class="check"><input type="checkbox" required> The object sits level on the rollers and the laser is focused on its top</label>
    <label class="check"><input type="checkbox" required> The laser is pointing at the start spot (use Laser dot in the Machine tab to aim) and I’ve run Frame</label>
    <label class="check"><input type="checkbox" required> Lid is closed and ventilation is on</label>` : `<label class="check"><input type="checkbox" required> Lid is closed and the material is flat</label>
    <label class="check"><input type="checkbox" required> Laser height is focused for this material</label>
    <label class="check"><input type="checkbox" required> Ventilation is on, and I’ve run Frame to check the position</label>`}
    <div class="actions"><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="go">Start</button></div>`);
  if (r.value !== 'go') return;
  const g = app.makeGcode(plan.ops, plan.box, jobName());
  app.runningJob = { name: jobName(), estimate: plan.est.seconds, parts: plan.est.parts, startedAt: Date.now() };
  try { await machine.act({ action: 'job', gcode: g, name: jobName(), ...app.jobOpts() }); } catch { app.runningJob = null; }
};

$('#btnPause').onclick = () => machine.act({ action: machine.state.paused || /^(Hold|Door)/i.test(machine.state.status?.state || '') ? 'resume' : 'pause' });
$('#btnStop').onclick = () => { machine.act({ action: 'stop' }); toast('Stop sent: laser off, motion stopped.'); };

function updateJobButtons() {
  if (!machine) return;
  const job = machine.state.job, conn = machine.connected;
  $('#btnStop').hidden = !conn;
  $('#btnPause').hidden = !job;
  const held = machine.state.paused || /^(Hold|Door)/i.test(machine.state.status?.state || '');
  $('#btnPause').textContent = held ? 'Resume' : 'Pause';
  const nothing = app.calibOverlay ? !calib?.test : !app.project.objects.length;
  $('#btnStart').disabled = !!job || nothing;
  $('#btnFrame').disabled = !!job || nothing || !conn;
  $('#jobBar').hidden = !job;
  if (job) {
    const pct = job.total ? job.done / job.total : 0;
    $('#jobProgress').style.width = `${(pct * 100).toFixed(1)}%`;
    const el = (Date.now() - job.startedAt) / 1000;
    const est = app.runningJob && job.name === app.runningJob.name ? app.runningJob.estimate : null;
    const remain = est ? Math.max(0, est * (1 - pct)) : pct > 0.02 ? el / pct - el : null;
    $('#jobText').textContent = `${job.name}: ${Math.round(pct * 100)}% · ${fmtTime(el)}${remain != null ? ` · ~${fmtTime(remain)} left` : ''}`;
    const st = machine.state.status?.state || '';
    if (!machine.state.paused && /^(Hold|Door)/i.test(st)) $('#jobText').textContent = /^Door:[12]/i.test(st) ? 'Lid open: close it, then press Resume' : 'Machine is waiting: press Resume';
  }
}
setInterval(updateJobButtons, 1000);

async function onJobEnd(j) {
  updateJobButtons();
  const back = j.returning ? ' Moving the head back to where it started.' : '';
  if (j.name === 'Frame') { if (!j.ok) toast(`Frame stopped.${back}`, back ? '' : 'warn'); return; }
  if (j.ok) {
    const rj = app.runningJob;
    toast(`${j.name} finished in ${fmtTime(j.seconds)}${rj ? ` (estimate was ${fmtTime(rj.estimate)})` : ''}.`);
    if (/^Calibration/.test(j.name)) { app.showTab('calibrate'); toast('Test finished. Now tell the app which squares look right in the Results box.', '', 8000); }
    if (rj) {
      const log = await store.get('joblog', []);
      log.push({ name: j.name, estimated: Math.round(rj.estimate), actual: j.seconds, parts: rj.parts, at: new Date().toISOString() });
      await store.set('joblog', log.slice(-500));
      app.estModel = learnEstimates(log);
      renderEstHint(); refreshPlan();
    }
  } else toast(`Job stopped: ${j.reason}.${back}`, 'err');
  app.runningJob = null;
}

// ---------- settings dialog ----------

$('#btnSettings').onclick = async () => {
  const m = app.settings.machine;
  const info = await api('/api/info').catch(() => ({}));
  const em = app.estModel;
  const r = await dialog(`<h2>Settings</h2>
    <div class="grid2">
      <label>Work area width (mm)<input name="bedW" type="number" value="${m.bedW}" min="10" max="2000"></label>
      <label>Work area depth (mm)<input name="bedH" type="number" value="${m.bedH}" min="10" max="2000"></label>
      <label>Machine origin (0,0)<select name="origin"><option value="front-left" ${m.origin !== 'rear-left' ? 'selected' : ''}>Front-left (usual)</option><option value="rear-left" ${m.origin === 'rear-left' ? 'selected' : ''}>Back-left</option></select></label>
      <label>Max power value (GRBL $30)<input name="smax" type="number" value="${m.smax}" min="1" max="100000"></label>
      <label>Travel speed for estimates (mm/min)<input name="travelSpeed" type="number" value="${m.travelSpeed}" min="100"></label>
      <label>Photo overscan (mm)<input name="overscan" type="number" step="0.5" value="${m.overscan}" min="0" max="10"></label>
      <label>Frame speed (mm/min)<input name="frameSpeed" type="number" value="${m.frameSpeed}" min="100"></label>
      <label>Laser dot power (%)<input name="dotPower" type="number" step="0.1" value="${m.dotPower ?? 1}" min="0.1" max="3" title="Used by Frame → Laser dot and the Laser dot button. Lowest that you can see."></label>
      <label>SVG pixel size<select name="svgPPI"><option value="auto" ${app.settings.svgPPI === 'auto' ? 'selected' : ''}>Automatic</option><option value="96" ${app.settings.svgPPI === '96' ? 'selected' : ''}>96 per inch (Inkscape, web)</option><option value="72" ${app.settings.svgPPI === '72' ? 'selected' : ''}>72 per inch (Illustrator)</option></select></label>
      <label>Laser power mode<select name="constantPower"><option value="0" ${!m.constantPower ? 'selected' : ''}>Dynamic, M4 (recommended)</option><option value="1" ${m.constantPower ? 'selected' : ''}>Constant, M3</option></select></label>
    </div>
    <label class="check"><input type="checkbox" name="returnHome" ${m.returnHome !== false ? 'checked' : ''}> Move the head back to 0,0 when a job finishes</label>
    <p class="hint">Time estimate learning: ${em.n ? `${em.n} jobs; outlines ×${em.v.toFixed(2)}, fills/photos ×${em.r.toFixed(2)}, travel ×${em.t.toFixed(2)}` : 'no finished jobs yet'}.
    <button class="btn small ghost" value="resetest" formnovalidate>Reset learning</button></p>
    <p class="hint">Your projects, presets and materials are saved in:<br><code>${esc(info.dataDir || '')}</code></p>
    <div class="actions"><button class="btn ghost" value="reveal" formnovalidate>Show data folder</button><span class="spacer"></span><button class="btn" value="" formnovalidate>Cancel</button><button class="btn primary" value="save">Save</button></div>`);
  if (r.value === 'reveal') { api('/api/reveal-data', { method: 'POST' }); return; }
  if (r.value === 'resetest') { await store.set('joblog', []); app.estModel = { ...DEFAULT_MODEL }; renderEstHint(); refreshPlan(); toast('Estimate learning reset'); return; }
  if (r.value !== 'save') return;
  const d = r.data;
  for (const k of ['bedW', 'bedH', 'smax', 'travelSpeed', 'overscan', 'frameSpeed', 'dotPower']) if (d[k] !== '' && !Number.isNaN(Number(d[k]))) m[k] = Number(d[k]);
  m.dotPower = Math.min(3, Math.max(0.1, m.dotPower || 1));
  m.origin = d.origin; m.constantPower = d.constantPower === '1'; m.returnHome = !!d.returnHome;
  app.settings.svgPPI = d.svgPPI;
  app.saveSettings();
  bed.fit(); app.changed(true);
  toast('Settings saved');
};

// ---------- file drop / import ----------

$('#btnImport').onclick = () => $('#fileInput').click();
$('#fileInput').onchange = async (e) => {
  for (const f of e.target.files) await addDesign(f.name, await f.arrayBuffer(), { kind: 'upload', name: f.name });
  e.target.value = '';
};
const wrap = $('#canvasWrap');
wrap.addEventListener('dragover', (e) => { e.preventDefault(); wrap.classList.add('dragging'); });
wrap.addEventListener('dragleave', (e) => { if (!wrap.contains(e.relatedTarget)) wrap.classList.remove('dragging'); });
wrap.addEventListener('drop', async (e) => {
  e.preventDefault(); wrap.classList.remove('dragging');
  const at = bed.toMM(e);
  for (const f of e.dataTransfer.files) {
    if (!SUPPORTED.includes(extOf(f.name)) && extOf(f.name) !== 'eps') { toast(`${f.name}: unsupported file type`, 'err'); continue; }
    await addDesign(f.name, await f.arrayBuffer(), { kind: 'upload', name: f.name }, at);
  }
});
$('#bed').addEventListener('contextmenu', (e) => e.preventDefault());
$('#btnZoomIn').onclick = () => bed.zoomBy(1.25);
$('#btnZoomOut').onclick = () => bed.zoomBy(0.8);
$('#btnZoomFit').onclick = () => bed.fit();

// ---------- keyboard ----------

document.addEventListener('keydown', (e) => {
  const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName) || $('#dlg').open;
  const ms = machine?.state;
  if (e.key === 'Escape' && ms && (ms.job || ms.pointer || /^(Run|Jog|Hold)/.test(ms.status?.state || ''))) { e.preventDefault(); $('#btnStop').click(); return; }
  if (typing) return;
  const cmd = e.metaKey || e.ctrlKey;
  const k = e.key.toLowerCase();
  if (cmd && k === 'z') { e.preventDefault(); return e.shiftKey ? redo() : undo(); }
  if (cmd && k === 'y') { e.preventDefault(); return redo(); }
  if (cmd && k === 'd') { e.preventDefault(); return duplicate(); }
  if (cmd && k === 'c') { e.preventDefault(); return copySel(); }
  if (cmd && k === 'v') { e.preventDefault(); return paste(); }
  if (cmd && k === 'a') { e.preventDefault(); return app.select(app.project.objects.map((o) => o.id)); }
  if (!cmd && k === 't') { e.preventDefault(); return addText(); }
  if (e.key === 'Escape') return app.select([]);
  const l = app.selection();
  if ((e.key === 'Delete' || e.key === 'Backspace') && l.length) { e.preventDefault(); removeSelected(); }
  const step = e.shiftKey ? 10 : e.altKey ? 0.1 : 1;
  const moves = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] };
  if (moves[e.key] && l.length) { e.preventDefault(); softCheckpoint(); moveGroup(l, ...moves[e.key]); app.changed(true); }
});

$$('.tab').forEach((t) => t.onclick = () => app.showTab(t.dataset.tab));
const setViewSeg = segmented($('#viewMode'), 'design', (v) => setViewMode(v));
function updatePreviewBar() {
  const show = app.viewMode === 'toolpath' && !app.calibOverlay;
  $('#previewBar').hidden = !show;
  if (!show) app.preview?.pause();
}
async function setViewMode(v) {
  app.viewMode = v; setViewSeg(v); updatePreviewBar();
  if (v === 'toolpath') await refreshPlan();
  bed.draw();
}
// "Preview job": switch to the preview and play it from the start.
async function playPreview() {
  if (app.calibOverlay) app.showTab('library');
  await setViewMode('toolpath');
  if (!app.plan?.ops.length) { toast('Nothing to preview yet. Add a design and set at least one colour to engrave or cut.', 'warn'); return; }
  app.preview.pause(); app.preview.t = null; app.preview.play();
}
$('#btnPreview').onclick = () => playPreview();

// ---------- start-up ----------

async function init() {
  const s = await store.get('settings', null);
  if (s) {
    app.settings = { ...structuredClone(DEFAULT_SETTINGS), ...s };
    for (const k of ['machine', 'connection', 'matching']) app.settings[k] = { ...DEFAULT_SETTINGS[k], ...(s[k] || {}) };
    app.settings.machine.rotary = { ...ROTARY_DEFAULTS, ...(s.machine?.rotary || {}) };
    // v2: Horizontal rotary is mirrored by default (confirmed on a real ARR).
    if ((s.settingsVersion || 1) < 2) app.settings.machine.rotary.mirrorH = true;
    app.settings.settingsVersion = SETTINGS_VERSION;
  }
  app.presets = [...BUILTIN_PRESETS, ...(await store.get('presets', []))];
  const saved = await store.get('materials', []);
  app.materials = [...BUILTIN_MATERIALS.map((b) => saved.find((m) => m.id === b.id) || structuredClone(b)), ...saved.filter((m) => !BUILTIN_MATERIALS.some((b) => b.id === m.id))];
  const proj = await store.get('project', null);
  if (proj?.objects) app.project = { ...app.project, ...proj, stock: { ...DEFAULT_STOCK, ...(proj.stock || {}) }, rotary: { ...PROJECT_ROTARY_DEFAULTS, ...(proj.rotary || {}) } };
  app.estModel = learnEstimates(await store.get('joblog', []));
  fonts = await fontIndex().catch(() => []);
  if (/Win/i.test(navigator.platform)) for (const el of document.querySelectorAll('[title]')) el.title = el.title.replace(/⇧⌘/g, 'Ctrl+Shift+').replace(/⌘/g, 'Ctrl+');
  api('/api/info').then((i) => { $('#appVersion').textContent = `v${i.version}`; document.title = `Emberline ${i.version}`; }).catch(() => {});

  bed = new Bed($('#bed'), app);
  app.preview = new Preview(app, { play: $('#pvPlay'), seek: $('#pvSeek'), time: $('#pvTime'), speed: $('#pvSpeed'), status: $('#pvStatus') }, () => bed.draw());
  library = new Library(openLibraryFile);
  machine = new MachinePanel(app);
  calib = new Calibrator(app, machine);
  await calib.init();
  renderPresets(); initMatching(); renderMaterial(); renderEstHint(); renderSliders();
  setRotSeg = segmented($('#rotMode'), app.project.rotary.mode, (v) => setRotaryMode(v));
  renderRotary();
  $('#frameMode').value = app.settings.frameMode || 'off';
  rebuildLayers(); renderObjBar(); updateUndo();
  bed.resize();
  refreshPlan();
  library.init().catch((e) => toast(e.message, 'err'));
  window.emberline = app; // handy for troubleshooting in the browser console
  // Menu commands from the desktop app. Returns 'native' when a text box has focus, so the
  // menu does the normal text undo/copy/paste there instead.
  app.command = (name) => {
    const typing = /INPUT|SELECT|TEXTAREA/.test(document.activeElement?.tagName) || $('#dlg').open;
    const textCmds = ['undo', 'redo', 'cut', 'copy', 'paste', 'selectAll'];
    if (typing && textCmds.includes(name)) return 'native';
    const click = (id) => { const el = $(id); if (el && !el.disabled && !el.hidden) el.click(); };
    const actions = {
      undo, redo, duplicate, copy: copySel, paste, cut: () => { copySel(); removeSelected(); },
      selectAll: () => app.select(app.project.objects.map((o) => o.id)), delete: removeSelected,
      preview: () => playPreview(), design: () => setViewMode('design'),
      import: () => click('#btnImport'), addText, settings: () => click('#btnSettings'), exportGcode: () => click('#btnExport'),
      frame: () => click('#btnFrame'), start: () => click('#btnStart'), stop: () => click('#btnStop'),
      zoomFit: () => bed.fit(), zoomIn: () => click('#btnZoomIn'), zoomOut: () => click('#btnZoomOut'),
      tab: (t) => app.showTab(t),
    };
    const [cmd, arg] = String(name).split(':');
    actions[cmd]?.(arg);
    return 'done';
  };
}
init();
