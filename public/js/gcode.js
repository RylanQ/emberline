// Toolpath planning and GRBL G-code output.
// Plans in bed coordinates (mm, origin top-left / back-left, y down), then maps to machine coordinates.
import { apply, invert, mul, emptyBox, addPt } from './geom.js';
import { imagePixels, processImage } from './imageproc.js';
import { objectMatrix } from './project.js';
import { sortLayers } from './layers.js';

// ---------- path collection ----------

function transformSub(sp, m) {
  const out = new Array(sp.pts.length);
  for (let i = 0; i < sp.pts.length; i += 2) { const [x, y] = apply(m, sp.pts[i], sp.pts[i + 1]); out[i] = x; out[i + 1] = y; }
  return { pts: out, closed: sp.closed };
}

// For each layer key: { lines: [{pts,closed}], fills: [[{pts,closed}...] per element], images: [{obj, im, m}] }
const SWAP = [0, 1, 1, 0, 0, 0]; // exchanges x and y
export function collectGeometry(objects, keyOf, swap = false) {
  const geo = new Map();
  const bucket = (k) => { if (!geo.has(k)) geo.set(k, { lines: [], fills: [], images: [] }); return geo.get(k); };
  for (const o of objects) {
    const m = swap ? mul(SWAP, objectMatrix(o)) : objectMatrix(o);
    for (const p of o.design.paths) {
      const subs = p.subpaths.map((s) => transformSub(s, m));
      if (p.stroke) bucket(keyOf('stroke', p.stroke)).lines.push(...subs);
      if (p.fill) { const b = bucket(keyOf('fill', p.fill)); b.fills.push(subs); b.lines.push(...subs.map((s) => ({ ...s, closed: true }))); }
    }
    for (const im of o.design.images || []) bucket(`image|${o.id}`).images.push({ obj: o, im, m });
  }
  return geo;
}

// ---------- ordering ----------

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 2; i < pts.length; j = i, i += 2) {
    const xi = pts[i], yi = pts[i + 1], xj = pts[j], yj = pts[j + 1];
    if ((yi > y) !== (yj > y) && x < (xj - xi) * (y - yi) / (yj - yi) + xi) inside = !inside;
  }
  return inside;
}
function boxOf(pts) { const b = emptyBox(); for (let i = 0; i < pts.length; i += 2) addPt(b, pts[i], pts[i + 1]); return b; }

// Greedy nearest-neighbour ordering; open paths may be reversed, closed paths may start at any vertex.
export function orderPaths(paths, start) {
  const left = paths.slice();
  const out = [];
  let [cx, cy] = start;
  while (left.length) {
    let bi = 0, bd = Infinity, bmode = 0;
    for (let i = 0; i < left.length; i++) {
      const p = left[i].pts, n = p.length;
      const d0 = (p[0] - cx) ** 2 + (p[1] - cy) ** 2;
      if (d0 < bd) { bd = d0; bi = i; bmode = 0; }
      if (!left[i].closed) {
        const d1 = (p[n - 2] - cx) ** 2 + (p[n - 1] - cy) ** 2;
        if (d1 < bd) { bd = d1; bi = i; bmode = 1; }
      } else if (n <= 400) { // try starting at the nearest vertex for small closed shapes
        for (let k = 2; k < n; k += 2) { const d = (p[k] - cx) ** 2 + (p[k + 1] - cy) ** 2; if (d < bd) { bd = d; bi = i; bmode = 2 + k; } }
      }
    }
    const sel = left.splice(bi, 1)[0];
    let pts = sel.pts;
    if (bmode === 1) { const r = []; for (let i = pts.length - 2; i >= 0; i -= 2) r.push(pts[i], pts[i + 1]); pts = r; }
    else if (bmode >= 2) { const k = bmode - 2; pts = pts.slice(k).concat(pts.slice(0, k)); }
    out.push({ pts, closed: sel.closed });
    cx = pts[sel.closed ? 0 : pts.length - 2]; cy = pts[sel.closed ? 1 : pts.length - 1];
  }
  return out;
}

