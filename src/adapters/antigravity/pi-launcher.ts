import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, chmodSync } from 'node:fs';
import { delimiter, dirname, join, resolve } from 'node:path';
import { Type, type Static } from 'typebox';
import { validate } from '../../core/schema.ts';
import { IntercomClient } from '../../transport/broker/client.ts';
import { connect } from '../../transport/start.ts';
import type { SessionInfo } from '../../transport/types.ts';
import {
  buildProbeRegistration,
  hasPathSeparator,
  isExecutableFile,
  isPidAlive,
  openScriptInVisibleTerminal,
  queryOnlineSessions,
  readJsonSafe,
  readProcessCommand,
  resolveExecutableOnPath,
  resolveNodeExecutable,
} from './launcher.ts';
import { cleanSubprocessEnv } from './ls.ts';
import {
  ensurePrivateDir,
  getHomeDir,
  isWithinDir,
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
          'Lifecycle action: spawn opens a visible terminal window running Pi (or wakes matching saved offline Pi peer), wake reopens an offline saved Pi peer, list shows online/offline Pi peers, stop closes managed Pi window(s).',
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
        description: 'Workspace folder for spawn or wake (defaults to this Antigravity session workspace).',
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
        description: 'For spawn: open a brand-new Pi session even if a saved offline Pi peer uses that name.',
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
  updatedAt: string;
}

export interface ManagedPiInstanceRecord {
  launchId: string;
  sessionId: string;
  name?: string;
  cwd: string;
  shellPid?: number;
  piPid?: number;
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
): Promise<IntercomClient> {
  const client = new IntercomClient();
  const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = intercomDir;
  try {
    await connect(probeId, buildProbeRegistration(defaultCwd), client, brokerUrl);
    return client;
  } finally {
    if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  }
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
  if (!isWithinDir(rootDir, targetPath)) return;
  rmSync(resolve(targetPath), { force: true });
}

function cleanupPiInstanceFiles(stateDir: string, rec: ManagedPiInstanceRecord): void {
  rmSync(getPiInstanceFilePath(stateDir, rec.launchId), { force: true });
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.launcherScriptPath);
  safeUnlinkUnderDir(join(stateDir, 'pi-launchers'), rec.pidFilePath);
}

