import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveSettings, learnEstimates, DEFAULT_MODEL, estimate, frameOps, traceLoops, toGcode, checkBounds, scanlineFill, fmtTime, QUALITY_STEPS } from '../public/js/gcode.js';

const machine = { bedW: 100, bedH: 100, origin: 'front-left', smax: 1000, travelSpeed: 3000, returnHome: true };

test('quality and darkness sliders leave cuts alone', () => {
  const cut = { mode: 'cut', power: 100, speed: 300, passes: 3 };
  assert.deepEqual(effectiveSettings(cut, { quality: 2, darkness: 50 }), cut);
});

test('neutral sliders change nothing; darkness scales engraving power', () => {
  const s = { mode: 'fill', power: 40, speed: 2000, passes: 1 };
  assert.deepEqual(effectiveSettings(s, { quality: 0, darkness: 0 }), s);
  assert.ok(effectiveSettings(s, { quality: 0, darkness: 20 }).power > 40);
  assert.ok(effectiveSettings(s, { quality: 0, darkness: -20 }).power < 40);
  assert.ok(effectiveSettings({ ...s, power: 95 }, { quality: 0, darkness: 50 }).power <= 100, 'never above 100%');
});

test('faster quality raises power to keep darkness roughly the same', () => {
  const s = { mode: 'fill', power: 40, speed: 2000, passes: 1 };
  const fast = effectiveSettings(s, { quality: -2, darkness: 0 });
  assert.ok(fast.speed > s.speed && fast.power > s.power);
  assert.equal(QUALITY_STEPS.length, 5);
});

test('estimates learn from finished jobs', () => {
  assert.deepEqual(learnEstimates([]), DEFAULT_MODEL);
  const log = Array.from({ length: 6 }, () => ({ estimated: 100, actual: 150, parts: { v: 50, r: 30, t: 20 } }));
  const m = learnEstimates(log);
  assert.ok(m.n >= 6);
  assert.ok(m.v * 50 + m.r * 30 + m.t * 20 > 100, 'learned model predicts longer jobs');
});

test('frame traces the box and keeps tracing for about two minutes in loop mode', () => {
  const box = { minX: 10, minY: 10, maxX: 30, maxY: 20 };
  const one = frameOps(box, 1, 3000, 1);
  assert.equal(one.filter((o) => o.t === 'burn').length, 4);
  const loops = traceLoops(box, 3000);
  const moving = loops * 60 / (3000 / 60); // 60 mm per loop at 3000 mm/min
  assert.ok(moving <= 120 && moving > 60, `${loops} loops, ${moving}s of movement (plus corner slow-downs)`);
});

test('laser dot frame never asks for more than the dot power', () => {
  const g = toGcode(frameOps({ minX: 0, minY: 0, maxX: 10, maxY: 10 }, 1, 3000, 1), { ...machine, constantPower: true }, { name: 'Frame' });
  const S = [...g.matchAll(/S(\d+(?:\.\d+)?)/g)].map((m) => +m[1]);
  assert.ok(Math.max(...S) <= 10, `max S ${Math.max(...S)} (1% of 1000)`);
});

test('out-of-bounds designs are caught', () => {
  assert.equal(checkBounds({ minX: 0, minY: 0, maxX: 50, maxY: 50 }, machine), null);
  assert.ok(checkBounds({ minX: -5, minY: 0, maxX: 50, maxY: 50 }, machine));
  assert.ok(checkBounds({ minX: 0, minY: 0, maxX: 120, maxY: 50 }, machine));
});

test('scanline fill of a square yields horizontal lines inside it', () => {
  const lines = scanlineFill([[{ pts: [0, 0, 10, 0, 10, 10, 0, 10], closed: true }]], 1);
  assert.ok(lines.length >= 9 && lines.length <= 11, `${lines.length} rows`);
  for (const row of lines.flat(Infinity).filter((v) => typeof v === 'number')) assert.ok(row >= -0.001 && row <= 10.001);
});

