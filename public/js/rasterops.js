// Shape operations done on a fine grid: outline offset (a cut line around a design) and weld
// (merge overlapping shapes into one). Working on a grid makes them robust for any messy
// real-world artwork; the result is traced back into smooth outlines (±0.03 mm or so).
import { objectMatrix } from './project.js';
import { emptyBox, addPt, apply, normalizeDesign } from './geom.js';

function edt1d(f, n, d, v, z) { // Felzenszwalb squared distance transform, in place into d
  let k = 0; v[0] = 0; z[0] = -Infinity; z[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s;
    while (true) { const p = v[k]; s = ((f[q] + q * q) - (f[p] + p * p)) / (2 * q - 2 * p); if (s <= z[k]) { k--; if (k < 0) { k = 0; break; } } else break; }
    k++; v[k] = q; z[k] = s; z[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const p = v[k]; d[q] = (q - p) * (q - p) + f[p]; }
}

// Distance (in pixels) from each pixel to the nearest "inside" pixel.
export function distanceField(inside, W, H) {
  const INF = 1e12, N = Math.max(W, H);
  const g = new Float64Array(W * H);
  const f = new Float64Array(N), d = new Float64Array(N), v = new Int32Array(N), z = new Float64Array(N + 1);
  for (let x = 0; x < W; x++) {
    for (let y = 0; y < H; y++) f[y] = inside[y * W + x] ? 0 : INF;
    edt1d(f, H, d, v, z);
    for (let y = 0; y < H; y++) g[y * W + x] = d[y];
  }
  const out = new Float32Array(W * H);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) f[x] = g[y * W + x];
    edt1d(f, W, d, v, z);
    for (let x = 0; x < W; x++) out[y * W + x] = Math.sqrt(d[x]);
  }
  return out;
}

// Marching squares on a scalar field: returns closed loops where field crosses `level`.
// "Inside" is field < level.
export function traceContours(field, W, H, level) {
  const segs = new Map(); // start key -> [end key, x1,y1,x2,y2]
  const key = (x, y) => `${Math.round(x * 64)},${Math.round(y * 64)}`;
  const lerp = (a, b) => (level - a) / (b - a);
  const edges = [];
  for (let y = 0; y < H - 1; y++) for (let x = 0; x < W - 1; x++) {
    const a = field[y * W + x], b = field[y * W + x + 1], c = field[(y + 1) * W + x + 1], d = field[(y + 1) * W + x];
    let idx = 0;
    if (a < level) idx |= 8; if (b < level) idx |= 4; if (c < level) idx |= 2; if (d < level) idx |= 1;
    if (idx === 0 || idx === 15) continue;
    const T = () => [x + lerp(a, b), y], R = () => [x + 1, y + lerp(b, c)], B = () => [x + lerp(d, c), y + 1], L = () => [x, y + lerp(a, d)];
    // Oriented so the inside is always on the same side, which lets segments chain into loops.
    const add = (p, q) => edges.push(p[0], p[1], q[0], q[1]);
    switch (idx) {
      case 1: add(L(), B()); break; case 2: add(B(), R()); break; case 3: add(L(), R()); break;
      case 4: add(R(), T()); break; case 6: add(B(), T()); break; case 7: add(L(), T()); break;
      case 8: add(T(), L()); break; case 9: add(T(), B()); break; case 11: add(T(), R()); break;
      case 12: add(R(), L()); break; case 13: add(R(), B()); break; case 14: add(B(), L()); break;
      case 5: { const ctr = (a + b + c + d) / 4; if (ctr < level) { add(L(), T()); add(R(), B()); } else { add(L(), B()); add(R(), T()); } break; }
      case 10: { const ctr = (a + b + c + d) / 4; if (ctr < level) { add(B(), L()); add(T(), R()); } else { add(T(), L()); add(B(), R()); } break; }
    }
  }
  for (let i = 0; i < edges.length; i += 4) {
    const k1 = key(edges[i], edges[i + 1]);
    if (!segs.has(k1)) segs.set(k1, []);
    segs.get(k1).push(i);
  }
  const used = new Uint8Array(edges.length / 4);
  const loops = [];
  for (let s = 0; s < edges.length / 4; s++) {
    if (used[s]) continue;
    const pts = [];
    let cur = s, guard = 0;
    while (cur !== -1 && !used[cur] && guard++ < 5e6) {
      used[cur] = 1;
      const i = cur * 4;
      pts.push(edges[i], edges[i + 1]);
      const list = segs.get(key(edges[i + 2], edges[i + 3])) || [];
      cur = -1;
      for (const j of list) if (!used[j / 4]) { cur = j / 4; break; }
    }
    if (pts.length >= 6) loops.push(pts);
  }
  return loops;
}

