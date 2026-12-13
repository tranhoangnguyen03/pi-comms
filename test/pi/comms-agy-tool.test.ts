import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test, { after } from 'node:test';
import { fauxProvider, fauxAssistantMessage } from '@earendil-works/pi-ai';
import {
  createAgentSessionFromServices,
  createAgentSessionRuntime,
  createAgentSessionServices,
  ModelRuntime,
  SessionManager,
  SettingsManager,
} from '@earendil-works/pi-coding-agent';
import { Check } from 'typebox/value';
import { WindowManageInput, formatWindowManageResult, validateWindowManageInput } from '../../src/adapters/pi/agy-bridge.ts';
import { IntercomClient } from '../../src/transport/broker/client.ts';
import { createMessageReader, writeMessage } from '../../src/transport/broker/framing.ts';
import {
  getBrokerSocketPath,
  INTERCOM_PROTOCOL_NAME,
  INTERCOM_PROTOCOL_VERSION,
} from '../../src/transport/broker/paths.ts';
import { INTERCOM_PACKAGE_VERSION } from '../../src/transport/broker/runtime-claim.ts';
import { connect } from '../../src/transport/start.ts';
import { DURABLE_MAILBOX_FEATURE, PAIR_APPROVAL_FEATURE } from '../../src/transport/types.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const extensionPath = process.env.PI_COMMS_TEST_EXTENSION ?? join(repoRoot, 'dist/extension.js');

const root = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-agy-tool-'));
const sessionWorkDir = join(root, 'workspace');
mkdirSync(sessionWorkDir, { recursive: true });

const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
const prevCliOverride = process.env.PI_COMMS_AGY_CLI_OVERRIDE;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_COMMS_BROKER_DIR = join(root, 'comms');

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

