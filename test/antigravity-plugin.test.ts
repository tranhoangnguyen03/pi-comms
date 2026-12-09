import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Message as WireMessage, PairStatus, SessionInfo } from '../src/transport/types.ts';

const execFileAsync = promisify(execFile);

const root = mkdtempSync(join(tmpdir(), 'pc-agy-t-'));
const shortRunRoot = mkdtempSync('/tmp/pc-agy-');
const brokerDir = join(shortRunRoot, 'comms');
mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
const prevAgyName = process.env.PI_COMMS_AGY_NAME;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_COMMS_BROKER_DIR = brokerDir;
delete process.env.PI_COMMS_AGY_NAME;

const [
  { AgyCommsAdapter },
  { getConversationMetadata, waitUntilConversationIdle },
  { ensurePrivateDir, formatBootstrapCommand, getTempRunFiles, resolveSystemBin, resolveTempRunDir },
  { AgySessionStore, PeerRegistry, writeAtomicPrivateJson },
  { Runtime },
  { sendExactSession },
  { connect },
  { IntercomClient },
] = await Promise.all([
  import('../src/antigravity/adapter.ts'),
  import('../src/antigravity/ls.ts'),
  import('../src/antigravity/paths.ts'),
  import('../src/antigravity/store.ts'),
  import('../src/runtime.ts'),
  import('../src/transport/send.ts'),
  import('../src/transport/start.ts'),
  import('../src/transport/broker/client.ts'),
]);

const repoRoot = resolve(import.meta.dirname, '..');
const builtBrokerUrl = pathToFileURL(join(repoRoot, 'plugins/antigravity/dist/transport/broker/broker.js'));
const builtHookPath = join(repoRoot, 'plugins/antigravity/dist/hook.js');
const builtMcpPath = join(repoRoot, 'plugins/antigravity/dist/mcp.js');
const builtCliPath = join(repoRoot, 'dist/antigravity/cli.js');

after(async () => {
  try {
    const pid = Number(readFileSync(join(brokerDir, 'broker.pid'), 'utf8').trim());
    if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
  } catch {}
  await new Promise((r) => setTimeout(r, 120));
  if (prevAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = prevAgentDir;
  if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
  else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  if (prevAgyName === undefined) delete process.env.PI_COMMS_AGY_NAME;
  else process.env.PI_COMMS_AGY_NAME = prevAgyName;
  rmSync(root, { recursive: true, force: true });
  rmSync(shortRunRoot, { recursive: true, force: true });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 6000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function runHook(stdinObj: unknown, envExtra: Record<string, string> = {}) {
  const { spawn } = await import('node:child_process');
  return new Promise<{ stdout: string; stderr: string; code: number | null }>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [builtHookPath], {
      env: { ...process.env, ...envExtra },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
    child.on('error', rejectPromise);
    child.on('exit', (code) => resolvePromise({ stdout, stderr, code }));
    child.stdin.end(JSON.stringify(stdinObj));
  });
}

async function connectPiPeer(name: string) {
  const id = randomUUID();
  const runtimeId = randomUUID();
  const client = new IntercomClient();
  const received: Array<{ from: SessionInfo; wire: WireMessage; text: string }> = [];
  const receipts: Array<{ messageId: string; status: string }> = [];
  const runtime = new Runtime(
    id,
    (target, envelope, policy = 'async') => sendExactSession(client, runtime.isApproved, target, envelope, policy),
    () => 'saved',
  );

  client.on('message_receipt', (_from: SessionInfo, receipt: { messageId: string; status: string }) => {
    receipts.push({ messageId: receipt.messageId, status: receipt.status });
  });
  client.on('pair_snapshot', (items: PairStatus[]) => {
    runtime.replacePairs(items, (p) => p);
  });
  client.on('pair_update', (status: PairStatus) => {
    runtime.syncPairStatus(status, status.peer);
  });
  client.on('message', (from: SessionInfo, wire: WireMessage) => {
    const envelope = JSON.parse(wire.content.text ?? '{}');
    runtime.receive(from.id, envelope);
    client.sendMessageReceipt({
      messageId: wire.id,
      status: runtime.isSavedIncoming(wire.id) ? 'receiver_recorded' : 'queued',
      timestamp: Date.now(),
    });
    received.push({ from, wire, text: envelope.text ?? '' });
  });

  const now = Date.now();
  await connect(
    id,
    {
      name,
      cwd: repoRoot,
      model: 'pi-test',
      pid: process.pid,
      startedAt: now,
      lastActivity: now,
      runtimeId,
      pairConsentV1: true,
      durableMailboxV1: true,
      acknowledgesReceipts: true,
    },
    client,
    builtBrokerUrl,
  );
  const pairs = await client.listPairs();
  runtime.replacePairs(pairs, (p) => p);
  return { id, client, runtime, received, receipts };
}

test('opt-in gating: unregistered sessions stay offline even on toolPeers and hook injects only on command start', async (t) => {
  const observer = await connectPiPeer('observer-optin');
  t.after(async () => {
    await observer.client.disconnect().catch(() => undefined);
  });

  const stateDir = join(root, `state-${randomUUID()}`);
  const runParent = join(shortRunRoot, `r1-${process.pid}`);
  ensurePrivateDir(runParent);
  const hookBrokerDir = join(shortRunRoot, `hb-${randomUUID()}`);
  const hookEnv = { PI_COMMS_AGY_RUN_DIR: runParent, PI_COMMS_BROKER_DIR: hookBrokerDir };
  const files = getTempRunFiles(resolveTempRunDir(process.pid, hookEnv));

  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    bootstrapCommandProvider: () => 'node /tmp/bootstrap.mjs /tmp/cred.fifo',
  });
  t.after(async () => {
    await adapter.stop();
  });

  const unregisteredId = randomUUID();
  await adapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: unregisteredId, cwd: repoRoot });
  await adapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: unregisteredId, cwd: repoRoot });
  const peerAttempt = await adapter.toolPeers({});
  assert.equal(peerAttempt.ok, false);
  const st = adapter.getStatus();
  assert.equal(st.enabled, false);
  assert.equal(st.connected, false);
  assert.equal(st.hasLiveCreds, false);
  assert.equal(st.bootstrapCommand, null, 'bootstrapCommand must not be exposed before opt-in');

  await assert.rejects(
    () =>
      adapter.receiveLiveCredentials({
        conversationId: unregisteredId,
        lsAddress: '127.0.0.1:1',
        csrfToken: 'unsolicited-tok',
      }),
    /OPT_IN_REQUIRED/,
  );
  assert.equal(adapter.getStatus().enabled, false);

  const sessions = await observer.client.listSessions();
  assert.equal(sessions.some((s) => s.id === unregisteredId), false);

  // Mid-prose HTML comment must NOT trigger opt-in injection.
  const proseMarker = await runHook(
    {
      hookEventName: 'PreInvocation',
      conversationId: unregisteredId,
      invocationNum: 0,
      lastUserInput: 'Inspecting docs containing <!-- pi-comms:comms-connect --> should not auto-opt-in.',
      cwd: repoRoot,
    },
    hookEnv,
  );
  assert.equal(proseMarker.code, 0);
  assert.deepEqual(JSON.parse(proseMarker.stdout), {});

  const plain = await runHook(
    { hookEventName: 'PreInvocation', conversationId: unregisteredId, invocationNum: 0, lastUserInput: 'hello there', cwd: repoRoot },
    hookEnv,
  );
  assert.equal(plain.code, 0);
  assert.deepEqual(JSON.parse(plain.stdout), {});

  // Mentioning /comms-connect mid-sentence in prose must NOT trigger opt-in injection.
  const prose = await runHook(
    {
      hookEventName: 'PreInvocation',
      conversationId: unregisteredId,
      invocationNum: 0,
      lastUserInput: 'Can you explain what /comms-connect does?',
      cwd: repoRoot,
    },
    hookEnv,
  );
  assert.equal(prose.code, 0);
  assert.deepEqual(JSON.parse(prose.stdout), {});

  // Malformed conversationId must not crash or inject.
  const badId = await runHook(
    { hookEventName: 'PreInvocation', conversationId: '../../etc/passwd', invocationNum: 0, lastUserInput: 'hi', cwd: repoRoot },
    hookEnv,
  );
  assert.equal(badId.code, 0);
  assert.deepEqual(JSON.parse(badId.stdout), {});

  const connectRun = await runHook(
    { hookEventName: 'PreInvocation', conversationId: unregisteredId, invocationNum: 0, lastUserInput: '/comms-connect', cwd: repoRoot },
    hookEnv,
  );
  assert.equal(connectRun.code, 0);
  const connectJson = JSON.parse(connectRun.stdout);
  assert.equal(connectJson.injectSteps.length, 1);
  assert.match(connectJson.injectSteps[0].systemMessage.systemMessage, /bootstrap\.mjs/);
  assert.match(connectJson.injectSteps[0].systemMessage.systemMessage, /cred\.fifo/);
  assert.ok(existsSync(files.bootstrapPath));

  const regConvId = randomUUID();
  new PeerRegistry(join(hookBrokerDir, 'agy-state')).upsert(regConvId, { enabled: true, name: 'peer-x' });
  const resumeMissingCreds = await runHook(
    { hookEventName: 'PreInvocation', conversationId: regConvId, invocationNum: 3, lastUserInput: 'resume check', cwd: repoRoot },
    hookEnv,
  );
  const resumeJson = JSON.parse(resumeMissingCreds.stdout);
  assert.equal(resumeJson.injectSteps.length, 1);
  assert.match(resumeJson.injectSteps[0].systemMessage.systemMessage, /restore live session credentials/);

  writeAtomicPrivateJson(files.mcpStatePath, {
    conversationId: regConvId,
    enabled: true,
    connected: true,
    hasLiveCreds: true,
  });
  const resumeHasCreds = await runHook(
    { hookEventName: 'PreInvocation', conversationId: regConvId, invocationNum: 4, lastUserInput: 'next turn', cwd: repoRoot },
    hookEnv,
  );
  assert.deepEqual(JSON.parse(resumeHasCreds.stdout), {});
});

