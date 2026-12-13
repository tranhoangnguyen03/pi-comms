import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import { getAgentDirPath } from '../../transport/broker/paths.ts';
import { IntercomClient } from '../../transport/broker/client.ts';
import { connect } from '../../transport/start.ts';
import type { SessionInfo } from '../../transport/types.ts';
import {
  buildProbeRegistration,
  hasPathSeparator,
  inspectProcess,
  isControlProbeSession,
  isExecutableFile,
  isPidAlive,
  openScriptInVisibleTerminal,
  queryOnlineSessions,
  readJsonSafe,
  resolveExecutableOnPath,
  resolveNodeExecutable,
  tryReclaimStaleLock,
  tryWithLaunchLockSync,
  withLaunchLock,
  type PidCheckState,
} from './launcher.ts';
import { cleanSubprocessEnv, deleteEnvKeys, getEnvValue } from './ls.ts';
import {
  ensurePrivateDir,
  formatWinCmdCommandLine,
  getHomeDir,
  isDirectChildOfRealDir,
  isRegularFileNoSymlink,
  pathsEqual,
  psSingleQuote,
  shellSingleQuote,
} from './paths.ts';
import { PeerRegistry, writeAtomicPrivateJson } from './store.ts';

const NonEmptyText = Type.String({ minLength: 1, pattern: '\\S' });

export const PiManageInput = Type.Object(
  {
    action: Type.Union(
      [Type.Literal('spawn'), Type.Literal('wake'), Type.Literal('list'), Type.Literal('stop')],
      {
        description:
          'Lifecycle action: spawn opens a clean new visible terminal window running Pi in the target workspace (or returns already_online if a Pi peer with that name is already open in that workspace), wake reopens an offline saved Pi peer in its saved workspace, list shows online/offline Pi peers, stop closes live managed Pi window(s).',
      },
    ),
    name: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Friendly peer name for spawn (auto-generates pi-1, pi-2, ... if omitted).',
      }),
    ),
    target: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Saved Pi peer name or exact session UUID for wake or stop.',
      }),
    ),
    all: Type.Optional(
      Type.Boolean({
        description: 'For stop: stop all currently managed Pi peer windows.',
      }),
    ),
    cwd: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description:
          'Workspace folder for spawn (defaults to this Antigravity session workspace). Omit on wake (wake always resumes the saved workspace).',
      }),
    ),
    model: Type.Optional(
      Type.String({
        ...NonEmptyText,
        description: 'Optional Pi model pattern override for spawn or wake.',
      }),
    ),
    fresh: Type.Optional(
      Type.Boolean({
        description: 'For spawn: open a brand-new Pi session even if a Pi peer with that name is already online in this workspace.',
      }),
    ),
    timeoutSeconds: Type.Optional(
      Type.Number({
        minimum: 5,
        maximum: 180,
        description: 'Seconds to wait for the spawned or woken Pi session to join pi-comms (default 30).',
      }),
    ),
  },
  { additionalProperties: false },
);

export type PiManageInput = Static<typeof PiManageInput>;

export interface ManagedPiPeerRecord {
  sessionId: string;
  name?: string;
  cwd: string;
  model?: string;
  transcriptPath?: string;
  transcriptState?: 'present' | 'empty_at_stop';
  updatedAt: string;
}

export interface ManagedPiInstanceRecord {
  launchId: string;
  sessionId: string;
  name?: string;
  cwd: string;
  shellPid?: number;
  shellStartMarker?: string;
  piPid?: number;
  piStartMarker?: string;
  launcherScriptPath?: string;
  pidFilePath?: string;
  terminal?: string;
  startedAt: string;
  updatedAt?: string;
}

export interface PiPeerStatusItem {
  id: string;
  name?: string;
  cwd?: string;
  status: 'online' | 'offline';
  managed: boolean;
  resumedTranscript?: boolean;
  launchId?: string;
  piPid?: number;
  updatedAt?: string;
}

export interface ManagePiPeerOptions {
  stateDir: string;
  intercomDir: string;
  brokerUrl: URL;
  defaultCwd: string;
  env?: NodeJS.ProcessEnv;
  agyRegistry?: PeerRegistry;
  listOnlineSessions?: () => Promise<SessionInfo[]>;
  skipPrune?: boolean;
}

const DEFAULT_PI_WAIT_TIMEOUT_MS = 30_000;
const NEW_INSTANCE_GRACE_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function connectBrokerProbe(
  probeId: string,
  intercomDir: string,
  defaultCwd: string,
  brokerUrl: URL,
  env: NodeJS.ProcessEnv = process.env,
): Promise<IntercomClient> {
  const client = new IntercomClient();
  await connect(probeId, buildProbeRegistration(defaultCwd), client, brokerUrl, {
    ...env,
    PI_COMMS_BROKER_DIR: intercomDir,
  });
  return client;
}

export function validatePiManageInput(input: Record<string, unknown>): PiManageInput {
  validate(PiManageInput, input);
  const typed = input as PiManageInput;
  if (typed.action === 'wake' && !typed.target) {
    throw new Error('INVALID_INPUT: action "wake" requires "target" (Pi peer name or session UUID).');
  }
  if (typed.action === 'stop' && !typed.target && !typed.all) {
    throw new Error('INVALID_INPUT: action "stop" requires "target" or all: true.');
  }
  if (typed.action === 'stop' && typed.target && typed.all) {
    throw new Error('INVALID_INPUT: action "stop" accepts either "target" or all: true, not both.');
  }
  return typed;
}

/**
 * Verifies the configured, PATH-resolved, or standard-location `pi` executable exists before opening a terminal window.
 */
export function verifyPiBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PI_COMMS_PI_BIN?.trim();
  if (explicit) {
    if (hasPathSeparator(explicit)) {
      if (!isExecutableFile(explicit)) {
        throw new Error(`PI_NOT_INSTALLED: configured PI_COMMS_PI_BIN "${explicit}" was not found or is not executable.`);
      }
      return resolve(explicit);
    }
    const foundExplicit = resolveExecutableOnPath(explicit, env);
    if (!foundExplicit) {
      throw new Error(`PI_NOT_INSTALLED: configured PI_COMMS_PI_BIN "${explicit}" was not found on PATH.`);
    }
    return foundExplicit;
  }

  const onPath = resolveExecutableOnPath('pi', env);
  if (onPath) return onPath;

  const home = getHomeDir(env);
  const candidates =
    process.platform === 'win32'
      ? [
          join(env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'npm', 'pi.cmd'),
          join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'Volta', 'bin', 'pi.cmd'),
          join(home, '.local', 'bin', 'pi.cmd'),
          join(home, '.local', 'bin', 'pi.exe'),
          join(home, 'scoop', 'shims', 'pi.cmd'),
        ]
      : [
          join(home, '.local/bin/pi'),
          join(home, '.pi/agent/bin/pi'),
          join(home, '.volta/bin/pi'),
          join(home, '.local/share/mise/shims/pi'),
          '/opt/homebrew/bin/pi',
          '/usr/local/bin/pi',
          '/usr/bin/pi',
        ];
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }

  throw new Error(
    'PI_NOT_INSTALLED: Pi CLI ("pi") was not found. Install Pi and ensure "pi install npm:pi-comms" is installed before spawning Pi peers.',
  );
}

function validateWorkspaceCwd(rawCwd: string): string {
  const resolved = resolve(rawCwd);
  let st;
  try {
    st = statSync(resolved);
  } catch {
    throw new Error(`INVALID_CWD: workspace directory does not exist: ${resolved}`);
  }
  if (!st.isDirectory()) {
    throw new Error(`INVALID_CWD: workspace path is not a directory: ${resolved}`);
  }
  return resolved;
}

function realpathOrResolve(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function encodePiSessionDirName(cwd: string): string {
  return `--${cwd.replace(/^[/\\]/, '').replace(/[/\\:]/g, '-')}--`;
}

function expandTildePath(targetPath: string, home: string): string {
  const trimmed = targetPath.trim();
  if (trimmed === '~') return home;
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return join(home, trimmed.slice(2));
  }
  return trimmed;
}

