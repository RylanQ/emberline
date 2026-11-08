// SVG path data -> transformed, flattened subpaths in mm.
import { apply, flattenCubic, flattenQuad, arcToCubics, cleanSubpath } from '../geom.js';

const ARGS = { m: 2, l: 2, h: 1, v: 1, c: 6, s: 4, q: 4, t: 2, a: 7, z: 0 };

function tokenize(d) {
  const out = [];
  let i = 0, cmd = null, argIndex = 0;
  const n = d.length;
  const isNumStart = (c) => /[0-9.+-]/.test(c);
  while (i < n) {
    const c = d[i];
    if (/[\s,]/.test(c)) { i++; continue; }
    if (/[a-zA-Z]/.test(c)) {
      cmd = c; out.push(c); i++; argIndex = 0;
      continue;
    }
    if (!cmd) { i++; continue; }
    // Arc flags may be written without separators ("a10 10 0 01 5 5").
    const lc = cmd.toLowerCase();
    if (lc === 'a' && (argIndex % 7 === 3 || argIndex % 7 === 4) && (c === '0' || c === '1')) {
      out.push(c === '1' ? 1 : 0); i++; argIndex++; continue;
    }
    if (!isNumStart(c)) { i++; continue; }
    const m = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/.exec(d.slice(i, i + 40));
    if (!m) { i++; continue; }
    out.push(parseFloat(m[0])); i += m[0].length; argIndex++;
  }
  return out;
}

// Returns [{ pts:[x,y,...], closed }] with matrix applied and curves flattened.
export function pathToSubpaths(d, matrix, tol) {
  const toks = tokenize(d || '');
  const subs = [];
  let cur = null;
  let x = 0, y = 0, sx = 0, sy = 0;     // current point / subpath start (user space)
  let lcx = null, lcy = null, lqx = null, lqy = null; // last control points for S/T
  let i = 0, cmd = null;
  const T = (px, py) => apply(matrix, px, py);
  const start = (px, py) => {
    if (cur && cur.pts.length > 2) subs.push(cur);
    const [tx, ty] = T(px, py);
    cur = { pts: [tx, ty], closed: false };
  };
  const lineTo = (px, py) => { const [tx, ty] = T(px, py); cur.pts.push(tx, ty); };
  const cubic = (x1, y1, x2, y2, x3, y3) => {
    const a = T(x, y), b = T(x1, y1), c = T(x2, y2), e = T(x3, y3);
    flattenCubic(cur.pts, a[0], a[1], b[0], b[1], c[0], c[1], e[0], e[1], tol);
  };
  const quad = (x1, y1, x2, y2) => {
    const a = T(x, y), b = T(x1, y1), e = T(x2, y2);
    flattenQuad(cur.pts, a[0], a[1], b[0], b[1], e[0], e[1], tol);
  };
  const num = () => { const v = toks[i]; if (typeof v !== 'number') throw new Error('bad'); i++; return v; };

  try {
    while (i < toks.length) {
      if (typeof toks[i] === 'string') { cmd = toks[i++]; if (cmd === 'z' || cmd === 'Z') { /* handled below */ } else if (typeof toks[i] !== 'number') continue; }
      if (!cmd) break;
      const rel = cmd === cmd.toLowerCase();
      const c = cmd.toLowerCase();
      const ox = rel ? x : 0, oy = rel ? y : 0;
      if (c !== 'z' && typeof toks[i] !== 'number') { i++; continue; }
      switch (c) {
        case 'm': {
          const nx = num() + ox, ny = num() + oy;
          start(nx, ny); x = sx = nx; y = sy = ny;
          cmd = rel ? 'l' : 'L';
          lcx = lqx = null; break;
        }
        case 'l': { const nx = num() + ox, ny = num() + oy; if (!cur) start(x, y); lineTo(nx, ny); x = nx; y = ny; lcx = lqx = null; break; }
        case 'h': { const nx = num() + ox; if (!cur) start(x, y); lineTo(nx, y); x = nx; lcx = lqx = null; break; }
        case 'v': { const ny = num() + oy; if (!cur) start(x, y); lineTo(x, ny); y = ny; lcx = lqx = null; break; }
        case 'c': {
          const x1 = num() + ox, y1 = num() + oy, x2 = num() + ox, y2 = num() + oy, x3 = num() + ox, y3 = num() + oy;
          if (!cur) start(x, y); cubic(x1, y1, x2, y2, x3, y3); lcx = x2; lcy = y2; lqx = null; x = x3; y = y3; break;
        }
        case 's': {
          const x2 = num() + ox, y2 = num() + oy, x3 = num() + ox, y3 = num() + oy;
          const x1 = lcx === null ? x : 2 * x - lcx, y1 = lcx === null ? y : 2 * y - lcy;
          if (!cur) start(x, y); cubic(x1, y1, x2, y2, x3, y3); lcx = x2; lcy = y2; lqx = null; x = x3; y = y3; break;
        }
        case 'q': {
          const x1 = num() + ox, y1 = num() + oy, x2 = num() + ox, y2 = num() + oy;
          if (!cur) start(x, y); quad(x1, y1, x2, y2); lqx = x1; lqy = y1; lcx = null; x = x2; y = y2; break;
        }
        case 't': {
          const x2 = num() + ox, y2 = num() + oy;
          const x1 = lqx === null ? x : 2 * x - lqx, y1 = lqx === null ? y : 2 * y - lqy;
          if (!cur) start(x, y); quad(x1, y1, x2, y2); lqx = x1; lqy = y1; lcx = null; x = x2; y = y2; break;
        }
        case 'a': {
          const rx = num(), ry = num(), rot = num(), large = num(), sweep = num(), nx = num() + ox, ny = num() + oy;
          if (!cur) start(x, y);
          for (const [x1, y1, x2, y2, x3, y3] of arcToCubics(x, y, rx, ry, rot, large, sweep, nx, ny)) { cubic(x1, y1, x2, y2, x3, y3); x = x3; y = y3; }
          x = nx; y = ny; lcx = lqx = null; break;
        }
        case 'z': {
          if (cur) { cur.closed = true; subs.push(cur); cur = null; }
          x = sx; y = sy; lcx = lqx = null;
          cmd = null; // next must be a command; implicit moveto handled by 'l' with !cur
          if (typeof toks[i] === 'number') cmd = 'L';
          break;
        }
        default: i++;
      }
    }
  } catch { /* malformed tail: keep what we have */ }
  if (cur && cur.pts.length > 2) subs.push(cur);
  return subs.map((s) => ({ pts: cleanSubpath(s.pts, s.closed), closed: s.closed })).filter((s) => s.pts.length >= 4);
}