test('real broker pairing, Stop-hook busy gate, slow-idle retry, linked report, and comms_ask', async (t) => {
  const stateDir = join(root, `state-${randomUUID()}`);
  const main = await connectPiPeer('main-pi');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  const agyId = randomUUID();
  let idleChecks = 0;
  let heldIdlePromise: Promise<boolean> | null = null;
  let releaseHeldIdle: ((value: boolean) => void) | null = null;
  let signalIdleEntered: (() => void) | null = null;
  let waitIdleEntered: Promise<void> | null = null;
  const injections: Array<{ title: string; content: string }> = [];

  const agy = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'peer-1', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      if (heldIdlePromise) {
        signalIdleEntered?.();
        return heldIdlePromise;
      }
      idleChecks += 1;
      // Return false once after busy Stop so retry via scheduleFlush(600) is also verified.
      return idleChecks >= 2;
    },
    injectMessage: async (_creds, title, content) => {
      injections.push({ title, content });
      return { stdout: '', stderr: '' };
    },
  });
  t.after(async () => {
    await agy.stop();
  });

  await agy.handleHookEvent({ hookEventName: 'SessionStart', conversationId: agyId, cwd: repoRoot });
  await agy.handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: agyId,
    cwd: repoRoot,
    explicitConnect: true,
  });
  await agy.receiveLiveCredentials({
    conversationId: agyId,
    lsAddress: '127.0.0.1:1',
    csrfToken: 'dummy-csrf',
  });
  assert.equal(agy.getStatus().connected, true);
  assert.equal(agy.getStatus().name, 'peer-1');

  // Unapproved send from AGY must fail cleanly.
  const denied = await agy.toolMessage({ to: main.id, subject: 'Hello', text: 'Should fail' });
  assert.equal(denied.ok, false);
  assert.equal(denied.error?.code, 'CONTACT_NOT_APPROVED');
  assert.match(denied.error?.nextAction ?? '', /\/comms approve/);

  // Pi side approves remembered pair.
  const pair = await main.client.decidePair(agyId, 'remembered', 'e2e test');
  main.runtime.syncPairStatus(pair, 'peer-1');
  await waitFor(() => agy.getStatus().approvedPeers.includes(main.id), 4000, 'AGY pair approval');

  const peersRes = await agy.toolPeers({});
  assert.equal(peersRes.ok, true);
  const items = (peersRes.data as { items: Array<{ id: string; approved: boolean; presence: string }> }).items;
  const mainItem = items.find((i) => i.id === main.id);
  assert.ok(mainItem);
  assert.equal(mainItem.approved, true);
  assert.equal(mainItem.presence, 'online');

  // Keep AGY busy (`PreInvocation` already ran above -> busy === true); send from Pi.
  assert.equal(agy.getStatus().busy, true);
  const startMs = Date.now();
  const sent = await main.runtime.send({
    to: agyId,
    subject: 'Implement widget',
    text: 'Please build widget X',
  });
  assert.equal(sent.state, 'accepted');
  assert.equal(sent.delivery, 'socket_delivered');
  await waitFor(
    () => main.receipts.some((r) => r.messageId === sent.message.id && r.status === 'receiver_recorded'),
    2000,
    'receiver_recorded receipt from AGY adapter',
  );
  assert.ok(Date.now() - startMs < 5000, 'delivery + receiver_recorded receipt must return quickly');

  await new Promise((r) => setTimeout(r, 260));
  assert.equal(injections.length, 0, 'Message must be held while Stop hook has not fired');

  await agy.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });
  await waitFor(() => injections.length === 1, 4000, 'injection after Stop and idle retry');
  assert.ok(idleChecks >= 2);
  assert.match(injections[0].content, /Please build widget X/);

  const reqMatch = /Message ID:\s*([0-9a-f-]{36})/i.exec(injections[0].content);
  const replyMatch = /Reply with respondTo:\s*"([0-9a-f-]{36})"/i.exec(injections[0].content);
  assert.ok(reqMatch && replyMatch, 'Injected content must include Message ID and respondTo handle');

  const rep = await agy.toolMessage({
    respondTo: replyMatch[1],
    text: 'Widget X completed',
    report: { request: reqMatch[1], state: 'complete' },
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.text.includes('Outcome unknown'), false);
  assert.match(rep.text, /Widget X completed/);

  await waitFor(() => main.received.some((m) => m.text === 'Widget X completed'), 4000, 'Pi receives complete report');
  const inspect = main.runtime.inspect({ requests: [sent.message.id] }) as {
    responses?: Array<{
      reportCount?: number;
      latestReport?: { message?: { report?: { request?: string; state?: string } } };
    }>;
  };
  assert.equal(inspect.responses?.[0]?.reportCount, 1);
  assert.equal(inspect.responses?.[0]?.latestReport?.message?.report?.request, sent.message.id);
  assert.equal(inspect.responses?.[0]?.latestReport?.message?.report?.state, 'complete');

  // AGY acts as requester via comms_ask -> Pi answers.
  const askPromise = agy.toolAsk({
    requests: [{ to: main.id, subject: 'Quick check', text: 'Are tests green?' }],
    timeoutSeconds: 5,
  });
  await waitFor(() => main.received.some((m) => m.text === 'Are tests green?'), 4000, 'Pi receives comms_ask');
  const askRec = main.received.find((m) => m.text === 'Are tests green?')!;
  const askEntry = main.runtime.entry(askRec.wire.id);
  assert.ok(askEntry?.returnHandle);
  const replyFromPi = await main.runtime.send({
    respondTo: askEntry.returnHandle,
    text: 'Yes, green!',
  });
  assert.equal(replyFromPi.state, 'accepted');

  const askRes = await askPromise;
  assert.equal(askRes.ok, true);
  assert.match(askRes.text, /Yes, green!/);

  // Revocation during idle wait must abort delivery before offered/injectMessage.
  heldIdlePromise = new Promise<boolean>((resolvePromise) => {
    releaseHeldIdle = resolvePromise;
  });
  waitIdleEntered = new Promise<void>((resolveEntered) => {
    signalIdleEntered = resolveEntered;
  });
  await agy.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  const beforeRevoke = await main.runtime.send({
    to: agyId,
    subject: 'Before revoke',
    text: 'MUST_NOT_INJECT_AFTER_REVOKE',
  });
  assert.equal(beforeRevoke.state, 'accepted');
  await waitFor(() => agy.getStatus().pendingWaiting >= 1, 2000, 'queued waiting entry before Stop');
  await agy.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });
  await waitIdleEntered;
  const ended = await main.client.decidePair(agyId, 'none', '');
  main.runtime.syncPairStatus(ended, 'peer-1');
  await waitFor(() => !agy.getStatus().approvedPeers.includes(main.id), 3000, 'AGY sees pair revocation');
  releaseHeldIdle!(true);
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(
    injections.some((i) => i.content.includes('MUST_NOT_INJECT_AFTER_REVOKE')),
    false,
    'Revoked pair during idle wait must prevent host injection',
  );
});

test('F12 offline durable delivery across restart + dedup, /rename sync, and /clear fencing', async (t) => {
  const stateDir = join(root, `state-${randomUUID()}`);
  const main = await connectPiPeer('main-f12');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  const agyId = randomUUID();
  let title = 'peer-initial';
  const injections1: string[] = [];

  const agy1 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title, runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_creds, _t, content) => {
      injections1.push(content);
      return {};
    },
  });
  await agy1.handleHookEvent({ hookEventName: 'SessionStart', conversationId: agyId, cwd: repoRoot });
  await agy1.handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: agyId,
    cwd: repoRoot,
    explicitConnect: true,
  });
  await agy1.receiveLiveCredentials({ conversationId: agyId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-1' });
  const pair = await main.client.decidePair(agyId, 'remembered', 'offline delivery');
  main.runtime.syncPairStatus(pair, 'peer-initial');
  await waitFor(() => agy1.getStatus().approvedPeers.includes(main.id), 4000, 'initial pair');

  // Stop AGY completely, send offline async message from Pi.
  await agy1.stop();
  const offlineSend = await main.runtime.send(
    { to: agyId, subject: 'Offline work', text: 'Run task after restart' },
    undefined,
    'async',
  );
  assert.equal(offlineSend.state, 'accepted');
  assert.equal(offlineSend.delivery, 'queued');

  // Restart AGY adapter (`agy2`) on same stateDir + rename title.
  title = 'peer-renamed';
  const injections2: string[] = [];
  const agy2 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title, runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_creds, _t, content) => {
      injections2.push(content);
      return {};
    },
  });
  t.after(async () => {
    await agy2.stop();
  });

  await agy2.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  await agy2.receiveLiveCredentials({ conversationId: agyId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-2' });
  await agy2.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });

  await waitFor(() => injections2.length === 1, 4000, 'offline message delivered after restart');
  assert.match(injections2[0], /Run task after restart/);

  await agy2.syncTitleFromLs();
  assert.equal(agy2.getStatus().name, 'peer-renamed');
  assert.equal(new PeerRegistry(stateDir).get(agyId)?.name, 'peer-renamed');

  const handleMatch = /Reply with respondTo:\s*"([0-9a-f-]{36})"/i.exec(injections2[0]);
  assert.ok(handleMatch);
  const staleHandle = handleMatch[1];

  // Stop `agy2` and restart `agy3` -> must NOT re-inject already-posted message.
  await agy2.stop();
  const injections3: string[] = [];
  const agy3 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title, runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_creds, _t, content) => {
      injections3.push(content);
      return {};
    },
  });
  t.after(async () => {
    await agy3.stop();
  });

  await agy3.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  await agy3.receiveLiveCredentials({ conversationId: agyId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-3' });
  await agy3.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(injections3.length, 0, 'Already delivered offline message must not duplicate across restarts');
  assert.equal(agy3.getStatus().pendingWaiting, 0);
  assert.equal(agy3.getStatus().pendingUncertain, 0, 'Delivered AGY batch must restore as handed-off, never uncertainAdmission');

  // Restart offline approved peer (`agy4`) can auto-connect and send directly by exact UUID or respondTo.
  await agy3.stop();
  const agy4 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
  });
  t.after(async () => {
    await agy4.stop();
  });
  await agy4.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  assert.equal(agy4.getStatus().connected, false);
  const directByUuid = await agy4.toolMessage({
    to: main.id,
    subject: 'Auto-connect UUID',
    text: 'UUID_AUTO_CONNECT_OK',
  });
  assert.equal(directByUuid.ok, true);
  await waitFor(() => main.received.some((m) => m.text === 'UUID_AUTO_CONNECT_OK'), 4000, 'Pi receives UUID send');

  // Test /clear fencing: SessionStart with new UUID binds atomically, resets busy, and fences stale handles.
  const clearedId = randomUUID();
  await agy4.handleHookEvent({ hookEventName: 'SessionStart', conversationId: clearedId, cwd: repoRoot });
  const clearedStatus = agy4.getStatus();
  assert.equal(clearedStatus.conversationId, clearedId);
  assert.equal(clearedStatus.busy, false, '/clear must reset sticky busy flag');
  assert.ok(clearedStatus.fencedConversations.includes(agyId));
  assert.equal(new PeerRegistry(stateDir).isEnabled(clearedId), false);

  const fencedSend = await agy4.toolMessage({ respondTo: staleHandle, text: 'stale reply' });
  assert.equal(fencedSend.ok, false);
  assert.equal(fencedSend.error?.code, 'E_CONVERSATION_FENCED');
});

