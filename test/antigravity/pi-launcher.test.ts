import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { Check } from 'typebox/value';
import {
  PiManageInput,
  managePiPeer,
  validatePiManageInput,
  verifyPiBinary,
} from '../../src/adapters/antigravity/pi-launcher.ts';
import { isPidAlive } from '../../src/adapters/antigravity/launcher.ts';
import { getTempRunFiles, resolveTempRunDir } from '../../src/adapters/antigravity/paths.ts';
import { PeerRegistry } from '../../src/adapters/antigravity/store.ts';
import { IntercomClient } from '../../src/transport/broker/client.ts';
import { connect } from '../../src/transport/start.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const tsxLoader = import.meta.resolve('tsx');
const builtHookPath = join(repoRoot, 'plugins/antigravity/dist/hook.js');
const builtMcpPath = join(repoRoot, 'plugins/antigravity/dist/mcp.js');

const shortRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-pilt-'));
const brokerDir = join(shortRoot, 'comms');
const stateDir = join(brokerDir, 'agy-state');
const wsDir = join(shortRoot, 'ws');
const binDir = join(shortRoot, 'bin');
const pidsFile = join(shortRoot, 'pids.log');
const invocationsFile = join(shortRoot, 'invocations.jsonl');
const signalsFile = join(shortRoot, 'signals.jsonl');
mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
mkdirSync(wsDir, { recursive: true });
mkdirSync(binDir, { recursive: true });

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
process.env.PI_CODING_AGENT_DIR = shortRoot;
process.env.PI_COMMS_BROKER_DIR = brokerDir;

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
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
  } catch {}
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
  else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  await new Promise((r) => setTimeout(r, 150));
  rmSync(shortRoot, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`Timed out waiting for ${label}`);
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

test('comms_pi spawn, already_online, list, stop, wake, fresh, and PI_NOT_INSTALLED lifecycle', async () => {
  const isWin = process.platform === 'win32';
  const fakePiNode = join(binDir, 'fake-pi-node.ts');
  const fakePi = join(binDir, isWin ? 'fake-pi.mjs' : 'fake-pi');
  const fakeTerminal = join(binDir, isWin ? 'fake-terminal.ps1' : 'fake-terminal');

  writeFileSync(
    fakePiNode,
    `import { appendFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { IntercomClient } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/broker/client.ts')).href)};
import { connect } from ${JSON.stringify(pathToFileURL(join(repoRoot, 'src/transport/start.ts')).href)};

const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(pidsFile)}, process.pid + '\\n');
appendFileSync(${JSON.stringify(invocationsFile)}, JSON.stringify({
  argv: args,
  brokerDir: process.env.PI_COMMS_BROKER_DIR ?? null,
  cwd: process.cwd(),
  pid: process.pid,
}) + '\\n');

const sidIdx = args.indexOf('--session-id');
const nameIdx = args.indexOf('--name');
const sessionId = sidIdx >= 0 && args[sidIdx + 1] ? args[sidIdx + 1] : randomUUID();
const peerName = nameIdx >= 0 && args[nameIdx + 1] ? args[nameIdx + 1] : undefined;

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
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_PI_BIN: fakePi,
    PI_COMMS_TERMINAL: fakeTerminal,
  };

  assert.throws(
    () => verifyPiBinary({ ...testEnv, PI_COMMS_PI_BIN: '/nonexistent/fake-pi-binary' }),
    /PI_NOT_INSTALLED/,
  );

  const brokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
  const agyRegistry = new PeerRegistry(stateDir);
  // Keep an Antigravity session named "worker-1" online so comms_pi proves AGY sessions never shadow Pi peers.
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

    // Wake worker-1 preserves exact sessionId.
    const woken = await managePiPeer({ action: 'wake', target: 'worker-1' }, opts);
    assert.equal(woken.action, 'woken');
    assert.equal(woken.peer?.id, firstId);
    assert.equal(woken.peer?.status, 'online');
    assert.equal(woken.peer?.managed, true);

    // Stop worker-1 then test spawn --fresh creates a distinct sessionId.
    await managePiPeer({ action: 'stop', target: 'worker-1' }, opts);
    const fresh = await managePiPeer({ action: 'spawn', name: 'worker-1', fresh: true }, opts);
    assert.equal(fresh.action, 'spawned');
    assert.notEqual(fresh.peer?.id, firstId);

    // Stop --all stops all managed Pi instances cleanly and is idempotent on repeat.
    const stopAll = await managePiPeer({ action: 'stop', all: true }, opts);
    assert.equal(stopAll.stopped?.length, 1);
    const stopAllAgain = await managePiPeer({ action: 'stop', all: true }, opts);
    assert.deepEqual(stopAllAgain.stopped, []);

    // Wake by saved name catches a peer currently online under a changed Pi /name.
    const aliasId = randomUUID();
    writeFileSync(
      join(stateDir, 'pi-peers', `${aliasId}.json`),
      JSON.stringify({ sessionId: aliasId, name: 'alias-pi', cwd: wsDir, updatedAt: new Date().toISOString() }),
    );
    const aliasClient = new IntercomClient();
    await connect(
      aliasId,
      {
        name: 'alias-pi-renamed',
        cwd: wsDir,
        model: 'gpt-5',
        pid: process.pid,
        startedAt: Date.now(),
        lastActivity: Date.now(),
        runtimeId: randomUUID(),
        pairConsentV1: true,
        durableMailboxV1: true,
      },
      aliasClient,
      brokerUrl,
    );
    try {
      const wakeRenamed = await managePiPeer({ action: 'wake', target: 'alias-pi' }, opts);
      assert.equal(wakeRenamed.action, 'already_online');
      assert.equal(wakeRenamed.peer?.id, aliasId);
    } finally {
      await aliasClient.disconnect();
    }

    // Failed spawn due to timeout leaves no phantom pi-peers record.
    const savedBeforeFail = readdirSync(join(stateDir, 'pi-peers')).sort();
    const silentBin = join(binDir, isWin ? 'silent-pi.mjs' : 'silent-pi');
    writeFileSync(
      silentBin,
      isWin
        ? 'setInterval(() => {}, 1000);\n'
        : `#!/usr/bin/env bash\nexec ${JSON.stringify(process.execPath)} -e 'setInterval(() => {}, 1000)' "$@"\n`,
      { mode: 0o700 },
    );
    if (!isWin) chmodSync(silentBin, 0o700);
    await assert.rejects(
      () =>
        managePiPeer(
          { action: 'spawn', name: 'phantom-worker', timeoutSeconds: 1 },
          { ...opts, env: { ...testEnv, PI_COMMS_PI_BIN: silentBin } },
        ),
      /PEER_START_TIMEOUT/,
    );
    assert.deepEqual(readdirSync(join(stateDir, 'pi-peers')).sort(), savedBeforeFail);
  } finally {
    await agyClient.disconnect();
  }
});

