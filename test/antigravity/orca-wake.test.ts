import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { modelView } from '../../src/core/model-view.ts';
import { IntercomClient } from '../../src/transport/broker/client.ts';
import { sendExactSession } from '../../src/transport/send.ts';
import {
  _resetOrcaWakeCooldownForTests,
  detectOrcaHostEnv,
  findOrcaSessionDirForConv,
  matchOrcaAgentByIdentifiers,
  readPeerHostInfo,
  wakeOrcaChatSession,
  wakeOrcaPeerById,
} from '../../src/transport/orca.ts';
import { connect } from '../../src/transport/start.ts';
import { AgyCommsAdapter } from '../../src/adapters/antigravity/adapter.ts';
import { runAgyStatus, runAgyWake } from '../../src/adapters/antigravity/launcher.ts';
import {
  isExplicitHeadlessOptIn,
  isHeadlessAgyPrintCommandLine,
  isStandaloneCliAgyArgv,
} from '../../src/adapters/antigravity/paths.ts';
import { PeerRegistry } from '../../src/adapters/antigravity/store.ts';
import { formatWindowManageResult } from '../../src/adapters/antigravity/windows.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const brokerUrl = pathToFileURL(join(repoRoot, 'dist/transport/broker/broker.js'));
const root = mkdtempSync(join(tmpdir(), 'pc-orca-wake-'));

after(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
});