test('PeerRegistry per-UUID safety and cli.js install (--copy / --link-bin) against temp HOME', async () => {
  const stateDir = join(root, `reg-${randomUUID()}`);
  const registry = new PeerRegistry(stateDir);
  const registryB = new PeerRegistry(stateDir);
  const id1 = randomUUID();
  const id2 = randomUUID();
  registry.upsert(id1, { enabled: true, name: 'worker-a', cwd: '/tmp/a' });
  registryB.upsert(id2, { enabled: true, name: 'worker-b', cwd: '/tmp/b' });
  assert.equal(registry.resolve(id1), id1);
  assert.equal(registry.resolve('worker-a'), id1);
  assert.equal(registryB.resolve('worker-b'), id2);
  assert.throws(() => registry.resolve('missing-peer'), /PEER_NOT_FOUND/);

  // Ambiguous duplicate peer names still surface AMBIGUOUS_PEER.
  registryB.upsert(id2, { enabled: true, name: 'worker-a', cwd: '/tmp/b' });
  assert.throws(() => registry.resolve('worker-a'), /AMBIGUOUS_PEER/);

  // Corrupt peer file must throw on upsert instead of erasing evidence.
  const corruptId = randomUUID();
  const corruptFile = join(stateDir, 'peers', `${corruptId}.json`);
  writeFileSync(corruptFile, '{corrupt json', 'utf8');
  assert.equal(registry.get(corruptId), undefined);
  assert.throws(() => registry.upsert(corruptId, { enabled: true }), /PEER_REGISTRY_CORRUPT/);
  assert.equal(readFileSync(corruptFile, 'utf8'), '{corrupt json');

  // Non-UUID IDs must reject before constructing disk paths.
  assert.throws(() => registry.upsert('../escape', { enabled: true }));
  assert.throws(() => new AgySessionStore(stateDir, '../escape'));

  const fakeHome = join(root, `home-${randomUUID()}`);
  mkdirSync(fakeHome, { recursive: true });
  const cliEnv = {
    ...process.env,
    HOME: fakeHome,
    PI_COMMS_BROKER_DIR: join(root, `cli-broker-${randomUUID()}`),
    PI_COMMS_AGY_BIN: '/nonexistent/agy',
  };

  // Unknown flags fail cleanly.
  await assert.rejects(() => execFileAsync(process.execPath, [builtCliPath, 'install', '--bogus'], { env: cliEnv }));

  const installRes = await execFileAsync(process.execPath, [builtCliPath, 'install', '--link-bin'], { env: cliEnv });
  assert.match(installRes.stdout, /created/);
  const pluginLink = join(fakeHome, '.gemini/config/plugins/pi-comms');
  const binLink = join(fakeHome, '.local/bin/pi-comms-agy');
  assert.ok(lstatSync(pluginLink).isSymbolicLink());
  assert.ok(lstatSync(binLink).isSymbolicLink());
  assert.equal(resolve(readlinkSync(pluginLink)), join(repoRoot, 'plugins/antigravity'));
  assert.equal(resolve(readlinkSync(binLink)), builtCliPath);

  const installAgain = await execFileAsync(process.execPath, [builtCliPath, 'install', '--link-bin'], { env: cliEnv });
  assert.match(installAgain.stdout, /unchanged/);

  new PeerRegistry(join(cliEnv.PI_COMMS_BROKER_DIR, 'agy-state')).upsert(id1, {
    enabled: true,
    name: 'worker-cli',
    cwd: repoRoot,
  });
  const listRes = await execFileAsync(process.execPath, [builtCliPath, 'list'], { env: cliEnv });
  assert.match(listRes.stdout, /worker-cli/);
  assert.match(listRes.stdout, new RegExp(id1));

  // Verify chmod + shebang allows direct execution via symlink too.
  assert.equal(readFileSync(builtCliPath, 'utf8').startsWith('#!/usr/bin/env node\n'), true);
  const directHelp = await execFileAsync(binLink, ['--help'], { env: cliEnv });
  assert.match(directHelp.stdout, /pi-comms-agy/);

  const uninstallRes = await execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: cliEnv });
  assert.match(uninstallRes.stdout, /Removed plugin symlink/);
  assert.match(uninstallRes.stdout, /Removed shortcut binary/);
  assert.equal(existsSync(pluginLink), false);
  assert.equal(existsSync(binLink), false);

  // Copy install creates self-contained managed copy and uninstall removes only managed copies.
  const copyRes = await execFileAsync(process.execPath, [builtCliPath, 'install', '--copy'], { env: cliEnv });
  assert.match(copyRes.stdout, /copied copy/);
  assert.equal(lstatSync(pluginLink).isSymbolicLink(), false);
  assert.ok(existsSync(join(pluginLink, '.pi-comms-install.json')));
  assert.equal(existsSync(binLink), false, '--copy without --link-bin does not write bin symlink');
  const uninstallCopy = await execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: cliEnv });
  assert.match(uninstallCopy.stdout, /Removed plugin copy/);
  assert.equal(existsSync(pluginLink), false);

  // Foreign directory must NEVER be deleted even with --force.
  mkdirSync(pluginLink, { recursive: true });
  writeFileSync(join(pluginLink, 'keep-user-file.txt'), 'keep');
  await assert.rejects(() =>
    execFileAsync(process.execPath, [builtCliPath, 'install', '--copy', '--force'], { env: cliEnv }),
  );
  await assert.rejects(() => execFileAsync(process.execPath, [builtCliPath, 'uninstall', '--force'], { env: cliEnv }));
  assert.equal(readFileSync(join(pluginLink, 'keep-user-file.txt'), 'utf8'), 'keep');
});

test('explicit PI_COMMS_AGY_NAME beats Turn 1 LS auto-title, survives restart, and yields to /rename', async (t) => {
  const stateDir = join(root, `name-state-${randomUUID()}`);
  const convId = randomUUID();
  let lsTitle = 'Pi Comms Connect Integration';
  const prevName = process.env.PI_COMMS_AGY_NAME;
  process.env.PI_COMMS_AGY_NAME = 'e2e-peer';
  t.after(() => {
    if (prevName === undefined) delete process.env.PI_COMMS_AGY_NAME;
    else process.env.PI_COMMS_AGY_NAME = prevName;
  });

  const a1 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: lsTitle, runState: 'RUN_STATE_IDLE' }),
  });
  t.after(async () => {
    await a1.stop();
  });

  await a1.handleHookEvent({ hookEventName: 'SessionStart', conversationId: convId, cwd: repoRoot });
  await a1.handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: convId,
    cwd: repoRoot,
    explicitConnect: true,
  });
  await a1.receiveLiveCredentials({ conversationId: convId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-a1' });
  assert.equal(a1.getStatus().name, 'e2e-peer');
  const regAfterStart = new PeerRegistry(stateDir).get(convId);
  assert.equal(regAfterStart?.name, 'e2e-peer');
  assert.equal(regAfterStart?.lsTitle, 'Pi Comms Connect Integration');

  await a1.syncTitleFromLs();
  assert.equal(a1.getStatus().name, 'e2e-peer');
  await a1.stop();

  // Simulate --resume without PI_COMMS_AGY_NAME while LS still reports unchanged auto-title.
  delete process.env.PI_COMMS_AGY_NAME;
  const a2 = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: lsTitle, runState: 'RUN_STATE_IDLE' }),
  });
  t.after(async () => {
    await a2.stop();
  });

  await a2.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convId, cwd: repoRoot });
  await a2.receiveLiveCredentials({ conversationId: convId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-a2' });
  assert.equal(a2.getStatus().name, 'e2e-peer');

  // Now simulate explicit /rename changing the LS title.
  lsTitle = 'peer-renamed';
  await a2.syncTitleFromLs();
  assert.equal(a2.getStatus().name, 'peer-renamed');
  const regAfterRename = new PeerRegistry(stateDir).get(convId);
  assert.equal(regAfterRename?.name, 'peer-renamed');
  assert.equal(regAfterRename?.lsTitle, 'peer-renamed');
});

test('getConversationMetadata and waitUntilConversationIdle fall back to GetAllCascadeTrajectories on 404', async (t) => {
  const convId = randomUUID();
  let trajectoryCalls = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/product.v1.ConversationService/GetConversation') {
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ code: 'not_found', message: 'trajectory is not a conversation' }));
      return;
    }
    if (req.url === '/exa.language_server_pb.LanguageServerService/GetAllCascadeTrajectories') {
      trajectoryCalls += 1;
      const status = trajectoryCalls <= 1 ? 'CASCADE_RUN_STATUS_RUNNING' : 'CASCADE_RUN_STATUS_IDLE';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          trajectorySummaries: {
            [convId]: {
              summary: 'Fallback summary',
              status,
              annotations: { title: 'resumed-peer' },
            },
          },
        }),
      );
      return;
    }
    res.writeHead(404).end();
  });

  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  t.after(async () => {
    await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
  });
  const addr = server.address() as { port: number };
  const creds = { conversationId: convId, lsAddress: `127.0.0.1:${addr.port}`, csrfToken: 'test-csrf' };

  const meta = await getConversationMetadata(creds);
  assert.equal(meta?.title, 'resumed-peer');
  assert.equal(meta?.runState, 'CASCADE_RUN_STATUS_RUNNING');

  const idle = await waitUntilConversationIdle(creds, () => false, 2000);
  assert.equal(idle, true);
  assert.ok(trajectoryCalls >= 2);
});

test('mcp.js leaves caller PI_COMMS_AGY_RUN_DIR files untouched and responds over stdio', async (t) => {
  const { spawn } = await import('node:child_process');
  const callerRunDir = join(shortRunRoot, 'r7');
  mkdirSync(callerRunDir, { recursive: true });
  const sentinelPath = join(callerRunDir, 'sentinel.txt');
  writeFileSync(sentinelPath, 'must-stay', 'utf8');

  const mcpProc = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: {
      ...process.env,
      PI_COMMS_AGY_RUN_DIR: callerRunDir,
      PI_COMMS_BROKER_DIR: join(shortRunRoot, `mcp-b-${randomUUID()}`),
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpProc.kill('SIGKILL');
    } catch {}
  });

  const responses = new Map<number, any>();
  let buf = '';
  mcpProc.stdout.on('data', (chunk) => {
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

  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => responses.has(1), 4000, 'mcp initialize');
  assert.equal(responses.get(1).result.serverInfo.name, 'pi-comms');

  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/list' }) + '\n');
  await waitFor(() => responses.has(2), 4000, 'mcp tools/list');
  assert.deepEqual(
    responses.get(2).result.tools.map((tool: { name: string }) => tool.name),
    ['comms_peers', 'comms_message', 'comms_ask', 'comms_inspect', 'comms_status'],
  );

  mcpProc.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
  await waitFor(() => responses.has(3), 4000, 'mcp comms_status');
  assert.equal(responses.get(3).result.isError, false);
  const statusParsed = JSON.parse(responses.get(3).result.content[0].text);
  assert.equal(statusParsed.connected, false);

  mcpProc.stdin.end();
  const exitCode = await new Promise<number | null>((resolveExit) => mcpProc.on('exit', resolveExit));
  assert.equal(exitCode, 0);
  assert.equal(readFileSync(sentinelPath, 'utf8'), 'must-stay');
  assert.equal(existsSync(join(callerRunDir, `pc-agy-${process.pid}`)), false);
});

test('runtime robustness: invalid payload does not brick session, oversized batch truncates under 96 KiB, and overlapping /clear binds immediately', async (t) => {
  const stateDir = join(root, `robust-state-${randomUUID()}`);
  const main = await connectPiPeer('main-robust');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  const agyId = randomUUID();
  const injections: string[] = [];
  const agy = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'robust-peer', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_creds, _title, content) => {
      injections.push(content);
      return {};
    },
  });
  t.after(async () => {
    await agy.stop();
  });

  await agy.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot, explicitConnect: true });
  await agy.receiveLiveCredentials({ conversationId: agyId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-robust' });
  const pair = await main.client.decidePair(agyId, 'remembered', 'robust check');
  main.runtime.syncPairStatus(pair, 'robust-peer');
  await waitFor(() => agy.getStatus().approvedPeers.includes(main.id), 4000, 'robust pair');
  await agy.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });

  // Send malformed payload over raw client -> AGY must NOT enter permanent RECOVERY_BLOCKED.
  await main.client.sendExact(agyId, undefined, { text: '{not valid json', messageId: randomUUID() }, 'live_only').catch(() => undefined);
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(agy.getStatus().holdReason, null, 'invalid incoming payload must not trigger recovery hold');

  // Re-ensure valid >128 KiB message still arrives and injects truncated under 96 KiB.
  const hugeBody = 'X'.repeat(140 * 1024);
  const bigSent = await main.runtime.send({
    to: agyId,
    subject: 'Huge brief',
    text: hugeBody,
  });
  assert.equal(bigSent.state, 'accepted');
  await waitFor(() => injections.length === 1, 5000, 'truncated large injection');
  assert.ok(Buffer.byteLength(injections[0], 'utf8') <= 96 * 1024, 'injected arg must stay <= 96 KiB');
  assert.match(injections[0], /Truncated for host CLI arg limit/);

  const inspected = await agy.toolInspect({ message: bigSent.message.id });
  assert.equal(inspected.ok, true);
  assert.equal((inspected.data as { message?: { text?: string } }).message?.text.length, hugeBody.length);

  // Message recorded while busy, then peer restarts after Pi revokes while offline -> must NOT flush.
  await agy.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  const pendingBeforeOfflineRevoke = await main.runtime.send({
    to: agyId,
    subject: 'Offline revoke check',
    text: 'MUST_NOT_FLUSH_AFTER_OFFLINE_REVOKE',
  });
  assert.equal(pendingBeforeOfflineRevoke.state, 'accepted');
  await waitFor(() => agy.getStatus().pendingWaiting >= 1, 2000, 'waiting before offline stop');
  await agy.stop();
  const revokedOffline = await main.client.decidePair(agyId, 'none', '');
  main.runtime.syncPairStatus(revokedOffline, 'robust-peer');

  const injectionsAfterRevoke: string[] = [];
  const agyReconnected = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'robust-peer', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_creds, _title, content) => {
      injectionsAfterRevoke.push(content);
      return {};
    },
  });
  t.after(async () => {
    await agyReconnected.stop();
  });
  await agyReconnected.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  await agyReconnected.receiveLiveCredentials({ conversationId: agyId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-re' });
  await agyReconnected.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });
  await new Promise((r) => setTimeout(r, 250));
  assert.equal(injectionsAfterRevoke.length, 0, 'revocation while offline must prevent injection on reconnect');

  // Overlapping /clear must bind newConvId and reset busy synchronously before disconnect settles;
  // unscoped hooks afterward must be ignored.
  await agyReconnected.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  assert.equal(agyReconnected.getStatus().busy, true);
  const nextId = randomUUID();
  const switchPromise = agyReconnected.handleHookEvent({ hookEventName: 'SessionStart', conversationId: nextId, cwd: repoRoot });
  assert.equal(agyReconnected.getStatus().conversationId, nextId, 'new conversation binds synchronously before old disconnect awaits');
  assert.equal(agyReconnected.getStatus().busy, false, 'busy resets immediately on switch');
  await switchPromise;

  await agyReconnected.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: null, cwd: repoRoot });
  assert.equal(agyReconnected.getStatus().busy, false, 'unscoped hook must not flip busy once bound');
});

