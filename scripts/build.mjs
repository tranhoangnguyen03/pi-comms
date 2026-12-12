import { build } from 'esbuild';
import { chmod, copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises';

const version = JSON.parse(await readFile('package.json', 'utf8')).version;
const pluginManifest = JSON.parse(await readFile('plugins/antigravity/plugin.json', 'utf8'));
if (pluginManifest.version !== version) {
  throw new Error(
    `plugins/antigravity/plugin.json version (${pluginManifest.version}) must match package.json version (${version})`,
  );
}

const define = { __PI_COMMS_PACKAGE_VERSION__: JSON.stringify(version) };
const banner = { js: '// Includes MIT-adapted pi-intercom code. See THIRD-PARTY-NOTICES.md.' };

await rm('dist', { recursive: true, force: true });
await rm('plugins/antigravity/dist', { recursive: true, force: true });

await mkdir('dist', { recursive: true });
await build({
  entryPoints: {
    extension: 'src/adapters/pi/extension.ts',
    'transport/broker/broker': 'src/transport/broker/broker.ts',
  },
  outdir: 'dist',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  packages: 'external',
  sourcemap: true,
  define,
  banner,
});
await writeFile('dist/VERSION', version + '\n');

await mkdir('plugins/antigravity/dist/transport/broker', { recursive: true });
await build({
  entryPoints: ['src/adapters/antigravity/mcp.ts', 'src/adapters/antigravity/hook.ts'],
  outdir: 'plugins/antigravity/dist',
  outbase: 'src/adapters/antigravity',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  define,
  banner,
});
await build({
  entryPoints: ['src/adapters/antigravity/cli.ts'],
  outfile: 'dist/antigravity/cli.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  define: { ...define, __PI_COMMS_UNIFIED_CLI__: 'false' },
  banner,
});
await build({
  entryPoints: ['src/adapters/antigravity/cli.ts'],
  outfile: 'dist/antigravity/pi-comms.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  define: { ...define, __PI_COMMS_UNIFIED_CLI__: 'true' },
  banner,
});
await build({
  entryPoints: ['src/transport/broker/broker.ts'],
  outfile: 'plugins/antigravity/dist/transport/broker/broker.js',
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  sourcemap: false,
  define,
  banner,
});
if (process.platform !== 'win32') {
  await chmod('dist/antigravity/cli.js', 0o755);
  await chmod('dist/antigravity/pi-comms.js', 0o755);
}
await copyFile('dist/antigravity/cli.js', 'plugins/antigravity/dist/cli.js');
if (process.platform !== 'win32') {
  await chmod('plugins/antigravity/dist/cli.js', 0o755);
}
await copyFile('dist/VERSION', 'plugins/antigravity/dist/VERSION');