function readPiSessionHeaderId(filePath: string): string | null {
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const bytesRead = readSync(fd, buf, 0, buf.length, 0);
      if (bytesRead <= 0) return null;
      const chunk = buf.subarray(0, bytesRead).toString('utf8');
      const firstLine = chunk.split(/\r?\n/, 1)[0]?.trim();
      if (!firstLine) return null;
      const header = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
      return header?.type === 'session' && typeof header.id === 'string' ? header.id : null;
    } finally {
      closeSync(fd);
    }
  } catch {
    return null;
  }
}

function findPiSessionFile(
  sessionId: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  preferredPath?: string,
): string | null {
  if (preferredPath && existsSync(preferredPath) && readPiSessionHeaderId(preferredPath) === sessionId) {
    return preferredPath;
  }

  const home = getHomeDir(env);
  const agentDir = getAgentDirPath(env);
  const candidateDirs: string[] = [];
  const customDir = env.PI_CODING_AGENT_SESSION_DIR?.trim();
  if (customDir) {
    candidateDirs.push(resolve(cwd, expandTildePath(customDir, home)));
  } else {
    const projectSettings = readJsonSafe<{ sessionDir?: unknown }>(join(resolve(cwd), '.pi', 'settings.json'));
    if (typeof projectSettings?.sessionDir === 'string' && projectSettings.sessionDir.trim()) {
      candidateDirs.push(resolve(cwd, expandTildePath(projectSettings.sessionDir, home)));
    }
    const globalSettings = readJsonSafe<{ sessionDir?: unknown }>(join(agentDir, 'settings.json'));
    if (typeof globalSettings?.sessionDir === 'string' && globalSettings.sessionDir.trim()) {
      candidateDirs.push(resolve(cwd, expandTildePath(globalSettings.sessionDir, home)));
    }
    const cwds = [...new Set([resolve(cwd), realpathOrResolve(cwd)])];
    for (const c of cwds) {
      candidateDirs.push(join(agentDir, 'sessions', encodePiSessionDirName(c)));
    }
  }

  for (const dir of candidateDirs) {
    if (!existsSync(dir)) continue;
    let files: string[] = [];
    try {
      files = readdirSync(dir).filter((f) => f.endsWith('.jsonl'));
    } catch {
      continue;
    }
    const prioritized = files.sort((a, b) => {
      const aMatch = a.includes(sessionId) ? 0 : 1;
      const bMatch = b.includes(sessionId) ? 0 : 1;
      if (aMatch !== bMatch) return aMatch - bMatch;
      return b.localeCompare(a);
    });
    for (const file of prioritized) {
      const fullPath = join(dir, file);
      if (readPiSessionHeaderId(fullPath) === sessionId) {
        return fullPath;
      }
    }
  }
  return null;
}

function isSafeLaunchId(launchId: string): boolean {
  return Boolean(launchId) && !/[\\/]/.test(launchId) && launchId !== '.' && launchId !== '..' && !launchId.includes('..');
}

function getPiInstanceFilePath(stateDir: string, launchId: string): string {
  return join(stateDir, 'pi-instances', `${launchId}.json`);
}

function writeManagedPiPeer(stateDir: string, peer: ManagedPiPeerRecord): void {
  const dir = ensurePrivateDir(join(stateDir, 'pi-peers'));
  writeAtomicPrivateJson(join(dir, `${peer.sessionId}.json`), peer);
}

function readManagedPiPeers(stateDir: string): ManagedPiPeerRecord[] {
  const dir = join(stateDir, 'pi-peers');
  if (!existsSync(dir)) return [];
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const peers: ManagedPiPeerRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const parsed = readJsonSafe<Partial<ManagedPiPeerRecord>>(join(dir, file));
    if (
      parsed &&
      typeof parsed.sessionId === 'string' &&
      UUID_RE.test(parsed.sessionId) &&
      typeof parsed.cwd === 'string' &&
      typeof parsed.updatedAt === 'string'
    ) {
      peers.push(parsed as ManagedPiPeerRecord);
    }
  }
  return peers.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
}

function safeUnlinkUnderDir(rootDir: string, targetPath: string | undefined): void {
  if (!targetPath) return;
  if (!isDirectChildOfRealDir(rootDir, targetPath)) return;
  rmSync(resolve(targetPath), { force: true });
}

function isValidPiInstanceFilePath(stateDir: string, instanceFile: string): boolean {
  const instancesRoot = join(stateDir, 'pi-instances');
  if (!isDirectChildOfRealDir(instancesRoot, instanceFile)) return false;
  const base = basename(resolve(instanceFile));
  if (!base.endsWith('.json') || base.includes('.tmp.')) return false;
  return isSafeLaunchId(base.slice(0, -'.json'.length));
}

async function updatePiInstanceFileLocked(
  stateDir: string,
  instanceFile: string,
  updater: (current: ManagedPiInstanceRecord) => ManagedPiInstanceRecord | null,
  timeoutMs = 5_000,
): Promise<ManagedPiInstanceRecord | null> {
  if (!isValidPiInstanceFilePath(stateDir, instanceFile)) return null;
  const resolvedInstanceFile = resolve(instanceFile);
  return withLaunchLock(
    `${resolvedInstanceFile}.lock`,
    async () => {
      if (!isValidPiInstanceFilePath(stateDir, resolvedInstanceFile)) return null;
      const current = readJsonSafe<ManagedPiInstanceRecord>(resolvedInstanceFile);
      if (!current) return null;
      const next = updater(current);
      if (!next) return null;
      writeAtomicPrivateJson(resolvedInstanceFile, next);
      return next;
    },
    timeoutMs,
  );
}

function unlinkPiInstanceFilesUnlocked(stateDir: string, rec: ManagedPiInstanceRecord): void {
  if (isSafeLaunchId(rec.launchId)) {
    const instanceFile = getPiInstanceFilePath(stateDir, rec.launchId);
    if (isValidPiInstanceFilePath(stateDir, instanceFile)) {
      rmSync(resolve(instanceFile), { force: true });
    }
  }
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.launcherScriptPath);
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.pidFilePath);
}

function cleanupPiInstanceFiles(stateDir: string, rec: ManagedPiInstanceRecord): void {
  if (isSafeLaunchId(rec.launchId)) {
    const instanceFile = getPiInstanceFilePath(stateDir, rec.launchId);
    if (isValidPiInstanceFilePath(stateDir, instanceFile)) {
      try {
        tryWithLaunchLockSync(`${resolve(instanceFile)}.lock`, () => {
          unlinkPiInstanceFilesUnlocked(stateDir, rec);
        });
      } catch {
        // Never unlink without lock ownership.
      }
      return;
    }
  }
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.launcherScriptPath);
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.pidFilePath);
}

async function cleanupPiInstanceFilesLocked(stateDir: string, rec: ManagedPiInstanceRecord): Promise<void> {
  if (isSafeLaunchId(rec.launchId)) {
    const instanceFile = getPiInstanceFilePath(stateDir, rec.launchId);
    if (isValidPiInstanceFilePath(stateDir, instanceFile)) {
      const resolvedInstanceFile = resolve(instanceFile);
      try {
        await withLaunchLock(
          `${resolvedInstanceFile}.lock`,
          async () => {
            if (isValidPiInstanceFilePath(stateDir, resolvedInstanceFile)) {
              unlinkPiInstanceFilesUnlocked(stateDir, rec);
            }
          },
          5_000,
        );
      } catch {
        // Never unlink without lock ownership; stale records are reclaimed by pruneStalePiInstances once exited.
      }
      return;
    }
  }
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.launcherScriptPath);
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.pidFilePath);
}

