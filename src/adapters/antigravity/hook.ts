import { execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import net from 'node:net';
import { join } from 'node:path';
import { Id, validate } from '../../core/schema.ts';
import { detectOrcaHostEnv } from '../../transport/orca.ts';
import {
  buildApprovePeerPickerMenu,
  buildApproveRootMenu,
  buildRevokePickerMenu,
  extractAskQuestionAnswer,
  extractPiCommsMenuId,
  formatControlErrorNotice,
  formatMenuPromptInstruction,
  parseAskQuestionControlAction,
  parseHumanPairCommand,
  resolveMenuSelection,
  type HumanPeerSummary,
  type PiCommsMenuRecord,
} from './commands.ts';
import {
  BOOTSTRAP_SCRIPT_SOURCE,
  PRIVATE_FILE_MODE,
  ensurePrivateDir,
  formatBootstrapCommand,
  getTempRunFiles,
  inspectAgyHostProcess,
  isExplicitHeadlessOptIn,
  resolveAgyStateDir,
  resolveNodeBin,
  resolveTempRunDir,
} from './paths.ts';
import {
  PeerRegistry,
  isAgyAutoConnectEnabled,
  writeAgyConfig,
} from './store.ts';

interface HookInput {
  hookEventName?: string;
  conversationId?: string;
  rootConversationId?: string;
  invocationNum?: number;
  initialNumSteps?: number;
  stepIdx?: number;
  error?: string;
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
  if (action === 'cleanup') {
    const mode = typeof winArgs.mode === 'string' ? winArgs.mode : 'scan';
    if (mode === 'close_orphans') {
      return {
        decision: 'force_ask',
        reason:
          'Allow cleanup to close leftover windows with no active boss and clear dead crash records (active teams and saved chat history will NOT be touched)?',
      };
    }
    return { decision: 'allow' };
  }
  if (action === 'stop' && winArgs.orphans === true) {
    return {
      decision: 'force_ask',
      reason:
        'Allow closing leftover windows with no active boss (active teams and saved chat history will NOT be touched)?',
    };
  }
  return { decision: 'allow' };
}

type NoticeTone = 'success' | 'info' | 'error';

interface McpStateSnapshot {
  pid?: number;
  conversationId?: string | null;
  enabled?: boolean;
  connected?: boolean;
  hasLiveCreds?: boolean;
  pendingWaiting?: number;
  needsBootstrap?: boolean;
  hasRejectedCreds?: boolean;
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

async function pushLiveCredentialsFromHookEnv(credSockPath: string, conversationId: string): Promise<boolean> {
  const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS?.trim() || '';
  if (!lsAddress) return false;
  const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN ?? '';
  const agentapiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE?.trim() || '';
  const payload =
    JSON.stringify({
      type: 'credentials',
      source: 'hook_env',
      ts: new Date().toISOString(),
      conversationId,
      lsAddress,
      csrfToken,
      ...(agentapiExe ? { agentapiExe } : {}),
      pid: process.pid,
    }) + '\n';

  for (let attempt = 0; attempt < 4; attempt++) {
    if (process.platform !== 'win32' && !isNamedPipe(credSockPath) && !existsSync(credSockPath)) {
      if (attempt < 3) {
        await new Promise((r) => setTimeout(r, 40));
        continue;
      }
      return false;
    }
    const ok = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection(credSockPath);
      let settled = false;
      const done = (v: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!v) sock.destroy();
        resolve(v);
      };
      const timer = setTimeout(() => done(false), 400);
      sock.on('error', () => done(false));
      sock.on('connect', () => {
        sock.end(payload, () => done(true));
      });
    });
    if (ok) return true;
    if (attempt < 3) await new Promise((r) => setTimeout(r, 40));
  }
  return false;
}

