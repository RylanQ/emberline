import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ROTARY_DEFAULTS, detectMode, rotaryState, toRotaryOps, rotaryWrap, virtualMachine } from '../public/js/rotary.js';
import { toGcode } from '../public/js/gcode.js';

const machine = { bedW: 100, bedH: 100, origin: 'front-left', smax: 1000, travelSpeed: 3000, returnHome: true, rotary: { ...ROTARY_DEFAULTS } };
const project = (mode, extra = {}) => ({ rotary: { mode, diameter: 70, engraveDia: 0, origin: 'lower-left', ...extra } });

test('ARR mode is read from the Pixi’s steps-per-mm settings', () => {
  assert.equal(detectMode({ 100: '100', 101: '80' }), 'h');
  assert.equal(detectMode({ 100: '80', 101: '100' }), 'v');
  assert.equal(detectMode({ 100: '100', 101: '100' }), 'off');
});

test('Horizontal rotary is mirrored by default (confirmed on a real ARR)', () => {
  assert.equal(ROTARY_DEFAULTS.mirrorH, true);
  assert.equal(rotaryState(project('h'), machine).mirror, true);
  assert.equal(rotaryState(project('v'), machine).mirror, false);
});

test('roller scale: 10 mm around the object is 8.125 mm of roller axis', () => {
  const st = rotaryState(project('h'), machine);
  assert.ok(Math.abs(st.k - 0.8125) < 0.001, `k = ${st.k}`);
  assert.ok(Math.abs(st.circ - Math.PI * 70) < 1e-9);
  // Tapered glass: narrower where the laser burns → bigger rotation per mm.
  const t = rotaryState(project('h', { engraveDia: 60 }), machine);
  assert.ok(t.k > st.k);
});

test('the design canvas becomes the unrolled surface', () => {
  const st = rotaryState(project('h'), machine);
  const vm = virtualMachine(machine, st);
  assert.ok(Math.abs(vm.bedH - Math.PI * 70) < 0.5 || Math.abs(vm.bedW - Math.PI * 70) < 0.5);
  assert.equal(vm.noClamp, true);
});

test('rotary G-code starts where the laser points and returns there', () => {
  const st = rotaryState(project('h'), machine);
  const box = { minX: 0, minY: 0, maxX: 20, maxY: 10 };
  const ops = [{ t: 'move', x: 0, y: 10 }, { t: 'burn', x: 20, y: 10, p: 50, f: 1200, k: 'v' }, { t: 'burn', x: 20, y: 0, p: 50, f: 1200, k: 'v' }];
  const g = toGcode(toRotaryOps(ops, box, st, 3000), { ...machine, ...rotaryWrap(st) }, { name: 'r' }).split('\n');
  const first = g.findIndex((l) => /^G92 X0 Y0/.test(l));
  assert.ok(first >= 0, 'sets a temporary origin at the start point');
  assert.ok(!g.some((l) => /^G92\.1/.test(l) && g.indexOf(l) < first), 'does not clear it before starting');
  assert.ok(g.some((l) => /^G1 X0 Y0 S0 F\d+/.test(l)), 'drives back to the start point');
  assert.match(g.filter((l) => /^G92\.1/.test(l)).pop() || '', /G92\.1/, 'clears the temporary origin at the end');
  // Feed is corrected for the scale and limited so heavy bottles don't slip.
  const feeds = g.map((l) => +(/F(\d+)/.exec(l)?.[1] || 0)).filter(Boolean);
  assert.ok(Math.max(...feeds) <= 3000);
});

test('flat jobs clear any temporary origin left from rotary use', () => {
  const g = toGcode([{ t: 'move', x: 1, y: 1 }, { t: 'burn', x: 2, y: 1, p: 10, f: 1000, k: 'v' }], machine, { name: 'f' });
  assert.match(g, /^G92\.1/m);
});
