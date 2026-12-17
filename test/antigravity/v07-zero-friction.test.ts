import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { AgyCommsAdapter } from '../../src/adapters/antigravity/adapter.ts';
import {
  buildApprovePeerPickerMenu,
  buildApproveRootMenu,
  buildRevokePickerMenu,
  extractAskQuestionAnswer,
  extractPiCommsMenuId,
  formatPeerListNotice,
  parseAskQuestionControlAction,
  parseExactMultiSelectLabels,
  resolveMenuSelection,
  type HumanPeerSummary,
} from '../../src/adapters/antigravity/commands.ts';
import { readLineageStore, recordSpawnLineage } from '../../src/adapters/antigravity/lineage.ts';
import { waitUntilConversationIdleResult } from '../../src/adapters/antigravity/ls.ts';
import { resolveTempRunDir } from '../../src/adapters/antigravity/paths.ts';
import { isAgyAutoConnectEnabled, isAgyExplicitlyDisconnected, writeAgyConfig } from '../../src/adapters/antigravity/store.ts';
import { buildWindowCliArgs, validateWindowManageInput } from '../../src/adapters/pi/agy-bridge.ts';
import { IntercomClient } from '../../src/transport/broker/client.ts';
import { PairApprovalStore } from '../../src/transport/broker/pair-approvals.ts';
import { connect } from '../../src/transport/start.ts';
import { pathToFileURL } from 'node:url';

const repoRoot = resolve(import.meta.dirname, '../..');
const brokerUrl = pathToFileURL(join(repoRoot, 'dist/transport/broker/broker.js'));
const root = mkdtempSync(join(tmpdir(), 'pc-v07-zf-'));

after(() => {
  rmSync(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 80 });
});

test('v0.7: POSIX resolveTempRunDir is immune to per-run TMPDIR drift (Orca sandbox split fix)', { skip: process.platform === 'win32' }, () => {
  const dirA = resolveTempRunDir(42424, { TMPDIR: '/tmp/oacp-501/run-AAA' }, 'darwin');
  const dirB = resolveTempRunDir(42424, { TMPDIR: '/tmp/oacp-501/run-BBB' }, 'darwin');
  assert.equal(dirA, dirB);
  assert.match(dirA, /^\/tmp\/pc-agy-\d+-42424$/);
});

test('v0.7: AGY global autoConnect survives fresh chats & A->B->A switch; deliberate /comms-disconnect overrides until reconnect', async (t) => {
  const brokerDir = join(root, `b-ac-${randomUUID().slice(0, 8)}`);
  const stateDir = join(brokerDir, 'agy-state');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const convA = randomUUID();
  const convB = randomUUID();
  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'Lead', runState: 'RUN_STATE_IDLE' }),
  });

  t.after(async () => {
    await adapter.stop().catch(() => {});
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
  });

  // Connect once in convA -> enables durable global autoConnect.
  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot });
  await adapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convA, cwd: repoRoot, explicitConnect: true });
  await adapter.receiveLiveCredentials({ conversationId: convA, lsAddress: '127.0.0.1:1', csrfToken: 'tok-a' });
  assert.equal(isAgyAutoConnectEnabled(stateDir), true);
  assert.equal(adapter.getStatus().enabled, true);

  // Switch to fresh convB -> auto-enabled immediately with zero /comms-connect!
  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convB, cwd: repoRoot });
  assert.equal(adapter.getStatus().conversationId, convB);
  assert.equal(adapter.getStatus().enabled, true);

  // Switch back B -> A -> succeeds cleanly with no E_CONVERSATION_FENCED lockout!
  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot });
  assert.equal(adapter.getStatus().conversationId, convA);
  assert.equal(adapter.getStatus().enabled, true);

  // Deliberate disconnect sets autoConnect=false and overrides saved per-chat enablement.
  const disc = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: convA,
    action: 'disconnect',
  });
  assert.equal(disc.ok, true);
  assert.equal(isAgyExplicitlyDisconnected(stateDir), true);
  assert.equal(adapter.getStatus().enabled, false);
  assert.equal(adapter.getStatus().connected, false);

  // Fresh adapter after relaunch stays disconnected until explicit /comms-connect.
  const convC = randomUUID();
  const adapter2 = new AgyCommsAdapter({ stateDir, brokerUrl, cwd: repoRoot });
  t.after(async () => {
    await adapter2.stop().catch(() => {});
  });
  await adapter2.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convC, cwd: repoRoot });
  assert.equal(adapter2.getStatus().enabled, false);
});

test('v0.7: bulk comma-separated approve (--mesh), local trust toggle, and revocation tombstone beating defaultAllow', async (t) => {
  const brokerDir = join(root, `b-mesh-${randomUUID().slice(0, 8)}`);
  const stateDir = join(brokerDir, 'agy-state');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const leadId = randomUUID();
  const aliceId = randomUUID();
  const bobId = randomUUID();
  const carolId = randomUUID();

  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'Lead', runState: 'RUN_STATE_IDLE' }),
  });
  const alice = new IntercomClient();
  const bob = new IntercomClient();
  const carol = new IntercomClient();

  t.after(async () => {
    await adapter.stop().catch(() => {});
    await Promise.all([alice, bob, carol].map((c) => c.disconnect().catch(() => {})));
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
  });

  const reg = (name: string) => ({
    name,
    runtime: 'pi' as const,
    cwd: repoRoot,
    model: 'test',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
    pairTableV3: true,
  });

  await connect(aliceId, reg('alice'), alice, brokerUrl);
  await connect(bobId, reg('bob'), bob, brokerUrl);
  await connect(carolId, reg('carol'), carol, brokerUrl);
  await alice.listPairs();
  await bob.listPairs();
  await carol.listPairs();

  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: leadId, cwd: repoRoot });
  await adapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: leadId, cwd: repoRoot, explicitConnect: true });
  await adapter.receiveLiveCredentials({ conversationId: leadId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-lead' });

  // Bulk approve alice, bob with --mesh -> lead<->alice, lead<->bob, AND alice<->bob all approved!
  const bulk = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadId,
    action: 'approve',
    target: 'alice',
    targets: ['alice', 'bob'],
    mesh: true,
    context: 'Crew mesh',
  });
  assert.equal(bulk.ok, true, bulk.notice);
  assert.ok(adapter.getStatus().approvedPeers.includes(aliceId));
  assert.ok(adapter.getStatus().approvedPeers.includes(bobId));
  const alicePairs = await alice.listPairs();
  assert.equal(alicePairs.find((p) => p.peer === bobId)?.mode, 'remembered', 'mesh linked alice <-> bob');

  // Revoke bob, then enable local trust -> carol becomes allowed, bob stays HARD-BLOCKED!
  const rev = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadId,
    action: 'revoke',
    target: 'bob',
    targets: ['bob'],
  });
  assert.equal(rev.ok, true);

  const trustOn = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadId,
    action: 'trust',
    trustMode: 'local',
  });
  assert.equal(trustOn.ok, true);
  assert.equal(adapter.getStatus().defaultAllow, true);

  const sendCarol = await adapter.toolMessage({ to: carolId, subject: 'Local trust', text: 'Allowed by defaultAllow' });
  assert.equal(sendCarol.ok, true, sendCarol.text);

  const sendBob = await adapter.toolMessage({ to: bobId, subject: 'Revoked', text: 'Must remain blocked' });
  assert.equal(sendBob.ok, false);
  assert.equal(sendBob.error?.code, 'CONTACT_NOT_APPROVED');
});

