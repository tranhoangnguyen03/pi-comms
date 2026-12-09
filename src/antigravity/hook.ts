import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import net from 'node:net';
import { Id, validate } from '../schema.ts';
import {
  BOOTSTRAP_SCRIPT_SOURCE,
  PRIVATE_FILE_MODE,
  TEMP_DIR_MODE,
  ensurePrivateDir,
  formatBootstrapCommand,
  getTempRunFiles,
  resolveAgyStateDir,
  resolveNodeBin,
  resolveTempRunDir,
} from './paths.ts';
import { PeerRegistry, writeAtomicPrivateJson } from './store.ts';

interface HookInput {
  hookEventName?: string;
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  cwd?: string;
  terminationReason?: string;
}

interface HookStateSnapshot {
  hookEventName?: string;
  conversationId?: string | null;
  cwd?: string;
  terminationReason?: string | null;
  explicitConnect?: boolean;
  optInAuthorizedConvId?: string | null;
  fencedConversationIds?: string[];
  seq?: number;
  updatedAt?: string;
}

function writeHookLockFile(lockPath: string, token: string): number {
  const fd = openSync(lockPath, 'wx', PRIVATE_FILE_MODE);
  try {
    writeSync(fd, `${process.pid}\n${Date.now()}\n${token}\n`);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {}
    throw err;
  }
  return fd;
}

function isHookLockStale(lockPath: string): boolean {
  let st;
  try {
    st = lstatSync(lockPath);
  } catch {
    return false;
  }
  if (st.isSymbolicLink()) return true;
  let raw = '';
  try {
    raw = readFileSync(lockPath, 'utf8').trim();
  } catch {
    return false;
  }
  const [pidLine = ''] = raw.split('\n');
  if (/^\d+$/.test(pidLine)) {
    const holderPid = Number(pidLine);
    if (Number.isSafeInteger(holderPid) && holderPid > 0) {
      if (holderPid === process.pid) return false;
      try {
        process.kill(holderPid, 0);
        return false;
      } catch (err) {
        return (err as NodeJS.ErrnoException)?.code === 'ESRCH';
      }
    }
  }
  return Date.now() - st.mtimeMs > 5_000;
}

function reclaimStaleHookLock(lockPath: string, reclaimDir: string, token: string): number | null {
  let acquiredReclaimDir = false;
  try {
    mkdirSync(reclaimDir, { mode: TEMP_DIR_MODE });
    acquiredReclaimDir = true;
  } catch {
    try {
      if (Date.now() - lstatSync(reclaimDir).mtimeMs > 5_000) {
        rmdirSync(reclaimDir);
      }
    } catch {}
    return null;
  }
  try {
    if (!isHookLockStale(lockPath)) {
      return null;
    }
    try {
      unlinkSync(lockPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
        return null;
      }
    }
    try {
      return writeHookLockFile(lockPath, token);
    } catch {
      return null;
    }
  } finally {
    if (acquiredReclaimDir) {
      try {
        rmdirSync(reclaimDir);
      } catch {}
    }
  }
}

async function acquireHookStateLock(
  lockPath: string,
  reclaimDir: string,
  timeoutMs = 1500,
): Promise<{ fd: number; token: string } | null> {
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      return { fd: writeHookLockFile(lockPath, token), token };
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return null;
      }
      if (isHookLockStale(lockPath)) {
        const reclaimedFd = reclaimStaleHookLock(lockPath, reclaimDir, token);
        if (reclaimedFd !== null) {
          return { fd: reclaimedFd, token };
        }
      }
      await new Promise((r) => setTimeout(r, 8));
    }
  }
  return null;
}

function releaseHookStateLock(lockPath: string, lock: { fd: number; token: string } | null) {
  if (!lock) return;
  try {
    const fdStat = fstatSync(lock.fd);
    const pathStat = lstatSync(lockPath);
    if (fdStat.dev === pathStat.dev && fdStat.ino === pathStat.ino) {
      const [, , currentToken = ''] = readFileSync(lockPath, 'utf8').trim().split('\n');
      if (currentToken === lock.token) {
        unlinkSync(lockPath);
      }
    }
  } catch {
  } finally {
    try {
      closeSync(lock.fd);
    } catch {}
  }
}