// Cuts: inner shapes before the shapes that contain them, so parts don't drop out early.
function orderCuts(paths, start) {
  const info = paths.map((p) => ({ p, b: boxOf(p.pts), depth: 0 }));
  for (const a of info) {
    if (!a.p.closed) continue;
    for (const b of info) {
      if (a === b || !b.p.closed) continue;
      if (a.b.minX >= b.b.minX && a.b.maxX <= b.b.maxX && a.b.minY >= b.b.minY && a.b.maxY <= b.b.maxY &&
          (a.b.maxX - a.b.minX) * (a.b.maxY - a.b.minY) < (b.b.maxX - b.b.minX) * (b.b.maxY - b.b.minY) &&
          pointInPoly(a.p.pts[0], a.p.pts[1], b.p.pts)) a.depth++;
    }
  }
  const depths = [...new Set(info.map((i) => i.depth))].sort((x, y) => y - x);
  const out = [];
  let pos = start;
  for (const d of depths) {
    const group = orderPaths(info.filter((i) => i.depth === d).map((i) => i.p), pos);
    out.push(...group);
    const last = group[group.length - 1];
    pos = last.closed ? [last.pts[0], last.pts[1]] : [last.pts[last.pts.length - 2], last.pts[last.pts.length - 1]];
  }
  return out;
}

// ---------- fill scanlines ----------

export function scanlineFill(elements, interval) {
  // elements: array of arrays of subpaths; even-odd inside an element, union across elements.
  const box = emptyBox();
  for (const el of elements) for (const sp of el) for (let i = 0; i < sp.pts.length; i += 2) addPt(box, sp.pts[i], sp.pts[i + 1]);
  if (!(box.minY < box.maxY)) return [];
  const rows = Math.floor((box.maxY - box.minY) / interval) + 1;
  if (rows > 20000) throw new Error('Fill is too dense: increase the line interval.');
  const perRow = Array.from({ length: rows }, () => []);
  elements.forEach((el) => {
    const rowHits = new Map();
    for (const sp of el) {
      const p = sp.pts, n = p.length;
      for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        let x0 = p[i], y0 = p[i + 1], x1 = p[j], y1 = p[j + 1];
        if (y0 === y1) continue;
        if (y0 > y1) { [x0, x1] = [x1, x0]; [y0, y1] = [y1, y0]; }
        const r0 = Math.max(0, Math.ceil((y0 - box.minY) / interval - 0.5));
        for (let r = r0; r < rows; r++) {
          const y = box.minY + (r + 0.5) * interval;
          if (y >= y1) break;
          if (y < y0) continue;
          const x = x0 + (y - y0) * (x1 - x0) / (y1 - y0);
          if (!rowHits.has(r)) rowHits.set(r, []);
          rowHits.get(r).push(x);
        }
      }
    }
    for (const [r, xs] of rowHits) {
      xs.sort((a, b) => a - b);
      for (let k = 0; k + 1 < xs.length; k += 2) if (xs[k + 1] - xs[k] > 1e-4) perRow[r].push([xs[k], xs[k + 1]]);
    }
  });
  const out = [];
  for (let r = 0; r < rows; r++) {
    const segs = perRow[r];
    if (!segs.length) continue;
    segs.sort((a, b) => a[0] - b[0]);
    const merged = [segs[0].slice()];
    for (let k = 1; k < segs.length; k++) {
      const last = merged[merged.length - 1];
      if (segs[k][0] <= last[1] + 1e-4) last[1] = Math.max(last[1], segs[k][1]);
      else merged.push(segs[k].slice());
    }
    out.push({ y: box.minY + (r + 0.5) * interval, segs: merged });
  }
  return out;
}

// ---------- raster images ----------

// Shared with the on-screen preview so the burn matches what you see.
const procCache = new Map();
export async function processedImage(obj, im, s) {
  const d = obj.design;
  const bw = im.w * (d.width ? obj.w / d.width : 1), bh = im.h * (d.height ? obj.h / d.height : 1);
  const key = JSON.stringify([obj.id, im.pxW, im.pxH, im.dataUrl.length, bw.toFixed(2), bh.toFixed(2), s.power, s.minPower, s.interval, s.imageMode, s.threshold, s.brightness, s.contrast, s.gamma, s.invert]);
  if (procCache.has(key)) return procCache.get(key);
  const px = await imagePixels(im);
  const res = processImage(px, im, s, bw, bh);
  if (procCache.size > 30) procCache.clear();
  procCache.set(key, res);
  return res;
}

