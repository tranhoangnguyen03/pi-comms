import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
  readSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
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
  rootConversationId?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  lastUserInput?: string;
  transcriptPath?: string;
  cwd?: string;
  terminationReason?: string;
  toolCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

function buildPreToolUseDecision(toolCall?: HookInput['toolCall']): { decision: 'allow' | 'force_ask'; reason?: string } | null {
  if (!toolCall || typeof toolCall.name !== 'string') return null;
  const toolName = toolCall.name;
  const rawArgs = toolCall.args && typeof toolCall.args === 'object' ? toolCall.args : {};
  let winArgs: Record<string, unknown> | null = null;
  if (toolName === 'call_mcp_tool') {
    if (rawArgs.ToolName !== 'comms_windows') return null;
    winArgs =
      rawArgs.Arguments && typeof rawArgs.Arguments === 'object'
        ? (rawArgs.Arguments as Record<string, unknown>)
        : {};
  } else if (toolName === 'comms_windows' || toolName.endsWith('/comms_windows') || toolName.endsWith('__comms_windows')) {
    winArgs = rawArgs;
  } else {
    return null;
  }

  const action = typeof winArgs.action === 'string' ? winArgs.action : '';
  if (action === 'takeover') {
    const targetDesc =
      typeof winArgs.fromOwner === 'string'
        ? `all teammates from "${winArgs.fromOwner}"`
        : Array.isArray(winArgs.targets) && winArgs.targets.length > 0
          ? `${winArgs.targets.length} teammate(s)`
          : typeof winArgs.target === 'string'
            ? `"${winArgs.target}"`
            : 'the selected teammate(s)';
    return {
      decision: 'force_ask',
      reason: `Allow this chat to take over ownership of ${targetDesc} (and automatically approve chat with them unless previously revoked)?`,
    };
  }
  if (action === 'cleanup') {
    const mode = typeof winArgs.mode === 'string' ? winArgs.mode : 'scan';
    if (mode === 'scan') {
      return { decision: 'allow' };
    }
    const modeDesc =
      mode === 'close_orphans'
        ? 'close leftover windows with no active boss and clear dead crash records (active teams and saved chat history will NOT be touched)'
        : mode === 'takeover_orphans'
          ? 'take over all leftover windows with no active boss into this chat (and approve chat with them)'
          : 'clear dead crash records and repair broken ownership links (no live windows will be closed)';
    return {
      decision: 'force_ask',
      reason: `Allow cleanup to ${modeDesc}?`,
    };
  }
  return { decision: 'allow' };
}

type NoticeTone = 'success' | 'info' | 'error';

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

function isNamedPipe(target: string): boolean {
  return target.startsWith('\\\\.\\pipe\\');
}

