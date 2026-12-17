import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

function walkJsFiles(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkJsFiles(full));
    else if (entry.name.endsWith('.js')) out.push(full);
  }
  return out;
}

const root = mkdtempSync(join(tmpdir(), 'pc-package-'));
const shortArtRoot = mkdtempSync(process.platform === 'win32' ? join(tmpdir(), 'pc-art-') : '/tmp/pc-art-');
function formatWinCmdLine(bin, args) {
  const quote = (v, force = false) =>
    !force && v.length > 0 && !/[\s"&|<>^()!%]/.test(v) ? v : `"${v.replace(/"/g, '\\"')}"`;
  return `"${[quote(bin, true), ...args.map((a) => quote(a, a.length === 0))].join(' ')}"`;
}
function runNpm(args, extra = {}) {
  if (process.platform !== 'win32') return execFileSync('npm', args, extra);
  const npmCli = process.env.npm_execpath?.trim();
  if (npmCli && existsSync(npmCli)) return execFileSync(process.execPath, [npmCli, ...args], extra);
  return execFileSync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', formatWinCmdLine('npm.cmd', args)], {
    ...extra,
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
}
function runBin(bin, args, extra = {}) {
  if (process.platform !== 'win32') return execFileSync(bin, args, extra);
  return execFileSync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', formatWinCmdLine(bin, args)], {
    ...extra,
    windowsVerbatimArguments: true,
    windowsHide: true,
  });
}
try {
  runNpm(['run', 'build'], { stdio: 'inherit' });
  const [pack] = JSON.parse(runNpm(['pack', '--ignore-scripts', '--json', '--pack-destination', root], { encoding: 'utf8' }));
  const paths = new Set(pack.files.map(f => f.path));
  for (const required of [
    'dist/extension.js',
    'dist/VERSION',
    'dist/transport/broker/broker.js',
    'dist/antigravity/cli.js',
    'dist/antigravity/pi-comms.js',
    'plugins/antigravity/plugin.json',
    'plugins/antigravity/mcp_config.json',
    'plugins/antigravity/hooks.json',
    'plugins/antigravity/package.json',
    'plugins/antigravity/LICENSE',
    'plugins/antigravity/THIRD-PARTY-NOTICES.md',
    'plugins/antigravity/dist/mcp.js',
    'plugins/antigravity/dist/hook.js',
    'plugins/antigravity/dist/VERSION',
    'plugins/antigravity/dist/transport/broker/broker.js',
    'plugins/antigravity/skills/comms-approve/SKILL.md',
    'plugins/antigravity/skills/comms-connect/SKILL.md',
    'plugins/antigravity/skills/comms-revoke/SKILL.md',
    'plugins/antigravity/skills/pi-comms/SKILL.md',
    'THIRD-PARTY-NOTICES.md',
    'skills/pi-comms/SKILL.md',
    'docs/INTEGRATION.md',
    'docs/PIG-CROSS-HOME-QUALIFICATION.md',
  ]) {
    assert.ok(paths.has(required), `packed tarball missing ${required}`);
  }
  assert.ok(!pack.files.some(f => /^plugins\/antigravity\/dist\/.*\.map$/.test(f.path)), 'antigravity bundles must not include source maps');
  assert.ok(!pack.files.some(f => /^(prototype|test|src|\.scratch|node_modules)\//.test(f.path)));

  const prefix = join(root, 'install'); mkdirSync(prefix);
  writeFileSync(join(prefix, 'package.json'), '{"private":true,"type":"module"}');
  runNpm(['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', join(root, pack.filename)], { cwd: prefix, stdio: 'inherit' });
  const installed = join(prefix, 'node_modules/pi-comms');
  const manifest = JSON.parse(readFileSync(join(installed, 'package.json'), 'utf8'));
  const sourceManifest = JSON.parse(readFileSync('package.json', 'utf8'));
  const pluginManifest = JSON.parse(readFileSync(join(installed, 'plugins/antigravity/plugin.json'), 'utf8'));
  assert.equal(manifest.version, sourceManifest.version);
  assert.equal(pluginManifest.version, manifest.version);
  assert.equal(readFileSync(join(installed, 'dist/VERSION'), 'utf8').trim(), manifest.version);
  assert.equal(readFileSync(join(installed, 'plugins/antigravity/dist/VERSION'), 'utf8').trim(), manifest.version);
  assert.equal(manifest.bin?.['pi-comms'], './dist/antigravity/pi-comms.js');
  assert.equal(manifest.bin?.['pi-comms-agy'], './dist/antigravity/cli.js');
  assert.equal(readFileSync(join(installed, 'dist/antigravity/cli.js'), 'utf8').startsWith('#!/usr/bin/env node\n'), true);
  assert.equal(readFileSync(join(installed, 'dist/antigravity/pi-comms.js'), 'utf8').startsWith('#!/usr/bin/env node\n'), true);
  assert.deepEqual(manifest.pi.extensions, ['./dist/extension.js']); assert.deepEqual(manifest.pi.skills, ['./skills']);
  assert.equal(manifest.dependencies, undefined, 'no runtime dependencies bundled; host supplies Pi/typebox/TUI');
  assert.equal(existsSync(join(prefix, 'node_modules/@earendil-works')), false, 'optional peerDependencies must not auto-install');
  assert.equal(existsSync(join(prefix, 'node_modules/typebox')), false, 'optional typebox peer must not auto-install');
  assert.equal(readFileSync(join(installed, 'dist/antigravity/cli.js'), 'utf8').includes('sourceMappingURL'), false, 'cli.js must not include sourceMappingURL');
  for (const jsFile of walkJsFiles(join(installed, 'plugins/antigravity/dist'))) {
    assert.equal(readFileSync(jsFile, 'utf8').includes('sourceMappingURL'), false, `unexpected sourceMappingURL in ${jsFile}`);
  }

  // Verify installed .bin/pi-comms-agy link/uninstall and copied standalone plugin without source tree.
  const binExe = join(prefix, 'node_modules/.bin', process.platform === 'win32' ? 'pi-comms-agy.cmd' : 'pi-comms-agy');
  const home1 = join(root, 'h1'); mkdirSync(home1, { recursive: true });
  const env1 = {
    ...process.env,
    HOME: home1,
    USERPROFILE: home1,
    PI_CODING_AGENT_DIR: join(root, 'a1'),
    PI_COMMS_BROKER_DIR: join(shortArtRoot, 'b1'),
    PI_COMMS_AGY_BIN: '/nonexistent/agy',
  };
  runBin(binExe, ['install', '--link-bin'], { env: env1, stdio: 'inherit' });
  assert.ok(lstatSync(join(home1, '.gemini/config/plugins/pi-comms')).isSymbolicLink());
  const localBinPath = join(home1, '.local/bin', process.platform === 'win32' ? 'pi-comms-agy.cmd' : 'pi-comms-agy');
  if (process.platform === 'win32') assert.ok(lstatSync(localBinPath).isFile());
  else assert.ok(lstatSync(localBinPath).isSymbolicLink());
  runBin(binExe, ['list'], { env: env1, stdio: 'inherit' });
  const statusOut = JSON.parse(runBin(binExe, ['status', '--json'], { env: env1, encoding: 'utf8' }));
  assert.equal(statusOut.ok, true);
  assert.equal(statusOut.brokerOnline, false);
  assert.deepEqual(statusOut.peers, []);
  const unifiedBinExe = join(prefix, 'node_modules/.bin', process.platform === 'win32' ? 'pi-comms.cmd' : 'pi-comms');
  const helpOut = runBin(unifiedBinExe, [], { env: env1, encoding: 'utf8' });
  assert.match(helpOut, /pi-comms windows list/);
  const winListOut = JSON.parse(runBin(unifiedBinExe, ['windows', 'list', '--json'], { env: env1, encoding: 'utf8' }));
  assert.equal(winListOut.ok, true);
  assert.equal(winListOut.action, 'listed');
  assert.deepEqual(winListOut.peers, []);
  runBin(binExe, ['uninstall'], { env: env1, stdio: 'inherit' });
  assert.equal(existsSync(join(home1, '.gemini/config/plugins/pi-comms')), false);
  assert.equal(existsSync(localBinPath), false, 'managed uninstall must remove shortcut binary');

  const copyPrefix = join(root, 'copy-install'); mkdirSync(copyPrefix);
  writeFileSync(join(copyPrefix, 'package.json'), '{"private":true,"type":"module"}');
  runNpm(['install', '--ignore-scripts', '--omit=dev', '--no-audit', '--no-fund', join(root, pack.filename)], { cwd: copyPrefix, stdio: 'inherit' });
  assert.equal(existsSync(join(copyPrefix, 'node_modules/@earendil-works')), false, 'copy install must not pull Pi peerDependencies');
  assert.equal(existsSync(join(copyPrefix, 'node_modules/typebox')), false, 'copy install must not pull typebox peerDependency');
  const copyHome = join(root, 'h2'); mkdirSync(copyHome, { recursive: true });
  const copyBrokerDir = join(shortArtRoot, 'b2');
  const copyEnv = {
    ...process.env,
    HOME: copyHome,
    USERPROFILE: copyHome,
    PI_CODING_AGENT_DIR: join(root, 'a2'),
    PI_COMMS_BROKER_DIR: copyBrokerDir,
    PI_COMMS_AGY_BIN: '/nonexistent/agy',
  };
  const copyBinExe = join(copyPrefix, 'node_modules/.bin', process.platform === 'win32' ? 'pi-comms-agy.cmd' : 'pi-comms-agy');
  runBin(copyBinExe, ['install', '--copy'], { env: copyEnv, stdio: 'inherit' });
  rmSync(join(copyPrefix, 'node_modules'), { recursive: true, force: true });

  const copiedPluginDir = join(copyHome, '.gemini/config/plugins/pi-comms');
  for (const jsFile of walkJsFiles(join(copiedPluginDir, 'dist'))) {
    assert.equal(readFileSync(jsFile, 'utf8').includes('sourceMappingURL'), false, `unexpected sourceMappingURL in ${jsFile}`);
  }
  const copyRunParent = join(shortArtRoot, 'r');
  mkdirSync(copyRunParent, { recursive: true });
  mkdirSync(join(copyBrokerDir, 'agy-state'), { recursive: true, mode: 0o700 });
  // Explicitly opt out to verify opt-out gating and the fallback bootstrap.mjs path.
  writeFileSync(
    join(copyBrokerDir, 'agy-state', 'config.json'),
    JSON.stringify({ formatVersion: 1, autoConnect: false, updatedAt: new Date().toISOString() }),
  );
  const standaloneEnv = { ...copyEnv, PI_COMMS_AGY_RUN_DIR: copyRunParent };
  delete standaloneEnv.ANTIGRAVITY_LS_ADDRESS;
  delete standaloneEnv.ANTIGRAVITY_CSRF_TOKEN;
  delete standaloneEnv.ANTIGRAVITY_AGENTAPI_EXE;

  const convId = '11111111-1111-4111-8111-111111111111';
  const hookPlain = execFileSync(process.execPath, ['./dist/hook.js'], {
    cwd: copiedPluginDir,
    env: standaloneEnv,
    input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: convId, lastUserInput: 'hello' }),
    encoding: 'utf8',
  });
  assert.deepEqual(JSON.parse(hookPlain), {});

  await new Promise((resolveMcp, rejectMcp) => {
    const mcpProc = spawn(process.execPath, ['./dist/mcp.js'], { cwd: copiedPluginDir, env: standaloneEnv, stdio: ['pipe', 'pipe', 'pipe'] });
    const responses = new Map();
    let buf = '';
    let nextId = 10;
    let connectPollDeadline = 0;
    let bootstrapRan = false;
    let connectedObserved = false;
    const timer = setTimeout(() => {
      mcpProc.kill('SIGKILL');
      rejectMcp(new Error('Copied standalone MCP probe timed out'));
    }, 10_000);
    mcpProc.stdout.on('data', (chunk) => {
      try {
        buf += chunk.toString('utf8');
        let nl;
        while ((nl = buf.indexOf('\n')) !== -1) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (typeof msg.id === 'number') responses.set(msg.id, msg);
          if (msg.id === 1) {
            mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
            mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
          } else if (msg.id === 2) {
            assert.equal(msg.result.tools.length, 6);
            assert.ok(msg.result.tools.some((t) => t.name === 'comms_windows'));
            assert.equal(msg.result.tools.some((t) => t.name === 'comms_pi' || t.name === 'comms_peer'), false);
            mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
          } else if (msg.id === 3) {
            assert.equal(msg.result.isError, false);
            const beforeOptIn = JSON.parse(msg.result.content[0].text);
            assert.equal(beforeOptIn.bootstrapCommand, null, 'bootstrapCommand must stay hidden before opt-in');
            const hookApproveBeforeOptIn = JSON.parse(
              execFileSync(process.execPath, ['./dist/hook.js'], {
                cwd: copiedPluginDir,
                env: standaloneEnv,
                input: JSON.stringify({
                  hookEventName: 'PreInvocation',
                  conversationId: convId,
                  invocationNum: 0,
                  lastUserInput: '/comms-approve',
                }),
                encoding: 'utf8',
              }),
            );
            assert.equal(hookApproveBeforeOptIn.terminationBehavior, 'terminate');
            assert.match(
              String(hookApproveBeforeOptIn.injectSteps?.[0]?.errorMessage?.userMessage ?? ''),
              /Run \/pi-comms:comms-connect first/,
            );
            const hookConnect = execFileSync(process.execPath, ['./dist/hook.js'], {
              cwd: copiedPluginDir,
              env: standaloneEnv,
              input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: convId, lastUserInput: '/comms-connect' }),
              encoding: 'utf8',
            });
            assert.equal(JSON.parse(hookConnect).injectSteps.length, 1);
            connectPollDeadline = Date.now() + 2000;
            mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
          } else if (msg.id >= 4 && !bootstrapRan) {
            assert.equal(msg.result.isError, false);
            const afterOptIn = JSON.parse(msg.result.content[0].text);
            if (afterOptIn.bootstrapCommand === null) {
              if (Date.now() < connectPollDeadline) {
                setTimeout(() => {
                  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
                }, 50);
                return;
              }
              throw new Error('Timed out waiting for opt-in bootstrapCommand');
            }
            assert.equal(afterOptIn.conversationId, convId);
            if (process.platform === 'win32') {
              assert.match(afterOptIn.bootstrapCommand, /^(?:node "|& ')/);
            } else {
              assert.match(afterOptIn.bootstrapCommand, /^'[^']+'/);
            }
            bootstrapRan = true;
            connectPollDeadline = Date.now() + 4000;
            const bootEnv = {
              ...standaloneEnv,
              ANTIGRAVITY_CONVERSATION_ID: convId,
              ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
              ANTIGRAVITY_CSRF_TOKEN: 'standalone-tok',
            };
            const bootOut = process.platform === 'win32'
              ? afterOptIn.bootstrapCommand.startsWith('& ')
                ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', afterOptIn.bootstrapCommand], { env: bootEnv, encoding: 'utf8', windowsHide: true })
                : execFileSync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', `"${afterOptIn.bootstrapCommand}"`], { env: bootEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true })
              : execFileSync('/bin/sh', ['-c', afterOptIn.bootstrapCommand], { env: bootEnv, encoding: 'utf8' });
            assert.equal(JSON.parse(bootOut).ok, true);
            setTimeout(() => {
              mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
            }, 80);
          } else if (bootstrapRan) {
            assert.equal(msg.result.isError, false);
            const connectedStatus = JSON.parse(msg.result.content[0].text);
            if (!connectedStatus.connected) {
              if (Date.now() < connectPollDeadline) {
                setTimeout(() => {
                  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++nextId, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
                }, 80);
                return;
              }
              throw new Error(`Copied standalone MCP did not connect to broker: ${JSON.stringify(connectedStatus)}`);
            }
            assert.equal(connectedStatus.enabled, true);
            assert.equal(connectedStatus.hasLiveCreds, true);
            const hookApproveList = JSON.parse(
              execFileSync(process.execPath, ['./dist/hook.js'], {
                cwd: copiedPluginDir,
                env: standaloneEnv,
                input: JSON.stringify({
                  hookEventName: 'PreInvocation',
                  conversationId: convId,
                  invocationNum: 0,
                  lastUserInput: '/comms-approve',
                }),
                encoding: 'utf8',
              }),
            );
            assert.equal(hookApproveList.terminationBehavior, 'terminate');
            assert.match(
              String(hookApproveList.injectSteps?.[0]?.errorMessage?.userMessage ?? ''),
              /No other peers connected or known/,
            );
            connectedObserved = true;
            mcpProc.stdin.end();
          }
        }
      } catch (err) {
        clearTimeout(timer);
        mcpProc.kill('SIGKILL');
        rejectMcp(err);
      }
    });
    mcpProc.on('error', (err) => { clearTimeout(timer); rejectMcp(err); });
    mcpProc.on('exit', (code) => {
      clearTimeout(timer);
      try {
        assert.equal(code, 0);
        assert.equal(bootstrapRan, true);
        assert.equal(connectedObserved, true);
        assert.equal(existsSync(join(copyRunParent, `pc-agy-${process.pid}`)), false);
        resolveMcp();
      } catch (e) {
        rejectMcp(e);
      }
    });
    mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  });

  // Load through the real Pi resource loader, which supplies host module mappings.
  const sdk = pathToFileURL(resolve('node_modules/@earendil-works/pi-coding-agent/dist/index.js')).href;
  const probe = `import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DefaultResourceLoader } from ${JSON.stringify(sdk)};
const loader = new DefaultResourceLoader({ cwd: ${JSON.stringify(prefix)}, agentDir: ${JSON.stringify(join(root, 'agent'))}, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true, noContextFiles: true, additionalExtensionPaths: [${JSON.stringify(join(installed, 'dist/extension.js'))}] });
await loader.reload();
const result = loader.getExtensions(); assert.deepEqual(result.errors, []); assert.equal(result.extensions.length, 1); console.log('Installed artifact loaded by Pi 1.8.0');

// Load the *package root*, not only the compiled extension. The package manifest
// must advertise only Pi's own skill to Pi's normal resource loader.
const packageLoader = new DefaultResourceLoader({
  cwd: ${JSON.stringify(prefix)},
  agentDir: ${JSON.stringify(join(root, 'agent'))},
  noExtensions: true, noSkills: false, noPromptTemplates: true, noThemes: true,
  noContextFiles: true, additionalExtensionPaths: [${JSON.stringify(installed)}],
});
await packageLoader.reload();
const packageResult = packageLoader.getExtensions();
assert.deepEqual(packageResult.errors, []);
assert.equal(packageResult.extensions.length, 1, 'package root must expose the extension');
const discovered = packageLoader.getSkills();
assert.deepEqual(discovered.diagnostics.filter(d => d.type === 'error'), [], 'skill discovery must have no errors');
assert.deepEqual(discovered.skills.map(s => s.filePath), [${JSON.stringify(join(installed, 'skills/pi-comms/SKILL.md'))}], 'installed package must expose only skills/pi-comms/SKILL.md to Pi');
assert.match(readFileSync(discovered.skills[0].filePath, 'utf8'), /# Communicate with colleagues/);
console.log('Installed package advertises pi-comms skill through Pi resource loader');`;
  const file = join(root, 'probe.mjs'); writeFileSync(file, probe);
  execFileSync(process.execPath, [file], { env: { ...process.env, PI_CODING_AGENT_DIR: join(root, 'agent') }, stdio: 'inherit' });
  execFileSync(process.execPath, ['--import', 'tsx', '--test', '--test-concurrency=1', 'test/pi/base-integration.test.ts', 'test/pi/base-shutdown.test.ts', 'test/pi/base-recovery-native.test.ts', 'test/core/base-recovery-records.test.ts', 'test/transport/shared-broker-process.test.ts'], { env: { ...process.env, PI_COMMS_TEST_EXTENSION: join(installed, 'dist/extension.js'), PI_COMMS_TEST_BROKER: join(installed, 'dist/transport/broker/broker.js') }, stdio: 'inherit' });
  console.log(`Verified ${pack.filename}: ${pack.size} packed bytes; ${pack.unpackedSize} unpacked bytes`);
} finally {
  try {
    const pid = Number(readFileSync(join(shortArtRoot, 'b2', 'broker.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 'SIGTERM');
      const until = Date.now() + 2000;
      while (Date.now() < until) {
        try {
          process.kill(pid, 0);
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
        } catch {
          break;
        }
      }
    }
  } catch {}
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(shortArtRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}
