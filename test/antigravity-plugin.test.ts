import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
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
const brokerDir = join(root, 'comms');
mkdirSync(brokerDir, { recursive: true, mode: 0o700 });
const prevAgentDir = process.env.PI_CODING_AGENT_DIR;
const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
process.env.PI_CODING_AGENT_DIR = root;
process.env.PI_COMMS_BROKER_DIR = brokerDir;

const [
  { AgyCommsAdapter },
  { getConversationMetadata, waitUntilConversationIdle },
  { ensurePrivateDir, getTempRunFiles, resolveTempRunDir },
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
  rmSync(root, { recursive: true, force: true });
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
  const runParent = join(root, `r1-${process.pid}`);
  ensurePrivateDir(runParent);
  const hookBrokerDir = join(root, `hb-${randomUUID()}`);
  const hookEnv = { PI_COMMS_AGY_RUN_DIR: runParent, PI_COMMS_BROKER_DIR: hookBrokerDir };
  const files = getTempRunFiles(resolveTempRunDir(process.ppid, hookEnv));

  const adapter = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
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

  const sessions = await observer.client.listSessions();
  assert.equal(sessions.some((s) => s.id === unregisteredId), false);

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
  const injections: Array<{ title: string; content: string }> = [];

  const agy = new AgyCommsAdapter({
    stateDir,
    brokerUrl: builtBrokerUrl,
    cwd: repoRoot,
    getConvMeta: async () => ({ title: 'peer-1', runState: 'RUN_STATE_IDLE' }),
    waitUntilIdle: async () => {
      if (heldIdlePromise) {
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
  await agy.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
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
  await agy.handleHookEvent({ hookEventName: 'PreInvocation', conversationId: agyId, cwd: repoRoot });
  const beforeRevoke = await main.runtime.send({
    to: agyId,
    subject: 'Before revoke',
    text: 'MUST_NOT_INJECT_AFTER_REVOKE',
  });
  assert.equal(beforeRevoke.state, 'accepted');
  await waitFor(() => agy.getStatus().pendingWaiting >= 1, 2000, 'queued waiting entry before Stop');
  await agy.handleHookEvent({ hookEventName: 'Stop', conversationId: agyId, cwd: repoRoot });
  await new Promise((r) => setTimeout(r, 220));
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

  // Test /clear fencing: SessionStart with new UUID fences old conversation and old respondTo handle.
  const clearedId = randomUUID();
  await agy3.handleHookEvent({ hookEventName: 'SessionStart', conversationId: clearedId, cwd: repoRoot });
  const clearedStatus = agy3.getStatus();
  assert.equal(clearedStatus.conversationId, clearedId);
  assert.ok(clearedStatus.fencedConversations.includes(agyId));
  assert.equal(new PeerRegistry(stateDir).isEnabled(clearedId), false);

  const fencedSend = await agy3.toolMessage({ respondTo: staleHandle, text: 'stale reply' });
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
  const callerRunDir = join(root, 'r7');
  mkdirSync(callerRunDir, { recursive: true });
  const sentinelPath = join(callerRunDir, 'sentinel.txt');
  writeFileSync(sentinelPath, 'must-stay', 'utf8');

  const mcpProc = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env: {
      ...process.env,
      PI_COMMS_AGY_RUN_DIR: callerRunDir,
      PI_COMMS_BROKER_DIR: join(root, `mcp-b-${randomUUID()}`),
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
  assert.equal(existsSync(join(callerRunDir, 'pc-agy')), false);
});