// ---------- planning ----------

// Returns { ops:[{t:'move'|'burn', x,y, p:power%, f}], box, layersUsed, warnings }
// Quality and Darkness sliders: applied to every engraving layer at planning time.
export const QUALITY_STEPS = [
  { name: 'Draft', f: 1.6 }, { name: 'Fast', f: 1.25 }, { name: 'Normal', f: 1 }, { name: 'Fine', f: 0.8 }, { name: 'Best', f: 0.6 },
];
export function effectiveSettings(s, adjust) {
  if (!adjust || s.mode === 'cut' || s.mode === 'off') return s;
  const q = QUALITY_STEPS[(adjust.quality ?? 0) + 2]?.f ?? 1;
  const dark = 1 + (adjust.darkness || 0) / 100;
  // Quality: speed and power move together, so the energy per mm (darkness) stays the same.
  let speed = s.speed * q, k = q * dark;
  let power = s.power * k;
  if (power > 100) { speed *= 100 / power; k *= 100 / power; power = 100; } // can't exceed 100%: go slower instead
  speed = Math.max(20, Math.min(12000, speed));
  const out = { ...s, power: Math.round(power * 10) / 10, speed: Math.round(speed) };
  if (s.minPower) out.minPower = Math.round(Math.min(power, s.minPower * k) * 10) / 10;
  return out;
}

