import assert from 'node:assert/strict';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test, { after } from 'node:test';
import { AgyCommsAdapter } from '../../src/adapters/antigravity/adapter.ts';
import { parseHumanPairCommand } from '../../src/adapters/antigravity/commands.ts';
import { getTempRunFiles, resolveTempRunDir } from '../../src/adapters/antigravity/paths.ts';

const repoRoot = resolve(import.meta.dirname, '../..');
const builtHookPath = join(repoRoot, 'plugins/antigravity/dist/hook.js');
const builtMcpPath = join(repoRoot, 'plugins/antigravity/dist/mcp.js');

const root = mkdtempSync(join(tmpdir(), 'pc-agy-pair-t-'));
const shortRunRoot = mkdtempSync(join(process.platform === 'win32' ? tmpdir() : '/tmp', 'pc-agyp-'));

const FAKE_AGY_PATH = join(root, 'fake-agy.mjs');
const INJECT_LOG_PATH = join(root, 'injections.jsonl');
writeFileSync(
  FAKE_AGY_PATH,
  `#!/usr/bin/env node
import { appendFileSync } from 'node:fs';
const args = process.argv.slice(2);
const logPath = process.env.PC_TEST_INJECT_LOG;
if (args[0] === 'agentapi' && args[1] === 'send-message' && logPath) {
  const titleArg = args.find((a) => a.startsWith('--title=')) || '';
  const convId = args[args.length - 2] || '';
  const content = args[args.length - 1] || '';
  appendFileSync(logPath, JSON.stringify({
    convId,
    title: titleArg.slice('--title='.length),
    content,
  }) + '\\n');
}
`,
  { mode: 0o755 },
);
if (process.platform !== 'win32') {
  chmodSync(FAKE_AGY_PATH, 0o755);
}

after(async () => {
  await new Promise((r) => setTimeout(r, 120));
  rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  rmSync(shortRunRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function waitFor(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`Timed out waiting for ${label}`);
}

async function startFakeLs(getMeta: (convId: string) => { title: string; runState: string }) {
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      let body: { conversationId?: string } = {};
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {}
      const meta = getMeta(body.conversationId || '');
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          annotations: { title: meta.title },
          state: { summary: meta.title, runState: meta.runState },
        }),
      );
    });
  });
  await new Promise<void>((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
  const addr = server.address() as { port: number };
  return {
    lsAddress: `127.0.0.1:${addr.port}`,
    close: () => new Promise<void>((resolveClose) => server.close(() => resolveClose())),
  };
}

interface McpNodeHandle {
  env: Record<string, string>;
  proc: ChildProcess;
  files: ReturnType<typeof getTempRunFiles>;
  init: () => Promise<void>;
  listTools: () => Promise<string[]>;
  callTool: (name: string, args?: Record<string, unknown>) => Promise<{ isError: boolean; text: string }>;
  status: () => Promise<any>;
  runHook: (stdinObj: unknown, extraEnv?: Record<string, string>) => Promise<{ stdout: string; stderr: string; code: number | null; parsed: any }>;
  bootConversation: (convId: string, lsAddress: string, opts?: { name?: string }) => Promise<void>;
  getStderr: () => string;
  stop: () => Promise<void>;
}

function createMcpNode(agentDir: string, brokerDir: string, runParent: string): McpNodeHandle {
  mkdirSync(runParent, { recursive: true });
  const env: Record<string, string> = {};
  for (const [key, val] of Object.entries(process.env)) {
    if (val === undefined) continue;
    if (key.startsWith('ANTIGRAVITY_') || key.startsWith('AGY_') || key.startsWith('ORCA_')) continue;
    env[key] = val;
  }
  env.PI_CODING_AGENT_DIR = agentDir;
  env.PI_COMMS_BROKER_DIR = brokerDir;
  env.PI_COMMS_AGY_RUN_DIR = runParent;
  env.PI_COMMS_AGY_BIN = FAKE_AGY_PATH;
  env.PC_TEST_INJECT_LOG = INJECT_LOG_PATH;
  delete env.PI_COMMS_AGY_NAME;

  const files = getTempRunFiles(resolveTempRunDir(process.pid, env));
  const proc = spawn(process.execPath, [builtMcpPath], {
    cwd: join(repoRoot, 'plugins/antigravity'),
    env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const responses = new Map<number, any>();
  let buf = '';
  let nextId = 1;
  let initialized = false;
  let stderrText = '';

  proc.stdout!.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line);
        if (typeof msg.id === 'number') responses.set(msg.id, msg);
      } catch {}
    }
  });
  proc.stderr!.on('data', (chunk) => {
    stderrText += chunk.toString('utf8');
  });

  const sendRpc = async (method: string, params: Record<string, unknown> = {}) => {
    const id = nextId++;
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    await waitFor(() => responses.has(id) || proc.exitCode !== null, 8000, `mcp rpc ${method}`);
    if (!responses.has(id)) {
      throw new Error(`mcp exited (${proc.exitCode}) before answering ${method}: ${stderrText}`);
    }
    return responses.get(id);
  };

  const runHook = (stdinObj: unknown, extraEnv?: Record<string, string>) =>
    new Promise<{ stdout: string; stderr: string; code: number | null; parsed: any }>((resolveHook, rejectHook) => {
      const child = spawn(process.execPath, [builtHookPath], {
        env: extraEnv ? { ...env, ...extraEnv } : env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
      child.stderr.on('data', (d) => (stderr += d.toString('utf8')));
      child.on('error', rejectHook);
      child.on('close', (code) => {
        let parsed = {};
        try {
          parsed = JSON.parse(stdout.trim() || '{}');
        } catch {}
        resolveHook({ stdout, stderr, code, parsed });
      });
      child.stdin.end(JSON.stringify(stdinObj));
    });

  const status = async () => {
    const res = await callTool('comms_status', {});
    return JSON.parse(res.text);
  };

  const callTool = async (name: string, args: Record<string, unknown> = {}) => {
    const rpc = await sendRpc('tools/call', { name, arguments: args });
    return {
      isError: Boolean(rpc.result?.isError),
      text: String(rpc.result?.content?.[0]?.text ?? ''),
    };
  };

  const init = async () => {
    if (initialized) return;
    await sendRpc('initialize', { protocolVersion: '2025-11-25' });
    proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');
    initialized = true;
  };

  return {
    env,
    proc,
    files,
    init,
    listTools: async () => {
      await init();
      const rpc = await sendRpc('tools/list', {});
      return (rpc.result?.tools ?? []).map((t: { name: string }) => t.name);
    },
    callTool,
    status,
    runHook,
    getStderr: () => stderrText,
    bootConversation: async (
      convId: string,
      lsAddress: string,
      opts: { name?: string; csrfToken?: string } = {},
    ) => {
      await init();
      await runHook({ hookEventName: 'SessionStart', conversationId: convId, cwd: repoRoot });
      await runHook({
        hookEventName: 'PreInvocation',
        conversationId: convId,
        invocationNum: 0,
        lastUserInput: '/pi-comms:comms-connect',
        cwd: repoRoot,
      });
      await waitFor(async () => Boolean((await status()).bootstrapCommand), 4000, `bootstrapCommand for ${convId}`);
      const stBefore = await status();
      const bootEnv = {
        ...env,
        ...(opts.name ? { PI_COMMS_AGY_NAME: opts.name } : {}),
        ANTIGRAVITY_CONVERSATION_ID: convId,
        ANTIGRAVITY_LS_ADDRESS: lsAddress,
        ANTIGRAVITY_CSRF_TOKEN: opts.csrfToken ?? 'test-csrf',
      };
      const bootOut = process.platform === 'win32'
        ? (stBefore.bootstrapCommand.startsWith('& ')
            ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', stBefore.bootstrapCommand], {
                env: bootEnv,
                encoding: 'utf8',
                windowsHide: true,
              })
            : execFileSync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', `"${stBefore.bootstrapCommand}"`], {
                env: bootEnv,
                encoding: 'utf8',
                windowsHide: true,
                windowsVerbatimArguments: true,
              }))
        : execFileSync('/bin/sh', ['-c', stBefore.bootstrapCommand], {
            env: bootEnv,
            encoding: 'utf8',
          });
      assert.equal(JSON.parse(bootOut).ok, true);
      await waitFor(async () => (await status()).connected === true, 6000, `connected for ${convId}`);
      await runHook({ hookEventName: 'Stop', conversationId: convId, cwd: repoRoot });
      await waitFor(async () => (await status()).busy === false, 4000, `idle after connect Stop for ${convId}`);
    },
    stop: async () => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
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
    },
  };
}

