// PDF / Adobe Illustrator (.ai, PDF-compatible) importer using the bundled pdf.js.
// Extracts real vector paths with their colours, rather than a picture of the page.
import { mul, apply, flattenCubic, flattenQuad, cleanSubpath, normalizeDesign } from '../geom.js';

let lib;
export async function pdfjs() {
  if (!lib) {
    lib = await import('/vendor/pdfjs/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs/pdf.worker.min.mjs';
  }
  return lib;
}

export async function openPdf(data) {
  const L = await pdfjs();
  try {
    return await L.getDocument({ data, isEvalSupported: false, enableXfa: false, useSystemFonts: false }).promise;
  } catch (e) {
    if (e?.name === 'PasswordException') throw new Error('This PDF is password-protected. Open it with the password and save an unlocked copy first.');
    if (/Invalid PDF/i.test(e?.message || '')) throw new Error('This file is not a readable PDF. Older Illustrator files saved without “PDF compatible” can’t be opened; re-save as SVG or PDF.');
    throw e;
  }
}

export async function importPDF(buffer, opts = {}) {
  const L = await pdfjs();
  const OPS = L.OPS;
  const doc = await openPdf(new Uint8Array(buffer));
  const pageNo = Math.min(Math.max(1, opts.page || 1), doc.numPages);
  const page = await doc.getPage(pageNo);
  const vp = page.getViewport({ scale: 1 });
  const ptToMM = 25.4 / 72;
  const base = mul([ptToMM, 0, 0, ptToMM, 0, 0], vp.transform);
  const ops = await page.getOperatorList({ annotationMode: L.AnnotationMode.DISABLE });
  const tol = opts.tol || 0.01;

  const design = { paths: [], images: [], warnings: [], pageCount: doc.numPages, page: pageNo };
  let st = { ctm: base, fill: '#000000', stroke: '#000000' };
  const stack = [];
  let textOps = 0, imageOps = 0, patternFills = 0;

  const OP_NAMES = Object.fromEntries(Object.entries(OPS).map(([k, v]) => [v, k]));
  const PAINT = {
    stroke: [false, true, false], closeStroke: [false, true, true],
    fill: [true, false, false], eoFill: [true, false, false],
    fillStroke: [true, true, false], eoFillStroke: [true, true, false],
    closeFillStroke: [true, true, true], closeEOFillStroke: [true, true, true],
  };

  const buildSubpaths = (data, m) => {
    const subs = [];
    let cur = null, x = 0, y = 0, sx = 0, sy = 0;
    const T = (px, py) => apply(m, px, py);
    for (let i = 0; i < data.length;) {
      const op = data[i++];
      if (op === 0) { // moveTo
        if (cur && cur.pts.length > 2) subs.push(cur);
        x = sx = data[i++]; y = sy = data[i++];
        const [tx, ty] = T(x, y); cur = { pts: [tx, ty], closed: false };
      } else if (op === 1) { // lineTo
        x = data[i++]; y = data[i++];
        if (!cur) { const [a, b] = T(sx, sy); cur = { pts: [a, b], closed: false }; }
        const [tx, ty] = T(x, y); cur.pts.push(tx, ty);
      } else if (op === 2) { // curveTo
        const x1 = data[i++], y1 = data[i++], x2 = data[i++], y2 = data[i++], x3 = data[i++], y3 = data[i++];
        if (!cur) { const [a, b] = T(x, y); cur = { pts: [a, b], closed: false }; }
        const a = T(x, y), b = T(x1, y1), c = T(x2, y2), e = T(x3, y3);
        flattenCubic(cur.pts, a[0], a[1], b[0], b[1], c[0], c[1], e[0], e[1], tol);
        x = x3; y = y3;
      } else if (op === 3) { // quadraticCurveTo
        const x1 = data[i++], y1 = data[i++], x2 = data[i++], y2 = data[i++];
        if (!cur) { const [a, b] = T(x, y); cur = { pts: [a, b], closed: false }; }
        const a = T(x, y), b = T(x1, y1), e = T(x2, y2);
        flattenQuad(cur.pts, a[0], a[1], b[0], b[1], e[0], e[1], tol);
        x = x2; y = y2;
      } else if (op === 4) { // closePath
        if (cur) { cur.closed = true; subs.push(cur); cur = null; }
        x = sx; y = sy;
      } else break;
    }
    if (cur && cur.pts.length > 2) subs.push(cur);
    return subs.map((s) => ({ pts: cleanSubpath(s.pts, s.closed), closed: s.closed })).filter((s) => s.pts.length >= 4);
  };

  for (let k = 0; k < ops.fnArray.length; k++) {
    const fn = ops.fnArray[k], args = ops.argsArray[k];
    const name = OP_NAMES[fn];
    switch (name) {
      case 'save': stack.push({ ...st }); break;
      case 'restore': if (stack.length) st = stack.pop(); break;
      case 'transform': st.ctm = mul(st.ctm, args); break;
      case 'paintFormXObjectBegin': stack.push({ ...st }); if (args?.[0]) st.ctm = mul(st.ctm, args[0]); break;
      case 'paintFormXObjectEnd': if (stack.length) st = stack.pop(); break;
      case 'setFillRGBColor': st.fill = typeof args[0] === 'string' ? args[0].slice(0, 7) : rgbArgs(args); break;
      case 'setStrokeRGBColor': st.stroke = typeof args[0] === 'string' ? args[0].slice(0, 7) : rgbArgs(args); break;
      case 'setFillColorN': case 'shadingFill': patternFills++; st.fill = '#000000'; break;
      case 'setStrokeColorN': st.stroke = '#000000'; break;
      case 'constructPath': {
        const [paintOp, data] = args;
        const pname = OP_NAMES[paintOp];
        const paint = PAINT[pname];
        if (!paint) break; // endPath (clipping) or unknown
        const raw = data?.[0];
        if (!raw || !raw.length) break;
        const subs = buildSubpaths(raw, st.ctm);
        if (paint[2]) for (const s of subs) s.closed = true;
        if (!subs.length) break;
        design.paths.push({ stroke: paint[1] ? st.stroke : null, fill: paint[0] ? st.fill : null, subpaths: subs });
        break;
      }
      case 'showText': case 'showSpacedText': case 'nextLineShowText': case 'nextLineSetSpacingShowText': textOps++; break;
      case 'paintImageXObject': case 'paintInlineImageXObject': case 'paintImageMaskXObject': case 'paintImageXObjectRepeat': imageOps++; break;
      default: break;
    }
  }

  if (textOps) design.warnings.push('Some live text in this PDF was skipped. If it should be engraved, convert text to outlines in your design program.');
  if (imageOps) design.warnings.push('Embedded pictures in this PDF were skipped; only vector shapes were imported.');
  if (patternFills) design.warnings.push('Gradient or pattern fills were treated as black.');
  if (doc.numPages > 1) design.warnings.push(`This file has ${doc.numPages} pages; page ${pageNo} was imported.`);
  if (!design.paths.length) throw new Error(`No vector shapes found on page ${pageNo}.` + (imageOps ? ' It seems to contain only pictures; import the picture file instead.' : ''));
  try { await (doc.destroy?.() ?? doc.loadingTask?.destroy()); } catch {}
  return normalizeDesign(design);
}

function rgbArgs(a) {
  const h = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return '#' + h(a[0]) + h(a[1]) + h(a[2]);
}

// Render a small thumbnail of page 1 (for the library).
export async function pdfThumbnail(buffer, size = 160) {
  const doc = await openPdf(new Uint8Array(buffer));
  const page = await doc.getPage(1);
  const vp0 = page.getViewport({ scale: 1 });
  const s = size / Math.max(vp0.width, vp0.height);
  const vp = page.getViewport({ scale: s });
  const c = document.createElement('canvas');
  c.width = Math.ceil(vp.width); c.height = Math.ceil(vp.height);
  const ctx = c.getContext('2d');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height);
  await page.render({ canvasContext: ctx, viewport: vp, annotationMode: (await pdfjs()).AnnotationMode.DISABLE }).promise;
  try { await (doc.destroy?.() ?? doc.loadingTask?.destroy()); } catch {}
  return c;
}
