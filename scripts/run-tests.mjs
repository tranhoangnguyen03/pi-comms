import { spawnSync } from 'node:child_process';
import { globSync } from 'node:fs';
import { resolve } from 'node:path';

const rawArgs = process.argv.slice(2);
let cwd = process.cwd();
const patterns = [];
for (let i = 0; i < rawArgs.length; i++) {
  if (rawArgs[i] === '--cwd' && rawArgs[i + 1]) {
    cwd = resolve(rawArgs[++i]);
  } else {
    patterns.push(rawArgs[i]);
  }
}

if (patterns.length === 0) {
  console.error('Usage: node scripts/run-tests.mjs [--cwd <dir>] <glob...>');
  process.exit(2);
}

const files = [...new Set(patterns.flatMap((pattern) => globSync(pattern, { cwd })).sort())];
if (files.length === 0) {
  console.error(`No test files matched: ${patterns.join(', ')}`);
  process.exit(1);
}

const res = spawnSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', ...files], {
  cwd,
  stdio: 'inherit',
});
if (res.error) throw res.error;
process.exit(res.status ?? 1);