function writeFakeOrcaCli(
  dir: string,
  logPath: string,
  agentsJson: unknown[],
  opts: { onSendSignalPath?: string; failSessionIds?: string[] } = {},
): string {
  const binPath = join(dir, 'fake-orca');
  const failIds = opts.failSessionIds ?? [];
  const script = `#!/usr/bin/env node
const fs = require('fs');
const args = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + '\\n');
if (args[0] === 'agent' && args[1] === 'list') {
  console.log(JSON.stringify({ ok: true, result: { agents: ${JSON.stringify(agentsJson)} } }));
  process.exit(0);
}
if (args[0] === 'agent' && args[1] === 'send') {
  const failIds = ${JSON.stringify(failIds)};
  if (failIds.some((id) => args[2] === 'orca_session_id:' + id)) {
    console.log(JSON.stringify({ ok: false, error: 'session not found: ' + args[2] }));
    process.exit(1);
  }
  ${opts.onSendSignalPath ? `fs.writeFileSync(${JSON.stringify(opts.onSendSignalPath)}, JSON.stringify({ target: args[2], text: args[3] }));` : ''}
  console.log(JSON.stringify({ ok: true, result: { requestId: 'req-wake-1', accepted: true } }));
  process.exit(0);
}
console.log(JSON.stringify({ ok: false, error: 'unsupported: ' + args.join(' ') }));
process.exit(1);
`;
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

test('v0.7.4 Orca detection: env detection, cross-conv isolation, legacy agy-sessions discovery, and paneKey matching', () => {
  const convId = randomUUID();
  const otherConv = randomUUID();
  const appHash = '02e3e429b1d542eeb44b14fa0399b0fa';
  const orcaSessId = randomUUID();

  // Exact conversation inside Orca (never stores untrusted orcaCliCommand in peer records)
  const detected = detectOrcaHostEnv(
    {
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ORCA_AGENT_SESSION_ID: orcaSessId,
      ORCA_STRUCTURED_SESSION: '1',
      ORCA_CLI_COMMAND: '/usr/local/bin/orca',
      ANTIGRAVITY_APP_DATA_DIR: `/Users/dev/Library/Application Support/orca/agy-sessions/${appHash}`,
    },
    convId,
  );
  assert.deepEqual(detected, {
    host: 'orca',
    orcaSessionId: orcaSessId,
    orcaAppDataHash: appHash,
  });

  // Different conversationId spawned from an Orca shell must NOT inherit Orca host identity
  const isolated = detectOrcaHostEnv(
    {
      ANTIGRAVITY_CONVERSATION_ID: otherConv,
      ORCA_AGENT_SESSION_ID: orcaSessId,
      ORCA_STRUCTURED_SESSION: '1',
    },
    convId,
  );
  assert.deepEqual(isolated, { host: 'cli' });

  // Legacy pre-0.7.4 peer discovered via ORCA_USER_DATA_PATH/agy-sessions/<hash>/brain/<convId>
  const fakeOrcaData = join(root, `orca-data-${randomUUID().slice(0, 8)}`);
  mkdirSync(join(fakeOrcaData, 'agy-sessions', appHash, 'brain', convId), { recursive: true });
  const foundDir = findOrcaSessionDirForConv(convId, { ORCA_USER_DATA_PATH: fakeOrcaData });
  assert.equal(foundDir?.appDataHash, appHash);

  // paneKey suffix (with hyphens) matches appDataHash (without hyphens)
  const matched = matchOrcaAgentByIdentifiers(
    [
      {
        orcaSessionId: orcaSessId,
        kind: 'chat',
        agent: 'antigravity',
        title: 'Sergeant-3',
        paneKey: `structured-agent-session-${orcaSessId}:02e3e429-b1d5-42ee-b44b-14fa0399b0fa`,
      },
    ],
    { orcaAppDataHash: appHash },
  );
  assert.equal(matched?.orcaSessionId, orcaSessId);
  assert.equal(matched?.title, 'Sergeant-3');
});

test('v0.7.4 Orca wake & fail-closed CLI ghost guard: Orca wake works without agy binary or saved cwd, and CLI wake fails closed when brain root is absent', async (t) => {
  const caseDir = join(root, `wake-${randomUUID().slice(0, 8)}`);
  const brokerDir = join(caseDir, 'broker');
  const stateDir = join(brokerDir, 'agy-state');
  const fakeHome = join(caseDir, 'home');
  const fakeOrcaData = join(caseDir, 'orca-data');
  const orcaLog = join(caseDir, 'orca.log');
  const wakeSignal = join(caseDir, 'wake.signal');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(fakeHome, { recursive: true });
  // Intentionally do NOT create ~/.gemini/antigravity-cli/brain at all to prove fail-closed behavior!

  const orcaConvId = randomUUID();
  const missingCliConvId = randomUUID();
  const orcaSessionId = randomUUID();
  const appHash = '6bd40ef0e2bb4b7aa36b14918b25a45d';
  mkdirSync(join(fakeOrcaData, 'agy-sessions', appHash, 'brain', orcaConvId), { recursive: true });

  // Register legacy pre-0.7.4 Orca peer with a deleted/non-existent saved.cwd, plus a missing-brain CLI peer.
  const registry = new PeerRegistry(stateDir);
  registry.upsert(orcaConvId, { enabled: true, name: 'Comms Trust', cwd: join(caseDir, 'deleted-worktree') });
  registry.upsert(missingCliConvId, { enabled: true, name: 'GhostCandidate', cwd: repoRoot });

  const fakeOrcaBin = writeFakeOrcaCli(
    caseDir,
    orcaLog,
    [
      {
        orcaSessionId,
        kind: 'chat',
        agent: 'antigravity',
        state: 'done',
        title: 'Sergeant-2',
        paneKey: `structured-agent-session-${orcaSessionId}:6bd40ef0-e2bb-4b7a-a36b-14918b25a45d`,
      },
    ],
    { onSendSignalPath: wakeSignal },
  );

  // Notice PI_COMMS_AGY_BIN points to a nonexistent path — Orca wake must STILL succeed!
  const testEnv: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: fakeHome,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_BIN: '/nonexistent/agy-must-not-be-required-for-orca',
    PI_COMMS_AGY_TERMINAL: '/nonexistent/terminal-must-never-run',
    ORCA_USER_DATA_PATH: fakeOrcaData,
    ORCA_CLI_COMMAND: fakeOrcaBin,
  };
  delete testEnv.ANTIGRAVITY_CONVERSATION_ID;
  delete testEnv.ORCA_AGENT_SESSION_ID;
  delete testEnv.ORCA_STRUCTURED_SESSION;
  delete testEnv.ANTIGRAVITY_APP_DATA_DIR;

  // 1. CLI peer whose brain folder does NOT exist (even when brain root itself is absent) is refused with CLI_SESSION_NOT_FOUND
  await assert.rejects(
    () =>
      runAgyWake(
        [missingCliConvId, '--json'],
        { cliPath: join(repoRoot, 'dist/antigravity/cli.js'), ensurePluginInstalled: () => 'present' },
        testEnv,
      ),
    /CLI_SESSION_NOT_FOUND/,
  );

  // 1b. Direct `pi-comms-agy --resume <missingCliConvId>` also enforces CLI_SESSION_NOT_FOUND
  const directMissingResume = spawnSync(
    process.execPath,
    [join(repoRoot, 'dist/antigravity/cli.js'), '--resume', missingCliConvId],
    { env: testEnv, encoding: 'utf8' },
  );
  assert.notEqual(directMissingResume.status, 0);
  assert.match(directMissingResume.stderr + directMissingResume.stdout, /CLI_SESSION_NOT_FOUND/);

  // 1c. Direct `pi-comms-agy --resume <orcaConvId>` routes to Orca in-place wake instead of standalone `agy --resume`
  const directOrcaResume = spawnSync(
    process.execPath,
    [join(repoRoot, 'dist/antigravity/cli.js'), '--resume', orcaConvId],
    { env: testEnv, encoding: 'utf8' },
  );
  assert.equal(directOrcaResume.status, 0, directOrcaResume.stderr || directOrcaResume.stdout);
  assert.match(directOrcaResume.stdout, /Woke Orca chat/);
  rmSync(wakeSignal, { force: true });
  _resetOrcaWakeCooldownForTests(stateDir);
  // Reset peer back to legacy pre-0.7.4 record to test runAgyWake legacy discovery next
  rmSync(join(stateDir, 'peers', `${orcaConvId}.json`), { force: true });
  registry.upsert(orcaConvId, {
    enabled: true,
    name: 'Comms Trust',
    cwd: join(caseDir, 'deleted-worktree'),
  });

  // 2. Sleeping Orca peer wakes in-place via `orca agent send` without needing agy binary or existing saved.cwd!
  const peerClient = new IntercomClient();
  t.after(async () => {
    await peerClient.disconnect().catch(() => {});
  });

  let watcherDone = false;
  const watcher = (async () => {
    const deadline = Date.now() + 8000;
    while (Date.now() < deadline && !watcherDone) {
      if (existsSync(wakeSignal)) {
        await connect(
          orcaConvId,
          {
            name: 'Sergeant-2',
            runtime: 'agy',
            cwd: repoRoot,
            model: 'antigravity',
            pid: process.pid,
            startedAt: Date.now(),
            lastActivity: Date.now(),
            runtimeId: randomUUID(),
            pairConsentV1: true,
            durableMailboxV1: true,
            pairTableV3: true,
          },
          peerClient,
          brokerUrl,
          testEnv,
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 50));
    }
  })();

  const wakeResult = await runAgyWake(
    [orcaConvId, '--timeout=10', '--json'],
    { cliPath: join(repoRoot, 'dist/antigravity/cli.js'), ensurePluginInstalled: () => 'present' },
    testEnv,
  );
  watcherDone = true;
  await watcher;

  assert.equal(wakeResult.payload.ok, true);
  assert.equal(wakeResult.payload.action, 'woken');
  assert.equal(wakeResult.payload.host, 'orca');
  assert.equal(wakeResult.payload.orcaSessionId, orcaSessionId);
  assert.equal((wakeResult.payload.peer as { id: string }).id, orcaConvId);

  // Verify registry was upgraded with Orca metadata and real Orca tab title ("Sergeant-2")
  const upgraded = registry.get(orcaConvId);
  assert.equal(upgraded?.host, 'orca');
  assert.equal(upgraded?.orcaSessionId, orcaSessionId);
  assert.equal(upgraded?.orcaTitle, 'Sergeant-2');
  assert.equal(upgraded?.name, 'Sergeant-2');

  // Verify status & formatting distinguish Orca offline vs CLI offline (not wakeable)
  await peerClient.disconnect();
  const statusOut = await runAgyStatus(['--json'], testEnv);
  const orcaStatusItem = statusOut.payload.peers.find((p) => p.id === orcaConvId);
  const missingCliItem = statusOut.payload.peers.find((p) => p.id === missingCliConvId);
  assert.equal(orcaStatusItem?.host, 'orca');
  assert.equal(orcaStatusItem?.wakeable, true);
  assert.equal(missingCliItem?.host, 'cli');
  assert.equal(missingCliItem?.wakeable, false);

  const formattedList = formatWindowManageResult({
    ok: true,
    action: 'listed',
    scope: 'all',
    brokerOnline: true,
    peers: [
      { ...orcaStatusItem!, runtime: 'agy' as const },
      { ...missingCliItem!, runtime: 'agy' as const },
    ],
  });
  assert.match(formattedList, /\[Antigravity · Orca\] Sergeant-2 .* offline · Orca chat · wakeable in Orca/);
  assert.match(formattedList, /\[Antigravity\] GhostCandidate .* offline · offline \(not wakeable\)/);

  // Approved + wakeable Orca peer shows auto-wakes note; unapproved or disconnected Orca peer does NOT
  const formattedPeers = modelView(
    {
      items: [
        { id: orcaConvId, name: 'Sergeant-2', runtime: 'agy', host: 'orca', wakeable: true, presence: 'offline', approved: true },
        { id: randomUUID(), name: 'Unapproved-Orca', runtime: 'agy', host: 'orca', wakeable: true, presence: 'offline', approved: false },
        { id: randomUUID(), name: 'Disconnected-Orca', runtime: 'agy', host: 'orca', wakeable: false, presence: 'offline', approved: true },
      ],
    },
    (id) => id,
  );
  assert.match(formattedPeers, /Sergeant-2 .*\[Antigravity · Orca\] · offline \(Orca chat · auto-wakes on message\/ask\)/);
  assert.match(formattedPeers, /Unapproved-Orca .*\[Antigravity · Orca\] · offline \(Orca chat\)/);
  assert.doesNotMatch(formattedPeers, /Unapproved-Orca .*auto-wakes/);
  assert.match(formattedPeers, /Disconnected-Orca .*\[Antigravity · Orca\] · offline \(Orca chat\)/);
  assert.doesNotMatch(formattedPeers, /Disconnected-Orca .*auto-wakes/);
});