function readManagedPiInstances(stateDir: string): ManagedPiInstanceRecord[] {
  const dir = join(stateDir, 'pi-instances');
  if (!existsSync(dir)) return [];
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    return [];
  }
  const records: ManagedPiInstanceRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const parsed = readJsonSafe<Partial<ManagedPiInstanceRecord>>(join(dir, file));
    if (
      parsed &&
      typeof parsed.launchId === 'string' &&
      typeof parsed.sessionId === 'string' &&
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

function isPiProcessCommand(cmd: string | null): boolean {
  return Boolean(
    cmd && /(?:[\\/\s]|^)(?:pi(?:\.(?:exe|cmd|bat|mjs|js))?|pi-coding-agent|fake-pi)(?:[\s"'`]|$)|--session-id/i.test(cmd),
  );
}

function isLauncherShellCommand(cmd: string | null): boolean {
  return Boolean(cmd && /(powershell|pwsh|pi-launchers)/i.test(cmd));
}

function isVerifiedPiPidAlive(pid: number | undefined, allowShell = false): boolean {
  if (typeof pid !== 'number' || pid <= 1 || pid === process.pid || !isPidAlive(pid)) {
    return false;
  }
  const cmd = readProcessCommand(pid);
  return isPiProcessCommand(cmd) || (allowShell && isLauncherShellCommand(cmd));
}

function isManagedPiInstanceLive(rec: ManagedPiInstanceRecord, now = Date.now()): boolean {
  const filePid = readPidFromFile(rec.pidFilePath);
  if (
    isVerifiedPiPidAlive(rec.piPid) ||
    isVerifiedPiPidAlive(filePid, true) ||
    isVerifiedPiPidAlive(rec.shellPid, true)
  ) {
    return true;
  }
  if (rec.piPid === undefined && rec.shellPid === undefined && filePid === undefined) {
    const started = Date.parse(rec.startedAt);
    return !Number.isNaN(started) && now - started < NEW_INSTANCE_GRACE_MS;
  }
  return false;
}

function pruneStalePiInstances(stateDir: string, now = Date.now()): ManagedPiInstanceRecord[] {
  const live: ManagedPiInstanceRecord[] = [];
  for (const rec of readManagedPiInstances(stateDir)) {
    if (isManagedPiInstanceLive(rec, now)) {
      live.push(rec);
    } else {
      cleanupPiInstanceFiles(stateDir, rec);
    }
  }
  return live;
}

function isAgySession(session: SessionInfo, agyRegistry?: PeerRegistry): boolean {
  return session.model === 'antigravity' || (UUID_RE.test(session.id) && Boolean(agyRegistry?.get(session.id)));
}

async function queryPiState(opts: ManagePiPeerOptions): Promise<{
  brokerOnline: boolean;
  onlineSessions: SessionInfo[];
  savedPeers: ManagedPiPeerRecord[];
  liveInstances: ManagedPiInstanceRecord[];
}> {
  const liveInstances = pruneStalePiInstances(opts.stateDir);
  const savedPeers = readManagedPiPeers(opts.stateDir);

  if (opts.listOnlineSessions) {
    try {
      const all = await opts.listOnlineSessions();
      const onlineSessions = all.filter((s) => !isAgySession(s, opts.agyRegistry));
      return { brokerOnline: true, onlineSessions, savedPeers, liveInstances };
    } catch {
      return { brokerOnline: false, onlineSessions: [], savedPeers, liveInstances };
    }
  }

  const prevBrokerDir = process.env.PI_COMMS_BROKER_DIR;
  process.env.PI_COMMS_BROKER_DIR = opts.intercomDir;
  try {
    const res = await queryOnlineSessions(
      opts.brokerUrl,
      { ...(opts.env ?? process.env), PI_COMMS_BROKER_DIR: opts.intercomDir },
      { startBrokerIfMissing: false },
    );
    const onlineSessions = res.sessions.filter((s) => !isAgySession(s, opts.agyRegistry));
    return { brokerOnline: res.brokerOnline, onlineSessions, savedPeers, liveInstances };
  } finally {
    if (prevBrokerDir === undefined) delete process.env.PI_COMMS_BROKER_DIR;
    else process.env.PI_COMMS_BROKER_DIR = prevBrokerDir;
  }
}

function findNextAutoPiName(online: SessionInfo[], saved: ManagedPiPeerRecord[]): string {
  const used = new Set<string>();
  for (const s of online) {
    if (s.name) used.add(s.name);
  }
  for (const p of saved) {
    if (p.name) used.add(p.name);
  }
  for (let i = 1; ; i++) {
    const candidate = `pi-${i}`;
    if (!used.has(candidate)) return candidate;
  }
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
    byId.set(p.sessionId, {
      id: p.sessionId,
      ...(p.name ? { name: p.name } : {}),
      cwd: p.cwd,
      status: 'offline',
      managed: false,
      updatedAt: p.updatedAt,
    });
  }

  for (const s of online) {
    if (!UUID_RE.test(s.id) || s.name?.startsWith('pi-comms-ctl-')) continue;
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
  name?: string;
  cwd: string;
  model?: string;
  env: NodeJS.ProcessEnv;
}): Promise<{ launchId: string; instanceFile: string; record: ManagedPiInstanceRecord }> {
  const launchId = randomUUID();
  const resolvedCwd = resolve(opts.cwd);
  const label = opts.name || opts.sessionId.slice(0, 8);
  const title = `pi-comms: ${label}`;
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

  const piArgs: string[] = [
    '--session-id',
    opts.sessionId,
    ...(opts.name ? ['--name', opts.name] : []),
    ...(opts.model ? ['--model', opts.model] : []),
  ];

  const cleanEnv = cleanSubprocessEnv(opts.env, {
    PI_COMMS_BROKER_DIR: opts.intercomDir,
  });

  if (process.platform === 'win32') {
    const psLines = [
      `$Host.UI.RawUI.WindowTitle = ${psSingleQuote(title)}`,
      `Set-Location -LiteralPath ${psSingleQuote(resolvedCwd)}`,
      ...(pathPrefix ? [`$env:PATH = ${psSingleQuote(pathPrefix)} + ';' + $env:PATH`] : []),
      `$env:PI_COMMS_BROKER_DIR = ${psSingleQuote(opts.intercomDir)}`,
    ];
    for (const key of [
      'USERPROFILE',
      'HOME',
      'PI_CODING_AGENT_DIR',
      'PI_CODING_AGENT_SESSION_DIR',
      'PI_COMMS_TRANSPORT',
      'PI_COMMS_TCP',
    ] as const) {
      const val = cleanEnv[key]?.trim();
      if (val) psLines.push(`$env:${key} = ${psSingleQuote(val)}`);
    }
    psLines.push(
      `Set-Content -LiteralPath ${psSingleQuote(pidFilePath)} -Value $PID -NoNewline -Encoding ASCII`,
      /\.(?:mjs|js|cjs)$/i.test(opts.piBin)
        ? `& ${psSingleQuote(nodeBin)} ${[opts.piBin, ...piArgs].map(psSingleQuote).join(' ')}`
        : `& ${psSingleQuote(opts.piBin)} ${piArgs.map(psSingleQuote).join(' ')}`,
      '',
    );
    writeFileSync(launcherScriptPath, '\uFEFF' + psLines.join('\r\n'), 'utf8');
  } else {
    const envExports: string[] = [
      ...(pathPrefix ? [`export PATH=${shellSingleQuote(pathPrefix)}:"$PATH"`] : []),
      `export PI_COMMS_BROKER_DIR=${shellSingleQuote(opts.intercomDir)}`,
    ];
    for (const key of ['HOME', 'PI_CODING_AGENT_DIR', 'PI_CODING_AGENT_SESSION_DIR'] as const) {
      const val = cleanEnv[key]?.trim();
      if (val) envExports.push(`export ${key}=${shellSingleQuote(val)}`);
    }
    const execCmd = /\.(?:mjs|js|cjs)$/i.test(opts.piBin)
      ? `exec ${shellSingleQuote(nodeBin)} ${[opts.piBin, ...piArgs].map(shellSingleQuote).join(' ')}`
      : `exec ${shellSingleQuote(opts.piBin)} ${piArgs.map(shellSingleQuote).join(' ')}`;

    const scriptLines = [
      '#!/usr/bin/env bash',
      `printf '\\033]0;%s\\007' ${shellSingleQuote(title)}`,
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
    cleanupPiInstanceFiles(opts.stateDir, record);
    throw err;
  }

  return { launchId, instanceFile, record };
}

async function stopSinglePiInstance(stateDir: string, inst: ManagedPiInstanceRecord): Promise<{
  launchId: string;
  id: string;
  name?: string;
  forcedKill: boolean;
}> {
  const filePid = readPidFromFile(inst.pidFilePath);
  const piPid = isVerifiedPiPidAlive(inst.piPid) ? inst.piPid : undefined;
  const shellPid = isVerifiedPiPidAlive(filePid, true)
    ? filePid
    : isVerifiedPiPidAlive(inst.shellPid, true)
      ? inst.shellPid
      : undefined;
  const trackedPids = [...new Set([piPid, shellPid].filter((p): p is number => typeof p === 'number'))];
  const candidatePids = [
    ...new Set([inst.piPid, filePid, inst.shellPid].filter((p): p is number => typeof p === 'number')),
  ];

  if (process.platform === 'win32') {
    const primaryPid = shellPid ?? piPid;
    if (primaryPid) {
      try {
        execFileSync('taskkill', ['/PID', String(primaryPid), '/T'], {
          stdio: 'ignore',
          windowsHide: true,
          timeout: 4000,
        });
      } catch {}
    }

    const deadline = Date.now() + 4000;
    while (Date.now() < deadline) {
      if (trackedPids.every((pid) => !isPidAlive(pid))) {
        cleanupPiInstanceFiles(stateDir, inst);
        return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill: false };
      }
      await sleep(100);
    }

    let forcedKill = false;
    for (const pid of candidatePids) {
      if (isVerifiedPiPidAlive(pid, true)) {
        forcedKill = true;
        try {
          execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 4000,
          });
        } catch {}
      }
    }
    await sleep(250);
    cleanupPiInstanceFiles(stateDir, inst);
    return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill };
  }

  const targetPid = piPid ?? shellPid;
  if (targetPid) {
    try {
      process.kill(targetPid, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (trackedPids.every((pid) => !isPidAlive(pid))) {
      cleanupPiInstanceFiles(stateDir, inst);
      return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill: false };
    }
    await sleep(100);
  }

  let forcedKill = false;
  for (const pid of candidatePids) {
    if (isVerifiedPiPidAlive(pid, true)) {
      forcedKill = true;
      try {
        process.kill(pid, 'SIGKILL');
      } catch {}
    }
  }
  await sleep(250);
  cleanupPiInstanceFiles(stateDir, inst);
  return { launchId: inst.launchId, id: inst.sessionId, ...(inst.name ? { name: inst.name } : {}), forcedKill };
}

