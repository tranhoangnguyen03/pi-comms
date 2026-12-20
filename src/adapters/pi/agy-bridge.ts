import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import { getAgentDirPath, getIntercomDirPath } from '../../transport/broker/paths.ts';

const NonEmptyText = Type.String({ minLength: 1, pattern: '\\S' });

export const WindowManageInput = Type.Object(
  {
    action: Type.Union(
      [
        Type.Literal('spawn'),
        Type.Literal('wake'),
        Type.Literal('list'),
        Type.Literal('stop'),
        Type.Literal('takeover'),
        Type.Literal('cleanup'),
      ],
      {
        description:
          'Window lifecycle action: spawn opens a visible CLI window owned by this chat (reuses a matching online descendant unless fresh:true; auto-approved with siblings), list shows windows (defaults to your own descendants; pass scope:"all" to inspect all windows and owners read-only), wake resumes existing sleeping Orca chat(s) in-place inside Orca or saved offline CLI window(s) in Terminal (never spawns a new session; pass target or targets[]), stop closes live managed window(s) (target, all:true, or orphans:true), takeover moves ownership of an orphaned or another chat\'s teammate/subtree to this chat directly, cleanup scans (default mode:"scan") or sweeps orphaned windows and stale/broken records (only close_orphans asks human confirmation).',
      },
    ),
    runtime: Type.Optional(
      Type.Union([Type.Literal('pi'), Type.Literal('agy')], {
        description:
          'Optional runtime ("pi" or "agy"). On spawn: defaults to "pi" when omitted from Pi (pass "agy" to open an Antigravity window). On list/wake/stop/takeover: omit to view or resolve across both Pi and Antigravity automatically, or specify to filter/disambiguate.',
      }),
    ),
    scope: Type.Optional(
      Type.Union([Type.Literal('mine'), Type.Literal('all')], {
        description:
          'For list: "mine" (default for agents) shows only windows in your lineage; "all" shows every window on this machine with ownership/orphan status (read-only, useful before takeover or cleanup).',
      }),
    ),
    name: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Friendly window/peer name for spawn.',
      }),
    ),
    target: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Window name or exact session/conversation UUID for wake, stop, or takeover.',
      }),
    ),
    targets: Type.Optional(
      Type.Array(NonEmptyText, {
        minItems: 1,
        maxItems: 50,
        description: 'For wake or takeover: list of window names or exact UUIDs to wake or take over together.',
      }),
    ),
    fromOwner: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'For takeover: friendly name or exact UUID of the previous/current owner whose children should move to this chat.',
      }),
    ),
    mode: Type.Optional(
      Type.Union(
        [
          Type.Literal('scan'),
          Type.Literal('close_orphans'),
          Type.Literal('takeover_orphans'),
          Type.Literal('prune_only'),
        ],
        {
          description:
            'For cleanup: "scan" (default, read-only preview), "close_orphans" (close live orphaned windows & tidy dead records), "takeover_orphans" (take over live orphans into this chat & tidy dead records), or "prune_only" (only remove crashed dead records and repair broken links).',
        },
      ),
    ),
    all: Type.Optional(
      Type.Boolean({
        description:
          'For stop: close all live managed windows owned by this chat.',
      }),
    ),
    orphans: Type.Optional(
      Type.Boolean({
        description:
          'For stop: close live managed windows whose original owner is confirmed dead/offline.',
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Workspace folder for spawn (defaults to this Pi session workspace); omit on wake.',
      }),
    ),
    model: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Optional model override for spawn or wake.',
      }),
    ),
    fresh: Type.Optional(
      Type.Boolean({
        description: 'For spawn: open a brand-new window even if a same-named descendant is already online in this workspace.',
      }),
    ),
    askPermissions: Type.Optional(
      Type.Boolean({
        description:
          'Antigravity only: pass --ask-permissions so the spawned Antigravity window prompts before tool actions instead of running autonomously (default false).',
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        minimum: 5,
        maximum: 180,
        description: 'Seconds to wait for the spawned or woken window to join pi-comms.',
      }),
    ),
  },
  { additionalProperties: false },
);

export type WindowManageInput = Static<typeof WindowManageInput>;

