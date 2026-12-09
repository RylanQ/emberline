import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Machine } from '../server/machine.js';
import { startSim } from '../tools/grbl-sim.js';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms = 5000) {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) { if (fn()) return true; await sleep(30); }
  return false;
}
async function rig(t, mode) {
  const sim = await startSim({ port: 0, mode, speedup: 1, quiet: true });
  const m = new Machine();
  m.on('error', () => {});
  await m.connect({ type: 'tcp', host: '127.0.0.1', port: sim.port });
  assert.ok(await until(() => m.status.state === 'Idle'), 'machine reaches Idle');
  t.after(async () => { await m.disconnect(); await sim.close(); });
  return { sim, m, done: async () => {} };
}
const longJob = (n = 40) => ['G90', 'M4 S0', ...Array.from({ length: n }, (_, i) => `G1 X${(i % 2) * 30 + 10} Y${10 + i} S100 F600`), 'M5'].join('\n');

test('a job that finishes runs to the end', async (t) => {
  const { m, done } = await rig(t, 'off');
  const ends = [];
  m.on('jobEnd', (e) => ends.push(e));
  m.startJob(['G90', 'G1 X5 Y5 F6000', 'G1 X0 Y0 F6000'].join('\n'), 'Tiny');
  assert.ok(await until(() => ends.length, 8000));
  assert.equal(ends[0].ok, true);
  await done();
});

test('stopping a rotary job halts safely and drives back to the start point', async (t) => {
  const { m, done } = await rig(t, 'h');
  // Aim somewhere that isn't machine zero first.
  m.send('G90'); m.send('G1 X20 Y15 F3000');
  assert.ok(await until(() => Math.abs(m.status.mpos[0] - 20) < 0.01 && m.status.state === 'Idle', 8000));
  const ends = [], logs = [];
  m.on('jobEnd', (e) => ends.push(e));
  m.on('log', (l) => logs.push(l.text));
  m.startJob(['G92 X0 Y0', longJob(), 'G1 X0 Y0 S0 F1000', 'G92.1'].join('\n'), 'Rotary', { returnTo: true, returnFeed: 2000 });
  assert.ok(await until(() => /Run/.test(m.status.state), 4000), 'job starts moving');
  await sleep(400);
  await m.stop();
  assert.equal(ends[0]?.ok, false);
  assert.equal(ends[0]?.returning, true);
  assert.notEqual(m.status.state, 'Alarm', 'no position loss (reset only after the head stopped)');
  assert.ok(await until(() => logs.some((t) => /Moving back/.test(t)), 3000));
  await sleep(500);
  assert.ok(await until(() => logs.some((t) => /Moving back/.test(t)), 3000));
  await sleep(500);
  assert.ok(await until(() => Math.abs(m.status.mpos[0] - 20) < 0.01 && Math.abs(m.status.mpos[1] - 15) < 0.01 && m.status.state === 'Idle', 10000), `back at start, got ${m.status.mpos}`);
  assert.deepEqual(m.status.wco.slice(0, 2).map((v) => Math.round(v * 1000) / 1000), [0, 0], 'temporary origin cleared');
  await done();
});

test('a new job is refused while the head is still moving or stopping', async (t) => {
  const { m, done } = await rig(t, 'off');
  m.send('G90'); m.send('G1 X90 Y90 F300');
  assert.ok(await until(() => /Run/.test(m.status.state), 3000));
  assert.throws(() => m.startJob('G1 X0 Y0', 'Nope'), /stop moving/);
  await m.stop();
  await done();
});

test('rotary jobs may go below zero on the roller axis, and finish normally', async (t) => {
  const { m } = await rig(t, 'h');
  const ends = [];
  m.on('jobEnd', (e) => ends.push(e));
  // Y is the roller in Horizontal mode: it has no end stops, so negative positions are fine.
  m.startJob(['G92 X0 Y0', 'G90', 'M4 S0', 'G1 X0 Y-8 S0 F3000', 'G1 X20 Y-8 S10 F3000', 'G1 X0 Y0 S0 F3000', 'M5', 'G92.1'].join('\n'), 'Frame', { returnTo: true, returnFeed: 2000 });
  assert.ok(await until(() => ends.length, 15000), 'job ends');
  assert.equal(ends[0].ok, true, ends[0].reason);
});

test('an alarm ends the job without promising to move back', async (t) => {
  const { m } = await rig(t, 'off');
  const ends = [];
  m.on('jobEnd', (e) => ends.push(e));
  // Off the end of the bed in flat mode: the machine raises an alarm.
  m.startJob(['G90', 'G1 X50 Y50 F6000', 'G1 X500 Y50 F6000'].join('\n'), 'Frame', { returnTo: true, returnFeed: 2000 });
  assert.ok(await until(() => ends.length, 15000), 'job ends');
  assert.equal(ends[0].ok, false);
  assert.equal(ends[0].returning, false, 'no return is promised after an alarm');
});
