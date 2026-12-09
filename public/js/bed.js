// The bed canvas: work area, material, designs, selection and toolpath preview.
// Mouse: click to select (Shift adds), drag to move, drag a corner to resize, drag on empty
// space to box-select. Trackpad: two-finger scroll pans, pinch zooms. Space + drag also pans.
import { objectMatrix, objectBox } from './project.js';
import { luminance, emptyBox, addPt, boxValid } from './geom.js';
import { jobOrigin } from './rotary.js';

const pathCache = new WeakMap();
const imgCache = new WeakMap();

function designPaths(design) {
  if (pathCache.has(design)) return pathCache.get(design);
  const list = design.paths.map((p) => {
    const path = new Path2D();
    for (const sp of p.subpaths) {
      path.moveTo(sp.pts[0], sp.pts[1]);
      for (let i = 2; i < sp.pts.length; i += 2) path.lineTo(sp.pts[i], sp.pts[i + 1]);
      if (sp.closed) path.closePath();
    }
    return { stroke: p.stroke, fill: p.fill, path };
  });
  pathCache.set(design, list);
  return list;
}

function designImage(im, redraw) {
  if (imgCache.has(im)) return imgCache.get(im);
  const img = new Image();
  img.onload = redraw;
  img.src = im.dataUrl;
  imgCache.set(im, img);
  return img;
}

export class Bed {
  constructor(canvas, app) {
    this.c = canvas; this.app = app;
    this.ctx = canvas.getContext('2d');
    this.scale = 4; this.ox = 0; this.oy = 0; this.fitted = false; this.autoFit = true;
    this.drag = null; this.pending = false; this.space = false;
    new ResizeObserver(() => { this.resize(); }).observe(canvas.parentElement);
    canvas.addEventListener('pointerdown', (e) => this.down(e));
    canvas.addEventListener('pointermove', (e) => this.move(e));
    canvas.addEventListener('pointerup', (e) => this.up(e));
    canvas.addEventListener('pointercancel', (e) => this.up(e));
    canvas.addEventListener('wheel', (e) => this.wheel(e), { passive: false });
    canvas.addEventListener('dblclick', () => this.fit());
    window.addEventListener('keydown', (e) => { if (e.code === 'Space' && !/INPUT|TEXTAREA|SELECT/.test(document.activeElement?.tagName)) { this.space = true; this.c.style.cursor = 'grab'; } });
    window.addEventListener('keyup', (e) => { if (e.code === 'Space') { this.space = false; this.c.style.cursor = 'default'; } });
  }

  get bed() { return this.app.machine(); }

  resize() {
    const r = this.c.parentElement.getBoundingClientRect();
    this.dpr = window.devicePixelRatio || 1;
    this.w = r.width; this.h = r.height;
    this.c.width = Math.round(r.width * this.dpr); this.c.height = Math.round(r.height * this.dpr);
    if (!this.fitted || this.autoFit) this.fit(); else this.draw();
  }

  fit() {
    const { bedW, bedH } = this.bed;
    const m = 36;
    this.scale = Math.max(0.5, Math.min((this.w - m * 2) / bedW, (this.h - m * 2) / bedH));
    this.ox = (this.w - bedW * this.scale) / 2; this.oy = (this.h - bedH * this.scale) / 2;
    this.fitted = true; this.autoFit = true;
    this.draw();
  }

  zoomBy(f) {
    const cx = this.w / 2, cy = this.h / 2;
    const ns = Math.max(0.5, Math.min(80, this.scale * f));
    this.ox = cx - (cx - this.ox) * ns / this.scale; this.oy = cy - (cy - this.oy) * ns / this.scale;
    this.scale = ns; this.autoFit = false; this.draw();
  }

  toMM(e) { const r = this.c.getBoundingClientRect(); return [(e.clientX - r.left - this.ox) / this.scale, (e.clientY - r.top - this.oy) / this.scale]; }

  draw() {
    if (this.pending) return;
    this.pending = true;
    requestAnimationFrame(() => { this.pending = false; this.paint(); });
  }

  selBox() {
    const sel = this.app.selection();
    if (!sel.length) return null;
    const b = emptyBox();
    for (const o of sel) { const ob = objectBox(o); addPt(b, ob.minX, ob.minY); addPt(b, ob.maxX, ob.maxY); }
    return boxValid(b) ? b : null;
  }