function readManagedPiInstances(stateDir: string): ManagedPiInstanceRecord[] {
  const dir = join(stateDir, 'pi-instances');
  if (!existsSync(dir)) return [];
  try {
    const dirStat = lstatSync(dir);
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return [];
  } catch {
    return [];
  }
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const records: ManagedPiInstanceRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const expectedLaunchId = file.slice(0, -'.json'.length);
    const fullPath = join(dir, file);
    if (!isDirectChildOfRealDir(dir, fullPath) || !isRegularFileNoSymlink(fullPath)) continue;
    const parsed = readJsonSafe<Partial<ManagedPiInstanceRecord>>(fullPath);
    if (
      parsed &&
      typeof parsed.launchId === 'string' &&
      isSafeLaunchId(parsed.launchId) &&
      parsed.launchId === expectedLaunchId &&
      typeof parsed.sessionId === 'string' &&
      UUID_RE.test(parsed.sessionId) &&
      typeof parsed.cwd === 'string' &&
      typeof parsed.startedAt === 'string'
    ) {
      records.push(parsed as ManagedPiInstanceRecord);
    }
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function readPidFromFile(pidFilePath: string | undefined): number | undefined {
  if (!pidFilePath) return undefined;
  try {
    const raw = readFileSync(pidFilePath, 'utf8').replace(/^\uFEFF/, '').trim();
    if (!/^\d+$/.test(raw)) return undefined;
    const pid = Number(raw);
    return Number.isSafeInteger(pid) && pid > 1 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function isBarePiExecutableCommand(cmd: string): boolean {
  const trimmed = cmd.trim();
  if (!trimmed) return false;
  const isDoubleQuoted =
    trimmed.length >= 2 &&
    trimmed.startsWith('"') &&
    trimmed.endsWith('"') &&
    trimmed.indexOf('"', 1) === trimmed.length - 1;
  const isSingleQuoted =
    trimmed.length >= 2 &&
    trimmed.startsWith("'") &&
    trimmed.endsWith("'") &&
    trimmed.indexOf("'", 1) === trimmed.length - 1;
  const target = isDoubleQuoted || isSingleQuoted ? trimmed.slice(1, -1) : trimmed;
  if (!isDoubleQuoted && !isSingleQuoted && /\s/.test(target)) return false;
  return /(?:^|[\\/])pi(?:\.(?:exe|cmd|bat))?$/i.test(target);
}

export function checkManagedPiPid(
  pid: number | undefined,
  rec: ManagedPiInstanceRecord,
  role: 'pi' | 'shell',
  now = Date.now(),
): PidCheckState {
  if (typeof pid !== 'number' || pid <= 1 || pid === process.pid) {
    return 'dead';
  }
  const info = inspectProcess(pid);
  if (!info.alive) return 'dead';

  const expectedMarkers =
    role === 'pi'
      ? [rec.piStartMarker, rec.shellStartMarker].filter((m): m is string => Boolean(m))
      : [rec.shellStartMarker, rec.piStartMarker].filter((m): m is string => Boolean(m));
  if (expectedMarkers.length > 0 && info.startMarker && !expectedMarkers.includes(info.startMarker)) {
    return 'dead';
  }

  if (info.lookupFailed || !info.cmd) return 'unknown';
  if (/transport[\\/]broker[\\/]broker\.js|\bbroker\.js\b/i.test(info.cmd)) return 'dead';

  if (
    (isSafeLaunchId(rec.launchId) && info.cmd.includes(rec.launchId)) ||
    (UUID_RE.test(rec.sessionId) && info.cmd.includes(rec.sessionId))
  ) {
    return 'alive';
  }
  if (isBarePiExecutableCommand(info.cmd)) {
    if (expectedMarkers.length > 0) {
      return info.startMarker && expectedMarkers.includes(info.startMarker) ? 'alive' : 'dead';
    }
    const started = Date.parse(rec.startedAt);
    if (!Number.isNaN(started) && now - started < NEW_INSTANCE_GRACE_MS) {
      return 'unknown';
    }
  }
  return 'dead';
}

function isManagedPiInstanceLive(rec: ManagedPiInstanceRecord, now = Date.now()): boolean {
  const filePid = readPidFromFile(rec.pidFilePath);
  if (
    checkManagedPiPid(rec.piPid, rec, 'pi', now) !== 'dead' ||
    checkManagedPiPid(filePid, rec, 'shell', now) !== 'dead' ||
    checkManagedPiPid(rec.shellPid, rec, 'shell', now) !== 'dead'
  ) {
    return true;
  }
  if (rec.piPid === undefined && rec.shellPid === undefined && filePid === undefined) {
    const started = Date.parse(rec.startedAt);
    return !Number.isNaN(started) && now - started < NEW_INSTANCE_GRACE_MS;
  }
  return false;
}

export function pruneStalePiInstances(stateDir: string, now = Date.now()): ManagedPiInstanceRecord[] {
  const live: ManagedPiInstanceRecord[] = [];
  for (const rec of readManagedPiInstances(stateDir)) {
    if (isManagedPiInstanceLive(rec, now)) {
      live.push(rec);
    } else {
      const instanceFile = getPiInstanceFilePath(stateDir, rec.launchId);
      if (!isValidPiInstanceFilePath(stateDir, instanceFile)) continue;
      try {
        const locked = tryWithLaunchLockSync<ManagedPiInstanceRecord | null>(`${resolve(instanceFile)}.lock`, () => {
          if (!isValidPiInstanceFilePath(stateDir, instanceFile) || !isRegularFileNoSymlink(instanceFile)) {
            return null;
          }
          const latest = readJsonSafe<ManagedPiInstanceRecord>(instanceFile);
          if (!latest) return null;
          if (isManagedPiInstanceLive(latest, now)) {
            return latest;
          }
          unlinkPiInstanceFilesUnlocked(stateDir, latest);
          safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.launcherScriptPath);
          safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.pidFilePath);
          return null;
        });
        if (!locked.acquired) {
          live.push(rec);
        } else if (locked.value) {
          live.push(locked.value);
        }
      } catch {
        live.push(rec);
      }
    }
  }
  const instancesDir = join(stateDir, 'pi-instances');
  if (existsSync(instancesDir)) {
    try {
      const dirStat = lstatSync(instancesDir);
      if (dirStat.isDirectory() && !dirStat.isSymbolicLink()) {
        for (const file of readdirSync(instancesDir)) {
          if (!file.endsWith('.json.lock')) continue;
          const full = join(instancesDir, file);
          if (!isDirectChildOfRealDir(instancesDir, full)) continue;
          const baseJson = join(instancesDir, file.slice(0, -'.lock'.length));
          if (!existsSync(baseJson)) {
            tryReclaimStaleLock(full);
          }
        }
      }
    } catch {}
  }
  return live;
}

function isAgySession(session: SessionInfo, agyRegistry?: PeerRegistry): boolean {
  return session.model === 'antigravity' || (UUID_RE.test(session.id) && Boolean(agyRegistry?.get(session.id)));
}

async function syncSavedPeersFromOnline(
  stateDir: string,
  onlineSessions: SessionInfo[],
  savedPeers: ManagedPiPeerRecord[],
  liveInstances: ManagedPiInstanceRecord[],
  env: NodeJS.ProcessEnv,
): Promise<{ savedPeers: ManagedPiPeerRecord[]; liveInstances: ManagedPiInstanceRecord[] }> {
  const savedById = new Map(savedPeers.map((p) => [p.sessionId, p]));
  const nextInstances = [...liveInstances];
  let savedChanged = false;
  let instChanged = false;

  for (const s of onlineSessions) {
    if (!UUID_RE.test(s.id)) continue;
    const saved = savedById.get(s.id);
    const nextName = s.name && s.name !== s.id ? s.name : saved?.name;
    if (saved) {
      const foundTranscript =
        saved.transcriptPath ?? findPiSessionFile(s.id, s.cwd ?? saved.cwd, env) ?? undefined;
      const nextState: 'present' | 'empty_at_stop' | undefined = foundTranscript
        ? 'present'
        : saved.transcriptState === 'present'
          ? 'present'
          : undefined;
      if (
        nextName !== saved.name ||
        (foundTranscript && foundTranscript !== saved.transcriptPath) ||
        nextState !== saved.transcriptState
      ) {
        const { transcriptState: _dropState, ...savedBase } = saved;
        const nextRec: ManagedPiPeerRecord = {
          ...savedBase,
          ...(nextName ? { name: nextName } : {}),
          ...(foundTranscript ? { transcriptPath: foundTranscript } : {}),
          ...(nextState ? { transcriptState: nextState } : {}),
          updatedAt: new Date().toISOString(),
        };
        writeManagedPiPeer(stateDir, nextRec);
        savedById.set(s.id, nextRec);
        savedChanged = true;
      }
    }

    if (s.name && s.name !== s.id) {
      const nextSessionName = s.name;
      for (let i = 0; i < nextInstances.length; i++) {
        const inst = nextInstances[i];
        if (inst.sessionId === s.id && inst.name !== nextSessionName) {
          const merged = await updatePiInstanceFileLocked(
            stateDir,
            getPiInstanceFilePath(stateDir, inst.launchId),
            (current) => ({
              ...current,
              name: nextSessionName,
              updatedAt: new Date().toISOString(),
            }),
          );
          if (merged) {
            nextInstances[i] = merged;
            instChanged = true;
          }
        }
      }
    }
  }

  return {
    savedPeers: savedChanged
      ? [...savedById.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt))
      : savedPeers,
    liveInstances: instChanged ? nextInstances : liveInstances,
  };
}

