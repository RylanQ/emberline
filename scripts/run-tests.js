// Runs every test/*.test.js with node:test. (Node 20 doesn't expand glob patterns itself.)
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const files = fs.readdirSync('test').filter((f) => f.endsWith('.test.js')).sort().map((f) => path.join('test', f));
const r = spawnSync(process.execPath, ['--test', '--test-timeout=60000', ...files], { stdio: 'inherit' });
process.exit(r.status ?? 1);