  paint() {
    const { ctx, dpr } = this;
    const { bedW, bedH } = this.bed;
    const css = getComputedStyle(document.documentElement);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, this.c.width, this.c.height);
    const B = (extra = [1, 0, 0, 1, 0, 0]) => {
      const s = this.scale * dpr;
      ctx.setTransform(s, 0, 0, s, this.ox * dpr, this.oy * dpr);
      ctx.transform(...extra);
    };
    // Bed
    B();
    ctx.shadowColor = 'rgba(0,0,0,.18)'; ctx.shadowBlur = 18 * dpr; ctx.shadowOffsetY = 3 * dpr;
    ctx.fillStyle = css.getPropertyValue('--bed'); ctx.fillRect(0, 0, bedW, bedH);
    ctx.shadowColor = 'transparent';
    const px = 1 / this.scale;
    // Material piece
    const stock = this.app.stockRect();
    if (stock) {
      ctx.fillStyle = 'rgba(214, 178, 122, .28)';
      ctx.fillRect(stock.x, stock.y, stock.w, stock.h);
    }
    for (let i = 0; i <= Math.max(bedW, bedH); i += 5) {
      const major = i % 10 === 0;
      ctx.strokeStyle = css.getPropertyValue(major ? '--bed-grid-major' : '--bed-grid');
      ctx.lineWidth = px;
      ctx.beginPath();
      if (i <= bedW) { ctx.moveTo(i, 0); ctx.lineTo(i, bedH); }
      if (i <= bedH) { ctx.moveTo(0, i); ctx.lineTo(bedW, i); }
      ctx.stroke();
    }
    if (stock) {
      ctx.strokeStyle = 'rgba(150, 105, 45, .9)'; ctx.lineWidth = 1.5 * px; ctx.setLineDash([4 * px, 3 * px]);
      ctx.strokeRect(stock.x, stock.y, stock.w, stock.h); ctx.setLineDash([]);
    }
    // Axis labels
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = css.getPropertyValue('--muted');
    ctx.font = '10px ' + css.getPropertyValue('--font');
    ctx.textAlign = 'center';
    for (let i = 0; i <= bedW; i += 20) ctx.fillText(String(i), this.ox + i * this.scale, this.oy + bedH * this.scale + 14);
    ctx.textAlign = 'right';
    const front = this.bed.origin !== 'rear-left';
    for (let v = 0; v <= bedH + 0.01; v += 20) ctx.fillText(String(v), this.ox - 6, this.oy + (front ? bedH - v : v) * this.scale + 3);
    ctx.textAlign = 'left';
    const rot = this.bed.rotaryState;
    if (rot) {
      ctx.fillText(rot.mode === 'h' ? `Rotary: unrolled surface · ↕ around the object (${rot.circ.toFixed(0)} mm) · ↔ along it` : `Rotary: unrolled surface · ↔ around the object (${rot.circ.toFixed(0)} mm) · ↕ along it`, this.ox, this.oy - 8);
    } else ctx.fillText(front ? 'Back of machine' : 'Back (origin)', this.ox, this.oy - 8);
    if (stock && stock.label) { ctx.fillStyle = 'rgba(150, 105, 45, 1)'; ctx.fillText(stock.label, this.ox + stock.x * this.scale + 4, this.oy + (stock.y + stock.h) * this.scale - 5); }

    const toolpath = this.app.viewMode === 'toolpath' && this.app.plan;
    const objects = this.app.objects();
    for (const o of objects) {
      const m = objectMatrix(o);
      const k = Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1;
      B(m);
      for (const im of o.design.images || []) {
        const mode = this.app.modeFor('image', null, o.id);
        const prev = mode === 'image' ? this.app.imagePreview(o, im) : null;
        ctx.globalAlpha = toolpath ? 0.15 : mode === 'off' ? 0.25 : 1;
        if (prev) {
          ctx.imageSmoothingEnabled = prev.width < im.w * this.scale * k * dpr / 1.5 ? false : true;
          ctx.drawImage(prev, im.x, im.y, im.w, im.h);
          ctx.imageSmoothingEnabled = true;
        } else {
          const img = designImage(im, () => this.draw());
          if (img.complete) ctx.drawImage(img, im.x, im.y, im.w, im.h);
        }
        ctx.globalAlpha = 1;
      }
      for (const p of designPaths(o.design)) {
        if (p.fill) this.paintElement(p, 'fill', p.fill, k, toolpath);
        if (p.stroke) this.paintElement(p, 'stroke', p.stroke, k, toolpath);
      }
    }
    if (toolpath && !this.app.calibOverlay) this.paintToolpath(B);
    if (rot && !this.app.calibOverlay) this.paintStart(rot, B);
    if (this.app.calibOverlay) { // fade the project so the test stands out
      B(); ctx.fillStyle = 'rgba(247,246,243,.8)'; ctx.fillRect(0, 0, bedW, bedH);
      this.app.calibOverlay(ctx, B, this.scale); this.handles = null; return;
    }

