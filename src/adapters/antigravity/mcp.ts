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
  inspectAgyHostProcess,
  isExplicitHeadlessOptIn,
  resolveAgyHostPid,
  resolveNodeBin,
  resolveTempRunDir,
} from './paths.ts';
import { WindowManageInput } from './windows.ts';
import { writeAtomicPrivateJson } from './store.ts';

const agyHostPid = resolveAgyHostPid(process.ppid);
const runDir = resolveTempRunDir(agyHostPid);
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

  if (ev.hookEventName === 'SessionStart' || ev.hookEventName === 'PreInvocation') {
    void maybeIngestEnvLiveCreds();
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
    (rec.action === 'connect' ||
      rec.action === 'list_peers' ||
      rec.action === 'approve' ||
      rec.action === 'revoke' ||
      rec.action === 'trust' ||
      rec.action === 'disconnect')
  );
}

function isPingRequest(value: unknown): value is { kind: 'ping'; requestId: string } {
  if (!value || typeof value !== 'object') return false;
  const rec = value as Record<string, unknown>;
  return rec.kind === 'ping' && typeof rec.requestId === 'string';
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

const hostMode = inspectAgyHostProcess(agyHostPid, process.env, process.platform, runDir);
const headlessPrintHost = !isExplicitHeadlessOptIn(process.env) && hostMode.headless;

const adapter = new AgyCommsAdapter({
  bootstrapCommandProvider: () => bootstrapCommand,
  beforeFlush: () => enqueueHookTask(() => reconcileHookStateFromDisk()),
  onStateChange: (status) => writeMcpState(status),
  headlessPrintHost,
  standaloneCliHost: hostMode.standaloneCli,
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
          const msg = JSON.parse(line) as Partial<LiveCreds> & { type?: string; source?: string };
          if (msg.type === 'credentials' && msg.conversationId && msg.lsAddress && typeof msg.csrfToken === 'string') {
            void enqueueHookTask(() => reconcileHookStateFromDisk())
              .then(() =>
                adapter.receiveLiveCredentials(
                  {
                    conversationId: msg.conversationId!,
                    lsAddress: msg.lsAddress!,
                    csrfToken: msg.csrfToken!,
                    ...(msg.agentapiExe ? { agentapiExe: msg.agentapiExe } : {}),
                  },
                  { rejectStale: msg.source === 'hook_env' },
                ),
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
          if (isPingRequest(parsed)) {
            const replyPing = async () => {
              if (startupReady) {
                await reconcileHookStateFromDisk().catch(() => undefined);
              }
              if (sock.destroyed || !sock.writable) return;
              try {
                sock.end(
                  JSON.stringify({
                    kind: 'ping_response',
                    requestId: parsed.requestId,
                    ok: true,
                    pid: process.pid,
                    ...adapter.getStatus(),
                  }) + '\n',
                );
              } catch {}
            };
            void enqueueHookTask(replyPing).catch(() => {
              if (!sock.destroyed && sock.writable) {
                try {
                  sock.end(
                    JSON.stringify({
                      kind: 'ping_response',
                      requestId: parsed.requestId,
                      ok: true,
                      pid: process.pid,
                      ...adapter.getStatus(),
                    }) + '\n',
                  );
                } catch {}
              }
            });
          } else if (isHumanControlRequest(parsed)) {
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
function maybeIngestEnvLiveCreds(): Promise<void> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || '';
  if (!lsAddress) return Promise.resolve();
  const status = adapter.getStatus();
  const convId = status.conversationId;
  if (!convId || !status.enabled || status.hasLiveCreds) {
    return Promise.resolve();
  }
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const agentapiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || '';
  return adapter
    .receiveLiveCredentials(
      {
        conversationId: convId,
        lsAddress,
        csrfToken,
        ...(agentapiExe ? { agentapiExe } : {}),
      },
      { rejectStale: true },
    )
    .then(() => undefined)
    .catch(() => undefined);
}

startupReady = true;
await setupCredServer();
void maybeIngestEnvLiveCreds();
writeMcpState(adapter.getStatus());

function sendRpc(obj: unknown) {
  process.stdout.write(JSON.stringify(obj) + '\n');
}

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
    name: 'comms_windows',
    description:
      'Open, list, wake, close, take over, or clean up visible Pi and Antigravity windows: {action:"spawn"|"list"|"wake"|"stop"|"takeover"|"cleanup", runtime?:"pi"|"agy", scope?:"mine"|"all", name?, target?, targets?, fromOwner?, mode?:"scan"|"close_orphans"|"takeover_orphans"|"prune_only", all?, orphans?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds?}. Spawn auto-approves the new peer and links siblings; wake accepts single target or targets[] and auto-approves woken non-revoked peers; list auto-prunes dead launch debris; takeover, takeover_orphans, and prune_only run directly without confirmation; only closing live orphaned windows (cleanup close_orphans or stop orphans:true) asks human confirmation.',
    inputSchema: WindowManageInput,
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
    else if (toolName === 'comms_windows') result = await adapter.toolWindows(args);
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
    files.hostModePath,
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
