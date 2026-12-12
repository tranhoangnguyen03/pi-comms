import { spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import { getAgentDirPath, getIntercomDirPath } from '../../transport/broker/paths.ts';

const NonEmptyText = Type.String({ minLength: 1, pattern: '\\S' });

export const PeerManageInput = Type.Object(
  {
    runtime: Type.Union([Type.Literal('pi'), Type.Literal('agy')], {
      description: 'Target peer runtime: "pi" for a visible Pi terminal window, or "agy" for a visible Antigravity terminal window.',
    }),
    action: Type.Union(
      [Type.Literal('spawn'), Type.Literal('wake'), Type.Literal('list'), Type.Literal('stop')],
      {
        description:
          'Lifecycle action: spawn opens a clean new visible peer window in the target workspace (or returns already_online if one with that name is already running in that workspace), wake reopens an offline saved peer in its saved workspace, list shows online/offline peers for the chosen runtime, stop closes live managed window(s).',
      },
    ),
    name: Type.Optional(Type.String({ ...NonEmptyText, description: 'Friendly peer name for spawn.' })),
    target: Type.Optional(Type.String({ ...NonEmptyText, description: 'Saved peer name or session/conversation UUID for wake or stop.' })),
    all: Type.Optional(Type.Boolean({ description: 'For stop: stop all currently managed windows for the chosen runtime.' })),
    cwd: Type.Optional(Type.String({ ...NonEmptyText, description: 'Workspace folder for spawn (defaults to current workspace).' })),
    model: Type.Optional(Type.String({ ...NonEmptyText, description: 'Optional model override for spawn or wake.' })),
    fresh: Type.Optional(Type.Boolean({ description: 'For spawn: always create a fresh session even if a same-named peer already exists.' })),
    askPermissions: Type.Optional(Type.Boolean({ description: 'Antigravity only: disable autonomous --dangerously-skip-permissions mode so tool calls prompt interactively.' })),
    timeoutSeconds: Type.Optional(Type.Integer({ minimum: 5, maximum: 180, description: 'Max seconds to wait for the peer to come online.' })),
  },
  { additionalProperties: false },
);

export type PeerManageInput = Static<typeof PeerManageInput>;

export const AgyManageInput = Type.Object(
  {
    action: Type.Union(
      [Type.Literal('spawn'), Type.Literal('wake'), Type.Literal('list'), Type.Literal('stop')],
      {
        description:
          'Lifecycle action: spawn opens a clean new visible Antigravity window in the target workspace (or returns already_online if one with that name is already running in that workspace), wake reopens an offline saved peer in its saved workspace, list shows online/offline Antigravity peers, stop closes live managed window(s).',
      },
    ),
    name: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Friendly peer name for spawn (auto-generates agy-1, agy-2, ... if omitted).',
      }),
    ),
    target: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Saved peer name or conversation UUID for wake or stop.',
      }),
    ),
    all: Type.Optional(
      Type.Boolean({
        description: 'For stop: stop all currently managed Antigravity peer windows.',
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Workspace folder for spawn (defaults to this Pi session workspace); omit on wake (wake always reopens in the saved workspace).',
      }),
    ),
    model: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Optional Antigravity model ID override for spawn or wake.',
      }),
    ),
    fresh: Type.Optional(
      Type.Boolean({
        description: 'For spawn: open a brand-new Antigravity window even if one with that name is already online in this workspace.',
      }),
    ),
    askPermissions: Type.Optional(
      Type.Boolean({
        description:
          'For spawn or wake: pass --ask-permissions so the spawned Antigravity window prompts before tool actions instead of running autonomously with --dangerously-skip-permissions (default false).',
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        minimum: 5,
        maximum: 180,
        description: 'Seconds to wait for the spawned or woken peer to join pi-comms (default 60).',
      }),
    ),
  },
  { additionalProperties: false },
);

export type AgyManageInput = Static<typeof AgyManageInput>;

