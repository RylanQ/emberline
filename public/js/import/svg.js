// SVG importer. Renders the SVG inside an isolated, script-free frame so the browser
// resolves CSS classes, inherited colours and transforms exactly as it would display them.
import { mul, invert, cssToHex, normalizeDesign } from '../geom.js';
import { pathToSubpaths, shapeToD } from './svgpath.js';

const SHAPES = 'path,rect,circle,ellipse,line,polyline,polygon';
const SKIP_ANCESTORS = 'defs,clipPath,mask,symbol,marker,pattern,linearGradient,radialGradient,filter';

let frame;
function getFrame() {
  if (frame && frame.isConnected) return frame;
  frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-same-origin'); // no scripts can ever run inside
  frame.setAttribute('aria-hidden', 'true');
  frame.style.cssText = 'position:fixed;left:-20000px;top:0;width:4000px;height:4000px;border:0;visibility:hidden;pointer-events:none';
  document.body.appendChild(frame);
  frame.contentDocument.open();
  frame.contentDocument.write('<!doctype html><html><head><meta charset="utf-8"></head><body style="margin:0"></body></html>');
  frame.contentDocument.close();
  return frame;
}

function unitToMM(v, ppi) {
  const m = /^\s*([+-]?[\d.eE+-]+)\s*([a-z%]*)\s*$/.exec(v || '');
  if (!m) return null;
  const n = parseFloat(m[1]);
  switch (m[2]) {
    case 'mm': return n;
    case 'cm': return n * 10;
    case 'in': return n * 25.4;
    case 'pt': return n * 25.4 / 72;
    case 'pc': return n * 25.4 / 6;
    case 'px': case '': return n * 25.4 / ppi;
    default: return null; // % or em
  }
}

function sanitize(svg) {
  svg.querySelectorAll('script,foreignObject,iframe,audio,video').forEach((n) => n.remove());
  for (const el of svg.querySelectorAll('*')) {
    for (const a of [...el.attributes]) if (/^on/i.test(a.name)) el.removeAttribute(a.name);
    // external references are never fetched
    const href = el.getAttribute('href') || el.getAttributeNS('http://www.w3.org/1999/xlink', 'href');
    if (href && !href.startsWith('#') && !href.startsWith('data:')) { el.removeAttribute('href'); el.removeAttributeNS('http://www.w3.org/1999/xlink', 'href'); }
  }
}

// Replace <use> with real copies so every shape exists in the tree.
function inlineUses(doc, svg) {
  for (let pass = 0; pass < 6; pass++) {
    const uses = [...svg.querySelectorAll('use')];
    if (!uses.length) return;
    for (const u of uses) {
      const ref = u.getAttribute('href') || u.getAttributeNS('http://www.w3.org/1999/xlink', 'href') || '';
      const target = ref.startsWith('#') ? svg.querySelector(`[id="${CSS.escape(ref.slice(1))}"]`) : null;
      const g = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
      for (const a of u.attributes) if (!['href', 'xlink:href', 'x', 'y', 'width', 'height', 'transform', 'id'].includes(a.name)) g.setAttribute(a.name, a.value);
      const tx = parseFloat(u.getAttribute('x')) || 0, ty = parseFloat(u.getAttribute('y')) || 0;
      g.setAttribute('transform', `${u.getAttribute('transform') || ''} translate(${tx},${ty})`);
      if (target && !target.contains(u)) {
        let clone = target.cloneNode(true);
        if (clone.localName === 'symbol') {
          const inner = doc.createElementNS('http://www.w3.org/2000/svg', 'g');
          while (clone.firstChild) inner.appendChild(clone.firstChild);
          clone = inner;
        }
        clone.removeAttribute('id');
        clone.querySelectorAll('[id]').forEach((n) => n.removeAttribute('id'));
        g.appendChild(clone);
      }
      u.replaceWith(g);
    }
  }
}

function gradientColor(svg, val) {
  const m = /url\(\s*["']?#([^"')]+)["']?\s*\)/.exec(val || '');
  if (!m) return null;
  const g = svg.querySelector(`[id="${CSS.escape(m[1])}"]`);
  const stop = g?.querySelector('stop');
  if (!stop) return '#000000';
  const win = svg.ownerDocument.defaultView;
  return cssToHex(win.getComputedStyle(stop).stopColor) || '#000000';
}