after(async () => {
  try {
    const pid = Number(readFileSync(join(root, 'comms', 'broker.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) {
      try {
        process.kill(pid, 'SIGTERM');
      } catch {}
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline && isPidAlive(pid)) {
        await new Promise((r) => setTimeout(r, 40));
      }
    }
  } catch {}
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
  else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  if (prevCliOverride === undefined) delete process.env.PI_COMMS_AGY_CLI_OVERRIDE;
  else process.env.PI_COMMS_AGY_CLI_OVERRIDE = prevCliOverride;
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('WindowManageInput provider schemas stay flat and action validation is enforced', async () => {
  const { convertTools } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/google-shared.js');
  const { convertResponsesTools } = await import('../../node_modules/@earendil-works/pi-ai/dist/api/openai-responses-shared.js');
  const toolSpec = [{ name: 'comms_windows', description: 'Manage Pi and AGY windows', parameters: WindowManageInput }];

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
  assert.ok(Check(WindowManageInput, { action: 'spawn', name: 'researcher' }));
  assert.ok(Check(WindowManageInput, { action: 'spawn', runtime: 'agy', name: 'researcher' }));

  assert.throws(() => validateWindowManageInput({ action: 'wake' }), /INVALID_INPUT.*requires "target"/);
  assert.throws(() => validateWindowManageInput({ action: 'stop' }), /INVALID_INPUT.*requires "target" or all/);
  assert.throws(() => validateWindowManageInput({ action: 'stop', target: 'a', all: true }), /INVALID_INPUT.*not both/);
});

test('extension comms_windows tool delegates lifecycle commands, forwards broker dir/cwd, and maps errors', async () => {
  const fakeCliPath = join(root, 'fake-agy-cli.mjs');
  const logPath = join(root, 'cli-calls.jsonl');
  const peerId = '11111111-2222-4333-8444-555555555555';

  writeFileSync(
    fakeCliPath,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({
  args,
  cwd: process.cwd(),
  brokerDir: process.env.PI_COMMS_BROKER_DIR,
}) + '\\n');

const cmd = args[0] === 'windows' ? args[1] : args[0];
const rtArg = args.find((a) => a.startsWith('--runtime='))?.split('=')[1];
const defRtArg = args.find((a) => a.startsWith('--default-runtime='))?.split('=')[1];
const runtime = rtArg || (cmd === 'spawn' ? (defRtArg || 'pi') : undefined);
if (cmd === 'spawn' && args.some((a) => a === '--name=broken')) {
  console.log(JSON.stringify({ ok: false, error: { code: 'AGY_NOT_INSTALLED', message: 'AGY_NOT_INSTALLED: missing agy' } }));
  process.exit(1);
}
if (cmd === 'wake' && args.some((a) => a === '--target=slow')) {
  setInterval(() => {}, 1000);
} else if (cmd === 'spawn') {
  console.log(JSON.stringify({
    ok: true,
    action: 'spawned',
    runtime,
    pluginState: runtime === 'agy' ? 'installed' : undefined,
    peer: { id: ${JSON.stringify(peerId)}, name: 'researcher', runtime, cwd: process.cwd(), status: 'online', managed: true },
  }));
} else if (cmd === 'list' || cmd === 'status') {
  console.log(JSON.stringify({
    ok: true,
    action: 'listed',
    ...(runtime ? { runtime } : {}),
    brokerOnline: true,
    peers: [{ id: ${JSON.stringify(peerId)}, name: 'researcher', runtime: 'agy', cwd: process.cwd(), status: 'offline', managed: false }],
  }));
} else if (cmd === 'wake') {
  console.log(JSON.stringify({
    ok: true,
    action: 'woken',
    runtime: runtime || 'agy',
    pluginState: 'present',
    peer: { id: ${JSON.stringify(peerId)}, name: 'researcher', runtime: runtime || 'agy', cwd: process.cwd(), status: 'online', managed: true },
  }));
} else if (cmd === 'stop') {
  console.log(JSON.stringify({
    ok: true,
    action: 'stopped',
    stopped: [{ launchId: 'l1', id: ${JSON.stringify(peerId)}, name: 'researcher', runtime: runtime || 'agy', forcedKill: false }],
  }));
}
`,
  );

  process.env.PI_COMMS_AGY_CLI_OVERRIDE = fakeCliPath;

  const faux = fauxProvider({ provider: 'comms-agy-tool-fixture' });
  faux.setResponses([async () => fauxAssistantMessage('ok')]);
  const models = await ModelRuntime.create({ authPath: join(root, 'auth.json'), modelsPath: null, refreshOnCreate: false });
  models.registerNativeProvider(faux.provider);

  const manager = SessionManager.create(sessionWorkDir, join(root, 'sessions'));
  const factory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: models,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [extensionPath],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: faux.getModel(),
      noTools: 'builtin',
    });
    return { ...created, services, diagnostics: [] };
  };

  const runtime = await createAgentSessionRuntime(factory, { cwd: sessionWorkDir, agentDir: root, sessionManager: manager });
  await runtime.session.bindExtensions({ mode: 'print' });

  const runner = runtime.session.extensionRunner!;
  const def = runner.getToolDefinition('comms_windows');
  assert.ok(def, 'comms_windows tool must be registered on Pi extension');
  assert.equal(runner.getToolDefinition('comms_agy'), undefined, 'legacy comms_agy must not be advertised');
  assert.equal(runner.getToolDefinition('comms_peer'), undefined, 'draft comms_peer must not be advertised');

  const execTool = async (input: unknown, signal?: AbortSignal) =>
    def.execute(randomUUID(), input, signal, undefined, runner.createToolContext(randomUUID(), signal));

  try {
    const spawnRes: any = await execTool({ action: 'spawn', runtime: 'agy', name: 'researcher' });
    assert.equal(spawnRes.details.ok, true);
    assert.equal(spawnRes.details.data.action, 'spawned');
    assert.equal(spawnRes.details.data.autoApproved, false);
    assert.match(String(spawnRes.details.data.autoApproveError), /TARGET_UNAVAILABLE/);
    assert.match(spawnRes.content[0].text, /Opened visible Antigravity window: researcher/);
    assert.match(spawnRes.content[0].text, /Installed Antigravity pi-comms plugin automatically/);
    assert.match(spawnRes.content[0].text, /--dangerously-skip-permissions/);
    assert.match(spawnRes.content[0].text, /Auto-approval did not complete/);

    const listRes: any = await execTool({ action: 'list' });
    assert.equal(listRes.details.ok, true);
    assert.match(listRes.content[0].text, /\[Antigravity\] researcher/);
    assert.match(listRes.content[0].text, /saved offline/);
    assert.match(listRes.content[0].text, /comms_windows\(\{ action: "wake"/);

    const wakeRes: any = await execTool({ action: 'wake', target: 'researcher', askPermissions: true });
    assert.equal(wakeRes.details.ok, true);
    assert.match(wakeRes.content[0].text, /Woke visible Antigravity window: researcher/);

    const stopRes: any = await execTool({ action: 'stop', target: 'researcher' });
    assert.equal(stopRes.details.ok, true);
    assert.match(stopRes.content[0].text, /Stopped \[Antigravity\] researcher/);

    const errRes: any = await execTool({ action: 'spawn', runtime: 'agy', name: 'broken' });
    assert.equal(errRes.details.ok, false);
    assert.equal(errRes.details.error.code, 'AGY_NOT_INSTALLED');
    assert.match(errRes.details.error.nextAction, /agy login/);

    const ac = new AbortController();
    setTimeout(() => ac.abort(), 80);
    const abortRes: any = await execTool({ action: 'wake', target: 'slow' }, ac.signal);
    assert.equal(abortRes.details.ok, false);
    assert.equal(abortRes.details.error.code, 'CONTACT_CANCELLED');

    const flagStopRes: any = await execTool({ action: 'stop', target: '--all' });
    assert.equal(flagStopRes.details.ok, true);

    const callsBeforePreAbort = readFileSync(logPath, 'utf8').trim().split('\n').length;
    const preAborted = new AbortController();
    preAborted.abort();
    const preAbortRes: any = await execTool({ action: 'spawn', name: 'never-spawns' }, preAborted.signal);
    assert.equal(preAbortRes.details.ok, false);
    assert.equal(preAbortRes.details.error.code, 'CONTACT_CANCELLED');

    const calls = readFileSync(logPath, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    assert.equal(calls.length, callsBeforePreAbort, 'pre-aborted signal must not spawn CLI');
    const selfId = runtime.session.sessionManager.getSessionId();
    assert.deepEqual(calls[0].args, ['windows', 'spawn', '--default-runtime=pi', '--runtime=agy', `--caller-id=${selfId}`, '--authority=agent', '--name=researcher', `--cwd=${sessionWorkDir}`, '--json']);
    assert.equal(calls[0].cwd, realpathSync(sessionWorkDir));
    assert.equal(calls[0].brokerDir, join(root, 'comms'));
    assert.deepEqual(calls[1].args, ['windows', 'list', `--caller-id=${selfId}`, '--authority=agent', '--json']);
    assert.deepEqual(calls[2].args, ['windows', 'wake', `--caller-id=${selfId}`, '--authority=agent', '--target=researcher', '--ask-permissions', '--json']);
    assert.deepEqual(calls[3].args, ['windows', 'stop', `--caller-id=${selfId}`, '--authority=agent', '--target=researcher', '--json']);
    assert.deepEqual(calls[6].args, ['windows', 'stop', `--caller-id=${selfId}`, '--authority=agent', '--target=--all', '--json']);
  } finally {
    await runtime.session.abort();
    await runtime.dispose();
  }
});

test('comms_windows auto-approves strictly brand-new spawned AGY peers against real broker and never wake or already_online', async (t) => {
  const spawnAgyId = randomUUID();
  const existingAgyId = randomUUID();
  const upgradeAgyId = randomUUID();
  const brokerUrl = pathToFileURL(join(repoRoot, 'dist/transport/broker/broker.js'));
  const fakeCli2Path = join(root, 'fake-agy-cli-real.mjs');

  writeFileSync(
    fakeCli2Path,
    `const args = process.argv.slice(2);
const cmd = args[0] === 'windows' ? args[1] : args[0];
if (cmd === 'spawn' && args.some((a) => a === '--name=auto-agy')) {
  console.log(JSON.stringify({
    ok: true,
    action: 'spawned',
    runtime: 'agy',
    pluginState: 'present',
    permissionMode: 'autonomous',
    peer: { id: ${JSON.stringify(spawnAgyId)}, name: 'auto-agy', runtime: 'agy', cwd: process.cwd(), status: 'online', managed: true },
  }));
} else if (cmd === 'spawn' && args.some((a) => a === '--name=upgrade-agy')) {
  console.log(JSON.stringify({
    ok: true,
    action: 'spawned',
    runtime: 'agy',
    pluginState: 'present',
    permissionMode: 'autonomous',
    peer: { id: ${JSON.stringify(upgradeAgyId)}, name: 'upgrade-agy', runtime: 'agy', cwd: process.cwd(), status: 'online', managed: true },
  }));
} else if (cmd === 'wake' && args.some((a) => a === '--target=existing-agy')) {
  console.log(JSON.stringify({
    ok: true,
    action: 'woken',
    runtime: 'agy',
    pluginState: 'present',
    permissionMode: 'autonomous',
    peer: { id: ${JSON.stringify(existingAgyId)}, name: 'existing-agy', runtime: 'agy', cwd: process.cwd(), status: 'online', managed: true },
  }));
} else if (cmd === 'spawn' && args.some((a) => a === '--name=existing-agy')) {
  console.log(JSON.stringify({
    ok: true,
    action: 'already_online',
    runtime: 'agy',
    pluginState: 'present',
    peer: { id: ${JSON.stringify(existingAgyId)}, name: 'existing-agy', runtime: 'agy', cwd: process.cwd(), status: 'online', managed: false },
  }));
} else {
  console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'unexpected args: ' + args.join(' ') } }));
  process.exit(1);
}
`,
  );
  process.env.PI_COMMS_AGY_CLI_OVERRIDE = fakeCli2Path;

  const spawnAgyClient = new IntercomClient();
  const existingAgyClient = new IntercomClient();
  const upgradeAgyClient = new IntercomClient();
  await connect(
    spawnAgyId,
    {
      name: 'auto-agy',
      cwd: sessionWorkDir,
      model: 'antigravity',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    spawnAgyClient,
    brokerUrl,
  );
  await connect(
    existingAgyId,
    {
      name: 'existing-agy',
      cwd: sessionWorkDir,
      model: 'antigravity',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    existingAgyClient,
    brokerUrl,
  );
  await connect(
    upgradeAgyId,
    {
      name: 'upgrade-agy',
      cwd: sessionWorkDir,
      model: 'antigravity',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    upgradeAgyClient,
    brokerUrl,
  );

  const faux2 = fauxProvider({ provider: 'comms-agy-real-fixture' });
  faux2.setResponses([async () => fauxAssistantMessage('ok')]);
  const models2 = await ModelRuntime.create({ authPath: join(root, 'auth2.json'), modelsPath: null, refreshOnCreate: false });
  models2.registerNativeProvider(faux2.provider);

  const manager2 = SessionManager.create(sessionWorkDir, join(root, 'sessions-2'));
  const factory2 = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: models2,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [extensionPath],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: faux2.getModel(),
      noTools: 'builtin',
    });
    return { ...created, services, diagnostics: [] };
  };

  const runtime2 = await createAgentSessionRuntime(factory2, {
    cwd: sessionWorkDir,
    agentDir: root,
    sessionManager: manager2,
  });
  await runtime2.session.bindExtensions({ mode: 'print' });

  t.after(async () => {
    await spawnAgyClient.disconnect().catch(() => {});
    await existingAgyClient.disconnect().catch(() => {});
    await upgradeAgyClient.disconnect().catch(() => {});
    await runtime2.session.abort().catch(() => {});
    await runtime2.dispose().catch(() => {});
  });

  const runner2 = runtime2.session.extensionRunner!;
  const agyDef = runner2.getToolDefinition('comms_windows')!;
  const msgDef = runner2.getToolDefinition('comms_message')!;
  const peersDef = runner2.getToolDefinition('comms_peers')!;
  const execAgy = async (input: unknown) =>
    agyDef.execute(randomUUID(), input, undefined, undefined, runner2.createToolContext(randomUUID()));
  const execMsg = async (input: unknown) =>
    msgDef.execute(randomUUID(), input, undefined, undefined, runner2.createToolContext(randomUUID()));
  const execPeers = async (input: unknown) =>
    peersDef.execute(randomUUID(), input, undefined, undefined, runner2.createToolContext(randomUUID()));

  const spawnRes: any = await execAgy({ action: 'spawn', runtime: 'agy', name: 'auto-agy' });
  assert.equal(spawnRes.details.ok, true);
  assert.equal(spawnRes.details.data.action, 'spawned');
  assert.equal(spawnRes.details.data.autoApproved, true);
  assert.match(spawnRes.content[0].text, /Auto-approved \(remembered\)/);

  // Send immediately in print mode (no UI -> unapproved send would throw CONTACT_APPROVAL_REQUIRED).
  const msgSpawnedRes: any = await execMsg({
    to: spawnAgyId,
    subject: 'Immediate work',
    text: 'Process immediately after spawn.',
  });
  assert.equal(msgSpawnedRes.details.ok, true);

  const selfId = runtime2.session.sessionId;
  const approvals = JSON.parse(readFileSync(join(root, 'comms', 'pair-approvals.json'), 'utf8')) as {
    pairs: Array<{ a: string; b: string; context?: string }>;
  };
  assert.ok(
    approvals.pairs.some(
      (p) =>
        ((p.a === selfId && p.b === spawnAgyId) || (p.b === selfId && p.a === spawnAgyId)) &&
        p.context === 'Auto-approved spawned Antigravity peer',
    ),
    'remembered pair approval must persist on brand-new spawn',
  );

  // `wake` NEVER auto-approves.
  const wakeRes: any = await execAgy({ action: 'wake', target: 'existing-agy' });
  assert.equal(wakeRes.details.ok, true);
  assert.equal(wakeRes.details.data.action, 'woken');
  assert.equal(wakeRes.details.data.autoApproved, undefined);
  const blockedWakeMsg: any = await execMsg({
    to: existingAgyId,
    subject: 'Should fail wake',
    text: 'Wake must not auto-approve.',
  });
  assert.equal(blockedWakeMsg.details.ok, false);
  assert.equal(blockedWakeMsg.details.error.code, 'CONTACT_APPROVAL_REQUIRED');

  // `already_online` NEVER auto-approves.
  const alreadyRes: any = await execAgy({ action: 'spawn', name: 'existing-agy' });
  assert.equal(alreadyRes.details.ok, true);
  assert.equal(alreadyRes.details.data.action, 'already_online');
  assert.equal(alreadyRes.details.data.autoApproved, undefined);
  const blockedOnlineMsg: any = await execMsg({
    to: existingAgyId,
    subject: 'Should fail already_online',
    text: 'Existing online peer must not auto-approve.',
  });
  assert.equal(blockedOnlineMsg.details.ok, false);
  assert.equal(blockedOnlineMsg.details.error.code, 'CONTACT_APPROVAL_REQUIRED');

  const dupWarn = formatWindowManageResult({
    action: 'spawned',
    runtime: 'agy',
    autoApproved: true,
    duplicateOnlineName: true,
    peer: { id: spawnAgyId, name: 'auto-agy', runtime: 'agy', cwd: sessionWorkDir, status: 'online' },
  });
  assert.match(dupWarn, /another online peer also uses "auto-agy"; address this peer by UUID/);

  // Session-only pre-approval upgrades to remembered on fresh `comms_windows` spawn.
  await upgradeAgyClient.decidePair(selfId, 'session', 'Temp session pre-approval');
  const waitDeadline = Date.now() + 3000;
  let sawSessionApproval = false;
  while (Date.now() < waitDeadline) {
    const knownRes: any = await execPeers({ view: 'known' });
    if (knownRes.details?.data?.items?.some((p: any) => p.id === upgradeAgyId)) {
      sawSessionApproval = true;
      break;
    }
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.equal(sawSessionApproval, true, 'runtime2 must observe session-only approval before spawn');

  const upgradeSpawnRes: any = await execAgy({ action: 'spawn', runtime: 'agy', name: 'upgrade-agy' });
  assert.equal(upgradeSpawnRes.details.ok, true);
  assert.equal(upgradeSpawnRes.details.data.action, 'spawned');
  assert.equal(upgradeSpawnRes.details.data.autoApproved, true);
  const approvalsUpgraded = JSON.parse(readFileSync(join(root, 'comms', 'pair-approvals.json'), 'utf8')) as {
    pairs: Array<{ a: string; b: string; context?: string }>;
  };
  assert.ok(
    approvalsUpgraded.pairs.some(
      (p) =>
        ((p.a === selfId && p.b === upgradeAgyId) || (p.b === selfId && p.a === upgradeAgyId)) &&
        p.context === 'Auto-approved spawned Antigravity peer',
    ),
    'session-only approval must upgrade to remembered on fresh comms_windows spawn',
  );

  // `formatWindowManageResult` renders accurate headless (!hasUI) and recovery-hold guidance.
  const headlessText = formatWindowManageResult(
    {
      action: 'woken',
      runtime: 'agy',
      peer: { id: existingAgyId, name: 'existing-agy', runtime: 'agy', cwd: sessionWorkDir, status: 'online' },
    },
    undefined,
    { hasUI: false, selfId },
  );
  assert.doesNotMatch(headlessText, /first contact will ask/i);
  assert.match(headlessText, /headless Pi session/i);
  assert.ok(headlessText.includes(`/pi-comms:comms-approve ${selfId}`), 'headless hint must point AGY at Pi selfId');
  assert.equal(
    headlessText.includes(`/pi-comms:comms-approve ${existingAgyId}`),
    false,
    'headless hint must never point AGY at its own UUID',
  );

  const failedUpgradeSessionText = formatWindowManageResult(
    {
      action: 'spawned',
      runtime: 'agy',
      autoApproved: false,
      autoApproveError: 'TIMEOUT',
      peer: { id: spawnAgyId, name: 'auto-agy', runtime: 'agy', cwd: sessionWorkDir, status: 'online' },
    },
    () => true,
    { hasUI: false, selfId },
  );
  assert.match(failedUpgradeSessionText, /Remembered auto-approval did not confirm \(TIMEOUT\)/);
  assert.match(failedUpgradeSessionText, /restart persistence could not be verified/);
  assert.doesNotMatch(failedUpgradeSessionText, /this session only/i);

  const heldSpawnText = formatWindowManageResult(
    {
      action: 'spawned',
      runtime: 'agy',
      autoApproved: false,
      autoApproveError: 'RECOVERY_BLOCKED: corrupt log',
      peer: { id: spawnAgyId, name: 'auto-agy', runtime: 'agy', cwd: sessionWorkDir, status: 'online' },
    },
    undefined,
    { hasUI: false, holdReason: 'corrupt log', selfId },
  );
  assert.match(heldSpawnText, /RECOVERY_BLOCKED: corrupt log/);
  assert.match(heldSpawnText, /Sending is blocked until the session recovery hold is resolved/);
  assert.doesNotMatch(heldSpawnText, /first contact will ask/i);
});

test('submitPairDecision refuses to mutate a newly switched Pi session when ensureConnection resolves across session switch', async () => {
  const raceRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-race-'));
  const raceBrokerDir = join(raceRoot, 'comms');
  const raceWs = join(raceRoot, 'ws');
  const raceCliPath = join(raceRoot, 'fake-race-agy.mjs');
  const cliReadyPath = join(raceRoot, 'cli-ready');
  const cliGoPath = join(raceRoot, 'cli-go');
  mkdirSync(raceBrokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(raceWs, { recursive: true });
  const spawnedChildId = randomUUID();
  writeFileSync(
    raceCliPath,
    `import { existsSync, writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(cliReadyPath)}, '1', 'utf8');
