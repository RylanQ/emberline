// Geometry helpers: matrices, curve flattening, bounding boxes, colours.

export const TOL = 0.01; // flattening tolerance in mm

// Matrix [a,b,c,d,e,f] maps (x,y) -> (a*x + c*y + e, b*x + d*y + f)
export const I = [1, 0, 0, 1, 0, 0];
export function mul(m, n) { // m then... returns m ∘ n (apply n first, then m)
  return [
    m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
    m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
    m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
  ];
}
export function apply(m, x, y) { return [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]; }
export function invert(m) {
  const det = m[0] * m[3] - m[1] * m[2];
  if (!det) return [...I];
  return [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det, (m[2] * m[5] - m[3] * m[4]) / det, (m[1] * m[4] - m[0] * m[5]) / det];
}
export const translate = (x, y) => [1, 0, 0, 1, x, y];
export const scale = (sx, sy = sx) => [sx, 0, 0, sy, 0, 0];
export const rotate = (deg) => { const r = deg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r); return [c, s, -s, c, 0, 0]; };

// Wang's formula: segments needed for a bezier of degree d to stay within tol.
function segsFor(ctrl, deg, tol) {
  let M = 0;
  for (let i = 0; i + 4 < ctrl.length + 0 && i + 5 < ctrl.length; i += 2) {
    const dx = ctrl[i] - 2 * ctrl[i + 2] + ctrl[i + 4];
    const dy = ctrl[i + 1] - 2 * ctrl[i + 3] + ctrl[i + 5];
    M = Math.max(M, Math.hypot(dx, dy));
  }
  return Math.min(400, Math.max(1, Math.ceil(Math.sqrt(deg * (deg - 1) / 8 * M / tol))));
}

export function flattenCubic(out, x0, y0, x1, y1, x2, y2, x3, y3, tol = TOL) {
  const n = segsFor([x0, y0, x1, y1, x2, y2, x3, y3], 3, tol);
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    const a = u * u * u, b = 3 * u * u * t, c = 3 * u * t * t, d = t * t * t;
    out.push(a * x0 + b * x1 + c * x2 + d * x3, a * y0 + b * y1 + c * y2 + d * y3);
  }
}
export function flattenQuad(out, x0, y0, x1, y1, x2, y2, tol = TOL) {
  const n = segsFor([x0, y0, x1, y1, x2, y2], 2, tol);
  for (let i = 1; i <= n; i++) {
    const t = i / n, u = 1 - t;
    out.push(u * u * x0 + 2 * u * t * x1 + t * t * x2, u * u * y0 + 2 * u * t * y1 + t * t * y2);
  }
}