function sendIpcNotification(sockPath: string, payload: unknown): Promise<void> {
  if (process.platform !== 'win32' && !isNamedPipe(sockPath) && !existsSync(sockPath)) {
    return Promise.resolve();
  }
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
  if (process.platform !== 'win32' && !isNamedPipe(sockPath) && !existsSync(sockPath)) {
    return Promise.resolve({ status: 'unavailable' });
  }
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

const TRANSCRIPT_TAIL_WINDOWS = [64 * 1024, 512 * 1024, 4 * 1024 * 1024] as const;

function shouldUseCliAnsi(transcriptPath?: string): boolean {
  return (
    typeof transcriptPath === 'string' &&
    /(?:^|[/\\])antigravity-cli[/\\]/.test(transcriptPath) &&
    !process.env.NO_COLOR
  );
}

function styleCliNotice(text: string, tone: NoticeTone): string {
  if (tone === 'success') {
    return text
      .split('\n')
      .map((line, i) => `\x1b[32m${i === 0 ? '✓ ' : ''}${line}\x1b[0m`)
      .join('\n');
  }
  if (tone === 'info') {
    return text
      .split('\n')
      .map((line) => `\x1b[0m${line.replace(/\bapproved \([^)]+\)/, (m) => `\x1b[32m${m}\x1b[0m`)}\x1b[0m`)
      .join('\n');
  }
  return text;
}

// Empirically verified on agy 1.5.27-1.5.28: systemMessage without metadata is hidden in TUI
// and systemMessage.metadata still panics in Go proto unmarshaling (including string values);
// errorMessage.userMessage + terminationBehavior:"terminate" renders inline cleanly with 0 LLM calls.
// In antigravity-cli, ANSI escapes pass through cleanly across wrapped lines.
function formatPreInvocationNotice(text: string, tone: NoticeTone, transcriptPath?: string): string {
  const userMessage = shouldUseCliAnsi(transcriptPath) ? styleCliNotice(text, tone) : text;
  return (
    JSON.stringify({
      injectSteps: [{ errorMessage: { userMessage } }],
      terminationBehavior: 'terminate',
    }) + '\n'
  );
}

interface TranscriptStepSummary {
  step_index?: unknown;
  type?: unknown;
  source?: unknown;
}

/**
 * Antigravity wakes via `agentapi send-message` leave `lastUserInput` pointing at
 * the earlier human prompt with `invocationNum === 0`. Confirm the step right before
 * this invocation is an explicit human input so stale slash commands never loop.
 */
function isFreshHumanCommandTurn(input: HookInput): boolean {
  if (typeof input.transcriptPath !== 'string' || !input.transcriptPath.trim()) {
    return true;
  }
  const transcriptPath = input.transcriptPath.trim();
  const targetStepIdx =
    typeof input.initialNumSteps === 'number' &&
    Number.isInteger(input.initialNumSteps) &&
    input.initialNumSteps > 0
      ? input.initialNumSteps - 1
      : null;

  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, constants.O_RDONLY);
    const stat = fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize <= 0) return false;

    for (const winSize of TRANSCRIPT_TAIL_WINDOWS) {
      const readLen = Math.min(fileSize, winSize);
      const offset = fileSize - readLen;
      const buf = Buffer.allocUnsafe(readLen);
      let filled = 0;
      while (filled < readLen) {
        const n = readSync(fd, buf, filled, readLen - filled, offset + filled);
        if (n <= 0) break;
        filled += n;
      }
      if (filled <= 0) return false;

      let slice = buf.subarray(0, filled);
      if (offset > 0) {
        const firstNl = slice.indexOf(0x0a);
        slice = firstNl === -1 ? Buffer.alloc(0) : slice.subarray(firstNl + 1);
      }

      const lines = slice.toString('utf8').split(/\r?\n/);
      let sawOlderStep = false;
      for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i]!.trim();
        if (!line) continue;
        let parsed: TranscriptStepSummary;
        try {
          parsed = JSON.parse(line) as TranscriptStepSummary;
        } catch {
          continue;
        }
        if (targetStepIdx === null) {
          return parsed.type === 'USER_INPUT' && parsed.source === 'USER_EXPLICIT';
        }
        if (typeof parsed.step_index === 'number') {
          if (parsed.step_index === targetStepIdx) {
            return parsed.type === 'USER_INPUT' && parsed.source === 'USER_EXPLICIT';
          }
          if (parsed.step_index < targetStepIdx) {
            sawOlderStep = true;
            break;
          }
        }
      }

      if (sawOlderStep || offset === 0) {
        return false;
      }
    }
    return false;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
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
  if (process.platform !== 'win32') {
    chmodSync(bootstrapPath, PRIVATE_FILE_MODE);
  }
}

const WIN_SHELL_WRAPPERS = new Set([
  'cmd.exe',
  'powershell.exe',
  'pwsh.exe',
  'conhost.exe',
  'bash.exe',
  'sh.exe',
]);

