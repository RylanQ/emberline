// Objects on the bed and their placement.
import { mul, translate, rotate, scale, apply, emptyBox, addPt } from './geom.js';

let nextId = 1;
export function newId() { return `o${Date.now().toString(36)}${(nextId++).toString(36)}`; }

// An object places an imported design on the bed.
// cx, cy: centre on the bed (mm, y down from the top/back edge); w, h: placed size (mm); rot: degrees; flipX/flipY
export function makeObject(design, name, source) {
  return { id: newId(), name, source, design, cx: 50, cy: 50, w: design.width, h: design.height, rot: 0, flipX: false, flipY: false };
}

export function objectMatrix(o) {
  const d = o.design;
  const sx = d.width ? o.w / d.width : 1, sy = d.height ? o.h / d.height : 1;
  return mul(translate(o.cx, o.cy), mul(rotate(o.rot), mul(scale(sx * (o.flipX ? -1 : 1), sy * (o.flipY ? -1 : 1)), translate(-d.width / 2, -d.height / 2))));
}

export function objectBox(o) {
  const m = objectMatrix(o), b = emptyBox();
  const d = o.design;
  if (!o.rot) { // fast path: corners are enough
    for (const [x, y] of [[0, 0], [d.width, 0], [0, d.height], [d.width, d.height]]) { const p = apply(m, x, y); addPt(b, p[0], p[1]); }
    return b;
  }
  for (const p of d.paths) for (const sp of p.subpaths) for (let i = 0; i < sp.pts.length; i += 2) { const q = apply(m, sp.pts[i], sp.pts[i + 1]); addPt(b, q[0], q[1]); }
  for (const im of d.images || []) for (const [x, y] of [[im.x, im.y], [im.x + im.w, im.y], [im.x, im.y + im.h], [im.x + im.w, im.y + im.h]]) { const q = apply(m, x, y); addPt(b, q[0], q[1]); }
  return b;
}

export function unionBox(objects) {
  const b = emptyBox();
  for (const o of objects) { const ob = objectBox(o); addPt(b, ob.minX, ob.minY); addPt(b, ob.maxX, ob.maxY); }
  return b;
}

// Strip heavy fields when saving a project? We keep designs so projects reopen without the source file.
export function serializeProject(p) { return JSON.parse(JSON.stringify(p)); }