export function validateAgyManageInput(input: AgyManageInput): void {
  validate(AgyManageInput, input);
  if (input.action === 'wake' && !input.target) {
    throw new Error('INVALID_INPUT: action "wake" requires "target" (peer name or conversation UUID).');
  }
  if (input.action === 'stop' && !input.target && !input.all) {
    throw new Error('INVALID_INPUT: action "stop" requires "target" or all: true.');
  }
  if (input.action === 'stop' && input.target && input.all) {
    throw new Error('INVALID_INPUT: action "stop" accepts either "target" or all: true, not both.');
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
    'AGY_CLI_UNAVAILABLE: built Antigravity CLI (dist/antigravity/cli.js) was not found. Run "npm run build" or reinstall pi-comms.',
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

export function buildAgyCliArgs(input: AgyManageInput, defaultCwd: string): string[] {
  switch (input.action) {
    case 'spawn':
      return [
        'spawn',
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
        'wake',
        `--target=${input.target!}`,
        ...(input.cwd ? [`--cwd=${input.cwd}`] : []),
        ...(input.model ? [`--model=${input.model}`] : []),
        ...(input.askPermissions ? ['--ask-permissions'] : []),
        ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
        '--json',
      ];
    case 'list':
      return ['status', '--json'];
    case 'stop':
      return ['stop', ...(input.all ? ['--all'] : [`--target=${input.target!}`]), '--json'];
  }
}

export function buildPiCliArgs(input: Omit<AgyManageInput, 'askPermissions'>, defaultCwd: string): string[] {
  switch (input.action) {
    case 'spawn':
      return [
        'pi',
        'spawn',
        ...(input.name ? [`--name=${input.name}`] : []),
        `--cwd=${input.cwd ?? defaultCwd}`,
        ...(input.model ? [`--model=${input.model}`] : []),
        ...(input.fresh ? ['--fresh'] : []),
        ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
        '--json',
      ];
    case 'wake':
      return [
        'pi',
        'wake',
        `--target=${input.target!}`,
        ...(input.model ? [`--model=${input.model}`] : []),
        ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
        '--json',
      ];
    case 'list':
      return ['pi', 'status', '--json'];
    case 'stop':
      return ['pi', 'stop', ...(input.all ? ['--all'] : [`--target=${input.target!}`]), '--json'];
  }
}

export async function runPeerManage(
  input: PeerManageInput,
  options: { defaultCwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<Record<string, unknown>> {
  if (input.runtime !== 'pi' && input.runtime !== 'agy') {
    throw new Error('INVALID_INPUT: runtime must be "pi" or "agy"');
  }
  const { runtime, ...rest } = input;
  if (runtime === 'agy') {
    const res = await runAgyManage(rest, options);
    return { ...res, runtime: 'agy' };
  }
  validateAgyManageInput({ ...rest, askPermissions: undefined });
  if (options.signal?.aborted) {
    throw new Error('CONTACT_CANCELLED: Pi peer operation was cancelled.');
  }
  const env = options.env ?? process.env;
  const defaultCwd = options.defaultCwd || process.cwd();
  const cliPath = resolveAgyCliPath(env);
  const nodeBin = resolveBridgeNodeBin(env);
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const args = buildPiCliArgs(rest, defaultCwd);
  const parsed = await execBridgeCli(nodeBin, cliPath, args, defaultCwd, intercomDir, env, options.signal, 'Pi');
  return { ...parsed, runtime: 'pi' };
}

async function execBridgeCli(
  nodeBin: string,
  cliPath: string,
  args: string[],
  defaultCwd: string,
  intercomDir: string,
  env: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  label: string,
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
          rejectPromise(new Error(`CONTACT_CANCELLED: ${label} peer operation was cancelled.`));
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
          const fallback = (stderr || stdout || `pi-comms-agy exited with ${sig ?? code}`).trim();
          rejectPromise(new Error(fallback));
          return;
        }
        if (!parsed || typeof parsed !== 'object') {
          rejectPromise(new Error(`TARGET_UNAVAILABLE: invalid output from pi-comms-agy (${stdout.trim()})`));
          return;
        }
        resolvePromise(parsed);
      });
    });
  });
}