// SVG elliptical arc -> list of cubic beziers [[x1,y1,x2,y2,x,y], ...] (endpoint parameterisation)
export function arcToCubics(x0, y0, rx, ry, phiDeg, large, sweep, x, y) {
  if (rx === 0 || ry === 0 || (x0 === x && y0 === y)) return [[x0, y0, x, y, x, y]];
  rx = Math.abs(rx); ry = Math.abs(ry);
  const phi = phiDeg * Math.PI / 180, cp = Math.cos(phi), sp = Math.sin(phi);
  const dx = (x0 - x) / 2, dy = (y0 - y) / 2;
  const x1p = cp * dx + sp * dy, y1p = -sp * dx + cp * dy;
  let lam = (x1p * x1p) / (rx * rx) + (y1p * y1p) / (ry * ry);
  if (lam > 1) { lam = Math.sqrt(lam); rx *= lam; ry *= lam; }
  const num = rx * rx * ry * ry - rx * rx * y1p * y1p - ry * ry * x1p * x1p;
  const den = rx * rx * y1p * y1p + ry * ry * x1p * x1p;
  let co = Math.sqrt(Math.max(0, num / den));
  if (!!large === !!sweep) co = -co;
  const cxp = co * rx * y1p / ry, cyp = -co * ry * x1p / rx;
  const cx = cp * cxp - sp * cyp + (x0 + x) / 2, cy = sp * cxp + cp * cyp + (y0 + y) / 2;
  const ang = (ux, uy, vx, vy) => { const a = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy); return a; };
  let t1 = ang(1, 0, (x1p - cxp) / rx, (y1p - cyp) / ry);
  let dt = ang((x1p - cxp) / rx, (y1p - cyp) / ry, (-x1p - cxp) / rx, (-y1p - cyp) / ry);
  if (!sweep && dt > 0) dt -= 2 * Math.PI;
  else if (sweep && dt < 0) dt += 2 * Math.PI;
  const segs = Math.ceil(Math.abs(dt) / (Math.PI / 2) - 1e-9);
  const out = [];
  const d = dt / segs, k = 4 / 3 * Math.tan(d / 4);
  let t = t1;
  for (let i = 0; i < segs; i++) {
    const c1 = Math.cos(t), s1 = Math.sin(t), c2 = Math.cos(t + d), s2 = Math.sin(t + d);
    const p = (ex, ey) => [cx + rx * ex * cp - ry * ey * sp, cy + rx * ex * sp + ry * ey * cp];
    const [ax, ay] = p(c1 - k * s1, s1 + k * c1);
    const [bx, by] = p(c2 + k * s2, s2 - k * c2);
    const [ex, ey] = p(c2, s2);
    out.push([ax, ay, bx, by, ex, ey]);
    t += d;
  }
  return out;
}

// Bounding box of a design (paths + images). Returns {minX,minY,maxX,maxY}
export function emptyBox() { return { minX: Infinity, minY: Infinity, maxX: -Infinity, maxY: -Infinity }; }
export function addPt(b, x, y) { if (x < b.minX) b.minX = x; if (y < b.minY) b.minY = y; if (x > b.maxX) b.maxX = x; if (y > b.maxY) b.maxY = y; }
export function boxValid(b) { return b.minX <= b.maxX && b.minY <= b.maxY; }

export function designBox(design) {
  const b = emptyBox();
  for (const p of design.paths) for (const sp of p.subpaths) for (let i = 0; i < sp.pts.length; i += 2) addPt(b, sp.pts[i], sp.pts[i + 1]);
  for (const im of design.images || []) { addPt(b, im.x, im.y); addPt(b, im.x + im.w, im.y + im.h); }
  return b;
}

// Shift design so its top-left is at 0,0 and record its size.
export function normalizeDesign(design) {
  const b = designBox(design);
  if (!boxValid(b)) { design.width = 0; design.height = 0; return design; }
  for (const p of design.paths) for (const sp of p.subpaths) for (let i = 0; i < sp.pts.length; i += 2) { sp.pts[i] -= b.minX; sp.pts[i + 1] -= b.minY; }
  for (const im of design.images || []) { im.x -= b.minX; im.y -= b.minY; }
  design.width = b.maxX - b.minX; design.height = b.maxY - b.minY;
  return design;
}

// Remove consecutive duplicate points; drop degenerate subpaths.
export function cleanSubpath(pts, closed) {
  const out = [];
  for (let i = 0; i < pts.length; i += 2) {
    const n = out.length;
    if (n && Math.abs(out[n - 2] - pts[i]) < 1e-6 && Math.abs(out[n - 1] - pts[i + 1]) < 1e-6) continue;
    out.push(pts[i], pts[i + 1]);
  }
  if (closed && out.length >= 4) {
    const n = out.length;
    if (Math.abs(out[0] - out[n - 2]) < 1e-6 && Math.abs(out[1] - out[n - 1]) < 1e-6) out.length -= 2;
  }
  return out;
}

// ---------- colours ----------