test('time formatting', () => {
  assert.equal(typeof fmtTime(75), 'string');
  assert.match(fmtTime(3725), /1/);
});

// ---- job preview timing ----
import { opTimes, locateTime, planJob } from '../public/js/gcode.js';

const demoOps = [
  { t: 'move', x: 10, y: 90 },
  { t: 'burn', x: 30, y: 90, p: 40, f: 1200, k: 'v' },
  { t: 'burn', x: 30, y: 70, p: 40, f: 1200, k: 'v' },
  { t: 'move', x: 50, y: 50 },
  { t: 'burn', x: 60, y: 50, p: 80, f: 600, k: 'r' },
];

test('the preview clock ends exactly on the estimated time', () => {
  for (const model of [undefined, { v: 1.3, r: 0.9, t: 1.6, n: 8 }]) {
    const times = opTimes(demoOps, machine, model);
    assert.equal(times.length, demoOps.length);
    assert.ok(Math.abs(times[times.length - 1] - estimate(demoOps, machine, model).seconds) < 1e-9);
    for (let i = 1; i < times.length; i++) assert.ok(times[i] >= times[i - 1], 'time never runs backwards');
  }
});

test('the preview finds the head position at any moment', () => {
  const times = opTimes(demoOps, machine);
  const start = [0, machine.bedH];
  const at0 = locateTime(demoOps, times, 0, start);
  assert.deepEqual([at0.i, at0.x, at0.y, at0.done], [0, 0, 100, false], 'starts at the home corner');
  // Half-way through the second move (a 20 mm burn along X).
  const mid = locateTime(demoOps, times, (times[0] + times[1]) / 2, start);
  assert.equal(mid.i, 1);
  assert.ok(Math.abs(mid.x - 20) < 1e-6 && mid.y === 90, `got ${mid.x},${mid.y}`);
  // Exactly on a boundary belongs to the next move, at its start.
  const edge = locateTime(demoOps, times, times[1], start);
  assert.deepEqual([edge.i, edge.x, edge.y], [2, 30, 90]);
  const end = locateTime(demoOps, times, times[4] + 5, start);
  assert.deepEqual([end.i, end.x, end.y, end.done], [4, 60, 50, true]);
  assert.equal(locateTime([], new Float64Array(0), 3, start).done, true, 'empty job');
});

test('the plan records which moves belong to which layer, in running order', async () => {
  const sq = (x, y, s, fill, stroke) => ({ subpaths: [{ pts: [x, y, x + s, y, x + s, y + s, x, y + s], closed: true }], fill, stroke });
  const design = { width: 100, height: 100, paths: [sq(10, 10, 20, '#000000', null), sq(5, 5, 30, null, '#ff0000')] };
  const obj = { id: 'o1', name: 'squares', design, cx: 50, cy: 50, w: 100, h: 100, rot: 0 };
  const keyOf = (kind, color) => `${kind}|${color}`;
  const layerInfo = { keyOf, layers: [{ key: 'stroke|#ff0000', kind: 'stroke', color: '#ff0000' }, { key: 'fill|#000000', kind: 'fill', color: '#000000' }] };
  const layerSettings = {
    'fill|#000000': { mode: 'fill', power: 40, speed: 2000, interval: 1, passes: 1 },
    'stroke|#ff0000': { mode: 'cut', power: 100, speed: 300, passes: 2 },
  };
  const plan = await planJob([obj], layerInfo, layerSettings, machine, { quality: 0, darkness: 0 });
  assert.deepEqual(plan.sections.map((s) => s.mode), ['fill', 'cut'], 'engraving runs before cutting');
  assert.equal(plan.sections[0].start, 0);
  assert.equal(plan.sections[0].end, plan.sections[1].start, 'sections follow on with no gap');
  assert.equal(plan.sections[1].end, plan.ops.length);
});
