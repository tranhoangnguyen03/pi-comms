import { spawn as spawnChild } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import type { SessionInfo } from '../../transport/types.ts';
import {
  type AgyPeerStatusItem,
  type LauncherDeps,
  queryOnlineSessions,
  runAgySpawn,
  runAgyStatus,
  runAgyStop,
  runAgyWake,
} from './launcher.ts';
import {
  classifyOwnership,
  findBrokenLinks,
  getDepthFromAncestor,
  isDescendantOf,
  isParentRevoked,
  readLineageStore,
  recordSpawnLineage,
  removeStaleInstances,
  reparentTargets,
  repairBrokenLinks,
  scanStaleInstances,
  transferDirectChildren,
  type BrokenLinkSummary,
  type LineagePermissionMode,
  type OwnershipKind,
  type StaleInstanceSummary,
} from './lineage.ts';
import { managePiPeer, type PiPeerStatusItem } from './pi-launcher.ts';
import { pathsEqual } from './paths.ts';
import type { PeerRegistry } from './store.ts';

const NonEmptyText = Type.String({ minLength: 1, pattern: '\\S' });
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export type WindowRuntime = 'pi' | 'agy';
export type WindowAuthority = 'agent' | 'global';
export type CleanupMode = 'scan' | 'close_orphans' | 'takeover_orphans' | 'prune_only';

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
          'Optional runtime ("pi" or "agy"). On spawn: defaults to the caller\'s own runtime when omitted. On list/wake/stop/takeover: omit to search across both Pi and Antigravity automatically, or specify to filter/disambiguate.',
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
          'For stop: close all live managed windows owned by this chat (or all globally when run from CLI without a caller).',
      }),
    ),
    orphans: Type.Optional(
      Type.Boolean({
        description:
          'For stop: close live managed windows whose original owner is confirmed offline/dead (requires broker liveness).',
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
        description: 'For spawn: always open a fresh window even if a same-named descendant is already online in this workspace.',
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
  host?: 'orca' | 'cli' | 'pi';
  wakeable?: boolean;
  orcaSessionId?: string;
  launchId?: string;
  piPid?: number;
  agyPid?: number;
  resumedTranscript?: boolean;
  updatedAt?: string;
  parentId?: string | null;
  ownerId?: string | null;
  ownerName?: string | null;
  ownership?: OwnershipKind;
  directChild?: boolean;
  permissionMode?: LineagePermissionMode;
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
  callerId?: string | null;
  callerName?: string | null;
  authority?: WindowAuthority;
  toOwnerId?: string | null;
}

export function validateWindowManageInput(rawInput: Record<string, unknown>): WindowManageInput {
  if (rawInput.runtime !== undefined && rawInput.runtime !== 'pi' && rawInput.runtime !== 'agy') {
    throw new Error('INVALID_INPUT: runtime must be "pi" or "agy"');
  }
  validate(WindowManageInput, rawInput);
  const input = rawInput as WindowManageInput;
  if (input.action === 'wake' && !input.target && !input.targets?.length) {
    throw new Error('INVALID_INPUT: action "wake" requires "target" or "targets" (window name or exact UUID).');
  }
  if (input.action === 'stop' && !input.target && !input.all && !input.orphans) {
    throw new Error('INVALID_INPUT: action "stop" requires "target", all: true, or orphans: true.');
  }
  if (input.action === 'stop' && [Boolean(input.target), Boolean(input.all), Boolean(input.orphans)].filter(Boolean).length > 1) {
    throw new Error('INVALID_INPUT: action "stop" accepts only one of "target", all: true, or orphans: true.');
  }
  if (input.action === 'takeover' && !input.target && !input.targets?.length && !input.fromOwner) {
    throw new Error(
      'INVALID_INPUT: action "takeover" requires "target", "targets", or "fromOwner" (window or previous owner name/UUID).',
    );
  }
  return input;
}

function canonicalPath(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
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

function formatOwnerPhrase(item: UnifiedWindowPeerItem): string {
  if (item.ownership === 'mine') return 'this chat';
  if (item.ownership === 'other') {
    return item.ownerName ? `owned by ${item.ownerName}` : item.ownerId ? `owned by ${item.ownerId.slice(0, 8)}` : 'owned by another active chat';
  }
  if (item.ownership === 'orphan') {
    return item.ownerName ? `no active boss (previously ${item.ownerName})` : 'no active boss (leftover)';
  }
  return 'unassigned (opened manually)';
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
  extra?: { skipPrune?: boolean },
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
    return (await runAgyStatus(argv, mergedEnv, { skipPrune: extra?.skipPrune })).payload as unknown as Record<string, unknown>;
  }
  return (await runAgyStop(argv, mergedEnv)).payload as unknown as Record<string, unknown>;
}

async function runPiAction(
  input: WindowManageInput,
  opts: ManageWindowsOptions,
  extra?: { skipPrune?: boolean },
): Promise<Record<string, unknown>> {
  const piAction = input.action === 'spawn' || input.action === 'wake' || input.action === 'list' || input.action === 'stop'
    ? input.action
    : 'list';
  const piInput = {
    action: piAction,
    ...(input.name ? { name: input.name } : {}),
    ...(input.target ? { target: input.target } : {}),
    ...(input.all ? { all: true } : {}),
    ...(input.cwd ? { cwd: input.cwd } : {}),
    ...(input.model ? { model: input.model } : {}),
    ...(input.fresh ? { fresh: true } : {}),
    ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
  };
  const res = await managePiPeer(piInput, {
    stateDir: opts.stateDir,
    intercomDir: opts.intercomDir,
    brokerUrl: opts.brokerUrl,
    defaultCwd: opts.defaultCwd,
    env: opts.env ?? process.env,
    agyRegistry: opts.agyRegistry,
    ...(extra?.skipPrune ? { skipPrune: true } : {}),
    ...(opts.listOnlineSessions ? { listOnlineSessions: opts.listOnlineSessions } : {}),
  });
  return res as unknown as Record<string, unknown>;
}

function tagPeerRuntime(item: AgyPeerStatusItem | PiPeerStatusItem, runtime: WindowRuntime): UnifiedWindowPeerItem {
  if (runtime === 'pi') {
    return { ...item, runtime, host: 'pi', wakeable: true };
  }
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

async function listBothRuntimes(
  opts: ManageWindowsOptions,
  extra?: { skipPrune?: boolean },
): Promise<{
  brokerOnline: boolean;
  piPeers: UnifiedWindowPeerItem[];
  agyPeers: UnifiedWindowPeerItem[];
  allPeers: UnifiedWindowPeerItem[];
  onlineIds: Set<string>;
  namesById: Map<string, string>;
}> {
  const [piRaw, agyRaw, brokerSessions] = await Promise.all([
    runPiAction({ action: 'list' }, opts, extra),
    runAgyAction({ action: 'list' }, opts, extra),
    opts.listOnlineSessions
      ? opts.listOnlineSessions().catch(() => [] as SessionInfo[])
      : queryOnlineSessions(opts.brokerUrl, opts.env ?? process.env, { startBrokerIfMissing: false })
          .then((r) => r.sessions)
          .catch(() => [] as SessionInfo[]),
  ]);
  const store = readLineageStore(opts.stateDir);

  const rawPi = (Array.isArray(piRaw.peers) ? (piRaw.peers as PiPeerStatusItem[]) : []).map((p) =>
    tagPeerRuntime(p, 'pi'),
  );
  const rawAgy = (Array.isArray(agyRaw.peers) ? (agyRaw.peers as AgyPeerStatusItem[]) : []).map((p) =>
    tagPeerRuntime(p, 'agy'),
  );

  const onlineIds = new Set<string>();
  const namesById = new Map<string, string>();
  if (opts.callerId) {
    onlineIds.add(opts.callerId);
    if (opts.callerName) namesById.set(opts.callerId, opts.callerName);
  }
  for (const node of Object.values(store.nodes)) {
    if (node.name) namesById.set(node.sessionId, node.name);
  }
  for (const s of brokerSessions) {
    onlineIds.add(s.id);
    if (s.name && s.name !== s.id) namesById.set(s.id, s.name);
  }
  for (const p of [...rawAgy, ...rawPi]) {
    if (p.status === 'online') onlineIds.add(p.id);
    if (p.name && p.name !== p.id) namesById.set(p.id, p.name);
  }

  const enrich = (p: UnifiedWindowPeerItem): UnifiedWindowPeerItem => {
    const info = classifyOwnership(store, p.id, {
      onlineIds,
      callerId: opts.callerId,
      managed: p.managed,
      namesById,
    });
    return {
      ...p,
      parentId: info.parentId,
      ownerId: info.ownerId,
      ownerName: info.ownerName,
      ownership: info.ownership,
      directChild: info.directChild,
      ...(info.permissionMode ? { permissionMode: info.permissionMode } : {}),
    };
  };

  const piPeers = rawPi.map(enrich);
  const agyPeers = rawAgy.map(enrich);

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
    onlineIds,
    namesById,
  };
}

function isAgentScoped(opts: ManageWindowsOptions): boolean {
  return opts.authority === 'agent' && Boolean(opts.callerId && UUID_RE.test(opts.callerId));
}

function resolvePeerQuery(
  peers: UnifiedWindowPeerItem[],
  query: string,
  runtimeFilter?: WindowRuntime,
): UnifiedWindowPeerItem[] {
  const q = query.trim();
  const isUuid = UUID_RE.test(q);
  const scoped = runtimeFilter ? peers.filter((p) => p.runtime === runtimeFilter) : peers;
  return scoped.filter((p) => (isUuid ? p.id === q || p.launchId === q : p.name === q));
}

async function stopResolvedList(
  targets: UnifiedWindowPeerItem[],
  opts: ManageWindowsOptions,
): Promise<{ stopped: Array<Record<string, unknown>>; errors: string[] }> {
  const stopped: Array<Record<string, unknown>> = [];
  const errors: string[] = [];
  for (const item of targets) {
    try {
      const raw =
        item.runtime === 'pi'
          ? await runPiAction({ action: 'stop', target: item.id }, opts)
          : await runAgyAction({ action: 'stop', target: item.id }, opts);
      if (Array.isArray(raw.stopped)) {
        for (const s of raw.stopped) {
          stopped.push({
            ...(s && typeof s === 'object' ? (s as Record<string, unknown>) : {}),
            runtime: item.runtime,
          });
        }
      }
    } catch (err) {
      errors.push(`${item.name || item.id} [${runtimeDisplayLabel(item.runtime)}]: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return { stopped, errors };
}

export async function manageWindows(
  rawInput: Record<string, unknown>,
  opts: ManageWindowsOptions,
): Promise<Record<string, unknown>> {
  const input = validateWindowManageInput(rawInput);
  const agentScoped = isAgentScoped(opts);
  const callerId = opts.callerId?.trim() || null;

  if (input.action === 'spawn') {
    const runtime: WindowRuntime = input.runtime ?? opts.defaultRuntime;
    let effectiveInput: WindowManageInput = input;

    // Prevent cross-squad same-name reuse: when an agent spawns without fresh:true, only reuse an
    // existing online peer in the SAME workspace if it already belongs to this caller's lineage.
    if (agentScoped && callerId && !input.fresh && input.name) {
      const { allPeers } = await listBothRuntimes(opts);
      const canonicalTargetCwd = canonicalPath(input.cwd ?? opts.defaultCwd);
      const sameNameOnline = allPeers.filter(
        (p) =>
          p.runtime === runtime &&
          p.status === 'online' &&
          p.name === input.name &&
          Boolean(p.cwd) &&
          pathsEqual(canonicalPath(p.cwd!), canonicalTargetCwd),
      );
      const ownedMatches = sameNameOnline.filter((p) => p.ownership === 'mine');
      if (ownedMatches.length === 1) {
        return decorateSingleResult(
          {
            ok: true,
            action: 'already_online',
            peer: ownedMatches[0],
          },
          runtime,
        );
      }
      if (ownedMatches.length === 0 && sameNameOnline.length > 0) {
        effectiveInput = { ...input, fresh: true };
      }
    }

    const raw = runtime === 'pi' ? await runPiAction(effectiveInput, opts) : await runAgyAction(effectiveInput, opts);
    const decorated = decorateSingleResult(raw, runtime);

    if (decorated.action === 'spawned' && decorated.peer && typeof decorated.peer === 'object') {
      const peer = decorated.peer as { id?: unknown; name?: unknown; cwd?: unknown };
      if (typeof peer.id === 'string' && UUID_RE.test(peer.id)) {
        const permMode: LineagePermissionMode | undefined =
          runtime === 'agy'
            ? decorated.permissionMode === 'ask' || input.askPermissions
              ? 'ask'
              : 'autonomous'
            : undefined;
        const preSpawnStore = readLineageStore(opts.stateDir);
        const siblingIds = callerId
          ? Object.values(preSpawnStore.nodes)
              .filter((n) => n.parentId === callerId && n.sessionId !== peer.id && UUID_RE.test(n.sessionId))
              .map((n) => n.sessionId)
          : [];
        await recordSpawnLineage(opts.stateDir, {
          sessionId: peer.id,
          parentId: callerId,
          parentName: opts.callerName,
          parentRuntime: opts.defaultRuntime,
          runtime,
          name: typeof peer.name === 'string' ? peer.name : input.name,
          cwd: typeof peer.cwd === 'string' ? peer.cwd : input.cwd ?? opts.defaultCwd,
          ...(permMode ? { permissionMode: permMode } : {}),
        });
        decorated.peer = {
          ...(decorated.peer as Record<string, unknown>),
          ...(callerId ? { parentId: callerId, ownerId: callerId, ownership: 'mine', directChild: true } : {}),
          ...(permMode ? { permissionMode: permMode } : {}),
        };
        if (siblingIds.length > 0) {
          decorated.siblingIds = siblingIds;
        }
      }
    }
    return decorated;
  }

  if (input.action === 'list') {
    // Silently auto-prune confirmed-dead launch debris without touching durable saved offline windows.
    const staleBeforeList = scanStaleInstances(opts.stateDir);
    if (staleBeforeList.length > 0) {
      removeStaleInstances(staleBeforeList);
    }
    await repairBrokenLinks(opts.stateDir).catch(() => undefined);
    const { brokerOnline, allPeers } = await listBothRuntimes(opts);
    const effectiveScope: 'mine' | 'all' = input.scope ?? (agentScoped ? 'mine' : 'all');

    let peers = input.runtime ? allPeers.filter((p) => p.runtime === input.runtime) : allPeers;
    if (effectiveScope === 'mine' && callerId) {
      peers = peers.filter((p) => p.ownership === 'mine');
    }

    const orphanedLiveCount = brokerOnline
      ? allPeers.filter((p) => p.managed && p.status === 'online' && p.ownership === 'orphan').length
      : 0;
    return {
      ok: true,
      action: 'listed',
      ...(input.runtime ? { runtime: input.runtime } : {}),
      scope: effectiveScope,
      brokerOnline,
      peers,
      leftoverSummary: {
        orphanedLiveCount,
        staleDeadCount: 0,
        brokenLinkCount: 0,
      },
    };
  }

  if (input.action === 'wake') {
    const rawQueries = (
      input.targets && input.targets.length > 0
        ? input.targets
        : (input.target ?? '').split(',')
    )
      .map((s) => s.trim())
      .filter(Boolean);
    if (rawQueries.length === 0) {
      throw new Error('INVALID_INPUT: action "wake" requires at least one window name or UUID.');
    }

    const { allPeers } = await listBothRuntimes(opts);
    const wakeOne = async (query: string) => {
      const allMatches = resolvePeerQuery(allPeers, query, input.runtime);
      const ownedMatches = callerId ? allMatches.filter((p) => p.ownership === 'mine') : [];
      const candidates = ownedMatches.length > 0 ? ownedMatches : allMatches;
      if (candidates.length === 0) {
        throw new Error(
          `PEER_NOT_FOUND: no saved or online ${input.runtime ? runtimeDisplayLabel(input.runtime) : 'Pi or Antigravity'} window matching "${query}". Run comms_windows({ action: "list", scope: "all" }) to inspect all windows.`,
        );
      }
      if (candidates.length > 1) {
        const ordered = [...candidates].sort((a, b) => (a.runtime === 'pi' ? 0 : 1) - (b.runtime === 'pi' ? 0 : 1));
        throw new Error(
          `AMBIGUOUS_PEER: multiple windows match "${query}": ${ordered.map(formatCandidate).join('; ')}. Pass an exact UUID or runtime ("pi" or "agy").`,
        );
      }
      const chosen = candidates[0]!;
      const store = readLineageStore(opts.stateDir);
      const savedPermMode = store.nodes[chosen.id]?.permissionMode;
      const resolvedInput: WindowManageInput = {
        ...input,
        target: chosen.id,
        targets: undefined,
        ...(chosen.runtime === 'agy' && input.askPermissions === undefined && savedPermMode === 'ask'
          ? { askPermissions: true }
          : {}),
      };
      const raw =
        chosen.runtime === 'pi'
          ? await runPiAction(resolvedInput, opts)
          : await runAgyAction(resolvedInput, opts);
      const decorated = decorateSingleResult(raw, chosen.runtime);
      // Only reparent when actually waking an offline window that is NOT owned by another active chat.
      // Never steal ownership of a live chat's active worker or an already-online window via wake.
      if (decorated.action === 'woken' && callerId && chosen.id !== callerId && chosen.ownership !== 'other') {
        await reparentTargets(
          opts.stateDir,
          [{ sessionId: chosen.id, runtime: chosen.runtime, name: chosen.name, cwd: chosen.cwd }],
          callerId,
          {
            newParentName: opts.callerName,
            newParentRuntime: opts.defaultRuntime,
          },
        ).catch(() => undefined);
      }
      if (decorated.action === 'woken' && callerId && chosen.ownership !== 'other' && !isParentRevoked(store, callerId, chosen.id)) {
        decorated.autoApproveOnWake = true;
      }
      return decorated;
    };

    if (rawQueries.length === 1 && !input.targets) {
      return wakeOne(rawQueries[0]!);
    }

    const woken: Array<Record<string, unknown>> = [];
    const errors: string[] = [];
    for (const q of rawQueries) {
      try {
        woken.push(await wakeOne(q));
      } catch (err) {
        errors.push(`${q}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (woken.length === 0 && errors.length > 0) {
      throw new Error(errors.join('; '));
    }
    return {
      ok: errors.length === 0,
      action: 'woken_batch',
      woken,
      ...(errors.length > 0 ? { errors } : {}),
    };
  }

  if (input.action === 'stop') {
    const { brokerOnline, allPeers } = await listBothRuntimes(opts);
    const store = readLineageStore(opts.stateDir);

    if (input.orphans) {
      if (!brokerOnline) {
        throw new Error('BROKER_UNAVAILABLE: cannot confirm orphaned window owners while broker is offline.');
      }
      const orphanLive = allPeers.filter(
        (p) =>
          p.managed &&
          p.status === 'online' &&
          p.ownership === 'orphan' &&
          (!input.runtime || p.runtime === input.runtime),
      );
      const { stopped, errors } = await stopResolvedList(orphanLive, opts);
      if (errors.length > 0) {
        throw new Error(`STOP_FAILED: ${errors.join('; ')}`);
      }
      return {
        ok: true,
        action: 'stopped',
        ...(input.runtime ? { runtime: input.runtime } : {}),
        scope: 'orphans',
        stopped,
      };
    }

    if (input.all) {
      if (agentScoped && callerId) {
        const ownedLive = allPeers
          .filter(
            (p) =>
              p.managed &&
              p.ownership === 'mine' &&
              (!input.runtime || p.runtime === input.runtime),
          )
          .sort((a, b) => getDepthFromAncestor(store, b.id, callerId) - getDepthFromAncestor(store, a.id, callerId));
        const { stopped, errors } = await stopResolvedList(ownedLive, opts);
        if (errors.length > 0) {
          throw new Error(`STOP_FAILED: ${errors.join('; ')}`);
        }
        return {
          ok: true,
          action: 'stopped',
          ...(input.runtime ? { runtime: input.runtime } : {}),
          scope: 'mine',
          stopped,
        };
      }

      // Global stop --all (human surfaces)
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
        scope: 'global',
        stopped: [...piStopped, ...agyStopped],
      };
    }

    // Targeted stop
    const query = input.target!.trim();
    const allMatches = resolvePeerQuery(allPeers, query, input.runtime);
    const managedMatches = allMatches.filter((p) => p.managed);

    let candidates = managedMatches;
    if (agentScoped && callerId) {
      const ownedManaged = managedMatches.filter((p) => p.ownership === 'mine');
      if (ownedManaged.length === 0 && managedMatches.length > 0) {
        const first = managedMatches[0];
        throw new Error(
          `NOT_IN_LINEAGE: "${first.name || first.id}" (${runtimeDisplayLabel(first.runtime)}) is ${formatOwnerPhrase(first)} and cannot be closed by this chat. Ask the user to take it over first or run cleanup.`,
        );
      }
      candidates = ownedManaged;
    }

    if (candidates.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple managed windows match "${query}": ${candidates.map(formatCandidate).join('; ')}. Pass an exact UUID or runtime ("pi" or "agy").`,
      );
    }
    if (candidates.length === 1) {
      const chosen = candidates[0];
      const raw =
        chosen.runtime === 'pi'
          ? await runPiAction({ action: 'stop', target: chosen.id }, opts)
          : await runAgyAction({ action: 'stop', target: chosen.id }, opts);
      return decorateSingleResult(raw, chosen.runtime);
    }

    const unmanagedOnline = allMatches.filter((p) => !p.managed && p.status === 'online');
    if (unmanagedOnline.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple unmanaged online windows match "${query}": ${unmanagedOnline.map(formatCandidate).join('; ')}.`,
      );
    }
    if (unmanagedOnline.length === 1) {
      const u = unmanagedOnline[0];
      throw new Error(
        `PEER_NOT_MANAGED: ${runtimeDisplayLabel(u.runtime)} peer "${query}" is online (${u.id}) but was not opened by pi-comms (cannot stop an unmanaged window remotely).`,
      );
    }
    throw new Error(`PEER_NOT_FOUND: no running managed ${input.runtime ? runtimeDisplayLabel(input.runtime) : 'Pi or Antigravity'} window matching "${query}".`);
  }

  if (input.action === 'takeover') {
    const newOwnerId = agentScoped ? callerId : (opts.toOwnerId?.trim() || callerId);
    if (!newOwnerId || !UUID_RE.test(newOwnerId)) {
      throw new Error('INVALID_INPUT: takeover requires an active destination session ID (run inside a connected chat or pass --to <uuid>).');
    }

    const { allPeers, namesById } = await listBothRuntimes(opts);
    const store = readLineageStore(opts.stateDir);
    const selectedById = new Map<string, UnifiedWindowPeerItem>();

    if (input.fromOwner) {
      const q = input.fromOwner.trim();
      const matchingOwnerIds = new Set<string>();
      if (UUID_RE.test(q)) {
        matchingOwnerIds.add(q);
      } else {
        for (const [id, n] of namesById.entries()) {
          if (n === q) matchingOwnerIds.add(id);
        }
        for (const node of Object.values(store.nodes)) {
          if (node.name === q) matchingOwnerIds.add(node.sessionId);
        }
      }
      if (matchingOwnerIds.size === 0) {
        throw new Error(`PEER_NOT_FOUND: no owner matching "${q}".`);
      }
      if (matchingOwnerIds.size > 1) {
        throw new Error(`AMBIGUOUS_PEER: multiple owners match "${q}": ${[...matchingOwnerIds].join(', ')}. Pass an exact UUID.`);
      }
      const ownerId = [...matchingOwnerIds][0];
      for (const p of allPeers) {
        if (p.parentId === ownerId && p.id !== newOwnerId && (!input.runtime || p.runtime === input.runtime)) {
          selectedById.set(p.id, p);
        }
      }
      for (const node of Object.values(store.nodes)) {
        if (node.parentId === ownerId && node.sessionId !== newOwnerId && !selectedById.has(node.sessionId)) {
          if (!input.runtime || node.runtime === input.runtime) {
            selectedById.set(node.sessionId, {
              id: node.sessionId,
              ...(node.name ? { name: node.name } : {}),
              runtime: node.runtime ?? 'pi',
              ...(node.cwd ? { cwd: node.cwd } : {}),
              status: 'offline',
              managed: false,
              parentId: node.parentId,
              ownerId,
              ownerName: namesById.get(ownerId) ?? null,
              ownership: 'orphan',
            });
          }
        }
      }
    }

    const singleQueries = [
      ...(input.target ? [input.target] : []),
      ...(input.targets ?? []),
    ];
    for (const q of singleQueries) {
      const matches = resolvePeerQuery(allPeers, q, input.runtime).filter((p) => p.id !== newOwnerId);
      if (matches.length === 0) {
        throw new Error(`PEER_NOT_FOUND: no window matching "${q}".`);
      }
      if (matches.length > 1) {
        throw new Error(`AMBIGUOUS_PEER: multiple windows match "${q}": ${matches.map(formatCandidate).join('; ')}. Pass an exact UUID.`);
      }
      selectedById.set(matches[0].id, matches[0]);
    }

    const chosenList = [...selectedById.values()];
    if (chosenList.length === 0) {
      throw new Error('PEER_NOT_FOUND: no teammates matched the takeover request.');
    }

    const reparented = await reparentTargets(
      opts.stateDir,
      chosenList.map((p) => ({ sessionId: p.id, runtime: p.runtime, name: p.name, cwd: p.cwd })),
      newOwnerId,
      { newParentName: opts.callerName, newParentRuntime: opts.defaultRuntime },
    );
    const repById = new Map(reparented.map((r) => [r.sessionId, r]));

    const takenOver = chosenList.map((p) => {
      const rep = repById.get(p.id);
      const prevId = rep?.previousParentId ?? p.parentId ?? null;
      return {
        id: p.id,
        ...(p.name ? { name: p.name } : {}),
        runtime: p.runtime,
        status: p.status,
        previousOwnerId: prevId,
        previousOwnerName: prevId ? (namesById.get(prevId) ?? null) : null,
        revoked: Boolean(rep?.revoked),
        autoApproveEligible: p.status === 'online' && !rep?.revoked,
      };
    });

    return {
      ok: true,
      action: 'taken_over',
      newOwnerId,
      takenOver,
    };
  }

  // action === 'cleanup'
  const mode: CleanupMode = input.mode ?? 'scan';
  const staleDead: StaleInstanceSummary[] = scanStaleInstances(opts.stateDir);
  const { allPeers, namesById } = await listBothRuntimes(opts, { skipPrune: true });
  const store = readLineageStore(opts.stateDir);
  const brokenLinks: BrokenLinkSummary[] = findBrokenLinks(store);

  const orphanedLive = allPeers.filter(
    (p) =>
      p.managed &&
      p.status === 'online' &&
      p.ownership === 'orphan' &&
      (!input.runtime || p.runtime === input.runtime),
  );
  const activeProtectedCount = allPeers.filter(
    (p) => p.status === 'online' && (p.ownership === 'mine' || p.ownership === 'other' || p.ownership === 'self'),
  ).length;

  if (mode === 'scan') {
    return {
      ok: true,
      action: 'cleanup',
      mode: 'scan',
      orphanedLive: orphanedLive.map((p) => ({
        id: p.id,
        ...(p.name ? { name: p.name } : {}),
        runtime: p.runtime,
        ...(p.cwd ? { cwd: p.cwd } : {}),
        previousOwnerId: p.parentId ?? null,
        previousOwnerName: p.ownerName ?? null,
      })),
      staleDead: staleDead.map((s) => ({
        runtime: s.runtime,
        launchId: s.launchId,
        ...(s.id ? { id: s.id } : {}),
        ...(s.name ? { name: s.name } : {}),
      })),
      brokenLinks,
      activeProtectedCount,
    };
  }

  let closed: Array<Record<string, unknown>> = [];
  let takenOver: Array<{
    id: string;
    name?: string;
    runtime: WindowRuntime;
    status: string;
    previousOwnerId: string | null;
    previousOwnerName: string | null;
    revoked: boolean;
    autoApproveEligible: boolean;
  }> = [];
  let errors: string[] = [];

  if (mode === 'close_orphans') {
    const res = await stopResolvedList(orphanedLive, opts);
    closed = res.stopped;
    errors = res.errors;
  } else if (mode === 'takeover_orphans') {
    const newOwnerId = agentScoped ? callerId : (opts.toOwnerId?.trim() || callerId);
    if (!newOwnerId || !UUID_RE.test(newOwnerId)) {
      throw new Error('INVALID_INPUT: cleanup mode "takeover_orphans" requires an active destination session ID.');
    }
    const reparented = await reparentTargets(
      opts.stateDir,
      orphanedLive.map((p) => ({ sessionId: p.id, runtime: p.runtime, name: p.name, cwd: p.cwd })),
      newOwnerId,
      { newParentName: opts.callerName, newParentRuntime: opts.defaultRuntime },
    );
    const repById = new Map(reparented.map((r) => [r.sessionId, r]));
    takenOver = orphanedLive.map((p) => {
      const rep = repById.get(p.id);
      const prevId = rep?.previousParentId ?? p.parentId ?? null;
      return {
        id: p.id,
        ...(p.name ? { name: p.name } : {}),
        runtime: p.runtime,
        status: p.status,
        previousOwnerId: prevId,
        previousOwnerName: prevId ? (namesById.get(prevId) ?? null) : null,
        revoked: Boolean(rep?.revoked),
        autoApproveEligible: p.status === 'online' && !rep?.revoked,
      };
    });
  }

  const prunedCount = removeStaleInstances(staleDead);
  const repaired = await repairBrokenLinks(opts.stateDir);

  if (errors.length > 0) {
    throw new Error(`CLEANUP_PARTIAL: ${errors.join('; ')}`);
  }

  return {
    ok: true,
    action: 'cleanup',
    mode,
    closed,
    takenOver,
    prunedCount,
    repairedCount: repaired.length,
    activeProtectedCount,
  };
}

export async function transferLineageOnSessionSwitch(
  stateDir: string,
  oldParentId: string,
  newParentId: string,
  opts?: { newParentName?: string | null; newParentRuntime?: WindowRuntime },
) {
  return transferDirectChildren(stateDir, oldParentId, newParentId, opts);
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
    host?: 'orca' | 'cli' | 'pi';
    scope?: 'mine' | 'all' | 'global';
    mode?: CleanupMode;
    pluginState?: string;
    permissionMode?: string;
    autoApproved?: boolean;
    autoApproveError?: string;
    duplicateOnlineName?: boolean;
    resumedTranscript?: boolean;
    peer?: { id?: string; name?: string; runtime?: WindowRuntime; cwd?: string; status?: string; resumedTranscript?: boolean };
    peers?: Array<UnifiedWindowPeerItem>;
    stopped?: Array<{ launchId?: string; id?: string; name?: string; runtime?: WindowRuntime; forcedKill?: boolean }>;
    takenOver?: Array<{ id: string; name?: string; runtime?: WindowRuntime; autoApproved?: boolean; revoked?: boolean; previousOwnerName?: string | null }>;
    orphanedLive?: Array<{ id: string; name?: string; runtime?: WindowRuntime; previousOwnerName?: string | null }>;
    staleDead?: Array<{ launchId: string; name?: string; runtime?: WindowRuntime }>;
    brokenLinks?: Array<{ sessionId: string; name?: string; reason: string }>;
    closed?: Array<{ id?: string; name?: string; runtime?: WindowRuntime }>;
    prunedCount?: number;
    repairedCount?: number;
    activeProtectedCount?: number;
    leftoverSummary?: { orphanedLiveCount?: number; staleDeadCount?: number; brokenLinkCount?: number };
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
    const isOrca = obj.host === 'orca' || (peer as { host?: string }).host === 'orca';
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
      if (stale.length > 0) {
        lines.push(`• ${stale.length} crashed/dead window tracking record(s)`);
      }
      if (broken.length > 0) {
        lines.push(`• ${broken.length} broken ownership link(s)`);
      }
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
      const statusText = p.status === 'offline' && p.host === 'orca' ? 'offline' : p.status;
      const scope =
        p.host === 'orca'
          ? p.status === 'offline'
            ? p.wakeable !== false
              ? 'Orca chat · wakeable in Orca'
              : 'Orca chat'
            : 'Orca chat'
          : p.managed
            ? 'managed'
            : p.status === 'online'
              ? 'external window'
              : p.wakeable === false
                ? 'offline (not wakeable)'
                : 'saved offline';
      const ownerTag = p.ownership ? ` · ${formatOwnerPhrase(p)}` : '';
      return `- ${badge}${label} · ${statusText} · ${scope}${ownerTag}${p.cwd ? ` · ${p.cwd}` : ''}`;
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