function validUuid(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    validate(Id, value);
    return value;
  } catch {
    return null;
  }
}

interface McpStateSnapshot {
  conversationId?: string | null;
  enabled?: boolean;
  connected?: boolean;
  hasLiveCreds?: boolean;
}

async function readStdinText(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString('utf8');
}

function sendIpcNotification(sockPath: string, payload: unknown): Promise<void> {
  if (!existsSync(sockPath)) return Promise.resolve();
  return new Promise((resolve) => {
    const client = net.createConnection(sockPath);
    const timer = setTimeout(() => {
      client.destroy();
      resolve();
    }, 400);

    const finish = () => {
      clearTimeout(timer);
      resolve();
    };

    client.on('connect', () => {
      client.end(JSON.stringify(payload) + '\n', finish);
    });
    client.on('error', finish);
  });
}

function readHookState(hookStatePath: string): HookStateSnapshot | null {
  if (!existsSync(hookStatePath)) return null;
  try {
    return JSON.parse(readFileSync(hookStatePath, 'utf8')) as HookStateSnapshot;
  } catch {
    return null;
  }
}

function readMcpState(mcpStatePath: string): McpStateSnapshot | null {
  if (!existsSync(mcpStatePath)) return null;
  try {
    return JSON.parse(readFileSync(mcpStatePath, 'utf8')) as McpStateSnapshot;
  } catch {
    return null;
  }
}