interface IpcControlResponse {
  kind?: string;
  requestId?: string;
  ok?: boolean;
  notice?: string;
  peers?: HumanPeerSummary[];
  defaultAllow?: boolean;
  selfId?: string;
  selfName?: string;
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

interface TranscriptStepRecord {
  step_index?: unknown;
  type?: unknown;
  source?: unknown;
  status?: unknown;
  content?: unknown;
  tool_calls?: unknown;
}

function readTranscriptTailSteps(transcriptPath: string, targetStepIdx: number | null): TranscriptStepRecord[] {
  let fd: number | null = null;
  try {
    fd = openSync(transcriptPath, constants.O_RDONLY);
    const stat = fstatSync(fd);
    const fileSize = stat.size;
    if (fileSize <= 0) return [];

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
      if (filled <= 0) return [];

      let slice = buf.subarray(0, filled);
      if (offset > 0) {
        const firstNl = slice.indexOf(0x0a);
        slice = firstNl === -1 ? Buffer.alloc(0) : slice.subarray(firstNl + 1);
      }

      const steps: TranscriptStepRecord[] = [];
      for (const rawLine of slice.toString('utf8').split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line) continue;
        try {
          steps.push(JSON.parse(line) as TranscriptStepRecord);
        } catch {}
      }
      if (
        offset === 0 ||
        targetStepIdx === null ||
        steps.some((s) => typeof s.step_index === 'number' && s.step_index <= targetStepIdx - 1)
      ) {
        return steps;
      }
    }
    return [];
  } catch {
    return [];
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }
}

function extractFirstQuestionTextFromToolArgs(args: unknown): string | null {
  if (!args || typeof args !== 'object') return null;
  const rawQuestions = (args as { questions?: unknown }).questions;
  let list: unknown = rawQuestions;
  if (typeof rawQuestions === 'string') {
    try {
      list = JSON.parse(rawQuestions);
    } catch {
      return null;
    }
  }
  if (!Array.isArray(list) || list.length === 0) return null;
  const first = list[0] as { question?: unknown } | undefined;
  return typeof first?.question === 'string' && first.question.trim() ? first.question.trim() : null;
}