test('v0.7: typed LS auth/transport error is detected cleanly instead of silent busy stall', async (t) => {
  const server = http.createServer((_req, res) => {
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: 'invalid csrf' }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as { port: number }).port;
  t.after(() => new Promise<void>((r) => server.close(() => r())));

  const res = await waitUntilConversationIdleResult(
    { conversationId: randomUUID(), lsAddress: `127.0.0.1:${port}`, csrfToken: 'stale-token' },
    () => false,
    1000,
  );
  assert.equal(res, 'auth_or_transport_error');
});

test('v0.7 review fixes: trustRevision persists across restart & legacy lineage revokedParents import as 0', () => {
  const dir = join(root, `pair-mig-${randomUUID().slice(0, 8)}`);
  const agyState = join(dir, 'agy-state');
  mkdirSync(agyState, { recursive: true, mode: 0o700 });
  const parentId = randomUUID();
  const childId = randomUUID();
  const otherId = randomUUID();

  // Seed legacy v0.6 lineage.json with a revoked parent mark before v3 pair-approvals exists.
  writeFileSync(
    join(agyState, 'lineage.json'),
    JSON.stringify({
      formatVersion: 1,
      nodes: {
        [childId]: {
          sessionId: childId,
          parentId,
          runtime: 'agy',
          revokedParents: [parentId],
          updatedAt: new Date().toISOString(),
        },
      },
    }),
  );

  const store1 = new PairApprovalStore(dir);
  assert.equal(store1.state(undefined, parentId, childId).revoked, true, 'legacy revokedParents imported as 0');
  store1.setDefaultAllow(true);
  const revAfterToggle = store1.currentRevision;
  assert.ok(revAfterToggle >= 2);
  assert.equal(store1.state(undefined, parentId, childId).mode, 'none', 'imported 0 beats defaultAllow');
  assert.equal(store1.state(undefined, parentId, otherId).mode, 'remembered', 'unrelated pair allowed under defaultAllow');

  // Reload from disk -> trustRevision is preserved and never drops back to 0.
  const store2 = new PairApprovalStore(dir);
  assert.equal(store2.defaultAllow, true);
  assert.equal(store2.currentRevision, revAfterToggle, 'trustRevision survives restart');
  assert.equal(store2.state(undefined, parentId, childId).mode, 'none');

  // Explicit human re-approval flips 0 -> 1 and survives reload without being overwritten by lineage.json.
  store2.decide(undefined, parentId, childId, 'remembered', 'Re-approved', { explicit: true });
  const store3 = new PairApprovalStore(dir);
  assert.equal(store3.state(undefined, parentId, childId).mode, 'remembered', 're-approved 1 survives restart');
});

test('v0.7 review fixes: rejected pair_decide_many (PEER_OUTDATED) commits nothing; session_left ends live ask while preserving durable 1', async (t) => {
  const brokerDir = join(root, `b-rev-${randomUUID().slice(0, 8)}`);
  const stateDir = join(brokerDir, 'agy-state');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const leadId = randomUUID();
  const modernId = randomUUID();
  const legacyId = randomUUID();

  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'Lead', runState: 'RUN_STATE_IDLE' }),
  });
  const modern = new IntercomClient();
  const legacy = new IntercomClient();

  t.after(async () => {
    await adapter.stop().catch(() => {});
    await Promise.all([modern, legacy].map((c) => c.disconnect().catch(() => {})));
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
  });

  await connect(
    modernId,
    {
      name: 'modern',
      runtime: 'pi',
      cwd: repoRoot,
      model: 'test',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
      pairTableV3: true,
    },
    modern,
    brokerUrl,
  );
  await connect(
    legacyId,
    {
      name: 'legacy',
      runtime: 'pi',
      cwd: repoRoot,
      model: 'test',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: false,
    },
    legacy,
    brokerUrl,
  );

  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: leadId, cwd: repoRoot });
  await adapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: leadId, cwd: repoRoot, explicitConnect: true });
  await adapter.receiveLiveCredentials({ conversationId: leadId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-lead' });

  // Bulk approve containing an outdated peer must fail with PEER_OUTDATED and commit NOTHING (not even modernId).
  const badBulk = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadId,
    action: 'approve',
    target: modernId,
    targets: [modernId, legacyId],
  });
  assert.equal(badBulk.ok, false);
  assert.equal(badBulk.errorCode, 'PEER_OUTDATED');
  const pairsAfterFail = await modern.listPairs();
  assert.equal(pairsAfterFail.find((p) => p.peer === leadId), undefined, 'failed batch must not commit any pairs');

  // Approve modern peer, start a live comms_ask, then disconnect modern -> ask ends promptly while 1 approval stays intact.
  const okApprove = await adapter.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: leadId,
    action: 'approve',
    target: modernId,
  });
  assert.equal(okApprove.ok, true);

  const askPromise = adapter.toolAsk({
    requests: [{ to: modernId, subject: 'Live check', text: 'Are you there?' }],
    timeoutSeconds: 15,
  });
  await new Promise((r) => setTimeout(r, 150));
  await modern.disconnect();
  const askRes = await askPromise;
  assert.equal(askRes.ok, true);
  assert.match(askRes.text, /disconnected|unavailable/i, 'session_left must end live ask promptly');
  assert.ok(adapter.getStatus().approvedPeers.includes(modernId), 'durable 1 approval stays intact after peer leaves');
});