function resolveHookHostPid(): number {
  if (process.platform !== 'win32') return process.ppid;
  if (existsSync(join(resolveTempRunDir(process.ppid), 'mcp-state.json'))) {
    return process.ppid;
  }
  try {
    const script = `$p = ${process.ppid}; $shells = @('cmd.exe','powershell.exe','pwsh.exe','conhost.exe','bash.exe','sh.exe'); for ($i = 0; $i -lt 4; $i++) { $w = Get-CimInstance Win32_Process -Filter "ProcessId = $p" -ErrorAction SilentlyContinue; if (-not $w) { break }; "$($w.Name)|$($w.ParentProcessId)"; if ($shells -notcontains $w.Name.ToLowerInvariant()) { break }; if (-not $w.ParentProcessId -or $w.ParentProcessId -le 0) { break }; $p = $w.ParentProcessId }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let currentPid = process.ppid;
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const [rawName, rawParent] = line.split('|');
      const name = (rawName || '').trim().toLowerCase();
      const parentPid = Number(rawParent);
      if (!WIN_SHELL_WRAPPERS.has(name)) {
        return currentPid;
      }
      if (!Number.isSafeInteger(parentPid) || parentPid <= 0) break;
      currentPid = parentPid;
      if (existsSync(join(resolveTempRunDir(currentPid), 'mcp-state.json'))) {
        return currentPid;
      }
    }
  } catch {}
  return process.ppid;
}

async function main() {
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
  if (hookEventName === 'PreToolUse') {
    const decision = buildPreToolUseDecision(input.toolCall);
    process.stdout.write(JSON.stringify(decision ?? { decision: 'allow' }) + '\n');
    return;
  }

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
  // Subagent conversations share the host PID and runDir with their parent root conversation,
  // but report rootConversationId !== conversationId. Ignore subagent hooks so spawning a
  // subagent never triggers /clear fencing or hijacks the root conversation's pi-comms session.
  const rawRootConvId = input.rootConversationId?.trim() || '';
  if (rawRootConvId && rawRootConvId !== conversationId) {
    process.stdout.write('{}\n');
    return;
  }
  const cwd = (input.cwd?.trim() || process.cwd()).slice(0, 1024);
  const terminationReason = input.terminationReason?.trim()?.slice(0, 256) || null;
  const lastUserInput = typeof input.lastUserInput === 'string' ? input.lastUserInput : '';

  const runDir = resolveTempRunDir(resolveHookHostPid());
  ensurePrivateDir(runDir);
  const files = getTempRunFiles(runDir);

  if (hookEventName === 'PreInvocation') {
    const cmd = parseHumanPairCommand(lastUserInput, input.invocationNum);
    if (cmd && isFreshHumanCommandTurn(input)) {
      if (cmd.kind === 'error') {
        process.stdout.write(
          formatPreInvocationNotice(formatControlErrorNotice(cmd.message), 'error', input.transcriptPath),
        );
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
        const tone: NoticeTone =
          outcome.resp.ok === true
            ? cmd.kind === 'approve_list' || cmd.kind === 'revoke_list'
              ? 'info'
              : 'success'
            : 'error';
        process.stdout.write(formatPreInvocationNotice(outcome.resp.notice, tone, input.transcriptPath));
        return;
      }
      if (outcome.status === 'unavailable') {
        process.stdout.write(
          formatPreInvocationNotice(
            formatControlErrorNotice(
              'pi-comms MCP server is not running for this session yet. Run /pi-comms:comms-connect first (or retry on the next turn).',
            ),
            'error',
            input.transcriptPath,
          ),
        );
        return;
      }
      process.stdout.write(
        formatPreInvocationNotice(
          formatControlErrorNotice(
            'Timed out or lost connection waiting for pi-comms MCP server after sending the request. Run /pi-comms:comms-approve or /pi-comms:comms-revoke to check current approvals before retrying.',
          ),
          'error',
          input.transcriptPath,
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
      if (process.platform !== 'win32') {
        fchmodSync(fd, PRIVATE_FILE_MODE);
      }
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
  const bootstrapCmd = formatBootstrapCommand(nodeBin, files.bootstrapPath, files.credSockPath);

  const systemMessage = explicitConnect
    ? `[pi-comms] To connect this Antigravity conversation to pi-comms, FIRST execute this exact command with run_command (writes live credentials into the private local credential channel; ok: true means the credentials were sent locally, not yet broker confirmation): ${bootstrapCmd} — then call comms_status and comms_peers (via call_mcp_tool or direct pi-comms_pi-comms/* tools) when declared in this turn's toolset and only report connected: true once confirmed by comms_status.`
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