test('mcp.js exposes comms_pi tool, enforces OPT_IN_REQUIRED before connect, and lists Pi peers after opt-in', async () => {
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
    assert.ok(names.includes('comms_pi'));

    // Before /comms-connect, comms_pi enforces OPT_IN_REQUIRED.
    const blocked = await rpc('tools/call', { name: 'comms_pi', arguments: { action: 'list' } });
    assert.equal(blocked.result.isError, true);
    assert.match(blocked.result.content[0].text, /OPT_IN_REQUIRED/);

    // Opt in via built hook.js and list Pi peers cleanly.
    const { execFileSync } = await import('node:child_process');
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

    const listed = await rpc('tools/call', { name: 'comms_pi', arguments: { action: 'list' } });
    assert.equal(listed.result.isError, false);
    assert.match(listed.result.content[0].text, /Pi peers/);

    // Once opted in, comms_pi list/stop must not respawn a dead broker when offline.
    const brokerPid = Number(readFileSync(join(mcpBrokerDir, 'broker.pid'), 'utf8').trim());
    assert.ok(Number.isInteger(brokerPid) && brokerPid > 0);
    process.kill(brokerPid, 'SIGTERM');
    await waitFor(async () => {
      if (isPidAlive(brokerPid)) return false;
      const st = JSON.parse((await rpc('tools/call', { name: 'comms_status', arguments: {} })).result.content[0].text);
      return st.connected === false;
    }, 6000, 'mcp disconnected after broker stop');

    const listedOffline = await rpc('tools/call', { name: 'comms_pi', arguments: { action: 'list' } });
    assert.equal(listedOffline.result.isError, false);
    assert.match(listedOffline.result.content[0].text, /broker offline/);
    const afterPidRaw = existsSync(join(mcpBrokerDir, 'broker.pid'))
      ? Number(readFileSync(join(mcpBrokerDir, 'broker.pid'), 'utf8').trim())
      : 0;
    assert.equal(isPidAlive(afterPidRaw), false);

    // Verify clean runDir files use expected IPC paths (sanity check).
    assert.ok(getTempRunFiles(resolveTempRunDir(process.pid, mcpEnv)).ipcSockPath);
  } finally {
    try {
      const pid = Number(readFileSync(join(mcpBrokerDir, 'broker.pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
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