test('paths, store, and CLI installer security boundaries', async (t) => {
  // resolveTempRunDir namespaces by pid and rejects >99-byte override socket paths.
  const validOverride = '/tmp/pc-r9';
  assert.equal(resolveTempRunDir(4242, { PI_COMMS_AGY_RUN_DIR: validOverride }), join(validOverride, 'pc-agy-4242'));
  assert.throws(
    () => resolveTempRunDir(4242, { PI_COMMS_AGY_RUN_DIR: join(root, 'x'.repeat(90)) }),
    /RUN_DIR_PATH_TOO_LONG/,
  );

  // formatBootstrapCommand preserves literal $VAR and spaces via shell single-quoting.
  const quotedCmd = formatBootstrapCommand('/opt/$HOME/bin/node', '/tmp/a b/bootstrap.mjs', '/tmp/c\'d/cred.fifo');
  assert.equal(quotedCmd, `'/opt/$HOME/bin/node' '/tmp/a b/bootstrap.mjs' '/tmp/c'\\''d/cred.fifo'`);

  // resolveSystemBin skips directory entries with X bit on PATH.
  const fakePathDir = join(root, 'bin-shadow');
  mkdirSync(join(fakePathDir, 'mkfifo'), { recursive: true, mode: 0o755 });
  const prevPath = process.env.PATH;
  process.env.PATH = fakePathDir;
  try {
    const resolvedMkfifo = resolveSystemBin('mkfifo', ['/usr/bin/mkfifo', '/bin/mkfifo']);
    assert.notEqual(resolvedMkfifo, join(fakePathDir, 'mkfifo'));
  } finally {
    process.env.PATH = prevPath;
  }

  // ensurePrivateDir rejects dangling symlinks cleanly as UNSAFE_RUN_DIR.
  const danglingLink = join(root, 'dangling-run-dir');
  symlinkSync(join(root, 'does-not-exist-target'), danglingLink);
  assert.throws(() => ensurePrivateDir(danglingLink), /UNSAFE_RUN_DIR/);

  // AgySessionStore corrupt log latches blockedReason and refuses subsequent append().
  const storeDir = join(root, `st-${randomUUID()}`);
  const cid = randomUUID();
  const convLog = join(storeDir, 'conversations', `${cid}.jsonl`);
  mkdirSync(join(storeDir, 'conversations'), { recursive: true });
  writeFileSync(convLog, '{bad-jsonl\n', 'utf8');
  const brokenStore = new AgySessionStore(storeDir, cid);
  const loaded = brokenStore.load();
  assert.equal(loaded.blocked, true);
  assert.throws(
    () => brokenStore.append({ kind: 'pause', value: true }),
    /RECOVERY_BLOCKED/,
  );

  // CLI installer protections: symlinked marker rejected even with --force; unmanaged bin preserved on uninstall.
  const fakeHome = join(root, `sec-home-${randomUUID()}`);
  const binDir = join(fakeHome, '.local/bin');
  const pluginDest = join(fakeHome, '.gemini/config/plugins/pi-comms');
  const realBin = join(binDir, 'pi-comms-agy');
  mkdirSync(binDir, { recursive: true });
  writeFileSync(realBin, '#!/bin/sh\necho npm-global\n', 'utf8');
  chmodSync(realBin, 0o755);

  const secEnv = {
    ...process.env,
    HOME: fakeHome,
    PI_COMMS_BROKER_DIR: join(root, `sec-b-${randomUUID()}`),
    PI_COMMS_AGY_BIN: '/nonexistent/agy',
  };

  // Plugin-only install followed by uninstall leaves pre-existing unmanaged bin untouched.
  await execFileAsync(process.execPath, [builtCliPath, 'install'], { env: secEnv });
  assert.ok(lstatSync(pluginDest).isSymbolicLink());
  await execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: secEnv });
  assert.equal(existsSync(pluginDest), false);
  assert.equal(readFileSync(realBin, 'utf8'), '#!/bin/sh\necho npm-global\n');

  // Foreign dir containing a symlinked .pi-comms-install.json must be rejected even with --force.
  const legitMarker = join(root, 'legit-marker.json');
  writeFileSync(legitMarker, JSON.stringify({ managedBy: 'pi-comms-agy', version: '0.3.0', mode: 'copy' }), 'utf8');
  mkdirSync(pluginDest, { recursive: true });
  symlinkSync(legitMarker, join(pluginDest, '.pi-comms-install.json'));
  writeFileSync(join(pluginDest, 'user-secret.txt'), 'keep-me', 'utf8');
  await assert.rejects(() =>
    execFileAsync(process.execPath, [builtCliPath, 'uninstall', '--force'], { env: secEnv }),
  );
  assert.equal(readFileSync(join(pluginDest, 'user-secret.txt'), 'utf8'), 'keep-me');

  // parseLaunchArgs guards & -- end-of-options forwarding.
  await assert.rejects(() => execFileAsync(process.execPath, [builtCliPath, '--name', '--model', 'x'], { env: secEnv }));
  await assert.rejects(() => execFileAsync(process.execPath, [builtCliPath, '--name='], { env: secEnv }));
  await assert.rejects(
    () => execFileAsync(process.execPath, [builtCliPath, '-i', '--model', 'x'], { env: secEnv }),
    (err: { stderr?: string }) =>
      Boolean(err.stderr?.includes('--initial-prompt=...')) && !Boolean(err.stderr?.includes('-i=...')),
  );

  // install --link-bin over an existing matching symlink (no marker or stale marker) must NOT claim ownership;
  // install --link-bin with symlinked ~/.gemini/config must preserve permissions and succeed.
  const symHome = join(root, `sym-home-${randomUUID()}`);
  const symConfigReal = join(root, `real-gemini-cfg-${randomUUID()}`);
  mkdirSync(join(symHome, '.gemini'), { recursive: true });
  mkdirSync(join(symHome, '.local/bin'), { recursive: true });
  mkdirSync(symConfigReal, { recursive: true, mode: 0o755 });
  chmodSync(symConfigReal, 0o755);
  symlinkSync(symConfigReal, join(symHome, '.gemini/config'));
  const preExistingBin = join(symHome, '.local/bin/pi-comms-agy');
  symlinkSync(builtCliPath, preExistingBin);
  const symEnv = {
    ...secEnv,
    HOME: symHome,
  };
  await execFileAsync(process.execPath, [builtCliPath, 'install', '--link-bin'], { env: symEnv });
  assert.equal(existsSync(join(symHome, '.gemini/config/.pi-comms-bin.json')), false, 'must not claim unmanaged matching symlink');
  assert.equal(lstatSync(symConfigReal).mode & 0o777, 0o755, 'must not chmod shared config directory');
  await execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: symEnv });
  assert.equal(existsSync(join(symHome, '.gemini/config/plugins/pi-comms')), false);
  assert.ok(lstatSync(preExistingBin).isSymbolicLink(), 'uninstall must preserve pre-existing unmanaged matching symlink');

  // Stale .pi-comms-bin.json pointing to a different target must NOT be reclaimed when matching symlink exists.
  const staleMetaPath = join(symConfigReal, '.pi-comms-bin.json');
  const staleTarget = join(root, 'other-pi-comms-cli.js');
  writeFileSync(staleMetaPath, JSON.stringify({ managedBy: 'pi-comms-agy', binLink: resolve(preExistingBin), target: staleTarget }), 'utf8');
  await execFileAsync(process.execPath, [builtCliPath, 'install', '--link-bin'], { env: symEnv });
  assert.equal(JSON.parse(readFileSync(staleMetaPath, 'utf8')).target, staleTarget, 'stale marker must not be overwritten');
  await assert.rejects(() => execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: symEnv }));
  assert.ok(lstatSync(preExistingBin).isSymbolicLink(), 'uninstall without --force must refuse to remove symlink covered only by stale marker');

  // Fresh install --link-bin through symlinked .gemini/config creates binary, marker (writeAtomicPrivateFile), and preserves 0755.
  rmSync(preExistingBin, { force: true });
  rmSync(staleMetaPath, { force: true });
  await execFileAsync(process.execPath, [builtCliPath, 'install', '--link-bin'], { env: symEnv });
  assert.equal(JSON.parse(readFileSync(staleMetaPath, 'utf8')).target, resolve(builtCliPath));
  assert.equal(lstatSync(symConfigReal).mode & 0o777, 0o755);
  await execFileAsync(process.execPath, [builtCliPath, 'uninstall'], { env: symEnv });
  assert.equal(existsSync(preExistingBin), false);
  assert.equal(existsSync(staleMetaPath), false);

  const argRecorder = join(root, 'echo-agy.mjs');
  writeFileSync(
    argRecorder,
    '#!/usr/bin/env node\nimport { writeFileSync } from "node:fs"; writeFileSync(process.env.OUT_ARGS, JSON.stringify(process.argv.slice(2)));\n',
    'utf8',
  );
  chmodSync(argRecorder, 0o755);
  const outArgsPath = join(root, 'recorded-args.json');
  await execFileAsync(process.execPath, [builtCliPath, '--name', 'w1', '--', '--name', 'literal-after-dashdash'], {
    env: { ...secEnv, PI_COMMS_AGY_BIN: argRecorder, OUT_ARGS: outArgsPath },
  });
  const captured = JSON.parse(readFileSync(outArgsPath, 'utf8')) as string[];
  assert.deepEqual(captured, ['-i', '/comms-connect', '--name', 'literal-after-dashdash']);

  await execFileAsync(process.execPath, [builtCliPath, '--initial-prompt=-bullet'], {
    env: { ...secEnv, PI_COMMS_AGY_BIN: argRecorder, OUT_ARGS: outArgsPath },
  });
  const capturedDashPrompt = JSON.parse(readFileSync(outArgsPath, 'utf8')) as string[];
  assert.deepEqual(capturedDashPrompt, ['-i', '/comms-connect\n\n-bullet']);
});