export interface WindowBridgeOptions {
  defaultCwd?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  callerId?: string | null;
  callerName?: string | null;
  authority?: 'agent' | 'global';
  toOwnerId?: string | null;
}

export function validateWindowManageInput(input: WindowManageInput): void {
  if (input.runtime !== undefined && input.runtime !== 'pi' && input.runtime !== 'agy') {
    throw new Error('INVALID_INPUT: runtime must be "pi" or "agy"');
  }
  validate(WindowManageInput, input);
  if (input.action === 'wake' && !input.target && !input.targets?.length) {
    throw new Error('INVALID_INPUT: action "wake" requires "target" or "targets" (window name(s) or exact UUID(s)).');
  }
  if (input.action === 'stop') {
    const stopModes = Number(Boolean(input.target)) + Number(Boolean(input.all)) + Number(Boolean(input.orphans));
    if (stopModes === 0) {
      throw new Error('INVALID_INPUT: action "stop" requires "target", all: true, or orphans: true.');
    }
    if (stopModes > 1) {
      throw new Error('INVALID_INPUT: action "stop" accepts only one of "target", all: true, or orphans: true.');
    }
  }
  if (input.action === 'takeover' && !input.target && !input.targets?.length && !input.fromOwner) {
    throw new Error(
      'INVALID_INPUT: action "takeover" requires "target", "targets", or "fromOwner" (window or previous owner name/UUID).',
    );
  }
}

export function resolveAgyCliPath(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_COMMS_AGY_CLI_OVERRIDE?.trim();
  if (override) {
    return resolve(override);
  }
  const here = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    join(here, 'antigravity/cli.js'),
    join(here, '../../../dist/antigravity/cli.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return candidate;
    }
  }
  throw new Error(
    'AGY_CLI_UNAVAILABLE: built pi-comms window CLI (dist/antigravity/cli.js) was not found. Run "npm run build" or reinstall pi-comms.',
  );
}

function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function getBridgeHomeDir(env: NodeJS.ProcessEnv): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function getBridgeEnvPath(env: NodeJS.ProcessEnv): string {
  if (typeof env.PATH === 'string') return env.PATH;
  const matchedKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  return matchedKey ? env[matchedKey] || '' : '';
}

function resolveBridgeNodeBin(env: NodeJS.ProcessEnv): string {
  const execBase = basename(process.execPath).toLowerCase();
  if ((execBase === 'node' || execBase === 'node.exe') && isExecutableFile(process.execPath)) {
    return process.execPath;
  }
  const nodeName = process.platform === 'win32' ? 'node.exe' : 'node';
  for (const dir of getBridgeEnvPath(env).split(delimiter).filter(Boolean)) {
    const candidate = join(dir, nodeName);
    if (isExecutableFile(candidate)) return candidate;
  }
  const home = getBridgeHomeDir(env);
  if (process.platform === 'win32') {
    for (const candidate of [
      ...(env.NVM_SYMLINK?.trim() ? [join(env.NVM_SYMLINK.trim(), 'node.exe')] : []),
      join(env.ProgramFiles?.trim() || 'C:\\Program Files', 'nodejs', 'node.exe'),
      join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'Volta', 'bin', 'node.exe'),
      join(home, 'scoop', 'shims', 'node.exe'),
    ]) {
      if (isExecutableFile(candidate)) return candidate;
    }
    return 'node';
  }
  const nvmDir = join(home, '.nvm/versions/node');
  if (existsSync(nvmDir)) {
    try {
      for (const ver of readdirSync(nvmDir).sort().reverse()) {
        const candidate = join(nvmDir, ver, 'bin/node');
        if (isExecutableFile(candidate)) return candidate;
      }
    } catch {}
  }
  for (const candidate of [
    join(home, '.volta/bin/node'),
    join(home, '.local/share/mise/shims/node'),
    '/opt/homebrew/bin/node',
    '/usr/local/bin/node',
    '/usr/bin/node',
  ]) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return 'node';
}

