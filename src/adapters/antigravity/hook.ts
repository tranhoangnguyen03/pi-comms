import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  openSync,
  readFileSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import net from 'node:net';
import { Id, validate } from '../../core/schema.ts';
import { formatControlErrorNotice, parseHumanPairCommand } from './commands.ts';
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
import { PeerRegistry } from './store.ts';

interface HookInput {
  hookEventName?: string;
  conversationId?: string;
  invocationNum?: number;
  lastUserInput?: string;
  cwd?: string;
  terminationReason?: string;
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

interface IpcControlResponse {
  kind?: string;
  requestId?: string;
  ok?: boolean;
  notice?: string;
}

type IpcControlOutcome =
  | { status: 'response'; resp: IpcControlResponse }
  | { status: 'unavailable' }
  | { status: 'timeout' }
  | { status: 'closed' };

function sendIpcControlRequest(
  sockPath: string,
  payload: unknown,
  timeoutMs = 10000,
): Promise<IpcControlOutcome> {
  if (!existsSync(sockPath)) return Promise.resolve({ status: 'unavailable' });
  return new Promise((resolve) => {
    const client = net.createConnection(sockPath);
    let settled = false;
    let wroteRequest = false;
    let buf = '';
    const done = (result: IpcControlOutcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      client.destroy();
      resolve(result);
    };
    const timer = setTimeout(() => done(wroteRequest ? { status: 'timeout' } : { status: 'unavailable' }), timeoutMs);

    client.on('connect', () => {
      wroteRequest = true;
      client.write(JSON.stringify(payload) + '\n');
    });
    client.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      const nl = buf.indexOf('\n');
      if (nl === -1) return;
      const line = buf.slice(0, nl).trim();
      try {
        done({ status: 'response', resp: JSON.parse(line) as IpcControlResponse });
      } catch {
        done({ status: 'closed' });
      }
    });
    client.on('end', () => {
      const line = buf.trim();
      if (!line) {
        done(wroteRequest ? { status: 'closed' } : { status: 'unavailable' });
        return;
      }
      try {
        done({ status: 'response', resp: JSON.parse(line) as IpcControlResponse });
      } catch {
        done({ status: 'closed' });
      }
    });
    client.on('close', () => done(wroteRequest ? { status: 'closed' } : { status: 'unavailable' }));
    client.on('error', () => done(wroteRequest ? { status: 'closed' } : { status: 'unavailable' }));
  });
}

// Empirically verified on agy 1.5.27: systemMessage without metadata is hidden in TUI
// and systemMessage.metadata string maps panic in proto_utils.go scrubMessage;
// errorMessage.userMessage + terminationBehavior:"terminate" renders inline cleanly with 0 LLM calls.
function formatPreInvocationNotice(text: string): string {
  return (
    JSON.stringify({
      injectSteps: [{ errorMessage: { userMessage: text } }],
      terminationBehavior: 'terminate',
    }) + '\n'
  );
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
  const cwd = (input.cwd?.trim() || process.cwd()).slice(0, 1024);
  const terminationReason = input.terminationReason?.trim()?.slice(0, 256) || null;
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';

  const runDir = resolveTempRunDir(process.ppid);
  ensurePrivateDir(runDir);
  const files = getTempRunFiles(runDir);

  if (hookEventName === 'PreInvocation') {
    const cmd = parseHumanPairCommand(lastUserInput, input.invocationNum);
    if (cmd) {
      if (cmd.kind === 'error') {
        process.stdout.write(formatPreInvocationNotice(formatControlErrorNotice(cmd.message)));
        return;
      }
      const controlReq =
        cmd.kind === 'approve_list'
          ? {
              kind: 'control_request',
              requestId: randomUUID(),
              conversationId,
              cwd,
              action: 'list_peers',
              onlyApproved: false,
            }
          : cmd.kind === 'revoke_list'
            ? {
                kind: 'control_request',
                requestId: randomUUID(),
                conversationId,
                cwd,
                action: 'list_peers',
                onlyApproved: true,
              }
            : cmd.kind === 'approve'
              ? {
                  kind: 'control_request',
                  requestId: randomUUID(),
                  conversationId,
                  cwd,
                  action: 'approve',
                  target: cmd.target,
                  mode: cmd.mode,
                  context: cmd.context,
                }
              : {
                  kind: 'control_request',
                  requestId: randomUUID(),
                  conversationId,
                  cwd,
                  action: 'revoke',
                  target: cmd.target,
                };
      const outcome = await sendIpcControlRequest(files.ipcSockPath, controlReq);
      if (
        outcome.status === 'response' &&
        outcome.resp.kind === 'control_response' &&
        outcome.resp.requestId === controlReq.requestId &&
        typeof outcome.resp.notice === 'string'
      ) {
        process.stdout.write(formatPreInvocationNotice(outcome.resp.notice));
        return;
      }
      if (outcome.status === 'unavailable') {
        process.stdout.write(
          formatPreInvocationNotice(
            formatControlErrorNotice(
              'pi-comms MCP server is not running for this session yet. Run /comms-connect first (or retry on the next turn).',
            ),
          ),
        );
        return;
      }
      process.stdout.write(
        formatPreInvocationNotice(
          formatControlErrorNotice(
            'Timed out or lost connection waiting for pi-comms MCP server after sending the request. Run /comms-approve or /comms-revoke to check current approvals before retrying.',
          ),
        ),
      );
      return;
    }
  }

  const explicitConnect = hookEventName === 'PreInvocation' && isExplicitConnectInput(lastUserInput);
  const hookEvent = {
    eventId: randomUUID(),
    hookEventName,
    conversationId,
    cwd,
    terminationReason,
    explicitConnect,
    updatedAt: new Date().toISOString(),
  };

  try {
    const lineBuf = Buffer.from('\n' + JSON.stringify(hookEvent) + '\n', 'utf8');
    const fd = openSync(
      files.hookEventsPath,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      PRIVATE_FILE_MODE,
    );
    try {
      fchmodSync(fd, PRIVATE_FILE_MODE);
      let written = 0;
      while (written < lineBuf.length) {
        const n = writeSync(fd, lineBuf, written, lineBuf.length - written);
        if (n <= 0) break;
        written += n;
      }
    } finally {
      closeSync(fd);
    }
  } catch {}

  await sendIpcNotification(files.ipcSockPath, hookEvent);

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
