// Splitting a sheet of designs into separate pieces, joining pieces back together,
// and packing pieces neatly onto the material.
import { apply, emptyBox, addPt, boxValid, normalizeDesign } from './geom.js';
import { objectMatrix, objectBox, makeObject } from './project.js';

function pathBox(p) { const b = emptyBox(); for (const s of p.subpaths) for (let i = 0; i < s.pts.length; i += 2) addPt(b, s.pts[i], s.pts[i + 1]); return b; }

// Returns pieces as lists of path indexes (and image indexes), or [] if the design is one piece.
export function findPieces(design, gap = 0.5) {
  const paths = design.paths, images = design.images || [];
  let groups;
  if (design.groupCount >= 2 && paths.some((p) => p.group !== undefined)) {
    const m = new Map();
    paths.forEach((p, i) => { const g = p.group ?? `x${i}`; if (!m.has(g)) m.set(g, []); m.get(g).push(i); });
    groups = [...m.values()];
  } else {
    // Shapes whose outlines touch or overlap (within `gap` mm) belong to the same piece.
    const boxes = paths.map(pathBox);
    const parent = paths.map((_, i) => i);
    const find = (i) => { while (parent[i] !== i) { parent[i] = parent[parent[i]]; i = parent[i]; } return i; };
    const order = boxes.map((b, i) => i).sort((a, b) => boxes[a].minX - boxes[b].minX);
    for (let a = 0; a < order.length; a++) {
      const A = boxes[order[a]];
      for (let b = a + 1; b < order.length; b++) {
        const B = boxes[order[b]];
        if (B.minX > A.maxX + gap) break;
        if (B.minY <= A.maxY + gap && B.maxY >= A.minY - gap) parent[find(order[a])] = find(order[b]);
      }
    }
    const m = new Map();
    paths.forEach((_, i) => { const r = find(i); if (!m.has(r)) m.set(r, []); m.get(r).push(i); });
    groups = [...m.values()];
  }
  const pieces = groups.map((g) => ({ paths: g, images: [] }));
  images.forEach((_, i) => pieces.push({ paths: [], images: [i] }));
  return pieces.length >= 2 ? pieces : [];
}

// Turn one object into one object per piece, each staying exactly where it was on the bed.
export function splitObject(o, pieces, opts = {}) {
  const d = o.design, m = objectMatrix(o);
  const sx = opts.scale || (d.width ? o.w / d.width : 1), sy = opts.scale || (d.height ? o.h / d.height : 1);
  return pieces.map((pc, k) => {
    const sub = {
      paths: pc.paths.map((i) => ({ stroke: d.paths[i].stroke, fill: d.paths[i].fill, subpaths: d.paths[i].subpaths.map((s) => ({ pts: s.pts.slice(), closed: s.closed })) })),
      images: pc.images.map((i) => ({ ...d.images[i] })),
      warnings: [],
    };
    const b = emptyBox();
    for (const p of sub.paths) for (const s of p.subpaths) for (let i = 0; i < s.pts.length; i += 2) addPt(b, s.pts[i], s.pts[i + 1]);
    for (const im of sub.images) { addPt(b, im.x, im.y); addPt(b, im.x + im.w, im.y + im.h); }
    const [cx, cy] = apply(m, (b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2);
    normalizeDesign(sub);
    const n = makeObject(sub, `${o.name} ${k + 1}`, o.source ? { ...o.source, piece: k } : { kind: 'piece' });
    Object.assign(n, { w: Math.max(0.01, sub.width * sx), h: Math.max(0.01, sub.height * sy), rot: o.rot, flipX: o.flipX, flipY: o.flipY, cx, cy });
    return n;
  });
}

// Join several objects into one (their shapes are baked into bed position).
export function groupObjects(list, name) {
  if (list.some((o) => o.design.images?.length && (o.rot % 360 || o.flipX || o.flipY))) throw new Error('Rotated or mirrored pictures can’t be grouped. Reset their rotation first.');
  const paths = [], images = [];
  for (const o of list) {
    const m = objectMatrix(o);
    for (const p of o.design.paths) paths.push({ stroke: p.stroke, fill: p.fill, subpaths: p.subpaths.map((s) => { const pts = new Array(s.pts.length); for (let i = 0; i < s.pts.length; i += 2) { const q = apply(m, s.pts[i], s.pts[i + 1]); pts[i] = q[0]; pts[i + 1] = q[1]; } return { pts, closed: s.closed }; }) });
    for (const im of o.design.images || []) { const a = apply(m, im.x, im.y), c = apply(m, im.x + im.w, im.y + im.h); images.push({ ...im, x: Math.min(a[0], c[0]), y: Math.min(a[1], c[1]), w: Math.abs(c[0] - a[0]), h: Math.abs(c[1] - a[1]) }); }
  }
  const design = { paths, images, warnings: [] };
  const b = emptyBox();
  for (const o of list) { const ob = objectBox(o); addPt(b, ob.minX, ob.minY); addPt(b, ob.maxX, ob.maxY); }
  normalizeDesign(design);
  const g = makeObject(design, name || 'Group', { kind: 'group' });
  g.cx = (b.minX + b.maxX) / 2; g.cy = (b.minY + b.maxY) / 2;
  return g;
}

// Shelf packing: biggest first, left to right, back to front, inside `area`. Returns how many didn't fit.
export function pack(list, area0, gap = 1.5) {
  const area = { x: area0.x + gap, y: area0.y + gap, w: area0.w - 2 * gap, h: area0.h - 2 * gap }; // keep clear of the edges
  const items = list.map((o) => { const b = objectBox(o); return { o, w: b.maxX - b.minX, h: b.maxY - b.minY, b }; }).sort((a, b) => b.h - a.h || b.w - a.w);
  let x = area.x, y = area.y, rowH = 0, overflow = 0;
  for (const it of items) {
    if (x > area.x && x + it.w > area.x + area.w + 0.01) { x = area.x; y += rowH + gap; rowH = 0; }
    if (y + it.h > area.y + area.h + 0.01) overflow++;
    it.o.cx += x - it.b.minX; it.o.cy += y - it.b.minY;
    x += it.w + gap; rowH = Math.max(rowH, it.h);
  }
  return overflow;
}

export function boxOfList(list) { const b = emptyBox(); for (const o of list) { const ob = objectBox(o); addPt(b, ob.minX, ob.minY); addPt(b, ob.maxX, ob.maxY); } return boxValid(b) ? b : null; }
