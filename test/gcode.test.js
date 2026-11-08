import { test } from 'node:test';
import assert from 'node:assert/strict';
import { effectiveSettings, learnEstimates, DEFAULT_MODEL, frameOps, traceLoops, toGcode, checkBounds, scanlineFill, fmtTime, QUALITY_STEPS } from '../public/js/gcode.js';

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