// opts.swap: plan with x and y exchanged (used in rotary Vertical mode so fills and photos
// scan along the object instead of spinning it back and forth on every line).
export async function planJob(objects, layerInfo, layerSettings, machine, adjust, opts = {}) {
  const { layers, keyOf } = layerInfo;
  if (opts.swap) machine = { ...machine, bedW: machine.bedH, bedH: machine.bedW };
  const geo = collectGeometry(objects, keyOf, !!opts.swap);
  const ordered = sortLayers(layers, layerSettings).filter((L) => layerSettings[L.key] && layerSettings[L.key].mode !== 'off');
  const ops = [];
  const used = [];
  const sections = []; // which run of moves belongs to which layer (for the preview)
  let pos = machine.origin === 'rear-left' ? [0, 0] : [0, machine.bedH];
  const move = (x, y) => { ops.push({ t: 'move', x, y }); pos = [x, y]; };
  const burn = (x, y, p, f, k = 'v') => { ops.push({ t: 'burn', x, y, p, f, k }); pos = [x, y]; };

  for (const L of ordered) {
    const s = effectiveSettings(layerSettings[L.key], adjust);
    const g = geo.get(L.key);
    if (!g) continue;
    const startOps = ops.length;
    const passes = Math.max(1, Math.round(s.passes || 1));
    if (s.mode === 'line' || s.mode === 'cut') {
      if (!g.lines.length) continue;
      for (let pass = 0; pass < passes; pass++) {
        const seq = s.mode === 'cut' ? orderCuts(g.lines, pos) : orderPaths(g.lines, pos);
        for (const p of seq) {
          move(p.pts[0], p.pts[1]);
          for (let i = 2; i < p.pts.length; i += 2) burn(p.pts[i], p.pts[i + 1], s.power, s.speed);
          if (p.closed) burn(p.pts[0], p.pts[1], s.power, s.speed);
        }
      }
    } else if (s.mode === 'fill') {
      if (!g.fills.length) continue;
      const rows = scanlineFill(g.fills, Math.max(0.02, s.interval || 0.1));
      for (let pass = 0; pass < passes; pass++) {
        let dir = 1;
        for (const row of rows) {
          const segs = dir > 0 ? row.segs : row.segs.slice().reverse();
          for (const [a, b] of segs) {
            const [x0, x1] = dir > 0 ? [a, b] : [b, a];
            move(x0, row.y); burn(x1, row.y, s.power, s.speed, 'r');
          }
          dir = -dir;
        }
      }
    } else if (s.mode === 'image') {
      for (const { obj, im, m } of g.images) {
        const res = await processedImage(obj, im, s);
        // grid cell (c, r) -> bed mm
        const full = mul(m, [im.w / res.cols, 0, 0, im.h / res.rows, im.x, im.y]);
        const inv = invert(full);
        const b = emptyBox();
        for (const [u, v] of [[0, 0], [res.cols, 0], [0, res.rows], [res.cols, res.rows]]) { const q = apply(full, u, v); addPt(b, q[0], q[1]); }
        const step = Math.max(0.03, s.interval || 0.1);
        const over = machine.overscan ?? 2;
        let dir = 1;
        for (let pass = 0; pass < passes; pass++) {
          for (let y = b.minY + step / 2; y < b.maxY; y += step) {
            const n = Math.ceil((b.maxX - b.minX) / step);
            const vals = new Array(n);
            let any = false;
            for (let k = 0; k < n; k++) {
              const [u, v] = apply(inv, b.minX + (k + 0.5) * step, y);
              let pw = 0;
              if (u >= 0 && v >= 0 && u < res.cols && v < res.rows) pw = res.power[Math.floor(v) * res.cols + Math.floor(u)];
              vals[k] = Math.round(pw * 10) / 10;
              if (pw > 0) any = true;
            }
            if (!any) continue;
            const first = vals.findIndex((v) => v > 0), last = n - 1 - [...vals].reverse().findIndex((v) => v > 0);
            const xAt = (k) => b.minX + k * step;
            const startX = (dir > 0 ? xAt(first) : xAt(last + 1)) - over * dir;
            move(machine.noClamp ? startX : Math.min(Math.max(startX, 0), machine.bedW), y);
            burn(dir > 0 ? xAt(first) : xAt(last + 1), y, 0, s.speed, 'r');
            let k = dir > 0 ? first : last;
            while (dir > 0 ? k <= last : k >= first) {
              const v = vals[k];
              let k2 = k;
              while ((dir > 0 ? k2 + 1 <= last : k2 - 1 >= first) && vals[k2 + dir] === v) k2 += dir;
              burn(dir > 0 ? xAt(k2 + 1) : xAt(k2), y, v, s.speed, 'r');
              k = k2 + dir;
            }
            const endX = (dir > 0 ? xAt(last + 1) : xAt(first)) + over * dir;
            burn(machine.noClamp ? endX : Math.min(Math.max(endX, 0), machine.bedW), y, 0, s.speed, 'r');
            dir = -dir;
          }
        }
      }
    }
    if (ops.length > startOps) { used.push(L.key); sections.push({ start: startOps, end: ops.length, key: L.key, mode: s.mode, color: L.color, name: L.name || '' }); }
  }

  if (opts.swap) for (const o of ops) { const t = o.x; o.x = o.y; o.y = t; }
  const box = emptyBox();
  for (const o of ops) if (o.t === 'burn' && o.p > 0) addPt(box, o.x, o.y);
  return { ops, box, layersUsed: used, sections };
}

// ---------- estimates ----------

// Raw time in three parts (vector burning, raster/fill rows, travel), then a learned
// correction for each part turns it into the estimate. See learnEstimates().
// Walks the moves and works out how long each takes (before the learned corrections).
// each(i, kind, seconds, mm): kind is 't' travel, 'r' raster burn, 'v' vector burn.
function walkTimes(ops, machine, each) {
  let x = 0, y = machine.origin === 'rear-left' ? 0 : machine.bedH;
  let px = 0, py = 0, prevMove = true;
  const rapid = machine.travelSpeed || 3000;
  const accel = machine.accel || 1000; // mm/s² (a guess; the learning corrects for it)
  for (let i = 0; i < ops.length; i++) {
    const o = ops[i];
    const dx = o.x - x, dy = o.y - y, d = Math.hypot(dx, dy);
    if (o.t === 'move') {
      each(i, 't', d > 0 ? d / (rapid / 60) + Math.min(0.2, (rapid / 60) / accel) : 0, d);
      prevMove = true;
    } else if (d > 0) {
      const v = o.f / 60;
      // corners and starts cost an acceleration ramp
      const turn = Math.min(1, prevMove ? 1 : Math.max(0, 1 - (dx * px + dy * py) / (d * Math.hypot(px, py) || 1)));
      // From a stop: speed up and slow down again (never reaching full speed on short moves).
      const fromStop = d >= v * v / accel ? d / v + v / accel : 2 * Math.sqrt(d / accel);
      each(i, o.k === 'r' ? 'r' : 'v', turn * fromStop + (1 - turn) * (d / v), d);
      px = dx; py = dy; prevMove = false;
    } else each(i, 'v', 0, 0);
    x = o.x; y = o.y;
  }
}