export function buildWindowCliArgs(
  input: WindowManageInput,
  defaultCwd: string,
  options?: Pick<WindowBridgeOptions, 'callerId' | 'callerName' | 'authority' | 'toOwnerId'>,
): string[] {
  const runtimeFlag = input.runtime ? [`--runtime=${input.runtime}`] : [];
  const contextFlags = [
    ...(options?.callerId ? [`--caller-id=${options.callerId}`] : []),
    ...(options?.callerName ? [`--caller-name=${options.callerName}`] : []),
    ...(options?.authority ? [`--authority=${options.authority}`] : []),
    ...(options?.toOwnerId ? [`--to=${options.toOwnerId}`] : []),
  ];
  switch (input.action) {
    case 'spawn':
      return [
        'windows',
        'spawn',
        '--default-runtime=pi',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.name ? [`--name=${input.name}`] : []),
        `--cwd=${input.cwd ?? defaultCwd}`,
        ...(input.model ? [`--model=${input.model}`] : []),
        ...(input.fresh ? ['--fresh'] : []),
        ...(input.askPermissions ? ['--ask-permissions'] : []),
        ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
        '--json',
      ];
    case 'wake':
      return [
        'windows',
        'wake',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.target ? [`--target=${input.target}`] : []),
        ...(input.targets?.length ? input.targets.map((t) => `--target=${t}`) : []),
        ...(input.cwd ? [`--cwd=${input.cwd}`] : []),
        ...(input.model ? [`--model=${input.model}`] : []),
        ...(input.askPermissions ? ['--ask-permissions'] : []),
        ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
        '--json',
      ];
    case 'list':
      return [
        'windows',
        'list',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.scope ? [`--scope=${input.scope}`] : []),
        '--json',
      ];
    case 'stop':
      return [
        'windows',
        'stop',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.orphans ? ['--orphans'] : input.all ? ['--all'] : [`--target=${input.target!}`]),
        '--json',
      ];
    case 'takeover':
      return [
        'windows',
        'takeover',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.target ? [`--target=${input.target}`] : []),
        ...(input.targets?.length ? input.targets.map((t) => `--target=${t}`) : []),
        ...(input.fromOwner ? [`--from-owner=${input.fromOwner}`] : []),
        '--json',
      ];
    case 'cleanup':
      return [
        'windows',
        'cleanup',
        ...runtimeFlag,
        ...contextFlags,
        ...(input.mode ? [`--mode=${input.mode}`] : []),
        '--json',
      ];
  }
}