async function queryPiState(
  opts: ManagePiPeerOptions,
  options: { requireBroker?: boolean; skipPrune?: boolean; env?: NodeJS.ProcessEnv } = {},
): Promise<{
  brokerOnline: boolean;
  allOnlineSessions: SessionInfo[];
  onlineSessions: SessionInfo[];
  savedPeers: ManagedPiPeerRecord[];
  liveInstances: ManagedPiInstanceRecord[];
}> {
  const env = options.env ?? opts.env ?? process.env;
  let liveInstances = options.skipPrune
    ? readManagedPiInstances(opts.stateDir).filter((inst) => isManagedPiInstanceLive(inst))
    : pruneStalePiInstances(opts.stateDir);
  let savedPeers = readManagedPiPeers(opts.stateDir);

  if (opts.listOnlineSessions) {
    try {
      const all = await opts.listOnlineSessions();
      const allOnlineSessions = all.filter((s) => !isControlProbeSession(s));
      const onlineSessions = allOnlineSessions.filter((s) => !isAgySession(s, opts.agyRegistry));
      const synced = await syncSavedPeersFromOnline(opts.stateDir, onlineSessions, savedPeers, liveInstances, env);
      return {
        brokerOnline: true,
        allOnlineSessions,
        onlineSessions,
        savedPeers: synced.savedPeers,
        liveInstances: synced.liveInstances,
      };
    } catch (err) {
      if (options.requireBroker) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new Error(`BROKER_UNAVAILABLE: failed to list online peers from pi-comms broker (${msg}).`);
      }
      return { brokerOnline: false, allOnlineSessions: [], onlineSessions: [], savedPeers, liveInstances };
    }
  }

  const res = await queryOnlineSessions(
    opts.brokerUrl,
    { ...env, PI_COMMS_BROKER_DIR: opts.intercomDir },
    { startBrokerIfMissing: false },
  );
  let allOnlineSessions = res.sessions.filter((s) => !isControlProbeSession(s));
  let onlineSessions = allOnlineSessions.filter((s) => !isAgySession(s, opts.agyRegistry));
  let brokerOnline = res.brokerOnline;

  if (!brokerOnline && options.requireBroker) {
    const ensureId = randomUUID();
    let ensureClient: IntercomClient | undefined;
    try {
      ensureClient = await connectBrokerProbe(ensureId, opts.intercomDir, opts.defaultCwd, opts.brokerUrl, env);
      const all = (await ensureClient.listSessions()).filter(
        (s) => s.id !== ensureId && !isControlProbeSession(s),
      );
      allOnlineSessions = all;
      onlineSessions = all.filter((s) => !isAgySession(s, opts.agyRegistry));
      brokerOnline = true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`BROKER_UNAVAILABLE: failed to query pi-comms broker (${msg}).`);
    } finally {
      await ensureClient?.disconnect().catch(() => undefined);
    }
  }

  if (brokerOnline) {
    const synced = await syncSavedPeersFromOnline(opts.stateDir, onlineSessions, savedPeers, liveInstances, env);
    savedPeers = synced.savedPeers;
    liveInstances = synced.liveInstances;
  }
  return { brokerOnline, allOnlineSessions, onlineSessions, savedPeers, liveInstances };
}