test('v0.7.4 auto-wake on comms_message, comms_ask (fresh + reply-form), disconnect guard, stale session retry, and /rename precedence', async (t) => {
  const caseDir = join(root, `autowake-${randomUUID().slice(0, 8)}`);
  const brokerDir = join(caseDir, 'broker');
  const stateDir = join(brokerDir, 'agy-state');
  const orcaLog = join(caseDir, 'orca.log');
  const wakeSignal = join(caseDir, 'wake.signal');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });

  const leadConvId = randomUUID();
  const leadOrcaSessId = randomUUID();
  const sleepingPeerId = randomUUID();
  const staleOrcaSessId = randomUUID();
  const freshOrcaSessId = randomUUID();
  const sleepingAppHash = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';
  const disconnectedPeerId = randomUUID();
  const disconnectedOrcaSessId = randomUUID();

  const fakeOrcaBin = writeFakeOrcaCli(
    caseDir,
    orcaLog,
    [
      { orcaSessionId: leadOrcaSessId, kind: 'chat', agent: 'antigravity', title: 'Lead-Tab' },
      {
        orcaSessionId: freshOrcaSessId,
        kind: 'chat',
        agent: 'antigravity',
        title: 'Sergeant-3',
        paneKey: `structured-agent-session-${freshOrcaSessId}:a1b2c3d4-e5f6-0718-293a-4b5c6d7e8f90`,
      },
      { orcaSessionId: disconnectedOrcaSessId, kind: 'chat', agent: 'antigravity', title: 'Opted-Out-Tab' },
    ],
    { onSendSignalPath: wakeSignal, failSessionIds: [staleOrcaSessId] },
  );

  // Pre-register sleeping Orca peer with a STALE orcaSessionId (tests 1-shot retry via orcaAppDataHash!)
  const registry = new PeerRegistry(stateDir);
  registry.upsert(sleepingPeerId, {
    enabled: true,
    name: 'Sergeant-3',
    cwd: repoRoot,
    host: 'orca',
    orcaSessionId: staleOrcaSessId,
    orcaAppDataHash: sleepingAppHash,
  });
  // Pre-register deliberately disconnected Orca peer (enabled: false -> must NOT auto-wake!)
  registry.upsert(disconnectedPeerId, {
    enabled: false,
    name: 'Opted-Out-Tab',
    cwd: repoRoot,
    host: 'orca',
    orcaSessionId: disconnectedOrcaSessId,
  });

  const prevEnv = {
    PI_COMMS_BROKER_DIR: process.env.PI_COMMS_BROKER_DIR,
    ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
    ORCA_AGENT_SESSION_ID: process.env.ORCA_AGENT_SESSION_ID,
    ORCA_STRUCTURED_SESSION: process.env.ORCA_STRUCTURED_SESSION,
    ORCA_CLI_COMMAND: process.env.ORCA_CLI_COMMAND,
    ANTIGRAVITY_APP_DATA_DIR: process.env.ANTIGRAVITY_APP_DATA_DIR,
  };
  process.env.PI_COMMS_BROKER_DIR = brokerDir;
  process.env.ANTIGRAVITY_CONVERSATION_ID = leadConvId;
  process.env.ORCA_AGENT_SESSION_ID = leadOrcaSessId;
  process.env.ORCA_STRUCTURED_SESSION = '1';
  process.env.ORCA_CLI_COMMAND = fakeOrcaBin;
  delete process.env.ANTIGRAVITY_APP_DATA_DIR;

  let fakeLsMeta: { title: string; titleSource: 'annotation' | 'summary'; runState: string } = {
    title: 'Comms Trust',
    titleSource: 'summary',
    runState: 'RUN_STATE_IDLE',
  };
  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => fakeLsMeta,
    waitUntilIdle: async () => true,
    injectMessage: async () => ({}),
  });
  const peerClient = new IntercomClient();

  t.after(async () => {
    await peerClient.disconnect().catch(() => {});
    await adapter.stop().catch(() => {});
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });

  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: leadConvId, cwd: repoRoot });
  await adapter.receiveLiveCredentials({ conversationId: leadConvId, lsAddress: '127.0.0.1:1', csrfToken: 'tok' });

  // Wait for async syncTitleFromOrca to replace LS auto-summary "Comms Trust" with Orca tab title "Lead-Tab"
  const titleDeadline = Date.now() + 3000;
  while (Date.now() < titleDeadline && adapter.getStatus().name !== 'Lead-Tab') {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(adapter.getStatus().name, 'Lead-Tab', 'Orca tab title must override LS auto-summary');

  // An LS auto-summary regeneration MUST NOT overwrite Orca tab title or set manualName: true!
  fakeLsMeta = { title: 'Auto Regenerated Summary', titleSource: 'summary', runState: 'RUN_STATE_IDLE' };
  await adapter.syncTitleFromLs();
  assert.equal(adapter.getStatus().name, 'Lead-Tab', 'LS auto-summary update must not clobber Orca tab title');
  assert.equal(Boolean(registry.get(leadConvId)?.manualName), false);

  // Explicit mid-session /rename via LS annotation title sets manualName: true and survives subsequent Orca sync!
  fakeLsMeta = { title: 'Custom-Renamed-Lead', titleSource: 'annotation', runState: 'RUN_STATE_IDLE' };
  await adapter.syncTitleFromLs();
  assert.equal(adapter.getStatus().name, 'Custom-Renamed-Lead');
  assert.equal(registry.get(leadConvId)?.manualName, true);
  await adapter.syncTitleFromOrca(leadConvId);
  assert.equal(adapter.getStatus().name, 'Custom-Renamed-Lead', 'explicit /rename must survive Orca tab title sync');

  // Standalone CLI host inside an Orca shell MUST NOT inherit parent ORCA_* host identity!
  const cliConvId = randomUUID();
  const standaloneAdapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    standaloneCliHost: true,
    getConvMeta: async () => ({ title: 'CLI Window', titleSource: 'summary', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => ({}),
  });
  await standaloneAdapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: cliConvId, cwd: repoRoot });
  assert.notEqual(registry.get(cliConvId)?.host, 'orca', 'standalone CLI host must never inherit parent Orca identity');
  await standaloneAdapter.stop();

  // Approve both sleepingPeerId and disconnectedPeerId while offline
  const approved = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadConvId,
    action: 'approve',
    target: sleepingPeerId,
    targets: [sleepingPeerId, disconnectedPeerId],
    mode: 'remembered',
    context: 'Approved',
  });
  assert.equal(approved.ok, true);

  // 1. Deliberately disconnected Orca peer (enabled: false) MUST NOT auto-wake!
  assert.equal(readPeerHostInfo(stateDir, disconnectedPeerId).wakeable, false);
  const msgToDisconnected = await adapter.toolMessage({
    to: disconnectedPeerId,
    subject: 'Should stay quiet',
    text: 'Do not wake opted-out peer',
  });
  assert.equal(msgToDisconnected.ok, true);
  assert.match(msgToDisconnected.text, /disconnected Orca chat/);
  assert.equal(existsSync(wakeSignal), false, 'must never call orca agent send for enabled:false peer');

  // 2. comms_message to sleeping Orca peer recovers from stale orcaSessionId via appDataHash,
  //    automatically persists the recovered orcaSessionId, and writes the cooldown file!
  const msg1 = await adapter.toolMessage({
    to: sleepingPeerId,
    subject: 'Order 1',
    text: 'Execute P0',
  });
  assert.equal(msg1.ok, true);
  assert.match(msg1.text, /Orca wake requested/);
  assert.equal(existsSync(wakeSignal), true);
  assert.equal(JSON.parse(readFileSync(wakeSignal, 'utf8')).target, `orca_session_id:${freshOrcaSessId}`);
  assert.equal(
    registry.get(sleepingPeerId)?.orcaSessionId,
    freshOrcaSessId,
    'recovered orcaSessionId must be persisted automatically after stale-session retry',
  );
  assert.equal(existsSync(join(stateDir, 'orca-wake', `${freshOrcaSessId}.json`)), true, 'shared cross-process cooldown file must exist');

  // Rapid 2nd comms_message is deduped by the cross-process cooldown file (no second send to freshOrcaSessId!)
  const msg2 = await adapter.toolMessage({
    to: sleepingPeerId,
    subject: 'Order 2',
    text: 'Follow-up note',
  });
  assert.equal(msg2.ok, true);
  const freshSendCalls = readFileSync(orcaLog, 'utf8')
    .trim()
    .split('\n')
    .map((l) => JSON.parse(l) as string[])
    .filter((a) => a[0] === 'agent' && a[1] === 'send' && a[2] === `orca_session_id:${freshOrcaSessId}`);
  assert.equal(freshSendCalls.length, 1, 'rapid messages to same sleeping Orca peer must dedupe via shared cooldown file');

  // Active cross-process claim file acquired before send must also dedupe concurrent callers!
  const claimSessId = randomUUID();
  mkdirSync(join(stateDir, 'orca-wake'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(stateDir, 'orca-wake', `${claimSessId}.claim`),
    JSON.stringify({ at: Date.now(), pid: 999999 }),
  );
  const claimedRes = await wakeOrcaChatSession({ orcaSessionId: claimSessId, stateDir });
  assert.equal(claimedRes.ok, true);
  assert.equal(claimedRes.status, 'deduped');

  // Saved orcaSessionId wake must NOT echo saved LS name ("Comms Trust") back as wakeRes.title!
  const lsNamedOrcaId = randomUUID();
  const lsNamedOrcaSessId = randomUUID();
  registry.upsert(lsNamedOrcaId, {
    enabled: true,
    name: 'Comms Trust',
    cwd: repoRoot,
    host: 'orca',
    orcaSessionId: lsNamedOrcaSessId,
  });
  const savedSessWake = await wakeOrcaPeerById(stateDir, lsNamedOrcaId, { bypassCooldown: true });
  assert.equal(savedSessWake.ok, true);
  assert.equal(savedSessWake.title, undefined, 'must never echo saved peer name as Orca tab title');

  // 3. comms_ask to sleeping Orca peer auto-wakes it and receives live reply!
  _resetOrcaWakeCooldownForTests(stateDir);
  rmSync(wakeSignal, { force: true });

  let firstAskMsgId: string | null = null;
  peerClient.on('message', (from, wire) => {
    try {
      const env = JSON.parse(wire.content.text ?? '') as { id: string; exchange: string; subject: string; text: string };
      if (env.subject === 'Live check' || env.text === 'Follow-up on same thread') {
        const replyId = randomUUID();
        if (env.subject === 'Live check') firstAskMsgId = replyId;
        const replyEnvelope = {
          id: replyId,
          exchange: env.exchange,
          subject: env.subject,
          text: env.text === 'Follow-up on same thread' ? 'Got reply-form ask!' : 'Roger, awake in Orca!',
          refs: [],
          replyTo: env.id,
          corrects: null,
          createdAt: new Date().toISOString(),
        };
        void sendExactSession(peerClient, () => true, from.id, replyEnvelope);
      }
    } catch {}
  });

  const bringOnlineOnWakeSignal = () => {
    let done = false;
    const promise = (async () => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !done) {
        if (existsSync(wakeSignal)) {
          await connect(
            sleepingPeerId,
            {
              name: 'Sergeant-3',
              runtime: 'agy',
              cwd: repoRoot,
              model: 'antigravity',
              pid: process.pid,
              startedAt: Date.now(),
              lastActivity: Date.now(),
              runtimeId: randomUUID(),
              pairConsentV1: true,
              durableMailboxV1: true,
              pairTableV3: true,
            },
            peerClient,
            brokerUrl,
          );
          return;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
    })();
    return {
      stop: async () => {
        done = true;
        await promise;
      },
    };
  };

  const w1 = bringOnlineOnWakeSignal();
  const askRes = await adapter.toolAsk({
    requests: [{ to: sleepingPeerId, subject: 'Live check', text: 'Are you awake?' }],
    timeoutSeconds: 10,
  });
  await w1.stop();
  assert.equal(askRes.ok, true);
  assert.match(askRes.text, /Roger, awake in Orca!/);
  assert.ok(firstAskMsgId, 'expected reply message ID for reply-form follow-up ask');
  const inspectedReply = await adapter.toolInspect({ message: firstAskMsgId! });
  const returnHandle = (inspectedReply.data as { returnHandle?: string }).returnHandle;
  assert.ok(returnHandle, 'expected returnHandle on inspected reply');

  // 4. Peer goes back to sleep -> reply-form comms_ask ({ respondTo, text }) ALSO auto-wakes it!
  await peerClient.disconnect();
  _resetOrcaWakeCooldownForTests(stateDir);
  rmSync(wakeSignal, { force: true });

  const w2 = bringOnlineOnWakeSignal();
  const replyAskRes = await adapter.toolAsk({
    requests: [{ respondTo: returnHandle!, text: 'Follow-up on same thread' }],
    timeoutSeconds: 10,
  });
  await w2.stop();
  assert.equal(replyAskRes.ok, true);
  assert.match(replyAskRes.text, /Got reply-form ask!/);
  assert.equal(readPeerHostInfo(stateDir, sleepingPeerId).host, 'orca');
  assert.equal((await wakeOrcaPeerById(stateDir, sleepingPeerId)).ok, true);
});