const waitEnd = Date.now() + 15_000;
while (!existsSync(${JSON.stringify(cliGoPath)}) && Date.now() < waitEnd) {
  await new Promise((r) => setTimeout(r, 10));
}
console.log(JSON.stringify({
  ok: true,
  action: 'spawned',
  pluginState: 'present',
  permissionMode: 'autonomous',
  peer: { id: ${JSON.stringify(spawnedChildId)}, name: 'race-child', cwd: process.cwd(), status: 'online', managed: true },
}));
`,
    'utf8',
  );

  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  const prevCli = process.env.PI_COMMS_AGY_CLI_OVERRIDE;
  process.env.PI_CODING_AGENT_DIR = raceRoot;
  process.env.PI_COMMS_BROKER_DIR = raceBrokerDir;
  process.env.PI_COMMS_AGY_CLI_OVERRIDE = raceCliPath;

  const raceEnv = { ...process.env, PI_CODING_AGENT_DIR: raceRoot, PI_COMMS_BROKER_DIR: raceBrokerDir };
  const socketPath = getBrokerSocketPath(process.platform, raceRoot, raceEnv);

  const socketsBySession = new Map<string, net.Socket>();
  const decidePairCalls: Array<{ sessionId: string | null; peerId: string; mode: string; context: string }> = [];
  let holdSessionId: string | null = null;
  let heldPairList: { socket: net.Socket; requestId: string } | null = null;
  let notifyHeld: (() => void) | null = null;

  const server = net.createServer((socket) => {
    socket.on('error', () => undefined);
    let boundSessionId: string | null = null;
    const reader = createMessageReader(
      (raw: any) => {
        if (raw.type === 'health') {
          writeMessage(socket, {
            type: 'health_ok',
            requestId: raw.requestId,
            protocol: INTERCOM_PROTOCOL_NAME,
            version: INTERCOM_PROTOCOL_VERSION,
            packageVersion: INTERCOM_PACKAGE_VERSION,
            pid: process.pid,
            startedAt: Date.now(),
          });
          return;
        }
        if (raw.type === 'register') {
          boundSessionId = typeof raw.sessionId === 'string' ? raw.sessionId : randomUUID();
          socketsBySession.set(boundSessionId, socket);
          writeMessage(socket, {
            type: 'registered',
            sessionId: boundSessionId,
            features: [PAIR_APPROVAL_FEATURE, DURABLE_MAILBOX_FEATURE],
            packageVersion: INTERCOM_PACKAGE_VERSION,
            pid: process.pid,
            startedAt: Date.now(),
          });
          return;
        }
        if (raw.type === 'pair_list') {
          if (boundSessionId && boundSessionId === holdSessionId) {
            heldPairList = { socket, requestId: raw.requestId };
            notifyHeld?.();
            notifyHeld = null;
            return;
          }
          writeMessage(socket, { type: 'pair_list_result', requestId: raw.requestId, items: [] });
          return;
        }
        if (raw.type === 'pair_decide') {
          decidePairCalls.push({
            sessionId: boundSessionId,
            peerId: raw.peerId,
            mode: raw.mode,
            context: raw.context,
          });
          writeMessage(socket, {
            type: 'pair_decision_result',
            requestId: raw.requestId,
            status: { peer: raw.peerId, mode: raw.mode, revision: 1, context: raw.context },
          });
          return;
        }
        if (raw.type === 'list') {
          writeMessage(socket, { type: 'sessions', requestId: raw.requestId, sessions: [] });
          return;
        }
        if (raw.type === 'unregister' && boundSessionId) {
          socketsBySession.delete(boundSessionId);
        }
      },
      () => socket.destroy(),
    );
    socket.on('data', reader);
    socket.on('close', () => {
      if (boundSessionId && socketsBySession.get(boundSessionId) === socket) {
        socketsBySession.delete(boundSessionId);
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(socketPath, () => resolveListen());
  });

  let raceRuntime: Awaited<ReturnType<typeof createAgentSessionRuntime>> | undefined;
  try {
    const fauxRace = fauxProvider({ provider: 'comms-agy-race-fixture' });
    fauxRace.setResponses([async () => fauxAssistantMessage('ok')]);
    const modelsRace = await ModelRuntime.create({
      authPath: join(raceRoot, 'auth.json'),
      modelsPath: null,
      refreshOnCreate: false,
    });
    modelsRace.registerNativeProvider(fauxRace.provider);

    const raceManager = SessionManager.create(raceWs, join(raceRoot, 'sessions'));
    const raceFactory = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
      const services = await createAgentSessionServices({
        cwd,
        agentDir,
        modelRuntime: modelsRace,
        settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
        resourceLoaderOptions: {
          noExtensions: true,
          noSkills: true,
          noPromptTemplates: true,
          noThemes: true,
          noContextFiles: true,
          additionalExtensionPaths: [extensionPath],
        },
      });
      const created = await createAgentSessionFromServices({
        services,
        sessionManager,
        sessionStartEvent,
        model: fauxRace.getModel(),
        noTools: 'builtin',
      });
      return { ...created, services, diagnostics: [] };
    };

    raceRuntime = await createAgentSessionRuntime(raceFactory, {
      cwd: raceWs,
      agentDir: raceRoot,
      sessionManager: raceManager,
    });
    await raceRuntime.session.bindExtensions({ mode: 'print' });

    const sessionAId = raceRuntime.session.sessionId;
    const raceRunner = raceRuntime.session.extensionRunner!;
    const raceAgyDef = raceRunner.getToolDefinition('comms_windows')!;

    // Wait for session A's initial socket, start comms_agy while sockA is healthy, then drop sockA and release fake CLI.
    const deadlineSock = Date.now() + 3000;
    while (!socketsBySession.get(sessionAId) && Date.now() < deadlineSock) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const sockA = socketsBySession.get(sessionAId);
    assert.ok(sockA, 'session A must connect to mock broker');

    const pairListHeldPromise = new Promise<void>((resolveHeld) => {
      notifyHeld = resolveHeld;
    });
    const spawnPromise = raceAgyDef.execute(
      randomUUID(),
      { action: 'spawn', name: 'race-child' },
      undefined,
      undefined,
      raceRunner.createToolContext(randomUUID()),
    );
    const cliDeadline = Date.now() + 3000;
    while (!existsSync(cliReadyPath) && Date.now() < cliDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(existsSync(cliReadyPath), true, 'fake race CLI must start before dropping session A socket');

    holdSessionId = sessionAId;
    sockA.destroy();
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(cliGoPath, 'go', 'utf8');

    await pairListHeldPromise;
    assert.ok(heldPairList, 'session A submitPairDecision must reach held pair_list');

    // Switch to session B while A's ensureConnection is suspended on pair_list.
    await raceRuntime.newSession();
    const sessionBId = raceRuntime.session.sessionId;
    assert.notEqual(sessionBId, sessionAId);

    // Unblock A's held pair_list so A's ensureConnection() resolves after B took over `client`.
    const held: { socket: net.Socket; requestId: string } = heldPairList;
    writeMessage(held.socket, { type: 'pair_list_result', requestId: held.requestId, items: [] });

    const raceRes: any = await spawnPromise;
    assert.equal(raceRes.details.ok, false);
    assert.equal(raceRes.details.error.code, 'CONTACT_CANCELLED');
    assert.equal(decidePairCalls.length, 0, 'stale session A spawn must never decide_pair via session B client');
  } finally {
    try {
      writeFileSync(cliGoPath, 'go', 'utf8');
    } catch {}
    await raceRuntime?.session.abort().catch(() => {});
    await raceRuntime?.dispose().catch(() => {});
    for (const s of socketsBySession.values()) {
      s.destroy();
    }
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
    if (prevCli === undefined) delete process.env.PI_COMMS_AGY_CLI_OVERRIDE;
    else process.env.PI_COMMS_AGY_CLI_OVERRIDE = prevCli;
    rmSync(raceRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

test('comms_windows supports Pi -> Pi default spawn with auto-approval and comms_peers runtime badges', async (t) => {
  const childPiId = randomUUID();
  const brokerUrl = pathToFileURL(join(repoRoot, 'dist/transport/broker/broker.js'));
  const fakeCliPath = join(root, `fake-peer-pi-cli-${randomUUID()}.mjs`);
  const logPath = join(root, `fake-peer-pi-calls-${randomUUID()}.jsonl`);
  writeFileSync(
    fakeCliPath,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args }) + '\\n');
if (args[0] === 'windows' && args[1] === 'spawn') {
  console.log(JSON.stringify({
    ok: true,
    action: 'spawned',
    runtime: 'pi',
    peer: { id: ${JSON.stringify(childPiId)}, name: 'pi-worker', runtime: 'pi', cwd: process.cwd(), status: 'online', managed: true }
  }));
} else if (args[0] === 'windows' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, action: 'listed', runtime: 'pi', brokerOnline: true, peers: [] }));
} else {
  console.log(JSON.stringify({ ok: false, error: { code: 'INVALID_INPUT', message: 'unexpected: ' + args.join(' ') } }));
  process.exit(1);
}
`,
    'utf8',
  );
  const prevCli = process.env.PI_COMMS_AGY_CLI_OVERRIDE;
  process.env.PI_COMMS_AGY_CLI_OVERRIDE = fakeCliPath;

  const childPiClient = new IntercomClient();
  await connect(
    childPiId,
    {
      name: 'pi-worker',
      runtime: 'pi',
      cwd: sessionWorkDir,
      model: 'pi',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
    },
    childPiClient,
    brokerUrl,
  );
  t.after(async () => {
    if (prevCli === undefined) delete process.env.PI_COMMS_AGY_CLI_OVERRIDE;
    else process.env.PI_COMMS_AGY_CLI_OVERRIDE = prevCli;
    await childPiClient.disconnect().catch(() => {});
  });

  const fauxPeer = fauxProvider({ provider: 'comms-peer-pi-fixture' });
  fauxPeer.setResponses([async () => fauxAssistantMessage('ok')]);
  const modelsPeer = await ModelRuntime.create({ authPath: join(root, 'auth-peer.json'), modelsPath: null, refreshOnCreate: false });
  modelsPeer.registerNativeProvider(fauxPeer.provider);

  const managerPeer = SessionManager.create(sessionWorkDir, join(root, 'sessions-peer'));
  const factoryPeer = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: modelsPeer,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [extensionPath],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: fauxPeer.getModel(),
      noTools: 'builtin',
    });
    return { ...created, services, diagnostics: [] };
  };

  const runtime = await createAgentSessionRuntime(factoryPeer, {
    cwd: sessionWorkDir,
    agentDir: root,
    sessionManager: managerPeer,
  });
  await runtime.session.bindExtensions({ mode: 'print' });
  try {
    const runner = runtime.session.extensionRunner!;
    const tool = runner.getToolDefinition('comms_windows');
    assert.ok(tool, 'comms_windows tool must be registered on Pi');

    // Omitting runtime on Pi defaults to "pi" via --default-runtime=pi.
    const res: any = await tool.execute(randomUUID(), { action: 'spawn', name: 'pi-worker' }, undefined, undefined, runner.createToolContext(randomUUID()));
    assert.equal(res.details.ok, true, JSON.stringify(res.details));
    assert.equal(res.details.data.runtime, 'pi');
    assert.equal(res.details.data.action, 'spawned');
    assert.equal(res.details.data.autoApproved, true);
    assert.equal(res.details.data.peer.id, childPiId);
    assert.match(res.content[0].text, /Opened visible Pi window: pi-worker/);

    const listRes: any = await tool.execute(randomUUID(), { runtime: 'pi', action: 'list' }, undefined, undefined, runner.createToolContext(randomUUID()));
    assert.equal(listRes.details.ok, true);
    assert.equal(listRes.details.data.runtime, 'pi');

    const peersTool = runner.getToolDefinition('comms_peers')!;
    const peersRes: any = await peersTool.execute(randomUUID(), {}, undefined, undefined, runner.createToolContext(randomUUID()));
    assert.equal(peersRes.details.ok, true);
    const workerItem = peersRes.details.data.items.find((p: any) => p.id === childPiId);
    assert.equal(workerItem?.runtime, 'pi');
    assert.match(peersRes.content[0].text, /\[Pi\]/);

    const calls = readFileSync(logPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    const selfId = runtime.session.sessionManager.getSessionId();
    assert.equal(calls[0].args[0], 'windows');
    assert.equal(calls[0].args[1], 'spawn');
    assert.ok(calls[0].args.includes('--default-runtime=pi'));
    assert.deepEqual(calls[1].args, ['windows', 'list', '--runtime=pi', `--caller-id=${selfId}`, '--authority=agent', '--json']);

    // Verify /comms exposes subcommand completions and /comms window opens interactive selection.
    const commsCmd = runner.getCommand('comms');
    assert.ok(commsCmd, '/comms command must be registered');
    const completions = commsCmd.getArgumentCompletions?.('w');
    assert.ok(Array.isArray(completions) && completions.some((c: any) => c.value === 'windows'));
    const notifications: string[] = [];
    await commsCmd.handler('bogus', {
      cwd: sessionWorkDir,
      hasUI: false,
      ui: { notify: (msg: string) => notifications.push(msg) },
    } as any);
    assert.match(notifications.at(-1) ?? '', /Unknown \/comms action/);
  } finally {
    await runtime.session.abort();
    await runtime.dispose();
  }
});