function isExplicitConnectInput(input: string): boolean {
  if (!input) return false;
  const trimmed = input.trim();
  if (/^\/(?:pi-comms:)?comms-connect(?:\s|$)/i.test(trimmed)) return true;
  return /^(?:# Connect to pi-comms\s*\r?\n)?<!-- pi-comms:comms-connect -->/.test(trimmed);
}

function ensureBootstrapScript(bootstrapPath: string) {
  let current = '';
  try {
    current = readFileSync(bootstrapPath, 'utf8');
  } catch {}
  if (current !== BOOTSTRAP_SCRIPT_SOURCE) {
    writeFileSync(bootstrapPath, BOOTSTRAP_SCRIPT_SOURCE, { mode: PRIVATE_FILE_MODE });
  }
  chmodSync(bootstrapPath, PRIVATE_FILE_MODE);
}

async function main() {
  if (process.platform === 'win32') {
    process.stdout.write('{}\n');
    return;
  }
  const raw = await readStdinText();
  let input: HookInput = {};
  if (raw.trim()) {
    try {
      input = JSON.parse(raw) as HookInput;
    } catch {
      process.stdout.write('{}\n');
      return;
    }
  }

  const hookEventName = input.hookEventName?.trim() || '';
  const rawConvId = input.conversationId?.trim() || '';
  let conversationId: string | null = null;
  if (rawConvId) {
    try {
      validate(Id, rawConvId);
      conversationId = rawConvId;
    } catch {
      conversationId = null;
    }
  }
  if (!conversationId) {
    process.stdout.write('{}\n');
    return;
  }
  const cwd = input.cwd?.trim() || process.cwd();
  const terminationReason = input.terminationReason?.trim() || null;
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';

  const runDir = resolveTempRunDir(process.ppid);
  ensurePrivateDir(runDir);
  const files = getTempRunFiles(runDir);

  const explicitConnect =
    hookEventName === 'PreInvocation' &&
    Boolean(conversationId) &&
    isExplicitConnectInput(lastUserInput);

  const lock = await acquireHookStateLock(files.hookLockPath, files.hookReclaimLockDir);
  if (!lock) {
    process.stdout.write('{}\n');
    return;
  }

  let hookState: HookStateSnapshot & {
    hookEventName: string;
    conversationId: string | null;
    cwd: string;
    terminationReason: string | null;
    explicitConnect: boolean;
    optInAuthorizedConvId: string | null;
    fencedConversationIds: string[];
    seq: number;
    updatedAt: string;
  };
  let wroteSnapshot = false;
  try {
    const priorHookState = readHookState(files.hookStatePath);
    const priorFenced = Array.isArray(priorHookState?.fencedConversationIds)
      ? priorHookState.fencedConversationIds
          .map((id) => validUuid(id))
          .filter((id): id is string => id !== null)
      : [];
    const priorConvId = validUuid(priorHookState?.conversationId);
    if (
      priorFenced.includes(conversationId) ||
      (hookEventName === 'Stop' && priorConvId && priorConvId !== conversationId)
    ) {
      process.stdout.write('{}\n');
      return;
    }

    const fencedSet = new Set(priorFenced);
    if (hookEventName === 'SessionStart' && priorConvId && priorConvId !== conversationId) {
      fencedSet.add(priorConvId);
    }
    const fencedConversationIds = [...fencedSet].slice(-32);
    const nextSeq =
      (typeof priorHookState?.seq === 'number' && Number.isFinite(priorHookState.seq) ? priorHookState.seq : 0) + 1;

    const optInAuthorizedConvId = explicitConnect
      ? conversationId
      : priorHookState?.optInAuthorizedConvId === conversationId
        ? conversationId
        : null;

    hookState = {
      hookEventName,
      conversationId,
      cwd,
      terminationReason,
      explicitConnect,
      optInAuthorizedConvId,
      fencedConversationIds,
      seq: nextSeq,
      updatedAt: new Date().toISOString(),
    };

    try {
      writeAtomicPrivateJson(files.hookStatePath, hookState);
      wroteSnapshot = true;
    } catch {}
  } finally {
    releaseHookStateLock(files.hookLockPath, lock);
  }

  const { seq: _uncommittedSeq, ...withoutSeq } = hookState;
  await sendIpcNotification(files.ipcSockPath, wroteSnapshot ? hookState : withoutSeq);

  if (hookEventName !== 'PreInvocation') {
    process.stdout.write('{}\n');
    return;
  }

  const mcpState = readMcpState(files.mcpStatePath);
  const hasLiveCredsForConv = Boolean(
    mcpState?.hasLiveCreds === true &&
      conversationId &&
      mcpState.conversationId === conversationId,
  );

  const persistedPeer = conversationId
    ? new PeerRegistry(resolveAgyStateDir()).isEnabled(conversationId)
    : false;

  if (hasLiveCredsForConv || !conversationId || (!explicitConnect && !persistedPeer)) {
    process.stdout.write('{}\n');
    return;
  }

  ensureBootstrapScript(files.bootstrapPath);
  const nodeBin = resolveNodeBin();
  const bootstrapCmd = formatBootstrapCommand(nodeBin, files.bootstrapPath, files.fifoPath);

  const systemMessage = explicitConnect
    ? `[pi-comms] To connect this Antigravity conversation to pi-comms, FIRST execute this exact command with run_command (writes live credentials into the private FIFO; ok: true means the credentials were sent to the FIFO, not yet broker confirmation): ${bootstrapCmd} — then call comms_status and comms_peers (via call_mcp_tool or direct pi-comms_pi-comms/* tools) when declared in this turn's toolset and only report connected: true once confirmed by comms_status.`
    : `[pi-comms] This Antigravity conversation (${conversationId}) is registered in pi-comms and restarting in a new process. BEFORE answering the user or calling any comms_* tool, execute this exact command with run_command to restore live session credentials: ${bootstrapCmd}`;

  process.stdout.write(
    JSON.stringify({
      injectSteps: [{ systemMessage: { systemMessage } }],
      terminationBehavior: '',
    }) + '\n',
  );
}

void main().catch(() => {
  process.stdout.write('{}\n');
});
