import { chmodSync, closeSync, existsSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import net from 'node:net';
import { Id, validate } from '../schema.ts';
import {
  BOOTSTRAP_SCRIPT_SOURCE,
  PRIVATE_FILE_MODE,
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

async function acquireHookStateLock(lockPath: string, timeoutMs = 1500): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const fd = openSync(lockPath, 'wx', PRIVATE_FILE_MODE);
      try {
        writeSync(fd, `${process.pid}\n`);
      } catch {}
      return fd;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        return null;
      }
      let removedStale = false;
      try {
        const st = lstatSync(lockPath);
        const ageMs = Date.now() - st.mtimeMs;
        let pidDead = false;
        try {
          const raw = readFileSync(lockPath, 'utf8').trim();
          if (/^\d+$/.test(raw)) {
            const holderPid = Number(raw);
            if (holderPid > 0 && holderPid !== process.pid) {
              try {
                process.kill(holderPid, 0);
              } catch (killErr) {
                if ((killErr as NodeJS.ErrnoException)?.code === 'ESRCH') {
                  pidDead = true;
                }
              }
            }
          }
        } catch {}
        if (pidDead || ageMs > 5000) {
          try {
            unlinkSync(lockPath);
            removedStale = true;
          } catch {}
        }
      } catch {
        // Lock may have just been released; retry shortly.
      }
      if (!removedStale) {
        await new Promise((r) => setTimeout(r, 8));
      }
    }
  }
  return null;
}

function releaseHookStateLock(lockPath: string, fd: number | null) {
  if (fd === null) return;
  try {
    closeSync(fd);
  } catch {}
  try {
    unlinkSync(lockPath);
  } catch {}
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

  const lockFd = await acquireHookStateLock(files.hookLockPath);
  if (lockFd === null) {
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
  try {
    const priorHookState = readHookState(files.hookStatePath);
    const priorFenced = Array.isArray(priorHookState?.fencedConversationIds)
      ? priorHookState.fencedConversationIds
          .map((id) => validUuid(id))
          .filter((id): id is string => id !== null)
      : [];
    const priorConvId = validUuid(priorHookState?.conversationId);
    if (!conversationId && (priorConvId !== null || priorHookState !== null)) {
      process.stdout.write('{}\n');
      return;
    }
    if (
      (conversationId && priorFenced.includes(conversationId)) ||
      (hookEventName === 'Stop' && priorConvId && conversationId && priorConvId !== conversationId)
    ) {
      process.stdout.write('{}\n');
      return;
    }

    const fencedSet = new Set(priorFenced);
    if (hookEventName === 'SessionStart' && priorConvId && conversationId && priorConvId !== conversationId) {
      fencedSet.add(priorConvId);
    }
    const fencedConversationIds = [...fencedSet].slice(-32);
    const nextSeq =
      (typeof priorHookState?.seq === 'number' && Number.isFinite(priorHookState.seq) ? priorHookState.seq : 0) + 1;

    const optInAuthorizedConvId = explicitConnect
      ? conversationId
      : conversationId && priorHookState?.optInAuthorizedConvId === conversationId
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
    } catch {}
  } finally {
    releaseHookStateLock(files.hookLockPath, lockFd);
  }

  await sendIpcNotification(files.ipcSockPath, hookState);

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
