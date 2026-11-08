// DXF (AutoCAD exchange, ASCII) importer: lines, polylines with bulges, circles, arcs,
// ellipses, splines and block inserts. Colours come from the entity or its layer.
import { mul, apply, translate, rotate, scale, cleanSubpath, normalizeDesign, toHex } from '../geom.js';

const UNITS = { 0: 1, 1: 25.4, 2: 304.8, 4: 1, 5: 10, 6: 1000, 8: 0.0000254, 9: 0.0254, 10: 914.4 };

function aciToHex(i) {
  const base = { 1: '#ff0000', 2: '#ffff00', 3: '#00ff00', 4: '#00ffff', 5: '#0000ff', 6: '#ff00ff', 7: '#000000', 8: '#808080', 9: '#c0c0c0' };
  if (base[i]) return base[i];
  if (i >= 250 && i <= 255) { const v = [51, 91, 132, 173, 214, 255][i - 250]; return toHex(v, v, v); }
  if (i >= 10 && i <= 249) {
    const h = Math.floor((i - 10) / 10) * 15, k = (i - 10) % 10;
    const v = [1, 1, 0.8, 0.8, 0.6, 0.6, 0.5, 0.5, 0.3, 0.3][k], s = k % 2 ? 0.5 : 1;
    const f = (n) => { const kk = (n + h / 60) % 6; return v - v * s * Math.max(0, Math.min(kk, 4 - kk, 1)); };
    return toHex(f(5) * 255, f(3) * 255, f(1) * 255);
  }
  return '#000000';
}

function readPairs(text) {
  const lines = text.split(/\r\n|\r|\n/);
  const pairs = [];
  for (let i = 0; i + 1 < lines.length; i += 2) pairs.push([parseInt(lines[i].trim(), 10), lines[i + 1].trim()]);
  return pairs;
}

// Split pairs into entity records {type, codes:[[c,v],...]}
function records(pairs, from, to) {
  const out = []; let cur = null;
  for (let i = from; i < to; i++) {
    const [c, v] = pairs[i];
    if (c === 0) { cur = { type: v, codes: [] }; out.push(cur); }
    else if (cur) cur.codes.push([c, v]);
  }
  return out;
}

const get = (r, code, def) => { const p = r.codes.find((x) => x[0] === code); return p ? p[1] : def; };
const num = (r, code, def = 0) => { const v = get(r, code); return v === undefined ? def : parseFloat(v); };
const all = (r, code) => r.codes.filter((x) => x[0] === code).map((x) => parseFloat(x[1]));