export function estimate(ops, machine, model) {
  let burnDist = 0, travelDist = 0, tV = 0, tR = 0, tT = 0;
  walkTimes(ops, machine, (_i, kind, t, d) => {
    if (kind === 't') { tT += t; travelDist += d; } else { burnDist += d; if (kind === 'r') tR += t; else tV += t; }
  });
  const m = model || DEFAULT_MODEL;
  return { seconds: tV * m.v + tR * m.r + tT * m.t, parts: { v: tV, r: tR, t: tT }, burnDist, travelDist };
}

// For the job preview: the time (seconds from the start) at which each move finishes, using the
// same sums as estimate(), so the preview's clock ends on the estimated time.
export function opTimes(ops, machine, model) {
  const m = model || DEFAULT_MODEL;
  const times = new Float64Array(ops.length);
  let acc = 0;
  walkTimes(ops, machine, (i, kind, t) => { acc += t * m[kind]; times[i] = acc; });
  return times;
}

// Where the head is at time t: the move in progress (i), how far through it (0–1), and the spot.
// start is where the head is before the first move.
export function locateTime(ops, times, t, start) {
  const n = ops.length;
  if (!n) return { i: 0, frac: 0, x: start[0], y: start[1], done: true };
  if (t >= times[n - 1]) return { i: n - 1, frac: 1, x: ops[n - 1].x, y: ops[n - 1].y, done: true };
  let lo = 0, hi = n - 1;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (times[mid] > t) hi = mid; else lo = mid + 1; }
  const t0 = lo ? times[lo - 1] : 0, span = times[lo] - t0;
  const frac = span > 0 ? Math.min(1, Math.max(0, (t - t0) / span)) : 1;
  const [x0, y0] = lo ? [ops[lo - 1].x, ops[lo - 1].y] : start;
  return { i: lo, frac, x: x0 + (ops[lo].x - x0) * frac, y: y0 + (ops[lo].y - y0) * frac, done: false };
}

export const DEFAULT_MODEL = { v: 1.1, r: 1.1, t: 1.1, n: 0 };

// Fit the three correction factors to finished jobs (ridge regression towards the defaults,
// recent jobs count more). Needs a few jobs before it moves far from the defaults.
export function learnEstimates(log) {
  const jobs = log.filter((j) => j.parts && j.actual >= 10 && j.actual < 6 * 3600).slice(-40);
  if (!jobs.length) return { ...DEFAULT_MODEL };
  const prior = [DEFAULT_MODEL.v, DEFAULT_MODEL.r, DEFAULT_MODEL.t];
  const A = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], bv = [0, 0, 0];
  jobs.forEach((j, i) => {
    const w = Math.pow(0.93, jobs.length - 1 - i) / Math.max(1, j.actual); // relative error, recency weighted
    const xv = [j.parts.v, j.parts.r, j.parts.t];
    for (let a = 0; a < 3; a++) { bv[a] += w * xv[a] * j.actual; for (let b = 0; b < 3; b++) A[a][b] += w * xv[a] * xv[b]; }
  });
  const scale = (A[0][0] + A[1][1] + A[2][2]) / 3 || 1;
  const lam = scale * 0.15;
  for (let a = 0; a < 3; a++) { A[a][a] += lam; bv[a] += lam * prior[a]; }
  const sol = solve3(A, bv) || prior;
  const c = (v) => Math.min(4, Math.max(0.5, v));
  return { v: c(sol[0]), r: c(sol[1]), t: c(sol[2]), n: jobs.length };
}