test('Round 2 fixes: claim reload prevents duplicate resume, non-UUID pair_update ignored, outbound hold quarantines, structured/NUL bounded, backoff preserved, and lost /clear IPC reconciled', async (t) => {
  const { spawn } = await import('node:child_process');
  const main = await connectPiPeer('main-r2');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  // 1. Oversized structured + subject (>128 KiB) + NUL byte stays <= 96 KiB & NUL-free; backoff delay preserved.
  const stateDir1 = join(root, `r2-s1-${randomUUID()}`);
  const convId1 = randomUUID();
  const idleCallTimes: number[] = [];
  let idleAttempt = 0;
  const injectedArgs: string[] = [];
  const a1 = new AgyCommsAdapter({
    stateDir: stateDir1,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'r2-peer-1', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      idleAttempt += 1;
      idleCallTimes.push(Date.now());
      return idleAttempt >= 2;
    },
    injectMessage: async (_creds, _title, content) => {
      injectedArgs.push(content);
      return {};
    },
  });
  t.after(async () => {
    await a1.stop();
  });

  await a1.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convId1, cwd: repoRoot, explicitConnect: true });
  await a1.receiveLiveCredentials({ conversationId: convId1, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r2-1' });
  const p1 = await main.client.decidePair(convId1, 'remembered', 'r2 test');
  main.runtime.syncPairStatus(p1, 'r2-peer-1');
  await waitFor(() => a1.getStatus().approvedPeers.includes(main.id), 4000, 'r2 pair');
  await a1.handleHookEvent({ hookEventName: 'Stop', conversationId: convId1, cwd: repoRoot });

  // Non-UUID rogue peer pair_update must be ignored without latching RECOVERY_BLOCKED.
  const rogue = new IntercomClient();
  t.after(async () => {
    await rogue.disconnect().catch(() => undefined);
  });
  await connect(
    'rogue-non-uuid-peer',
    {
      name: 'rogue',
      cwd: repoRoot,
      model: 'pi-test',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
      acknowledgesReceipts: true,
    },
    rogue,
    builtBrokerUrl,
  );
  await rogue.decidePair(convId1, 'none', '');
  await new Promise((r) => setTimeout(r, 120));
  assert.equal(a1.getStatus().holdReason, null, 'non-UUID pair_update must not quarantine');
  assert.equal(a1.getStatus().connected, true);

  // Send 140 KiB subject + 140 KiB structured + NUL in text; Stop triggers waitUntilIdle false once -> 600ms backoff.
  await a1.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convId1, cwd: repoRoot });
  const bigStructSent = await main.runtime.send({
    to: convId1,
    subject: `S-${'B'.repeat(130 * 1024)}`,
    text: 'hello\0world',
    structured: { big: 'Z'.repeat(140 * 1024) },
  });
  assert.equal(bigStructSent.state, 'accepted');
  await waitFor(() => a1.getStatus().pendingWaiting >= 1, 2000, 'big struct waiting');
  await a1.handleHookEvent({ hookEventName: 'Stop', conversationId: convId1, cwd: repoRoot });
  await waitFor(() => injectedArgs.length === 1, 5000, 'bounded structured injection');
  assert.ok(idleCallTimes.length >= 2);
  assert.ok(idleCallTimes[1] - idleCallTimes[0] >= 500, `expected >=500ms backoff, got ${idleCallTimes[1] - idleCallTimes[0]}ms`);
  assert.ok(Buffer.byteLength(injectedArgs[0], 'utf8') <= 96 * 1024);
  assert.equal(injectedArgs[0].includes('\0'), false, 'injected arg must strip NUL bytes');
  assert.match(injectedArgs[0], /Payload too large for host CLI argument/);
  assert.equal(a1.getStatus().pendingUncertain, 0);

  // 2. Duplicate resume (E_SESSION_HELD -> owner hands off waiting message & stops -> second wins claim, reloads journal, zero double delivery).
  const dupStateDir = join(root, `r2-dup-${randomUUID()}`);
  const dupId = randomUUID();
  const injOwner: string[] = [];
  const injSecond: string[] = [];
  const ownerAdapter = new AgyCommsAdapter({
    stateDir: dupStateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'dup-peer', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_c, _t, body) => {
      injOwner.push(body);
      return {};
    },
  });
  await ownerAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: dupId, cwd: repoRoot, explicitConnect: true });
  await ownerAdapter.receiveLiveCredentials({ conversationId: dupId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-dup-1' });
  const pDup = await main.client.decidePair(dupId, 'remembered', 'dup resume');
  main.runtime.syncPairStatus(pDup, 'dup-peer');
  await waitFor(() => ownerAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'dup pair');

  await ownerAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: dupId, cwd: repoRoot });
  const msgDup = await main.runtime.send({ to: dupId, subject: 'Single delivery', text: 'DELIVER_EXACTLY_ONCE' });
  assert.equal(msgDup.state, 'accepted');
  await waitFor(() => ownerAdapter.getStatus().pendingWaiting === 1, 2000, 'owner has waiting msg');

  // Second process tries to connect while owner still holds UUID -> hits E_SESSION_HELD, holds stale waiting in memory initially.
  const secondAdapter = new AgyCommsAdapter({
    stateDir: dupStateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'dup-peer', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async (_c, _t, body) => {
      injSecond.push(body);
      return {};
    },
  });
  t.after(async () => {
    await ownerAdapter.stop().catch(() => undefined);
    await secondAdapter.stop().catch(() => undefined);
  });
  await secondAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: dupId, cwd: repoRoot });
  await assert.rejects(
    () => secondAdapter.receiveLiveCredentials({ conversationId: dupId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-dup-2' }),
    (err: { code?: string }) => err.code === 'E_SESSION_HELD',
  );

  // First owner finishes Turn and delivers + exits.
  await ownerAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: dupId, cwd: repoRoot });
  await waitFor(() => injOwner.length === 1, 4000, 'owner delivers once');
  await ownerAdapter.stop();

  // Second wins broker claim now -> must reload journal on claim and NOT deliver again.
  await secondAdapter.receiveLiveCredentials({ conversationId: dupId, lsAddress: '127.0.0.1:1', csrfToken: 'tok-dup-2b' });
  await secondAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: dupId, cwd: repoRoot });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(injSecond.length, 0, 'second resume must reload journal on winning claim and avoid duplicate injection');

  // 3. Outbound journal failure in toolMessage immediately quarantines connection (EISDIR works even as UID 0).
  const errLogPath = join(stateDir1, 'conversations', `${convId1}.jsonl`);
  rmSync(errLogPath, { force: true });
  mkdirSync(errLogPath);
  t.after(() => {
    try {
      rmSync(errLogPath, { recursive: true, force: true });
    } catch {}
  });
  const writeFailRes = await a1.toolMessage({ to: main.id, subject: 'Fail disk', text: 'should quarantine' });
  assert.equal(writeFailRes.ok, false);
  assert.ok(a1.getStatus().holdReason, 'failed append must latch holdReason');
  assert.equal(a1.getStatus().connected, false, 'failed outbound journal write must quarantine connection immediately');

  // 4. Dropped /clear SessionStart IPC is recovered via hook-state.json reconciliation in mcp.js.
  const recRunParent = join(shortRunRoot, 'rec-r');
  mkdirSync(recRunParent, { recursive: true });
  const recEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: recRunParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `rec-b-${randomUUID()}`),
  };
  const mcpRec = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: recEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpRec.kill('SIGKILL');
    } catch {}
  });

  const recResponses = new Map<number, any>();
  let recBuf = '';
  mcpRec.stdout.on('data', (chunk) => {
    recBuf += chunk.toString('utf8');
    let nl;
    while ((nl = recBuf.indexOf('\n')) !== -1) {
      const line = recBuf.slice(0, nl).trim();
      recBuf = recBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') recResponses.set(msg.id, msg);
    }
  });
  mcpRec.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => recResponses.has(1), 4000, 'rec init');
  mcpRec.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const firstConv = randomUUID();
  const secondConv = randomUUID();
  await runHook({ hookEventName: 'SessionStart', conversationId: firstConv, cwd: repoRoot }, recEnv);
  mcpRec.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
  await waitFor(() => recResponses.has(2), 4000, 'rec status 1');
  assert.equal(JSON.parse(recResponses.get(2).result.content[0].text).conversationId, firstConv);

  // Simulate dropped SessionStart IPC for /clear: write hook-state.json with secondConv ONLY on disk.
  const recFiles = getTempRunFiles(resolveTempRunDir(process.pid, recEnv));
  writeAtomicPrivateJson(recFiles.hookStatePath, {
    hookEventName: 'SessionStart',
    conversationId: secondConv,
    cwd: repoRoot,
    explicitConnect: false,
    optInAuthorizedConvId: null,
    updatedAt: new Date(Date.now() + 1000).toISOString(),
  });
  mcpRec.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
  await waitFor(() => recResponses.has(3), 4000, 'rec status 2');
  const stAfterCleared = JSON.parse(recResponses.get(3).result.content[0].text);
  assert.equal(stAfterCleared.conversationId, secondConv, 'lost /clear SessionStart IPC must reconcile from hook-state.json');
  assert.equal(stAfterCleared.bootstrapCommand, null);

  mcpRec.stdin.end();
  await new Promise((resolveExit) => mcpRec.on('exit', resolveExit));
});

