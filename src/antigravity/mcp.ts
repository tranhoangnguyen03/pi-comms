import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { AskInput, InspectInput, MessageInput, PeersInput } from '../schema.ts';
import { INTERCOM_PACKAGE_VERSION } from '../transport/broker/runtime-claim.ts';
import { AgyCommsAdapter, type HookNotification } from './adapter.ts';
import type { LiveCreds } from './ls.ts';
import {
  BOOTSTRAP_SCRIPT_SOURCE,
  PRIVATE_FILE_MODE,
  assertSupportedPlatform,
  ensurePrivateDir,
  formatBootstrapCommand,
  getTempRunFiles,
  resolveNodeBin,
  resolveSystemBin,
  resolveTempRunDir,
} from './paths.ts';
import { writeAtomicPrivateJson } from './store.ts';

try {
  assertSupportedPlatform('Antigravity pi-comms MCP server');
} catch (err) {
  process.stderr.write(`${err instanceof Error ? err.message : String(err)}\n`);
  process.exit(1);
}

const mkfifoBin = resolveSystemBin('mkfifo', ['/usr/bin/mkfifo', '/bin/mkfifo']);
const catBin = resolveSystemBin('cat', ['/bin/cat', '/usr/bin/cat']);

const runDir = resolveTempRunDir(process.ppid);
ensurePrivateDir(runDir);
const files = getTempRunFiles(runDir);
const nodeBin = resolveNodeBin();

writeFileSync(files.bootstrapPath, BOOTSTRAP_SCRIPT_SOURCE, { mode: PRIVATE_FILE_MODE });
chmodSync(files.bootstrapPath, PRIVATE_FILE_MODE);

const bootstrapCommand = formatBootstrapCommand(nodeBin, files.bootstrapPath, files.fifoPath);

let credHoldFd: number | null = null;
let credCatProc: ChildProcess | null = null;
let ipcServer: net.Server | null = null;
let startupReady = false;
type HookEventWithStamp = HookNotification & { updatedAt?: string; seq?: number };
type AppliedHookStamp = { updatedAt: string; seq: number | null; eventName: string };

const queuedIpcEvents: HookEventWithStamp[] = [];
let lastAppliedHookStateRaw: string | null = null;
const lastAppliedByConv = new Map<string, AppliedHookStamp>();
let lastAppliedSessionStartAt = '';
let lastAppliedSessionStartSeq: number | null = null;
let hookQueue: Promise<void> = Promise.resolve();

function enqueueHookTask(fn: () => Promise<void>): Promise<void> {
  const next = hookQueue.then(fn, fn);
  hookQueue = next.catch((err) => {
    process.stderr.write(`pi-comms hookQueue error: ${err instanceof Error ? err.message : String(err)}\n`);
  });
  return next;
}

function shouldApplyHookEvent(ev: HookEventWithStamp, fromDisk: boolean): boolean {
  const convId = ev.conversationId?.trim() || '';
  const updatedAt = typeof ev.updatedAt === 'string' ? ev.updatedAt : '';
  const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : null;

  if (ev.hookEventName === 'SessionStart' && convId) {
    if (seq !== null && lastAppliedSessionStartSeq !== null) {
      if (seq < lastAppliedSessionStartSeq) return false;
      if (
        !fromDisk &&
        seq === lastAppliedSessionStartSeq &&
        lastAppliedHookStateRaw !== null &&
        convId === adapter.getStatus().conversationId
      ) {
        return false;
      }
      return true;
    }
    if (updatedAt && lastAppliedSessionStartAt && updatedAt < lastAppliedSessionStartAt) {
      return false;
    }
    if (
      !fromDisk &&
      updatedAt &&
      updatedAt === lastAppliedSessionStartAt &&
      lastAppliedHookStateRaw !== null &&
      convId === adapter.getStatus().conversationId
    ) {
      return false;
    }
    return true;
  }

  const prev = convId ? lastAppliedByConv.get(convId) : undefined;
  if (!prev) return true;
  if (seq !== null && prev.seq !== null) {
    if (seq < prev.seq) return false;
    if (!fromDisk && seq === prev.seq && lastAppliedHookStateRaw !== null) {
      return false;
    }
    return true;
  }
  if (updatedAt && prev.updatedAt) {
    if (updatedAt < prev.updatedAt) return false;
    if (
      !fromDisk &&
      updatedAt === prev.updatedAt &&
      ev.hookEventName === prev.eventName &&
      lastAppliedHookStateRaw !== null
    ) {
      return false;
    }
  }
  return true;
}