function findNextAutoPiName(
  allOnline: SessionInfo[],
  sameCwdSaved: ManagedPiPeerRecord[],
  liveInstances: ManagedPiInstanceRecord[] = [],
): string {
  const used = new Set<string>();
  for (const s of allOnline) {
    if (s.name) used.add(s.name);
  }
  for (const p of sameCwdSaved) {
    if (p.name) used.add(p.name);
  }
  for (const inst of liveInstances) {
    if (inst.name) used.add(inst.name);
  }
  for (let i = 1; ; i++) {
    const candidate = `pi-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

function formatPiCandidate(item: { id: string; name?: string; status?: string; cwd?: string }): string {
  const label = item.name || item.id;
  const parts = [`${label} (${item.id})`];
  if (item.status) parts.push(item.status);
  if (item.cwd) parts.push(item.cwd);
  return parts.join(' · ');
}

function buildPiStatusItems(
  online: SessionInfo[],
  saved: ManagedPiPeerRecord[],
  instances: ManagedPiInstanceRecord[],
): PiPeerStatusItem[] {
  const byId = new Map<string, PiPeerStatusItem>();
  const instByConv = new Map<string, ManagedPiInstanceRecord>();
  for (const inst of instances) {
    if (!instByConv.has(inst.sessionId)) instByConv.set(inst.sessionId, inst);
  }

  for (const p of saved) {
    const inst = instByConv.get(p.sessionId);
    byId.set(p.sessionId, {
      id: p.sessionId,
      ...(p.name ? { name: p.name } : {}),
      cwd: p.cwd,
      status: 'offline',
      managed: Boolean(inst),
      ...(inst ? { launchId: inst.launchId } : {}),
      updatedAt: p.updatedAt,
    });
  }

  for (const s of online) {
    if (!UUID_RE.test(s.id) || isControlProbeSession(s)) continue;
    const prev = byId.get(s.id);
    const inst = instByConv.get(s.id);
    const piPid = inst?.piPid ?? s.pid;
    byId.set(s.id, {
      id: s.id,
      ...(s.name && s.name !== s.id ? { name: s.name } : prev?.name ? { name: prev.name } : {}),
      cwd: s.cwd ?? prev?.cwd,
      status: 'online',
      managed: Boolean(inst),
      ...(inst ? { launchId: inst.launchId } : {}),
      ...(piPid ? { piPid } : {}),
      updatedAt: prev?.updatedAt ?? new Date(s.lastActivity).toISOString(),
    });
  }

  return [...byId.values()].sort((a, b) => {
    if (a.status !== b.status) return a.status === 'online' ? -1 : 1;
    return (a.name || a.id).localeCompare(b.name || b.id);
  });
}

async function launchPiTerminalWindow(opts: {
  stateDir: string;
  intercomDir: string;
  piBin: string;
  sessionId: string;
  transcriptPath?: string;
  name?: string;
  cwd: string;
  model?: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ launchId: string; instanceFile: string; record: ManagedPiInstanceRecord }> {
  const launchId = randomUUID();
  const resolvedCwd = resolve(opts.cwd);
  const label = opts.name || opts.sessionId.slice(0, 8);
  const title = `${label} (Pi) · pi-comms`;
  const arrivalBanner = `[pi-comms] ${label} (Pi) · Workspace: ${resolvedCwd} · Waiting for first task from Main (type here anytime to steer).`;
  const home = getHomeDir(opts.env);
  const nodeBin = resolveNodeExecutable(opts.env);
  const ext = process.platform === 'win32' ? '.ps1' : process.platform === 'darwin' ? '.command' : '.sh';
  const launchersDir = ensurePrivateDir(join(opts.stateDir, 'pi-launchers'));
  const launcherScriptPath = join(launchersDir, `${launchId}${ext}`);
  const pidFilePath = join(launchersDir, `${launchId}.pid`);
  ensurePrivateDir(join(opts.stateDir, 'pi-instances'));
  const instanceFile = getPiInstanceFilePath(opts.stateDir, launchId);

  const pathAdditions = [
    ...(hasPathSeparator(nodeBin) ? [dirname(nodeBin)] : []),
    ...(hasPathSeparator(opts.piBin) ? [dirname(opts.piBin)] : []),
    join(home, '.local', 'bin'),
  ];
  const pathPrefix = [...new Set(pathAdditions)].join(delimiter);

  const piArgs: string[] = opts.transcriptPath
    ? ['--session', opts.transcriptPath, ...(opts.model ? ['--model', opts.model] : [])]
    : [
        '--session-id',
        opts.sessionId,
        ...(opts.name ? ['--name', opts.name] : []),
        ...(opts.model ? ['--model', opts.model] : []),
      ];

  const cleanEnv = cleanSubprocessEnv(opts.env, {
    PI_COMMS_BROKER_DIR: opts.intercomDir,
  });
  deleteEnvKeys(cleanEnv, [
    'PI_COMMS_AGY_LAUNCH_ID',
    'PI_COMMS_AGY_NAME',
    'PI_COMMS_AGY_INSTANCE_FILE',
    'PI_COMMS_AGY_SETTINGS_FILE',
    'PI_COMMS_AGY_SETTINGS_JSON',
  ]);

  if (process.platform === 'win32') {
    const isJsBin = /\.(?:mjs|js|cjs)$/i.test(opts.piBin);
    const isCmdBin = /\.(?:cmd|bat)$/i.test(opts.piBin);
    const winCmdLine = isCmdBin ? formatWinCmdCommandLine(opts.piBin, piArgs) : null;
    const psLines = [
      `$Host.UI.RawUI.WindowTitle = ${psSingleQuote(title)}`,
      `Write-Host ${psSingleQuote(arrivalBanner)}`,
      `Set-Location -LiteralPath ${psSingleQuote(resolvedCwd)} -ErrorAction Stop`,
      ...(pathPrefix ? [`$env:PATH = ${psSingleQuote(pathPrefix)} + ';' + $env:PATH`] : []),
      `$env:PI_COMMS_BROKER_DIR = ${psSingleQuote(opts.intercomDir)}`,
      'Remove-Item Env:PI_COMMS_AGY_LAUNCH_ID -ErrorAction SilentlyContinue',
      'Remove-Item Env:PI_COMMS_AGY_NAME -ErrorAction SilentlyContinue',
    ];
    for (const key of [
      'USERPROFILE',
      'HOME',
      'PI_CODING_AGENT_DIR',
      'PI_CODING_AGENT_SESSION_DIR',
      'PI_COMMS_TRANSPORT',
      'PI_COMMS_TCP',
    ] as const) {
      const val = getEnvValue(cleanEnv, key)?.trim();
      if (val) psLines.push(`$env:${key} = ${psSingleQuote(val)}`);
    }
    if (winCmdLine !== null) {
      psLines.push(`$env:PI_COMMS_WIN_CMD = ${psSingleQuote(winCmdLine)}`);
    }
    psLines.push(
      `Set-Content -LiteralPath ${psSingleQuote(pidFilePath)} -Value $PID -NoNewline -Encoding ASCII`,
      isJsBin
        ? `& ${psSingleQuote(nodeBin)} ${[opts.piBin, ...piArgs].map(psSingleQuote).join(' ')}`
        : winCmdLine !== null
          ? `& ${psSingleQuote(nodeBin)} -e ${psSingleQuote("const cmd=process.env.PI_COMMS_WIN_CMD;delete process.env.PI_COMMS_WIN_CMD;const c=require('node:child_process').spawnSync(process.env.ComSpec||'cmd.exe',['/d','/s','/c',cmd],{stdio:'inherit',windowsVerbatimArguments:true});process.exit(c.status??1)")}`
          : `& ${psSingleQuote(opts.piBin)} ${piArgs.map(psSingleQuote).join(' ')}`,
      '',
    );
    writeFileSync(launcherScriptPath, '\uFEFF' + psLines.join('\r\n'), 'utf8');
  } else {
    const envExports: string[] = [
      ...(pathPrefix ? [`export PATH=${shellSingleQuote(pathPrefix)}:"$PATH"`] : []),
      `export PI_COMMS_BROKER_DIR=${shellSingleQuote(opts.intercomDir)}`,
      'unset PI_COMMS_AGY_LAUNCH_ID PI_COMMS_AGY_NAME',
    ];
    for (const key of ['HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] as const) {
      const val = getEnvValue(cleanEnv, key)?.trim();
      if (val) envExports.push(`export ${key}=${shellSingleQuote(val)}`);
    }
    const execCmd = /\.(?:mjs|js|cjs)$/i.test(opts.piBin)
      ? `exec ${shellSingleQuote(nodeBin)} ${[opts.piBin, ...piArgs].map(shellSingleQuote).join(' ')}`
      : `exec ${shellSingleQuote(opts.piBin)} ${piArgs.map(shellSingleQuote).join(' ')}`;

    const scriptLines = [
      '#!/usr/bin/env bash',
      `printf '\\033]0;%s\\007' ${shellSingleQuote(title)}`,
      `printf '%s\\n' ${shellSingleQuote(arrivalBanner)}`,
      `cd ${shellSingleQuote(resolvedCwd)} || exit 1`,
      ...envExports,
      `printf '%s' "$$" > ${shellSingleQuote(pidFilePath)}`,
      execCmd,
      '',
    ];
    writeFileSync(launcherScriptPath, scriptLines.join('\n'), { mode: 0o700 });
    chmodSync(launcherScriptPath, 0o700);
  }

  const record: ManagedPiInstanceRecord = {
    launchId,
    sessionId: opts.sessionId,
    ...(opts.name ? { name: opts.name } : {}),
    cwd: resolvedCwd,
    launcherScriptPath,
    pidFilePath,
    startedAt: new Date().toISOString(),
  };

  try {
    await openScriptInVisibleTerminal({
      scriptPath: launcherScriptPath,
      title,
      cwd: resolvedCwd,
      env: cleanEnv,
      terminalOverride: opts.env.PI_COMMS_TERMINAL?.trim() || opts.env.PI_COMMS_AGY_TERMINAL?.trim(),
      overrideEnvName: opts.env.PI_COMMS_TERMINAL?.trim() ? 'PI_COMMS_TERMINAL' : 'PI_COMMS_AGY_TERMINAL',
      onBeforeLaunch: (terminalLabel) => {
        record.terminal = terminalLabel;
        writeAtomicPrivateJson(instanceFile, record);
      },
    });
  } catch (err) {
    await cleanupPiInstanceFilesLocked(opts.stateDir, record);
    throw err;
  }

  return { launchId, instanceFile, record };
}

async function stopSinglePiInstance(
  stateDir: string,
  inst: ManagedPiInstanceRecord,
  env: NodeJS.ProcessEnv = process.env,
  options: { allowEmptyCleanup?: boolean; recordEmptyAtStop?: boolean } = {},
): Promise<{
  launchId: string;
  id: string;
  name?: string;
  forcedKill: boolean;
}> {
  const filePid = readPidFromFile(inst.pidFilePath);
  const piState = checkManagedPiPid(inst.piPid, inst, 'pi');
  const fileState = checkManagedPiPid(filePid, inst, 'shell');
  const shellState = checkManagedPiPid(inst.shellPid, inst, 'shell');
  const tracked: Array<{ pid: number; role: 'pi' | 'shell' }> = [];
  const unconfirmed: Array<{ pid: number; role: 'pi' | 'shell' }> = [];

  if (inst.piPid) {
    if (piState === 'alive') tracked.push({ pid: inst.piPid, role: 'pi' });
    else if (piState === 'unknown') unconfirmed.push({ pid: inst.piPid, role: 'pi' });
  }
  const addShellCandidate = (pid: number | undefined, st: PidCheckState) => {
    if (!pid || tracked.some((t) => t.pid === pid) || unconfirmed.some((u) => u.pid === pid)) return;
    if (st === 'alive') tracked.push({ pid, role: 'shell' });
    else if (st === 'unknown') unconfirmed.push({ pid, role: 'shell' });
  };
  addShellCandidate(filePid, fileState);
  addShellCandidate(inst.shellPid, shellState);
  const allCandidates = [...tracked, ...unconfirmed];

  if (tracked.length === 0 && unconfirmed.length > 0) {
    throw new Error(
      `STOP_FAILED: managed Pi process (${unconfirmed.map((u) => u.pid).join(', ')}) could not be verified for termination; instance record retained.`,
    );
  }
  if (!options.allowEmptyCleanup && allCandidates.length === 0 && !inst.piPid && !inst.shellPid && !filePid) {
    const started = Date.parse(inst.startedAt);
    if (!Number.isNaN(started) && Date.now() - started < NEW_INSTANCE_GRACE_MS) {
      throw new Error(
        'STOP_FAILED: managed Pi launch is still starting and has not recorded a process PID yet; retry stop shortly.',
      );
    }
  }

  const recordTranscriptStateOnStop = () => {
    const peerPath = join(stateDir, 'pi-peers', `${inst.sessionId}.json`);
    const saved = readJsonSafe<ManagedPiPeerRecord>(peerPath);
    if (!saved) return;
    const found = findPiSessionFile(inst.sessionId, saved.cwd, env, saved.transcriptPath);
    if (found) {
      if (saved.transcriptPath !== found || saved.transcriptState !== 'present') {
        writeManagedPiPeer(stateDir, {
          ...saved,
          transcriptPath: found,
          transcriptState: 'present',
          updatedAt: new Date().toISOString(),
        });
      }
    } else if (
      options.recordEmptyAtStop !== false &&
      !saved.transcriptPath &&
      saved.transcriptState !== 'present' &&
      saved.transcriptState !== 'empty_at_stop'
    ) {
      writeManagedPiPeer(stateDir, {
        ...saved,
        transcriptState: 'empty_at_stop',
        updatedAt: new Date().toISOString(),
      });
    }
  };

  if (process.platform === 'win32') {
    const primaryPid =
      tracked.find((t) => t.role === 'shell')?.pid ?? tracked.find((t) => t.role === 'pi')?.pid;
    let forcedKill = false;
    if (primaryPid) {
      forcedKill = true;
      try {
        execFileSync('taskkill', ['/PID', String(primaryPid), '/T', '/F'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 4000,
        });
      } catch {}
    }

    const deadline = Date.now() + 2500;
    while (Date.now() < deadline) {
      if (allCandidates.every((t) => !isPidAlive(t.pid))) {
        recordTranscriptStateOnStop();
        await cleanupPiInstanceFilesLocked(stateDir, inst);
        return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill };
      }
      await sleep(50);
    }

    for (const item of allCandidates) {
      if (checkManagedPiPid(item.pid, inst, item.role) === 'alive') {
        forcedKill = true;
        try {
          execFileSync('taskkill', ['/PID', String(item.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 4000,
          });
        } catch {}
      }
    }
    const verifyDeadline = Date.now() + 500;
    while (Date.now() < verifyDeadline && allCandidates.some((t) => isPidAlive(t.pid))) {
      await sleep(50);
    }
    const remaining = allCandidates
      .filter((t) => checkManagedPiPid(t.pid, inst, t.role) !== 'dead')
      .map((t) => t.pid);
    if (remaining.length > 0) {
      throw new Error(`STOP_FAILED: managed Pi process (${remaining.join(', ')}) did not exit; instance record retained.`);
    }
    recordTranscriptStateOnStop();
    await cleanupPiInstanceFilesLocked(stateDir, inst);
    return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill };
  }

  const targetPid = tracked.find((t) => t.role === 'pi')?.pid ?? tracked.find((t) => t.role === 'shell')?.pid;
  if (targetPid) {
    try {
      process.kill(targetPid, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (allCandidates.every((t) => !isPidAlive(t.pid))) {
      recordTranscriptStateOnStop();
      await cleanupPiInstanceFilesLocked(stateDir, inst);
      return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill: false };
    }
    await sleep(50);
  }

  let forcedKill = false;
  for (const item of allCandidates) {
    if (checkManagedPiPid(item.pid, inst, item.role) === 'alive') {
      forcedKill = true;
      try {
        process.kill(item.pid, 'SIGKILL');
      } catch {}
    }
  }
  const verifyDeadline = Date.now() + 500;
  while (Date.now() < verifyDeadline && allCandidates.some((t) => isPidAlive(t.pid))) {
    await sleep(50);
  }
  const remaining = allCandidates
    .filter((t) => checkManagedPiPid(t.pid, inst, t.role) !== 'dead')
    .map((t) => t.pid);
  if (remaining.length > 0) {
    throw new Error(`STOP_FAILED: managed Pi process (${remaining.join(', ')}) did not exit; instance record retained.`);
  }
  recordTranscriptStateOnStop();
  await cleanupPiInstanceFilesLocked(stateDir, inst);
  return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill };
}

async function waitForPiPeerOnline(opts: ManagePiPeerOptions & {
  record: ManagedPiInstanceRecord;
  name?: string;
  instanceFile: string;
  timeoutMs: number;
}): Promise<{ session: SessionInfo; allOnline: SessionInfo[] }> {
  const env = opts.env ?? process.env;
  const probeId = randomUUID();
  const useDirectProbe = !opts.listOnlineSessions;
  const client = useDirectProbe
    ? await connectBrokerProbe(probeId, opts.intercomDir, opts.defaultCwd, opts.brokerUrl, env)
    : undefined;

  const deadline = Date.now() + opts.timeoutMs;
  const label = opts.name || opts.record.sessionId;
  let capturedShellPid: number | undefined;
  let capturedShellStartMarker: string | undefined;

  try {
    while (Date.now() < deadline) {
      if (!capturedShellPid) {
        const filePid = readPidFromFile(opts.record.pidFilePath);
        if (filePid) {
          const fileInfo = inspectProcess(filePid);
          if (
            fileInfo.alive &&
            fileInfo.cmd &&
            (fileInfo.cmd.includes(opts.record.launchId) ||
              fileInfo.cmd.includes(opts.record.sessionId) ||
              isBarePiExecutableCommand(fileInfo.cmd))
          ) {
            capturedShellPid = filePid;
            capturedShellStartMarker = fileInfo.startMarker ?? undefined;
            const nextShellPid = capturedShellPid;
            const nextShellMarker = capturedShellStartMarker;
            await updatePiInstanceFileLocked(opts.stateDir, opts.instanceFile, (cur) => ({
              ...cur,
              shellPid: nextShellPid,
              ...(nextShellMarker ? { shellStartMarker: nextShellMarker } : {}),
              updatedAt: new Date().toISOString(),
            }));
          }
        }
      }

      let sessions: SessionInfo[] = [];
      try {
        sessions = opts.listOnlineSessions
          ? await opts.listOnlineSessions()
          : (await client!.listSessions()).filter((s) => s.id !== probeId);
      } catch {}
      const liveAll = sessions.filter((s) => s.id !== probeId && !isControlProbeSession(s));
      const match = liveAll.find(
        (s) => s.id === opts.record.sessionId && !isAgySession(s, opts.agyRegistry),
      );
      if (match) {
        const matchPid = match.pid;
        const matchName = match.name && match.name !== match.id ? match.name : undefined;
        const piStartMarker = matchPid ? inspectProcess(matchPid).startMarker ?? undefined : undefined;
        const merged = await updatePiInstanceFileLocked(opts.stateDir, opts.instanceFile, (current) => {
          const finalFilePid = capturedShellPid ?? readPidFromFile(current.pidFilePath);
          const finalShellMarker =
            capturedShellStartMarker ??
            (finalFilePid ? inspectProcess(finalFilePid).startMarker ?? undefined : undefined);
          return {
            ...current,
            ...(finalFilePid ? { shellPid: finalFilePid } : {}),
            ...(finalShellMarker ? { shellStartMarker: finalShellMarker } : {}),
            ...(matchPid ? { piPid: matchPid } : {}),
            ...(piStartMarker ? { piStartMarker } : {}),
            name: matchName ?? current.name,
            updatedAt: new Date().toISOString(),
          };
        });
        if (!merged) {
          throw new Error(`PI_EXITED_EARLY: Pi peer "${label}" closed before connecting to pi-comms.`);
        }
        return { session: match, allOnline: liveAll };
      }

      if (!existsSync(opts.instanceFile)) {
        throw new Error(`PI_EXITED_EARLY: Pi peer "${label}" closed before connecting to pi-comms.`);
      }
      await sleep(300);
    }

    const timeoutSec = Math.round(opts.timeoutMs / 1000);
    throw new Error(
      `PEER_START_TIMEOUT: Pi peer "${label}" did not connect within ${timeoutSec}s. Ensure "pi install npm:pi-comms" is installed in Pi.`,
    );
  } finally {
    if (client) {
      await client.disconnect().catch(() => undefined);
    }
  }
}

export type PiManageResult = {
  ok: true;
  action: 'spawned' | 'woken' | 'already_online' | 'listed' | 'stopped';
  brokerOnline?: boolean;
  peer?: PiPeerStatusItem;
  peers?: PiPeerStatusItem[];
  stopped?: Array<{ launchId: string; id: string; name?: string; forcedKill: boolean }>;
  autoApproved?: boolean;
  autoApproveError?: string;
  duplicateOnlineName?: boolean;
};

async function runWakeLocked(
  rawInput: PiManageInput,
  opts: ManagePiPeerOptions,
  env: NodeJS.ProcessEnv,
  piBin: string,
  timeoutMs: number,
  initialState?: Awaited<ReturnType<typeof queryPiState>>,
): Promise<PiManageResult> {
  const state = initialState ?? (await queryPiState(opts, { requireBroker: true, env }));

  const target = rawInput.target!.trim();
  const isUuid = UUID_RE.test(target);
  const items = buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances);
  const matches = items.filter((p) => (isUuid ? p.id === target : p.name === target));
  if (matches.length > 1) {
    throw new Error(
      `AMBIGUOUS_PEER: multiple Pi peers match "${target}": ${matches
        .map((m) => formatPiCandidate(m))
        .join('; ')}. Pass an exact session UUID.`,
    );
  }
  const chosen = matches[0];
  if (!chosen) {
    throw new Error(`PEER_NOT_FOUND: no saved or online Pi peer matching "${target}".`);
  }
  const saved = state.savedPeers.find((p) => p.sessionId === chosen.id);
  const existingCwd = chosen.cwd || saved?.cwd;
  if (rawInput.cwd?.trim() && existingCwd) {
    const requestedCwd = validateWorkspaceCwd(rawInput.cwd.trim());
    if (!pathsEqual(realpathOrResolve(requestedCwd), realpathOrResolve(existingCwd))) {
      const wsLabel = chosen.status === 'online' ? 'workspace' : 'saved workspace';
      throw new Error(
        `INVALID_INPUT: action "wake" must target Pi peer "${chosen.name || chosen.id}" in its ${wsLabel} (${existingCwd}); omit "cwd" or use "spawn" to start a new peer in ${requestedCwd}.`,
      );
    }
  }
  if (chosen.status === 'online') {
    return { ok: true, action: 'already_online', peer: chosen };
  }

  if (!saved) {
    throw new Error(`PEER_NOT_FOUND: no saved offline Pi peer matching "${target}".`);
  }

  const targetCwd = validateWorkspaceCwd(saved.cwd);
  const canonicalTargetCwd = realpathOrResolve(targetCwd);

  const resolvedModel = rawInput.model?.trim() || saved.model;
  const transcriptPath = findPiSessionFile(saved.sessionId, canonicalTargetCwd, env, saved.transcriptPath);
  const allowNoTranscript = saved.transcriptState === 'empty_at_stop' && !saved.transcriptPath;
  if (!transcriptPath && !allowNoTranscript) {
    const lastLocation = saved.transcriptPath ? ` (last seen at ${saved.transcriptPath})` : '';
    throw new Error(
      `TRANSCRIPT_NOT_FOUND: saved Pi transcript for "${saved.name || saved.sessionId}" (${saved.sessionId}) could not be verified on disk${lastLocation}. Use comms_windows({ action: "spawn", runtime: "pi", name: "${saved.name || 'pi-1'}", fresh: true }) to start a fresh Pi session.`,
    );
  }

  const launched = await launchPiTerminalWindow({
    stateDir: opts.stateDir,
    intercomDir: opts.intercomDir,
    piBin,
    sessionId: saved.sessionId,
    ...(transcriptPath ? { transcriptPath } : {}),
    name: saved.name,
    cwd: canonicalTargetCwd,
    model: resolvedModel,
    env,
  });

  // Consume one-shot empty_at_stop authorization as soon as the new session starts launching.
  if (allowNoTranscript) {
    writeManagedPiPeer(opts.stateDir, {
      sessionId: saved.sessionId,
      ...(saved.name ? { name: saved.name } : {}),
      cwd: canonicalTargetCwd,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      updatedAt: new Date().toISOString(),
    });
  }

  try {
    const { session: onlineSession } = await waitForPiPeerOnline({
      ...opts,
      record: launched.record,
      name: saved.name,
      instanceFile: launched.instanceFile,
      timeoutMs,
    });
    const observedTranscript =
      transcriptPath ?? findPiSessionFile(saved.sessionId, canonicalTargetCwd, env) ?? undefined;
    const finalName =
      onlineSession.name && onlineSession.name !== onlineSession.id ? onlineSession.name : saved.name;
    const nextState: 'present' | undefined = observedTranscript ? 'present' : undefined;
    const updatedRecord: ManagedPiPeerRecord = {
      sessionId: saved.sessionId,
      ...(finalName ? { name: finalName } : {}),
      cwd: canonicalTargetCwd,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      ...(observedTranscript ? { transcriptPath: observedTranscript } : {}),
      ...(nextState ? { transcriptState: nextState } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeManagedPiPeer(opts.stateDir, updatedRecord);
    const updatedInst = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile);
    return {
      ok: true,
      action: 'woken',
      peer: {
        id: saved.sessionId,
        ...(finalName ? { name: finalName } : {}),
        cwd: onlineSession.cwd ?? canonicalTargetCwd,
        status: 'online',
        managed: true,
        resumedTranscript: Boolean(transcriptPath),
        launchId: launched.launchId,
        ...(updatedInst?.piPid ?? onlineSession.pid ? { piPid: updatedInst?.piPid ?? onlineSession.pid } : {}),
        updatedAt: updatedRecord.updatedAt,
      },
    };
  } catch (err) {
    const latestRec = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile) ?? launched.record;
    try {
      await stopSinglePiInstance(opts.stateDir, latestRec, env, {
        allowEmptyCleanup: true,
        recordEmptyAtStop: false,
      });
    } catch (stopErr) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const stopMsg = stopErr instanceof Error ? stopErr.message : String(stopErr);
      throw new Error(`${baseMsg} Cleanup also failed (${stopMsg}).`);
    }
    throw err;
  }
}

/**
 * Manages visible Pi terminal windows (`spawn`, `wake`, `list`, `stop`) on behalf of Antigravity (`comms_pi`).
 */
export async function managePiPeer(
  rawInput: PiManageInput,
  opts: ManagePiPeerOptions,
): Promise<PiManageResult> {
  const env = opts.env ?? process.env;
  const timeoutMs = (rawInput.timeoutSeconds ?? DEFAULT_PI_WAIT_TIMEOUT_MS / 1000) * 1000;

  if (rawInput.action === 'list') {
    const state = await queryPiState(opts, { env, skipPrune: opts.skipPrune });
    return {
      ok: true,
      action: 'listed',
      brokerOnline: state.brokerOnline,
      peers: buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances),
    };
  }

  if (rawInput.action === 'stop') {
    const state = await queryPiState(opts, { env });
    const allKnown = buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances);
    const onlineById = new Map(state.onlineSessions.map((s) => [s.id, s]));
    const savedById = new Map(state.savedPeers.map((p) => [p.sessionId, p]));
    const knownById = new Map(allKnown.map((p) => [p.id, p]));
    const instanceName = (inst: ManagedPiInstanceRecord): string | undefined =>
      onlineById.get(inst.sessionId)?.name ?? savedById.get(inst.sessionId)?.name ?? inst.name;

    if (rawInput.all) {
      const stopped = [];
      for (const inst of state.liveInstances) {
        const res = await stopSinglePiInstance(opts.stateDir, inst, env);
        const currentName = knownById.get(inst.sessionId)?.name ?? instanceName(inst);
        stopped.push({ ...res, ...(currentName ? { name: currentName } : {}) });
      }
      return { ok: true, action: 'stopped', stopped };
    }

    const target = rawInput.target!.trim();
    const isUuid = UUID_RE.test(target);
    const matches = isUuid
      ? state.liveInstances.filter((inst) => inst.sessionId === target || inst.launchId === target)
      : state.liveInstances.filter((inst) => instanceName(inst) === target);

    if (matches.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple managed Pi windows match "${target}": ${matches
          .map((m) =>
            formatPiCandidate({
              id: m.sessionId,
              name: instanceName(m),
              status: 'online',
              cwd: m.cwd,
            }),
          )
          .join('; ')}. Pass an exact session UUID.`,
      );
    }
    if (matches.length === 1) {
      const res = await stopSinglePiInstance(opts.stateDir, matches[0], env);
      const currentName = knownById.get(matches[0].sessionId)?.name ?? instanceName(matches[0]);
      return {
        ok: true,
        action: 'stopped',
        stopped: [{ ...res, ...(currentName ? { name: currentName } : {}) }],
      };
    }

    const unmanagedOnline = allKnown.filter(
      (p) => p.status === 'online' && !p.managed && (isUuid ? p.id === target : p.name === target),
    );
    if (unmanagedOnline.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple unmanaged online Pi peers match "${target}": ${unmanagedOnline
          .map((m) => formatPiCandidate(m))
          .join('; ')}. Pass an exact session UUID.`,
      );
    }
    if (unmanagedOnline.length === 1) {
      const knownMatch = unmanagedOnline[0];
      throw new Error(
        `PEER_NOT_MANAGED: Pi peer "${knownMatch.name || knownMatch.id}" (${knownMatch.id}) is not a managed window spawned by comms_pi.`,
      );
    }
    throw new Error(`PEER_NOT_FOUND: no running managed Pi peer matching "${target}".`);
  }

  const piBin = verifyPiBinary(env);

  return withLaunchLock(
    join(opts.stateDir, 'pi-launch.lock'),
    async () => {
      const state = await queryPiState(opts, { requireBroker: true, env });

      if (rawInput.action === 'wake') {
        return runWakeLocked(rawInput, opts, env, piBin, timeoutMs, state);
      }

      const targetCwd = validateWorkspaceCwd(rawInput.cwd?.trim() || opts.defaultCwd);
      const canonicalTargetCwd = realpathOrResolve(targetCwd);
      const sameCwdSaved = state.savedPeers.filter((p) =>
        pathsEqual(realpathOrResolve(p.cwd), canonicalTargetCwd),
      );
      const targetName =
        rawInput.name?.trim() ||
        findNextAutoPiName(state.allOnlineSessions, sameCwdSaved, state.liveInstances);
      const existingMatches = state.onlineSessions.filter(
        (s) =>
          UUID_RE.test(s.id) &&
          s.name === targetName &&
          !isControlProbeSession(s) &&
          Boolean(s.cwd) &&
          pathsEqual(realpathOrResolve(s.cwd!), canonicalTargetCwd),
      );
      if (!rawInput.fresh && existingMatches.length > 1) {
        throw new Error(
          `AMBIGUOUS_PEER: multiple online Pi peers in ${targetCwd} share "${targetName}": ${existingMatches
            .map((m) => formatPiCandidate({ id: m.id, name: m.name, status: 'online', cwd: m.cwd }))
            .join('; ')}. Pass wake with an exact UUID or spawn with fresh: true.`,
        );
      }
      const existingOnline = existingMatches[0];
      if (!rawInput.fresh && existingOnline) {
        const existingInst = state.liveInstances.find((inst) => inst.sessionId === existingOnline.id);
        return {
          ok: true,
          action: 'already_online',
          peer: {
            id: existingOnline.id,
            name: existingOnline.name ?? targetName,
            cwd: existingOnline.cwd,
            status: 'online',
            managed: Boolean(existingInst),
            ...(existingInst ? { launchId: existingInst.launchId } : {}),
            ...(existingInst?.piPid ?? existingOnline.pid ? { piPid: existingInst?.piPid ?? existingOnline.pid } : {}),
          },
        };
      }

      const sessionId = randomUUID();
      const resolvedModel = rawInput.model?.trim() || undefined;
      const launched = await launchPiTerminalWindow({
        stateDir: opts.stateDir,
        intercomDir: opts.intercomDir,
        piBin,
        sessionId,
        name: targetName,
        cwd: canonicalTargetCwd,
        model: resolvedModel,
        env,
      });

      try {
        const { session: onlineSession, allOnline } = await waitForPiPeerOnline({
          ...opts,
          record: launched.record,
          name: targetName,
          instanceFile: launched.instanceFile,
          timeoutMs,
        });
        const observedTranscript = findPiSessionFile(sessionId, canonicalTargetCwd, env) ?? undefined;
        const finalName =
          onlineSession.name && onlineSession.name !== onlineSession.id ? onlineSession.name : targetName;
        const peerRecord: ManagedPiPeerRecord = {
          sessionId,
          name: finalName,
          cwd: canonicalTargetCwd,
          ...(resolvedModel ? { model: resolvedModel } : {}),
          ...(observedTranscript ? { transcriptPath: observedTranscript, transcriptState: 'present' } : {}),
          updatedAt: new Date().toISOString(),
        };
        writeManagedPiPeer(opts.stateDir, peerRecord);
        const updatedInst = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile);
        const duplicateOnlineName = allOnline.some(
          (s) => s.id !== sessionId && !isControlProbeSession(s) && s.name === finalName,
        );
        return {
          ok: true,
          action: 'spawned',
          ...(duplicateOnlineName ? { duplicateOnlineName: true } : {}),
          peer: {
            id: sessionId,
            name: finalName,
            cwd: onlineSession.cwd ?? canonicalTargetCwd,
            status: 'online',
            managed: true,
            launchId: launched.launchId,
            ...(updatedInst?.piPid ?? onlineSession.pid ? { piPid: updatedInst?.piPid ?? onlineSession.pid } : {}),
            updatedAt: peerRecord.updatedAt,
          },
        };
      } catch (err) {
        const latestRec = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile) ?? launched.record;
        try {
          await stopSinglePiInstance(opts.stateDir, latestRec, env, {
            allowEmptyCleanup: true,
            recordEmptyAtStop: false,
          });
        } catch (stopErr) {
          const baseMsg = err instanceof Error ? err.message : String(err);
          const stopMsg = stopErr instanceof Error ? stopErr.message : String(stopErr);
          throw new Error(`${baseMsg} Cleanup also failed (${stopMsg}).`);
        }
        throw err;
      }
    },
    Math.max(65_000, timeoutMs + 5_000),
  );
}

export function formatPiManageResult(
  res: PiManageResult,
  isApprovedPeer?: (id: string) => boolean,
): string {
  if (res.action === 'spawned' || res.action === 'woken' || res.action === 'already_online') {
    const peer = res.peer!;
    const label = peer.name ? `${peer.name} (${peer.id})` : peer.id;
    const verb =
      res.action === 'spawned'
        ? 'Opened visible Pi peer window'
        : res.action === 'woken'
          ? peer.resumedTranscript === false
            ? 'Reopened visible Pi peer window (no prior saved transcript yet)'
            : 'Woke visible Pi peer window'
          : 'Pi peer is already online';
    const approved = Boolean(res.autoApproved || (isApprovedPeer ? isApprovedPeer(peer.id) : false));
    const nextHint =
      res.action === 'spawned' && res.autoApproved
        ? 'Auto-approved (remembered) — you can message or ask it right away.'
        : res.action === 'spawned' && res.autoApproveError
          ? approved
            ? `Remembered auto-approval did not confirm (${res.autoApproveError}); contact is currently approved, though restart persistence could not be verified.`
            : `Auto-approval did not complete (${res.autoApproveError}). Before messaging, ask the user to run /pi-comms:comms-approve ${peer.id} here (or /comms approve in Pi).`
          : approved
            ? 'Already approved — you can message or ask it right away.'
            : `Before messaging, ask the user to run /pi-comms:comms-approve ${peer.id} here (or /comms approve in Pi).`;
    const duplicateNote =
      res.action === 'spawned' && res.duplicateOnlineName && peer.name
        ? ` Note: another online peer also uses "${peer.name}"; address this peer by UUID (${peer.id}).`
        : '';
    return `${verb}: ${label}${peer.cwd ? ` [${peer.cwd}]` : ''}. ${nextHint}${duplicateNote}`;
  }

  if (res.action === 'stopped') {
    const list = res.stopped ?? [];
    if (list.length === 0) return 'No running managed Pi peers.';
    return list
      .map((item) => `Stopped ${item.name || item.id} (${item.id})${item.forcedKill ? ' (forced)' : ''}.`)
      .join('\n');
  }

  const list = res.peers ?? [];
  if (list.length === 0) {
    return `Pi peers (broker ${res.brokerOnline ? 'online' : 'offline'}): none online or saved.`;
  }
  const lines = list.map((p) => {
    const label = p.name ? `${p.name} (${p.id})` : p.id;
    const scope = p.managed ? 'managed' : p.status === 'online' ? 'external window' : 'saved offline';
    return `- ${label} · ${p.status} · ${scope}${p.cwd ? ` · ${p.cwd}` : ''}`;
  });
  if (list.some((p) => p.status === 'offline')) {
    lines.push('Tip: use comms_pi({ action: "wake", target: "<name|uuid>" }) to wake an offline Pi peer before asking for a live reply.');
  }
  return `Pi peers (${list.length}):\n${lines.join('\n')}`;
}