test('Round 3 fixes: claim-before-write on losing resume, beforeFlush /clear fencing, late fenced snapshot ignored, and idle backoff survives concurrent flush', async (t) => {
  const main = await connectPiPeer('main-r3');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  // 1. Losing duplicate resume must not write sending/rejected into the winner's journal on toolMessage or toolAsk.
  const dupStateDir3 = join(root, `r3-dup-${randomUUID()}`);
  const dupConv3 = randomUUID();
  const winner3 = new AgyCommsAdapter({
    stateDir: dupStateDir3,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'winner-3', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => ({}),
  });
  const loser3 = new AgyCommsAdapter({
    stateDir: dupStateDir3,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'loser-3', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => ({}),
  });
  t.after(async () => {
    await winner3.stop().catch(() => undefined);
    await loser3.stop().catch(() => undefined);
  });

  await winner3.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: dupConv3, cwd: repoRoot, explicitConnect: true });
  await winner3.receiveLiveCredentials({ conversationId: dupConv3, lsAddress: '127.0.0.1:1', csrfToken: 'tok-w3' });
  const p3 = await main.client.decidePair(dupConv3, 'remembered', 'r3 dup');
  main.runtime.syncPairStatus(p3, 'winner-3');
  await waitFor(() => winner3.getStatus().approvedPeers.includes(main.id), 4000, 'r3 dup pair');

  await loser3.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: dupConv3, cwd: repoRoot });
  const logFile3 = join(dupStateDir3, 'conversations', `${dupConv3}.jsonl`);
  const beforeLines = existsSync(logFile3) ? readFileSync(logFile3, 'utf8').trim().split('\n').filter(Boolean) : [];

  const loserMsg = await loser3.toolMessage({ to: main.id, subject: 'Conflict msg', text: 'must not touch journal' });
  assert.equal(loserMsg.ok, false);
  assert.equal(loserMsg.error?.code, 'E_SESSION_HELD');

  const loserAsk = await loser3.toolAsk({
    requests: [{ to: main.id, subject: 'Conflict ask', text: 'must not touch journal' }],
    timeoutSeconds: 1,
  });
  assert.equal(loserAsk.ok, false);
  assert.equal(loserAsk.error?.code, 'E_SESSION_HELD');

  const afterLines = existsSync(logFile3) ? readFileSync(logFile3, 'utf8').trim().split('\n').filter(Boolean) : [];
  assert.deepEqual(afterLines, beforeLines, 'losing resume sends must not mutate winner journal');
  assert.equal(winner3.getStatus().connected, true);

  // 2. Dropped /clear reconciled via beforeFlush stops in-flight flushPendingInjections before offered/injectFn,
  //    and late Stop/snapshot events for the fenced conversation are ignored.
  const clearStateDir = join(root, `r3-clear-${randomUUID()}`);
  const convA = randomUUID();
  const convB = randomUUID();
  let clearInjectCount = 0;
  let clearOnDiskPending = false;
  let bfAdapter!: AgyCommsAdapter;
  bfAdapter = new AgyCommsAdapter({
    stateDir: clearStateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'clear-a', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      clearOnDiskPending = true;
      return true;
    },
    beforeFlush: async () => {
      if (clearOnDiskPending) {
        clearOnDiskPending = false;
        await bfAdapter.fenceAndSwitch(convA, convB);
      }
    },
    injectMessage: async () => {
      clearInjectCount += 1;
      return {};
    },
  });
  t.after(async () => {
    await bfAdapter.stop().catch(() => undefined);
  });

  await bfAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convA, cwd: repoRoot, explicitConnect: true });
  await bfAdapter.receiveLiveCredentials({ conversationId: convA, lsAddress: '127.0.0.1:1', csrfToken: 'tok-ca' });
  const pClear = await main.client.decidePair(convA, 'remembered', 'r3 clear');
  main.runtime.syncPairStatus(pClear, 'clear-a');
  await waitFor(() => bfAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r3 clear pair');

  await bfAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convA, cwd: repoRoot });
  const clearMsg = await main.runtime.send({ to: convA, subject: 'Do not inject', text: 'stale after clear' });
  assert.equal(clearMsg.state, 'accepted');
  await waitFor(() => bfAdapter.getStatus().pendingWaiting === 1, 2000, 'convA waiting msg');
  await bfAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: convA, cwd: repoRoot });
  await waitFor(() => bfAdapter.getStatus().conversationId === convB, 4000, 'beforeFlush switched to convB');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(clearInjectCount, 0, 'beforeFlush switch during idle wait must abort host injection');
  const convALog = readFileSync(join(clearStateDir, 'conversations', `${convA}.jsonl`), 'utf8');
  assert.equal(convALog.includes('"offered"'), false, 'must not record offered after /clear');

  // Late Stop / snapshot referencing fenced convA must not clear busy state or switch away from convB.
  await bfAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: convB, cwd: repoRoot });
  assert.equal(bfAdapter.getStatus().busy, true);
  await bfAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: convA, cwd: '/tmp/wrong', fromHostSnapshot: true });
  assert.equal(bfAdapter.getStatus().conversationId, convB);
  assert.equal(bfAdapter.getStatus().busy, true, 'late fenced Stop must not clear new conversation busy flag');

  // 3. Concurrent incoming messages during & after failed idle poll preserve >= 500ms backoff.
  const backoffStateDir = join(root, `r3-backoff-${randomUUID()}`);
  const boConv = randomUUID();
  const boTimes: number[] = [];
  const boBodies: string[] = [];
  let boPoll = 0;
  let boSentSecond = false;
  let boAdapter!: AgyCommsAdapter;
  boAdapter = new AgyCommsAdapter({
    stateDir: backoffStateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'bo-peer', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      boPoll += 1;
      boTimes.push(Date.now());
      if (boPoll === 1) {
        if (!boSentSecond) {
          boSentSecond = true;
          await main.runtime.send({ to: boConv, subject: 'Concurrent 2', text: 'DURING_WAIT' });
          await new Promise((r) => setTimeout(r, 40));
        }
        return false;
      }
      return true;
    },
    injectMessage: async (_c, _t, body) => {
      boBodies.push(body);
      return {};
    },
  });
  t.after(async () => {
    await boAdapter.stop().catch(() => undefined);
  });

  await boAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: boConv, cwd: repoRoot, explicitConnect: true });
  await boAdapter.receiveLiveCredentials({ conversationId: boConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-bo' });
  const pBo = await main.client.decidePair(boConv, 'remembered', 'r3 bo');
  main.runtime.syncPairStatus(pBo, 'bo-peer');
  await waitFor(() => boAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r3 bo pair');

  await boAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: boConv, cwd: repoRoot });
  await main.runtime.send({ to: boConv, subject: 'Initial 1', text: 'FIRST_MSG' });
  await waitFor(() => boAdapter.getStatus().pendingWaiting === 1, 2000, 'bo initial waiting');
  await boAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: boConv, cwd: repoRoot });
  await waitFor(() => boPoll === 1, 2000, 'bo poll 1 started');
  // Also send a 3rd message shortly after poll 1 arms its 600ms timer.
  setTimeout(() => {
    void main.runtime.send({ to: boConv, subject: 'Concurrent 3', text: 'AFTER_ARM' }).catch(() => undefined);
  }, 80);

  await waitFor(() => boBodies.length >= 1, 5000, 'bo delivered after backoff');
  assert.ok(boTimes.length >= 2);
  assert.ok(boTimes[1] - boTimes[0] >= 500, `expected >=500ms backoff despite concurrent msgs, got ${boTimes[1] - boTimes[0]}ms`);
});