function recordAppliedHookEvent(ev: HookEventWithStamp): void {
  const convId = ev.conversationId?.trim() || '';
  const updatedAt = typeof ev.updatedAt === 'string' ? ev.updatedAt : '';
  const seq = typeof ev.seq === 'number' && Number.isFinite(ev.seq) ? ev.seq : null;
  if (ev.hookEventName === 'SessionStart' && convId) {
    if (updatedAt && updatedAt > lastAppliedSessionStartAt) {
      lastAppliedSessionStartAt = updatedAt;
    }
    if (seq !== null && (lastAppliedSessionStartSeq === null || seq > lastAppliedSessionStartSeq)) {
      lastAppliedSessionStartSeq = seq;
    }
  }
  if (convId) {
    const prev = lastAppliedByConv.get(convId);
    const advancesEvent =
      !prev ||
      (seq !== null ? prev.seq === null || seq >= prev.seq : Boolean(updatedAt && (!prev.updatedAt || updatedAt >= prev.updatedAt)));
    lastAppliedByConv.set(convId, {
      updatedAt: updatedAt && (!prev?.updatedAt || updatedAt > prev.updatedAt) ? updatedAt : (prev?.updatedAt ?? ''),
      seq: seq !== null && (prev?.seq === null || prev?.seq === undefined || seq > prev.seq) ? seq : (prev?.seq ?? null),
      eventName: advancesEvent ? ev.hookEventName : prev.eventName,
    });
  }
}

async function reconcileHookStateFromDisk(): Promise<void> {
  if (!existsSync(files.hookStatePath)) return;
  let raw: string;
  try {
    raw = readFileSync(files.hookStatePath, 'utf8');
  } catch {
    return;
  }
  if (raw === lastAppliedHookStateRaw) return;
  let parsed: HookEventWithStamp;
  try {
    parsed = JSON.parse(raw) as HookEventWithStamp;
  } catch {
    return;
  }
  if (!shouldApplyHookEvent(parsed, true)) {
    lastAppliedHookStateRaw = raw;
    return;
  }
  lastAppliedHookStateRaw = raw;
  recordAppliedHookEvent(parsed);
  await adapter.handleHookEvent({ ...parsed, fromHostSnapshot: true });
}

async function processIpcEvent(ev: HookEventWithStamp): Promise<void> {
  await reconcileHookStateFromDisk();
  if (!shouldApplyHookEvent(ev, false)) {
    return;
  }
  recordAppliedHookEvent(ev);
  await adapter.handleHookEvent(ev);
}

function writeMcpState(state: unknown) {
  try {
    writeAtomicPrivateJson(files.mcpStatePath, {
      pid: process.pid,
      ppid: process.ppid,
      ...(typeof state === 'object' && state !== null ? state : {}),
    });
  } catch {}
}

const adapter = new AgyCommsAdapter({
  bootstrapCommandProvider: () => bootstrapCommand,
  beforeFlush: () => enqueueHookTask(() => reconcileHookStateFromDisk()),
  onStateChange: (status) => writeMcpState(status),
});