async function waitForPiPeerOnline(opts: ManagePiPeerOptions & {
  sessionId: string;
  name?: string;
  instanceFile: string;
  timeoutMs: number;
}): Promise<SessionInfo> {
  const probeId = randomUUID();
  const useDirectProbe = !opts.listOnlineSessions;
  const client = useDirectProbe
    ? await connectBrokerProbe(probeId, opts.intercomDir, opts.defaultCwd, opts.brokerUrl)
    : undefined;

  const deadline = Date.now() + opts.timeoutMs;
  const label = opts.name || opts.sessionId;
  try {
    while (Date.now() < deadline) {
      let sessions: SessionInfo[] = [];
      try {
        sessions = opts.listOnlineSessions
          ? await opts.listOnlineSessions()
          : (await client!.listSessions()).filter((s) => s.id !== probeId);
      } catch {}

      const match = sessions.find((s) => s.id === opts.sessionId && !isAgySession(s, opts.agyRegistry));
      if (match) {
        const current = readJsonSafe<ManagedPiInstanceRecord>(opts.instanceFile);
        if (current) {
          const filePid = readPidFromFile(current.pidFilePath);
          writeAtomicPrivateJson(opts.instanceFile, {
            ...current,
            ...(filePid ? { shellPid: filePid } : {}),
            ...(match.pid ? { piPid: match.pid } : {}),
            name: match.name ?? current.name,
            updatedAt: new Date().toISOString(),
          });
        }
        return match;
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

/**
 * Manages visible Pi terminal windows (`spawn`, `wake`, `list`, `stop`) on behalf of Antigravity (`comms_pi`).
 */
export async function managePiPeer(
  rawInput: PiManageInput,
  opts: ManagePiPeerOptions,
): Promise<{
  ok: true;
  action: 'spawned' | 'woken' | 'already_online' | 'listed' | 'stopped';
  brokerOnline?: boolean;
  peer?: PiPeerStatusItem;
  peers?: PiPeerStatusItem[];
  stopped?: Array<{ launchId: string; id: string; name?: string; forcedKill: boolean }>;
}> {
  const env = opts.env ?? process.env;
  const timeoutMs = (rawInput.timeoutSeconds ?? DEFAULT_PI_WAIT_TIMEOUT_MS / 1000) * 1000;

  if (rawInput.action === 'list') {
    const state = await queryPiState(opts);
    return {
      ok: true,
      action: 'listed',
      brokerOnline: state.brokerOnline,
      peers: buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances),
    };
  }

  if (rawInput.action === 'stop') {
    const liveInstances = pruneStalePiInstances(opts.stateDir);
    if (rawInput.all) {
      const stopped = [];
      for (const inst of liveInstances) {
        stopped.push(await stopSinglePiInstance(opts.stateDir, inst));
      }
      return { ok: true, action: 'stopped', stopped };
    }

    const target = rawInput.target!.trim();
    const isUuid = UUID_RE.test(target);
    const matches = liveInstances.filter((inst) => (isUuid ? inst.sessionId === target : inst.name === target));
    if (matches.length > 1) {
      throw new Error(`AMBIGUOUS_PEER: multiple managed Pi windows match "${target}". Pass an exact session UUID.`);
    }
    if (matches.length === 1) {
      return {
        ok: true,
        action: 'stopped',
        stopped: [await stopSinglePiInstance(opts.stateDir, matches[0])],
      };
    }

    const state = await queryPiState(opts);
    const allKnown = buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances);
    const knownMatch = allKnown.find((p) => (isUuid ? p.id === target : p.name === target));
    if (knownMatch) {
      throw new Error(
        `PEER_NOT_MANAGED: Pi peer "${knownMatch.name || knownMatch.id}" (${knownMatch.id}) is not a managed window spawned by comms_pi.`,
      );
    }
    throw new Error(`PEER_NOT_FOUND: no Pi peer matching "${target}".`);
  }

  const piBin = verifyPiBinary(env);
  const state = await queryPiState(opts);

  // Ensure the broker exists before launching if no list callback keeps it alive.
  if (!state.brokerOnline && !opts.listOnlineSessions) {
    const ensureId = randomUUID();
    const ensureClient = await connectBrokerProbe(ensureId, opts.intercomDir, opts.defaultCwd, opts.brokerUrl);
    await ensureClient.disconnect().catch(() => undefined);
  }

  if (rawInput.action === 'wake') {
    const target = rawInput.target!.trim();
    const isUuid = UUID_RE.test(target);
    const items = buildPiStatusItems(state.onlineSessions, state.savedPeers, state.liveInstances);
    const onlineMatches = items.filter((p) => p.status === 'online' && (isUuid ? p.id === target : p.name === target));
    if (onlineMatches.length > 1) {
      throw new Error(`AMBIGUOUS_PEER: multiple online Pi peers share "${target}". Pass an exact session UUID.`);
    }
    if (onlineMatches.length === 1) {
      return { ok: true, action: 'already_online', peer: onlineMatches[0] };
    }

    const savedMatches = state.savedPeers.filter((p) => (isUuid ? p.sessionId === target : p.name === target));
    if (savedMatches.length > 1) {
      throw new Error(`AMBIGUOUS_PEER: multiple saved Pi peers share "${target}". Pass an exact session UUID.`);
    }
    const saved = savedMatches[0];
    if (!saved) {
      throw new Error(`PEER_NOT_FOUND: no saved offline Pi peer matching "${target}".`);
    }
    const onlineById = items.find((p) => p.status === 'online' && p.id === saved.sessionId);
    if (onlineById) {
      return { ok: true, action: 'already_online', peer: onlineById };
    }

    const targetCwd = validateWorkspaceCwd(rawInput.cwd?.trim() || saved.cwd || opts.defaultCwd);
    const resolvedModel = rawInput.model?.trim() || saved.model;
    const launched = await launchPiTerminalWindow({
      stateDir: opts.stateDir,
      intercomDir: opts.intercomDir,
      piBin,
      sessionId: saved.sessionId,
      name: saved.name,
      cwd: targetCwd,
      model: resolvedModel,
      env,
    });

    try {
      const onlineSession = await waitForPiPeerOnline({
        ...opts,
        sessionId: saved.sessionId,
        name: saved.name,
        instanceFile: launched.instanceFile,
        timeoutMs,
      });
      const updatedRecord: ManagedPiPeerRecord = {
        sessionId: saved.sessionId,
        ...(saved.name ? { name: saved.name } : {}),
        cwd: targetCwd,
        ...(resolvedModel ? { model: resolvedModel } : {}),
        updatedAt: new Date().toISOString(),
      };
      writeManagedPiPeer(opts.stateDir, updatedRecord);
      const updatedInst = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile);
      return {
        ok: true,
        action: 'woken',
        peer: {
          id: saved.sessionId,
          ...(onlineSession.name || saved.name ? { name: onlineSession.name ?? saved.name } : {}),
          cwd: onlineSession.cwd ?? targetCwd,
          status: 'online',
          managed: true,
          launchId: launched.launchId,
          ...(updatedInst?.piPid ?? onlineSession.pid ? { piPid: updatedInst?.piPid ?? onlineSession.pid } : {}),
          updatedAt: updatedRecord.updatedAt,
        },
      };
    } catch (err) {
      await stopSinglePiInstance(opts.stateDir, launched.record).catch(() => undefined);
      throw err;
    }
  }

  // spawn action
  const targetName = rawInput.name?.trim() || findNextAutoPiName(state.onlineSessions, state.savedPeers);
  const existingOnline = state.onlineSessions.find(
    (s) => UUID_RE.test(s.id) && s.name === targetName && !s.name?.startsWith('pi-comms-ctl-'),
  );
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

  if (!rawInput.fresh) {
    const savedMatches = state.savedPeers.filter((p) => p.name === targetName);
    if (savedMatches.length > 1) {
      throw new Error(`AMBIGUOUS_PEER: multiple saved offline Pi peers use name "${targetName}". Pass wake with an exact UUID or spawn with fresh: true.`);
    }
    if (savedMatches.length === 1) {
      return managePiPeer(
        {
          action: 'wake',
          target: savedMatches[0].sessionId,
          ...(rawInput.cwd ? { cwd: rawInput.cwd } : {}),
          ...(rawInput.model ? { model: rawInput.model } : {}),
          ...(rawInput.timeoutSeconds !== undefined ? { timeoutSeconds: rawInput.timeoutSeconds } : {}),
        },
        opts,
      );
    }
  }

  const targetCwd = validateWorkspaceCwd(rawInput.cwd?.trim() || opts.defaultCwd);
  const sessionId = randomUUID();
  const resolvedModel = rawInput.model?.trim() || undefined;
  const launched = await launchPiTerminalWindow({
    stateDir: opts.stateDir,
    intercomDir: opts.intercomDir,
    piBin,
    sessionId,
    name: targetName,
    cwd: targetCwd,
    model: resolvedModel,
    env,
  });

  try {
    const onlineSession = await waitForPiPeerOnline({
      ...opts,
      sessionId,
      name: targetName,
      instanceFile: launched.instanceFile,
      timeoutMs,
    });
    const peerRecord: ManagedPiPeerRecord = {
      sessionId,
      name: targetName,
      cwd: targetCwd,
      ...(resolvedModel ? { model: resolvedModel } : {}),
      updatedAt: new Date().toISOString(),
    };
    writeManagedPiPeer(opts.stateDir, peerRecord);
    const updatedInst = readJsonSafe<ManagedPiInstanceRecord>(launched.instanceFile);
    return {
      ok: true,
      action: 'spawned',
      peer: {
        id: sessionId,
        name: onlineSession.name ?? targetName,
        cwd: onlineSession.cwd ?? targetCwd,
        status: 'online',
        managed: true,
        launchId: launched.launchId,
        ...(updatedInst?.piPid ?? onlineSession.pid ? { piPid: updatedInst?.piPid ?? onlineSession.pid } : {}),
        updatedAt: peerRecord.updatedAt,
      },
    };
  } catch (err) {
    await stopSinglePiInstance(opts.stateDir, launched.record).catch(() => undefined);
    throw err;
  }
}

export function formatPiManageResult(
  res: Awaited<ReturnType<typeof managePiPeer>>,
  isApprovedPeer?: (id: string) => boolean,
): string {
  if (res.action === 'spawned' || res.action === 'woken' || res.action === 'already_online') {
    const peer = res.peer!;
    const label = peer.name ? `${peer.name} (${peer.id})` : peer.id;
    const verb =
      res.action === 'spawned'
        ? 'Opened visible Pi peer window'
        : res.action === 'woken'
          ? 'Woke visible Pi peer window'
          : 'Pi peer is already online';
    const approved = isApprovedPeer ? isApprovedPeer(peer.id) : false;
    const nextHint = approved
      ? 'Already approved — you can message or ask it right away.'
      : `Before messaging, ask the user to run /pi-comms:comms-approve ${peer.name || peer.id} here (or /comms approve in Pi).`;
    return `${verb}: ${label}${peer.cwd ? ` [${peer.cwd}]` : ''}. ${nextHint}`;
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
    lines.push('Tip: use comms_pi({ action: "wake", target: "<name|uuid>" }) to wake an offline Pi peer before messaging.');
  }
  return `Pi peers (${list.length}):\n${lines.join('\n')}`;
}