test('Round 4 fixes: late Stop vs /clear race, busy reconcile, non-starving flush, wakeup epoch, reconnect handoff, quarantine emit, and resolvePeer UUID filter', async (t) => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');
  const main = await connectPiPeer('main-r4');
  t.after(async () => {
    await main.client.disconnect().catch(() => undefined);
  });

  // 1a. hook.ts refuses to let late Stop(A) overwrite hook-state.json after SessionStart(B).
  const r4RunParent = join(shortRunRoot, 'r4-h');
  mkdirSync(r4RunParent, { recursive: true });
  const r4Env = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: r4RunParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r4-hb-${randomUUID()}`),
  };
  const mcpHook = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: r4Env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpHook.kill('SIGKILL');
    } catch {}
  });
  const hookResps = new Map<number, any>();
  let hookBuf = '';
  mcpHook.stdout.on('data', (chunk) => {
    hookBuf += chunk.toString('utf8');
    let nl;
    while ((nl = hookBuf.indexOf('\n')) !== -1) {
      const line = hookBuf.slice(0, nl).trim();
      hookBuf = hookBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') hookResps.set(msg.id, msg);
    }
  });
  mcpHook.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => hookResps.has(1), 4000, 'r4 hook init');
  mcpHook.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const convH1 = randomUUID();
  const convH2 = randomUUID();
  const r4Files = getTempRunFiles(resolveTempRunDir(process.pid, r4Env));
  await runHook({ hookEventName: 'SessionStart', conversationId: convH1, cwd: repoRoot }, r4Env);
  await runHook({ hookEventName: 'SessionStart', conversationId: convH2, cwd: repoRoot }, r4Env);
  const hsAfterSwitch = JSON.parse(readFileSync(r4Files.hookStatePath, 'utf8'));
  assert.equal(hsAfterSwitch.conversationId, convH2);
  assert.ok(Array.isArray(hsAfterSwitch.fencedConversationIds) && hsAfterSwitch.fencedConversationIds.includes(convH1));

  await runHook({ hookEventName: 'Stop', conversationId: convH1, cwd: repoRoot }, r4Env);
  const hsAfterLateStop = JSON.parse(readFileSync(r4Files.hookStatePath, 'utf8'));
  assert.equal(hsAfterLateStop.conversationId, convH2, 'late Stop(A) must not overwrite SessionStart(B) disk snapshot');
  mcpHook.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
  await waitFor(() => hookResps.has(2), 4000, 'r4 hook status');
  assert.equal(JSON.parse(hookResps.get(2).result.content[0].text).conversationId, convH2);
  mcpHook.stdin.end();
  await new Promise((r) => mcpHook.on('exit', r));

  // 1b. mcp.ts applies queued SessionStart(B) even if Stop(A) wrote a newer timestamp on disk first.
  const raceRunParent = join(shortRunRoot, 'r4-race');
  mkdirSync(raceRunParent, { recursive: true });
  const raceEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: raceRunParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r4-rb-${randomUUID()}`),
  };
  const mcpRace = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: raceEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpRace.kill('SIGKILL');
    } catch {}
  });
  const raceResps = new Map<number, any>();
  let raceBuf = '';
  mcpRace.stdout.on('data', (chunk) => {
    raceBuf += chunk.toString('utf8');
    let nl;
    while ((nl = raceBuf.indexOf('\n')) !== -1) {
      const line = raceBuf.slice(0, nl).trim();
      raceBuf = raceBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') raceResps.set(msg.id, msg);
    }
  });
  mcpRace.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => raceResps.has(1), 4000, 'r4 race init');
  mcpRace.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  const convC = randomUUID();
  const convD = randomUUID();
  await runHook({ hookEventName: 'SessionStart', conversationId: convC, cwd: repoRoot }, raceEnv);
  mcpRace.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
  await waitFor(() => raceResps.has(2), 4000, 'r4 race status C');
  assert.equal(JSON.parse(raceResps.get(2).result.content[0].text).conversationId, convC);

  const raceFiles = getTempRunFiles(resolveTempRunDir(process.pid, raceEnv));
  writeAtomicPrivateJson(raceFiles.hookStatePath, {
    hookEventName: 'Stop',
    conversationId: convC,
    cwd: repoRoot,
    explicitConnect: false,
    optInAuthorizedConvId: null,
    updatedAt: new Date(Date.now() + 5000).toISOString(),
  });
  await new Promise<void>((resolveIpc, rejectIpc) => {
    const sock = net.createConnection(raceFiles.ipcSockPath);
    sock.on('error', rejectIpc);
    sock.on('connect', () => {
      sock.end(
        JSON.stringify({
          hookEventName: 'SessionStart',
          conversationId: convD,
          cwd: repoRoot,
          fencedConversationIds: [convC],
          updatedAt: new Date(Date.now() + 1000).toISOString(),
        }) + '\n',
        () => resolveIpc(),
      );
    });
  });
  let racePollId = 3;
  let raceStatusD: any = null;
  await waitFor(async () => {
    const id = racePollId++;
    mcpRace.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
    await waitFor(() => raceResps.has(id), 2000, `r4 race status ${id}`);
    raceStatusD = JSON.parse(raceResps.get(id).result.content[0].text);
    return raceStatusD.conversationId === convD && raceStatusD.fencedConversations.includes(convC);
  }, 4000, 'r4 race status D');
  assert.equal(raceStatusD.conversationId, convD, 'queued SessionStart(B) must still win despite newer Stop(A) on disk');
  assert.ok(raceStatusD.fencedConversations.includes(convC));
  mcpRace.stdin.end();
  await new Promise((r) => mcpRace.on('exit', r));

  // 2. Dropped Stop IPC recovers autonomously via busyReconcileTimer.
  const recBusyDir = join(root, `r4-busy-${randomUUID()}`);
  const recBusyConv = randomUUID();
  let diskStopReady = false;
  const recBusyInj: string[] = [];
  let recBusyAdapter!: AgyCommsAdapter;
  recBusyAdapter = new AgyCommsAdapter({
    stateDir: recBusyDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    busyReconcileIntervalMs: 40,
    getConvMeta: async () => ({ title: 'r4-busy', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    beforeFlush: async () => {
      if (diskStopReady) {
        diskStopReady = false;
        await recBusyAdapter.handleHookEvent({
          hookEventName: 'Stop',
          conversationId: recBusyConv,
          cwd: repoRoot,
          fromHostSnapshot: true,
        });
      }
    },
    injectMessage: async (_c, _t, body) => {
      recBusyInj.push(body);
      return {};
    },
  });
  t.after(async () => {
    await recBusyAdapter.stop().catch(() => undefined);
  });
  await recBusyAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: recBusyConv, cwd: repoRoot, explicitConnect: true });
  await recBusyAdapter.receiveLiveCredentials({ conversationId: recBusyConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r4-busy' });
  const pRecBusy = await main.client.decidePair(recBusyConv, 'remembered', 'r4 busy');
  main.runtime.syncPairStatus(pRecBusy, 'r4-busy');
  await waitFor(() => recBusyAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r4 busy pair');

  await recBusyAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: recBusyConv, cwd: repoRoot });
  await main.runtime.send({ to: recBusyConv, subject: 'Busy recover', text: 'RECOVER_DROPPED_STOP' });
  await waitFor(() => recBusyAdapter.getStatus().pendingWaiting === 1, 2000, 'r4 busy waiting');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(recBusyInj.length, 0);
  diskStopReady = true;
  await waitFor(() => recBusyInj.length === 1, 3000, 'busyReconcileTimer recovers dropped Stop');

  // 3. Sustained incoming traffic <150ms apart must not starve idle delivery.
  const starveDir = join(root, `r4-starve-${randomUUID()}`);
  const starveConv = randomUUID();
  let firstInjectAt = 0;
  const starveAdapter = new AgyCommsAdapter({
    stateDir: starveDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'r4-starve', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => {
      if (!firstInjectAt) firstInjectAt = Date.now();
      return {};
    },
  });
  t.after(async () => {
    await starveAdapter.stop().catch(() => undefined);
  });
  await starveAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: starveConv, cwd: repoRoot, explicitConnect: true });
  await starveAdapter.receiveLiveCredentials({ conversationId: starveConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r4-starve' });
  const pStarve = await main.client.decidePair(starveConv, 'remembered', 'r4 starve');
  main.runtime.syncPairStatus(pStarve, 'r4-starve');
  await waitFor(() => starveAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r4 starve pair');
  await starveAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: starveConv, cwd: repoRoot });
  await new Promise((r) => setTimeout(r, 220));

  let streamCount = 0;
  let countAtFirstInject = 0;
  const streamTimer = setInterval(() => {
    streamCount += 1;
    void main.runtime.send({ to: starveConv, subject: `S-${streamCount}`, text: 'stream' }).catch(() => undefined);
    if (firstInjectAt && !countAtFirstInject) {
      countAtFirstInject = streamCount;
    }
    if (streamCount >= 24 || countAtFirstInject > 0) {
      clearInterval(streamTimer);
    }
  }, 60);
  t.after(() => clearInterval(streamTimer));
  await waitFor(() => firstInjectAt > 0, 4000, 'first injection during sustained traffic');
  assert.ok((countAtFirstInject || streamCount) < 15, `expected flush before stream ended (sent=${countAtFirstInject || streamCount})`);

  // 4. In-flight failing idle poll must not override concurrent Stop immediate wakeup.
  const epochDir = join(root, `r4-epoch-${randomUUID()}`);
  const epochConv = randomUUID();
  let epochPoll = 0;
  let releasePoll1!: () => void;
  const poll1Gate = new Promise<void>((r) => {
    releasePoll1 = r;
  });
  let poll1Entered = false;
  let poll2Time = 0;
  const epochInj: string[] = [];
  const epochAdapter = new AgyCommsAdapter({
    stateDir: epochDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'r4-epoch', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      epochPoll += 1;
      if (epochPoll === 1) {
        poll1Entered = true;
        await poll1Gate;
        return false;
      }
      poll2Time = Date.now();
      return true;
    },
    injectMessage: async (_c, _t, body) => {
      epochInj.push(body);
      return {};
    },
  });
  t.after(async () => {
    releasePoll1?.();
    await epochAdapter.stop().catch(() => undefined);
  });
  await epochAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: epochConv, cwd: repoRoot, explicitConnect: true });
  await epochAdapter.receiveLiveCredentials({ conversationId: epochConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r4-epoch' });
  const pEpoch = await main.client.decidePair(epochConv, 'remembered', 'r4 epoch');
  main.runtime.syncPairStatus(pEpoch, 'r4-epoch');
  await waitFor(() => epochAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r4 epoch pair');
  await epochAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: epochConv, cwd: repoRoot });
  await main.runtime.send({ to: epochConv, subject: 'Wake', text: 'WAKE_FAST' });
  await waitFor(() => poll1Entered, 3000, 'epoch poll 1 entered');

  await epochAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: epochConv, cwd: repoRoot });
  const poll1ReleasedAt = Date.now();
  releasePoll1();
  await waitFor(() => epochInj.length === 1, 3000, 'epoch poll 2 injected');
  assert.ok(poll2Time - poll1ReleasedAt < 450, `Stop wakeup delayed by stale backoff (${poll2Time - poll1ReleasedAt}ms)`);

  // 5. Broker disconnect & reconnect during injectFn clears pendingUncertain on the live replacement runtime.
  const reconnDir = join(root, `r4-reconn-${randomUUID()}`);
  const reconnConv = randomUUID();
  let insideInject = false;
  let releaseInject!: () => void;
  const injectGate = new Promise<void>((r) => {
    releaseInject = r;
  });
  const reconnAdapter = new AgyCommsAdapter({
    stateDir: reconnDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'r4-reconn', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => {
      insideInject = true;
      await injectGate;
      return {};
    },
  });
  t.after(async () => {
    releaseInject?.();
    await reconnAdapter.stop().catch(() => undefined);
  });
  await reconnAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: reconnConv, cwd: repoRoot, explicitConnect: true });
  await reconnAdapter.receiveLiveCredentials({ conversationId: reconnConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r4-reconn' });
  const pReconn = await main.client.decidePair(reconnConv, 'remembered', 'r4 reconn');
  main.runtime.syncPairStatus(pReconn, 'r4-reconn');
  await waitFor(() => reconnAdapter.getStatus().approvedPeers.includes(main.id), 4000, 'r4 reconn pair');
  await reconnAdapter.handleHookEvent({ hookEventName: 'Stop', conversationId: reconnConv, cwd: repoRoot });
  await main.runtime.send({ to: reconnConv, subject: 'Mid-inject drop', text: 'HANDOFF_AFTER_RECONNECT' });
  await waitFor(() => insideInject, 3000, 'entered injectFn');

  const sock = (reconnAdapter as unknown as { client?: { socket?: { destroy: () => void } } }).client?.socket;
  assert.ok(sock, 'expected active broker socket before simulated drop');
  sock.destroy();
  await waitFor(
    () => reconnAdapter.getStatus().connected === true && reconnAdapter.getStatus().pendingUncertain === 1,
    5000,
    'reconnected with offered uncertain item',
  );
  releaseInject();
  await waitFor(() => reconnAdapter.getStatus().pendingUncertain === 0, 3000, 'handedOff cleared pendingUncertain on new runtime');

  // 6a. quarantineHeldConnection emits connected: false via onStateChange on outbound toolMessage write failure.
  // 6b. resolvePeer ignores non-UUID live session with matching display name (no AMBIGUOUS_PEER).
  const emittedStates: Array<{ connected: boolean; holdReason: string | null }> = [];
  const qDir = join(root, `r4-q-${randomUUID()}`);
  const qConv = randomUUID();
  const dupeDisplayName = `shared-peer-name-${randomUUID()}`;
  const namedUuidPeer = await connectPiPeer(dupeDisplayName);
  const nonUuidSameName = new IntercomClient();
  t.after(async () => {
    await namedUuidPeer.client.disconnect().catch(() => undefined);
    await nonUuidSameName.disconnect().catch(() => undefined);
  });
  await connect(
    `non-uuid-${randomUUID()}`,
    {
      name: dupeDisplayName,
      cwd: repoRoot,
      model: 'pi-test',
      pid: process.pid,
      startedAt: Date.now(),
      lastActivity: Date.now(),
      runtimeId: randomUUID(),
      pairConsentV1: true,
      durableMailboxV1: true,
      acknowledgesReceipts: true,
    },
    nonUuidSameName,
    builtBrokerUrl,
  );
  const qAdapter = new AgyCommsAdapter({
    stateDir: qDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'r4-q', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => true,
    injectMessage: async () => ({}),
    onStateChange: (s) => emittedStates.push({ connected: s.connected, holdReason: s.holdReason }),
  });
  t.after(async () => {
    await qAdapter.stop().catch(() => undefined);
  });
  await qAdapter.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: qConv, cwd: repoRoot, explicitConnect: true });
  await qAdapter.receiveLiveCredentials({ conversationId: qConv, lsAddress: '127.0.0.1:1', csrfToken: 'tok-r4-q' });
  const pNamed = await namedUuidPeer.client.decidePair(qConv, 'remembered', 'r4 name filter');
  namedUuidPeer.runtime.syncPairStatus(pNamed, 'r4-q');
  await waitFor(() => qAdapter.getStatus().approvedPeers.includes(namedUuidPeer.id), 4000, 'r4 named pair');

  const resolvedSend = await qAdapter.toolMessage({ to: dupeDisplayName, subject: 'Unique UUID', text: 'ignores non-uuid' });
  assert.equal(resolvedSend.ok, true, 'resolvePeer must ignore non-UUID session sharing display name');

  const qLog = join(qDir, 'conversations', `${qConv}.jsonl`);
  rmSync(qLog, { force: true });
  mkdirSync(qLog);
  t.after(() => {
    try {
      rmSync(qLog, { recursive: true, force: true });
    } catch {}
  });
  const qFail = await qAdapter.toolMessage({ to: namedUuidPeer.id, subject: 'Disk fail', text: 'must emit disconnected' });
  assert.equal(qFail.ok, false);
  const lastEmitted = emittedStates.at(-1);
  assert.equal(lastEmitted?.connected, false, 'quarantineHeldConnection must publish connected: false after clearing client');
  assert.ok(lastEmitted?.holdReason, 'quarantineHeldConnection must publish holdReason');
});

