// Text tool: lays out text with the bundled fonts and turns it into engraveable shapes.
import { pathToSubpaths } from './import/svgpath.js';
import { normalizeDesign } from './geom.js';

let indexCache = null;
const fontCache = new Map();

export async function fontIndex() {
  if (!indexCache) indexCache = await (await fetch('/fonts/index.json')).json();
  return indexCache;
}

export async function loadFont(fontId, style) {
  const idx = await fontIndex();
  const fam = idx.find((f) => f.id === fontId) || idx[0];
  const st = fam.styles.find((s) => s.style === style) || fam.styles[0];
  if (!fontCache.has(st.file)) fontCache.set(st.file, fetch(`/fonts/${st.file}`).then((r) => r.json()));
  return { font: await fontCache.get(st.file), family: fam, style: st.style };
}

export const TEXT_DEFAULTS = { text: 'Merry Christmas', font: 'chorus', style: 'Regular', height: 8, spacing: 0, lineSpacing: 1.25, align: 'center', bend: 0, mode: 'fill' };

// Split long straight segments so bending text stays smooth.
function densify(pts, maxLen) {
  const out = [pts[0], pts[1]];
  for (let i = 2; i < pts.length; i += 2) {
    const x0 = out[out.length - 2], y0 = out[out.length - 1], x1 = pts[i], y1 = pts[i + 1];
    const n = Math.ceil(Math.hypot(x1 - x0, y1 - y0) / maxLen);
    for (let k = 1; k <= n; k++) out.push(x0 + (x1 - x0) * k / n, y0 + (y1 - y0) * k / n);
  }
  return out;
}

// Returns a design (mm, top-left at 0,0) from text settings.
export async function buildText(opts) {
  const o = { ...TEXT_DEFAULTS, ...opts };
  const { font } = await loadFont(o.font, o.style);
  const cap = font.cap || font.upm * 0.7;
  const k = o.height / cap;                       // font units -> mm (height = capital letter height)
  const lineH = (font.asc - font.desc + (font.lineGap || 0)) * k * (o.lineSpacing / 1.2);
  const lines = String(o.text || '').split('\n');
  const color = '#000000';
  const missing = new Set();

  // Lay out each line: list of { ch, x } plus width.
  const laid = lines.map((line) => {
    let x = 0, prev = null;
    const glyphs = [];
    for (const ch of line) {
      let g = font.glyphs[ch];
      if (!g) { missing.add(ch); g = font.glyphs['?'] || font.glyphs[' ']; }
      if (prev && font.kern[prev + ch]) x += font.kern[prev + ch] * k;
      glyphs.push({ ch, x, g });
      x += g[0] * k + (o.spacing || 0);
      prev = ch;
    }
    const width = Math.max(0, x - (glyphs.length ? (o.spacing || 0) : 0));
    return { glyphs, width };
  });
  const maxW = Math.max(0, ...laid.map((l) => l.width));
  const paths = [];
  laid.forEach((line, li) => {
    const baseline = li * lineH;
    const dx = o.align === 'center' ? (maxW - line.width) / 2 : o.align === 'right' ? maxW - line.width : 0;
    const W = line.width;
    const bendRad = (o.bend || 0) * Math.PI / 180;
    const R = Math.abs(bendRad) > 1e-3 ? W / Math.abs(bendRad) : 0;
    for (const { x, g } of line.glyphs) {
      if (!g[1]) continue; // space
      const m = [k, 0, 0, -k, x, 0]; // glyph space (y up) -> mm (y down), baseline at 0
      let subs = pathToSubpaths(g[1], m, 0.01);
      if (R) {
        subs = subs.map((s) => {
          const pts = densify(s.pts, 0.4);
          const out = new Array(pts.length);
          for (let i = 0; i < pts.length; i += 2) {
            const px = pts[i], py = pts[i + 1];
            const ang = (px - W / 2) / R;
            if (bendRad > 0) { // arch: text over the top of a circle
              const r = R - py;
              out[i] = W / 2 + r * Math.sin(ang); out[i + 1] = R - r * Math.cos(ang);
            } else { // smile: text along the bottom of a circle
              const r = R + py;
              out[i] = W / 2 + r * Math.sin(ang); out[i + 1] = -R + r * Math.cos(ang);
            }
          }
          return { pts: out, closed: s.closed };
        });
      }
      for (const s of subs) for (let i = 0; i < s.pts.length; i += 2) { s.pts[i] += dx; s.pts[i + 1] += baseline; }
      if (subs.length) paths.push(o.mode === 'outline' ? { stroke: color, fill: null, subpaths: subs } : { stroke: null, fill: color, subpaths: subs });
    }
  });
  const design = { paths, images: [], warnings: [] };
  if (missing.size) design.warnings.push(`This font has no ${[...missing].slice(0, 6).join(' ')} — shown as “?”.`);
  if (!paths.length) { design.width = 0; design.height = 0; return design; }
  return normalizeDesign(design);
}
