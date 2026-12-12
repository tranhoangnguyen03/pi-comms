import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  openSync,
  readSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import net from 'node:net';
import { AskInput, InspectInput, MessageInput, PeersInput } from '../../core/schema.ts';
import { INTERCOM_PACKAGE_VERSION } from '../../transport/broker/runtime-claim.ts';
import {
  AgyCommsAdapter,
  type HookNotification,
  type HumanControlRequest,
  type HumanControlResponse,
} from './adapter.ts';
import type { LiveCreds } from './ls.ts';
import {
  BOOTSTRAP_SCRIPT_SOURCE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  formatBootstrapCommand,
  getTempRunFiles,
  resolveNodeBin,
  resolveTempRunDir,
} from './paths.ts';
import { PiManageInput } from './pi-launcher.ts';
import { writeAtomicPrivateJson } from './store.ts';

const runDir = resolveTempRunDir(process.ppid);
ensurePrivateDir(runDir);
const files = getTempRunFiles(runDir);
const nodeBin = resolveNodeBin();

writeFileSync(files.bootstrapPath, BOOTSTRAP_SCRIPT_SOURCE, { mode: PRIVATE_FILE_MODE });
if (process.platform !== 'win32') {
  chmodSync(files.bootstrapPath, PRIVATE_FILE_MODE);
}

const bootstrapCommand = formatBootstrapCommand(nodeBin, files.bootstrapPath, files.credSockPath);

let credServer: net.Server | null = null;
let ipcServer: net.Server | null = null;
let startupReady = false;
type HookEventRecord = HookNotification & { eventId?: string; updatedAt?: string };
type QueuedIpcItem =
  | { kind: 'event'; ev: HookEventRecord }
  | { kind: 'control'; req: HumanControlRequest; sock: net.Socket };

const queuedIpcItems: QueuedIpcItem[] = [];
let hookLogDev: bigint | null = null;
let hookLogIno: bigint | null = null;
let hookLogOffset = 0;
let hookLogRemainder: Buffer = Buffer.alloc(0);
const seenEventIds = new Set<string>();
const deferredByConv = new Map<string, HookEventRecord[]>();
const MAX_SEEN_EVENT_IDS = 4096;
const MAX_DEFERRED_CONVS = 16;
const MAX_DEFERRED_EVENTS_PER_CONV = 16;
let hookQueue: Promise<void> = Promise.resolve();

function enqueueHookTask(fn: () => Promise<void>): Promise<void> {
  const next = hookQueue.then(fn, fn);
  hookQueue = next.catch((err) => {
    process.stderr.write(`pi-comms hookQueue error: ${err instanceof Error ? err.message : String(err)}\n`);
  });
  return next;
}

async function applyHookEventOnce(ev: HookEventRecord): Promise<void> {
  const eventId = typeof ev.eventId === 'string' && ev.eventId.length > 0 ? ev.eventId : null;
  if (eventId && seenEventIds.has(eventId)) return;

  const applied = await adapter.handleHookEvent(ev);
  const convId = ev.conversationId?.trim() || '';
  if (!applied) {
    if ((ev.hookEventName !== 'Stop' || deferredByConv.has(convId)) && convId) {
      let list = deferredByConv.get(convId);
      if (!list) {
        if (deferredByConv.size >= MAX_DEFERRED_CONVS) {
          const oldestConv = deferredByConv.keys().next().value;
          if (oldestConv !== undefined) deferredByConv.delete(oldestConv);
        }
        list = [];
        deferredByConv.set(convId, list);
      }
      if (!eventId || !list.some((item) => item.eventId === eventId)) {
        if (list.length >= MAX_DEFERRED_EVENTS_PER_CONV) list.shift();
        list.push(ev);
      }
    }
    return;
  }

  if (eventId) {
    seenEventIds.add(eventId);
    if (seenEventIds.size > MAX_SEEN_EVENT_IDS) {
      const oldest = seenEventIds.values().next().value;
      if (oldest !== undefined) seenEventIds.delete(oldest);
    }
  }

  if (ev.hookEventName === 'SessionStart' && convId) {
    const queued = deferredByConv.get(convId);
    if (queued) {
      deferredByConv.delete(convId);
      for (const item of queued) {
        await applyHookEventOnce(item);
      }
    }
  }
}

