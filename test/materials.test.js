import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUILTIN_MATERIALS, applyMaterial } from '../public/js/materials.js';

test('every built-in material has sane settings for each kind of layer', () => {
  const ids = new Set();
  for (const m of BUILTIN_MATERIALS) {
    assert.ok(!ids.has(m.id), `duplicate id ${m.id}`); ids.add(m.id);
    assert.ok(m.name && m.notes, `${m.id} has a name and notes`);
    for (const mode of ['fill', 'line', 'cut', 'image']) {
      const s = m.settings[mode];
      assert.ok(s, `${m.id} has ${mode} settings`);
      assert.ok(s.power > 0 && s.power <= 100, `${m.id} ${mode} power ${s.power}`);
      assert.ok(s.speed >= 50 && s.speed <= 6000, `${m.id} ${mode} speed ${s.speed}`);
      assert.ok(Number.isInteger(s.passes) && s.passes >= 1 && s.passes <= 10);
    }
  }
});

test('acrylic is offered, can be cut, and warns that clear acrylic will not work', () => {
  const a = BUILTIN_MATERIALS.find((m) => /acrylic/i.test(m.name));
  assert.ok(a, 'acrylic preset exists');
  assert.equal(a.canCut, true);
  assert.equal(a.rotary, undefined, 'a flat material');
  assert.match(a.notes, /clear/i);
  const layers = { x: { mode: 'cut', power: 1, speed: 1, passes: 1 } };
  applyMaterial(a, layers);
  assert.deepEqual([layers.x.power, layers.x.speed, layers.x.passes], [100, 180, 3]);
});