function setupCredFifo() {
  try {
    unlinkSync(files.fifoPath);
  } catch {}
  execFileSync(mkfifoBin, ['-m', '600', files.fifoPath]);
  credHoldFd = openSync(files.fifoPath, constants.O_RDWR | constants.O_NONBLOCK);
  credCatProc = spawn(catBin, [files.fifoPath], { stdio: ['ignore', 'pipe', 'pipe'] });
  credCatProc.on('error', (err) => {
    process.stderr.write(`pi-comms cred FIFO reader error: ${err instanceof Error ? err.message : String(err)}\n`);
  });
  credCatProc.stderr?.on('data', (chunk: Buffer | string) => {
    const text = chunk.toString().trim();
    if (text) process.stderr.write(`pi-comms cat stderr: ${text}\n`);
  });

  let buf = '';
  credCatProc.stdout?.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    let nl: number;
    while ((nl = buf.indexOf('\n')) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const msg = JSON.parse(line) as Partial<LiveCreds> & { type?: string };
        if (msg.type === 'credentials' && msg.conversationId && msg.lsAddress && msg.csrfToken) {
          void enqueueHookTask(() => reconcileHookStateFromDisk())
            .then(() =>
              adapter.receiveLiveCredentials({
                conversationId: msg.conversationId!,
                lsAddress: msg.lsAddress!,
                csrfToken: msg.csrfToken!,
                ...(msg.agentapiExe ? { agentapiExe: msg.agentapiExe } : {}),
              }),
            )
            .catch((err) => {
              process.stderr.write(
                `pi-comms receiveLiveCredentials error: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            });
        }
      } catch {}
    }
  });
}

function setupIpcSocket(): Promise<void> {
  try {
    unlinkSync(files.ipcSockPath);
  } catch {}
  ipcServer = net.createServer((sock) => {
    sock.on('error', () => undefined);
    let buf = '';
    sock.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const ev = JSON.parse(line) as HookNotification & { updatedAt?: string };
          if (!startupReady) {
            queuedIpcEvents.push(ev);
          } else {
            void enqueueHookTask(() => processIpcEvent(ev)).catch((err) => {
              process.stderr.write(
                `pi-comms handleHookEvent error: ${err instanceof Error ? err.message : String(err)}\n`,
              );
            });
          }
        } catch {}
      }
    });
  });
  return new Promise((resolvePromise) => {
    let settled = false;
    ipcServer!.on('error', (err) => {
      process.stderr.write(`pi-comms ipcServer error: ${err instanceof Error ? err.message : String(err)}\n`);
      if (!settled) {
        settled = true;
        resolvePromise();
      }
    });
    ipcServer!.listen(files.ipcSockPath, () => {
      try {
        chmodSync(files.ipcSockPath, PRIVATE_FILE_MODE);
      } catch {}
      if (!settled) {
        settled = true;
        resolvePromise();
      }
    });
  });
}

await setupIpcSocket();
await enqueueHookTask(() => reconcileHookStateFromDisk()).catch((err) => {
  process.stderr.write(
    `pi-comms initial handleHookEvent error: ${err instanceof Error ? err.message : String(err)}\n`,
  );
});
while (queuedIpcEvents.length > 0) {
  const ev = queuedIpcEvents.shift()!;
  await enqueueHookTask(() => processIpcEvent(ev)).catch(() => undefined);
}
startupReady = true;
setupCredFifo();
writeMcpState(adapter.getStatus());

function sendRpc(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const TOOL_DEFINITIONS = [
  {
    name: 'comms_peers',
    description:
      'Discover exact pi-comms colleagues (Pi and Antigravity sessions; pair approval originates on Pi). Approved online peers first; discovery sends nothing.',
    inputSchema: PeersInput,
  },
  {
    name: 'comms_message',
    description:
      'Send {to,subject,text,workRef?,recipientLabel?,handoverFrom?,structured?} for a new exchange, or reply/report with {respondTo,text,structured?,report?:{request,state}} where state is progress|needs-input|blocked|complete.',
    inputSchema: MessageInput,
  },
  {
    name: 'comms_ask',
    description:
      'Ask 1–30 existing peers in parallel: {requests:[{to,subject,text,...}],timeoutSeconds?}. Waits for the first linked reply per item.',
    inputSchema: AskInput,
  },
  {
    name: 'comms_inspect',
    description:
      'Inspect pi-comms records without consuming them: {} overview, {requests:[id]}, {exchange}, {peer}, {workRef}, {message}, {queue:"self"}, or {outbox:"self"}.',
    inputSchema: InspectInput,
  },
  {
    name: 'comms_status',
    description:
      'Inspect current Antigravity pi-comms connection status, bound conversationId, and bootstrap command.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

async function handleRpc(msg: {
  id?: unknown;
  method?: string;
  params?: Record<string, unknown>;
}) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    const protocolVersion =
      (params && typeof params.protocolVersion === 'string' && params.protocolVersion) ||
      '2025-11-25';
    if (id !== undefined) {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: 'pi-comms', version: INTERCOM_PACKAGE_VERSION },
        },
      });
    }
    return;
  }

  if (method === 'notifications/initialized' || method === 'initialized' || method === 'notifications/roots/list_changed') {
    return;
  }

  if (method === 'ping') {
    if (id !== undefined) sendRpc({ jsonrpc: '2.0', id, result: {} });
    return;
  }

  if (method === 'tools/list') {
    if (id !== undefined) sendRpc({ jsonrpc: '2.0', id, result: { tools: TOOL_DEFINITIONS } });
    return;
  }

  if (method === 'tools/call') {
    await enqueueHookTask(() => reconcileHookStateFromDisk()).catch(() => undefined);
    const rawName = String(params?.name ?? '');
    const toolName = rawName.includes('/') ? rawName.split('/').pop()! : rawName.includes(':') ? rawName.split(':').pop()! : rawName;
    const args = (params?.arguments ?? {}) as Record<string, unknown>;

    let result;
    if (toolName === 'comms_peers') result = await adapter.toolPeers(args);
    else if (toolName === 'comms_message') result = await adapter.toolMessage(args);
    else if (toolName === 'comms_ask') result = await adapter.toolAsk(args);
    else if (toolName === 'comms_inspect') result = await adapter.toolInspect(args);
    else if (toolName === 'comms_status') result = await adapter.toolStatus();
    else {
      if (id !== undefined) {
        sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${rawName}` } });
      }
      return;
    }

    if (id !== undefined) {
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: result.text }],
          isError: !result.ok,
        },
      });
    }
    return;
  }

  if (id !== undefined) {
    sendRpc({
      jsonrpc: '2.0',
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}

let inBuf: Buffer = Buffer.alloc(0);
process.stdin.on('data', (chunk: Buffer | string) => {
  inBuf = Buffer.concat([inBuf, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)]);
  while (inBuf.length > 0) {
    const nl = inBuf.indexOf(0x0a);
    if (nl === -1) break;
    const line = inBuf.slice(0, nl).toString('utf8').trim();
    inBuf = inBuf.slice(nl + 1);
    if (!line) continue;
    try {
      void handleRpc(JSON.parse(line)).catch((err) => {
        process.stderr.write(`pi-comms handleRpc error: ${err instanceof Error ? err.message : String(err)}\n`);
      });
    } catch {}
  }
});

let shuttingDown = false;
async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  await adapter.stop().catch(() => undefined);
  try {
    credCatProc?.kill('SIGKILL');
  } catch {}
  if (credHoldFd !== null) {
    try {
      closeSync(credHoldFd);
    } catch {}
  }
  try {
    ipcServer?.close();
  } catch {}
  for (const ownedPath of [
    files.bootstrapPath,
    files.fifoPath,
    files.ipcSockPath,
    files.hookStatePath,
    files.mcpStatePath,
  ]) {
    try {
      unlinkSync(ownedPath);
    } catch {}
  }
  try {
    rmdirSync(runDir);
  } catch {}
  process.exit(0);
}

process.stdin.on('end', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
process.on('SIGINT', () => void shutdown());
