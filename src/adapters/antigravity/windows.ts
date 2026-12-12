import { spawn as spawnChild } from 'node:child_process';
import { existsSync } from 'node:fs';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import type { SessionInfo } from '../../transport/types.ts';
import {
  type AgyPeerStatusItem,
  type LauncherDeps,
  runAgySpawn,
  runAgyStatus,
  runAgyStop,
  runAgyWake,
} from './launcher.ts';
import { managePiPeer, type PiPeerStatusItem } from './pi-launcher.ts';
import type { PeerRegistry } from './store.ts';

const NonEmptyText = Type.String({ minLength: 1, pattern: '\\S' });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WindowRuntime = 'pi' | 'agy';

export const WindowManageInput = Type.Object(
  {
    action: Type.Union(
      [Type.Literal('spawn'), Type.Literal('wake'), Type.Literal('list'), Type.Literal('stop')],
      {
        description:
          'Window lifecycle action: spawn opens a new visible window (or returns already_online if one with that name is already running in that workspace), list shows open and saved-offline windows across both Pi and Antigravity, wake reopens a saved offline window in its saved workspace, stop closes live managed window(s).',
      },
    ),
    runtime: Type.Optional(
      Type.Union([Type.Literal('pi'), Type.Literal('agy')], {
        description:
          'Optional runtime ("pi" or "agy"). On spawn: defaults to the caller\'s own runtime when omitted. On list/wake/stop: omit to search or list across both Pi and Antigravity automatically, or specify to filter/disambiguate.',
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
        description: 'Saved window name or exact session/conversation UUID for wake or stop.',
      }),
    ),
    all: Type.Optional(
      Type.Boolean({
        description: 'For stop: stop all currently managed windows (across both runtimes, or only the chosen runtime if specified).',
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Workspace folder for spawn (defaults to current workspace); omit on wake.',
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
        description: 'For spawn: always open a fresh window even if a same-named peer is already online in this workspace.',
      }),
    ),
    askPermissions: Type.Optional(
      Type.Boolean({
        description: 'Antigravity only: disable autonomous --dangerously-skip-permissions so tool calls prompt interactively.',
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

export interface UnifiedWindowPeerItem {
  id: string;
  name?: string;
  runtime: WindowRuntime;
  cwd?: string;
  status: 'online' | 'offline';
  managed: boolean;
  launchId?: string;
  piPid?: number;
  agyPid?: number;
  resumedTranscript?: boolean;
  updatedAt?: string;
}

export interface ManageWindowsOptions {
  defaultRuntime: WindowRuntime;
  stateDir: string;
  intercomDir: string;
  brokerUrl: URL;
  defaultCwd: string;
  env?: NodeJS.ProcessEnv;
  agyRegistry?: PeerRegistry;
  listOnlineSessions?: () => Promise<SessionInfo[]>;
  agyDeps: LauncherDeps;
}

export function validateWindowManageInput(rawInput: Record<string, unknown>): WindowManageInput {
  if (rawInput.runtime !== undefined && rawInput.runtime !== 'pi' && rawInput.runtime !== 'agy') {
    throw new Error('INVALID_INPUT: runtime must be "pi" or "agy"');
  }
  validate(WindowManageInput, rawInput);
  const input = rawInput as WindowManageInput;
  if (input.action === 'wake' && !input.target) {
    throw new Error('INVALID_INPUT: action "wake" requires "target" (window name or exact UUID).');
  }
  if (input.action === 'stop' && !input.target && !input.all) {
    throw new Error('INVALID_INPUT: action "stop" requires "target" or all: true.');
  }
  if (input.action === 'stop' && input.target && input.all) {
    throw new Error('INVALID_INPUT: action "stop" accepts either "target" or all: true, not both.');
  }
  return input;
}

function runtimeDisplayLabel(rt?: string): string {
  if (rt === 'pi') return 'Pi';
  if (rt === 'agy') return 'Antigravity';
  return 'peer';
}

function formatCandidate(item: UnifiedWindowPeerItem): string {
  const badge = item.runtime === 'pi' ? 'Pi' : 'Antigravity';
  const label = item.name ? `${item.name} (${item.id})` : item.id;
  return `[${badge}] ${label} (${item.status}${item.cwd ? `, ${item.cwd}` : ''})`;
}

function buildAgyLauncherArgv(input: WindowManageInput, defaultCwd: string): string[] {
  if (input.action === 'spawn') {
    return [
      ...(input.name ? [`--name=${input.name}`] : []),
      `--cwd=${input.cwd ?? defaultCwd}`,
      ...(input.model ? [`--model=${input.model}`] : []),
      ...(input.fresh ? ['--fresh'] : []),
      ...(input.askPermissions ? ['--ask-permissions'] : []),
      ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
      '--json',
    ];
  }
  if (input.action === 'wake') {
    return [
      `--target=${input.target!}`,
      ...(input.cwd ? [`--cwd=${input.cwd}`] : []),
      ...(input.model ? [`--model=${input.model}`] : []),
      ...(input.askPermissions ? ['--ask-permissions'] : []),
      ...(input.timeoutSeconds !== undefined ? [`--timeout=${input.timeoutSeconds}`] : []),
      '--json',
    ];
  }
  if (input.action === 'list') {
    return ['--json'];
  }
  return [...(input.all ? ['--all'] : [`--target=${input.target!}`]), '--json'];
}

async function execCliOverride(
  cliPath: string,
  subcommand: string,
  argv: string[],
  defaultCwd: string,
  intercomDir: string,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const nodeArgs = cliPath.endsWith('.ts')
    ? ['--import', 'tsx', cliPath, subcommand, ...argv]
    : [cliPath, subcommand, ...argv];
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawnChild(process.execPath, nodeArgs, {
      cwd: existsSync(defaultCwd) ? defaultCwd : process.cwd(),
      env: { ...env, PI_COMMS_BROKER_DIR: intercomDir },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on('data', (chunk) => {
      stderr += String(chunk);
    });
    child.on('error', rejectPromise);
    child.on('close', (code, sig) => {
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
          const codeStr = typeof errObj.code === 'string' && errObj.code ? errObj.code : 'TARGET_UNAVAILABLE';
          rejectPromise(new Error(errObj.message.startsWith(`${codeStr}:`) ? errObj.message : `${codeStr}: ${errObj.message}`));
          return;
        }
        rejectPromise(new Error((stderr || stdout || `Antigravity launcher exited with ${sig ?? code}`).trim()));
        return;
      }
      if (!parsed || typeof parsed !== 'object') {
        rejectPromise(new Error(`TARGET_UNAVAILABLE: invalid launcher JSON (${stdout.trim()})`));
        return;
      }
      resolvePromise(parsed);
    });
  });
}

async function runAgyAction(
  input: WindowManageInput,
  opts: ManageWindowsOptions,
): Promise<Record<string, unknown>> {
  const env = opts.env ?? process.env;
  const argv = buildAgyLauncherArgv(input, opts.defaultCwd);
  const overrideCli = env.PI_COMMS_AGY_CLI_OVERRIDE?.trim();
  if (overrideCli) {
    const sub = input.action === 'list' ? 'status' : input.action;
    return execCliOverride(overrideCli, sub, argv, opts.defaultCwd, opts.intercomDir, env);
  }
  const mergedEnv: NodeJS.ProcessEnv = { ...env, PI_COMMS_BROKER_DIR: opts.intercomDir };
  if (input.action === 'spawn') {
    return (await runAgySpawn(argv, opts.agyDeps, mergedEnv)).payload;
  }
  if (input.action === 'wake') {
    return (await runAgyWake(argv, opts.agyDeps, mergedEnv)).payload;
  }
  if (input.action === 'list') {
    return (await runAgyStatus(argv, mergedEnv)).payload as unknown as Record<string, unknown>;
  }
  return (await runAgyStop(argv, mergedEnv)).payload as unknown as Record<string, unknown>;
}

async function runPiAction(
  input: WindowManageInput,
  opts: ManageWindowsOptions,
): Promise<Record<string, unknown>> {
  const { runtime: _rt, askPermissions: _ap, ...piInput } = input;
  const res = await managePiPeer(piInput, {
    stateDir: opts.stateDir,
    intercomDir: opts.intercomDir,
    brokerUrl: opts.brokerUrl,
    defaultCwd: opts.defaultCwd,
    env: opts.env ?? process.env,
    agyRegistry: opts.agyRegistry,
    ...(opts.listOnlineSessions ? { listOnlineSessions: opts.listOnlineSessions } : {}),
  });
  return res as unknown as Record<string, unknown>;
}

function tagPeerRuntime(item: AgyPeerStatusItem | PiPeerStatusItem, runtime: WindowRuntime): UnifiedWindowPeerItem {
  return { ...item, runtime };
}

function decorateSingleResult(raw: Record<string, unknown>, runtime: WindowRuntime): Record<string, unknown> {
  const out: Record<string, unknown> = { ...raw, runtime };
  if (out.peer && typeof out.peer === 'object' && !Array.isArray(out.peer)) {
    out.peer = { ...(out.peer as Record<string, unknown>), runtime };
  }
  if (Array.isArray(out.stopped)) {
    out.stopped = out.stopped.map((item) =>
      item && typeof item === 'object' ? { ...(item as Record<string, unknown>), runtime } : item,
    );
  }
  if (Array.isArray(out.peers)) {
    out.peers = out.peers.map((item) =>
      item && typeof item === 'object' ? { ...(item as Record<string, unknown>), runtime } : item,
    );
  }
  return out;
}

function sortUnifiedPeers(peers: UnifiedWindowPeerItem[]): UnifiedWindowPeerItem[] {
  return [...peers].sort((a, b) => {
    const onlineRank = (a.status === 'online' ? 0 : 1) - (b.status === 'online' ? 0 : 1);
    if (onlineRank !== 0) return onlineRank;
    const managedRank = (a.managed ? 0 : 1) - (b.managed ? 0 : 1);
    if (managedRank !== 0) return managedRank;
    const namedRank = (a.name ? 0 : 1) - (b.name ? 0 : 1);
    if (namedRank !== 0) return namedRank;
    return (a.name || a.id).localeCompare(b.name || b.id) || a.id.localeCompare(b.id);
  });
}

async function listBothRuntimes(opts: ManageWindowsOptions): Promise<{
  brokerOnline: boolean;
  piPeers: UnifiedWindowPeerItem[];
  agyPeers: UnifiedWindowPeerItem[];
  allPeers: UnifiedWindowPeerItem[];
}> {
  const [piRaw, agyRaw] = await Promise.all([
    runPiAction({ action: 'list' }, opts),
    runAgyAction({ action: 'list' }, opts),
  ]);
  const piPeers = (Array.isArray(piRaw.peers) ? (piRaw.peers as PiPeerStatusItem[]) : []).map((p) =>
    tagPeerRuntime(p, 'pi'),
  );
  const agyPeers = (Array.isArray(agyRaw.peers) ? (agyRaw.peers as AgyPeerStatusItem[]) : []).map((p) =>
    tagPeerRuntime(p, 'agy'),
  );
  const byId = new Map<string, UnifiedWindowPeerItem>();
  for (const p of agyPeers) byId.set(p.id, p);
  for (const p of piPeers) {
    const existing = byId.get(p.id);
    if (!existing || (p.managed && !existing.managed)) {
      byId.set(p.id, p);
    }
  }
  return {
    brokerOnline: Boolean(piRaw.brokerOnline || agyRaw.brokerOnline),
    piPeers,
    agyPeers,
    allPeers: sortUnifiedPeers([...byId.values()]),
  };
}

export async function manageWindows(
  rawInput: Record<string, unknown>,
  opts: ManageWindowsOptions,
): Promise<Record<string, unknown>> {
  const input = validateWindowManageInput(rawInput);

  if (input.action === 'spawn') {
    const runtime: WindowRuntime = input.runtime ?? opts.defaultRuntime;
    const raw = runtime === 'pi' ? await runPiAction(input, opts) : await runAgyAction(input, opts);
    return decorateSingleResult(raw, runtime);
  }

  if (input.action === 'list') {
    if (input.runtime === 'pi') {
      const raw = await runPiAction(input, opts);
      return decorateSingleResult({ ...raw, action: 'listed' }, 'pi');
    }
    if (input.runtime === 'agy') {
      const raw = await runAgyAction(input, opts);
      return decorateSingleResult({ ...raw, action: 'listed' }, 'agy');
    }
    const { brokerOnline, allPeers } = await listBothRuntimes(opts);
    return {
      ok: true,
      action: 'listed',
      brokerOnline,
      peers: allPeers,
    };
  }

  if (input.action === 'wake') {
    if (input.runtime === 'pi') {
      return decorateSingleResult(await runPiAction(input, opts), 'pi');
    }
    if (input.runtime === 'agy') {
      return decorateSingleResult(await runAgyAction(input, opts), 'agy');
    }
    const query = input.target!.trim();
    const isUuid = UUID_RE.test(query);
    const { piPeers, agyPeers } = await listBothRuntimes(opts);
    const matchesQuery = (p: UnifiedWindowPeerItem) => (isUuid ? p.id === query : p.name === query);
    const piMatches = piPeers.filter(matchesQuery);
    const agyMatches = agyPeers.filter(matchesQuery);
    const total = [...piMatches, ...agyMatches];

    if (total.length === 0) {
      throw new Error(
        `PEER_NOT_FOUND: no saved or online Pi or Antigravity window matching "${query}". Run comms_windows({ action: "list" }) to see saved windows.`,
      );
    }
    if (total.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple windows match "${query}": ${total.map(formatCandidate).join('; ')}. Pass an exact UUID${piMatches.length > 0 && agyMatches.length > 0 ? ' or runtime ("pi" or "agy")' : ''}.`,
      );
    }
    const chosen = total[0];
    const chosenRuntime: WindowRuntime = piMatches.length > 0 ? 'pi' : 'agy';
    const resolvedInput: WindowManageInput = { ...input, target: chosen.id };
    const raw = chosenRuntime === 'pi' ? await runPiAction(resolvedInput, opts) : await runAgyAction(resolvedInput, opts);
    return decorateSingleResult(raw, chosenRuntime);
  }

  // action === 'stop'
  if (input.all) {
    if (input.runtime === 'pi') {
      return decorateSingleResult(await runPiAction(input, opts), 'pi');
    }
    if (input.runtime === 'agy') {
      return decorateSingleResult(await runAgyAction(input, opts), 'agy');
    }
    const [piSettled, agySettled] = await Promise.allSettled([
      runPiAction(input, opts),
      runAgyAction(input, opts),
    ]);
    const piStopped =
      piSettled.status === 'fulfilled' && Array.isArray(piSettled.value.stopped)
        ? piSettled.value.stopped.map((s) => ({ ...(s as Record<string, unknown>), runtime: 'pi' as const }))
        : [];
    const agyStopped =
      agySettled.status === 'fulfilled' && Array.isArray(agySettled.value.stopped)
        ? agySettled.value.stopped.map((s) => ({ ...(s as Record<string, unknown>), runtime: 'agy' as const }))
        : [];
    const errors: string[] = [];
    if (piSettled.status === 'rejected') {
      errors.push(`Pi: ${piSettled.reason instanceof Error ? piSettled.reason.message : String(piSettled.reason)}`);
    }
    if (agySettled.status === 'rejected') {
      errors.push(`Antigravity: ${agySettled.reason instanceof Error ? agySettled.reason.message : String(agySettled.reason)}`);
    }
    if (errors.length > 0) {
      const stoppedCount = piStopped.length + agyStopped.length;
      const summary = stoppedCount > 0 ? ` (stopped ${stoppedCount} other window(s))` : '';
      throw new Error(`STOP_FAILED: ${errors.join('; ')}${summary}`);
    }
    return {
      ok: true,
      action: 'stopped',
      stopped: [...piStopped, ...agyStopped],
    };
  }

  if (input.runtime === 'pi') {
    return decorateSingleResult(await runPiAction(input, opts), 'pi');
  }
  if (input.runtime === 'agy') {
    return decorateSingleResult(await runAgyAction(input, opts), 'agy');
  }

  const query = input.target!.trim();
  const isUuid = UUID_RE.test(query);
  const { piPeers, agyPeers } = await listBothRuntimes(opts);
  const matchesTarget = (p: UnifiedWindowPeerItem) =>
    isUuid ? p.id === query || p.launchId === query : p.name === query;
  const piManaged = piPeers.filter((p) => p.managed && matchesTarget(p));
  const agyManaged = agyPeers.filter((p) => p.managed && matchesTarget(p));
  const allManaged = [...piManaged, ...agyManaged];

  if (piManaged.length > 0 && agyManaged.length > 0) {
    throw new Error(
      `AMBIGUOUS_PEER: multiple managed windows match "${query}": ${allManaged.map(formatCandidate).join('; ')}. Pass an exact UUID or runtime ("pi" or "agy").`,
    );
  }
  if (piManaged.length > 0) {
    const resolvedTarget = piManaged.length === 1 ? piManaged[0].id : input.target!;
    return decorateSingleResult(await runPiAction({ ...input, target: resolvedTarget }, opts), 'pi');
  }
  if (agyManaged.length > 0) {
    const resolvedTarget = agyManaged.length === 1 ? agyManaged[0].id : input.target!;
    return decorateSingleResult(await runAgyAction({ ...input, target: resolvedTarget }, opts), 'agy');
  }

  const unmanagedOnline = [...piPeers, ...agyPeers].filter((p) => !p.managed && p.status === 'online' && matchesTarget(p));
  if (unmanagedOnline.length > 1) {
    throw new Error(
      `AMBIGUOUS_PEER: multiple unmanaged online windows match "${query}": ${unmanagedOnline.map(formatCandidate).join('; ')}.`,
    );
  }
  if (unmanagedOnline.length === 1) {
    const u = unmanagedOnline[0];
    throw new Error(
      `PEER_NOT_MANAGED: ${runtimeDisplayLabel(u.runtime)} peer "${query}" is online (${u.id}) but was not spawned by pi-comms (cannot stop an unmanaged window remotely).`,
    );
  }
  throw new Error(`PEER_NOT_FOUND: no running managed Pi or Antigravity window matching "${query}".`);
}

export function formatWindowManageResult(
  data: unknown,
  isApprovedPeer?: (id: string) => boolean,
  opts?: { host?: WindowRuntime; hasUI?: boolean; holdReason?: string | null; selfId?: string | null },
): string {
  if (!data || typeof data !== 'object') return String(data);
  const obj = data as {
    action?: string;
    runtime?: WindowRuntime;
    pluginState?: string;
    permissionMode?: string;
    autoApproved?: boolean;
    autoApproveError?: string;
    duplicateOnlineName?: boolean;
    resumedTranscript?: boolean;
    peer?: { id?: string; name?: string; runtime?: WindowRuntime; cwd?: string; status?: string; resumedTranscript?: boolean };
    peers?: Array<{ id: string; name?: string; runtime?: WindowRuntime; cwd?: string; status: string; managed: boolean }>;
    stopped?: Array<{ launchId?: string; id?: string; name?: string; runtime?: WindowRuntime; forcedKill?: boolean }>;
    brokerOnline?: boolean;
  };
  const host = opts?.host ?? 'pi';
  const hasUI = opts?.hasUI ?? true;
  const holdReason = opts?.holdReason ?? null;

  if (obj.action === 'spawned' || obj.action === 'woken' || obj.action === 'already_online') {
    const peer = obj.peer ?? {};
    const rt = peer.runtime ?? obj.runtime;
    const rtName = runtimeDisplayLabel(rt);
    const label = peer.name ? `${peer.name} (${peer.id ?? ''})` : peer.id ?? `${rtName} window`;
    const verb =
      obj.action === 'spawned'
        ? `Opened visible ${rtName} window`
        : obj.action === 'woken'
          ? `Woke visible ${rtName} window`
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
    const selfHint = opts?.selfId || '<this-session-id>';
    const peerLabel = peer.name || peer.id || `the ${rtName} peer`;

    let approvalNote: string;
    if (obj.action === 'spawned' && obj.autoApproved === true) {
      approvalNote = ' Auto-approved (remembered) — you can message or ask it directly with comms_message or comms_ask.';
    } else if (isHeld) {
      approvalNote =
        obj.action === 'spawned' && obj.autoApproveError
          ? ` Auto-approval skipped (${obj.autoApproveError}). Sending is blocked until the session recovery hold is resolved.`
          : ` Sending is blocked until the session recovery hold is resolved${holdReason ? ` (${holdReason})` : ''}.`;
    } else if (obj.action === 'spawned' && obj.autoApproveError) {
      if (approved) {
        approvalNote = ` Remembered auto-approval did not confirm (${obj.autoApproveError}); contact is currently approved, though restart persistence could not be verified.`;
      } else if (host === 'agy') {
        approvalNote = ` Auto-approval did not complete (${obj.autoApproveError}). Ask the user to run /pi-comms:comms-approve ${peer.id ?? '<uuid>'} here (or /comms approve in Pi) before sending.`;
      } else if (!hasUI) {
        approvalNote =
          rt === 'agy'
            ? ` Auto-approval did not complete (${obj.autoApproveError}). Before messaging from this headless Pi session, run /pi-comms:comms-approve ${selfHint} in the Antigravity window (${peerLabel}) — or reopen this exact Pi session interactively and run /comms approve.`
            : ` Auto-approval did not complete (${obj.autoApproveError}). Reopen this Pi session interactively or approve ${selfHint} from the child Pi window via /comms approve.`;
      } else {
        approvalNote = ` Auto-approval did not complete (${obj.autoApproveError}). You can contact it with comms_message or comms_ask (first contact will ask the user to approve).`;
      }
    } else if (approved) {
      approvalNote = ' Already approved — you can message or ask it directly with comms_message or comms_ask.';
    } else if (host === 'agy') {
      approvalNote = ` Not yet approved — ask the user to run /pi-comms:comms-approve ${peer.id ?? '<uuid>'} here (or /comms approve in Pi) before sending.`;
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

  if (obj.action === 'stopped') {
    const list = obj.stopped ?? [];
    if (list.length === 0) {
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

  if (Array.isArray(obj.peers)) {
    const scopeTitle = obj.runtime ? `${runtimeDisplayLabel(obj.runtime)} windows` : 'Windows';
    if (obj.peers.length === 0) {
      return `${scopeTitle} (broker ${obj.brokerOnline ? 'online' : 'offline'}): none online or saved.`;
    }
    const lines = obj.peers.map((p) => {
      const rt = p.runtime ?? obj.runtime;
      const badge = rt ? `[${runtimeDisplayLabel(rt)}] ` : '';
      const label = p.name ? `${p.name} (${p.id})` : p.id;
      const scope = p.managed ? 'managed' : p.status === 'online' ? 'external window' : 'saved offline';
      return `- ${badge}${label} · ${p.status} · ${scope}${p.cwd ? ` · ${p.cwd}` : ''}`;
    });
    const hasOffline = obj.peers.some((p) => p.status === 'offline');
    if (hasOffline) {
      lines.push('Tip: use comms_windows({ action: "wake", target: "<name|uuid>" }) to wake a saved offline window before asking for a live reply.');
    }
    return `${scopeTitle} (${obj.peers.length}):\n${lines.join('\n')}`;
  }

  return JSON.stringify(obj);
}