function resetHookLogCursor(): void {
  hookLogDev = null;
  hookLogIno = null;
  hookLogOffset = 0;
  hookLogRemainder = Buffer.alloc(0);
}

async function reconcileHookStateFromDisk(): Promise<void> {
  if (!existsSync(files.hookEventsPath)) {
    resetHookLogCursor();
    return;
  }
  let fd: number | null = null;
  let chunkBuf: Buffer = Buffer.alloc(0);
  try {
    fd = openSync(files.hookEventsPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      resetHookLogCursor();
      return;
    }
    const fileSize = Number(st.size);
    if (hookLogDev !== st.dev || hookLogIno !== st.ino || fileSize < hookLogOffset) {
      hookLogDev = st.dev;
      hookLogIno = st.ino;
      hookLogOffset = 0;
      hookLogRemainder = Buffer.alloc(0);
    }
    const toRead = fileSize - hookLogOffset;
    if (toRead > 0) {
      const buf = Buffer.allocUnsafe(toRead);
      let filled = 0;
      while (filled < toRead) {
        const n = readSync(fd, buf, filled, toRead - filled, hookLogOffset + filled);
        if (n <= 0) break;
        filled += n;
      }
      hookLogOffset += filled;
      chunkBuf = filled === toRead ? buf : buf.subarray(0, filled);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT' || code === 'EISDIR' || code === 'EPERM') {
      resetHookLogCursor();
    }
    return;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
  if (!chunkBuf.length) return;
  const combined = hookLogRemainder.length ? Buffer.concat([hookLogRemainder, chunkBuf]) : chunkBuf;
  const parsedEvents: HookEventRecord[] = [];
  let lineStart = 0;
  let nlIdx: number;
  while ((nlIdx = combined.indexOf(0x0a, lineStart)) !== -1) {
    const line = combined.subarray(lineStart, nlIdx).toString('utf8').trim();
    lineStart = nlIdx + 1;
    if (!line) continue;
    try {
      parsedEvents.push(JSON.parse(line) as HookEventRecord);
    } catch {}
  }
  hookLogRemainder = lineStart < combined.length ? Buffer.from(combined.subarray(lineStart)) : Buffer.alloc(0);
  for (const ev of parsedEvents) {
    try {
      await applyHookEventOnce(ev);
    } catch (err) {
      process.stderr.write(`pi-comms hook log apply error: ${err instanceof Error ? err.message : String(err)}\n`);
    }
  }
}

async function processIpcEvent(ev: HookEventRecord): Promise<void> {
  await reconcileHookStateFromDisk();
  await applyHookEventOnce(ev);
}

function isHumanControlRequest(value: unknown): value is HumanControlRequest {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return (
    rec.kind === 'control_request' &&
    typeof rec.requestId === 'string' &&
    typeof rec.conversationId === 'string' &&
    (rec.action === 'list_peers' || rec.action === 'approve' || rec.action === 'revoke')
  );
}

function sendControlSocketResponse(sock: net.Socket, requestId: string, resp: HumanControlResponse): void {
  if (sock.destroyed || !sock.writable) return;
  try {
    sock.end(JSON.stringify({ kind: 'control_response', requestId, ...resp }) + '\n');
  } catch {}
}

async function processControlRequest(req: HumanControlRequest, sock: net.Socket): Promise<void> {
  const isDisconnected = () => sock.destroyed || !sock.writable;
  if (isDisconnected()) return;
  await reconcileHookStateFromDisk();
  if (isDisconnected()) return;
  let resp: HumanControlResponse;
  try {
    resp = await adapter.handleHumanControl(req, isDisconnected);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    resp = { ok: false, errorCode: 'CONTROL_FAILED', notice: `[pi-comms] ${msg}` };
  }
  sendControlSocketResponse(sock, req.requestId, resp);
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

function setupCredServer(): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      unlinkSync(files.credSockPath);
    } catch {}
  }
  credServer = net.createServer((sock) => {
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
          const msg = JSON.parse(line) as Partial<LiveCreds> & { type?: string };
          if (msg.type === 'credentials' && msg.conversationId && msg.lsAddress && typeof msg.csrfToken === 'string') {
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
  });
  return new Promise((resolvePromise) => {
    let settled = false;
    credServer!.on('error', (err) => {
      process.stderr.write(`pi-comms credServer error: ${err instanceof Error ? err.message : String(err)}\n`);
      if (!settled) {
        settled = true;
        resolvePromise();
      }
    });
    credServer!.listen(files.credSockPath, () => {
      if (process.platform !== 'win32') {
        try {
          chmodSync(files.credSockPath, PRIVATE_FILE_MODE);
        } catch {}
      }
      if (!settled) {
        settled = true;
        resolvePromise();
      }
    });
  });
}