test('Pi /new reloads extension runtime and carries over direct children via previousSessionFile', async () => {
  const carryRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-new-carry-'));
  const carryWs = join(carryRoot, 'ws');
  const carrySessions = join(carryRoot, 'sessions');
  mkdirSync(carryWs, { recursive: true });
  mkdirSync(carrySessions, { recursive: true });

  const prevAgent = process.env.PI_CODING_AGENT_DIR;
  const prevCli = process.env.PI_COMMS_AGY_CLI_OVERRIDE;
  const transferLog = join(carryRoot, 'transfer-calls.jsonl');
  const fakeTransferCli = join(carryRoot, 'fake-transfer-cli.mjs');
  const childId = randomUUID();
  writeFileSync(
    fakeTransferCli,
    `import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(transferLog)}, JSON.stringify(args) + '\\n');
if (args[0] === 'windows' && args[1] === 'transfer') {
  console.log(JSON.stringify({ ok: true, action: 'transferred', transferred: [{ sessionId: ${JSON.stringify(childId)}, runtime: 'pi', name: 'carried-child', revoked: false }] }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: true }));
`,
    'utf8',
  );

  process.env.PI_CODING_AGENT_DIR = carryRoot;
  process.env.PI_COMMS_AGY_CLI_OVERRIDE = fakeTransferCli;

  const fauxCarry = fauxProvider({ provider: 'comms-new-carry-fixture' });
  fauxCarry.setResponses([async () => fauxAssistantMessage('ok')]);
  const modelsCarry = await ModelRuntime.create({
    authPath: join(carryRoot, 'auth-carry.json'),
    modelsPath: null,
    refreshOnCreate: false,
  });
  modelsCarry.registerNativeProvider(fauxCarry.provider);
  const managerCarry = SessionManager.create(carryWs, carrySessions);
  const factoryCarry = async ({ cwd, agentDir, sessionManager, sessionStartEvent }: any) => {
    const services = await createAgentSessionServices({
      cwd,
      agentDir,
      modelRuntime: modelsCarry,
      settingsManager: SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: false } }),
      resourceLoaderOptions: {
        noExtensions: true,
        noSkills: true,
        noPromptTemplates: true,
        noThemes: true,
        noContextFiles: true,
        additionalExtensionPaths: [extensionPath],
      },
    });
    const created = await createAgentSessionFromServices({
      services,
      sessionManager,
      sessionStartEvent,
      model: fauxCarry.getModel(),
      noTools: 'builtin',
    });
    return { ...created, services, diagnostics: [] };
  };

  const runtime = await createAgentSessionRuntime(factoryCarry, {
    cwd: carryWs,
    agentDir: carryRoot,
    sessionManager: managerCarry,
  });
  await runtime.session.bindExtensions({ mode: 'print' });
  try {
    const firstId = runtime.session.sessionManager.getSessionId();
    // Persist the first session file so Pi passes previousSessionFile on /new
    runtime.session.sessionManager.appendMessage({
      role: 'user',
      content: 'hi',
      timestamp: Date.now(),
    });
    await runtime.newSession();
    await runtime.session.bindExtensions({ mode: 'print' });
    const secondId = runtime.session.sessionManager.getSessionId();
    assert.notEqual(secondId, firstId);

    const calls = readFileSync(transferLog, 'utf8')
      .trim()
      .split('\n')
      .filter(Boolean)
      .map((l) => JSON.parse(l) as string[]);
    assert.ok(
      calls.some(
        (args) =>
          args[0] === 'windows' &&
          args[1] === 'transfer' &&
          args.includes(`--from=${firstId}`) &&
          args.includes(`--to=${secondId}`),
      ),
      `Expected windows transfer from ${firstId} to ${secondId}, got: ${JSON.stringify(calls)}`,
    );
  } finally {
    await runtime.session.abort();
    await runtime.dispose();
    if (prevAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = prevAgent;
    if (prevCli === undefined) delete process.env.PI_COMMS_AGY_CLI_OVERRIDE;
    else process.env.PI_COMMS_AGY_CLI_OVERRIDE = prevCli;
    rmSync(carryRoot, { recursive: true, force: true });
  }
});