async function execBridgeCli(
  nodeBin: string,
  cliPath: string,
  args: string[],
  defaultCwd: string,
  intercomDir: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    let tsxImport = 'tsx';
    if (cliPath.endsWith('.ts')) {
      try {
        tsxImport = import.meta.resolve('tsx');
      } catch {}
    }
    const nodeArgs = cliPath.endsWith('.ts') ? ['--import', tsxImport, cliPath, ...args] : [cliPath, ...args];
    const child = spawn(nodeBin, nodeArgs, {
      cwd: existsSync(defaultCwd) ? defaultCwd : process.cwd(),
      env: { ...env, PI_COMMS_BROKER_DIR: intercomDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
    child.stderr?.on('data', (chunk) => { stderr += String(chunk); });

    let aborted = false;
    let settled = false;
    const onAbort = () => {
      aborted = true;
      try { child.kill('SIGTERM'); } catch {}
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };

    child.on('error', (err) => finish(() => rejectPromise(err)));
    child.on('close', (code, sig) => {
      finish(() => {
        if (aborted) {
          rejectPromise(new Error('CONTACT_CANCELLED: Window operation was cancelled.'));
          return;
        }
        let parsed: Record<string, unknown> | null = null;
        if (stdout.trim()) {
          try {
            parsed = JSON.parse(stdout) as Record<string, unknown>;
          } catch {
            parsed = null;
          }
        }
        if (code !== 0) {
          const errObj = parsed?.error as { code?: unknown; message?: unknown } | undefined;
          if (errObj && typeof errObj.message === 'string') {
            const msg = errObj.message;
            const errCode = typeof errObj.code === 'string' && errObj.code ? errObj.code : 'TARGET_UNAVAILABLE';
            rejectPromise(new Error(msg.startsWith(`${errCode}:`) ? msg : `${errCode}: ${msg}`));
            return;
          }
          const fallback = (stderr || stdout || `pi-comms exited with ${sig ?? code}`).trim();
          rejectPromise(new Error(fallback));
          return;
        }
        if (!parsed || typeof parsed !== 'object') {
          rejectPromise(new Error(`TARGET_UNAVAILABLE: invalid output from pi-comms (${stdout.trim()})`));
          return;
        }
        resolvePromise(parsed);
      });
    });
  });
}

export async function runWindowManage(
  input: WindowManageInput,
  options: WindowBridgeOptions = {},
): Promise<Record<string, unknown>> {
  validateWindowManageInput(input);
  if (options.signal?.aborted) {
    throw new Error('CONTACT_CANCELLED: Window operation was cancelled.');
  }
  const env = options.env ?? process.env;
  const defaultCwd = options.defaultCwd || process.cwd();
  const cliPath = resolveAgyCliPath(env);
  const nodeBin = resolveBridgeNodeBin(env);
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const args = buildWindowCliArgs(input, defaultCwd, options);
  return execBridgeCli(nodeBin, cliPath, args, defaultCwd, intercomDir, env, options.signal);
}

export async function transferWindowLineage(
  fromId: string,
  toId: string,
  options: { defaultCwd?: string; callerName?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<Array<{ sessionId: string; name?: string; revoked: boolean }>> {
  try {
    const env = options.env ?? process.env;
    const defaultCwd = options.defaultCwd || process.cwd();
    const cliPath = resolveAgyCliPath(env);
    const nodeBin = resolveBridgeNodeBin(env);
    const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
    const args = [
      'windows',
      'transfer',
      `--from=${fromId}`,
      `--to=${toId}`,
      '--runtime=pi',
      ...(options.callerName ? [`--caller-name=${options.callerName}`] : []),
    ];
    const res = await execBridgeCli(nodeBin, cliPath, args, defaultCwd, intercomDir, env, undefined);
    return Array.isArray(res.transferred)
      ? (res.transferred as Array<{ sessionId: string; name?: string; revoked: boolean }>)
      : [];
  } catch {
    return [];
  }
}

export async function markWindowParentRevocation(
  parentId: string,
  childId: string,
  revoked: boolean,
  options: { defaultCwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<void> {
  try {
    const env = options.env ?? process.env;
    const defaultCwd = options.defaultCwd || process.cwd();
    const cliPath = resolveAgyCliPath(env);
    const nodeBin = resolveBridgeNodeBin(env);
    const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
    const args = [
      'windows',
      'revoke-mark',
      `--parent=${parentId}`,
      `--child=${childId}`,
      `--revoked=${revoked ? 'true' : 'false'}`,
    ];
    await execBridgeCli(nodeBin, cliPath, args, defaultCwd, intercomDir, env, undefined);
  } catch {
    // Best-effort lineage revocation sync
  }
}

function runtimeDisplayLabel(rt?: string): string {
  if (rt === 'pi') return 'Pi';
  if (rt === 'agy') return 'Antigravity';
  return 'peer';
}

function formatOwnerPhrase(p: { ownership?: string; ownerName?: string | null; ownerId?: string | null }): string {
  if (p.ownership === 'mine') return 'this chat';
  if (p.ownership === 'other') {
    return p.ownerName ? `owned by ${p.ownerName}` : p.ownerId ? `owned by ${p.ownerId.slice(0, 8)}` : 'owned by another active chat';
  }
  if (p.ownership === 'orphan') {
    return p.ownerName ? `no active boss (previously ${p.ownerName})` : 'no active boss (leftover)';
  }
  if (p.ownership === 'unassigned') return 'opened manually';
  return '';
}

export function formatWindowManageResult(
  data: unknown,
  isApprovedPeer?: (id: string) => boolean,
  opts?: { hasUI?: boolean; holdReason?: string | null; selfId?: string | null },
): string {
  if (!data || typeof data !== 'object') return String(data);
  const obj = data as {
    action?: string;
    runtime?: 'pi' | 'agy';
    scope?: 'mine' | 'all' | 'global';
    mode?: string;
    pluginState?: string;
    permissionMode?: string;
    autoApproved?: boolean;
    autoApproveError?: string;
    duplicateOnlineName?: boolean;
    resumedTranscript?: boolean;
    peer?: { id?: string; name?: string; runtime?: 'pi' | 'agy'; cwd?: string; status?: string; resumedTranscript?: boolean };
    peers?: Array<{
      id: string;
      name?: string;
      runtime?: 'pi' | 'agy';
      cwd?: string;
      status: string;
      managed: boolean;
      host?: 'orca' | 'cli' | 'pi';
      wakeable?: boolean;
      ownership?: string;
      ownerId?: string | null;
      ownerName?: string | null;
    }>;
    stopped?: Array<{ launchId?: string; id?: string; name?: string; runtime?: 'pi' | 'agy'; forcedKill?: boolean }>;
    takenOver?: Array<{ id: string; name?: string; runtime?: 'pi' | 'agy'; autoApproved?: boolean; revoked?: boolean }>;
    orphanedLive?: Array<{ id: string; name?: string; runtime?: 'pi' | 'agy'; previousOwnerName?: string | null }>;
    staleDead?: Array<{ launchId: string; name?: string; runtime?: 'pi' | 'agy' }>;
    brokenLinks?: Array<{ sessionId: string; name?: string; reason: string }>;
    closed?: Array<{ id?: string; name?: string; runtime?: 'pi' | 'agy' }>;
    prunedCount?: number;
    repairedCount?: number;
    activeProtectedCount?: number;
    leftoverSummary?: { orphanedLiveCount?: number; staleDeadCount?: number; brokenLinkCount?: number };
    brokerOnline?: boolean;
  };
  const hasUI = opts?.hasUI ?? true;
  const holdReason = opts?.holdReason ?? null;

  if (obj.action === 'spawned' || obj.action === 'woken' || obj.action === 'already_online') {
    const peer = obj.peer ?? {};
    const rt = peer.runtime ?? obj.runtime;
    const rtName = runtimeDisplayLabel(rt);
    const label = peer.name ? `${peer.name} (${peer.id ?? ''})` : peer.id ?? `${rtName} window`;
    const isOrca = (obj as { host?: string }).host === 'orca' || (peer as { host?: string }).host === 'orca';
    const verb =
      obj.action === 'spawned'
        ? `Opened visible ${rtName} window`
        : obj.action === 'woken'
          ? isOrca
            ? `Woke ${rtName} Orca chat in-place`
            : `Woke visible ${rtName} window`
          : isOrca
            ? `${rtName} Orca chat is already online`
            : `${rtName} window is already online`;
    const pluginNote =
      rt === 'agy' && obj.pluginState === 'installed'
        ? ' Installed Antigravity pi-comms plugin automatically.'
        : '';
    const permNote =
      rt === 'agy' && obj.action !== 'already_online'
        ? obj.permissionMode === 'ask'
          ? ' Tool permissions: interactive (--ask-permissions).'
          : ' Tool permissions: autonomous (--dangerously-skip-permissions).'
        : '';
    const transcriptNote =
      rt === 'pi' && obj.action === 'woken'
        ? (obj.resumedTranscript ?? peer.resumedTranscript)
          ? ' Resumed saved session transcript.'
          : ' Started fresh transcript with the same session ID.'
        : '';
    const approved = Boolean(obj.autoApproved || (peer.id && isApprovedPeer?.(peer.id)));
    const isHeld = Boolean(holdReason || obj.autoApproveError?.startsWith('RECOVERY_BLOCKED'));
    const selfHint = opts?.selfId || '<this-pi-session-id>';
    const peerLabel = peer.name || peer.id || `the ${rtName} window`;
    let approvalNote: string;
    if (obj.action === 'spawned' && obj.autoApproved === true) {
      approvalNote = ' Auto-approved (remembered) — you can message or ask it directly with comms_message or comms_ask.';
    } else if (isHeld) {
      approvalNote =
        obj.action === 'spawned' && obj.autoApproveError
          ? ` Auto-approval skipped (${obj.autoApproveError}). Sending is blocked until the session recovery hold is resolved.`
          : ` Sending is blocked until the session recovery hold is resolved${holdReason ? ` (${holdReason})` : ''}.`;
    } else if (obj.action === 'spawned' && obj.autoApproveError) {
      approvalNote = approved
        ? ` Remembered auto-approval did not confirm (${obj.autoApproveError}); contact is currently approved, though restart persistence could not be verified.`
        : !hasUI
          ? rt === 'agy'
            ? ` Auto-approval did not complete (${obj.autoApproveError}). Before messaging from this headless Pi session, run /pi-comms:comms-approve ${selfHint} in the Antigravity window (${peerLabel}) — or reopen this exact Pi session interactively and run /comms approve.`
            : ` Auto-approval did not complete (${obj.autoApproveError}). Approve ${selfHint} via /comms approve in the child Pi window or reopen this Pi session interactively.`
          : ` Auto-approval did not complete (${obj.autoApproveError}). You can contact it with comms_message or comms_ask (first contact will ask the user to approve).`;
    } else if (approved) {
      approvalNote = ' Already approved — you can message or ask it directly with comms_message or comms_ask.';
    } else if (!hasUI) {
      approvalNote =
        rt === 'agy'
          ? ` Before messaging from this headless Pi session, run /pi-comms:comms-approve ${selfHint} in the Antigravity window (${peerLabel}) — or reopen this exact Pi session interactively and run /comms approve.`
          : ` Before messaging from this headless Pi session, approve ${selfHint} via /comms approve in the child Pi window or reopen this Pi session interactively.`;
    } else {
      approvalNote = ' You can contact it with comms_message or comms_ask (first contact will ask the user to approve).';
    }
    const duplicateNote =
      obj.action === 'spawned' && obj.duplicateOnlineName && peer.name && peer.id
        ? ` Note: another online peer also uses "${peer.name}"; address this peer by UUID (${peer.id}).`
        : '';
    return `${verb}: ${label}${peer.cwd ? ` [${peer.cwd}]` : ''}.${pluginNote}${permNote}${transcriptNote}${approvalNote}${duplicateNote}`;
  }

  if (obj.action === 'woken_batch') {
    const wokenList = Array.isArray((obj as { woken?: unknown }).woken)
      ? ((obj as { woken: Array<Record<string, unknown>> }).woken)
      : [];
    const errors = Array.isArray((obj as { errors?: unknown }).errors)
      ? ((obj as { errors: string[] }).errors)
      : [];
    const lines = wokenList.map((item) => `- ${formatWindowManageResult(item, isApprovedPeer, opts)}`);
    for (const err of errors) {
      lines.push(`- Error: ${err}`);
    }
    return `Wake batch (${wokenList.length} succeeded${errors.length ? `, ${errors.length} failed` : ''}):\n${lines.join('\n')}`;
  }

  if (obj.action === 'stopped') {
    const list = obj.stopped ?? [];
    if (list.length === 0) {
      if ((obj.scope as string | undefined) === 'orphans') {
        return obj.runtime
          ? `No running orphaned ${runtimeDisplayLabel(obj.runtime)} windows.`
          : 'No running orphaned windows.';
      }
      if (obj.scope === 'mine') {
        return obj.runtime
          ? `No running managed ${runtimeDisplayLabel(obj.runtime)} windows in your lineage.`
          : 'No running managed windows in your lineage.';
      }
      return obj.runtime
        ? `No running managed ${runtimeDisplayLabel(obj.runtime)} windows.`
        : 'No running managed windows.';
    }
    return list
      .map((item) => {
        const badge = item.runtime ? `[${runtimeDisplayLabel(item.runtime)}] ` : '';
        return `Stopped ${badge}${item.name || item.id || item.launchId}${item.forcedKill ? ' (forced)' : ''}.`;
      })
      .join('\n');
  }

  if (obj.action === 'taken_over') {
    const list = obj.takenOver ?? [];
    if (list.length === 0) return 'No teammates were moved.';
    const lines = list.map((item) => {
      const badge = item.runtime ? `[${runtimeDisplayLabel(item.runtime)}] ` : '';
      const chatNote = item.revoked
        ? ' (chat stays revoked until re-approved)'
        : item.autoApproved
          ? ' (chat approved)'
          : '';
      return `- Took over ${badge}${item.name || item.id}${chatNote}`;
    });
    return `Ownership updated (${list.length}):\n${lines.join('\n')}`;
  }

  if (obj.action === 'cleanup') {
    if (obj.mode === 'scan') {
      const orphans = obj.orphanedLive ?? [];
      const stale = obj.staleDead ?? [];
      const broken = obj.brokenLinks ?? [];
      const total = orphans.length + stale.length + broken.length;
      if (total === 0) {
        return `Everything looks clean — no leftover windows, crashed records, or broken links (${obj.activeProtectedCount ?? 0} active window(s) untouched).`;
      }
      const lines = ['Cleanup scan found:'];
      if (orphans.length > 0) {
        lines.push(`• ${orphans.length} open window(s) with no active boss:`);
        for (const o of orphans) {
          const prev = o.previousOwnerName ? ` (previously ${o.previousOwnerName})` : '';
          lines.push(`    - [${runtimeDisplayLabel(o.runtime)}] ${o.name || o.id}${prev}`);
        }
      }
      if (stale.length > 0) lines.push(`• ${stale.length} crashed/dead window tracking record(s)`);
      if (broken.length > 0) lines.push(`• ${broken.length} broken ownership link(s)`);
      lines.push(
        `Active teams (${obj.activeProtectedCount ?? 0} window(s)) will NOT be touched, and saved chat history will NOT be deleted.`,
      );
      return lines.join('\n');
    }

    const parts: string[] = [];
    if (obj.closed?.length) parts.push(`closed ${obj.closed.length} leftover window(s)`);
    if (obj.takenOver?.length) parts.push(`took over ${obj.takenOver.length} leftover window(s)`);
    if (obj.prunedCount) parts.push(`cleared ${obj.prunedCount} dead record(s)`);
    if (obj.repairedCount) parts.push(`repaired ${obj.repairedCount} broken link(s)`);
    return parts.length > 0
      ? `Cleanup complete: ${parts.join(', ')}. Active teams and saved chat history were untouched.`
      : 'Cleanup complete: nothing needed changing.';
  }

  if (Array.isArray(obj.peers)) {
    const scopeTitle =
      obj.scope === 'mine'
        ? obj.runtime
          ? `Your ${runtimeDisplayLabel(obj.runtime)} windows`
          : 'Your windows'
        : obj.runtime
          ? `${runtimeDisplayLabel(obj.runtime)} windows`
          : 'Windows';
    if (obj.peers.length === 0) {
      const extra =
        obj.scope === 'mine'
          ? ' (Pass scope:"all" to inspect windows owned by other chats or leftovers.)'
          : '';
      return `${scopeTitle} (broker ${obj.brokerOnline ? 'online' : 'offline'}): none online or saved.${extra}`;
    }
    const lines = obj.peers.map((p) => {
      const rt = p.runtime ?? obj.runtime;
      const badge = rt
        ? `[${runtimeDisplayLabel(rt)}${p.host === 'orca' ? ' · Orca' : ''}] `
        : '';
      const label = p.name ? `${p.name} (${p.id})` : p.id;
      const statusText = p.status === 'offline' && p.host === 'orca' ? 'sleeping' : p.status;
      const scope =
        p.host === 'orca'
          ? p.status === 'offline'
            ? 'Orca chat · wakeable in Orca'
            : 'Orca chat'
          : p.managed
            ? 'managed'
            : p.status === 'online'
              ? 'external window'
              : p.wakeable === false
                ? 'offline (not wakeable)'
                : 'saved offline';
      const ownerTag = formatOwnerPhrase(p);
      return `- ${badge}${label} · ${statusText} · ${scope}${ownerTag ? ` · ${ownerTag}` : ''}${p.cwd ? ` · ${p.cwd}` : ''}`;
    });
    const leftoverCount =
      (obj.leftoverSummary?.orphanedLiveCount ?? 0) +
      (obj.leftoverSummary?.staleDeadCount ?? 0) +
      (obj.leftoverSummary?.brokenLinkCount ?? 0);
    if (leftoverCount > 0) {
      lines.push(
        `Leftovers detected: ${obj.leftoverSummary?.orphanedLiveCount ?? 0} open without a boss, ${obj.leftoverSummary?.staleDeadCount ?? 0} dead record(s), ${obj.leftoverSummary?.brokenLinkCount ?? 0} broken link(s).`,
      );
    }
    const hasWakeableOffline = obj.peers.some((p) => p.status === 'offline' && p.wakeable !== false);
    if (hasWakeableOffline) {
      lines.push('Tip: use comms_windows({ action: "wake", target: "<name|uuid>" }) to wake a sleeping Orca chat in-place or reopen a saved offline CLI window (never spawn a duplicate).');
    }
    return `${scopeTitle} (${obj.peers.length}):\n${lines.join('\n')}`;
  }

  return JSON.stringify(obj);
}
