import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { PeerRegistry } from '../../src/adapters/antigravity/store.ts';
import { formatWindowManageResult, manageWindows } from '../../src/adapters/antigravity/windows.ts';
import { formatWindowManageResult as formatPiWindowManageResult } from '../../src/adapters/pi/agy-bridge.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const brokerUrl = pathToFileURL(join(repoRoot, 'dist/transport/broker/broker.js'));
const root = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-windows-'));
const ws = join(root, 'ws');
mkdirSync(ws, { recursive: true });

after(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('manageWindows lists both Pi and Antigravity peers together and disambiguates cross-runtime wake targets', async () => {
  const intercomDir = join(root, 'comms-1');
  const stateDir = join(intercomDir, 'agy-state');
  mkdirSync(join(stateDir, 'pi-peers'), { recursive: true, mode: 0o700 });

  const piOnlyId = randomUUID();
  const agyOnlyId = randomUUID();
  const dupPiId = randomUUID();
  const dupAgyId = randomUUID();

  writeFileSync(
    join(stateDir, 'pi-peers', `${piOnlyId}.json`),
    JSON.stringify({ sessionId: piOnlyId, name: 'backend-pi', cwd: ws, updatedAt: new Date().toISOString() }),
  );
  writeFileSync(
    join(stateDir, 'pi-peers', `${dupPiId}.json`),
    JSON.stringify({ sessionId: dupPiId, name: 'shared-name', cwd: ws, updatedAt: new Date().toISOString() }),
  );

  const registry = new PeerRegistry(stateDir);
  registry.upsert(agyOnlyId, { name: 'designer-agy', cwd: ws, enabled: true });
  registry.upsert(dupAgyId, { name: 'shared-name', cwd: ws, enabled: true });

  const env = { ...process.env, PI_COMMS_BROKER_DIR: intercomDir };
  const opts = {
    defaultRuntime: 'agy' as const,
    stateDir,
    intercomDir,
    brokerUrl,
    defaultCwd: ws,
    env,
    agyRegistry: registry,
    listOnlineSessions: async () => [],
    agyDeps: { cliPath: join(repoRoot, 'dist/antigravity/cli.js'), ensurePluginInstalled: () => 'present' as const },
  };

  const listed = await manageWindows({ action: 'list' }, opts);
  assert.equal(listed.ok, true);
  assert.equal(listed.action, 'listed');
  assert.equal(listed.runtime, undefined);
  const peers = listed.peers as Array<{ id: string; name?: string; runtime: string; status: string }>;
  assert.equal(peers.length, 4);
  assert.equal(peers.find((p) => p.id === piOnlyId)?.runtime, 'pi');
  assert.equal(peers.find((p) => p.id === agyOnlyId)?.runtime, 'agy');

  const formatted = formatWindowManageResult(listed, () => false, { host: 'agy' });
  assert.match(formatted, /\[Pi\] backend-pi/);
  assert.match(formatted, /\[Antigravity\] designer-agy/);
  assert.match(formatted, /comms_windows\(\{ action: "wake"/);

  // Ambiguous name across Pi & AGY must fail with AMBIGUOUS_PEER listing both runtimes.
  await assert.rejects(
    () => manageWindows({ action: 'wake', target: 'shared-name' }, opts),
    /AMBIGUOUS_PEER:.*\[Pi\].*\[Antigravity\]/,
  );

  // Missing target across both runtimes returns helpful PEER_NOT_FOUND.
  await assert.rejects(
    () => manageWindows({ action: 'wake', target: 'does-not-exist' }, opts),
    /PEER_NOT_FOUND:.*comms_windows/,
  );

  // Stop all across both runtimes returns empty cleanly when nothing is running.
  const stoppedAll = await manageWindows({ action: 'stop', all: true }, opts);
  assert.equal(stoppedAll.ok, true);
  assert.equal(stoppedAll.action, 'stopped');
  assert.deepEqual(stoppedAll.stopped, []);
});

test('review regressions: nested resumedTranscript formatting, flag-value guard, and bare pi-comms help', () => {
  const wokenPi = {
    action: 'woken',
    runtime: 'pi' as const,
    peer: {
      id: randomUUID(),
      name: 'backend-pi',
      runtime: 'pi' as const,
      cwd: ws,
      status: 'online',
      resumedTranscript: true,
    },
  };
  assert.match(formatWindowManageResult(wokenPi, () => true, { host: 'agy' }), /Resumed saved session transcript/);
  assert.match(formatPiWindowManageResult(wokenPi, () => true), /Resumed saved session transcript/);

  const builtUnifiedCli = join(repoRoot, 'dist/antigravity/pi-comms.js');
  const helpOut = execFileSync(process.execPath, [builtUnifiedCli], { encoding: 'utf8' });
  assert.match(helpOut, /pi-comms windows list/);

  let errMsg = '';
  try {
    execFileSync(process.execPath, [builtUnifiedCli, 'windows', 'spawn', '--runtime', 'agy', '--name', '--ask-permissions', '--json'], {
      encoding: 'utf8',
    });
  } catch (err: any) {
    errMsg = String(err.stdout || err.stderr || err.message);
  }
  assert.match(errMsg, /missing value for --name/);
});