export async function runAgyManage(
  input: AgyManageInput,
  options: { defaultCwd?: string; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {},
): Promise<Record<string, unknown>> {
  validateAgyManageInput(input);
  if (options.signal?.aborted) {
    throw new Error('CONTACT_CANCELLED: Antigravity peer operation was cancelled.');
  }
  const env = options.env ?? process.env;
  const defaultCwd = options.defaultCwd || process.cwd();
  const cliPath = resolveAgyCliPath(env);
  const nodeBin = resolveBridgeNodeBin(env);
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const args = buildAgyCliArgs(input, defaultCwd);
  return execBridgeCli(nodeBin, cliPath, args, defaultCwd, intercomDir, env, options.signal, 'Antigravity');
}

export function formatAgyManageResult(
  data: unknown,
  isApprovedPeer?: (id: string) => boolean,
  opts?: { hasUI?: boolean; holdReason?: string | null; selfId?: string | null },
): string {
  if (!data || typeof data !== 'object') return String(data);
  const obj = data as {
    action?: string;
    pluginState?: string;
    permissionMode?: string;
    autoApproved?: boolean;
    autoApproveError?: string;
    duplicateOnlineName?: boolean;
    peer?: { id?: string; name?: string; cwd?: string; status?: string };
    peers?: Array<{ id: string; name?: string; cwd?: string; status: string; managed: boolean }>;
    stopped?: Array<{ launchId?: string; id?: string; name?: string; forcedKill?: boolean }>;
    brokerOnline?: boolean;
  };
  const hasUI = opts?.hasUI ?? true;
  const holdReason = opts?.holdReason ?? null;

  if (obj.action === 'spawned' || obj.action === 'woken' || obj.action === 'already_online') {
    const peer = obj.peer ?? {};
    const label = peer.name ? `${peer.name} (${peer.id ?? ''})` : peer.id ?? 'Antigravity peer';
    const verb =
      obj.action === 'spawned'
        ? 'Opened visible Antigravity peer window'
        : obj.action === 'woken'
          ? 'Woke visible Antigravity peer window'
          : 'Antigravity peer is already online';
    const pluginNote = obj.pluginState === 'installed' ? ' Installed Antigravity pi-comms plugin automatically.' : '';
    const permNote =
      obj.action !== 'already_online'
        ? obj.permissionMode === 'ask'
          ? ' Tool permissions: interactive (--ask-permissions).'
          : ' Tool permissions: autonomous (--dangerously-skip-permissions).'
        : '';
    const approved = Boolean(obj.autoApproved || (peer.id && isApprovedPeer?.(peer.id)));
    const isHeld = Boolean(holdReason || obj.autoApproveError?.startsWith('RECOVERY_BLOCKED'));
    const selfHint = opts?.selfId || '<this-pi-session-id>';
    const peerLabel = peer.name || peer.id || 'the Antigravity peer';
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
          ? ` Auto-approval did not complete (${obj.autoApproveError}). Before messaging from this headless Pi session, run /pi-comms:comms-approve ${selfHint} in the Antigravity peer window (${peerLabel}) — or reopen this exact Pi session interactively and run /comms approve.`
          : ` Auto-approval did not complete (${obj.autoApproveError}). You can contact it with comms_message or comms_ask (first contact will ask the user to approve).`;
    } else if (approved) {
      approvalNote = ' Already approved — you can message or ask it directly with comms_message or comms_ask.';
    } else if (!hasUI) {
      approvalNote = ` Before messaging from this headless Pi session, run /pi-comms:comms-approve ${selfHint} in the Antigravity peer window (${peerLabel}) — or reopen this exact Pi session interactively and run /comms approve.`;
    } else {
      approvalNote = ' You can contact it with comms_message or comms_ask (first contact will ask the user to approve).';
    }
    const duplicateNote =
      obj.action === 'spawned' && obj.duplicateOnlineName && peer.name && peer.id
        ? ` Note: another online peer also uses "${peer.name}"; address this peer by UUID (${peer.id}).`
        : '';
    return `${verb}: ${label}${peer.cwd ? ` [${peer.cwd}]` : ''}.${pluginNote}${permNote}${approvalNote}${duplicateNote}`;
  }

  if (obj.action === 'stopped') {
    const list = obj.stopped ?? [];
    if (list.length === 0) return 'No running managed Antigravity peers.';
    return list
      .map((item) => `Stopped ${item.name || item.id || item.launchId}${item.forcedKill ? ' (forced)' : ''}.`)
      .join('\n');
  }

  if (Array.isArray(obj.peers)) {
    if (obj.peers.length === 0) {
      return `Antigravity peers (broker ${obj.brokerOnline ? 'online' : 'offline'}): none online or saved.`;
    }
    const lines = obj.peers.map((p) => {
      const label = p.name ? `${p.name} (${p.id})` : p.id;
      const scope = p.managed ? 'managed' : p.status === 'online' ? 'external window' : 'saved offline';
      return `- ${label} · ${p.status} · ${scope}${p.cwd ? ` · ${p.cwd}` : ''}`;
    });
    const hasOffline = obj.peers.some((p) => p.status === 'offline');
    if (hasOffline) {
      lines.push('Tip: use comms_agy({ action: "wake", target: "<name|uuid>" }) to wake an offline Antigravity peer before asking for a live reply.');
    }
    return `Antigravity peers (${obj.peers.length}):\n${lines.join('\n')}`;
  }

  return JSON.stringify(obj);
}