function solve3(A, b) {
  const M = A.map((r, i) => [...r, b[i]]);
  for (let i = 0; i < 3; i++) {
    let p = i; for (let r = i + 1; r < 3; r++) if (Math.abs(M[r][i]) > Math.abs(M[p][i])) p = r;
    if (Math.abs(M[p][i]) < 1e-12) return null;
    [M[i], M[p]] = [M[p], M[i]];
    for (let r = 0; r < 3; r++) if (r !== i) { const f = M[r][i] / M[i][i]; for (let k = i; k < 4; k++) M[r][k] -= f * M[i][k]; }
  }
  return [M[0][3] / M[0][0], M[1][3] / M[1][1], M[2][3] / M[2][2]];
}

export function fmtTime(s) {
  s = Math.round(s);
  if (s < 60) return `${s} s`;
  const m = Math.floor(s / 60), r = s % 60;
  if (m < 60) return `${m} min ${r.toString().padStart(2, '0')} s`;
  return `${Math.floor(m / 60)} h ${(m % 60).toString().padStart(2, '0')} min`;
}

// ---------- G-code ----------

const f3 = (n) => { const s = n.toFixed(3); return s.replace(/\.?0+$/, '') || '0'; };

// machine.raw: ops are already machine coordinates (rotary). machine.preamble/postamble: extra lines.
export function toGcode(ops, machine, meta = {}) {
  const smax = machine.smax || 1000;
  const mapY = machine.raw ? (y) => y : (y) => (machine.origin === 'rear-left' ? y : machine.bedH - y);
  const out = [];
  out.push('; Emberline job');
  if (meta.name) out.push(`; ${meta.name.replace(/[\r\n;()]/g, ' ')}`);
  out.push(`; generated ${new Date().toISOString()}`);
  out.push('G21 ; millimetres', 'G90 ; absolute coordinates');
  out.push(...(machine.preamble || ['G92.1 ; clear any temporary origin']));
  out.push(`${machine.constantPower ? 'M3' : 'M4'} S0 ; laser on at zero power`);
  let lastF = null, lastS = null, x = null, y = null;
  for (const o of ops) {
    const X = f3(o.x), Y = f3(mapY(o.y));
    if (X === x && Y === y) continue;
    if (o.t === 'move') {
      if (o.f) { out.push(`G1 X${X} Y${Y} S0 F${Math.round(o.f)}`); lastF = Math.round(o.f); } // gentle move (rotary)
      else out.push(`G0 X${X} Y${Y} S0`);
      lastS = 0;
    } else {
      const S = Math.round(Math.max(0, Math.min(100, o.p)) / 100 * smax);
      const F = Math.round(o.f);
      let l = `G1 X${X} Y${Y}`;
      if (S !== lastS) { l += ` S${S}`; lastS = S; }
      if (F !== lastF) { l += ` F${F}`; lastF = F; }
      out.push(l);
    }
    x = X; y = Y;
  }
  out.push('M5 S0 ; laser off');
  if (machine.returnHome !== false && !machine.raw) out.push(`G0 X0 Y${f3(mapY(machine.origin === 'rear-left' ? 0 : machine.bedH))}`);
  out.push(...(machine.postamble || []));
  return out.join('\n') + '\n';
}

// Laser moves that trace a box: laser off (power 0) or a faint visible dot, `loops` times.
export function frameOps(box, power = 0, speed = 3000, loops = 1) {
  const pts = [[box.minX, box.minY], [box.maxX, box.minY], [box.maxX, box.maxY], [box.minX, box.maxY], [box.minX, box.minY]];
  const ops = [{ t: 'move', x: pts[0][0], y: pts[0][1] }];
  for (let l = 0; l < loops; l++) for (const [x, y] of pts.slice(1)) ops.push({ t: 'burn', x, y, p: power, f: speed, k: 'v' });
  return ops;
}

// How many times to go round so “keep tracing” runs for about `seconds`.
export function traceLoops(box, speed, seconds = 120) {
  const per = 2 * ((box.maxX - box.minX) + (box.maxY - box.minY)) / (speed / 60) + 0.6;
  return Math.max(2, Math.min(200, Math.ceil(seconds / Math.max(0.5, per))));
}

export function checkBounds(box, machine) {
  const e = 0.01;
  if (box.minX < -e || box.minY < -e || box.maxX > machine.bedW + e || box.maxY > machine.bedH + e) return `The job goes outside the ${machine.bedW} × ${machine.bedH} mm work area. Move or shrink the design.`;
  return null;
}