function setupIpcSocket(): Promise<void> {
  if (process.platform !== 'win32') {
    try {
      unlinkSync(files.ipcSockPath);
    } catch {}
  }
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
          const parsed = JSON.parse(line) as unknown;
          if (isHumanControlRequest(parsed)) {
            if (!startupReady) {
              queuedIpcItems.push({ kind: 'control', req: parsed, sock });
            } else {
              void enqueueHookTask(() => processControlRequest(parsed, sock)).catch((err) => {
                process.stderr.write(
                  `pi-comms controlRequest error: ${err instanceof Error ? err.message : String(err)}\n`,
                );
                sendControlSocketResponse(sock, parsed.requestId, {
                  ok: false,
                  errorCode: 'CONTROL_FAILED',
                  notice: `[pi-comms] Control error: ${err instanceof Error ? err.message : String(err)}`,
                });
              });
            }
          } else {
            const ev = parsed as HookEventRecord;
            if (!startupReady) {
              queuedIpcItems.push({ kind: 'event', ev });
            } else {
              void enqueueHookTask(() => processIpcEvent(ev)).catch((err) => {
                process.stderr.write(
                  `pi-comms handleHookEvent error: ${err instanceof Error ? err.message : String(err)}\n`,
                );
              });
            }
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
      if (process.platform !== 'win32') {
        try {
          chmodSync(files.ipcSockPath, PRIVATE_FILE_MODE);
        } catch {}
      }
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
while (queuedIpcItems.length > 0) {
  const item = queuedIpcItems.shift()!;
  if (item.kind === 'event') {
    await enqueueHookTask(() => processIpcEvent(item.ev)).catch(() => undefined);
  } else {
    if (item.sock.destroyed) continue;
    await enqueueHookTask(() => processControlRequest(item.req, item.sock)).catch((err) => {
      sendControlSocketResponse(item.sock, item.req.requestId, {
        ok: false,
        errorCode: 'CONTROL_FAILED',
        notice: `[pi-comms] Control error: ${err instanceof Error ? err.message : String(err)}`,
      });
    });
  }
}
startupReady = true;
await setupCredServer();
writeMcpState(adapter.getStatus());

function sendRpc(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

const PeerManageInputSchema = {
  type: 'object',
  properties: {
    runtime: {
      type: 'string',
      enum: ['pi', 'agy'],
      description: 'Target peer runtime: "pi" for a visible Pi terminal window, or "agy" for a visible Antigravity terminal window.',
    },
    action: {
      type: 'string',
      enum: ['spawn', 'wake', 'list', 'stop'],
      description: 'Lifecycle action: spawn, wake, list, or stop.',
    },
    name: { type: 'string', minLength: 1, description: 'Friendly peer name for spawn.' },
    target: { type: 'string', minLength: 1, description: 'Saved peer name or exact UUID for wake or stop.' },
    all: { type: 'boolean', description: 'For stop: stop all currently managed windows for the chosen runtime.' },
    cwd: { type: 'string', minLength: 1, description: 'Workspace folder for spawn.' },
    model: { type: 'string', minLength: 1, description: 'Optional model override for spawn or wake.' },
    fresh: { type: 'boolean', description: 'For spawn: always create a fresh session.' },
    askPermissions: { type: 'boolean', description: 'Antigravity only: disable --dangerously-skip-permissions.' },
    timeoutSeconds: { type: 'integer', minimum: 5, maximum: 180, description: 'Max seconds to wait for peer online.' },
  },
  required: ['runtime', 'action'],
  additionalProperties: false,
};

const TOOL_DEFINITIONS = [
  {
    name: 'comms_peers',
    description:
      'Discover exact pi-comms colleagues (Pi and Antigravity sessions; approve via /pi-comms:comms-approve in Antigravity or /comms approve in Pi). Approved online peers first; discovery sends nothing.',
    inputSchema: PeersInput,
  },
  {
    name: 'comms_message',
    description:
      'Send {to,subject,text,refs?,corrects?,workRef?,recipientLabel?,handoverFrom?,structured?} for a new exchange, or reply/report with {respondTo,text,refs?,corrects?,structured?,report?:{request,state}} where state is progress|needs-input|blocked|complete. In your reply to the user, briefly quote the recipient, subject, and message sent (first ~5 lines if long) since Antigravity collapses MCP calls.',
    inputSchema: MessageInput,
  },
  {
    name: 'comms_ask',
    description:
      'Ask 1–30 existing peers in parallel: {requests:[{to,subject,text,...}],timeoutSeconds?}. Waits for the first linked reply per item. In your reply to the user, briefly quote the question sent and each peer reply received (first ~5 lines if long) since Antigravity collapses MCP calls.',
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
  {
    name: 'comms_peer',
    description:
      'Spawn, wake, list, or stop visible Pi or Antigravity peer windows sharing the active pi-comms broker: {runtime:"pi"|"agy", action:"spawn"|"wake"|"list"|"stop", name?, target?, all?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds?}. Spawning a brand-new peer automatically creates a remembered pair approval between this Antigravity session and that child peer; waking or finding an already-online peer never auto-approves.',
    inputSchema: PeerManageInputSchema,
  },
  {
    name: 'comms_pi',
    description:
      'Spawn, wake, list, or stop visible Pi terminal windows sharing the active pi-comms broker: {action:"spawn"|"wake"|"list"|"stop", name?, target?, all?, cwd?, model?, fresh?, timeoutSeconds?}. Spawn opens a clean new visible Pi window in the target workspace (or returns already_online if a Pi peer with that name is already online in that same workspace unless fresh:true) and waits until online. Spawning a brand-new Pi peer automatically creates a remembered pair approval between this Antigravity session and that child peer; waking or connecting to a pre-existing peer never auto-approves (ask the user to run /pi-comms:comms-approve <uuid> or /comms approve in Pi if unapproved). Wake explicitly reopens a saved offline Pi peer in its saved workspace (resuming its saved transcript on disk when present). Stop closes live managed Pi window(s). When a saved offline Pi peer needs a live reply via comms_ask, check comms_pi({action:"list"}) and wake it before asking (async comms_message returning queued is already saved by the broker).',
    inputSchema: PiManageInput,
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
    else if (toolName === 'comms_peer') result = await adapter.toolPeer(args);
    else if (toolName === 'comms_pi') result = await adapter.toolPi(args);
    else {
      if (id !== undefined) {
        sendRpc({ jsonrpc: '2.0', id, error: { code: -32601, message: `Unknown tool: ${rawName}` } });
      }
      return;
    }

    if (id !== undefined) {
      const structuredContent = result.ok
        ? { ok: true, data: result.data ?? null, observedAt: result.observedAt }
        : { ok: false, error: result.error ?? null, observedAt: result.observedAt };
      sendRpc({
        jsonrpc: '2.0',
        id,
        result: {
          content: [{ type: 'text', text: result.text }],
          structuredContent,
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
    credServer?.close();
  } catch {}
  try {
    ipcServer?.close();
  } catch {}
  const ownedPaths = [
    files.bootstrapPath,
    files.hookEventsPath,
    files.mcpStatePath,
    ...(process.platform !== 'win32' ? [files.credSockPath, files.ipcSockPath] : []),
  ];
  for (const ownedPath of ownedPaths) {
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