test('v0.7 review fixes: AGY disconnect isolates other running window, rejects late creds, and /clear carries over while A->B->A does not', async (t) => {
  const brokerDir = join(root, `b-iso-${randomUUID().slice(0, 8)}`);
  const stateDir = join(brokerDir, 'agy-state');
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const convA = randomUUID();
  const convB = randomUUID();
  const convCleared = randomUUID();
  const childId = randomUUID();
  const peerId = randomUUID();

  const adapterA = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'LeadA', runState: 'RUN_STATE_IDLE' }),
  });
  const adapterB = new AgyCommsAdapter({
    stateDir,
    brokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'CrewB', runState: 'RUN_STATE_IDLE' }),
  });

  t.after(async () => {
    await Promise.all([adapterA.stop().catch(() => {}), adapterB.stop().catch(() => {})]);
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
  });

  // Connect both A and B.
  await adapterA.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot });
  await adapterA.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convA, cwd: repoRoot, explicitConnect: true });
  await adapterA.receiveLiveCredentials({ conversationId: convA, lsAddress: '127.0.0.1:1', csrfToken: 'tok-a' });

  await adapterB.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convB, cwd: repoRoot });
  await adapterB.receiveLiveCredentials({ conversationId: convB, lsAddress: '127.0.0.1:1', csrfToken: 'tok-b' });

  // Late credentials from convA must be rejected when adapterB is bound to convB.
  await assert.rejects(
    () => adapterB.receiveLiveCredentials({ conversationId: convA, lsAddress: '127.0.0.1:1', csrfToken: 'tok-stale' }),
    /E_CONVERSATION_MISMATCH/,
  );

  // Give convA a child window and an approved peer, then /clear to brand-new convCleared.
  await recordSpawnLineage(stateDir, { sessionId: childId, parentId: convA, runtime: 'agy', name: 'child-1' });
  const appRes = await adapterA.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: convA,
    action: 'approve',
    target: peerId,
  });
  assert.equal(appRes.ok, true);

  await adapterA.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convCleared, cwd: repoRoot });
  // Wait for reconnect + carry-over flush on convCleared.
  const deadline = Date.now() + 4000;
  while (Date.now() < deadline && !adapterA.getStatus().approvedPeers.includes(peerId)) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(adapterA.getStatus().approvedPeers.includes(peerId), '/clear carries over pair approval');
  assert.equal(readLineageStore(stateDir).nodes[childId]?.parentId, convCleared, '/clear carries over child lineage');

  // Switching to EXISTING convA (A -> B -> A style) must NOT steal convCleared's child back.
  await adapterA.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot });
  assert.equal(readLineageStore(stateDir).nodes[childId]?.parentId, convCleared, 'existing-chat switch must not transfer children');

  // Disconnecting adapterA disables convA + global autoConnect without breaking already-running adapterB!
  const disc = await adapterA.handleHumanControl({
    kind: 'control_request',
    requestId: randomUUID(),
    conversationId: convA,
    action: 'disconnect',
  });
  assert.equal(disc.ok, true);
  assert.equal(adapterA.getStatus().enabled, false);
  assert.equal(adapterB.getStatus().enabled, true, 'already-running window B stays enabled after A disconnects');
  const bPeers = await adapterB.toolPeers();
  assert.equal(bPeers.ok, true, 'already-running window B keeps working after A disconnects');
});

test('v0.7 review fixes: agy-bridge supports bulk wake targets and stop orphans', () => {
  validateWindowManageInput({ action: 'wake', targets: ['alpha', 'beta'] });
  const wakeArgs = buildWindowCliArgs({ action: 'wake', targets: ['alpha', 'beta'] }, '/tmp');
  assert.ok(wakeArgs.includes('--target=alpha'));
  assert.ok(wakeArgs.includes('--target=beta'));
  assert.equal(wakeArgs.includes('--target=undefined'), false);

  validateWindowManageInput({ action: 'stop', orphans: true });
  const stopArgs = buildWindowCliArgs({ action: 'stop', orphans: true }, '/tmp');
  assert.ok(stopArgs.includes('--orphans'));
  assert.equal(stopArgs.includes('--target=undefined'), false);
});

test('v0.7 ask_question verifier: parses all 4 flows (connect, single/bulk approve + local trust, revoke, disconnect) and ignores decline/unrelated questions', () => {
  const u1 = randomUUID();
  const u2 = randomUUID();
  const u3 = randomUUID();

  // Extract A1 from real Antigravity transcript step format
  assert.equal(
    extractAskQuestionAnswer('Created At: 2026-12-17\nCompleted At: 2026-12-17\nDuration: 3s\nA1: (Recommended) Allow all 2 peers permanently (until revoked)'),
    '(Recommended) Allow all 2 peers permanently (until revoked)',
  );

  // Unrelated /grill-me question must never match
  assert.equal(parseAskQuestionControlAction('Which database should we pick?', '(Recommended) Allow permanently'), null);

  // Connect / Not now
  assert.deepEqual(
    parseAskQuestionControlAction('Connect Antigravity to pi-comms?', '(Recommended) Connect permanently (auto-connect across restarts & new chats)'),
    { kind: 'connect' },
  );
  assert.equal(parseAskQuestionControlAction('Connect Antigravity to pi-comms?', 'Not now'), null);

  // Bulk approve (3 UUIDs in 1 card!) + Local trust option + Decline
  assert.deepEqual(
    parseAskQuestionControlAction(
      `Approve permanent pi-comms contact with 3 peers: alice (${u1}), bob (${u2}), carol (${u3})?`,
      '(Recommended) Allow all 3 peers permanently (until revoked)',
    ),
    { kind: 'approve', targets: [u1, u2, u3] },
  );
  assert.deepEqual(
    parseAskQuestionControlAction(
      `Approve permanent pi-comms contact with alice (${u1})?`,
      'Allow all local sessions (local trust)',
    ),
    { kind: 'trust', mode: 'local' },
  );
  assert.equal(
    parseAskQuestionControlAction(`Approve permanent pi-comms contact with alice (${u1})?`, 'Decline'),
    null,
  );

  // Plain-English revoke, trust toggle, disconnect
  assert.deepEqual(
    parseAskQuestionControlAction(`Revoke permanent pi-comms contact with alice (${u1}), bob (${u2})?`, '(Recommended) Revoke permanently (both directions)'),
    { kind: 'revoke', targets: [u1, u2] },
  );
  assert.deepEqual(
    parseAskQuestionControlAction('Change pi-comms local trust policy?', 'Use per-pair approval (ask once per pair)'),
    { kind: 'trust', mode: 'pair' },
  );
  assert.deepEqual(
    parseAskQuestionControlAction('Disconnect Antigravity from pi-comms?', '(Recommended) Disconnect and disable auto-connect'),
    { kind: 'disconnect' },
  );
  assert.equal(
    parseAskQuestionControlAction('Disconnect Antigravity from pi-comms?', 'Keep connected'),
    null,
  );
});