    // Selection
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const accent = css.getPropertyValue('--accent');
    const sel = this.app.selection();
    this.handles = null;
    if (sel.length && !toolpath) {
      if (sel.length > 1) {
        ctx.strokeStyle = accent; ctx.lineWidth = 1; ctx.setLineDash([2, 3]);
        for (const o of sel) { const b = objectBox(o); ctx.strokeRect(this.ox + b.minX * this.scale - 2, this.oy + b.minY * this.scale - 2, (b.maxX - b.minX) * this.scale + 4, (b.maxY - b.minY) * this.scale + 4); }
      }
      const b = this.selBox();
      const x0 = this.ox + b.minX * this.scale - 4, y0 = this.oy + b.minY * this.scale - 4, x1 = this.ox + b.maxX * this.scale + 4, y1 = this.oy + b.maxY * this.scale + 4;
      ctx.strokeStyle = accent; ctx.lineWidth = 1.2; ctx.setLineDash([5, 4]);
      ctx.strokeRect(x0, y0, x1 - x0, y1 - y0);
      ctx.setLineDash([]);
      ctx.fillStyle = '#fff';
      this.handles = [[x0, y0], [x1, y0], [x0, y1], [x1, y1]];
      for (const [hx, hy] of this.handles) { ctx.fillRect(hx - 4, hy - 4, 8, 8); ctx.strokeRect(hx - 4, hy - 4, 8, 8); }
    }
    // Box-select rectangle
    if (this.drag?.type === 'marquee') {
      const d = this.drag;
      ctx.fillStyle = 'rgba(232, 89, 12, .08)'; ctx.strokeStyle = accent; ctx.lineWidth = 1;
      const x = Math.min(d.sx, d.cx), y = Math.min(d.sy, d.cy), w = Math.abs(d.cx - d.sx), h = Math.abs(d.cy - d.sy);
      ctx.fillRect(x, y, w, h); ctx.strokeRect(x, y, w, h);
    }
    // Out-of-bounds warning outline
    const oob = objects.some((o) => { const b = objectBox(o); return b.minX < -0.01 || b.minY < -0.01 || b.maxX > bedW + 0.01 || b.maxY > bedH + 0.01; });
    if (oob) { B(); ctx.strokeStyle = css.getPropertyValue('--danger'); ctx.lineWidth = 2 / this.scale; ctx.strokeRect(0, 0, bedW, bedH); }
  }

  // Rotary: mark the point of the design that goes under the laser at the start.
  paintStart(rot, B) {
    const objs = this.app.objects();
    let box = this.app.plan && boxValid(this.app.plan.box) ? this.app.plan.box : null;
    if (!box && objs.length) { box = emptyBox(); for (const o of objs) { const b = objectBox(o); addPt(box, b.minX, b.minY); addPt(box, b.maxX, b.maxY); } }
    if (!box || !boxValid(box)) return;
    const [x, y] = jobOrigin(box, rot);
    const { ctx, dpr } = this;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    const sx = this.ox + x * this.scale, sy = this.oy + y * this.scale;
    ctx.strokeStyle = '#c92a2a'; ctx.fillStyle = '#c92a2a'; ctx.lineWidth = 1.5;
    ctx.beginPath(); ctx.arc(sx, sy, 6, 0, Math.PI * 2); ctx.moveTo(sx - 10, sy); ctx.lineTo(sx + 10, sy); ctx.moveTo(sx, sy - 10); ctx.lineTo(sx, sy + 10); ctx.stroke();
    ctx.font = '600 10.5px ' + getComputedStyle(document.documentElement).getPropertyValue('--font');
    ctx.fillText('Laser starts here', sx + 9, sy + 15);
  }

  paintElement(p, kind, color, k, faint) {
    const { ctx } = this;
    const mode = this.app.modeFor(kind, color);
    const px = 1 / (this.scale * k);
    const visible = luminance(color) > 0.92 ? '#b8b8b8' : color;
    if (faint) { ctx.strokeStyle = '#c9c9c9'; ctx.lineWidth = px; ctx.stroke(p.path); return; }
    if (mode === 'off') {
      ctx.globalAlpha = 0.35; ctx.strokeStyle = '#9a9a9a'; ctx.lineWidth = px; ctx.setLineDash([3 * px, 3 * px]); ctx.stroke(p.path); ctx.setLineDash([]); ctx.globalAlpha = 1;
      return;
    }
    if (mode === 'fill') {
      ctx.fillStyle = visible; ctx.globalAlpha = 0.85; ctx.fill(p.path, 'evenodd'); ctx.globalAlpha = 1;
      if (visible !== color) { ctx.strokeStyle = visible; ctx.lineWidth = px; ctx.stroke(p.path); }
      return;
    }
    ctx.strokeStyle = visible;
    ctx.lineWidth = (mode === 'cut' ? 2 : 1.3) * px;
    ctx.stroke(p.path);
  }

  paintToolpath(B) {
    const { ctx } = this;
    const ops = this.app.plan.ops;
    B();
    const px = 1 / this.scale;
    const pv = this.app.preview;
    if (pv?.scrubbing && pv.ops === ops) { pv.paint(ctx, px); return; } // playing or paused part-way
    const travel = new Path2D(), burns = new Map();
    let x = 0, y = this.bed.origin === 'rear-left' ? 0 : this.bed.bedH;
    for (const o of ops) {
      if (o.t === 'move') { travel.moveTo(x, y); travel.lineTo(o.x, o.y); }
      else if (o.p > 0) {
        const shade = Math.round(10 + (1 - Math.min(1, o.p / 100)) * 160);
        if (!burns.has(shade)) burns.set(shade, new Path2D());
        const bp = burns.get(shade); bp.moveTo(x, y); bp.lineTo(o.x, o.y);
      }
      x = o.x; y = o.y;
    }
    ctx.strokeStyle = 'rgba(30,110,230,.55)'; ctx.lineWidth = px * 0.8; ctx.setLineDash([3 * px, 3 * px]); ctx.stroke(travel); ctx.setLineDash([]);
    for (const [shade, bp] of burns) { ctx.strokeStyle = `rgb(${shade + 40},${Math.round(shade * 0.55)},${Math.round(shade * 0.2)})`; ctx.lineWidth = Math.max(px * 1.2, 0.08); ctx.stroke(bp); }
  }

  hit(mx, my) {
    const objs = this.app.objects();
    const pad = 4 / this.scale;
    for (let i = objs.length - 1; i >= 0; i--) {
      const b = objectBox(objs[i]);
      if (mx >= b.minX - pad && mx <= b.maxX + pad && my >= b.minY - pad && my <= b.maxY + pad) return objs[i];
    }
    return null;
  }

  down(e) {
    const r = this.c.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    this.c.setPointerCapture(e.pointerId);
    if (this.space || e.button === 1 || e.button === 2) { this.drag = { type: 'pan', start: [sx, sy], ox: this.ox, oy: this.oy }; return; }
    if (this.app.viewMode === 'toolpath' || this.app.calibOverlay) { this.drag = { type: 'pan', start: [sx, sy], ox: this.ox, oy: this.oy }; return; }
    const [mx, my] = this.toMM(e);
    if (this.handles) {
      for (const [hx, hy] of this.handles) if (Math.abs(sx - hx) < 9 && Math.abs(sy - hy) < 9) {
        const b = this.selBox();
        const c = [(b.minX + b.maxX) / 2, (b.minY + b.maxY) / 2];
        this.app.checkpoint();
        this.drag = { type: 'scale', c, start: [mx, my], items: this.app.selection().map((o) => ({ o, w: o.w, h: o.h, cx: o.cx, cy: o.cy })) };
        return;
      }
    }
    const o = this.hit(mx, my);
    if (o) {
      if (e.shiftKey || e.metaKey) { this.app.toggleSelect(o.id); return; }
      if (!this.app.isSelected(o.id)) this.app.select([o.id]);
      this.app.checkpoint();
      this.drag = { type: 'move', start: [mx, my], moved: false, items: this.app.selection().map((x) => ({ o: x, cx: x.cx, cy: x.cy })) };
      this.c.style.cursor = 'grabbing';
    } else {
      if (!e.shiftKey) this.app.select([]);
      this.drag = { type: 'marquee', sx, sy, cx: sx, cy: sy, add: e.shiftKey };
    }
  }

  move(e) {
    const [mx, my] = this.toMM(e);
    this.app.showCursor(mx, my);
    const d = this.drag;
    if (!d) {
      if (!this.space) {
        const r = this.c.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        const onHandle = this.handles?.some(([hx, hy]) => Math.abs(sx - hx) < 9 && Math.abs(sy - hy) < 9);
        this.c.style.cursor = onHandle ? 'nwse-resize' : (this.app.viewMode !== 'toolpath' && this.hit(mx, my)) ? 'grab' : 'default';
      }
      return;
    }
    if (d.type === 'move') {
      let dx = mx - d.start[0], dy = my - d.start[1];
      if (!e.altKey) { dx = Math.round(dx * 2) / 2; dy = Math.round(dy * 2) / 2; } // gentle 0.5 mm snap
      for (const it of d.items) { it.o.cx = it.cx + dx; it.o.cy = it.cy + dy; }
      d.moved = true;
      this.app.changed(false);
    } else if (d.type === 'scale') {
      const f = Math.max(0.02, Math.hypot(mx - d.c[0], my - d.c[1]) / Math.max(0.01, Math.hypot(d.start[0] - d.c[0], d.start[1] - d.c[1])));
      for (const it of d.items) {
        it.o.w = Math.max(0.2, it.w * f); it.o.h = Math.max(0.2, it.h * f);
        it.o.cx = d.c[0] + (it.cx - d.c[0]) * f; it.o.cy = d.c[1] + (it.cy - d.c[1]) * f;
      }
      this.app.changed(false);
    } else if (d.type === 'pan') {
      const r = this.c.getBoundingClientRect();
      this.ox = d.ox + (e.clientX - r.left - d.start[0]); this.oy = d.oy + (e.clientY - r.top - d.start[1]);
      this.autoFit = false;
      this.draw();
    } else if (d.type === 'marquee') {
      const r = this.c.getBoundingClientRect();
      d.cx = e.clientX - r.left; d.cy = e.clientY - r.top;
      this.draw();
    }
  }

  up(e) {
    const d = this.drag;
    this.drag = null;
    if (d?.type === 'marquee') {
      const a = [(Math.min(d.sx, d.cx) - this.ox) / this.scale, (Math.min(d.sy, d.cy) - this.oy) / this.scale];
      const b = [(Math.max(d.sx, d.cx) - this.ox) / this.scale, (Math.max(d.sy, d.cy) - this.oy) / this.scale];
      if (Math.abs(d.cx - d.sx) > 3 || Math.abs(d.cy - d.sy) > 3) {
        const ids = this.app.objects().filter((o) => { const ob = objectBox(o); return ob.maxX >= a[0] && ob.minX <= b[0] && ob.maxY >= a[1] && ob.minY <= b[1]; }).map((o) => o.id);
        this.app.select(d.add ? [...new Set([...this.app.selection().map((o) => o.id), ...ids])] : ids);
      }
      this.draw();
    } else if (d && (d.type === 'scale' || (d.type === 'move' && d.moved))) this.app.changed(true);
    else if (d?.type === 'move') this.app.discardCheckpoint();
    this.c.style.cursor = this.space ? 'grab' : 'default';
    try { this.c.releasePointerCapture(e.pointerId); } catch {}
  }

  wheel(e) {
    e.preventDefault();
    const r = this.c.getBoundingClientRect();
    const sx = e.clientX - r.left, sy = e.clientY - r.top;
    if (e.ctrlKey || e.metaKey) { // pinch or Cmd+scroll: zoom around the pointer
      const f = Math.exp(-e.deltaY * 0.01);
      const ns = Math.max(0.5, Math.min(80, this.scale * f));
      this.ox = sx - (sx - this.ox) * ns / this.scale; this.oy = sy - (sy - this.oy) * ns / this.scale;
      this.scale = ns;
    } else { this.ox -= e.deltaX; this.oy -= e.deltaY; } // two-finger scroll pans
    this.autoFit = false;
    this.draw();
  }
}