test('v0.7.4 headless Agy detection & real hook process: Go single-dash, Windows paths, interactive -i guard, and strict opt-in', () => {
  // Headless print / stream-json invocations (GNU -- and Go single-dash -) -> true
  assert.equal(
    isHeadlessAgyPrintCommandLine(
      'agy --sandbox --disable-slash-commands --output-format stream-json --model gemini-4-neon --effort low --print-timeout 2m --print "Rewrite this"',
    ),
    true,
  );
  assert.equal(isHeadlessAgyPrintCommandLine('/Users/dev/.local/bin/agy -p "Summarize"'), true);
  assert.equal(isHeadlessAgyPrintCommandLine('agy -print="Go single-dash print"'), true);
  assert.equal(isHeadlessAgyPrintCommandLine('agy -output-format=stream-json -prompt "Hello"'), true);
  assert.equal(isHeadlessAgyPrintCommandLine('"C:\\Program Files\\Agy\\agy.exe" --print "Win quoted"'), true);
  assert.equal(isHeadlessAgyPrintCommandLine('/My Tools/agy --print "Unquoted spaces"'), true);
  assert.equal(
    isHeadlessAgyPrintCommandLine('agy --sandbox --input-format stream-json --output-format stream-json'),
    true,
  );

  // Unquoted POSIX `ps` output with spaced option values MUST still detect headless print/stream-json!
  assert.equal(isHeadlessAgyPrintCommandLine('agy --app-data-dir /tmp/agy data --print Hello', true), true);
  assert.equal(isHeadlessAgyPrintCommandLine('agy --add-dir /Users/x/My Project --print hi', true), true);
  assert.equal(
    isHeadlessAgyPrintCommandLine('agy --settings {"a": 1} --input-format stream-json --output-format stream-json', true),
    true,
  );

  // Interactive TUI, -i/--prompt-interactive (even when unquoted prompt text contains "--print" or "-p"!), and Orca `agy acp` -> false
  assert.equal(isHeadlessAgyPrintCommandLine('/Users/dev/.local/bin/agy'), false);
  assert.equal(isHeadlessAgyPrintCommandLine('/Users/dev/.local/bin/agy --resume abc -i /pi-comms:comms-connect'), false);
  assert.equal(isHeadlessAgyPrintCommandLine('agy -i fix --print', true), false);
  assert.equal(isHeadlessAgyPrintCommandLine('agy -i fix the -p handling in cli', true), false);
  assert.equal(isHeadlessAgyPrintCommandLine('agy --prompt-interactive refactor --output-format stream-json', true), false);
  assert.equal(isHeadlessAgyPrintCommandLine('agy --prompt-interactive "fix -print flag" --model gemini-4-neon'), false);
  assert.equal(
    isHeadlessAgyPrintCommandLine(
      '/Users/dev/.local/bin/agy acp --dangerously-skip-permissions --app-data-dir /tmp/orca',
    ),
    false,
  );
  assert.equal(isHeadlessAgyPrintCommandLine('agy --add-dir /tmp/-p --model gemini-4-neon'), false);
  assert.equal(isHeadlessAgyPrintCommandLine('node /tmp/script.js --print'), false);

  // Standalone CLI agy detection (prevents Orca env inheritance for CLI agy started from Orca shells)
  assert.equal(isStandaloneCliAgyArgv(['/Users/dev/.local/bin/agy', '--resume', 'abc']), true);
  assert.equal(isStandaloneCliAgyArgv(['/Users/dev/.local/bin/agy', 'acp', '--app-data-dir', '/tmp/orca']), false);
  assert.equal(isStandaloneCliAgyArgv(['node', '/tmp/script.js']), false);

  // Explicit headless opt-in ONLY honors PI_COMMS_AGY_HEADLESS_CONNECT=1 (never inherited launch/name vars!)
  assert.equal(isExplicitHeadlessOptIn({ PI_COMMS_AGY_HEADLESS_CONNECT: '1' }), true);
  assert.equal(isExplicitHeadlessOptIn({ PI_COMMS_AGY_LAUNCH_ID: 'inherited', PI_COMMS_AGY_NAME: 'inherited' }), false);

  // Real-process hook.ts check under headless mode (PI_COMMS_AGY_HEADLESS=1):
  // Even with autoConnect:true, inherited launch vars, AND a prompt resembling /pi-comms:comms-connect,
  // hook must return `{}` and create ZERO peer files!
  const caseDir = join(root, `hook-headless-${randomUUID().slice(0, 8)}`);
  const brokerDir = join(caseDir, 'broker');
  const stateDir = join(brokerDir, 'agy-state');
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  writeFileSync(join(stateDir, 'config.json'), JSON.stringify({ autoConnect: true, trustDefault: 'local' }));
  const convId = randomUUID();
  const hookEnv: NodeJS.ProcessEnv = {
    ...process.env,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_HEADLESS: '1',
    PI_COMMS_AGY_LAUNCH_ID: 'inherited-launch-id',
    PI_COMMS_AGY_NAME: 'inherited-name',
  };
  delete hookEnv.PI_COMMS_AGY_HEADLESS_CONNECT;

  for (const payload of [
    { hook_event_name: 'SessionStart', conversation_id: convId, cwd: repoRoot },
    {
      hook_event_name: 'PreInvocation',
      conversation_id: convId,
      invocation_num: 0,
      user_prompt: '/pi-comms:comms-connect',
      cwd: repoRoot,
    },
    {
      hook_event_name: 'PreInvocation',
      conversation_id: convId,
      invocation_num: 0,
      user_prompt: 'Rewrite this markdown document plainly.',
      cwd: repoRoot,
    },
  ]) {
    const res = spawnSync(process.execPath, [join(repoRoot, 'plugins/antigravity/dist/hook.js')], {
      input: JSON.stringify(payload),
      env: hookEnv,
      encoding: 'utf8',
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.trim(), '{}', `headless hook must stay silent for ${payload.hook_event_name}`);
  }

  const peersDir = join(stateDir, 'peers');
  const peerFiles = existsSync(peersDir) ? readdirSync(peersDir) : [];
  assert.equal(peerFiles.length, 0, 'headless hook must create zero peer files');
});