function arcPts(cx, cy, r, a0, a1, tol) {
  let sweep = a1 - a0;
  if (sweep <= 0) sweep += Math.PI * 2;
  const n = Math.max(8, Math.ceil(sweep / (2 * Math.acos(Math.max(-1, 1 - tol / Math.max(r, 1e-6))))));
  const pts = [];
  for (let i = 0; i <= Math.min(n, 2000); i++) { const a = a0 + sweep * i / n; pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
  return pts;
}

function bulgePts(x1, y1, x2, y2, b, tol) {
  if (!b) return [x2, y2];
  const theta = 4 * Math.atan(b);
  const chord = Math.hypot(x2 - x1, y2 - y1);
  if (chord < 1e-9) return [x2, y2];
  const r = chord * (1 + b * b) / (4 * Math.abs(b));
  const mx = (x1 + x2) / 2, my = (y1 + y2) / 2;
  const off = chord * (1 - b * b) / (4 * b); // signed distance to centre along the left normal
  const ux = -(y2 - y1) / chord, uy = (x2 - x1) / chord;
  const cx = mx + ux * off, cy = my + uy * off;
  const a0 = Math.atan2(y1 - cy, x1 - cx);
  const n = Math.max(4, Math.ceil(Math.abs(theta) / (2 * Math.acos(Math.max(-1, 1 - tol / Math.max(r, 1e-6))))));
  const pts = [];
  for (let i = 1; i <= Math.min(n, 2000); i++) { const a = a0 + theta * i / n; pts.push(cx + r * Math.cos(a), cy + r * Math.sin(a)); }
  return pts;
}

function deBoor(deg, ctrl, knots, samples) {
  const n = ctrl.length;
  if (n < 2) return [];
  if (!knots || knots.length !== n + deg + 1) { // uniform clamped fallback
    knots = [];
    for (let i = 0; i <= n + deg; i++) knots.push(i <= deg ? 0 : i >= n ? n - deg : i - deg);
  }
  const t0 = knots[deg], t1 = knots[n];
  const pts = [];
  for (let s = 0; s <= samples; s++) {
    const t = Math.min(t0 + (t1 - t0) * s / samples, t1 - 1e-9 * (t1 - t0));
    let k = deg;
    while (k < n - 1 && t >= knots[k + 1]) k++;
    const d = [];
    for (let j = 0; j <= deg; j++) d.push([...ctrl[k - deg + j]]);
    for (let r = 1; r <= deg; r++) {
      for (let j = deg; j >= r; j--) {
        const i = k - deg + j;
        const den = knots[i + deg - r + 1] - knots[i];
        const a = den ? (t - knots[i]) / den : 0;
        d[j] = [(1 - a) * d[j - 1][0] + a * d[j][0], (1 - a) * d[j - 1][1] + a * d[j][1]];
      }
    }
    pts.push(d[deg][0], d[deg][1]);
  }
  return pts;
}

export function importDXF(text, opts = {}) {
  if (/^AutoCAD Binary DXF/.test(text.slice(0, 22))) throw new Error('Binary DXF files aren’t supported. Re-save as ASCII DXF.');
  const tol = opts.tol || 0.01;
  const pairs = readPairs(text);
  const sections = {};
  for (let i = 0; i < pairs.length; i++) {
    if (pairs[i][0] === 0 && pairs[i][1] === 'SECTION' && pairs[i + 1]?.[0] === 2) {
      const name = pairs[i + 1][1];
      let j = i + 2;
      while (j < pairs.length && !(pairs[j][0] === 0 && pairs[j][1] === 'ENDSEC')) j++;
      sections[name] = [i + 2, j];
      i = j;
    }
  }
  // Units
  let unit = 1;
  if (sections.HEADER) {
    const [a, b] = sections.HEADER;
    for (let i = a; i < b; i++) if (pairs[i][0] === 9 && pairs[i][1] === '$INSUNITS') { unit = UNITS[parseInt(pairs[i + 1][1], 10)] ?? 1; break; }
  }
  // Layer colours
  const layerColor = {};
  if (sections.TABLES) {
    for (const r of records(pairs, ...sections.TABLES)) if (r.type === 'LAYER') {
      const tc = get(r, 420);
      layerColor[get(r, 2, '0')] = tc !== undefined ? '#' + (parseInt(tc, 10) & 0xffffff).toString(16).padStart(6, '0') : aciToHex(Math.abs(parseInt(get(r, 62, '7'), 10)));
    }
  }
  // Blocks
  const blocks = {};
  if (sections.BLOCKS) {
    let cur = null;
    for (const r of records(pairs, ...sections.BLOCKS)) {
      if (r.type === 'BLOCK') { cur = { name: get(r, 2, ''), bx: num(r, 10), by: num(r, 20), ents: [] }; blocks[cur.name] = cur; }
      else if (r.type === 'ENDBLK') cur = null;
      else if (cur) cur.ents.push(r);
    }
  }
  const design = { paths: [], images: [], warnings: [] };
  let textCount = 0, hatchCount = 0, other = new Set();

  const colorOf = (r, inherited) => {
    const tc = get(r, 420);
    if (tc !== undefined) return '#' + (parseInt(tc, 10) & 0xffffff).toString(16).padStart(6, '0');
    const aci = parseInt(get(r, 62, '256'), 10);
    if (aci === 0) return inherited || '#000000';
    if (aci === 256 || Number.isNaN(aci)) return layerColor[get(r, 8, '0')] || inherited || '#000000';
    return aciToHex(Math.abs(aci));
  };

  const emit = (pts, closed, color, m) => {
    const out = [];
    for (let i = 0; i < pts.length; i += 2) { const [x, y] = apply(m, pts[i], pts[i + 1]); out.push(x, y); }
    const c = cleanSubpath(out, closed);
    if (c.length >= 4) design.paths.push({ stroke: color, fill: null, subpaths: [{ pts: c, closed }] });
  };

  const walk = (ents, m, inheritedColor, depth) => {
    if (depth > 8) return;
    for (let k = 0; k < ents.length; k++) {
      const r = ents[k];
      const color = colorOf(r, inheritedColor);
      switch (r.type) {
        case 'LINE': emit([num(r, 10), num(r, 20), num(r, 11), num(r, 21)], false, color, m); break;
        case 'LWPOLYLINE': {
          const closed = (parseInt(get(r, 70, '0'), 10) & 1) === 1;
          const verts = []; let v = null;
          for (const [c, val] of r.codes) {
            if (c === 10) { v = { x: parseFloat(val), y: 0, b: 0 }; verts.push(v); }
            else if (c === 20 && v) v.y = parseFloat(val);
            else if (c === 42 && v) v.b = parseFloat(val);
          }
          if (verts.length < 2) break;
          const pts = [verts[0].x, verts[0].y];
          for (let i = 0; i < verts.length - (closed ? 0 : 1); i++) {
            const a = verts[i], b = verts[(i + 1) % verts.length];
            pts.push(...bulgePts(a.x, a.y, b.x, b.y, a.b, tol));
          }
          emit(pts, closed, color, m); break;
        }
        case 'POLYLINE': {
          const closed = (parseInt(get(r, 70, '0'), 10) & 1) === 1;
          const verts = [];
          while (ents[k + 1] && ents[k + 1].type === 'VERTEX') { k++; verts.push({ x: num(ents[k], 10), y: num(ents[k], 20), b: num(ents[k], 42) }); }
          if (ents[k + 1]?.type === 'SEQEND') k++;
          if (verts.length < 2) break;
          const pts = [verts[0].x, verts[0].y];
          for (let i = 0; i < verts.length - (closed ? 0 : 1); i++) {
            const a = verts[i], b = verts[(i + 1) % verts.length];
            pts.push(...bulgePts(a.x, a.y, b.x, b.y, a.b, tol));
          }
          emit(pts, closed, color, m); break;
        }
        case 'CIRCLE': { const pts = arcPts(num(r, 10), num(r, 20), num(r, 40), 0, Math.PI * 2, tol); pts.length -= 2; emit(pts, true, color, m); break; }
        case 'ARC': emit(arcPts(num(r, 10), num(r, 20), num(r, 40), num(r, 50) * Math.PI / 180, num(r, 51) * Math.PI / 180, tol), false, color, m); break;
        case 'ELLIPSE': {
          const cx = num(r, 10), cy = num(r, 20), mx = num(r, 11), my = num(r, 21), ratio = num(r, 40, 1);
          let t0 = num(r, 41, 0), t1 = num(r, 42, Math.PI * 2);
          if (t1 <= t0) t1 += Math.PI * 2;
          const a = Math.hypot(mx, my), rot = Math.atan2(my, mx), b = a * ratio;
          const n = Math.max(16, Math.ceil((t1 - t0) / (2 * Math.acos(Math.max(-1, 1 - tol / Math.max(a, 1e-6))))));
          const pts = [];
          for (let i = 0; i <= Math.min(n, 3000); i++) {
            const t = t0 + (t1 - t0) * i / n, ex = a * Math.cos(t), ey = b * Math.sin(t);
            pts.push(cx + ex * Math.cos(rot) - ey * Math.sin(rot), cy + ex * Math.sin(rot) + ey * Math.cos(rot));
          }
          const full = Math.abs(t1 - t0 - Math.PI * 2) < 1e-6;
          if (full) pts.length -= 2;
          emit(pts, full, color, m); break;
        }
        case 'SPLINE': {
          const deg = parseInt(get(r, 71, '3'), 10);
          const closed = (parseInt(get(r, 70, '0'), 10) & 1) === 1;
          const knots = all(r, 40);
          const cx = all(r, 10), cy = all(r, 20), fx = all(r, 11), fy = all(r, 21);
          let pts;
          if (cx.length >= 2) pts = deBoor(deg, cx.map((x, i) => [x, cy[i]]), knots, Math.min(2000, cx.length * 24));
          else pts = fx.flatMap((x, i) => [x, fy[i]]);
          emit(pts, closed, color, m); break;
        }
        case 'INSERT': {
          const b = blocks[get(r, 2, '')];
          if (!b) break;
          const sx = num(r, 41, 1), sy = num(r, 42, 1), rot = num(r, 50, 0);
          const cols = Math.max(1, parseInt(get(r, 70, '1'), 10) || 1), rows = Math.max(1, parseInt(get(r, 71, '1'), 10) || 1);
          const cs = num(r, 44, 0), rs = num(r, 45, 0);
          for (let ri = 0; ri < rows; ri++) for (let ci = 0; ci < cols; ci++) {
            const im = mul(m, mul(translate(num(r, 10), num(r, 20)), mul(rotate(rot), mul(translate(ci * cs, ri * rs), mul(scale(sx, sy), translate(-b.bx, -b.by))))));
            walk(b.ents, im, color, depth + 1);
          }
          break;
        }
        case 'TEXT': case 'MTEXT': textCount++; break;
        case 'HATCH': hatchCount++; break;
        case 'VERTEX': case 'SEQEND': case 'POINT': case 'ATTDEF': case 'ATTRIB': case 'VIEWPORT': break;
        default: other.add(r.type);
      }
    }
  };

  if (!sections.ENTITIES) throw new Error('This DXF has no drawing entities.');
  // DXF is y-up; flip to y-down and convert to mm.
  const m0 = [unit, 0, 0, -unit, 0, 0];
  walk(records(pairs, ...sections.ENTITIES), m0, null, 0);

  if (textCount) design.warnings.push(`${textCount} text item(s) were skipped (convert text to outlines in your CAD program).`);
  if (hatchCount) design.warnings.push(`${hatchCount} hatch fill(s) were skipped; their outlines are still imported if present.`);
  if (other.size) design.warnings.push(`Unsupported items skipped: ${[...other].slice(0, 6).join(', ')}.`);
  if (!design.paths.length) throw new Error('No shapes were found in this DXF.');
  return normalizeDesign(design);
}
