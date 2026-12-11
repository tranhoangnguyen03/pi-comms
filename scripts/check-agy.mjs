import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

const files = readdirSync('src/adapters/antigravity')
  .filter((name) => name.endsWith('.ts'))
  .sort()
  .map((name) => join('src/adapters/antigravity', name));

const tscBin = join('node_modules', 'typescript', 'bin', 'tsc');
const res = spawnSync(
  process.execPath,
  [tscBin, '--noEmit', '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2022', '--skipLibCheck', '--allowImportingTsExtensions', ...files],
  { stdio: 'inherit' },
);
if (res.error) throw res.error;
process.exit(res.status ?? 1);