test('v0.7 ask_question E2E: real mcp.js + hook.js PostToolUse & PreInvocation fallback perform bulk approve, draft auto-dispatch, and step dedup', async (t) => {
  const brokerDir = join(root, `b-askq-${randomUUID().slice(0, 8)}`);
  const runDir = join('/tmp', `pc-askq-${randomUUID().slice(0, 8)}`);
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const transcriptPath = join(root, `transcript-${randomUUID().slice(0, 8)}.jsonl`);

  const mcpJs = join(repoRoot, 'plugins/antigravity/dist/mcp.js');
  const hookJs = join(repoRoot, 'plugins/antigravity/dist/hook.js');
  const parentPid = '49123';
  const baseEnv = {
    ...process.env,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_RUN_DIR: runDir,
    PI_COMMS_AGY_PARENT_PID: parentPid,
  };

  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const convId = randomUUID();
  const aliceId = randomUUID();
  const bobId = randomUUID();
  const alice = new IntercomClient();
  const bob = new IntercomClient();
  const receivedByAlice: string[] = [];
  alice.on('message', (_from, wire) => {
    receivedByAlice.push(wire.content.text ?? '');
  });

  const mcpProc = spawn(process.execPath, [mcpJs], {
    cwd: repoRoot,
    env: baseEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let rpcId = 0;
  let buf = '';
  const pending = new Map<number, (v: any) => void>();
  mcpProc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const fn = pending.get(msg.id)!;
          pending.delete(msg.id);
          fn(msg);
        }
      } catch {}
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++rpcId;
      const timer = setTimeout(() => rej(new Error(`RPC timeout: ${method}`)), 10000);
      pending.set(id, (msg) => { clearTimeout(timer); res(msg); });
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await rpc('tools/call', { name, arguments: args })).result;
  const runHook = (payload: Record<string, unknown>) =>
    JSON.parse(
      execFileSync(process.execPath, [hookJs], {
        cwd: repoRoot,
        input: JSON.stringify(payload),
        env: baseEnv,
        encoding: 'utf8',
      }).trim() || '{}',
    );

  t.after(async () => {
    if (mcpProc.exitCode === null) {
      const exited = new Promise<void>((r) => mcpProc.once('exit', () => r()));
      mcpProc.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2000))]);
    }
    await Promise.all([alice, bob].map((c) => c.disconnect().catch(() => {})));
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
    rmSync(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1' } });
  const reg = (name: string) => ({
    name,
    runtime: 'pi' as const,
    cwd: repoRoot,
    model: 'test',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
    pairTableV3: true,
  });
  await connect(aliceId, reg('alice'), alice, brokerUrl);
  await connect(bobId, reg('bob'), bob, brokerUrl);

  // 1. Explicitly disconnected state -> OPT_IN_REQUIRED recommends ask_question Connect
  writeAgyConfig(join(brokerDir, 'agy-state'), false);
  runHook({ hookEventName: 'SessionStart', conversationId: convId, cwd: repoRoot });
  const deadline1 = Date.now() + 3000;
  while (Date.now() < deadline1 && (await callTool('comms_status')).structuredContent.data.conversationId !== convId) {
    await new Promise((r) => setTimeout(r, 40));
  }
  const optBlocked = await callTool('comms_peers', {});
  assert.equal(optBlocked.structuredContent.error.code, 'OPT_IN_REQUIRED');
  assert.match(optBlocked.structuredContent.error.nextAction, /ask_question/);

  // 2. Host writes completed ask_question(Connect) step -> PostToolUse enables autoConnect & returns bootstrapCmd!
  const connectQ = 'Connect Antigravity to pi-comms?';
  const connectA = '(Recommended) Connect permanently (auto-connect across restarts & new chats)';
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify([{ question: connectQ, options: [connectA, 'Not now'] }]) } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', content: `Created At: t\nCompleted At: t\nA1: ${connectA}` }),
    ].join('\n') + '\n',
  );
  const postConnect = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    cwd: repoRoot,
    stepIdx: 2,
    transcriptPath,
    toolCall: { id: 'tc-connect', name: 'ask_question', args: { questions: [{ question: connectQ }] } },
  });
  assert.match(postConnect.overwriteResult ?? '', /Connected Antigravity to pi-comms permanently|bootstrap\.mjs/);
  const deadline2 = Date.now() + 4000;
  while (Date.now() < deadline2 && !(await callTool('comms_status')).structuredContent.data.connected) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal((await callTool('comms_status')).structuredContent.data.connected, true);

  // 3. comms_ask to 2 unapproved peers returns ONE bulk approvalPrompt containing BOTH UUIDs!
  const askRes = await callTool('comms_ask', {
    requests: [
      { to: aliceId, subject: 'Check A', text: 'Question A' },
      { to: bobId, subject: 'Check B', text: 'Question B' },
    ],
    timeoutSeconds: 2,
  });
  const bulkPrompt = askRes.structuredContent.data.approvalPrompt;
  assert.ok(bulkPrompt, 'comms_ask must emit a single bulk approvalPrompt');
  assert.equal(bulkPrompt.peers.length, 2);
  assert.ok(bulkPrompt.question.includes(aliceId) && bulkPrompt.question.includes(bobId));

  // Also queue a retained comms_message draft to alice so bulk approval auto-dispatches it!
  const msgBlocked = await callTool('comms_message', { to: aliceId, subject: 'Draft', text: 'AUTO_DISPATCH_VIA_ASK_Q' });
  assert.equal(msgBlocked.structuredContent.error.code, 'CONTACT_NOT_APPROVED');

  // 4. Simulate PreInvocation fallback (transcript flushed after PostToolUse): approves BOTH alice & bob AND dispatches draft!
  const bulkAns = bulkPrompt.options[0];
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify([{ question: bulkPrompt.question, options: bulkPrompt.options }]) } }] }),
      JSON.stringify({ step_index: 4, type: 'GENERIC', status: 'DONE', content: `Created At: t\nCompleted At: t\nA1: ${bulkAns}` }),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  const preApprove = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    cwd: repoRoot,
    invocationNum: 1,
    initialNumSteps: 5,
    transcriptPath,
  });
  const injectedNotice = preApprove.injectSteps?.map((s: any) => s.systemMessage?.systemMessage).join('\n') ?? '';
  assert.match(injectedNotice, /Approved permanently/);
  assert.match(injectedNotice, /Pending message dispatched/);
  const statusAfterBulk = (await callTool('comms_status')).structuredContent.data;
  assert.ok(statusAfterBulk.approvedPeers.includes(aliceId) && statusAfterBulk.approvedPeers.includes(bobId));

  const deadlineMsg = Date.now() + 3000;
  while (Date.now() < deadlineMsg && !receivedByAlice.some((t) => t.includes('AUTO_DISPATCH_VIA_ASK_Q'))) {
    await new Promise((r) => setTimeout(r, 40));
  }
  assert.ok(receivedByAlice.some((t) => t.includes('AUTO_DISPATCH_VIA_ASK_Q')), 'retained draft dispatched on ask_question approval');

  // 5. Revoke alice via ask_question (PostToolUse), then replay step 4 -> dedup guarantees step 4 NEVER re-approves alice!
  const revQ = `Revoke permanent pi-comms contact with alice (${aliceId})?`;
  const revA = '(Recommended) Revoke permanently (both directions)';
  writeFileSync(
    transcriptPath,
    [
      JSON.stringify({ step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify([{ question: revQ, options: [revA, 'Cancel'] }]) } }] }),
      JSON.stringify({ step_index: 6, type: 'GENERIC', status: 'DONE', content: `Created At: t\nCompleted At: t\nA1: ${revA}` }),
    ].join('\n') + '\n',
    { flag: 'a' },
  );
  const postRev = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    cwd: repoRoot,
    stepIdx: 6,
    transcriptPath,
    toolCall: { id: 'tc-rev', name: 'ask_question', args: { questions: [{ question: revQ }] } },
  });
  assert.match(postRev.overwriteResult ?? '', /Revoked contact/);
  assert.equal((await callTool('comms_status')).structuredContent.data.approvedPeers.includes(aliceId), false);

  // Replay old step 4 -> must be deduplicated and NOT re-approve alice!
  const replayRes = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    cwd: repoRoot,
    invocationNum: 2,
    initialNumSteps: 5,
    transcriptPath,
  });
  const replayNotice = replayRes.injectSteps?.map((s: any) => s.systemMessage?.systemMessage).join('\n') ?? '';
  assert.equal(replayNotice.includes('Approved permanently'), false, 'deduped step must not re-run approval');
  assert.equal((await callTool('comms_status')).structuredContent.data.approvedPeers.includes(aliceId), false);
});