test('Round 5 fixes: hook lock serialization, unscoped hook preserves Stop, per-conv MCP watermarks, dropped-IPC SessionStart reconcile, and non-wedging fencedConversationIds', async (t) => {
  const { spawn } = await import('node:child_process');
  const net = await import('node:net');

  // 1. hook.ts serializes overlapping Stop(old) and SessionStart(new) via hook-state.lock, keeping SessionStart(new).
  const r5LockParent = join(shortRunRoot, 'r5-lock');
  mkdirSync(r5LockParent, { recursive: true });
  const r5LockEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: r5LockParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r5-lb-${randomUUID()}`),
  };
  const r5LockFiles = getTempRunFiles(resolveTempRunDir(process.pid, r5LockEnv));
  const convSeq = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  await runHook({ hookEventName: 'SessionStart', conversationId: convSeq[0], cwd: repoRoot }, r5LockEnv);

  // 1a. Live hook-state.lock blocks concurrent child until released, then advances seq monotonically.
  const firstSnap = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8'));
  const liveLockTok = randomUUID();
  writeFileSync(r5LockFiles.hookLockPath, `${process.pid}\n${Date.now()}\n${liveLockTok}\n`, { mode: 0o600 });
  const convHeldNext = randomUUID();
  const blockedChild = runHook({ hookEventName: 'SessionStart', conversationId: convHeldNext, cwd: repoRoot }, r5LockEnv);
  await new Promise((r) => setTimeout(r, 140));
  const whileHeldSnap = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8'));
  assert.equal(whileHeldSnap.conversationId, convSeq[0], 'child must block while live hook-state.lock is held');
  assert.equal(whileHeldSnap.seq, firstSnap.seq);
  rmSync(r5LockFiles.hookLockPath, { force: true });
  await blockedChild;
  const afterHeldSnap = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8'));
  assert.equal(afterHeldSnap.conversationId, convHeldNext);
  assert.equal(afterHeldSnap.seq, firstSnap.seq + 1);
  assert.ok(afterHeldSnap.fencedConversationIds.includes(convSeq[0]));

  // Reset base to convSeq[0] for concurrent dead-PID stale-lock recovery race across 3 transitions.
  await runHook({ hookEventName: 'SessionStart', conversationId: convSeq[0], cwd: repoRoot }, r5LockEnv);
  for (let idx = 0; idx < 3; idx++) {
    const oldConv = convSeq[idx];
    const nextConv = convSeq[idx + 1];
    const deadChild = spawn(process.execPath, ['-e', ''], { stdio: 'ignore' });
    await new Promise<void>((resolveDead) => deadChild.on('exit', () => resolveDead()));
    const deadPid = deadChild.pid!;
    writeFileSync(r5LockFiles.hookLockPath, `${deadPid}\n${Date.now()}\ndead-${idx}\n`, { mode: 0o600 });
    const prevSeq = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8')).seq;
    const pSwitch = runHook({ hookEventName: 'SessionStart', conversationId: nextConv, cwd: repoRoot }, r5LockEnv);
    const pStop = runHook({ hookEventName: 'Stop', conversationId: oldConv, cwd: repoRoot }, r5LockEnv);
    await Promise.all([pSwitch, pStop]);
    const snap = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8'));
    assert.equal(snap.conversationId, nextConv, `iteration ${idx}: SessionStart(${nextConv}) must win over concurrent Stop(${oldConv}) on dead lock`);
    assert.ok(snap.fencedConversationIds.includes(oldConv));
    assert.ok(snap.seq >= prevSeq + 1);
    assert.equal(existsSync(r5LockFiles.hookLockPath), false);
    assert.equal(existsSync(r5LockFiles.hookReclaimLockDir), false);
  }

  // 2. Unscoped PreInvocation without conversationId preserves dropped Stop(conv) snapshot on disk.
  await runHook({ hookEventName: 'Stop', conversationId: convSeq[3], cwd: repoRoot }, r5LockEnv);
  await runHook({ hookEventName: 'PreInvocation', cwd: repoRoot, lastUserInput: 'unscoped ping' }, r5LockEnv);
  const afterUnscoped = JSON.parse(readFileSync(r5LockFiles.hookStatePath, 'utf8'));
  assert.equal(afterUnscoped.hookEventName, 'Stop');
  assert.equal(afterUnscoped.conversationId, convSeq[3], 'unscoped hook must preserve prior scoped Stop snapshot');

  // 3. Per-conversation MCP watermarks & dropped-IPC SessionStart disk reconciliation.
  const r5McpParent = join(shortRunRoot, 'r5-mcp');
  mkdirSync(r5McpParent, { recursive: true });
  const r5McpEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: r5McpParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r5-mb-${randomUUID()}`),
  };
  const mcpR5 = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: r5McpEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpR5.kill('SIGKILL');
    } catch {}
  });
  const r5Resps = new Map<number, any>();
  let r5Buf = '';
  mcpR5.stdout.on('data', (chunk) => {
    r5Buf += chunk.toString('utf8');
    let nl;
    while ((nl = r5Buf.indexOf('\n')) !== -1) {
      const line = r5Buf.slice(0, nl).trim();
      r5Buf = r5Buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') r5Resps.set(msg.id, msg);
    }
  });
  mcpR5.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => r5Resps.has(1), 4000, 'r5 mcp init');
  mcpR5.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  let r5NextId = 2;
  const callR5Status = async () => {
    const id = r5NextId++;
    mcpR5.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
    await waitFor(() => r5Resps.has(id), 4000, `r5 status ${id}`);
    return JSON.parse(r5Resps.get(id).result.content[0].text);
  };
  const sendIpc = (sockPath: string, payload: unknown) =>
    new Promise<void>((resolveIpc, rejectIpc) => {
      const sock = net.createConnection(sockPath);
      sock.on('error', rejectIpc);
      sock.on('connect', () => sock.end(JSON.stringify(payload) + '\n', () => resolveIpc()));
    });

  const convA = randomUUID();
  const convB = randomUUID();
  const convC = randomUUID();
  const r5McpFiles = getTempRunFiles(resolveTempRunDir(process.pid, r5McpEnv));
  await runHook({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot }, r5McpEnv);
  assert.equal((await callR5Status()).conversationId, convA);

  // Stop(A) wrote newer updatedAt/seq (seq: 4) to disk before IPC SessionStart(B, seq: 3) + PreInvocation(B, seq: 4, /comms-connect).
  const baseMs = Date.now();
  writeAtomicPrivateJson(r5McpFiles.hookStatePath, {
    hookEventName: 'Stop',
    conversationId: convA,
    cwd: repoRoot,
    explicitConnect: false,
    optInAuthorizedConvId: null,
    seq: 4,
    updatedAt: new Date(baseMs + 5000).toISOString(),
  });
  await sendIpc(r5McpFiles.ipcSockPath, {
    hookEventName: 'SessionStart',
    conversationId: convB,
    cwd: repoRoot,
    fencedConversationIds: [convA],
    seq: 3,
    updatedAt: new Date(baseMs + 1000).toISOString(),
  });
  await sendIpc(r5McpFiles.ipcSockPath, {
    hookEventName: 'PreInvocation',
    conversationId: convB,
    cwd: repoRoot,
    explicitConnect: true,
    optInAuthorizedConvId: convB,
    fencedConversationIds: [convA],
    seq: 4,
    updatedAt: new Date(baseMs + 1005).toISOString(),
  });

  let statusB: any = null;
  await waitFor(async () => {
    statusB = await callR5Status();
    return statusB.conversationId === convB && statusB.bootstrapCommand !== null;
  }, 4000, 'r5 B SessionStart + /comms-connect applied past Stop(A) seq/watermark');
  assert.ok(statusB.fencedConversations.includes(convA));

  // Dropped-IPC SessionStart(C, seq: 5) written ONLY on disk after Stop(B, seq: 6) already reconciled.
  writeAtomicPrivateJson(r5McpFiles.hookStatePath, {
    hookEventName: 'Stop',
    conversationId: convB,
    cwd: repoRoot,
    explicitConnect: false,
    optInAuthorizedConvId: convB,
    fencedConversationIds: [convA],
    seq: 6,
    updatedAt: new Date(baseMs + 9000).toISOString(),
  });
  assert.equal((await callR5Status()).busy, false);

  writeAtomicPrivateJson(r5McpFiles.hookStatePath, {
    hookEventName: 'SessionStart',
    conversationId: convC,
    cwd: repoRoot,
    explicitConnect: false,
    optInAuthorizedConvId: null,
    fencedConversationIds: [convA, convB],
    seq: 5,
    updatedAt: new Date(baseMs + 6000).toISOString(),
  });
  const statusC = await callR5Status();
  assert.equal(statusC.conversationId, convC, 'reconcileHookStateFromDisk must apply SessionStart(C) despite higher Stop(B) seq');
  assert.ok(statusC.fencedConversations.includes(convB));
  mcpR5.stdin.end();
  await new Promise((r) => mcpR5.on('exit', r));

  // 4. adapter.ts handleHookEvent ignores unscoped events before ingesting fencedConversationIds and switches cleanly on PreInvocation carrying fenced boundConvId.
  const fenceOrderDir = join(root, `r5-fence-order-${randomUUID()}`);
  const fAdapter = new AgyCommsAdapter({
    stateDir: fenceOrderDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
  });
  t.after(async () => {
    await fAdapter.stop().catch(() => undefined);
  });
  const fConv1 = randomUUID();
  const fConv2 = randomUUID();
  await fAdapter.handleHookEvent({ hookEventName: 'SessionStart', conversationId: fConv1, cwd: repoRoot });
  await fAdapter.handleHookEvent({ hookEventName: 'PreInvocation', fencedConversationIds: [fConv1], cwd: repoRoot });
  assert.equal(fAdapter.getStatus().conversationId, fConv1);
  assert.equal(fAdapter.getStatus().fencedConversations.includes(fConv1), false, 'ignored unscoped event must not fence active conversation');

  await fAdapter.handleHookEvent({
    hookEventName: 'PreInvocation',
    conversationId: fConv2,
    fencedConversationIds: [fConv1],
    cwd: repoRoot,
  });
  assert.equal(fAdapter.getStatus().conversationId, fConv2, 'PreInvocation carrying fenced boundConvId must switch to new conversation');
  assert.ok(fAdapter.getStatus().fencedConversations.includes(fConv1));
});

test('Round 6 fixes: fresh unscoped hook does not write/set busy, and consecutive snapshot write failures never drop Stop(A)', async (t) => {
  const { spawn } = await import('node:child_process');

  // 1. Fresh runDir + fresh adapter ignore unscoped PreInvocation without writing hook-state.json or flipping busy.
  const freshRunParent = join(shortRunRoot, 'r6-fresh');
  mkdirSync(freshRunParent, { recursive: true });
  const freshEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: freshRunParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r6-fb-${randomUUID()}`),
  };
  const freshFiles = getTempRunFiles(resolveTempRunDir(process.pid, freshEnv));
  await runHook({ hookEventName: 'PreInvocation', cwd: repoRoot, lastUserInput: 'no conv' }, freshEnv);
  assert.equal(existsSync(freshFiles.hookStatePath), false, 'fresh runDir must not persist unscoped hook snapshot');

  const freshAdapter = new AgyCommsAdapter({
    stateDir: join(root, `r6-fresh-state-${randomUUID()}`),
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
  });
  t.after(async () => {
    await freshAdapter.stop().catch(() => undefined);
  });
  await freshAdapter.handleHookEvent({ hookEventName: 'PreInvocation', cwd: repoRoot });
  assert.equal(freshAdapter.getStatus().conversationId, null);
  assert.equal(freshAdapter.getStatus().busy, false);

  // 2. Consecutive hook-state.json write failures must not emit uncommitted duplicate seq or drop Stop(A) over IPC.
  const failRunParent = join(shortRunRoot, 'r6-wf');
  mkdirSync(failRunParent, { recursive: true });
  const failEnv = {
    ...process.env,
    PI_COMMS_AGY_RUN_DIR: failRunParent,
    PI_COMMS_BROKER_DIR: join(shortRunRoot, `r6-wb-${randomUUID()}`),
  };
  const mcpFail = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: failEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  t.after(() => {
    try {
      mcpFail.kill('SIGKILL');
    } catch {}
  });
  const failResps = new Map<number, any>();
  let failBuf = '';
  mcpFail.stdout.on('data', (chunk) => {
    failBuf += chunk.toString('utf8');
    let nl;
    while ((nl = failBuf.indexOf('\n')) !== -1) {
      const line = failBuf.slice(0, nl).trim();
      failBuf = failBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (typeof msg.id === 'number') failResps.set(msg.id, msg);
    }
  });
  mcpFail.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-11-25' } }) + '\n');
  await waitFor(() => failResps.has(1), 4000, 'r6 wf init');
  mcpFail.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

  let failReqId = 2;
  const getFailStatus = async () => {
    const id = failReqId++;
    mcpFail.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'comms_status', arguments: {} } }) + '\n');
    await waitFor(() => failResps.has(id), 4000, `r6 wf status ${id}`);
    return JSON.parse(failResps.get(id).result.content[0].text);
  };

  const wfConv = randomUUID();
  const failFiles = getTempRunFiles(resolveTempRunDir(process.pid, failEnv));
  await runHook({ hookEventName: 'SessionStart', conversationId: wfConv, cwd: repoRoot }, failEnv);
  assert.equal((await getFailStatus()).conversationId, wfConv);

  // Replace hook-state.json with a directory so writeAtomicPrivateJson fails deterministically even as UID 0.
  rmSync(failFiles.hookStatePath, { force: true });
  mkdirSync(failFiles.hookStatePath);
  t.after(() => {
    try {
      rmSync(failFiles.hookStatePath, { recursive: true, force: true });
    } catch {}
  });

  await runHook({ hookEventName: 'PreInvocation', conversationId: wfConv, cwd: repoRoot }, failEnv);
  await waitFor(async () => (await getFailStatus()).busy === true, 4000, 'PreInvocation busy despite write failure');

  await runHook({ hookEventName: 'Stop', conversationId: wfConv, cwd: repoRoot }, failEnv);
  await waitFor(async () => (await getFailStatus()).busy === false, 4000, 'Stop clears busy despite second consecutive write failure');

  mcpFail.stdin.end();
  await new Promise((r) => mcpFail.on('exit', r));
});