function readInjections(convId: string) {
  if (!existsSync(INJECT_LOG_PATH)) return [];
  return readFileSync(INJECT_LOG_PATH, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as { convId: string; title: string; content: string })
    .filter((item) => item.convId === convId);
}

test('parseHumanPairCommand: flags, quoting, limits, invocationNum gate, and injection safety', () => {
  assert.deepEqual(parseHumanPairCommand('/comms-approve', 0), { kind: 'approve_list' });
  assert.deepEqual(parseHumanPairCommand('/pi-comms:comms-approve', 0), { kind: 'approve_list' });
  assert.deepEqual(parseHumanPairCommand('/comms-approve --help', 0), { kind: 'approve_list' });
  assert.deepEqual(parseHumanPairCommand('/comms-approve -h', 0), { kind: 'approve_list' });

  assert.deepEqual(parseHumanPairCommand('/comms-revoke', 0), { kind: 'revoke_list' });
  assert.deepEqual(parseHumanPairCommand('/pi-comms:comms-revoke', 0), { kind: 'revoke_list' });
  assert.deepEqual(parseHumanPairCommand('/comms-revoke --help', 0), { kind: 'revoke_list' });

  assert.deepEqual(parseHumanPairCommand('/comms-approve worker-1', 0), {
    kind: 'approve',
    target: 'worker-1',
    targets: ['worker-1'],
    mode: 'remembered',
    context: 'Approved',
  });
  assert.deepEqual(parseHumanPairCommand('/comms-approve worker-1 check auth retries', 0), {
    kind: 'approve',
    target: 'worker-1',
    targets: ['worker-1'],
    mode: 'remembered',
    context: 'check auth retries',
  });
  assert.deepEqual(parseHumanPairCommand('/comms-approve alice, bob, carol --mesh crew work', 0), {
    kind: 'approve',
    target: 'alice',
    targets: ['alice', 'bob', 'carol'],
    mode: 'remembered',
    mesh: true,
    context: 'crew work',
  });
  assert.deepEqual(parseHumanPairCommand('/comms-approve --session worker-1 temp task', 0), {
    kind: 'approve',
    target: 'worker-1',
    targets: ['worker-1'],
    mode: 'remembered',
    context: 'temp task',
  });
  assert.deepEqual(parseHumanPairCommand('/comms-approve worker-1 --session temp task', 0), {
    kind: 'approve',
    target: 'worker-1',
    targets: ['worker-1'],
    mode: 'remembered',
    context: 'temp task',
  });
  assert.deepEqual(parseHumanPairCommand('/comms-approve worker-1 auth refactor --session', 0), {
    kind: 'approve',
    target: 'worker-1',
    targets: ['worker-1'],
    mode: 'remembered',
    context: 'auth refactor',
  });
  assert.deepEqual(parseHumanPairCommand(`/pi-comms:comms-approve --remember "Reviewer A" don't skip tests`, 0), {
    kind: 'approve',
    target: 'Reviewer A',
    targets: ['Reviewer A'],
    mode: 'remembered',
    context: "don't skip tests",
  });
  assert.deepEqual(parseHumanPairCommand(`/comms-revoke 'Reviewer A'`, 0), {
    kind: 'revoke',
    target: 'Reviewer A',
    targets: ['Reviewer A'],
  });
  assert.deepEqual(parseHumanPairCommand('/comms-revoke alice, bob', 0), {
    kind: 'revoke',
    target: 'alice',
    targets: ['alice', 'bob'],
  });
  assert.deepEqual(parseHumanPairCommand('/comms-trust local', 0), { kind: 'trust', mode: 'local' });
  assert.deepEqual(parseHumanPairCommand('/comms-trust pair', 0), { kind: 'trust', mode: 'pair' });
  assert.deepEqual(parseHumanPairCommand('/comms-disconnect', 0), { kind: 'disconnect' });

  const unclosed = parseHumanPairCommand('/comms-approve "Reviewer A', 0);
  assert.equal(unclosed?.kind, 'error');
  assert.match(unclosed?.kind === 'error' ? unclosed.message : '', /Unclosed/);

  const conflicting = parseHumanPairCommand('/comms-approve --session --remember worker-1', 0);
  assert.equal(conflicting?.kind, 'error');
  assert.match(conflicting?.kind === 'error' ? conflicting.message : '', /Conflicting flags/);

  const trailingConflict = parseHumanPairCommand('/comms-approve --session worker-1 auth --remember', 0);
  assert.equal(trailingConflict?.kind, 'error');
  assert.match(trailingConflict?.kind === 'error' ? trailingConflict.message : '', /Conflicting flags/);

  const misplacedFlag = parseHumanPairCommand('/comms-approve worker-1 auth --session refactor', 0);
  assert.equal(misplacedFlag?.kind, 'error');
  assert.match(misplacedFlag?.kind === 'error' ? misplacedFlag.message : '', /Misplaced option/);

  const unknownApproveFlag = parseHumanPairCommand('/comms-approve --bogus worker-1', 0);
  assert.equal(unknownApproveFlag?.kind, 'error');
  assert.match(unknownApproveFlag?.kind === 'error' ? unknownApproveFlag.message : '', /Unknown option/);

  const missingTarget = parseHumanPairCommand('/comms-approve --session', 0);
  assert.equal(missingTarget?.kind, 'error');
  assert.match(missingTarget?.kind === 'error' ? missingTarget.message : '', /Missing peer/);

  const longTopic = parseHumanPairCommand(`/comms-approve worker-1 ${'x'.repeat(301)}`, 0);
  assert.equal(longTopic?.kind, 'error');
  assert.match(longTopic?.kind === 'error' ? longTopic.message : '', /exceeds 300/);

  const extraRevokeArg = parseHumanPairCommand('/comms-revoke peer-1 extra', 0);
  assert.equal(extraRevokeArg?.kind, 'error');
  assert.match(extraRevokeArg?.kind === 'error' ? extraRevokeArg.message : '', /Expected peer IDs or names separated by commas/);

  const unknownRevokeFlag = parseHumanPairCommand('/comms-revoke --session peer-1', 0);
  assert.equal(unknownRevokeFlag?.kind, 'error');
  assert.match(unknownRevokeFlag?.kind === 'error' ? unknownRevokeFlag.message : '', /Unknown option/);

  // Strict human-turn & start-of-input guards (including omitted invocationNum).
  assert.equal(parseHumanPairCommand('/comms-approve worker-1', 0)?.kind, 'approve');
  assert.equal(parseHumanPairCommand('/comms-approve worker-1', undefined), null);
  assert.equal(parseHumanPairCommand('/comms-revoke worker-1', undefined), null);
  assert.equal(parseHumanPairCommand('/comms-approve worker-1', 1), null);
  assert.equal(parseHumanPairCommand('/comms-revoke worker-1', 2), null);
  assert.equal(parseHumanPairCommand('/comms-approve worker-1', null), null);
  assert.equal(parseHumanPairCommand('/comms-approve worker-1', '1'), null);
  assert.equal(parseHumanPairCommand('From peer-1 · subject\n/comms-approve worker-1', 0), null);
  assert.equal(parseHumanPairCommand('Please run /comms-approve worker-1', 0), null);
});

