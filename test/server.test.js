import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { startServer, safeResolve, TOKEN_HEADER } from '../server/server.js';
import { migrateLegacyData } from '../server/paths.js';

const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `emberline-${n}-`));

function req(port, p, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let d = ''; res.on('data', (c) => (d += c)); res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on('error', reject);
    if (body) r.end(JSON.stringify(body)); else r.end();
  });
}

test('desktop mode: requests without the token are refused', async (t) => {
  const srv = await startServer({ dataDir: tmp('data'), token: 'secret-token-123' });
  t.after(() => srv.close());
  assert.equal((await req(srv.port, '/api/info')).status, 403);
  assert.equal((await req(srv.port, '/api/info', { headers: { [TOKEN_HEADER]: 'wrong-token-1234' } })).status, 403);
  const ok = await req(srv.port, '/api/info', { headers: { [TOKEN_HEADER]: 'secret-token-123' } });
  assert.equal(ok.status, 200);
  assert.equal(JSON.parse(ok.body).app, 'Emberline');
});

test('requests from other web pages or host names are refused', async (t) => {
  const srv = await startServer({ dataDir: tmp('data') });
  t.after(() => srv.close());
  assert.equal((await req(srv.port, '/api/info', { headers: { host: `evil.example:${srv.port}` } })).status, 403, 'DNS rebinding');
  assert.equal((await req(srv.port, '/api/info', { headers: { origin: 'https://evil.example' } })).status, 403, 'cross-site');
  assert.equal((await req(srv.port, '/api/info')).status, 200);
});

test('the app page is served with a strict content security policy', async (t) => {
  const srv = await startServer({ dataDir: tmp('data') });
  t.after(() => srv.close());
  const r = await req(srv.port, '/');
  assert.equal(r.status, 200);
  assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  assert.equal((await req(srv.port, '/../package.json')).status, 404);
  assert.notEqual((await req(srv.port, '/%2e%2e/package.json')).status, 200);
  assert.notEqual((await req(srv.port, '/..%2fpackage.json')).status, 200);
});

test('settings are stored and read back', async (t) => {
  const dataDir = tmp('data');
  const srv = await startServer({ dataDir });
  t.after(() => srv.close());
  const put = await req(srv.port, '/api/store/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: { value: { a: 1 } } });
  assert.equal(put.status, 200);
  assert.deepEqual(JSON.parse((await req(srv.port, '/api/store/settings')).body).value, { a: 1 });
  assert.equal((await req(srv.port, '/api/store/..%2Fx')).status, 404);
  assert.equal((await req(srv.port, '/api/store/settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: undefined })).status, 400, 'missing value is rejected');
});

test('design files can only be read from inside the design folder, symlinks included', async () => {
  const root = tmp('designs'), outside = tmp('outside');
  fs.writeFileSync(path.join(root, 'star.svg'), '<svg/>');
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'no');
  try { fs.symlinkSync(outside, path.join(root, 'link'), 'dir'); } catch { /* no symlinks (Windows without rights) */ }
  assert.ok(await safeResolve(root, 'star.svg'));
  assert.equal(await safeResolve(root, '../outside/secret.txt'), null);
  assert.equal(await safeResolve(root, path.join(outside, 'secret.txt')), null);
  if (fs.existsSync(path.join(root, 'link'))) assert.equal(await safeResolve(root, 'link/secret.txt'), null);
  assert.equal(await safeResolve(root, ''), null);
});

test('settings from the old Pixi Studio folder are copied once', () => {
  const legacy = tmp('legacy'), data = path.join(tmp('new'), 'data');
  fs.writeFileSync(path.join(legacy, 'settings.json'), '{"x":1}');
  assert.equal(migrateLegacyData(data, [legacy]), legacy);
  assert.equal(fs.readFileSync(path.join(data, 'settings.json'), 'utf8'), '{"x":1}');
  assert.ok(fs.existsSync(path.join(legacy, 'settings.json')), 'old folder left untouched');
  assert.equal(migrateLegacyData(data, [legacy]), null, 'only once');
});