export async function importSVG(text, opts = {}) {
  const parsed = new DOMParser().parseFromString(text, 'image/svg+xml');
  if (parsed.querySelector('parsererror') || parsed.documentElement.localName !== 'svg') throw new Error('This SVG file could not be read (it may be damaged).');
  const isIllustrator = /Adobe Illustrator/i.test(text.slice(0, 2000));
  const ppi = opts.svgPPI || (isIllustrator ? 72 : 96);

  const f = getFrame();
  const doc = f.contentDocument;
  doc.body.innerHTML = '';
  const svg = doc.importNode(parsed.documentElement, true);
  sanitize(svg);
  inlineUses(doc, svg);

  // Work out the size of one user unit in mm.
  const vb = (svg.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
  const hasVB = vb.length === 4 && vb.every((n) => !Number.isNaN(n)) && vb[2] > 0 && vb[3] > 0;
  let wmm = unitToMM(svg.getAttribute('width'), ppi), hmm = unitToMM(svg.getAttribute('height'), ppi);
  let ux = 25.4 / ppi, uy = 25.4 / ppi, ox = 0, oy = 0;
  if (hasVB) {
    if (wmm == null && hmm == null) { wmm = vb[2] * 25.4 / ppi; hmm = vb[3] * 25.4 / ppi; }
    else if (wmm == null) wmm = hmm * vb[2] / vb[3];
    else if (hmm == null) hmm = wmm * vb[3] / vb[2];
    ux = wmm / vb[2]; uy = hmm / vb[3];
    if (Math.abs(ux - uy) / Math.max(ux, uy) > 0.01) ux = uy = Math.min(ux, uy); // 'meet'
    ox = vb[0]; oy = vb[1];
  }
  // Render at a fixed size so CTMs are well defined.
  svg.setAttribute('width', '1000'); svg.setAttribute('height', '1000');
  if (!hasVB) svg.setAttribute('viewBox', `0 0 1000 1000`);
  svg.setAttribute('overflow', 'visible');
  doc.body.appendChild(svg);

  const win = doc.defaultView;
  const rootInv = (() => { const m = svg.getScreenCTM(); return invert([m.a, m.b, m.c, m.d, m.e, m.f]); })();
  const toMM = [ux, 0, 0, uy, -ox * ux, -oy * uy];

  const design = { paths: [], images: [], warnings: [] };
  let textCount = 0, imageCount = 0, skipped = 0;
  textCount = svg.querySelectorAll('text').length;
  imageCount = svg.querySelectorAll('image').length;

  // Pieces: walk down through single wrapper groups until the file splits into several
  // children. If those are groups (one per design, as CorelDRAW/Illustrator/Inkscape save
  // them), remember which piece each shape belongs to so the file can be split later.
  const DRAWABLE = /^(g|a|switch|path|rect|circle|ellipse|line|polyline|polygon)$/;
  let node = svg, pieces = [];
  for (let guard = 0; guard < 30; guard++) {
    const kids = [...node.children].filter((k) => DRAWABLE.test(k.localName) && !k.closest(SKIP_ANCESTORS));
    if (kids.length === 1 && /^(g|a|switch)$/.test(kids[0].localName)) { node = kids[0]; continue; }
    pieces = kids; break;
  }
  const pieceOf = new Map();
  if (pieces.length >= 2 && pieces.length <= 1000 && pieces.some((k) => k.localName === 'g')) {
    pieces.forEach((pc, i) => { pieceOf.set(pc, i); for (const sh of pc.querySelectorAll(SHAPES)) pieceOf.set(sh, i); });
    design.groupCount = pieces.length;
  }

  for (const el of svg.querySelectorAll(SHAPES)) {
    if (el.closest(SKIP_ANCESTORS)) continue;
    const cs = win.getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || cs.visibility === 'collapse') continue;
    let hidden = false;
    for (let a = el; a && a !== svg; a = a.parentElement) { if (win.getComputedStyle(a).display === 'none') { hidden = true; break; } }
    if (hidden) continue;
    if (parseFloat(cs.opacity) === 0) continue;

    let stroke = cs.stroke?.startsWith('url') ? gradientColor(svg, cs.stroke) : cssToHex(cs.stroke);
    let fill = cs.fill?.startsWith('url') ? gradientColor(svg, cs.fill) : cssToHex(cs.fill);
    if (parseFloat(cs.strokeOpacity) === 0 || parseFloat(cs.strokeWidth) === 0) stroke = null;
    if (parseFloat(cs.fillOpacity) === 0) fill = null;
    if (['line', 'polyline'].includes(el.localName)) fill = el.localName === 'polyline' ? fill : null;
    if (!stroke && !fill) { skipped++; continue; }

    const ctm = el.getScreenCTM();
    if (!ctm) continue;
    const m = mul(toMM, mul(rootInv, [ctm.a, ctm.b, ctm.c, ctm.d, ctm.e, ctm.f]));
    const subpaths = pathToSubpaths(shapeToD(el), m, opts.tol);
    if (!subpaths.length) continue;
    design.paths.push({ stroke, fill, subpaths, ...(pieceOf.has(el) ? { group: pieceOf.get(el) } : {}) });
  }
  doc.body.innerHTML = '';

  if (textCount) design.warnings.push(`${textCount} text element(s) were skipped. Convert text to outlines/paths in your design program, or retype it with Add text.`);
  if (imageCount) design.warnings.push(`${imageCount} embedded picture(s) inside the SVG were skipped. Import the picture file directly instead.`);
  if (!design.paths.length) throw new Error('No drawable shapes were found in this SVG.' + (textCount ? ' It only contains text that hasn’t been converted to outlines.' : ''));
  design.meta = { ppi, isIllustrator };
  return normalizeDesign(design);
}