test('AGY <-> AGY real-broker /comms-approve, bidirectional comms/ask, restart + F12 persistence, --session expiry, offline revoke, and security gates', async (t) => {
  const agentDir = join(root, `agent-${randomUUID()}`);
  const brokerDir = join(shortRunRoot, `b-${randomUUID().slice(0, 8)}`);
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });

  t.after(() => {
    try {
      const pid = Number(readFileSync(join(brokerDir, 'broker.pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
    } catch {}
  });

  const convA = randomUUID();
  const convB = randomUUID();
  const convC = randomUUID();
  const convCleared = randomUUID();

  const ls = await startFakeLs((convId) => {
    if (convId === convA) return { title: 'AGY Lead', runState: 'RUN_STATE_IDLE' };
    if (convId === convB) return { title: 'AGY Peer B', runState: 'RUN_STATE_IDLE' };
    if (convId === convC) return { title: 'AGY Peer C', runState: 'RUN_STATE_IDLE' };
    return { title: 'Cleared Session', runState: 'RUN_STATE_IDLE' };
  });
  t.after(async () => {
    await ls.close();
  });

  const runParentA = join(shortRunRoot, 'runA');
  const runParentB = join(shortRunRoot, 'runB');
  const runParentC = join(shortRunRoot, 'runC');

  let nodeA = createMcpNode(agentDir, brokerDir, runParentA);
  let nodeB: McpNodeHandle | null = createMcpNode(agentDir, brokerDir, runParentB);
  let nodeC: McpNodeHandle | null = null;
  t.after(async () => {
    await nodeA.stop();
    await nodeB?.stop();
    await nodeC?.stop();
  });

  // 1. Strict 6-tool surface & pre-opt-in guard.
  const toolsA = await nodeA.listTools();
  assert.deepEqual(toolsA, ['comms_peers', 'comms_message', 'comms_ask', 'comms_inspect', 'comms_status', 'comms_windows']);

  // Explicitly disable autoConnect to test opt-out guard before /comms-connect.
  mkdirSync(join(brokerDir, 'agy-state'), { recursive: true, mode: 0o700 });
  writeFileSync(
    join(brokerDir, 'agy-state', 'config.json'),
    JSON.stringify({ formatVersion: 1, autoConnect: false, updatedAt: new Date().toISOString() }),
  );
  await nodeA.runHook({ hookEventName: 'SessionStart', conversationId: convA, cwd: repoRoot });
  const preOptInApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${convB}`,
    cwd: repoRoot,
  });
  assert.equal(preOptInApprove.code, 0);
  assert.equal(preOptInApprove.parsed.terminationBehavior, 'terminate');
  assert.match(preOptInApprove.parsed.injectSteps[0].errorMessage.userMessage, /Run \/pi-comms:comms-connect first/);

  // Boot both AGY A and AGY B via real /comms-connect bootstrap flow.
  await nodeA.bootConversation(convA, ls.lsAddress);
  await nodeB.bootConversation(convB, ls.lsAddress);

  // 2. Unapproved AGY A -> AGY B fails cleanly with guidance pointing to /comms-approve.
  const unapprovedSend = await nodeA.callTool('comms_message', {
    to: convB,
    subject: 'Pre-approval check',
    text: 'Should be blocked',
  });
  assert.equal(unapprovedSend.isError, true);
  assert.match(unapprovedSend.text, /CONTACT_NOT_APPROVED/);
  assert.match(unapprovedSend.text, /\/pi-comms:comms-approve/);

  // 3. Bare /comms-approve lists AGY B without setting busy=true or writing hook-events.jsonl,
  //    and sorts named peers ahead of unnamed UUID peers (also verifying empty ANTIGRAVITY_CSRF_TOKEN for Orca).
  const unnamedId = '00000000-0000-4000-8000-000000000001';
  const lsUnnamed = await startFakeLs(() => ({ title: '', runState: 'RUN_STATE_IDLE' }));
  const unnamedNode = createMcpNode(agentDir, brokerDir, join(shortRunRoot, 'runUnnamed'));
  try {
    await unnamedNode.bootConversation(unnamedId, lsUnnamed.lsAddress, { csrfToken: '' });
    assert.equal((await unnamedNode.status()).hasLiveCreds, true);

    const listApproveHook = await nodeA.runHook({
      hookEventName: 'PreInvocation',
      conversationId: convA,
      invocationNum: 0,
      lastUserInput: '/pi-comms:comms-approve',
      cwd: repoRoot,
    });
    assert.equal(listApproveHook.parsed.terminationBehavior, 'terminate');
    const listText = String(listApproveHook.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
    assert.match(listText, /AGY Peer B/);
    assert.match(listText, /not approved/);
    assert.ok(
      listText.indexOf('AGY Peer B') < listText.indexOf(unnamedId),
      `named peer should sort before unnamed UUID in /comms-approve listing:\n${listText}`,
    );

    const peersOut = await nodeA.callTool('comms_peers', {});
    assert.equal(peersOut.isError, false);
    assert.ok(
      peersOut.text.indexOf('AGY Peer B') < peersOut.text.indexOf(unnamedId),
      `named peer should sort before unnamed UUID in comms_peers:\n${peersOut.text}`,
    );
  } finally {
    await unnamedNode.stop();
    await lsUnnamed.close();
  }
  assert.equal((await nodeA.status()).busy, false);

  // Hook-events log must never persist control_request records.
  const logAfterList = readFileSync(nodeA.files.hookEventsPath, 'utf8');
  assert.equal(logAfterList.includes('control_request'), false);
  assert.equal(logAfterList.includes('comms-approve'), false);

  // 4. Security & error guards: omitted/non-zero invocationNum, missing ipc.sock, offline UUID, disconnected caller, & peer-injected text.
  const missingSockRun = join(shortRunRoot, 'no-sock-run');
  mkdirSync(missingSockRun, { recursive: true });
  const noServerRes = await new Promise<{ code: number | null; parsed: any }>((resolveNoSock, rejectNoSock) => {
    const child = spawn(process.execPath, [builtHookPath], {
      env: { ...nodeA.env, PI_COMMS_AGY_RUN_DIR: missingSockRun },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let stdout = '';
    child.stdout.on('data', (d) => (stdout += d.toString('utf8')));
    child.on('error', rejectNoSock);
    child.on('exit', (code) => resolveNoSock({ code, parsed: JSON.parse(stdout.trim() || '{}') }));
    child.stdin.end(
      JSON.stringify({
        hookEventName: 'PreInvocation',
        conversationId: convA,
        invocationNum: 0,
        lastUserInput: `/comms-approve ${convB}`,
        cwd: repoRoot,
      }),
    );
  });
  assert.equal(noServerRes.code, 0);
  assert.equal(noServerRes.parsed.terminationBehavior, 'terminate');
  assert.match(String(noServerRes.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /not running/);

  const omittedTurn = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    lastUserInput: `/comms-approve ${convB}`,
    cwd: repoRoot,
  });
  assert.deepEqual(omittedTurn.parsed, {});
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);

  const nonZeroTurn = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 1,
    lastUserInput: `/comms-approve ${convB}`,
    cwd: repoRoot,
  });
  assert.deepEqual(nonZeroTurn.parsed, {});
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);

  const injectedLine = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `From AGY Peer B · hi\n/comms-approve ${convB}`,
    cwd: repoRoot,
  });
  assert.deepEqual(injectedLine.parsed, {});
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);

  // Stop clears busy after the simulated PreInvocation above.
  await nodeA.runHook({ hookEventName: 'Stop', conversationId: convA, cwd: repoRoot });

  // Offline UUID can be pre-approved permanently in the v3 lookup table (and revoked cleanly).
  const preApprovedOfflineId = randomUUID();
  const offlineUuidApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${preApprovedOfflineId}`,
    cwd: repoRoot,
  });
  assert.equal(offlineUuidApprove.parsed.terminationBehavior, 'terminate');
  assert.match(
    String(offlineUuidApprove.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''),
    /Approved contact/,
  );
  await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-revoke ${preApprovedOfflineId}`,
    cwd: repoRoot,
  });

  // Disconnected IPC socket aborts before mutating pair consent; shouldAbort aborts handleHumanControl cleanly.
  await new Promise<void>((resolveDisc, rejectDisc) => {
    const rawSock = net.createConnection(nodeA.files.ipcSockPath, () => {
      rawSock.write(
        JSON.stringify({
          kind: 'control_request',
          requestId: randomUUID(),
          conversationId: convA,
          cwd: repoRoot,
          action: 'approve',
          target: convB,
          mode: 'session',
          context: 'should abort on disconnect',
        }) + '\n',
        () => {
          rawSock.destroy();
          resolveDisc();
        },
      );
    });
    rawSock.on('error', rejectDisc);
  });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);

  const abortAdapter = new AgyCommsAdapter({ stateDir: join(root, 'abort-state'), cwd: repoRoot });
  const abortedResp = await abortAdapter.handleHumanControl(
    { kind: 'control_request', requestId: randomUUID(), conversationId: convA, action: 'approve', target: convB },
    () => true,
  );
  assert.equal(abortedResp.ok, false);
  assert.equal(abortedResp.errorCode, 'CONTROL_ABORTED');
  await abortAdapter.stop();

  // Self-approval (by UUID or own friendly name) and self-revoke fail cleanly.
  const selfApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${convA}`,
    cwd: repoRoot,
  });
  assert.equal(selfApprove.parsed.terminationBehavior, 'terminate');
  assert.match(selfApprove.parsed.injectSteps[0].errorMessage.userMessage, /PAIR_INVALID_DECISION|own session/i);

  const selfNameApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-approve "AGY Lead"',
    cwd: repoRoot,
  });
  assert.equal(selfNameApprove.parsed.terminationBehavior, 'terminate');
  assert.match(selfNameApprove.parsed.injectSteps[0].errorMessage.userMessage, /is this session/);

  const selfNameRevoke = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-revoke "AGY Lead"',
    cwd: repoRoot,
  });
  assert.equal(selfNameRevoke.parsed.terminationBehavior, 'terminate');
  assert.match(selfNameRevoke.parsed.injectSteps[0].errorMessage.userMessage, /is this session/);

  // 5. Real /comms-approve from AGY A defaults to remembered and unlocks BOTH sides!
  const approveHook = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${convB} agy pair test`,
    cwd: repoRoot,
  });
  assert.equal(approveHook.code, 0);
  assert.equal(approveHook.parsed.terminationBehavior, 'terminate');
  const approveMsg = String(approveHook.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.match(approveMsg, /\[pi-comms\] Approved contact: AGY Peer B/);
  assert.match(approveMsg, /remembered across restarts/);
  assert.match(approveMsg, /topic="agy pair test"/);

  // Host Stop fires after TERMINAL_CUSTOM_HOOK; mimic host Stop too and verify busy=false & both sides approved.
  await nodeA.runHook({
    hookEventName: 'Stop',
    conversationId: convA,
    terminationReason: 'TERMINAL_CUSTOM_HOOK',
    cwd: repoRoot,
  });

  await waitFor(
    async () =>
      (await nodeA.status()).approvedPeers.includes(convB) &&
      (await nodeB!.status()).approvedPeers.includes(convA),
    4000,
    'both AGY A and AGY B see approved pair',
  );

  // Approving convB auto-dispatches the retained blocked draft ("Should be blocked") without re-prompting!
  assert.match(approveMsg, /Pending message dispatched to AGY Peer B/);
  await waitFor(
    () => readInjections(convB).some((i) => i.content.includes('Should be blocked')),
    5000,
    'retained draft auto-dispatched to AGY B upon approval',
  );

  // Bidirectional messaging + linked report from AGY B -> AGY A.
  const msgToB = await nodeA.callTool('comms_message', {
    to: convB,
    subject: 'Implement feature',
    text: 'AGY_A_TO_B_PAYLOAD',
  });
  assert.equal(msgToB.isError, false);

  await waitFor(
    () => readInjections(convB).some((i) => i.content.includes('AGY_A_TO_B_PAYLOAD')),
    5000,
    'AGY B receives injected message from AGY A',
  );
  const injB1 = readInjections(convB).find((i) => i.content.includes('AGY_A_TO_B_PAYLOAD'))!;
  assert.match(injB1.content, /AGY_A_TO_B_PAYLOAD/);
  assert.match(injB1.content, /briefly quote the incoming message/i);
  const reqIdMatch = /Message ID:\s*([0-9a-f-]{36})/i.exec(injB1.content);
  const replyHandleMatch = /Reply with respondTo:\s*"([0-9a-f-]{36})"/i.exec(injB1.content);
  assert.ok(reqIdMatch && replyHandleMatch);

  const reportToA = await nodeB.callTool('comms_message', {
    respondTo: replyHandleMatch[1],
    text: 'AGY_B_COMPLETE_REPORT',
    report: { request: reqIdMatch[1], state: 'complete' },
  });
  assert.equal(reportToA.isError, false);

  await waitFor(() => readInjections(convA).length === 1, 5000, 'AGY A receives injected report from AGY B');
  assert.match(readInjections(convA)[0]!.content, /AGY_B_COMPLETE_REPORT/);

  const inspectReqA = await nodeA.callTool('comms_inspect', { requests: [reqIdMatch[1]] });
  assert.equal(inspectReqA.isError, false);
  assert.match(inspectReqA.text, /AGY_B_COMPLETE_REPORT/);

  // Bidirectional comms_ask from AGY B -> AGY A.
  const askFromBPromise = nodeB.callTool('comms_ask', {
    requests: [{ to: 'AGY Lead', subject: 'Design question', text: 'AGY_B_ASK_QUESTION' }],
    timeoutSeconds: 8,
  });
  await waitFor(() => readInjections(convA).length === 2, 5000, 'AGY A receives ask from AGY B');
  const injA2 = readInjections(convA)[1]!;
  const askHandleA = /Reply with respondTo:\s*"([0-9a-f-]{36})"/i.exec(injA2.content);
  assert.ok(askHandleA);
  const answerToB = await nodeA.callTool('comms_message', {
    respondTo: askHandleA[1],
    text: 'AGY_A_ASK_ANSWER',
  });
  assert.equal(answerToB.isError, false);
  const askFromBRes = await askFromBPromise;
  assert.equal(askFromBRes.isError, false);
  assert.match(askFromBRes.text, /AGY_A_ASK_ANSWER/);

  // 6. Restart BOTH AGY A and AGY B + F12 offline delivery over remembered pair.
  await nodeB.stop();
  nodeB = null;
  await nodeA.stop();

  nodeA = createMcpNode(agentDir, brokerDir, runParentA);
  await nodeA.bootConversation(convA, ls.lsAddress);
  assert.ok((await nodeA.status()).approvedPeers.includes(convB), 'remembered pair must survive AGY A restart');

  const offlineAsyncToB = await nodeA.callTool('comms_message', {
    to: convB,
    subject: 'Offline durable mail',
    text: 'F12_AGY_OFFLINE_MAIL',
  });
  assert.equal(offlineAsyncToB.isError, false);
  assert.match(offlineAsyncToB.text, /queued/i);

  nodeB = createMcpNode(agentDir, brokerDir, runParentB);
  await nodeB.bootConversation(convB, ls.lsAddress);
  await waitFor(
    () => readInjections(convB).some((i) => i.content.includes('F12_AGY_OFFLINE_MAIL')),
    6000,
    'AGY B receives F12 offline mail after restart',
  );

  // 7. All approvals are permanent until deliberately revoked (even if legacy --session flag is passed).
  nodeC = createMcpNode(agentDir, brokerDir, runParentC);
  await nodeC.bootConversation(convC, ls.lsAddress);

  const sessionApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-approve "AGY Peer C" --session temp session check',
    cwd: repoRoot,
  });
  assert.equal(sessionApprove.parsed.terminationBehavior, 'terminate');
  const sessionApproveMsg = String(sessionApprove.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.match(sessionApproveMsg, /Approved contact: AGY Peer C/);
  assert.match(sessionApproveMsg, /remembered across restarts/);
  assert.match(sessionApproveMsg, /topic="temp session check"/);
  await waitFor(async () => (await nodeA.status()).approvedPeers.includes(convC), 3000, 'AGY A sees permanent C');

  await nodeC.stop();
  nodeC = createMcpNode(agentDir, brokerDir, runParentC);
  await nodeC.bootConversation(convC, ls.lsAddress);
  assert.equal((await nodeA.status()).approvedPeers.includes(convC), true, 'approval stays permanent across restart');
  // Deliberately revoke C so step 8 tests unapproved C revocation cleanly.
  await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-revoke ${convC}`,
    cwd: repoRoot,
  });
  await waitFor(async () => !(await nodeA.status()).approvedPeers.includes(convC), 3000, 'C revoked');
  await nodeC.stop();
  nodeC = null;

  // 8. Ambiguous online peer name fails cleanly with AMBIGUOUS_PEER, while /comms-revoke ignores unapproved lookalikes.
  const runParentDup = join(shortRunRoot, 'runDup');
  const dupPeer = createMcpNode(agentDir, brokerDir, runParentDup);
  t.after(() => dupPeer.stop());
  const convDup = randomUUID();
  const lsDup = await startFakeLs(() => ({ title: 'AGY Peer B', runState: 'RUN_STATE_IDLE' }));
  t.after(() => lsDup.close());
  await dupPeer.bootConversation(convDup, lsDup.lsAddress);
  const ambigApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-approve "AGY Peer B"',
    cwd: repoRoot,
  });
  assert.match(String(ambigApprove.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /AMBIGUOUS_PEER/);

  // Unapproved peer name must not be revocable, and unapproved same-named dupPeer must not block offline revoke of approved convB.
  nodeC = createMcpNode(agentDir, brokerDir, runParentC);
  await nodeC.bootConversation(convC, ls.lsAddress);
  const revokeUnapproved = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-revoke "AGY Peer C"',
    cwd: repoRoot,
  });
  assert.match(
    String(revokeUnapproved.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''),
    /no approved peer named "AGY Peer C"/,
  );
  await nodeC.stop();
  nodeC = null;

  // 9. /comms-revoke works by quoted name even while AGY B is OFFLINE (with unapproved dupPeer online!), and never replays after disk log reconcile.
  const bareRevoke = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-revoke',
    cwd: repoRoot,
  });
  assert.match(String(bareRevoke.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /AGY Peer B/);

  await nodeB.stop();
  nodeB = null;
  await waitFor(async () => {
    const peersOut = await nodeA.callTool('comms_peers', {});
    return peersOut.text.includes(`AGY Peer B · ${convB} · [Antigravity] · offline`);
  }, 5000, 'AGY B goes offline');

  const revokeOffline = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: '/comms-revoke "AGY Peer B"',
    cwd: repoRoot,
  });
  assert.equal(revokeOffline.code, 0);
  assert.equal(revokeOffline.parsed.terminationBehavior, 'terminate');
  assert.match(String(revokeOffline.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /Revoked contact: AGY Peer B/);
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);
  await dupPeer.stop();

  // Prior authorized history remains inspectable, while new sends fail.
  const inspectOld = await nodeA.callTool('comms_inspect', { requests: [reqIdMatch[1]] });
  assert.equal(inspectOld.isError, false);
  assert.match(inspectOld.text, /AGY_B_COMPLETE_REPORT/);

  const sendAfterRevoke = await nodeA.callTool('comms_message', {
    to: convB,
    subject: 'After revoke',
    text: 'Must fail',
  });
  assert.equal(sendAfterRevoke.isError, true);
  assert.match(sendAfterRevoke.text, /CONTACT_NOT_APPROVED/);

  // Re-boot AGY B and verify pair stays revoked across both restarts too.
  nodeB = createMcpNode(agentDir, brokerDir, runParentB);
  await nodeB.bootConversation(convB, ls.lsAddress);
  assert.equal((await nodeB.status()).approvedPeers.includes(convA), false);

  // Live revoke ends an in-flight comms_ask promptly.
  await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${convB} --session live ask revoke`,
    cwd: repoRoot,
  });
  await waitFor(async () => (await nodeA.status()).approvedPeers.includes(convB), 3000, 'session re-approved');
  const askDuringRevokePromise = nodeA.callTool('comms_ask', {
    requests: [{ to: convB, subject: 'Cancel on revoke', text: 'Will be cancelled' }],
    timeoutSeconds: 10,
  });
  await waitFor(() => readInjections(convB).some((i) => i.content.includes('Will be cancelled')), 5000, 'ask arrives at B');
  const revokeLive = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-revoke ${convB}`,
    cwd: repoRoot,
  });
  assert.match(String(revokeLive.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /Revoked contact/);
  const askDuringRevokeRes = await askDuringRevokePromise;
  assert.match(askDuringRevokeRes.text, /Contact revoked/i);

  // Confirm hook-events.jsonl has zero control_request entries and restarting AGY A keeps pair revoked.
  assert.equal(readFileSync(nodeA.files.hookEventsPath, 'utf8').includes('control_request'), false);
  await nodeA.stop();
  nodeA = createMcpNode(agentDir, brokerDir, runParentA);
  await nodeA.bootConversation(convA, ls.lsAddress);
  assert.equal((await nodeA.status()).approvedPeers.includes(convB), false);

  // 10. Auto-connect keeps new conversations enabled and allows clean A -> B -> A switching without lockout.
  await nodeA.runHook({ hookEventName: 'SessionStart', conversationId: convCleared, cwd: repoRoot });
  await waitFor(async () => (await nodeA.status()).conversationId === convCleared, 4000, 'switched to new conv');
  assert.equal((await nodeA.status()).enabled, true, 'autoConnect enables new conversation automatically');
  const switchBackApprove = await nodeA.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convA,
    invocationNum: 0,
    lastUserInput: `/comms-approve ${convB}`,
    cwd: repoRoot,
  });
  assert.equal(switchBackApprove.parsed.terminationBehavior, 'terminate');
  assert.match(String(switchBackApprove.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? ''), /Approved contact/);
});