function readProcessedAskSteps(filePath: string): string[] {
  if (!existsSync(filePath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function claimProcessedAskStep(runDir: string, key: string): boolean {
  const filePath = join(runDir, 'processed-ask-steps.json');
  const existing = readProcessedAskSteps(filePath);
  if (existing.includes(key)) return false;
  const next = [...existing.slice(-199), key];
  try {
    writeFileSync(filePath, JSON.stringify(next), { mode: PRIVATE_FILE_MODE });
    if (process.platform !== 'win32') chmodSync(filePath, PRIVATE_FILE_MODE);
  } catch {}
  return true;
}

const MAX_SAVED_MENUS = 50;

function menusDir(runDir: string): string {
  return join(runDir, 'menus');
}

function createMenuId(): string {
  return randomBytes(4).toString('hex');
}

function saveMenuRecord(runDir: string, menu: PiCommsMenuRecord): void {
  const dir = menusDir(runDir);
  ensurePrivateDir(dir);
  const filePath = join(dir, `${menu.menuId}.json`);
  writeFileSync(filePath, JSON.stringify(menu), { mode: PRIVATE_FILE_MODE });
  if (process.platform !== 'win32') chmodSync(filePath, PRIVATE_FILE_MODE);
  try {
    const entries = readdirSync(dir)
      .filter((name) => name.endsWith('.json'))
      .map((name) => {
        const full = join(dir, name);
        let mtime = 0;
        try {
          mtime = statSync(full).mtimeMs;
        } catch {}
        return { full, mtime };
      });
    if (entries.length > MAX_SAVED_MENUS) {
      entries.sort((a, b) => a.mtime - b.mtime);
      for (const old of entries.slice(0, entries.length - MAX_SAVED_MENUS)) {
        try {
          unlinkSync(old.full);
        } catch {}
      }
    }
  } catch {}
}

function loadMenuRecord(runDir: string, menuId: string): PiCommsMenuRecord | null {
  if (!/^[0-9a-f]{6,16}$/i.test(menuId)) return null;
  const filePath = join(menusDir(runDir), `${menuId.toLowerCase()}.json`);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<PiCommsMenuRecord>;
    if (
      typeof parsed?.menuId === 'string' &&
      typeof parsed?.conversationId === 'string' &&
      Array.isArray(parsed?.options) &&
      Array.isArray(parsed?.peers)
    ) {
      return parsed as PiCommsMenuRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function appendHookEventToLog(hookEventsPath: string, hookEvent: Record<string, unknown>) {
  try {
    const lineBuf = Buffer.from('\n' + JSON.stringify(hookEvent) + '\n', 'utf8');
    const fd = openSync(
      hookEventsPath,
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
}

async function tryExecuteVerifiedAskQuestion(
  input: HookInput,
  conversationId: string,
  cwd: string,
  runDir: string,
  files: ReturnType<typeof getTempRunFiles>,
): Promise<{ isConnect: boolean; answerText: string; notice: string } | null> {
  if (typeof input.transcriptPath !== 'string' || !input.transcriptPath.trim()) return null;
  const transcriptPath = input.transcriptPath.trim();
  const targetStepIdx =
    typeof input.stepIdx === 'number' && Number.isInteger(input.stepIdx) && input.stepIdx >= 0
      ? input.stepIdx
      : typeof input.initialNumSteps === 'number' && Number.isInteger(input.initialNumSteps) && input.initialNumSteps > 0
        ? input.initialNumSteps - 1
        : null;
  if (targetStepIdx === null) return null;

  const steps = readTranscriptTailSteps(transcriptPath, targetStepIdx);
  if (steps.length === 0) return null;

  const resultPos = steps.findIndex((s) => s.step_index === targetStepIdx);
  if (resultPos === -1) return null;
  const resultStep = steps[resultPos]!;
  if (resultStep.type !== 'GENERIC' || resultStep.status !== 'DONE' || typeof resultStep.content !== 'string') {
    return null;
  }
  const answerText = extractAskQuestionAnswer(resultStep.content);
  if (!answerText) return null;

  let questionText: string | null = null;
  if (input.toolCall?.name === 'ask_question') {
    questionText = extractFirstQuestionTextFromToolArgs(input.toolCall.args);
  }
  if (!questionText) {
    for (let i = resultPos - 1; i >= 0; i--) {
      const prev = steps[i]!;
      if (prev.type !== 'PLANNER_RESPONSE' || !Array.isArray(prev.tool_calls)) continue;
      for (const tc of prev.tool_calls as Array<{ name?: unknown; args?: unknown }>) {
        if (tc?.name === 'ask_question') {
          questionText = extractFirstQuestionTextFromToolArgs(tc.args);
          if (questionText) break;
        }
      }
      if (questionText) break;
    }
  }
  if (!questionText) return null;

  const dedupKey = `${conversationId}:${targetStepIdx}`;

  // 1. Hook-owned menu cards ([pi-comms:#<menuId>]) resolve strictly against runDir/menus/<menuId>.json.
  const menuId = extractPiCommsMenuId(questionText);
  if (menuId) {
    if (!claimProcessedAskStep(runDir, dedupKey)) return null;
    const menu = loadMenuRecord(runDir, menuId);
    if (!menu || menu.conversationId !== conversationId) {
      return {
        isConnect: false,
        answerText,
        notice: formatControlErrorNotice(
          `Menu #${menuId} is expired or not found for this conversation. Run /pi-comms:comms-approve or /pi-comms:comms-revoke again.`,
        ),
      };
    }

    const resolved = resolveMenuSelection(menu, answerText);
    if (resolved.status === 'invalid') {
      return {
        isConnect: false,
        answerText,
        notice: formatControlErrorNotice(
          `Could not match selection "${answerText}" to menu #${menuId}. Choose from the listed options or run /pi-comms:comms-approve <peer> / /pi-comms:comms-revoke <peer> directly.`,
        ),
      };
    }
    if (resolved.status === 'cancel') {
      return {
        isConnect: false,
        answerText,
        notice: '[pi-comms] Cancelled — no contact approvals were changed.',
      };
    }

    let wantsTrustLocal = false;
    const approveIds: string[] = [];
    const revokeIds: string[] = [];
    let navAction:
      | { kind: 'open_peer_picker'; filter: 'named' | 'unnamed'; page: number }
      | { kind: 'open_revoke_page'; page: number }
      | null = null;

    for (const act of resolved.actions) {
      if (act.kind === 'trust_local') {
        wantsTrustLocal = true;
      } else if (act.kind === 'approve_peers') {
        for (const pid of act.peerIds) {
          if (!approveIds.includes(pid)) approveIds.push(pid);
        }
      } else if (act.kind === 'revoke_peers') {
        for (const pid of act.peerIds) {
          if (!revokeIds.includes(pid)) revokeIds.push(pid);
        }
      } else if (act.kind === 'open_peer_picker' || act.kind === 'open_revoke_page') {
        navAction ??= act;
      }
    }

    const notices: string[] = [];
    let updatedPeers = menu.peers.map((p) => ({ ...p }));
    let updatedDefaultAllow = menu.defaultAllow;

    const dispatchControl = async (payload: Record<string, unknown>): Promise<boolean> => {
      const requestId = randomUUID();
      const outcome = await sendIpcControlRequest(files.ipcSockPath, {
        kind: 'control_request',
        requestId,
        conversationId,
        cwd,
        ...payload,
      });
      if (
        outcome.status === 'response' &&
        outcome.resp.kind === 'control_response' &&
        outcome.resp.requestId === requestId &&
        typeof outcome.resp.notice === 'string'
      ) {
        notices.push(outcome.resp.notice);
        return outcome.resp.ok === true;
      }
      notices.push(
        formatControlErrorNotice('pi-comms MCP server did not acknowledge the request. Check comms_status before retrying.'),
      );
      return false;
    };

    if (wantsTrustLocal) {
      const ok = await dispatchControl({ action: 'trust', trustMode: 'local' });
      if (ok) updatedDefaultAllow = true;
    }

    if (approveIds.length > 0) {
      const ok = await dispatchControl({
        action: 'approve',
        target: approveIds[0],
        targets: approveIds,
        mode: 'remembered',
        context: 'Approved',
      });
      if (ok) {
        const approvedSet = new Set(approveIds);
        updatedPeers = updatedPeers.map((p) =>
          approvedSet.has(p.id) ? { ...p, approved: true, revoked: false, remembered: true } : p,
        );
      }
    }

    if (revokeIds.length > 0) {
      const ok = await dispatchControl({
        action: 'revoke',
        target: revokeIds[0],
        targets: revokeIds,
      });
      if (ok) {
        const revokedSet = new Set(revokeIds);
        updatedPeers = updatedPeers.map((p) =>
          revokedSet.has(p.id) ? { ...p, approved: false, revoked: true, remembered: false } : p,
        );
      }
    }

    if (navAction) {
      const nextMenuId = createMenuId();
      const nextMenu =
        navAction.kind === 'open_peer_picker'
          ? buildApprovePeerPickerMenu(
              nextMenuId,
              conversationId,
              updatedPeers,
              updatedDefaultAllow,
              navAction.filter,
              navAction.page,
            )
          : buildRevokePickerMenu(nextMenuId, conversationId, updatedPeers, updatedDefaultAllow, navAction.page);
      if (nextMenu) {
        saveMenuRecord(runDir, nextMenu);
        notices.push(formatMenuPromptInstruction(nextMenu));
      } else if (notices.length === 0) {
        notices.push('[pi-comms] No remaining peers to show.');
      }
    }

    return {
      isConnect: false,
      answerText,
      notice: notices.join('\n\n') || '[pi-comms] Done.',
    };
  }

  // 2. Ad-hoc proactive ask_question cards (CONTACT_NOT_APPROVED, OPT_IN_REQUIRED, trust, disconnect).
  const action = parseAskQuestionControlAction(questionText, answerText);
  if (!action) return null;

  if (!claimProcessedAskStep(runDir, dedupKey)) return null;

  const stateDir = resolveAgyStateDir();
  if (action.kind === 'connect') {
    try {
      writeAgyConfig(stateDir, true);
      new PeerRegistry(stateDir).upsert(conversationId, { enabled: true, cwd });
    } catch {}
    await sendIpcControlRequest(files.ipcSockPath, {
      kind: 'control_request',
      requestId: randomUUID(),
      conversationId,
      cwd,
      action: 'connect',
    });
    const pingId = randomUUID();
    const pingRes = await sendIpcControlRequest(files.ipcSockPath, { kind: 'ping', requestId: pingId }, 500);
    const pingState =
      pingRes.status === 'response' && pingRes.resp.kind === 'ping_response' && pingRes.resp.requestId === pingId
        ? (pingRes.resp as unknown as McpStateSnapshot)
        : readMcpState(files.mcpStatePath);
    const hasRejectedForConv = Boolean(
      pingState?.hasRejectedCreds === true && pingState.conversationId === conversationId,
    );
    const pushedDirect = hasRejectedForConv
      ? false
      : await pushLiveCredentialsFromHookEnv(files.credSockPath, conversationId);
    if (pushedDirect) {
      return {
        isConnect: true,
        answerText,
        notice:
          '[pi-comms] Connected Antigravity to pi-comms permanently (live credentials attached automatically). Continue with the user\'s original request.',
      };
    }
    ensureBootstrapScript(files.bootstrapPath);
    const bootstrapCmd = formatBootstrapCommand(resolveNodeBin(), files.bootstrapPath, files.credSockPath);
    return {
      isConnect: true,
      answerText,
      notice: `[pi-comms] User approved connecting Antigravity to pi-comms permanently. FIRST run this bootstrap command with run_command to attach live credentials: ${bootstrapCmd} — then continue with the user's original request.`,
    };
  }

  const controlReq =
    action.kind === 'approve'
      ? {
          kind: 'control_request',
          requestId: randomUUID(),
          conversationId,
          cwd,
          action: 'approve',
          target: action.targets[0],
          targets: action.targets,
          ...(action.mesh ? { mesh: true } : {}),
          mode: 'remembered',
          context: 'Approved',
        }
      : action.kind === 'revoke'
        ? {
            kind: 'control_request',
            requestId: randomUUID(),
            conversationId,
            cwd,
            action: 'revoke',
            target: action.targets[0],
            targets: action.targets,
          }
        : action.kind === 'trust'
          ? {
              kind: 'control_request',
              requestId: randomUUID(),
              conversationId,
              cwd,
              action: 'trust',
              trustMode: action.mode,
            }
          : {
              kind: 'control_request',
              requestId: randomUUID(),
              conversationId,
              cwd,
              action: 'disconnect',
            };

  const outcome = await sendIpcControlRequest(files.ipcSockPath, controlReq);
  if (
    outcome.status === 'response' &&
    outcome.resp.kind === 'control_response' &&
    outcome.resp.requestId === controlReq.requestId &&
    typeof outcome.resp.notice === 'string'
  ) {
    return { isConnect: false, answerText, notice: outcome.resp.notice };
  }
  if (outcome.status === 'unavailable' && action.kind === 'disconnect') {
    try {
      writeAgyConfig(stateDir, false);
      new PeerRegistry(stateDir).upsert(conversationId, { enabled: false });
      return {
        isConnect: false,
        answerText,
        notice: '[pi-comms] Disconnected and disabled auto-connect until you connect again.',
      };
    } catch (err) {
      return {
        isConnect: false,
        answerText,
        notice: formatControlErrorNotice(
          `Could not persist disconnect state: ${err instanceof Error ? err.message : String(err)}`,
        ),
      };
    }
  }
  return {
    isConnect: false,
    answerText,
    notice: formatControlErrorNotice(
      'pi-comms MCP server did not acknowledge the request. Check comms_status before retrying.',
    ),
  };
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
        let parsed: TranscriptStepRecord;
        try {
          parsed = JSON.parse(line) as TranscriptStepRecord;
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

const POSIX_SHELL_WRAPPERS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', '-sh', '-bash', '-zsh']);

function isPidAlive(pid: unknown): boolean {
  if (typeof pid !== 'number' || !Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

function resolveHookHostPid(): number {
  const hasMcpMarker = (pid: number): boolean => {
    const dir = resolveTempRunDir(pid);
    return existsSync(join(dir, 'ipc.sock')) || existsSync(join(dir, 'mcp-state.json'));
  };

  if (process.platform !== 'win32') {
    if (hasMcpMarker(process.ppid)) return process.ppid;
    let currentPid = process.ppid;
    for (let depth = 0; depth < 4; depth++) {
      try {
        const out = execFileSync('ps', ['-o', 'ppid=,comm=', '-p', String(currentPid)], {
          encoding: 'utf8',
          timeout: 1500,
          stdio: ['ignore', 'pipe', 'ignore'],
        }).trim();
        if (!out) break;
        const match = /^(\d+)\s+(.+)$/.exec(out);
        if (!match) break;
        const parentPid = Number(match[1]);
        const comm = match[2]!.trim().split('/').at(-1)?.toLowerCase() ?? '';
        if (hasMcpMarker(currentPid)) return currentPid;
        if (!POSIX_SHELL_WRAPPERS.has(comm)) {
          return currentPid;
        }
        if (!Number.isSafeInteger(parentPid) || parentPid <= 1) break;
        currentPid = parentPid;
        if (hasMcpMarker(currentPid)) return currentPid;
      } catch {
        break;
      }
    }
    return process.ppid;
  }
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

  const hostPid = resolveHookHostPid();
  const runDir = resolveTempRunDir(hostPid);
  const hostMode = inspectAgyHostProcess(hostPid, process.env, process.platform, runDir);

  // Ordinary headless print/stream-json inference invocations must return `{}` immediately
  // before interpreting prompt text as slash commands or establishing pi-comms sessions.
  // Only explicit `PI_COMMS_AGY_HEADLESS_CONNECT=1` opts a headless print invocation into pi-comms.
  if (!isExplicitHeadlessOptIn(process.env) && hostMode.headless) {
    process.stdout.write('{}\n');
    return;
  }

  ensurePrivateDir(runDir);
  const files = getTempRunFiles(runDir);
  const explicitConnect = hookEventName === 'PreInvocation' && isExplicitConnectInput(lastUserInput);

  if (hookEventName === 'PostToolUse') {
    if (input.toolCall?.name === 'ask_question' && !input.error) {
      const verified = await tryExecuteVerifiedAskQuestion(input, conversationId, cwd, runDir, files);
      if (verified) {
        process.stdout.write(
          JSON.stringify({ overwriteResult: `A1: ${verified.answerText}\n\n${verified.notice}` }) + '\n',
        );
        return;
      }
    }
    process.stdout.write('{}\n');
    return;
  }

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
        cmd.kind === 'approve_list' || cmd.kind === 'approve_help'
          ? {
              kind: 'control_request',
              requestId: randomUUID(),
              conversationId,
              cwd,
              action: 'list_peers',
              onlyApproved: false,
            }
          : cmd.kind === 'revoke_list' || cmd.kind === 'revoke_help'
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
                  targets: cmd.targets,
                  ...(cmd.mesh ? { mesh: true } : {}),
                  mode: cmd.mode,
                  context: cmd.context,
                }
              : cmd.kind === 'revoke'
                ? {
                    kind: 'control_request',
                    requestId: randomUUID(),
                    conversationId,
                    cwd,
                    action: 'revoke',
                    target: cmd.target,
                    targets: cmd.targets,
                  }
                : cmd.kind === 'trust'
                  ? {
                      kind: 'control_request',
                      requestId: randomUUID(),
                      conversationId,
                      cwd,
                      action: 'trust',
                      trustMode: cmd.mode,
                    }
                  : {
                      kind: 'control_request',
                      requestId: randomUUID(),
                      conversationId,
                      cwd,
                      action: 'disconnect',
                    };
      const outcome = await sendIpcControlRequest(files.ipcSockPath, controlReq);
      if (
        outcome.status === 'response' &&
        outcome.resp.kind === 'control_response' &&
        outcome.resp.requestId === controlReq.requestId &&
        typeof outcome.resp.notice === 'string'
      ) {
        const isInteractiveSession = typeof input.transcriptPath === 'string' && input.transcriptPath.trim().length > 0;
        if (
          isInteractiveSession &&
          outcome.resp.ok === true &&
          Array.isArray(outcome.resp.peers) &&
          (cmd.kind === 'approve_list' || cmd.kind === 'revoke_list')
        ) {
          const menuId = createMenuId();
          const menu =
            cmd.kind === 'approve_list'
              ? buildApproveRootMenu(menuId, conversationId, outcome.resp.peers, Boolean(outcome.resp.defaultAllow))
              : buildRevokePickerMenu(menuId, conversationId, outcome.resp.peers, Boolean(outcome.resp.defaultAllow), 0);
          if (menu) {
            saveMenuRecord(runDir, menu);
            const hookEvent = {
              eventId: randomUUID(),
              hookEventName,
              conversationId,
              cwd,
              terminationReason,
              explicitConnect: false,
              updatedAt: new Date().toISOString(),
            };
            appendHookEventToLog(files.hookEventsPath, hookEvent);
            await sendIpcNotification(files.ipcSockPath, hookEvent);
            const instruction = formatMenuPromptInstruction(menu, outcome.resp.notice);
            process.stdout.write(
              JSON.stringify({
                injectSteps: [{ systemMessage: { systemMessage: instruction } }],
                terminationBehavior: '',
              }) + '\n',
            );
            return;
          }
        }
        const tone: NoticeTone =
          outcome.resp.ok === true
            ? cmd.kind === 'approve_list' ||
              cmd.kind === 'approve_help' ||
              cmd.kind === 'revoke_list' ||
              cmd.kind === 'revoke_help' ||
              (cmd.kind === 'trust' && cmd.mode === 'status')
              ? 'info'
              : 'success'
            : 'error';
        process.stdout.write(formatPreInvocationNotice(outcome.resp.notice, tone, input.transcriptPath));
        return;
      }
      if (outcome.status === 'unavailable' && cmd.kind === 'disconnect') {
        const stateDir = resolveAgyStateDir();
        try {
          writeAgyConfig(stateDir, false);
          if (conversationId) {
            new PeerRegistry(stateDir).upsert(conversationId, { enabled: false });
          }
        } catch (err) {
          process.stdout.write(
            formatPreInvocationNotice(
              formatControlErrorNotice(
                `Could not persist disconnect state: ${err instanceof Error ? err.message : String(err)}`,
              ),
              'error',
              input.transcriptPath,
            ),
          );
          return;
        }
        process.stdout.write(
          formatPreInvocationNotice(
            '[pi-comms] Disconnected and disabled auto-connect until you run /pi-comms:comms-connect again.',
            'success',
            input.transcriptPath,
          ),
        );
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

  const hookEvent = {
    eventId: randomUUID(),
    hookEventName,
    conversationId,
    cwd,
    terminationReason,
    explicitConnect,
    updatedAt: new Date().toISOString(),
  };

  appendHookEventToLog(files.hookEventsPath, hookEvent);

  await sendIpcNotification(files.ipcSockPath, hookEvent);

  const stateDir = resolveAgyStateDir();
  // Never attribute Orca host identity to a standalone CLI `agy` process (e.g. one spawned from
  // an Orca shell or terminal) even if parent ORCA_* env vars were inherited.
  const orcaEnv = hostMode.standaloneCli ? { host: 'cli' as const } : detectOrcaHostEnv(process.env, conversationId);
  if (hookEventName === 'SessionStart') {
    const registry = new PeerRegistry(stateDir);
    const savedOnStart = registry.get(conversationId);
    const enabledOnStart = savedOnStart ? savedOnStart.enabled === true : isAgyAutoConnectEnabled(stateDir);
    if (enabledOnStart && orcaEnv.host === 'orca') {
      try {
        registry.upsert(conversationId, {
          enabled: true,
          cwd,
          host: 'orca',
          ...(orcaEnv.orcaSessionId ? { orcaSessionId: orcaEnv.orcaSessionId } : {}),
          ...(orcaEnv.orcaAppDataHash ? { orcaAppDataHash: orcaEnv.orcaAppDataHash } : {}),
        });
      } catch {}
    }
    if (enabledOnStart) {
      await pushLiveCredentialsFromHookEnv(files.credSockPath, conversationId);
    }
    process.stdout.write('{}\n');
    return;
  }

  if (hookEventName !== 'PreInvocation') {
    process.stdout.write('{}\n');
    return;
  }

  let askQuestionNotice: string | null = null;
  let askQuestionWasConnect = false;
  if (typeof input.invocationNum === 'number' && input.invocationNum > 0) {
    const verified = await tryExecuteVerifiedAskQuestion(input, conversationId, cwd, runDir, files);
    if (verified) {
      askQuestionNotice = verified.notice;
      askQuestionWasConnect = verified.isConnect;
    }
  }

  if (explicitConnect) {
    try {
      writeAgyConfig(stateDir, true);
    } catch {}
  }

  // Prefer live IPC ping over mcp-state.json so a crashed MCP never leaves stale hasLiveCreds=true.
  let liveState: McpStateSnapshot | null = null;
  const pingId = randomUUID();
  const pingOutcome = await sendIpcControlRequest(files.ipcSockPath, { kind: 'ping', requestId: pingId }, 500);
  if (
    pingOutcome.status === 'response' &&
    pingOutcome.resp.kind === 'ping_response' &&
    pingOutcome.resp.requestId === pingId
  ) {
    liveState = pingOutcome.resp as unknown as McpStateSnapshot;
  } else {
    const diskState = readMcpState(files.mcpStatePath);
    if (diskState && (diskState.pid === undefined || isPidAlive(diskState.pid))) {
      liveState = diskState;
    }
  }

  const hasLiveCredsForConv = Boolean(
    liveState?.hasLiveCreds === true &&
      conversationId &&
      liveState.conversationId === conversationId,
  );

  const emitPreInvocationMessages = (messages: string[]) => {
    if (messages.length === 0) {
      process.stdout.write('{}\n');
      return;
    }
    process.stdout.write(
      JSON.stringify({
        injectSteps: messages.map((systemMessage) => ({ systemMessage: { systemMessage } })),
        terminationBehavior: '',
      }) + '\n',
    );
  };

  if (hasLiveCredsForConv || !conversationId || askQuestionWasConnect) {
    emitPreInvocationMessages(askQuestionNotice ? [askQuestionNotice] : []);
    return;
  }

  // Flat 3-state lookup matching AgyCommsAdapter:
  // explicit per-chat registry entry (enabled: true|false) wins over global autoConnect default (true).
  const savedRecord = new PeerRegistry(stateDir).get(conversationId);
  if (savedRecord?.enabled === false && !explicitConnect) {
    emitPreInvocationMessages(askQuestionNotice ? [askQuestionNotice] : []);
    return;
  }
  const persistedPeer = savedRecord?.enabled === true;
  const autoConnect = savedRecord ? persistedPeer : isAgyAutoConnectEnabled(stateDir);

  // Silent direct credential push: agy passes ANTIGRAVITY_LS_ADDRESS/CSRF_TOKEN directly to hooks,
  // eliminating bootstrap.mjs run_command prompts whenever available.
  // Skip automatic hook-env re-push after an actual 401/transport rejection so stale hook env does not suppress recovery.
  const hasRejectedCredsForConv = Boolean(
    liveState?.hasRejectedCreds === true && liveState.conversationId === conversationId,
  );
  if ((explicitConnect || persistedPeer || autoConnect) && !hasRejectedCredsForConv) {
    const pushedDirect = await pushLiveCredentialsFromHookEnv(files.credSockPath, conversationId);
    if (pushedDirect) {
      const messages: string[] = [];
      if (askQuestionNotice) messages.push(askQuestionNotice);
      if (explicitConnect) {
        messages.push(
          '[pi-comms] Live Antigravity credentials were delivered automatically via hook — call comms_status and comms_peers to confirm connected: true.',
        );
      }
      emitPreInvocationMessages(messages);
      return;
    }
  }

  // Automatic bootstrap fallback fires at most once per turn (invocationNum 0) so an unavailable
  // MCP server or failed/declined bootstrap never traps the agent in a mid-turn command loop.
  const isFirstInvocationOfTurn = typeof input.invocationNum !== 'number' || input.invocationNum === 0;
  const shouldBootstrap = explicitConnect || (isFirstInvocationOfTurn && (persistedPeer || autoConnect));

  if (!shouldBootstrap) {
    emitPreInvocationMessages(askQuestionNotice ? [askQuestionNotice] : []);
    return;
  }

  ensureBootstrapScript(files.bootstrapPath);
  const nodeBin = resolveNodeBin();
  const bootstrapCmd = formatBootstrapCommand(nodeBin, files.bootstrapPath, files.credSockPath);

  const systemMessage = explicitConnect
    ? `[pi-comms] To connect this Antigravity conversation to pi-comms, FIRST execute this exact command with run_command (writes live credentials into the private local credential channel; ok: true means the credentials were sent locally, not yet broker confirmation): ${bootstrapCmd} — then call comms_status and comms_peers (via call_mcp_tool or direct pi-comms_pi-comms/* tools) when declared in this turn's toolset and only report connected: true once confirmed by comms_status.`
    : persistedPeer
      ? `[pi-comms] This Antigravity conversation (${conversationId}) is registered in pi-comms and restarting in a new process. BEFORE answering the user or calling any comms_* tool, execute this exact command with run_command to restore live session credentials: ${bootstrapCmd}`
      : `[pi-comms] Auto-connecting this Antigravity conversation (${conversationId}) to pi-comms. BEFORE answering the user or calling any comms_* tool, execute this exact command with run_command to attach live session credentials: ${bootstrapCmd}`;

  emitPreInvocationMessages(askQuestionNotice ? [askQuestionNotice, systemMessage] : [systemMessage]);
}

void main().catch(() => {
  process.stdout.write('{}\n');
});