export function toHex(r, g, b) { return '#' + [r, g, b].map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0')).join(''); }
export function hexToRgb(h) { const n = parseInt(h.slice(1), 16); return [(n >> 16) & 255, (n >> 8) & 255, n & 255]; }

// Parse any CSS colour string a browser gives back. Returns '#rrggbb' or null for none/transparent.
export function cssToHex(c) {
  if (!c) return null;
  c = c.trim().toLowerCase();
  if (c === 'none' || c === 'transparent' || c === '') return null;
  let m = c.match(/^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+%?))?\s*\)$/);
  if (m) {
    if (m[4] !== undefined) { const a = m[4].endsWith('%') ? parseFloat(m[4]) / 100 : parseFloat(m[4]); if (a === 0) return null; }
    return toHex(+m[1], +m[2], +m[3]);
  }
  m = c.match(/^#([0-9a-f]{3,8})$/);
  if (m) {
    let h = m[1];
    if (h.length === 3 || h.length === 4) h = h.split('').slice(0, 3).map((x) => x + x).join('');
    return '#' + h.slice(0, 6);
  }
  // colour(srgb ...) or names: let a canvas resolve it
  const ctx = cssToHex.ctx || (cssToHex.ctx = document.createElement('canvas').getContext('2d'));
  ctx.fillStyle = '#010203';
  ctx.fillStyle = c;
  const v = ctx.fillStyle;
  if (v === '#010203' && c !== '#010203') return '#000000';
  return v.startsWith('#') ? v.slice(0, 7) : cssToHex(v);
}

// Perceptual-ish distance 0..100 (redmean approximation)
export function colorDistance(a, b) {
  const [r1, g1, b1] = hexToRgb(a), [r2, g2, b2] = hexToRgb(b);
  const rm = (r1 + r2) / 2, dr = r1 - r2, dg = g1 - g2, db = b1 - b2;
  const d = Math.sqrt((2 + rm / 256) * dr * dr + 4 * dg * dg + (2 + (255 - rm) / 256) * db * db);
  return d / 7.65; // max ≈ 765 → 100
}

export function luminance(hex) { const [r, g, b] = hexToRgb(hex); return (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255; }

export const COLOR_NAMES = [
  ['#000000', 'Black'], ['#ffffff', 'White'], ['#ff0000', 'Red'], ['#00ff00', 'Green'], ['#0000ff', 'Blue'],
  ['#ffff00', 'Yellow'], ['#00ffff', 'Cyan'], ['#ff00ff', 'Magenta'], ['#808080', 'Grey'], ['#ff8000', 'Orange'],
  ['#800080', 'Purple'], ['#8b4513', 'Brown'], ['#ffc0cb', 'Pink'], ['#008000', 'Dark green'], ['#000080', 'Navy'], ['#800000', 'Maroon'],
];
export function colorName(hex) {
  let best = COLOR_NAMES[0], bd = Infinity;
  for (const c of COLOR_NAMES) { const d = colorDistance(hex, c[0]); if (d < bd) { bd = d; best = c; } }
  return bd < 4 ? best[1] : `${best[1]}-ish`;
}

function hsv(hex) {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b), d = mx - mn;
  let h = 0;
  if (d) h = mx === r ? ((g - b) / d) % 6 : mx === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [(h * 60 + 360) % 360, mx ? d / mx : 0, mx];
}

// Distance for “nearest match”: like colorDistance, but colours of the same family
// (two clearly saturated reds, or two near-blacks) always count as close.
export function colorMatchDistance(a, b) {
  const base = colorDistance(a, b);
  const [h1, s1, v1] = hsv(a), [h2, s2, v2] = hsv(b);
  const dh = Math.min(Math.abs(h1 - h2), 360 - Math.abs(h1 - h2));
  if (s1 > 0.45 && s2 > 0.45 && v1 > 0.4 && v2 > 0.4 && dh <= 15) return Math.min(base, 6);
  if (v1 < 0.22 && v2 < 0.22) return Math.min(base, 6);
  return base;
}
