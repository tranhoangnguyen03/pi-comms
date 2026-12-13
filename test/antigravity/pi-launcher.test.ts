import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Check } from 'typebox/value';

const repoRoot = resolve(import.meta.dirname, '../..');
const tsxLoader = import.meta.resolve('tsx');
const builtHookPath = join(repoRoot, 'plugins/antigravity/dist/hook.js');
const builtMcpPath = join(repoRoot, 'plugins/antigravity/dist/mcp.js');

const shortRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-pilt-'));
const brokerDir = join(shortRoot, 'comms');
const stateDir = join(brokerDir, 'agy-state');
const wsDir = join(shortRoot, 'ws');
const otherWsDir = join(shortRoot, 'ws-other');
const binDir = join(shortRoot, 'bin');
const pidsFile = join(shortRoot, 'pids.log');
const invocationsFile = join(shortRoot, 'invocations.jsonl');
const signalsFile = join(shortRoot, 'signals.jsonl');
mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
mkdirSync(wsDir, { recursive: true });
mkdirSync(otherWsDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
const prevSessionDir = process.env.PI_CODING_AGENT_SESSION_DIR;
process.env.PI_CODING_AGENT_DIR = shortRoot;
process.env.PI_COMMS_BROKER_DIR = brokerDir;
delete process.env.PI_CODING_AGENT_SESSION_DIR;

const [
  { PiManageInput, checkManagedPiPid, formatPiManageResult, managePiPeer, pruneStalePiInstances, validatePiManageInput, verifyPiBinary },
  { AgyCommsAdapter },
  { isPidAlive },
  { formatWinCmdCommandLine, getTempRunFiles, pathsEqual, resolveTempRunDir },
  { PeerRegistry },
  { IntercomClient },
  { connect },
] = await Promise.all([
  import('../../src/adapters/antigravity/pi-launcher.ts'),
  import('../../src/adapters/antigravity/adapter.ts'),
  import('../../src/adapters/antigravity/launcher.ts'),
  import('../../src/adapters/antigravity/paths.ts'),
  import('../../src/adapters/antigravity/store.ts'),
  import('../../src/transport/broker/client.ts'),
  import('../../src/transport/start.ts'),
]);

after(async () => {
  try {
    if (existsSync(pidsFile)) {
      for (const line of readFileSync(pidsFile, 'utf8').split('\n')) {
        const pid = Number(line.trim());
        if (Number.isInteger(pid) && pid > 0) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {}
        }
      }
    }
  } catch {}
  try {
    const pid = Number(readFileSync(join(brokerDir, 'broker.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      process.kill(pid, 'SIGTERM');
      const until = Date.now() + 2000;
      while (Date.now() < until) {
        if (!isPidAlive(pid)) break;
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  } catch {}
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
  else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  if (prevSessionDir === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
  else process.env.PI_CODING_AGENT_SESSION_DIR = prevSessionDir;
  await new Promise((r) => setTimeout(r, 150));
  rmSync(shortRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

function encodeSessionDir(cwd: string): string {
  const real = realpathSync(cwd);
  return '--' + real.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-') + '--';
}

test('PiManageInput schemas stay flat across providers and action validation rejects invalid args', async () => {
  const { convertTools } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/google-shared.js');
  const { convertResponsesTools } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js');
  const toolSpec = [{ name: 'comms_pi', description: 'Manage Pi peers', parameters: PiManageInput }];

  for (const legacy of [false, true]) {
    const decl = convertTools(toolSpec, legacy)![0].functionDeclarations[0] as any;
    const schema = decl.parameters ?? decl.parametersJsonSchema;
    assert.equal(schema.type, 'object');
    assert.deepEqual(schema.required, ['action']);
    for (const val of Object.values(schema.properties) as any[]) {
      assert.ok(val.description);
    }
  }
  const openaiSchema = convertResponsesTools(toolSpec)[0].parameters as any;
  assert.deepEqual(openaiSchema.required, ['action']);
  assert.ok(Check(PiManageInput, { action: 'spawn', name: 'worker-1' }));

  assert.throws(() => validatePiManageInput({ action: 'wake' }), /INVALID_INPUT.*requires "target"/);
  assert.throws(() => validatePiManageInput({ action: 'stop' }), /INVALID_INPUT.*requires "target" or all/);
  assert.throws(() => validatePiManageInput({ action: 'stop', target: 'a', all: true }), /INVALID_INPUT.*not both/);
});

test('comms_pi spawn, already_online, list, stop, wake, renamed peer, concurrency, and error lifecycles', async () => {
  const isWin = process.platform === 'win32';
  const fakePiNode = join(binDir, 'fake-pi-node.ts');
  const fakePi = join(binDir, isWin ? 'fake-pi.mjs' : 'fake-pi');
  const fakeTerminal = join(binDir, isWin ? 'fake-terminal.ps1' : 'fake-terminal');

  writeFileSync(
    fakePiNode,
    `import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IntercomClient } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/broker/client.ts')).href)};
import { connect } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/start.ts')).href)};

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n');

const sessIdx = args.indexOf('--session');
const sidIdx = args.indexOf('--session-id');
const nameIdx = args.indexOf('--name');

let sessionFile = sessIdx >= 0 && args[sessIdx + 1] ? args[sessIdx + 1] : undefined;
let sessionId;
let peerName = nameIdx >= 0 && args[nameIdx + 1] ? args[nameIdx + 1] : undefined;

if (sessionFile) {
  const lines = readFileSync(sessionFile, 'utf8').trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
  sessionId = lines[0]?.id;
  for (const entry of lines) {
    if (entry.type === 'session_info' && entry.name && !peerName) {
      peerName = entry.name;
    }
  }
} else {
  sessionId = sidIdx >= 0 && args[sidIdx + 1] ? args[sidIdx + 1] : randomUUID();
  if (process.env.PC_FAKE_PI_NO_TRANSCRIPT !== '1') {
    const cwdKey = '--' + realpathSync(process.cwd()).replace(/^[/\\\\]/, '').replace(/[/\\\\:]/g, '-') + '--';
    const baseDir = process.env.PI_CODING_AGENT_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR || '', 'sessions', cwdKey);
    mkdirSync(baseDir, { recursive: true });
    sessionFile = join(baseDir, '2026-12-11T00-00-00-000Z_' + sessionId + '.jsonl');
    const entries = [{ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: resolve(process.cwd()) }];
    if (peerName) entries.push({ type: 'session_info', id: randomUUID(), timestamp: new Date().toISOString(), name: peerName });
    writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\\n') + '\\n', 'utf8');
  }
}

appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({
  argv: args,
  sessionId,
  sessionFile: sessionFile ?? null,
  brokerDir: process.env.PI_COMMS_BROKER_DIR ?? null,
  agyLaunchId: process.env.PI_COMMS_AGY_LAUNCH_ID ?? null,
  agyName: process.env.PI_COMMS_AGY_NAME ?? null,
  cwd: process.cwd(),
  pid: process.pid,
}) + '\\n');

async function main() {
  const client = new IntercomClient();
  const brokerUrl = pathToFileURL(${JSON.stringify(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'))});
  await connect(sessionId, {
    name: peerName ?? 'unnamed',
    cwd: process.cwd(),
    model: 'claude-sonnet-4-5',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
  }, client, brokerUrl);

  const shutdown = async (sig) => {
    appendFileSync(${JSON.stringify(signalsFile)}, JSON.stringify({ signal: sig, pid: process.pid, sessionId }) + '\\n');
    await client.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGHUP', () => void shutdown('SIGHUP'));
  setInterval(() => {}, 1000);
}
void main();
`,
    'utf8',
  );

  if (isWin) {
    writeFileSync(
      fakePi,
      `import { spawnSync } from 'node:child_process';
const res = spawnSync(
  process.execPath,
  ['--import', ${JSON.stringify(tsxLoader)}, ${JSON.stringify(fakePiNode)}, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(res.status ?? 1);
`,
      'utf8',
    );
    writeFileSync(
      fakeTerminal,
      `param([string]$script)\r\nStart-Process -WindowStyle Hidden -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $script + '"')\r\n`,
      'utf8',
    );
  } else {
    writeFileSync(
      fakePi,
      `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(tsxLoader)} ${JSON.stringify(fakePiNode)} "$@"
`,
      { mode: 0o700 },
    );
    chmodSync(fakePi, 0o700);
    writeFileSync(
      fakeTerminal,
      `#!/usr/bin/env bash
nohup bash "$1" >/dev/null 2>&1 &
`,
      { mode: 0o700 },
    );
    chmodSync(fakeTerminal, 0o700);
  }

  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PI_CODING_AGENT_DIR: shortRoot,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_PI_BIN: fakePi,
    PI_COMMS_TERMINAL: fakeTerminal,
  };
  delete testEnv.PI_CODING_AGENT_SESSION_DIR;

  assert.throws(
    () => verifyPiBinary({ ...testEnv, PI_COMMS_PI_BIN: '/nonexistent/fake-pi-binary' }),
    /PI_NOT_INSTALLED/,
  );

  const brokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
  const agyRegistry = new PeerRegistry(stateDir);
  const agyId = randomUUID();
  const agyClient = new IntercomClient();
  await connect(
    agyId,
    {
      name: 'worker-1',
      cwd: wsDir,
      model: 'antigravity',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    agyClient,
    brokerUrl,
  );
  agyRegistry.upsert(agyId, { enabled: true, name: 'worker-1', cwd: wsDir });

  try {
    const opts = {
      stateDir,
      intercomDir: brokerDir,
      brokerUrl,
      defaultCwd: wsDir,
      env: testEnv,
      agyRegistry,
    };

    const spawned = await managePiPeer({ action: 'spawn', name: 'worker-1' }, opts);
    assert.equal(spawned.action, 'spawned');
    assert.ok(spawned.peer);
    assert.equal(spawned.peer.name, 'worker-1');
    assert.equal(spawned.peer.status, 'online');
    assert.equal(spawned.peer.managed, true);
    const firstId = spawned.peer.id;
    const firstPid = spawned.peer.piPid!;
    assert.ok(firstPid > 1);

    const inv1 = JSON.parse(readFileSync(invocationsFile, 'utf8').trim().split('\n')[0]);
    const sidIdx = inv1.argv.indexOf('--session-id');
    assert.equal(inv1.argv[sidIdx + 1], firstId);

    // Duplicate spawn returns already_online.
    const dup = await managePiPeer({ action: 'spawn', name: 'worker-1' }, opts);
    assert.equal(dup.action, 'already_online');
    assert.equal(dup.peer?.id, firstId);

    // List shows only Pi peer worker-1 (never AGY peer worker-1 or non-UUID broker sessions).
    const nonUuidClient = new IntercomClient();
    await connect(
      'custom-non-uuid-peer',
      {
        name: 'custom-non-uuid-peer',
        cwd: wsDir,
        model: 'gpt-5',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      nonUuidClient,
      brokerUrl,
    );
    try {
      const listedOnline = await managePiPeer({ action: 'list' }, opts);
      assert.equal(listedOnline.brokerOnline, true);
      assert.equal(listedOnline.peers?.length, 1);
      assert.equal(listedOnline.peers?.[0].id, firstId);
    } finally {
      await nonUuidClient.disconnect();
    }

    // External unmanaged Pi session cannot be stopped.
    const extId = randomUUID();
    const extClient = new IntercomClient();
    await connect(
      extId,
      {
        name: 'external-pi',
        cwd: wsDir,
        model: 'gpt-5',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      extClient,
      brokerUrl,
    );
    try {
      await assert.rejects(
        () => managePiPeer({ action: 'stop', target: 'external-pi' }, opts),
        /PEER_NOT_MANAGED/,
      );
    } finally {
      await extClient.disconnect();
    }

    // Stale instance pointing at an unrelated live process is pruned cleanly and NEVER killed.
    const bystander = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const staleLaunchId = randomUUID();
    writeFileSync(
      join(stateDir, 'pi-instances', `${staleLaunchId}.json`),
      JSON.stringify({
        launchId: staleLaunchId,
        sessionId: randomUUID(),
        name: 'stale-bystander',
        cwd: wsDir,
        piPid: bystander.pid,
        shellPid: bystander.pid,
        startedAt: new Date(Date.now() - 60_000).toISOString(),
      }),
    );
    try {
      await managePiPeer({ action: 'list' }, opts);
      assert.equal(isPidAlive(bystander.pid!), true, 'stale unrelated process must never be killed');
      assert.equal(existsSync(join(stateDir, 'pi-instances', `${staleLaunchId}.json`)), false);
    } finally {
      try {
        bystander.kill('SIGKILL');
      } catch {}
    }

    // Stop worker-1 cleanly.
    const stopped = await managePiPeer({ action: 'stop', target: 'worker-1' }, opts);
    assert.equal(stopped.action, 'stopped');
    assert.equal(stopped.stopped?.length, 1);
    assert.equal(isPidAlive(firstPid), false);
    assert.equal(readdirSync(join(stateDir, 'pi-instances')).length, 0);
    assert.equal(readdirSync(join(stateDir, 'pi-launchers')).length, 0);
    if (!isWin) {
      assert.match(readFileSync(signalsFile, 'utf8'), /SIGTERM/);
    }

    // List now shows worker-1 saved offline.
    const listedOffline = await managePiPeer({ action: 'list' }, opts);
    assert.equal(listedOffline.peers?.[0].id, firstId);
    assert.equal(listedOffline.peers?.[0].status, 'offline');
    assert.equal(listedOffline.peers?.[0].managed, false);

    // Wake rejects mismatched cwd without launching.
    await assert.rejects(
      () => managePiPeer({ action: 'wake', target: 'worker-1', cwd: otherWsDir }, opts),
      /INVALID_INPUT.*saved workspace/,
    );

    // Wake worker-1 preserves exact sessionId and launches via --session <transcript>.
    const woken = await managePiPeer({ action: 'wake', target: 'worker-1' }, opts);
    assert.equal(woken.action, 'woken');
    assert.equal(woken.peer?.id, firstId);
    assert.equal(woken.peer?.status, 'online');
    assert.equal(woken.peer?.managed, true);
    assert.equal(woken.peer?.resumedTranscript, true);
    const inv2 = JSON.parse(readFileSync(invocationsFile, 'utf8').trim().split('\n')[1]);
    assert.ok(inv2.argv.includes('--session'), 'wake with existing transcript must use --session');

    // Stop worker-1, delete its saved transcript -> wake fails explicitly with TRANSCRIPT_NOT_FOUND.
    await managePiPeer({ action: 'stop', target: 'worker-1' }, opts);
    const savedPeerRec = JSON.parse(readFileSync(join(stateDir, 'pi-peers', `${firstId}.json`), 'utf8'));
    assert.ok(savedPeerRec.transcriptPath && existsSync(savedPeerRec.transcriptPath));
    rmSync(savedPeerRec.transcriptPath, { force: true });
    await assert.rejects(
      () => managePiPeer({ action: 'wake', target: 'worker-1' }, opts),
      /TRANSCRIPT_NOT_FOUND/,
    );

    // Peer closed before its first turn never had a saved transcript -> wake reopens cleanly with resumedTranscript: false,
    // and that one-shot empty_at_stop authorization is consumed on wake so a later crash refuses transcriptless reopen.
    const ephemeralSpawn = await managePiPeer(
      { action: 'spawn', name: 'ephemeral-pi' },
      { ...opts, env: { ...testEnv, PC_FAKE_PI_NO_TRANSCRIPT: '1' } },
    );
    await managePiPeer({ action: 'stop', target: 'ephemeral-pi' }, opts);
    const ephemeralWoke = await managePiPeer(
      { action: 'wake', target: 'ephemeral-pi' },
      { ...opts, env: { ...testEnv, PC_FAKE_PI_NO_TRANSCRIPT: '1' } },
    );
    assert.equal(ephemeralWoke.action, 'woken');
    assert.equal(ephemeralWoke.peer?.id, ephemeralSpawn.peer?.id);
    assert.equal(ephemeralWoke.peer?.resumedTranscript, false);
    const ephSavedAfterWake = JSON.parse(
      readFileSync(join(stateDir, 'pi-peers', `${ephemeralSpawn.peer!.id}.json`), 'utf8'),
    );
    assert.equal(ephSavedAfterWake.transcriptState, undefined);
    try {
      process.kill(ephemeralWoke.peer!.piPid!, 'SIGKILL');
    } catch {}
    await waitFor(() => !isPidAlive(ephemeralWoke.peer!.piPid!), 2500, 'crashed ephemeral pi dead');
    await assert.rejects(
      () => managePiPeer({ action: 'wake', target: ephemeralSpawn.peer!.id }, opts),
      /TRANSCRIPT_NOT_FOUND/,
    );
    rmSync(join(stateDir, 'pi-peers', `${ephemeralSpawn.peer!.id}.json`), { force: true });
    for (const f of readdirSync(join(stateDir, 'pi-instances'))) {
      if (f.includes(ephemeralWoke.peer!.launchId!)) rmSync(join(stateDir, 'pi-instances', f), { force: true });
    }

    // Renamed managed Pi peer: list shows new name, stop by new name succeeds, wake by new name succeeds.
    const renamedSpawn = await managePiPeer({ action: 'spawn', name: 'rename-orig' }, opts);
    const renamedId = renamedSpawn.peer!.id;
    const renameOverrideOpts = {
      ...opts,
      listOnlineSessions: async () => [
        {
          id: renamedId,
          name: 'rename-new',
          cwd: wsDir,
          model: 'claude-sonnet-4-5',
          pid: renamedSpawn.peer!.piPid!,
          startedAt: Date.now(),
          lastActivity: Date.now(),
        } as any,
      ],
    };
    const listedRenamed = await managePiPeer({ action: 'list' }, renameOverrideOpts);
    assert.equal(listedRenamed.peers?.find((p) => p.id === renamedId)?.name, 'rename-new');
    await assert.rejects(() => managePiPeer({ action: 'stop', target: 'rename-orig' }, renameOverrideOpts), /PEER_NOT_FOUND/);
    const stopRenamed = await managePiPeer({ action: 'stop', target: 'rename-new' }, renameOverrideOpts);
    assert.equal(stopRenamed.stopped?.[0].id, renamedId);
    assert.equal(stopRenamed.stopped?.[0].name, 'rename-new');
    const wakeRenamed = await managePiPeer({ action: 'wake', target: 'rename-new' }, opts);
    assert.equal(wakeRenamed.action, 'woken');
    assert.equal(wakeRenamed.peer?.id, renamedId);
    await managePiPeer({ action: 'stop', target: renamedId }, opts);

    // Wake discovers session transcripts via project .pi/settings.json and global agentDir/settings.json sessionDir.
    const renamedPeerPath = join(stateDir, 'pi-peers', `${renamedId}.json`);
    const renamedPeerJson = JSON.parse(readFileSync(renamedPeerPath, 'utf8'));
    const origSessDir = join(shortRoot, 'sessions', encodeSessionDir(wsDir));
    const origSessFile = readdirSync(origSessDir).find((f) => f.includes(renamedId));
    assert.ok(origSessFile, 'expected session file for renamed peer');
    const projSessWs = join(shortRoot, 'proj-sess-ws');
    const projSessDir = join(projSessWs, 'rel-sessions');
    mkdirSync(join(projSessWs, '.pi'), { recursive: true });
    mkdirSync(projSessDir, { recursive: true });
    writeFileSync(join(projSessWs, '.pi', 'settings.json'), JSON.stringify({ sessionDir: './rel-sessions' }), 'utf8');
    renameSync(join(origSessDir, origSessFile), join(projSessDir, origSessFile));
    writeFileSync(
      renamedPeerPath,
      JSON.stringify({ ...renamedPeerJson, cwd: projSessWs, transcriptPath: undefined, transcriptState: undefined }),
      'utf8',
    );
    const wakeFromProjSettings = await managePiPeer({ action: 'wake', target: renamedId }, opts);
    assert.equal(wakeFromProjSettings.action, 'woken');
    assert.equal(wakeFromProjSettings.peer?.id, renamedId);
    await managePiPeer({ action: 'stop', target: renamedId }, opts);

    const customAgentDir = join(shortRoot, 'custom-agent-dir');
    const globalSessDir = join(shortRoot, 'custom-global-sessions');
    mkdirSync(customAgentDir, { recursive: true });
    mkdirSync(globalSessDir, { recursive: true });
    writeFileSync(join(customAgentDir, 'settings.json'), JSON.stringify({ sessionDir: globalSessDir }), 'utf8');
    renameSync(join(projSessDir, origSessFile), join(globalSessDir, origSessFile));
    writeFileSync(
      renamedPeerPath,
      JSON.stringify({ ...renamedPeerJson, cwd: wsDir, transcriptPath: undefined, transcriptState: undefined }),
      'utf8',
    );
    const wakeFromGlobalSettings = await managePiPeer(
      { action: 'wake', target: renamedId },
      { ...opts, env: { ...testEnv, PI_CODING_AGENT_DIR: customAgentDir } },
    );
    assert.equal(wakeFromGlobalSettings.action, 'woken');
    assert.equal(wakeFromGlobalSettings.peer?.id, renamedId);
    await managePiPeer({ action: 'stop', target: renamedId }, opts);
    rmSync(renamedPeerPath, { force: true });
    rmSync(join(globalSessDir, origSessFile), { force: true });

    // Concurrent spawn and concurrent wake serialize via lock cleanly without duplicate windows.
    const [cs1, cs2] = await Promise.all([
      managePiPeer({ action: 'spawn', name: 'conc-pi' }, opts),
      managePiPeer({ action: 'spawn', name: 'conc-pi' }, opts),
    ]);
    assert.equal(cs1.peer?.id, cs2.peer?.id);
    assert.deepEqual([cs1.action, cs2.action].sort(), ['already_online', 'spawned']);
    await managePiPeer({ action: 'stop', target: 'conc-pi' }, opts);

    const [cw1, cw2] = await Promise.all([
      managePiPeer({ action: 'wake', target: 'conc-pi' }, opts),
      managePiPeer({ action: 'wake', target: 'conc-pi' }, opts),
    ]);
    assert.equal(cw1.peer?.id, cw2.peer?.id);
    assert.deepEqual([cw1.action, cw2.action].sort(), ['already_online', 'woken']);
    await managePiPeer({ action: 'stop', target: 'conc-pi' }, opts);

    // Failed live discovery must fail spawn/wake instead of opening duplicate windows.
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'spawn', name: 'conc-pi' },
          {
            ...opts,
            listOnlineSessions: async () => {
              throw new Error('broker down');
            },
          },
        ),
      /BROKER_UNAVAILABLE/,
    );
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'wake', target: 'conc-pi' },
          {
            ...opts,
            listOnlineSessions: async () => {
              throw new Error('broker down');
            },
          },
        ),
      /BROKER_UNAVAILABLE/,
    );

    // Note: in section 2, worker-1 was stopped earlier; spawn now opens a brand-new peer (`fresh` also opens a brand-new peer even if an online same-name peer exists).
    const fresh = await managePiPeer({ action: 'spawn', name: 'worker-1', fresh: true }, opts);
    assert.equal(fresh.action, 'spawned');
    assert.notEqual(fresh.peer?.id, firstId);
    assert.equal(readdirSync(join(shortRoot, 'sessions', encodeSessionDir(wsDir))).some((f) => f.includes(fresh.peer!.id)), true);

    // Explicit `fresh: true` when a same-workspace peer with that name IS currently online opens a 2nd live window.
    const freshWhileOnline = await managePiPeer({ action: 'spawn', name: 'worker-1', fresh: true }, opts);
    assert.equal(freshWhileOnline.action, 'spawned');
    assert.notEqual(freshWhileOnline.peer?.id, fresh.peer?.id);
    assert.equal(freshWhileOnline.duplicateOnlineName, true);
    await managePiPeer({ action: 'stop', all: true }, opts);

    // Clean collision & stop regressions for Pi launcher:
    // 1) Cross-workspace `spawn` opens brand-new peer in `otherWsDir` instead of returning `already_online` from `wsDir`.
    const wsPi = await managePiPeer({ action: 'spawn', name: 'col-pi', cwd: wsDir }, opts);
    assert.equal(wsPi.action, 'spawned');
    const otherWsPi = await managePiPeer({ action: 'spawn', name: 'col-pi', cwd: otherWsDir }, opts);
    assert.equal(otherWsPi.action, 'spawned');
    assert.equal(otherWsPi.duplicateOnlineName, true);
    assert.notEqual(otherWsPi.peer?.id, wsPi.peer?.id);
    await managePiPeer({ action: 'stop', target: otherWsPi.peer!.id }, opts);

    // 2) `stop <name>` stops the sole live managed window even when a saved offline peer in `otherWsDir` shares `<name>` (no false AMBIGUOUS_PEER).
    const stopSoleLive = await managePiPeer({ action: 'stop', target: 'col-pi' }, opts);
    assert.equal(stopSoleLive.action, 'stopped');
    assert.equal(stopSoleLive.stopped?.[0].id, wsPi.peer!.id);

    // 3) Stopping saved peer in `wsDir` and calling `spawn({ name: 'col-pi', cwd: wsDir })` opens a brand-new peer (never auto-wakes offline history).
    const spawnNoAutoWake = await managePiPeer({ action: 'spawn', name: 'col-pi', cwd: wsDir }, opts);
    assert.equal(spawnNoAutoWake.action, 'spawned');
    assert.notEqual(spawnNoAutoWake.peer?.id, wsPi.peer!.id);
    assert.notEqual(spawnNoAutoWake.peer?.id, otherWsPi.peer!.id);

    // 4) `wake <name>` rejects with AMBIGUOUS_PEER (listing cwd + status + id) when 1 peer is online and another offline saved peer shares `<name>`.
    await assert.rejects(
      () => managePiPeer({ action: 'wake', target: 'col-pi' }, opts),
      (err: any) =>
        /AMBIGUOUS_PEER/.test(err?.message) &&
        err.message.includes(spawnNoAutoWake.peer!.id) &&
        err.message.includes(otherWsPi.peer!.id),
    );
    await managePiPeer({ action: 'stop', all: true }, opts);

    // 5) Auto-naming skips live peers across BOTH runtimes while ignoring saved peers from other workspaces.
    const fakeAgyCollision = new IntercomClient();
    const fakeAgyColId = randomUUID();
    await connect(
      fakeAgyColId,
      {
        name: 'pi-1',
        cwd: otherWsDir,
        model: 'antigravity',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      fakeAgyCollision,
      brokerUrl,
    );
    try {
      const autoNamed = await managePiPeer({ action: 'spawn', cwd: otherWsDir }, opts);
      assert.equal(autoNamed.action, 'spawned');
      assert.equal(autoNamed.peer?.name, 'pi-2');
    } finally {
      await fakeAgyCollision.disconnect();
      await managePiPeer({ action: 'stop', all: true }, opts);
    }

    // Ensure clean state before Stop --all idempotent test.
    const checkNone = await managePiPeer({ action: 'stop', all: true }, opts);
    assert.deepEqual(checkNone.stopped, []);

    // 6) Online Pi `wake` rejects mismatched `cwd` cleanly.
    const owRes = await managePiPeer({ action: 'spawn', name: 'online-wake-pi', cwd: wsDir }, opts);
    assert.equal(owRes.action, 'spawned');
    try {
      await assert.rejects(
        () => managePiPeer({ action: 'wake', target: owRes.peer!.id, cwd: otherWsDir }, opts),
        (err: any) =>
          /INVALID_INPUT/.test(err?.message) &&
          /use "spawn"/.test(err?.message) &&
          !/fresh: true/.test(err?.message),
      );
    } finally {
      await managePiPeer({ action: 'stop', target: owRes.peer!.id }, opts);
    }

    // 7) Symlink retargeting invalidates prior directory identity so `spawn` opens a peer in the new target.
    const symA = join(shortRoot, 'sym-a');
    const symB = join(shortRoot, 'sym-b');
    const wsLink = join(shortRoot, 'ws-link');
    mkdirSync(symA, { recursive: true });
    mkdirSync(symB, { recursive: true });
    symlinkSync(symA, wsLink, isWin ? 'junction' : 'dir');
    try {
      const symFirst = await managePiPeer({ action: 'spawn', name: 'sym-worker', cwd: wsLink }, opts);
      assert.equal(symFirst.action, 'spawned');
      if (isWin) {
        try {
          rmSync(wsLink, { force: true });
        } catch {
          rmdirSync(wsLink);
        }
      } else {
        rmSync(wsLink, { force: true });
      }
      symlinkSync(symB, wsLink, isWin ? 'junction' : 'dir');
      const symSecond = await managePiPeer({ action: 'spawn', name: 'sym-worker', cwd: wsLink }, opts);
      assert.equal(symSecond.action, 'spawned');
      assert.notEqual(symSecond.peer?.id, symFirst.peer?.id);

      // Stopping symFirst and waking it by UUID while wsLink points to symB still resumes in physical symA.
      await managePiPeer({ action: 'stop', target: symFirst.peer!.id }, opts);
      const symWoke = await managePiPeer({ action: 'wake', target: symFirst.peer!.id }, opts);
      assert.equal(symWoke.action, 'woken');
      assert.equal(pathsEqual(symWoke.peer!.cwd!, realpathSync(symA)), true);
      const wokeInv = JSON.parse(readFileSync(invocationsFile, 'utf8').trim().split('\n').pop()!);
      assert.equal(pathsEqual(wokeInv.cwd, realpathSync(symA)), true);
    } finally {
      await managePiPeer({ action: 'stop', all: true }, opts);
    }

    // 8) Spawned Pi window does not inherit parent `PI_COMMS_AGY_LAUNCH_ID` or `PI_COMMS_AGY_NAME`.
    const leakedEnvSpawn = await managePiPeer(
      { action: 'spawn', name: 'no-agy-env-leak' },
      {
        ...opts,
        env: {
          ...testEnv,
          PI_COMMS_AGY_LAUNCH_ID: randomUUID(),
          PI_COMMS_AGY_NAME: 'leaked-boss',
        },
      },
    );
    assert.equal(leakedEnvSpawn.action, 'spawned');
    const leakedInvocations = readFileSync(invocationsFile, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const leakedEntry = leakedInvocations.reverse().find((e) => e.sessionId === leakedEnvSpawn.peer!.id);
    assert.ok(leakedEntry);
    assert.equal(leakedEntry.agyLaunchId, null);
    assert.equal(leakedEntry.agyName, null);
    await managePiPeer({ action: 'stop', target: leakedEnvSpawn.peer!.id }, opts);

    // 9) Path-traversal `launchId`, empty `sessionId`, and intermediate symlink subdirectories cannot escape `pi-instances/` or `pi-launchers/`.
    const piVictimPath = join(stateDir, 'pi-peers', 'victim.json');
    const piEvilInstPath = join(stateDir, 'pi-instances', 'evil.json');
    const badSidLaunchId = randomUUID();
    const piEmptySidPath = join(stateDir, 'pi-instances', `${badSidLaunchId}.json`);
    const piExtDir = join(shortRoot, 'ext-outside');
    const piOutsideFile = join(piExtDir, 'outside.txt');
    const piSubLink = join(stateDir, 'pi-launchers', 'sub-link');
    const subLinkLaunchId = randomUUID();
    const piLinkInstPath = join(stateDir, 'pi-instances', `${subLinkLaunchId}.json`);
    mkdirSync(join(stateDir, 'pi-peers'), { recursive: true });
    mkdirSync(join(stateDir, 'pi-instances'), { recursive: true });
    mkdirSync(join(stateDir, 'pi-launchers'), { recursive: true });
    mkdirSync(piExtDir, { recursive: true });
    writeFileSync(piVictimPath, '{"keep":true}\n', 'utf8');
    writeFileSync(piOutsideFile, 'must-stay\n', 'utf8');
    symlinkSync(piExtDir, piSubLink, isWin ? 'junction' : 'dir');
    writeFileSync(
      piEvilInstPath,
      JSON.stringify({
        launchId: '../pi-peers/victim',
        sessionId: randomUUID(),
        cwd: wsDir,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    writeFileSync(
      piEmptySidPath,
      JSON.stringify({
        launchId: badSidLaunchId,
        sessionId: '',
        piPid: process.ppid,
        cwd: wsDir,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    writeFileSync(
      piLinkInstPath,
      JSON.stringify({
        launchId: subLinkLaunchId,
        sessionId: randomUUID(),
        cwd: wsDir,
        launcherScriptPath: join(piSubLink, 'outside.txt'),
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    try {
      assert.equal(
        checkManagedPiPid(
          process.ppid,
          { launchId: '', sessionId: '', cwd: wsDir, startedAt: new Date().toISOString() },
          'pi',
        ),
        'dead',
      );
      const remainingLive = pruneStalePiInstances(stateDir);
      assert.equal(remainingLive.some((r) => r.launchId === badSidLaunchId), false);
      assert.equal(existsSync(piVictimPath), true, 'path traversal launchId must never unlink outside pi-instances/');
      assert.equal(existsSync(piOutsideFile), true, 'symlink subdir inside pi-launchers/ must never unlink outside');
    } finally {
      rmSync(piVictimPath, { force: true });
      rmSync(piEvilInstPath, { force: true });
      rmSync(piEmptySidPath, { force: true });
      rmSync(piLinkInstPath, { force: true });
      if (isWin) {
        try {
          rmSync(piSubLink, { force: true });
        } catch {
          rmdirSync(piSubLink);
        }
      } else {
        rmSync(piSubLink, { force: true });
      }
      rmSync(piExtDir, { recursive: true, force: true });
    }

    // 10) User-visible peer named `pi-comms-ctl-review` is never misclassified as a control probe.
    const ctlNamed = await managePiPeer({ action: 'spawn', name: 'pi-comms-ctl-review', cwd: wsDir }, opts);
    assert.equal(ctlNamed.action, 'spawned');
    assert.equal(ctlNamed.peer?.name, 'pi-comms-ctl-review');
    await managePiPeer({ action: 'stop', target: ctlNamed.peer!.id }, opts);

    // Wait: re-spawn once so existing `stopAll` + `stopAllAgain` assertions check 1 -> 0 cleanly.
    await managePiPeer({ action: 'spawn', name: 'worker-1', fresh: true }, opts);

    // Stop --all stops all managed Pi instances cleanly and is idempotent on repeat.
    const stopAll = await managePiPeer({ action: 'stop', all: true }, opts);
    assert.equal(stopAll.stopped?.length, 1);
    const stopAllAgain = await managePiPeer({ action: 'stop', all: true }, opts);
    assert.deepEqual(stopAllAgain.stopped, []);

    // Failed spawn due to timeout leaves no phantom pi-peers record and logs PID for cleanup.
    const savedBeforeFail = readdirSync(join(stateDir, 'pi-peers')).sort();
    const silentBin = join(binDir, isWin ? 'silent-pi.mjs' : 'silent-pi');
    writeFileSync(
      silentBin,
      isWin
        ? `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n');\nsetInterval(() => {}, 1000);\n`
        : `#!/usr/bin/env bash\necho $$ >> ${JSON.stringify(pidsFile)}\nexec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)' "$@"\n`,
      { mode: 0o700 },
    );
    if (!isWin) chmodSync(silentBin, 0o700);
    const readLoggedPids = (): number[] => {
      try {
        return readFileSync(pidsFile, 'utf8')
          .split(/\r?\n/)
          .map((s) => Number(s.trim()))
          .filter((n) => Number.isInteger(n) && n > 0);
      } catch {
        return [];
      }
    };
    const silentPidsBefore = readLoggedPids();
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'spawn', name: 'phantom-worker', timeoutSeconds: isWin ? 4 : 1 },
          { ...opts, env: { ...testEnv, PI_COMMS_PI_BIN: silentBin } },
        ),
      /PEER_START_TIMEOUT/,
    );
    assert.deepEqual(readdirSync(join(stateDir, 'pi-peers')).sort(), savedBeforeFail);
    const silentPidsAfter = readLoggedPids().slice(silentPidsBefore.length);
    assert.ok(silentPidsAfter.length >= 1, 'expected silent-pi to log its PID before timeout');
    for (const silentPid of silentPidsAfter) {
      await waitFor(() => !isPidAlive(silentPid), 2500, `silent-pi ${silentPid} killed on timeout`);
    }

    // Failed wake (immediate crash/exit before connect) after controlled empty_at_stop consumes authorization.
    const exitBin = join(binDir, isWin ? 'exit-pi.mjs' : 'exit-pi');
    writeFileSync(
      exitBin,
      isWin ? 'process.exit(1);\n' : '#!/usr/bin/env bash\nexit 1\n',
      { mode: 0o700 },
    );
    if (!isWin) chmodSync(exitBin, 0o700);
    const ephFailWake = await managePiPeer(
      { action: 'spawn', name: 'eph-failwake' },
      { ...opts, env: { ...testEnv, PC_FAKE_PI_NO_TRANSCRIPT: '1' } },
    );
    await managePiPeer({ action: 'stop', target: 'eph-failwake' }, opts);
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'wake', target: 'eph-failwake', timeoutSeconds: isWin ? 4 : 1 },
          { ...opts, env: { ...testEnv, PI_COMMS_PI_BIN: exitBin } },
        ),
      /PEER_START_TIMEOUT/,
    );
    await assert.rejects(
      () => managePiPeer({ action: 'wake', target: ephFailWake.peer!.id }, opts),
      /TRANSCRIPT_NOT_FOUND/,
    );
    rmSync(join(stateDir, 'pi-peers', `${ephFailWake.peer!.id}.json`), { force: true });

    // Bare "pi" startup PID before shellStartMarker capture stays protected during grace (never pruned or silently dropped).
    const barePiDir = join(shortRoot, 'bare-pi-bin');
    mkdirSync(barePiDir, { recursive: true });
    const barePiBin = join(barePiDir, isWin ? 'pi.exe' : 'pi');
    let barePiLinked = false;
    try {
      symlinkSync(process.execPath, barePiBin);
      barePiLinked = true;
    } catch {
      try {
        const fsSync = await import('node:fs');
        fsSync.linkSync(process.execPath, barePiBin);
        barePiLinked = true;
      } catch {}
    }
    if (barePiLinked) {
      const bareChild = spawn(barePiBin, [], { stdio: ['pipe', 'ignore', 'ignore'] });
      bareChild.stdin!.write('setInterval(() => {}, 1000);\n');
      assert.ok(bareChild.pid);
      const bareLaunchId = randomUUID();
      const bareSessionId = randomUUID();
      const barePidFile = join(stateDir, 'pi-launchers', `${bareLaunchId}.pid`);
      mkdirSync(join(stateDir, 'pi-launchers'), { recursive: true });
      writeFileSync(barePidFile, String(bareChild.pid), 'utf8');
      const bareInstFile = join(stateDir, 'pi-instances', `${bareLaunchId}.json`);
      const bareRec = {
        launchId: bareLaunchId,
        sessionId: bareSessionId,
        name: 'bare-pi-startup',
        cwd: wsDir,
        pidFilePath: barePidFile,
        startedAt: new Date().toISOString(),
      };
      writeFileSync(bareInstFile, JSON.stringify(bareRec), 'utf8');
      try {
        await waitFor(
          () => checkManagedPiPid(bareChild.pid, bareRec, 'shell') === 'unknown',
          isWin ? 8000 : 2500,
          'bare pi process command classified unknown during grace',
        );
        await managePiPeer({ action: 'list' }, opts);
        assert.equal(existsSync(bareInstFile), true, 'list must not prune bare pi before marker capture');
        await assert.rejects(
          () => managePiPeer({ action: 'stop', target: 'bare-pi-startup' }, opts),
          /STOP_FAILED/,
        );
        assert.equal(existsSync(bareInstFile), true, 'STOP_FAILED must preserve instance tracking');
        pruneStalePiInstances(stateDir, Date.now() + 20_000);
        assert.equal(existsSync(bareInstFile), false);
        assert.equal(isPidAlive(bareChild.pid), true, 'expired grace pruning must not kill bare process');
      } finally {
        try {
          bareChild.stdin!.end();
          process.kill(bareChild.pid, 'SIGKILL');
        } catch {}
      }
    }

    // Crashed peer without controlled stop + missing transcript throws TRANSCRIPT_NOT_FOUND on wake.
    const crashSpawn = await managePiPeer({ action: 'spawn', name: 'crash-worker' }, opts);
    const crashId = crashSpawn.peer!.id;
    const crashPid = crashSpawn.peer!.piPid!;
    try {
      process.kill(crashPid, 'SIGKILL');
    } catch {}
    await waitFor(() => !isPidAlive(crashPid), 2500, 'crashed pi dead');
    for (const f of readdirSync(join(shortRoot, 'sessions', encodeSessionDir(wsDir)))) {
      if (f.includes(crashId)) rmSync(join(shortRoot, 'sessions', encodeSessionDir(wsDir), f), { force: true });
    }
    const crashSavedPath = join(stateDir, 'pi-peers', `${crashId}.json`);
    const crashSaved = JSON.parse(readFileSync(crashSavedPath, 'utf8'));
    if (crashSaved.transcriptPath) rmSync(crashSaved.transcriptPath, { force: true });
    await assert.rejects(() => managePiPeer({ action: 'wake', target: crashId }, opts), /TRANSCRIPT_NOT_FOUND/);
    // Also verify cleared transcriptPath with unset transcriptState (unstopped crash) rejects with TRANSCRIPT_NOT_FOUND.
    writeFileSync(
      crashSavedPath,
      JSON.stringify({ ...crashSaved, transcriptPath: undefined, transcriptState: undefined }),
      'utf8',
    );
    await assert.rejects(() => managePiPeer({ action: 'wake', target: crashId }, opts), /TRANSCRIPT_NOT_FOUND/);
    rmSync(crashSavedPath, { force: true });
    for (const f of readdirSync(join(stateDir, 'pi-instances'))) {
      if (f.includes(crashSpawn.peer!.launchId!)) rmSync(join(stateDir, 'pi-instances', f), { force: true });
    }

    // Recycled PID with mismatched startMarker is pruned and never killed even if cmdline contains sessionId.
    const markerBystanderSessionId = randomUUID();
    const markerBystander = spawn(
      process.execPath,
      ['-e', 'setInterval(() => {}, 1000)', '--', '--session-id', markerBystanderSessionId],
      { stdio: 'ignore' },
    );
    assert.ok(markerBystander.pid);
    try {
      const staleLaunchFile = join(stateDir, 'pi-instances', 'bystander-launch.json');
      writeFileSync(
        staleLaunchFile,
        JSON.stringify({
          launchId: 'bystander-launch',
          sessionId: markerBystanderSessionId,
          name: 'bystander-peer',
          cwd: wsDir,
          piPid: markerBystander.pid,
          piStartMarker: 'mismatched-start-marker',
          startedAt: new Date(Date.now() - 60_000).toISOString(),
        }),
        'utf8',
      );
      await managePiPeer({ action: 'list' }, opts);
      assert.equal(existsSync(staleLaunchFile), false);
      assert.equal(isPidAlive(markerBystander.pid), true);
    } finally {
      try {
        process.kill(markerBystander.pid, 'SIGKILL');
      } catch {}
    }

    // Windows .cmd wrapper validates outer-quoted command lines and rejects unsafe chars with UNSAFE_CMD_WRAPPER.
    assert.equal(formatWinCmdCommandLine('C:\\Tools\\pi.cmd', ['--name', 'good-worker']), '""C:\\Tools\\pi.cmd" --name good-worker"');
    assert.equal(formatWinCmdCommandLine('C:\\Tools\\pi.cmd', ['--name', 'my worker&1']), '""C:\\Tools\\pi.cmd" --name "my worker&1""');
    for (const bad of ['bad"quote', '%PATH%', '!SECRET!', 'line1\nline2']) {
      assert.throws(() => formatWinCmdCommandLine('C:\\Tools\\pi.cmd', ['--name', bad]), /UNSAFE_CMD_WRAPPER/);
    }
    if (isWin) {
      const dummyCmd = join(binDir, 'fake-pi.cmd');
      writeFileSync(dummyCmd, '@echo off\r\nexit /b 0\r\n', 'utf8');
      await assert.rejects(
        () =>
          managePiPeer(
            { action: 'spawn', name: 'bad%PATH%' },
            { ...opts, env: { ...testEnv, PI_COMMS_PI_BIN: dummyCmd } },
          ),
        /UNSAFE_CMD_WRAPPER/,
      );
    }

    // Symlinked `pi-instances/` directory is ignored cleanly without reading or unlinking external files.
    const symPiStateDir = join(shortRoot, 'sym-pi-state');
    const symPiExtDir = join(shortRoot, 'sym-pi-ext');
    const symPiLink = join(symPiStateDir, 'pi-instances');
    const symPiLaunchId = randomUUID();
    const symPiTargetFile = join(symPiExtDir, `${symPiLaunchId}.json`);
    mkdirSync(symPiStateDir, { recursive: true });
    mkdirSync(symPiExtDir, { recursive: true });
    writeFileSync(
      symPiTargetFile,
      JSON.stringify({
        launchId: symPiLaunchId,
        sessionId: randomUUID(),
        name: 'escaped-pi',
        cwd: wsDir,
        piPid: process.pid,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    symlinkSync(symPiExtDir, symPiLink, isWin ? 'junction' : 'dir');
    try {
      const listedFromSym = await managePiPeer(
        { action: 'list' },
        {
          ...opts,
          stateDir: symPiStateDir,
          listOnlineSessions: async () => [],
        },
      );
      assert.equal(listedFromSym.peers?.length ?? 0, 0);
      assert.equal(existsSync(symPiTargetFile), true);
    } finally {
      if (isWin) {
        try {
          rmSync(symPiLink, { force: true });
        } catch {
          try {
            rmdirSync(symPiLink);
          } catch {}
        }
      } else {
        rmSync(symPiLink, { force: true });
      }
      rmSync(symPiStateDir, { recursive: true, force: true });
      rmSync(symPiExtDir, { recursive: true, force: true });
    }

    // Symlinked `<uuid>.json` entry inside real `pi-instances/` is ignored cleanly even within startup grace without following or unlinking it.
    const symPiEntryLaunchId = randomUUID();
    const symPiEntryTarget = join(shortRoot, 'sym-pi-entry-outside.json');
    const symPiEntryLink = join(stateDir, 'pi-instances', `${symPiEntryLaunchId}.json`);
    mkdirSync(join(stateDir, 'pi-instances'), { recursive: true });
    writeFileSync(
      symPiEntryTarget,
      JSON.stringify({
        launchId: symPiEntryLaunchId,
        sessionId: randomUUID(),
        name: 'sym-entry-pi',
        cwd: wsDir,
        startedAt: new Date().toISOString(),
      }),
      'utf8',
    );
    let piEntrySymlinked = false;
    try {
      symlinkSync(symPiEntryTarget, symPiEntryLink);
      piEntrySymlinked = true;
    } catch (err) {
      if (!isWin || (err as NodeJS.ErrnoException)?.code !== 'EPERM') throw err;
    }
    try {
      if (piEntrySymlinked) {
        assert.equal(
          pruneStalePiInstances(stateDir).some((r) => r.launchId === symPiEntryLaunchId),
          false,
          'pruneStalePiInstances must ignore symlinked .json entries even inside startup grace',
        );
        const listedWithSymEntry = await managePiPeer(
          { action: 'list' },
          { ...opts, listOnlineSessions: async () => [] },
        );
        assert.equal(
          listedWithSymEntry.peers?.some((p) => p.launchId === symPiEntryLaunchId) ?? false,
          false,
          'list must ignore symlinked .json entries inside real pi-instances/',
        );
        assert.equal(
          pruneStalePiInstances(stateDir, Date.now() + 120_000).some((r) => r.launchId === symPiEntryLaunchId),
          false,
        );
        assert.equal(lstatSync(symPiEntryLink).isSymbolicLink(), true, 'symlink entry must stay untouched');
        assert.equal(existsSync(symPiEntryTarget), true);
      }
    } finally {
      rmSync(symPiEntryLink, { force: true });
      rmSync(symPiEntryTarget, { force: true });
    }

    // Lock-aware Pi pruning skips records and sidecars while per-instance lock is held, then prunes after release.
    const lockedPiId = randomUUID();
    const lockedPiInst = join(stateDir, 'pi-instances', `${lockedPiId}.json`);
    const lockedPiLock = `${lockedPiInst}.lock`;
    const lockedPiScript = join(stateDir, 'pi-launchers', `${lockedPiId}.sh`);
    const lockedPiPid = join(stateDir, 'pi-launchers', `${lockedPiId}.pid`);
    mkdirSync(join(stateDir, 'pi-instances'), { recursive: true });
    mkdirSync(join(stateDir, 'pi-launchers'), { recursive: true });
    const deadPruneChild = spawn(process.execPath, ['-e', 'process.exit(0)'], { stdio: 'ignore' });
    const deadPrunePid = deadPruneChild.pid!;
    await new Promise<void>((resolvePromise) => deadPruneChild.once('exit', () => resolvePromise()));
    writeFileSync(lockedPiScript, '#!/usr/bin/env bash\n', { mode: 0o700 });
    writeFileSync(lockedPiPid, String(deadPrunePid), 'utf8');
    writeFileSync(
      lockedPiInst,
      JSON.stringify({
        launchId: lockedPiId,
        sessionId: randomUUID(),
        name: 'locked-prune-pi',
        cwd: wsDir,
        launcherScriptPath: lockedPiScript,
        pidFilePath: lockedPiPid,
        startedAt: '2020-01-01T00:00:00.000Z',
      }),
      'utf8',
    );
    writeFileSync(lockedPiLock, `${process.pid}\n${Date.now()}\nheld-pi-prune\n`, { mode: 0o600 });
    try {
      const keptPi = pruneStalePiInstances(stateDir, Date.now());
      assert.equal(keptPi.some((r) => r.launchId === lockedPiId), true, 'locked stale Pi record must stay live while lock is held');
      assert.equal(existsSync(lockedPiInst), true);
      assert.equal(existsSync(lockedPiScript), true);
      assert.equal(existsSync(lockedPiPid), true);
      assert.equal(existsSync(lockedPiLock), true);
      rmSync(lockedPiLock, { force: true });
      const afterPi = pruneStalePiInstances(stateDir, Date.now());
      assert.equal(afterPi.some((r) => r.launchId === lockedPiId), false, 'stale Pi record must prune cleanly once lock is released');
      assert.equal(existsSync(lockedPiInst), false);
      assert.equal(existsSync(lockedPiScript), false);
      assert.equal(existsSync(lockedPiPid), false);
    } finally {
      rmSync(lockedPiLock, { force: true });
      rmSync(lockedPiInst, { force: true });
      rmSync(lockedPiScript, { force: true });
      rmSync(lockedPiPid, { force: true });
    }

    // waitForPiPeerOnline throws PI_EXITED_EARLY if instanceFile vanishes right as the session appears online.
    const vanishTerminal = join(binDir, isWin ? 'vanish-terminal.ps1' : 'vanish-terminal');
    if (isWin) {
      writeFileSync(vanishTerminal, 'param([string]$script)\r\nexit 0\r\n', 'utf8');
    } else {
      writeFileSync(vanishTerminal, '#!/usr/bin/env bash\nexit 0\n', { mode: 0o700 });
      chmodSync(vanishTerminal, 0o700);
    }
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'spawn', name: 'vanish-pi', cwd: wsDir },
          {
            ...opts,
            env: { ...testEnv, PI_COMMS_TERMINAL: vanishTerminal },
            listOnlineSessions: async () => {
              const instDir = join(stateDir, 'pi-instances');
              if (!existsSync(instDir)) return [];
              for (const f of readdirSync(instDir)) {
                if (!f.endsWith('.json') || f.includes('.tmp.')) continue;
                const full = join(instDir, f);
                const rec = JSON.parse(readFileSync(full, 'utf8'));
                if (rec.name === 'vanish-pi') {
                  rmSync(full, { force: true });
                  return [{ id: rec.sessionId, name: 'vanish-pi', cwd: wsDir, pid: 0 }];
                }
              }
              return [];
            },
          },
        ),
      /PI_EXITED_EARLY/,
    );
    assert.equal(
      readdirSync(join(stateDir, 'pi-instances')).some((f) => f.endsWith('.lock')),
      false,
      'PI_EXITED_EARLY cleanup must leave no dangling .lock files in pi-instances/',
    );
  } finally {
    await agyClient.disconnect();
  }
});

test('mcp.js exposes comms_windows tool, enforces OPT_IN_REQUIRED before connect, and lists Pi peers after opt-in', async () => {
  const mcpBrokerDir = join(shortRoot, 'mcp-broker');
  const mcpRunParent = join(shortRoot, 'mcp-run');
  mkdirSync(mcpBrokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(mcpRunParent, { recursive: true, mode: 0o700 });

  const mcpEnv = {
    ...process.env,
    PI_COMMS_BROKER_DIR: mcpBrokerDir,
    PI_COMMS_AGY_RUN_DIR: mcpRunParent,
  };
  const convId = randomUUID();
  const proc: ChildProcess = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: mcpEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map<number, any>();
  let buf = '';
  let nextId = 1;
  proc.stdout!.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') responses.set(msg.id, msg);
    }
  });

  const rpc = async (method: string, params?: Record<string, unknown>) => {
    const id = nextId++;
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await waitFor(() => responses.has(id), 5000, `RPC ${method}`);
    return responses.get(id);
  };

  try {
    await rpc('initialize', { protocolVersion: '2025-11-25' });
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

    const toolsList = await rpc('tools/list');
    const names = (toolsList.result.tools as Array<{ name: string }>).map((t) => t.name);
    assert.equal(names.length, 6);
    assert.ok(names.includes('comms_windows'));
    assert.equal(names.includes('comms_pi'), false);
    assert.equal(names.includes('comms_peer'), false);

    // Before /comms-connect, comms_windows enforces OPT_IN_REQUIRED.
    const blocked = await rpc('tools/call', { name: 'comms_windows', arguments: { action: 'list', runtime: 'pi' } });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /OPT_IN_REQUIRED/);
    assert.equal(blocked.result.structuredContent.ok, false);
    assert.equal(blocked.result.structuredContent.error.code, 'OPT_IN_REQUIRED');

    // Opt in via built hook.js and list Pi peers cleanly.
    execFileSync(process.execPath, [builtHookPath], {
      cwd: join(repoRoot, 'plugins/antigravity'),
      env: mcpEnv,
      input: JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '/pi-comms:comms-connect',
        cwd: repoRoot,
      }),
      encoding: 'utf8',
    });
    const statusBefore = JSON.parse(
      (await rpc('tools/call', { name: 'comms_status', arguments: {} })).result.content[0].text,
    );
    const bootEnv = {
      ...mcpEnv,
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'test-tok',
    };
    const bootCmd = statusBefore.bootstrapCommand as string;
    if (process.platform === 'win32') {
      if (bootCmd.startsWith('& ')) {
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', bootCmd], {
          env: bootEnv,
          encoding: 'utf8',
          windowsHide: true,
        });
      } else {
        execFileSync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', `"${bootCmd}"`], {
          env: bootEnv,
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
        });
      }
    } else {
      execFileSync('/bin/sh', ['-c', bootCmd], { env: bootEnv, encoding: 'utf8' });
    }
    await waitFor(async () => {
      const st = JSON.parse((await rpc('tools/call', { name: 'comms_status', arguments: {} })).result.content[0].text);
      return st.connected === true;
    }, 6000, 'mcp connected');

    const listed = await rpc('tools/call', { name: 'comms_windows', arguments: { action: 'list', runtime: 'pi' } });
    assert.equal(listed.result.isError, false);
    assert.match(listed.result.content[0].text, /Pi windows/);
    assert.equal(listed.result.structuredContent.ok, true);
    assert.equal(listed.result.structuredContent.data.runtime, 'pi');

    assert.ok(getTempRunFiles(resolveTempRunDir(process.pid, mcpEnv)).ipcSockPath);
  } finally {
    try {
      const pid = Number(readFileSync(join(mcpBrokerDir, 'broker.pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) {
        try {
          process.kill(pid, 'SIGTERM');
        } catch {}
        await waitFor(() => {
          try {
            process.kill(pid, 0);
            return false;
          } catch (err) {
            return (err as NodeJS.ErrnoException)?.code !== 'EPERM';
          }
        }, 2500, `mcp broker ${pid} exited`).catch(() => {});
      }
    } catch {}
    if (proc.exitCode === null && proc.signalCode === null) {
      proc.stdin!.end();
      await Promise.race([
        new Promise<void>((resolveExit) => proc.once('exit', () => resolveExit())),
        new Promise<void>((resolveTimeout) =>
          setTimeout(() => {
            try {
              proc.kill('SIGKILL');
            } catch {}
            resolveTimeout();
          }, 3000),
        ),
      ]);
    if (proc.exitCode === null && proc.signalCode === null) {
        await new Promise<void>((resolveExit) => {
          proc.once('exit', () => resolveExit());
          setTimeout(resolveExit, 500);
        });
      }
    }
  }
});

test('AgyCommsAdapter.toolPi auto-approves strictly brand-new spawned Pi peers and never wake or already_online', async (t) => {
  const isWin = process.platform === 'win32';
  const toolBrokerDir = join(shortRoot, 'tb');
  const toolStateDir = join(toolBrokerDir, 'agy-state');
  const toolWs = join(shortRoot, 'tws');
  const toolBin = join(shortRoot, 'tbin');
  const toolPids = join(shortRoot, 'tpids.log');
  mkdirSync(toolBrokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(toolWs, { recursive: true });
  mkdirSync(toolBin, { recursive: true });

  const fakePiNode = join(toolBin, 'fake-pi-node.ts');
  const fakePi = join(toolBin, isWin ? 'fake-pi.mjs' : 'fake-pi');
  const fakeTerminal = join(toolBin, isWin ? 'fake-terminal.ps1' : 'fake-terminal');

  writeFileSync(
    fakePiNode,
    `import { appendFileSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { IntercomClient } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/broker/client.ts')).href)};
import { connect } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/start.ts')).href)};

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(toolPids)}, process.pid + '\\n');
const sessIdx = args.indexOf('--session');
const sidIdx = args.indexOf('--session-id');
const nameIdx = args.indexOf('--name');

let sessionFile = sessIdx >= 0 && args[sessIdx + 1] ? args[sessIdx + 1] : undefined;
let sessionId;
let peerName = nameIdx >= 0 && args[nameIdx + 1] ? args[nameIdx + 1] : undefined;

if (sessionFile) {
  const lines = readFileSync(sessionFile, 'utf8').trim().split(/\\r?\\n/).map((l) => JSON.parse(l));
  sessionId = lines[0]?.id;
  for (const entry of lines) {
    if (entry.type === 'session_info' && entry.name && !peerName) {
      peerName = entry.name;
    }
  }
} else {
  sessionId = sidIdx >= 0 && args[sidIdx + 1] ? args[sidIdx + 1] : randomUUID();
  const cwdKey = '--' + realpathSync(process.cwd()).replace(/^[/\\\\]/, '').replace(/[/\\\\:]/g, '-') + '--';
  const baseDir = process.env.PI_CODING_AGENT_SESSION_DIR || join(process.env.PI_CODING_AGENT_DIR || '', 'sessions', cwdKey);
  mkdirSync(baseDir, { recursive: true });
  sessionFile = join(baseDir, '2026-12-12T00-00-00-000Z_' + sessionId + '.jsonl');
  const entries = [{ type: 'session', version: 3, id: sessionId, timestamp: new Date().toISOString(), cwd: resolve(process.cwd()) }];
  if (peerName) entries.push({ type: 'session_info', id: randomUUID(), timestamp: new Date().toISOString(), name: peerName });
  writeFileSync(sessionFile, entries.map((e) => JSON.stringify(e)).join('\\n') + '\\n', 'utf8');
}

const legacyPeer = peerName === 'old-pi';

async function main() {
  const client = new IntercomClient();
  const brokerUrl = pathToFileURL(${JSON.stringify(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'))});
  const initialName = peerName === 'session-upgrade-pi' ? 'pi-comms-ctl-prep' : (peerName ?? 'unnamed');
  await connect(sessionId, {
    name: initialName,
    cwd: process.cwd(),
    model: peerName === 'session-upgrade-pi' ? 'control' : 'claude-sonnet-4-5',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: !legacyPeer,
    durableMailboxV1: !legacyPeer,
  }, client, brokerUrl);

  if (peerName === 'session-upgrade-pi') {
    const sessions = await client.listSessions();
    const boss = sessions.find((s) => s.name === 'agy-boss-1');
    if (boss) {
      await client.decidePair(boss.id, 'session', 'Temp session pre-approval');
      await new Promise((r) => setTimeout(r, 80));
    }
    client.updatePresence({ name: peerName, model: 'claude-sonnet-4-5' });
  }

  const shutdown = async () => {
    await client.disconnect().catch(() => {});
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown());
  process.on('SIGINT', () => void shutdown());
  process.on('SIGHUP', () => void shutdown());
  setInterval(() => {}, 1000);
}
void main();
`,
    'utf8',
  );

  if (isWin) {
    writeFileSync(
      fakePi,
      `import { spawnSync } from 'node:child_process';
const res = spawnSync(
  process.execPath,
  ['--import', ${JSON.stringify(tsxLoader)}, ${JSON.stringify(fakePiNode)}, ...process.argv.slice(2)],
  { stdio: 'inherit' },
);
process.exit(res.status ?? 1);
`,
      'utf8',
    );
    writeFileSync(
      fakeTerminal,
      `param([string]$script)\r\nStart-Process -WindowStyle Hidden -FilePath 'powershell.exe' -ArgumentList ('-NoProfile -ExecutionPolicy Bypass -File "' + $script + '"')\r\n`,
      'utf8',
    );
  } else {
    writeFileSync(
      fakePi,
      `#!/usr/bin/env bash
exec ${JSON.stringify(process.execPath)} --import ${JSON.stringify(tsxLoader)} ${JSON.stringify(fakePiNode)} "$@"
`,
      { mode: 0o700 },
    );
    chmodSync(fakePi, 0o700);
    writeFileSync(
      fakeTerminal,
      `#!/usr/bin/env bash
nohup bash "$1" >/dev/null 2>&1 &
`,
      { mode: 0o700 },
    );
    chmodSync(fakeTerminal, 0o700);
  }

  const prevPiBin = process.env.PI_COMMS_PI_BIN;
  const prevTerm = process.env.PI_COMMS_TERMINAL;
  const prevToolBroker = process.env.PI_COMMS_BROKER_DIR;
  const prevToolAgent = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_COMMS_PI_BIN = fakePi;
  process.env.PI_COMMS_TERMINAL = fakeTerminal;
  process.env.PI_COMMS_BROKER_DIR = toolBrokerDir;
  process.env.PI_CODING_AGENT_DIR = shortRoot;

  const brokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
  const conv1 = randomUUID();
  const conv2 = randomUUID();
  const adapter1 = new AgyCommsAdapter({
    stateDir: toolStateDir,
    brokerUrl,
    cwd: toolWs,
    getConvMeta: async () => ({ title: 'agy-boss-1', runState: 'RUN_STATE_IDLE' }),
  });
  const adapter2 = new AgyCommsAdapter({
    stateDir: toolStateDir,
    brokerUrl,
    cwd: toolWs,
    getConvMeta: async () => ({ title: 'agy-boss-2', runState: 'RUN_STATE_IDLE' }),
  });
  const preExistingPi = new IntercomClient();
  const preExistingId = randomUUID();

  t.after(async () => {
    await adapter1.toolPi({ action: 'stop', all: true }).catch(() => {});
    await preExistingPi.disconnect().catch(() => {});
    await adapter1.stop().catch(() => {});
    await adapter2.stop().catch(() => {});
    try {
      if (existsSync(toolPids)) {
        for (const line of readFileSync(toolPids, 'utf8').split('\n')) {
          const pid = Number(line.trim());
          if (Number.isInteger(pid) && pid > 0) {
            try {
              process.kill(pid, 'SIGKILL');
            } catch {}
          }
        }
      }
    } catch {}
    if (prevPiBin === undefined) delete process.env.PI_COMMS_PI_BIN;
    else process.env.PI_COMMS_PI_BIN = prevPiBin;
    if (prevTerm === undefined) delete process.env.PI_COMMS_TERMINAL;
    else process.env.PI_COMMS_TERMINAL = prevTerm;
    if (prevToolBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevToolBroker;
    if (prevToolAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevToolAgent;
  });

  await adapter1.handleHookEvent({ hookEventName: 'SessionStart', conversationId: conv1, cwd: toolWs });
  await adapter1.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: conv1, cwd: toolWs, explicitConnect: true });
  await adapter1.receiveLiveCredentials({ conversationId: conv1, lsAddress: '127.0.0.1:1', csrfToken: 'tok-tool-1' });

  await adapter2.handleHookEvent({ hookEventName: 'SessionStart', conversationId: conv2, cwd: toolWs });
  await adapter2.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: conv2, cwd: toolWs, explicitConnect: true });
  await adapter2.receiveLiveCredentials({ conversationId: conv2, lsAddress: '127.0.0.1:1', csrfToken: 'tok-tool-2' });

  // 1. Brand-new spawn auto-approves (remembered) and allows immediate messaging.
  const spawnRes = await adapter1.toolPi({ action: 'spawn', name: 'fresh-pi' });
  assert.equal(spawnRes.ok, true);
  assert.equal((spawnRes.data as any).action, 'spawned');
  assert.equal((spawnRes.data as any).autoApproved, true);
  assert.match(spawnRes.text, /Auto-approved \(remembered\)/);
  const freshPiId = (spawnRes.data as any).peer.id as string;

  const approvals = JSON.parse(readFileSync(join(toolBrokerDir, 'pair-approvals.json'), 'utf8')) as {
    pairs: Array<{ a: string; b: string; context?: string }>;
  };
  assert.ok(
    approvals.pairs.some(
      (p) =>
        ((p.a === conv1 && p.b === freshPiId) || (p.b === conv1 && p.a === freshPiId)) &&
        p.context === 'Auto-approved spawned Pi peer',
    ),
    'remembered pair approval must be persisted on brand-new spawn',
  );

  const sendFresh = await adapter1.toolMessage({
    to: freshPiId,
    subject: 'Immediate greeting',
    text: 'Work right away after spawn.',
  });
  assert.equal(sendFresh.ok, true);

  // 2. Lineage isolation on spawn & wake:
  //    - Re-spawning own live child returns already_online (never auto-approves again).
  //    - Spawning the same name as an unrelated pre-existing peer opens a fresh child instead of hijacking it.
  //    - Another session (`adapter2`) cannot wake `adapter1`'s parked child without takeover.
  const ownAgain = await adapter1.toolPi({ action: 'spawn', name: 'fresh-pi' });
  assert.equal(ownAgain.ok, true);
  assert.equal((ownAgain.data as any).action, 'already_online');
  assert.equal((ownAgain.data as any).peer.id, freshPiId);

  await connect(
    preExistingId,
    {
      name: 'other-pi',
      cwd: toolWs,
      model: 'claude-sonnet-4-5',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    preExistingPi,
    brokerUrl,
  );
  const isolatedRes = await adapter1.toolPi({ action: 'spawn', name: 'other-pi' });
  assert.equal(isolatedRes.ok, true);
  assert.equal((isolatedRes.data as any).action, 'spawned');
  assert.notEqual((isolatedRes.data as any).peer.id, preExistingId);

  const sendUnrelated = await adapter1.toolMessage({
    to: preExistingId,
    subject: 'Should fail',
    text: 'Unrelated pre-existing peer must still require consent.',
  });
  assert.equal(sendUnrelated.ok, false);
  assert.equal(sendUnrelated.error?.code, 'CONTACT_NOT_APPROVED');

  // 3. `adapter2` cannot wake `adapter1`'s stopped child (`NOT_IN_LINEAGE`), while `adapter1` can wake its own child.
  const stopRes = await adapter1.toolPi({ action: 'stop', target: 'fresh-pi' });
  assert.equal(stopRes.ok, true);

  const deniedWake = await adapter2.toolPi({ action: 'wake', target: 'fresh-pi' });
  assert.equal(deniedWake.ok, false);
  assert.equal(deniedWake.error?.code, 'NOT_IN_LINEAGE');

  const wakeRes = await adapter1.toolPi({ action: 'wake', target: 'fresh-pi' });
  assert.equal(wakeRes.ok, true);
  assert.equal((wakeRes.data as any).action, 'woken');
  assert.notEqual((wakeRes.data as any).autoApproved, true);

  const wakeSend = await adapter2.toolMessage({
    to: freshPiId,
    subject: 'Blocked wake',
    text: 'Must fail without ownership or human approval.',
  });
  assert.equal(wakeSend.ok, false);
  assert.equal(wakeSend.error?.code, 'CONTACT_NOT_APPROVED');

  // adapter2 cannot stop adapter1's fresh-pi, and spawning 'fresh-pi' opens its own fresh child instead of colliding.
  const deniedStop = await adapter2.toolPi({ action: 'stop', target: freshPiId });
  assert.equal(deniedStop.ok, false);
  assert.equal(deniedStop.error?.code, 'NOT_IN_LINEAGE');

  const freshAgainRes = await adapter2.toolPi({ action: 'spawn', name: 'fresh-pi' });
  assert.equal(freshAgainRes.ok, true);
  assert.equal((freshAgainRes.data as any).action, 'spawned');
  assert.equal((freshAgainRes.data as any).autoApproved, true);
  const freshAgainId = (freshAgainRes.data as any).peer.id as string;
  assert.notEqual(freshAgainId, freshPiId);
  assert.match(freshAgainRes.text, /Auto-approved \(remembered\)/);

  // Explicit takeover switches ownership of freshPiId to adapter2 and auto-approves chat (ownership implies approval).
  const takeoverRes = await adapter2.toolWindows({ action: 'takeover', target: freshPiId });
  assert.equal(takeoverRes.ok, true, takeoverRes.text);
  assert.equal((takeoverRes.data as any).action, 'taken_over');
  const sendAfterTakeover = await adapter2.toolMessage({
    to: freshPiId,
    subject: 'Now owned',
    text: 'Takeover grants ownership and approval.',
  });
  assert.equal(sendAfterTakeover.ok, true);

  // 4. Auto-approval failure (peer lacks pairConsentV1 -> PEER_OUTDATED) still reports spawned + fallback hint.
  const failRes = await adapter1.toolPi({ action: 'spawn', name: 'old-pi' });
  assert.equal(failRes.ok, true);
  assert.equal((failRes.data as any).action, 'spawned');
  assert.equal((failRes.data as any).autoApproved, false);
  assert.match(String((failRes.data as any).autoApproveError), /PEER_OUTDATED/);
  assert.match(failRes.text, /Auto-approval did not complete/);
  assert.match(failRes.text, /\/pi-comms:comms-approve/);

  const formattedFallback = formatPiManageResult({
    ok: true,
    action: 'spawned',
    peer: { id: conv1, name: 'pi-fail', status: 'online', managed: true },
    autoApproved: false,
    autoApproveError: 'TARGET_UNAVAILABLE: lost',
  });
  assert.match(formattedFallback, /Auto-approval did not complete \(TARGET_UNAVAILABLE: lost\)/);
  assert.match(formattedFallback, /\/pi-comms:comms-approve/);

  // 5. Parent-inclusive Pi auto-naming and `duplicateOnlineName` when AGY parent itself is named `pi-1`.
  const otherToolWs = join(shortRoot, 'tws-parent-name');
  mkdirSync(otherToolWs, { recursive: true });
  const convNamedPi1 = randomUUID();
  const adapterNamedPi1 = new AgyCommsAdapter({
    stateDir: toolStateDir,
    brokerUrl,
    cwd: otherToolWs,
    getConvMeta: async () => ({ title: 'pi-1', runState: 'RUN_STATE_IDLE' }),
  });
  try {
    await adapterNamedPi1.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convNamedPi1, cwd: otherToolWs });
    await adapterNamedPi1.handleHookEvent({
      hookEventName: 'PreInvocation',
      conversationId: convNamedPi1,
      cwd: otherToolWs,
      explicitConnect: true,
    });
    await adapterNamedPi1.receiveLiveCredentials({
      conversationId: convNamedPi1,
      lsAddress: '127.0.0.1:1',
      csrfToken: 'tok-tool-pi1',
    });

    const autoNamed = await adapterNamedPi1.toolPi({ action: 'spawn', cwd: otherToolWs });
    assert.equal(autoNamed.ok, true);
    assert.equal((autoNamed.data as any).action, 'spawned');
    assert.equal((autoNamed.data as any).peer.name, 'pi-2');

    const dupNamed = await adapterNamedPi1.toolPi({ action: 'spawn', name: 'pi-1', cwd: otherToolWs });
    assert.equal(dupNamed.ok, true);
    assert.equal((dupNamed.data as any).action, 'spawned');
    assert.equal((dupNamed.data as any).duplicateOnlineName, true);
    assert.match(dupNamed.text, /another online peer also uses "pi-1"; address this peer by UUID/);

    await adapterNamedPi1.toolPi({ action: 'stop', target: (autoNamed.data as any).peer.id });
    await adapterNamedPi1.toolPi({ action: 'stop', target: (dupNamed.data as any).peer.id });
  } finally {
    await adapterNamedPi1.stop();
  }

  // 6. Session-only pre-approval upgrades to remembered on fresh `comms_pi` spawn.
  const sessionUpgradeRes = await adapter1.toolPi({ action: 'spawn', name: 'session-upgrade-pi' });
  assert.equal(sessionUpgradeRes.ok, true);
  assert.equal((sessionUpgradeRes.data as any).action, 'spawned');
  assert.equal((sessionUpgradeRes.data as any).autoApproved, true);
  const sessionUpgradeId = (sessionUpgradeRes.data as any).peer.id as string;
  const approvalsAfterUpgrade = JSON.parse(readFileSync(join(toolBrokerDir, 'pair-approvals.json'), 'utf8')) as {
    pairs: Array<{ a: string; b: string; context?: string }>;
  };
  assert.ok(
    approvalsAfterUpgrade.pairs.some(
      (p) =>
        ((p.a === conv1 && p.b === sessionUpgradeId) || (p.b === conv1 && p.a === sessionUpgradeId)) &&
        p.context === 'Auto-approved spawned Pi peer',
    ),
    'session-only approval must upgrade to remembered on fresh comms_pi spawn',
  );
  const sendUpgraded = await adapter1.toolMessage({
    to: sessionUpgradeId,
    subject: 'Remembered check',
    text: 'Upgraded cleanly.',
  });
  assert.equal(sendUpgraded.ok, true);
});