// Basic shapes as path data
export function shapeToD(el) {
  const g = (n) => parseFloat(el.getAttribute(n)) || 0;
  switch (el.localName) {
    case 'path': return el.getAttribute('d') || '';
    case 'rect': {
      const x = g('x'), y = g('y'), w = g('width'), h = g('height');
      if (w <= 0 || h <= 0) return '';
      let rx = el.hasAttribute('rx') ? g('rx') : null, ry = el.hasAttribute('ry') ? g('ry') : null;
      if (rx === null) rx = ry ?? 0; if (ry === null) ry = rx;
      rx = Math.min(rx, w / 2); ry = Math.min(ry, h / 2);
      if (!rx || !ry) return `M${x},${y}H${x + w}V${y + h}H${x}Z`;
      return `M${x + rx},${y}H${x + w - rx}A${rx},${ry} 0 0 1 ${x + w},${y + ry}V${y + h - ry}A${rx},${ry} 0 0 1 ${x + w - rx},${y + h}H${x + rx}A${rx},${ry} 0 0 1 ${x},${y + h - ry}V${y + ry}A${rx},${ry} 0 0 1 ${x + rx},${y}Z`;
    }
    case 'circle': case 'ellipse': {
      const cx = g('cx'), cy = g('cy');
      const rx = el.localName === 'circle' ? g('r') : g('rx'), ry = el.localName === 'circle' ? g('r') : g('ry');
      if (rx <= 0 || ry <= 0) return '';
      return `M${cx - rx},${cy}A${rx},${ry} 0 1 0 ${cx + rx},${cy}A${rx},${ry} 0 1 0 ${cx - rx},${cy}Z`;
    }
    case 'line': return `M${g('x1')},${g('y1')}L${g('x2')},${g('y2')}`;
    case 'polyline': case 'polygon': {
      const nums = (el.getAttribute('points') || '').trim().split(/[\s,]+/).map(Number).filter((v) => !Number.isNaN(v));
      if (nums.length < 4) return '';
      let d = `M${nums[0]},${nums[1]}`;
      for (let k = 2; k + 1 < nums.length; k += 2) d += `L${nums[k]},${nums[k + 1]}`;
      return el.localName === 'polygon' ? d + 'Z' : d;
    }
    default: return '';
  }
}