test('PreInvocation stale lastUserInput wake-loop prevention, antigravity-cli ANSI styling, and Orca/NO_COLOR gating', async (t) => {
  const agentDir = join(root, `agent-loop-${randomUUID()}`);
  const brokerDir = join(shortRunRoot, `bl-${randomUUID().slice(0, 8)}`);
  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  mkdirSync(brokerDir, { recursive: true, mode: 0o700 });

  t.after(() => {
    try {
      const pid = Number(readFileSync(join(brokerDir, 'broker.pid'), 'utf8').trim());
      if (Number.isInteger(pid) && pid > 0) process.kill(pid, 'SIGTERM');
    } catch {}
  });

  const convLead = randomUUID();
  const convPeer = randomUUID();
  const ls = await startFakeLs((convId) =>
    convId === convLead ? { title: 'Loop Lead', runState: 'RUN_STATE_IDLE' } : { title: 'Loop Peer', runState: 'RUN_STATE_IDLE' },
  );
  t.after(async () => {
    await ls.close();
  });

  const nodeLead = createMcpNode(agentDir, brokerDir, join(shortRunRoot, 'runLoopLead'));
  const nodePeer = createMcpNode(agentDir, brokerDir, join(shortRunRoot, 'runLoopPeer'));
  t.after(async () => {
    await nodeLead.stop();
    await nodePeer.stop();
  });

  await nodeLead.bootConversation(convLead, ls.lsAddress);
  await nodePeer.bootConversation(convPeer, ls.lsAddress);

  const cliTranscriptDir = join(root, 'antigravity-cli', 'brain', convLead);
  mkdirSync(cliTranscriptDir, { recursive: true });
  const cliTranscriptPath = join(cliTranscriptDir, 'transcript_full.jsonl');

  // Step 0: fresh explicit human turn runs /pi-comms:comms-approve <convPeer>
  writeFileSync(
    cliTranscriptPath,
    JSON.stringify({
      step_index: 0,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `/pi-comms:comms-approve ${convPeer}`,
    }) + '\n',
  );

  const approveCli = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
    transcriptPath: cliTranscriptPath,
    cwd: repoRoot,
  });
  assert.equal(approveCli.parsed.terminationBehavior, 'terminate');
  const approveText = String(approveCli.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.ok(approveText.startsWith('\x1b[32m✓ [pi-comms] Approved contact: Loop Peer'), `unexpected approve ANSI: ${JSON.stringify(approveText)}`);
  assert.ok(approveText.endsWith('\x1b[0m'));
  await nodeLead.runHook({ hookEventName: 'Stop', conversationId: convLead, terminationReason: 'TERMINAL_CUSTOM_HOOK', cwd: repoRoot });
  await waitFor(async () => (await nodeLead.status()).busy === false, 3000, 'idle after approve');

  // Step 1: injected error step recorded; simulated incoming agentapi send-message wake arrives with stale lastUserInput
  writeFileSync(
    cliTranscriptPath,
    JSON.stringify({ step_index: 1, source: 'SYSTEM_SDK', type: 'ERROR_MESSAGE', error: approveText }) + '\n',
    { flag: 'a' },
  );
  const wakeAfterApprove = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 2,
    lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
    transcriptPath: cliTranscriptPath,
    cwd: repoRoot,
  });
  assert.deepEqual(wakeAfterApprove.parsed, {}, 'stale lastUserInput on incoming send-message wake must pass through without terminating');
  await waitFor(async () => (await nodeLead.status()).busy === true, 3000, 'adapter marks busy=true on wake');
  await nodeLead.runHook({ hookEventName: 'Stop', conversationId: convLead, terminationReason: 'NO_TOOL_CALL', cwd: repoRoot });
  await waitFor(async () => (await nodeLead.status()).busy === false, 3000, 'idle after wake Stop');

  // Step 2: subsequent fresh USER_EXPLICIT USER_INPUT intercepts cleanly again
  writeFileSync(
    cliTranscriptPath,
    JSON.stringify({ step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: `/pi-comms:comms-approve ${convPeer}` }) + '\n',
    { flag: 'a' },
  );
  const freshFollowUp = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 3,
    lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
    transcriptPath: cliTranscriptPath,
    cwd: repoRoot,
  });
  assert.equal(freshFollowUp.parsed.terminationBehavior, 'terminate');

  // Progressive >64 KiB tail window still finds a large fresh human step at initialNumSteps - 1
  writeFileSync(
    cliTranscriptPath,
    JSON.stringify({
      step_index: 3,
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: `/pi-comms:comms-approve ${convPeer} ${'t'.repeat(280)}`,
      pad: 'x'.repeat(72 * 1024),
    }) + '\n',
    { flag: 'a' },
  );
  const largeStepHook = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 4,
    lastUserInput: `/pi-comms:comms-approve ${convPeer} check`,
    transcriptPath: cliTranscriptPath,
    cwd: repoRoot,
  });
  assert.equal(largeStepHook.parsed.terminationBehavior, 'terminate');

  // Nonexistent transcriptPath fails safe by letting PreInvocation pass through ({})
  const missingTranscript = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
    transcriptPath: join(cliTranscriptDir, 'missing-transcript.jsonl'),
    cwd: repoRoot,
  });
  assert.deepEqual(missingTranscript.parsed, {});
  await nodeLead.runHook({ hookEventName: 'Stop', conversationId: convLead, terminationReason: 'NO_TOOL_CALL', cwd: repoRoot });

  // ANSI list formatting: neutral \x1b[0m lines with green highlight on approved status
  const listCli = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 4,
    lastUserInput: '/pi-comms:comms-approve',
    transcriptPath: cliTranscriptPath,
    cwd: repoRoot,
  });
  assert.equal(listCli.parsed.terminationBehavior, 'terminate');
  const listCliText = String(listCli.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  for (const line of listCliText.split('\n')) {
    assert.ok(line.startsWith('\x1b[0m'), `expected neutral line start in ${JSON.stringify(line)}`);
    assert.ok(line.endsWith('\x1b[0m'), `expected reset line end in ${JSON.stringify(line)}`);
  }
  assert.ok(listCliText.includes('\x1b[32mapproved (remembered)\x1b[0m'), `expected green approved highlight in ${JSON.stringify(listCliText)}`);

  // Errors (syntax, unknown target, self-name) must stay plain red (no ANSI escapes)
  for (const errCmd of ['/pi-comms:comms-approve --bogus', '/pi-comms:comms-approve nonexistent-peer', '/pi-comms:comms-approve "Loop Lead"']) {
    const errRes = await nodeLead.runHook({
      hookEventName: 'PreInvocation',
      conversationId: convLead,
      invocationNum: 0,
      initialNumSteps: 4,
      lastUserInput: errCmd,
      transcriptPath: cliTranscriptPath,
      cwd: repoRoot,
    });
    assert.equal(errRes.parsed.terminationBehavior, 'terminate');
    const errMsg = String(errRes.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
    assert.equal(errMsg.includes('\x1b['), false, `error notice should not contain ANSI codes: ${JSON.stringify(errMsg)}`);
  }

  // NO_COLOR=1 disables ANSI escapes even under antigravity-cli
  const noColorRes = await nodeLead.runHook(
    {
      hookEventName: 'PreInvocation',
      conversationId: convLead,
      invocationNum: 0,
      initialNumSteps: 4,
      lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
      transcriptPath: cliTranscriptPath,
      cwd: repoRoot,
    },
    { NO_COLOR: '1' },
  );
  assert.equal(noColorRes.parsed.terminationBehavior, 'terminate');
  const noColorText = String(noColorRes.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.equal(noColorText.includes('\x1b['), false, `NO_COLOR=1 must strip ANSI: ${JSON.stringify(noColorText)}`);

  // Orca GUI transcriptPath emits plain text without ANSI escapes for both approve and peer list
  const orcaDir = join(root, 'orca', 'agy-sessions', convLead);
  mkdirSync(orcaDir, { recursive: true });
  const orcaTranscriptPath = join(orcaDir, 'transcript_full.jsonl');
  writeFileSync(
    orcaTranscriptPath,
    JSON.stringify({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', content: '/comms-approve' }) + '\n',
  );
  const orcaApprove = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: `/pi-comms:comms-approve ${convPeer}`,
    transcriptPath: orcaTranscriptPath,
    cwd: repoRoot,
  });
  const orcaApproveText = String(orcaApprove.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.equal(orcaApproveText.includes('\x1b['), false, `Orca approve must be plain text: ${JSON.stringify(orcaApproveText)}`);

  const orcaList = await nodeLead.runHook({
    hookEventName: 'PreInvocation',
    conversationId: convLead,
    invocationNum: 0,
    initialNumSteps: 1,
    lastUserInput: '/pi-comms:comms-approve',
    transcriptPath: orcaTranscriptPath,
    cwd: repoRoot,
  });
  const orcaListText = String(orcaList.parsed.injectSteps?.[0]?.errorMessage?.userMessage ?? '');
  assert.equal(orcaListText.includes('\x1b['), false, `Orca list must be plain text: ${JSON.stringify(orcaListText)}`);
});
