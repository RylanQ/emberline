// Job preview: plays the planned job on the bed, in the order and at the (scaled) speed the laser
// will run it, so you can check where it starts, what burns first and what gets cut last.

import { opTimes, locateTime } from './gcode.js';
import { MODES } from './layers.js';

const clock = (s) => {
  s = Math.max(0, Math.round(s));
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), r = s % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}` : `${m}:${String(r).padStart(2, '0')}`;
};
const shadeOf = (p) => Math.round(10 + (1 - Math.min(1, p / 100)) * 160);
export const burnColor = (shade) => `rgb(${shade + 40},${Math.round(shade * 0.55)},${Math.round(shade * 0.2)})`;

export class Preview {
  constructor(app, els, redraw) {
    this.app = app; this.els = els; this.redraw = redraw;
    this.ops = []; this.times = new Float64Array(0); this.sections = []; this.total = 0;
    this.start = [0, 0];
    this.t = null;          // null = not scrubbing: the whole job is shown
    this.playing = false;
    this.speed = 'auto';
    this.cache = null;      // Path2D objects built so far (browser only)
    els.play.onclick = () => this.toggle();
    els.seek.oninput = () => {
      const f = els.seek.value / els.seek.max; // read before pause() redraws the bar
      this.playing = false; cancelAnimationFrame(this.raf);
      this.t = f >= 1 ? null : f * this.total;
      this.render();
    };
    els.speed.onchange = () => { this.speed = els.speed.value; };
    this.render();
  }

  // Call whenever the plan (or the view) changes.
  setPlan(plan, machine, model) {
    this.pause();
    this.ops = plan?.ops || [];
    this.sections = plan?.sections || [];
    this.times = opTimes(this.ops, machine, model);
    this.total = this.ops.length ? this.times[this.ops.length - 1] : 0;
    // Flat jobs set off from the machine's home corner; rotary jobs start where the laser already is.
    this.start = machine.rotaryState && this.ops.length ? [this.ops[0].x, this.ops[0].y] : [0, machine.origin === 'rear-left' ? 0 : machine.bedH];
    this.t = null; this.cache = null;
    this.render();
  }

  get scrubbing() { return this.t !== null && this.ops.length > 0; }
  rate() { return this.speed === 'auto' ? Math.max(1, this.total / 20) : Number(this.speed) || 1; }
  where() { return locateTime(this.ops, this.times, this.t ?? this.total, this.start); }

  toggle() { if (this.playing) this.pause(); else this.play(); }
  play() {
    if (!this.ops.length || this.playing) return;
    if (this.t === null || this.t >= this.total) this.t = 0;
    this.playing = true;
    let last = performance.now();
    const tick = (now) => {
      if (!this.playing) return;
      this.t += Math.min(0.1, (now - last) / 1000) * this.rate(); last = now;
      if (this.t >= this.total) { this.t = null; this.playing = false; }
      this.render();
      if (this.playing) this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
    this.render();
  }
  pause() { this.playing = false; cancelAnimationFrame(this.raf); this.render?.(); }

  render() {
    const { els } = this;
    const has = this.ops.length > 0;
    els.play.disabled = !has; els.seek.disabled = !has;
    els.play.textContent = this.playing ? '❚❚' : '▶';
    els.play.title = this.playing ? 'Pause the preview' : 'Play the job from the start';
    els.play.setAttribute('aria-label', els.play.title);
    const t = this.t ?? this.total;
    if (document.activeElement !== els.seek || this.playing) els.seek.value = this.total ? Math.round(t / this.total * els.seek.max) : els.seek.max;
    els.time.textContent = has ? `${clock(t)} / ${clock(this.total)}` : '';
    els.status.textContent = this.statusText();
    this.redraw();
  }

  statusText() {
    if (!this.ops.length) return 'Nothing to preview yet. Set at least one colour to engrave or cut.';
    if (!this.scrubbing) return 'Whole job shown. Press play to watch the order it runs in.';
    const w = this.where(), o = this.ops[w.i];
    const sec = this.sections.find((s) => w.i >= s.start && w.i < s.end);
    const what = sec ? MODES[sec.mode]?.label || sec.mode : 'Job';
    const n = this.sections.indexOf(sec) + 1;
    const step = sec && this.sections.length > 1 ? `Step ${n} of ${this.sections.length}: ` : '';
    if (o.t === 'move' || !(o.p > 0)) return `${step}${what} · moving, laser off`;
    return `${step}${what} · ${Math.round(o.p)}% power · ${Math.round(o.f)} mm/min`;
  }

  // ---- drawing (called by the bed with the canvas already in bed millimetres) ----
  // What has burned so far is kept on its own layer and only the newly finished moves are added
  // each frame, so even photo jobs with hundreds of thousands of moves play smoothly.

  paint(ctx, px) {
    const { ops } = this;
    const w = this.where();
    const T = ctx.getTransform(), cv = ctx.canvas;
    const key = [cv.width, cv.height, T.a, T.b, T.c, T.d, T.e, T.f].join(',');
    const lw = Math.max(px * 1.2, 0.08);
    let L = this.cache;
    if (!L || L.ops !== ops || L.key !== key) { // new plan, or the view moved: start the layers again
      const make = () => { const c = document.createElement('canvas'); c.width = cv.width; c.height = cv.height; return c; };
      L = this.cache = { ops, key, ghost: make(), done: make(), built: 0, x: this.start[0], y: this.start[1] };
      // Ghost: everything the job will burn, faint.
      const g = L.ghost.getContext('2d'); g.setTransform(T);
      const all = new Path2D();
      let [x, y] = this.start;
      for (const o of ops) { if (o.t !== 'move' && o.p > 0) { all.moveTo(x, y); all.lineTo(o.x, o.y); } x = o.x; y = o.y; }
      g.strokeStyle = 'rgba(90,90,90,.22)'; g.lineWidth = lw; g.stroke(all);
    }
    const d = L.done.getContext('2d');
    if (L.built > w.i) { // stepped backwards
      d.setTransform(1, 0, 0, 1, 0, 0); d.clearRect(0, 0, cv.width, cv.height);
      L.built = 0; [L.x, L.y] = this.start;
    }
    if (L.built < w.i) { // add the moves that finished since the last frame
      const fresh = new Map();
      for (; L.built < w.i; L.built++) {
        const o = ops[L.built];
        if (o.t !== 'move' && o.p > 0) {
          const shade = shadeOf(o.p);
          let bp = fresh.get(shade);
          if (!bp) fresh.set(shade, bp = new Path2D());
          bp.moveTo(L.x, L.y); bp.lineTo(o.x, o.y);
        }
        L.x = o.x; L.y = o.y;
      }
      d.setTransform(T); d.lineWidth = lw;
      for (const [shade, bp] of fresh) { d.strokeStyle = burnColor(shade); d.stroke(bp); }
    }
    ctx.save(); ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.drawImage(L.ghost, 0, 0); ctx.drawImage(L.done, 0, 0);
    ctx.restore();
    // The move in progress.
    const o = ops[w.i];
    const burning = o.t !== 'move' && o.p > 0;
    ctx.setLineDash([]);
    ctx.beginPath(); ctx.moveTo(L.x, L.y); ctx.lineTo(w.x, w.y);
    if (burning) { ctx.strokeStyle = burnColor(shadeOf(o.p)); ctx.lineWidth = lw; }
    else { ctx.strokeStyle = 'rgba(30,110,230,.7)'; ctx.lineWidth = px * 0.8; ctx.setLineDash([3 * px, 3 * px]); }
    ctx.stroke(); ctx.setLineDash([]);
    // The laser head.
    const r = 5 * px;
    ctx.beginPath(); ctx.arc(w.x, w.y, r * 2.2, 0, Math.PI * 2);
    ctx.fillStyle = burning ? 'rgba(255,106,26,.28)' : 'rgba(30,110,230,.16)'; ctx.fill();
    ctx.beginPath(); ctx.arc(w.x, w.y, r, 0, Math.PI * 2);
    ctx.fillStyle = burning ? '#ff6a1a' : '#ffffff'; ctx.fill();
    ctx.strokeStyle = burning ? '#7a2c00' : '#1e6ee6'; ctx.lineWidth = 1.5 * px; ctx.stroke();
  }
}