test('v0.7.1 zero-connect AGY: fresh session auto-connects and silently receives live LS creds on SessionStart with zero /comms-connect or bootstrap.mjs', async (t) => {
  const brokerDir = join(root, `b-zc-${randomUUID().slice(0, 8)}`);
  const runDir = join('/tmp', `pc-zc-${randomUUID().slice(0, 8)}`);
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });

  // Local stub LS server so mcp.js's getConversationMetadata succeeds immediately on silent cred push.
  const lsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'CASCADE_RUN_STATUS_IDLE', summary: 'ZeroConnectChat' }));
  });
  await new Promise<void>((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${(lsServer.address() as { port: number }).port}`;

  const mcpJs = join(repoRoot, 'plugins/antigravity/dist/mcp.js');
  const hookJs = join(repoRoot, 'plugins/antigravity/dist/hook.js');
  const baseEnv = {
    ...process.env,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_RUN_DIR: runDir,
    PI_COMMS_AGY_PARENT_PID: '49777',
  };

  const mcpProc = spawn(process.execPath, [mcpJs], {
    cwd: repoRoot,
    env: baseEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let rpcId = 0;
  let buf = '';
  const pending = new Map<number, (v: any) => void>();
  mcpProc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const fn = pending.get(msg.id)!;
          pending.delete(msg.id);
          fn(msg);
        }
      } catch {}
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++rpcId;
      const timer = setTimeout(() => rej(new Error(`RPC timeout: ${method}`)), 10000);
      pending.set(id, (msg) => { clearTimeout(timer); res(msg); });
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await rpc('tools/call', { name, arguments: args })).result;

  t.after(async () => {
    if (mcpProc.exitCode === null) {
      const exited = new Promise<void>((r) => mcpProc.once('exit', () => r()));
      mcpProc.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2000))]);
    }
    await new Promise<void>((r) => lsServer.close(() => r()));
    rmSync(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1' } });
  const convId = randomUUID();
  assert.equal(isAgyAutoConnectEnabled(join(brokerDir, 'agy-state')), true, 'autoConnect defaults to true');

  // Fire SessionStart with ANTIGRAVITY_LS_ADDRESS in hook env (exact agy 1.5.32 behavior) — NO /comms-connect!
  execFileSync(process.execPath, [hookJs], {
    cwd: repoRoot,
    input: JSON.stringify({ hookEventName: 'SessionStart', conversationId: convId, cwd: repoRoot }),
    env: {
      ...baseEnv,
      ANTIGRAVITY_CONVERSATION_ID: convId,
      ANTIGRAVITY_LS_ADDRESS: lsAddr,
      ANTIGRAVITY_CSRF_TOKEN: 'tok-zero-connect',
    },
    encoding: 'utf8',
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const st = (await callTool('comms_status')).structuredContent.data;
    if (st.connected && st.hasLiveCreds && st.enabled) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  const st = (await callTool('comms_status')).structuredContent.data;
  assert.equal(st.enabled, true);
  assert.equal(st.connected, true);
  assert.equal(st.hasLiveCreds, true);

  // Follow-up PreInvocation must inject ZERO bootstrap.mjs commands!
  const preOut = JSON.parse(
    execFileSync(process.execPath, [hookJs], {
      cwd: repoRoot,
      input: JSON.stringify({ hookEventName: 'PreInvocation', conversationId: convId, invocationNum: 0, lastUserInput: 'hello', cwd: repoRoot }),
      env: {
        ...baseEnv,
        ANTIGRAVITY_CONVERSATION_ID: convId,
        ANTIGRAVITY_LS_ADDRESS: lsAddr,
        ANTIGRAVITY_CSRF_TOKEN: 'tok-zero-connect',
      },
      encoding: 'utf8',
    }).trim() || '{}',
  );
  assert.equal(preOut.injectSteps, undefined, 'zero bootstrap.mjs injection when live creds already attached silently');
});

test('v0.7.2 menu parser & ad-hoc safety: exact multi-select labels with commas, no silent UUID fallback, no stray mesh', () => {
  const u1 = randomUUID();
  const u2 = randomUUID();
  const u3 = randomUUID();

  // Exact multi-select partition handles options that themselves contain ", "
  const opts = [
    'Update A (e.g., foo, bar) · Pi',
    'Comms Connect Setup · Antigravity · pi-comms · #1111',
    'Comms Connect Setup · Antigravity · orca · #2222',
  ];
  assert.deepEqual(
    parseExactMultiSelectLabels(`${opts[0]}, ${opts[2]}`, opts, true),
    [opts[0], opts[2]],
  );
  assert.equal(parseExactMultiSelectLabels('Custom free text from Other', opts, true), null);
  assert.equal(parseExactMultiSelectLabels(`${opts[0]}, ${opts[1]}`, opts, false), null);

  // Ad-hoc parser must NEVER fall back to all UUIDs in question on a subset answer,
  // must NEVER infer mesh from stray question prose, and must ignore hook-owned menu IDs.
  assert.equal(
    parseAskQuestionControlAction(
      `Approve permanent pi-comms contact with alice (${u1}), bob (${u2})?`,
      'Allow alice only',
    ),
    null,
  );
  assert.deepEqual(
    parseAskQuestionControlAction(
      `Approve permanent pi-comms contact with service mesh worker (${u1})?`,
      '(Recommended) Allow permanently',
    ),
    { kind: 'approve', targets: [u1] },
  );
  assert.equal(
    parseAskQuestionControlAction(
      `Approve pi-comms peers (${u1})? [pi-comms:#deadbeef]`,
      '(Recommended) Allow permanently',
    ),
    null,
  );

  // Compact formatPeerListNotice collapses >3 unnamed peers and omits stale --session hints
  const manyPeers: HumanPeerSummary[] = [
    { id: u1, name: 'alice', presence: 'online', approved: false, runtime: 'pi', cwd: '/work/pi-comms' },
    ...Array.from({ length: 5 }, (_, i) => {
      const id = `00000000-0000-4000-8000-00000000000${i + 1}`;
      return { id, name: id, presence: 'online' as const, approved: false, runtime: 'pi' as const };
    }),
  ];
  const compact = formatPeerListNotice(manyPeers, 'approve', u3, 'Lead');
  assert.match(compact, /1 named, 5 unnamed/);
  assert.match(compact, /\+ 5 unnamed sessions/);
  assert.equal(compact.includes('--session'), false);

  // Duplicate names get disambiguators in peer picker menu
  const dupA = 'aaaa1111-1111-4111-8111-111111111111';
  const dupB = 'bbbb2222-2222-4222-8222-222222222222';
  const picker = buildApprovePeerPickerMenu(
    'cafebabe',
    u3,
    [
      { id: dupA, name: 'Comms Connect Setup', presence: 'online', approved: false, runtime: 'agy', cwd: '/work/pi-comms' },
      { id: dupB, name: 'Comms Connect Setup', presence: 'online', approved: false, runtime: 'agy', cwd: '/work/orca' },
      { id: u2, name: u2, presence: 'online', approved: false, runtime: 'pi' },
    ],
    false,
    'named',
    0,
  );
  assert.ok(picker);
  assert.equal(picker.isMultiSelect, true);
  assert.equal(picker.options.length, 3); // 2 named + "Show 1 unnamed session…"
  assert.match(picker.options[0]!.label, /#aaaa/);
  assert.match(picker.options[1]!.label, /#bbbb/);
  assert.match(picker.options[2]!.label, /Show 1 unnamed session/);
  assert.deepEqual(
    resolveMenuSelection(picker, `${picker.options[0]!.label}`),
    { status: 'resolved', actions: [{ kind: 'approve_peers', peerIds: [dupA] }] },
  );
  assert.deepEqual(resolveMenuSelection(picker, 'Some arbitrary Other text'), { status: 'invalid' });

  // Root menu snapshots only non-revoked online peers in "Approve all"
  const rootMenu = buildApproveRootMenu(
    '1234abcd',
    u3,
    [
      { id: dupA, name: 'alice', presence: 'online', approved: false, revoked: false },
      { id: dupB, name: 'blocked', presence: 'online', approved: false, revoked: true },
    ],
    false,
  );
  assert.ok(rootMenu);
  const approveAllOpt = rootMenu.options.find((o) => o.action.kind === 'approve_peers');
  assert.deepEqual(approveAllOpt?.action, { kind: 'approve_peers', peerIds: [dupA] });

  // Revoke menu includes offline approved peers
  const revokeMenu = buildRevokePickerMenu(
    'abcd1234',
    u3,
    [
      { id: dupA, name: 'online-peer', presence: 'online', approved: true, runtime: 'pi' },
      { id: dupB, name: 'offline-peer', presence: 'offline', approved: true, runtime: 'agy' },
    ],
    false,
    0,
  );
  assert.ok(revokeMenu);
  assert.equal(revokeMenu.isMultiSelect, true);
  assert.ok(revokeMenu.options.some((o) => o.label.includes('offline-peer') && o.label.includes('offline')));
});

test('v0.7.2 hook-owned menus E2E: Card 1 -> Card 2 exact multi-select, duplicate disambiguation, non-revoked all, offline revoke, and explicit error on unmapped answer', async (t) => {
  const brokerDir = join(root, `b-menu-${randomUUID().slice(0, 8)}`);
  const runDir = join('/tmp', `pc-menu-${randomUUID().slice(0, 8)}`);
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const transcriptPath = join(root, `menu-transcript-${randomUUID().slice(0, 8)}.jsonl`);

  const mcpJs = join(repoRoot, 'plugins/antigravity/dist/mcp.js');
  const hookJs = join(repoRoot, 'plugins/antigravity/dist/hook.js');
  const baseEnv = {
    ...process.env,
    PI_COMMS_BROKER_DIR: brokerDir,
    PI_COMMS_AGY_RUN_DIR: runDir,
    PI_COMMS_AGY_PARENT_PID: '49888',
  };

  const prevBroker = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = brokerDir;

  const convId = randomUUID();
  const dup1Id = '1111aaaa-1111-4111-8111-111111111111';
  const dup2Id = '2222bbbb-2222-4222-8222-222222222222';
  const piPeerId = randomUUID();
  const revokedPeerId = randomUUID();
  const unnamedPeerId = randomUUID();
  const offlineApprovedId = randomUUID();

  const lsServer = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ status: 'CASCADE_RUN_STATUS_IDLE', summary: 'MenuLead' }));
  });
  await new Promise<void>((r) => lsServer.listen(0, '127.0.0.1', r));
  const lsAddr = `127.0.0.1:${(lsServer.address() as { port: number }).port}`;

  const dup1Client = new IntercomClient();
  const dup2Client = new IntercomClient();
  const piClient = new IntercomClient();
  const revokedClient = new IntercomClient();
  const unnamedClient = new IntercomClient();
  const offlineClient = new IntercomClient();

  const mcpProc = spawn(process.execPath, [mcpJs], {
    cwd: repoRoot,
    env: baseEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  let rpcId = 0;
  let buf = '';
  const pending = new Map<number, (v: any) => void>();
  mcpProc.stdout.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number' && pending.has(msg.id)) {
          const fn = pending.get(msg.id)!;
          pending.delete(msg.id);
          fn(msg);
        }
      } catch {}
    }
  });
  const rpc = (method: string, params: Record<string, unknown> = {}) =>
    new Promise<any>((res, rej) => {
      const id = ++rpcId;
      const timer = setTimeout(() => rej(new Error(`RPC timeout: ${method}`)), 10000);
      pending.set(id, (msg) => { clearTimeout(timer); res(msg); });
      mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  const callTool = async (name: string, args: Record<string, unknown> = {}) =>
    (await rpc('tools/call', { name, arguments: args })).result;

  const hookEnv = {
    ...baseEnv,
    ANTIGRAVITY_CONVERSATION_ID: convId,
    ANTIGRAVITY_LS_ADDRESS: lsAddr,
    ANTIGRAVITY_CSRF_TOKEN: 'tok-menu',
  };
  const runHook = (payload: Record<string, unknown>) =>
    JSON.parse(
      execFileSync(process.execPath, [hookJs], {
        cwd: repoRoot,
        input: JSON.stringify(payload),
        env: hookEnv,
        encoding: 'utf8',
      }).trim() || '{}',
    );

  t.after(async () => {
    if (prevBroker === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBroker;
    await Promise.all([
      dup1Client.disconnect().catch(() => undefined),
      dup2Client.disconnect().catch(() => undefined),
      piClient.disconnect().catch(() => undefined),
      revokedClient.disconnect().catch(() => undefined),
      unnamedClient.disconnect().catch(() => undefined),
      offlineClient.disconnect().catch(() => undefined),
    ]);
    if (mcpProc.exitCode === null) {
      const exited = new Promise<void>((r) => mcpProc.once('exit', () => r()));
      mcpProc.kill('SIGTERM');
      await Promise.race([exited, new Promise<void>((r) => setTimeout(r, 2000))]);
    }
    await new Promise<void>((r) => lsServer.close(() => r()));
    rmSync(runDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 50 });
  });

  const makeReg = (name: string | undefined, runtime: 'pi' | 'agy', cwd: string) => ({
    ...(name ? { name } : {}),
    runtime,
    cwd,
    model: runtime === 'agy' ? 'antigravity' : 'test',
    pid: process.pid,
    startedAt: Date.now(),
    lastActivity: Date.now(),
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
    pairTableV3: true,
  });
  await connect(dup1Id, makeReg('Comms Connect Setup', 'agy', '/work/pi-comms'), dup1Client, brokerUrl);
  await connect(dup2Id, makeReg('Comms Connect Setup', 'agy', '/work/orca'), dup2Client, brokerUrl);
  await connect(piPeerId, makeReg('astra-help-1', 'pi', '/work/pi-comms'), piClient, brokerUrl);
  await connect(revokedPeerId, makeReg('revoked-peer', 'pi', '/work/pi-comms'), revokedClient, brokerUrl);
  await connect(unnamedPeerId, makeReg(undefined, 'pi', '/work/pi-comms'), unnamedClient, brokerUrl);
  await connect(offlineApprovedId, makeReg('offline-approved', 'pi', '/work/pi-comms'), offlineClient, brokerUrl);

  await rpc('initialize', { protocolVersion: '2025-11-25', clientInfo: { name: 'test', version: '1' } });
  runHook({ hookEventName: 'SessionStart', conversationId: convId, cwd: repoRoot });
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const st = (await callTool('comms_status')).structuredContent.data;
    if (st.connected && st.hasLiveCreds) break;
    await new Promise((r) => setTimeout(r, 50));
  }

  // Seed: explicitly revoke `revoked-peer`, approve `offline-approved`, then disconnect `offline-approved`!
  runHook({ hookEventName: 'PreInvocation', conversationId: convId, invocationNum: 0, lastUserInput: `/pi-comms:comms-revoke ${revokedPeerId}`, cwd: repoRoot });
  runHook({ hookEventName: 'PreInvocation', conversationId: convId, invocationNum: 0, lastUserInput: `/pi-comms:comms-approve ${offlineApprovedId}`, cwd: repoRoot });
  await offlineClient.disconnect();
  await new Promise((r) => setTimeout(r, 100));

  const transcriptLines: string[] = [];
  const writeStep = (step: Record<string, unknown>) => {
    transcriptLines.push(JSON.stringify(step));
    writeFileSync(transcriptPath, transcriptLines.join('\n') + '\n');
  };

  // 1. `/pi-comms:comms-approve --help` stays instant 0-LLM-call
  writeStep({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '/pi-comms:comms-approve --help' });
  const helpOut = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: '/pi-comms:comms-approve --help',
    transcriptPath,
    cwd: repoRoot,
  });
  assert.equal(helpOut.terminationBehavior, 'terminate');
  assert.match(helpOut.injectSteps[0].errorMessage.userMessage, /Quick actions:/);

  // 2. Bare `/pi-comms:comms-approve` with transcriptPath builds Card 1 hook-owned menu
  writeStep({ step_index: 1, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '/pi-comms:comms-approve' });
  const card1Hook = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    initialNumSteps: 2,
    lastUserInput: '/pi-comms:comms-approve',
    transcriptPath,
    cwd: repoRoot,
  });
  assert.equal(card1Hook.terminationBehavior, '');
  const card1Msg: string = card1Hook.injectSteps[0].systemMessage.systemMessage;
  const card1JsonMatch = /(\{"questions":\[\{[\s\S]*?\}\]\})/.exec(card1Msg);
  assert.ok(card1JsonMatch, `expected exact ask_question JSON in Card 1 instruction: ${card1Msg}`);
  const card1Args = JSON.parse(card1JsonMatch[1]!);
  const card1Q = card1Args.questions[0];
  assert.equal(card1Q.is_multi_select, false);
  const card1MenuId = extractPiCommsMenuId(card1Q.question);
  assert.ok(card1MenuId);
  const actualRunDir = resolveTempRunDir(process.pid, baseEnv);
  assert.equal(existsSync(join(actualRunDir, 'menus', `${card1MenuId}.json`)), true);

  // Verify Card 1 "Approve all" count excludes revoked-peer (dup1, dup2, piPeer, unnamed = 4 non-revoked online)
  const approveAllLabel = card1Q.options.find((o: string) => o.startsWith('Approve all '));
  assert.match(approveAllLabel, /Approve all 4 online peers \(3 named, 1 unnamed\)/);
  const pickSpecificLabel = card1Q.options.find((o: string) => o.startsWith('Pick specific peers'));
  assert.ok(pickSpecificLabel);

  // 3. Clicking "Pick specific peers…" returns Card 2 peer-only multi-select with disambiguators
  writeStep({
    step_index: 2,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify(card1Args.questions) } }],
  });
  writeStep({
    step_index: 3,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created At: 2026-12-17\nA1: ${pickSpecificLabel}`,
  });
  const card1Post = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    stepIdx: 3,
    transcriptPath,
    cwd: repoRoot,
    toolCall: { name: 'ask_question', args: card1Args },
  });
  const card2JsonMatch = /(\{"questions":\[\{[\s\S]*?\}\]\})/.exec(card1Post.overwriteResult);
  assert.ok(card2JsonMatch, `expected Card 2 JSON in PostToolUse overwriteResult: ${card1Post.overwriteResult}`);
  const card2Args = JSON.parse(card2JsonMatch[1]!);
  const card2Q = card2Args.questions[0];
  assert.equal(card2Q.is_multi_select, true);
  const dup1Label = card2Q.options.find((o: string) => o.includes('#1111'));
  const dup2Label = card2Q.options.find((o: string) => o.includes('#2222'));
  const piLabel = card2Q.options.find((o: string) => o.includes('astra-help-1'));
  const showUnnamedLabel = card2Q.options.find((o: string) => o.includes('unnamed session'));
  assert.ok(dup1Label && dup2Label && piLabel && showUnnamedLabel);

  // 4. Checking ONLY dup1 and astra-help-1 approves ONLY those 2 (never dup2 or unnamed!)
  writeStep({
    step_index: 4,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify(card2Args.questions) } }],
  });
  writeStep({
    step_index: 5,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created At: 2026-12-17\nA1: ${dup1Label}, ${piLabel}`,
  });
  const card2Post = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    stepIdx: 5,
    transcriptPath,
    cwd: repoRoot,
    toolCall: { name: 'ask_question', args: card2Args },
  });
  assert.match(card2Post.overwriteResult, /Approved permanently/);
  const statusAfterPick = (await callTool('comms_status')).structuredContent.data;
  assert.equal(statusAfterPick.approvedPeers.includes(dup1Id), true);
  assert.equal(statusAfterPick.approvedPeers.includes(piPeerId), true);
  assert.equal(statusAfterPick.approvedPeers.includes(dup2Id), false, 'unchecked duplicate must NOT be approved');
  assert.equal(statusAfterPick.approvedPeers.includes(unnamedPeerId), false, 'unchecked unnamed must NOT be approved');
  assert.equal(statusAfterPick.approvedPeers.includes(revokedPeerId), false, 'revoked peer must NOT be approved');

  // 5. Unmapped answer on a menu card returns explicit error (never silent {})
  writeStep({
    step_index: 6,
    type: 'GENERIC',
    status: 'DONE',
    content: 'Created At: 2026-12-17\nA1: Totally bogus free text from Other',
  });
  const badPost = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    stepIdx: 6,
    transcriptPath,
    cwd: repoRoot,
    toolCall: { name: 'ask_question', args: card2Args },
  });
  assert.match(badPost.overwriteResult, /Could not match selection/);

  // 6. `/pi-comms:comms-approve all` approves remaining non-revoked online peers, NEVER resurrecting revoked-peer
  const allOut = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    lastUserInput: '/pi-comms:comms-approve all',
    cwd: repoRoot,
  });
  assert.equal(allOut.terminationBehavior, 'terminate');
  const statusAfterAll = (await callTool('comms_status')).structuredContent.data;
  assert.equal(statusAfterAll.approvedPeers.includes(dup2Id), true);
  assert.equal(statusAfterAll.approvedPeers.includes(unnamedPeerId), true);
  assert.equal(statusAfterAll.approvedPeers.includes(revokedPeerId), false, 'approve all must NEVER resurrect revoked peer');

  // 7. Bare `/pi-comms:comms-revoke` shows BOTH online and offline approved peers and revokes ONLY checked ones
  writeStep({ step_index: 7, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '/pi-comms:comms-revoke' });
  const revokeCardHook = runHook({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    invocationNum: 0,
    initialNumSteps: 8,
    lastUserInput: '/pi-comms:comms-revoke',
    transcriptPath,
    cwd: repoRoot,
  });
  assert.equal(revokeCardHook.terminationBehavior, '');
  const revokeJsonMatch = /(\{"questions":\[\{[\s\S]*?\}\]\})/.exec(revokeCardHook.injectSteps[0].systemMessage.systemMessage);
  assert.ok(revokeJsonMatch);
  const revokeArgs = JSON.parse(revokeJsonMatch[1]!);
  const revokeQ = revokeArgs.questions[0];
  assert.equal(revokeQ.is_multi_select, true);
  const offlineLabel = revokeQ.options.find((o: string) => o.includes('offline-approved') && o.includes('offline'));
  assert.ok(offlineLabel, `expected offline-approved peer in revoke menu: ${JSON.stringify(revokeQ.options)}`);

  writeStep({
    step_index: 8,
    type: 'PLANNER_RESPONSE',
    status: 'DONE',
    tool_calls: [{ name: 'ask_question', args: { questions: JSON.stringify(revokeArgs.questions) } }],
  });
  writeStep({
    step_index: 9,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created At: 2026-12-17\nA1: ${offlineLabel}`,
  });
  const revokePost = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    stepIdx: 9,
    transcriptPath,
    cwd: repoRoot,
    toolCall: { name: 'ask_question', args: revokeArgs },
  });
  assert.match(revokePost.overwriteResult, /Revoked contact/);
  const statusAfterRevoke = (await callTool('comms_status')).structuredContent.data;
  assert.equal(statusAfterRevoke.approvedPeers.includes(offlineApprovedId), false, 'checked offline peer must be revoked');
  assert.equal(statusAfterRevoke.approvedPeers.includes(dup1Id), true, 'unchecked approved peer must remain approved');

  // 8. Card 1 "Enable local trust" flips defaultAllow: true in 1 click
  const trustLabel = card1Q.options.find((o: string) => o.includes('Enable local trust'));
  assert.ok(trustLabel);
  writeStep({
    step_index: 10,
    type: 'GENERIC',
    status: 'DONE',
    content: `Created At: 2026-12-17\nA1: ${trustLabel}`,
  });
  const trustPost = runHook({
    hookEventName: 'PostToolUse',
    conversationId: convId,
    stepIdx: 10,
    transcriptPath,
    cwd: repoRoot,
    toolCall: { name: 'ask_question', args: card1Args },
  });
  assert.match(trustPost.overwriteResult, /Local trust enabled/);
  assert.equal((await callTool('comms_status')).structuredContent.data.defaultAllow, true);
});