function simplify(pts, eps) { // Ramer–Douglas–Peucker on a closed loop
  const n = pts.length / 2;
  if (n < 4) return pts;
  const keep = new Uint8Array(n); keep[0] = 1; keep[n - 1] = 1;
  const stack = [[0, n - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const ax = pts[a * 2], ay = pts[a * 2 + 1], bx = pts[b * 2], by = pts[b * 2 + 1];
    const dx = bx - ax, dy = by - ay, len = Math.hypot(dx, dy) || 1e-9;
    let md = -1, mi = -1;
    for (let i = a + 1; i < b; i++) {
      // distance to the segment (not the infinite line), so a closed loop whose ends
      // meet is still simplified correctly
      const px = pts[i * 2] - ax, py = pts[i * 2 + 1] - ay;
      const t = len > 1e-9 ? Math.max(0, Math.min(1, (px * dx + py * dy) / (len * len))) : 0;
      const d = Math.hypot(px - t * dx, py - t * dy);
      if (d > md) { md = d; mi = i; }
    }
    if (md > eps) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
  }
  const out = [];
  for (let i = 0; i < n; i++) if (keep[i]) out.push(pts[i * 2], pts[i * 2 + 1]);
  return out;
}

// Rasterise objects (in bed mm) into an antialiased coverage grid.
export function rasterise(objects, pad) {
  const box = emptyBox();
  for (const o of objects) {
    const m = objectMatrix(o);
    for (const p of o.design.paths) for (const sp of p.subpaths) for (let i = 0; i < sp.pts.length; i += 2) { const q = apply(m, sp.pts[i], sp.pts[i + 1]); addPt(box, q[0], q[1]); }
  }
  const w = box.maxX - box.minX + pad * 2, h = box.maxY - box.minY + pad * 2;
  const res = Math.max(0.02, Math.max(w, h) / 2400); // mm per pixel
  const W = Math.ceil(w / res) + 2, H = Math.ceil(h / res) + 2;
  const c = new OffscreenCanvas(W, H);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#000'; ctx.strokeStyle = '#000';
  const ox = box.minX - pad, oy = box.minY - pad;
  for (const o of objects) {
    const m = objectMatrix(o);
    ctx.setTransform(1 / res, 0, 0, 1 / res, -ox / res, -oy / res);
    ctx.transform(...m);
    const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
    for (const p of o.design.paths) {
      const closedPath = new Path2D(), openPath = new Path2D();
      for (const sp of p.subpaths) {
        const tgt = sp.closed || p.fill ? closedPath : openPath;
        tgt.moveTo(sp.pts[0], sp.pts[1]);
        for (let i = 2; i < sp.pts.length; i += 2) tgt.lineTo(sp.pts[i], sp.pts[i + 1]);
        if (sp.closed || p.fill) tgt.closePath();
      }
      ctx.fill(closedPath, 'evenodd');
      ctx.lineWidth = Math.max(res * 1.5, 0.15) / k; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.stroke(openPath);
    }
  }
  const data = ctx.getImageData(0, 0, W, H).data;
  const cov = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) cov[i] = data[i * 4 + 3] / 255;
  return { cov, W, H, res, ox, oy };
}

export function fillHoles(inside, W, H) { // mark everything not reachable from the border as inside
  const seen = new Uint8Array(W * H);
  const stack = [];
  for (let x = 0; x < W; x++) { stack.push(x, (H - 1) * W + x); }
  for (let y = 0; y < H; y++) { stack.push(y * W, y * W + W - 1); }
  while (stack.length) {
    const i = stack.pop();
    if (seen[i] || inside[i]) continue;
    seen[i] = 1;
    const x = i % W, y = (i / W) | 0;
    if (x > 0) stack.push(i - 1); if (x < W - 1) stack.push(i + 1);
    if (y > 0) stack.push(i - W); if (y < H - 1) stack.push(i + W);
  }
  for (let i = 0; i < W * H; i++) if (!seen[i]) inside[i] = 1;
}

function loopsToDesign(loops, g, color, asFill) {
  const subpaths = loops.map((l) => {
    const pts = simplify(l, 0.35);
    for (let i = 0; i < pts.length; i += 2) { pts[i] = g.ox + pts[i] * g.res; pts[i + 1] = g.oy + pts[i + 1] * g.res; }
    return { pts, closed: true };
  }).filter((s) => s.pts.length >= 6);
  return { paths: [{ stroke: asFill ? null : color, fill: asFill ? color : null, subpaths }], images: [], warnings: [] };
}

// A new outline `distance` mm outside the objects (outer edge only unless keepHoles).
export function offsetOutline(objects, distance, { keepHoles = false, color = '#ff0000' } = {}) {
  const g = rasterise(objects, Math.max(1, distance + 1));
  const inside = new Uint8Array(g.W * g.H);
  for (let i = 0; i < inside.length; i++) inside[i] = g.cov[i] >= 0.5 ? 1 : 0;
  if (!keepHoles) fillHoles(inside, g.W, g.H);
  const dist = distanceField(inside, g.W, g.H);
  const loops = traceContours(dist, g.W, g.H, Math.max(0.5, distance / g.res));
  if (!loops.length) throw new Error('Could not make an outline for this selection.');
  const d = loopsToDesign(loops, g, color, false);
  const bedBox = emptyBox();
  for (const s of d.paths[0].subpaths) for (let i = 0; i < s.pts.length; i += 2) addPt(bedBox, s.pts[i], s.pts[i + 1]);
  const design = normalizeDesign(d);
  return { design, cx: (bedBox.minX + bedBox.maxX) / 2, cy: (bedBox.minY + bedBox.maxY) / 2 };
}

// Merge the selected objects' shapes into one.
export function weld(objects) {
  const g = rasterise(objects, 1);
  const field = new Float32Array(g.W * g.H);
  for (let i = 0; i < field.length; i++) field[i] = 1 - g.cov[i];
  const loops = traceContours(field, g.W, g.H, 0.5);
  if (!loops.length) throw new Error('Nothing to weld.');
  const anyFill = objects.some((o) => o.design.paths.some((p) => p.fill));
  const firstColor = objects.flatMap((o) => o.design.paths).map((p) => p.fill || p.stroke).find(Boolean) || '#000000';
  const d = loopsToDesign(loops, g, firstColor, anyFill);
  const bedBox = emptyBox();
  for (const s of d.paths[0].subpaths) for (let i = 0; i < s.pts.length; i += 2) addPt(bedBox, s.pts[i], s.pts[i + 1]);
  const design = normalizeDesign(d);
  return { design, cx: (bedBox.minX + bedBox.maxX) / 2, cy: (bedBox.minY + bedBox.maxY) / 2 };
}
