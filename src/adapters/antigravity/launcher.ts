import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { IntercomClient } from '../../transport/broker/client.ts';
import { getAgentDirPath, getBrokerConnectTarget, getIntercomDirPath } from '../../transport/broker/paths.ts';
import {
  inspectCliAgyBrain,
  isMeaningfulOrcaTabTitle,
  readPeerHostInfo,
  wakeOrcaPeerById,
} from '../../transport/orca.ts';
import { connect } from '../../transport/start.ts';
import type { SessionInfo } from '../../transport/types.ts';
import { cleanSubprocessEnv, deleteEnvKeys, getEnvValue } from './ls.ts';
import {
  ensurePrivateDir,
  getEnvPath,
  getHomeDir,
  isDirectChildOfRealDir,
  isRegularFileNoSymlink,
  pathsEqual,
  psSingleQuote,
  resolveAgyStateDir,
  resolveBrokerEntryUrl,
  resolveNodeBin,
  resolveWinSpawnSpec,
  shellSingleQuote,
} from './paths.ts';
import { PeerRegistry, type PeerRegistryRecord, writeAtomicPrivateJson } from './store.ts';

export interface ManagedInstanceRecord {
  launchId: string;
  name?: string;
  conversationId?: string;
  permissionMode?: 'autonomous' | 'ask';
  cwd: string;
  launcherPid?: number;
  launcherStartMarker?: string;
  agyPid?: number;
  agyStartMarker?: string;
  pgid?: number;
  launcherScriptPath?: string;
  settingsFilePath?: string;
  terminal?: string;
  startedAt: string;
  updatedAt?: string;
}

export type PidCheckState = 'alive' | 'dead' | 'unknown';

export interface ProcessInspection {
  alive: boolean;
  cmd: string | null;
  argv?: string[] | null;
  startMarker: string | null;
  lookupFailed: boolean;
}

export interface AgyPeerStatusItem {
  id: string;
  name?: string;
  cwd?: string;
  status: 'online' | 'offline';
  managed: boolean;
  host?: 'orca' | 'cli';
  wakeable?: boolean;
  orcaSessionId?: string;
  launchId?: string;
  agyPid?: number;
  updatedAt?: string;
}

export interface LauncherDeps {
  cliPath: string;
  ensurePluginInstalled: (env?: NodeJS.ProcessEnv) => 'installed' | 'present';
}

const DEFAULT_WAIT_TIMEOUT_MS = 60_000;
const NEW_INSTANCE_GRACE_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LINUX_TERMINALS: ReadonlyArray<{ bin: string; args: (title: string, scriptPath: string) => string[] }> = [
  { bin: 'x-terminal-emulator', args: (_t, s) => ['-e', s] },
  { bin: 'gnome-terminal', args: (t, s) => ['--title', t, '--', s] },
  { bin: 'konsole', args: (t, s) => ['-p', `tabtitle=${t}`, '-e', s] },
  { bin: 'xfce4-terminal', args: (t, s) => ['--title', t, '-x', s] },
  { bin: 'kitty', args: (t, s) => ['--title', t, s] },
  { bin: 'alacritty', args: (t, s) => ['--title', t, '-e', s] },
  { bin: 'ghostty', args: (_t, s) => ['-e', s] },
  { bin: 'wezterm', args: (_t, s) => ['start', '--', s] },
  { bin: 'xterm', args: (t, s) => ['-T', t, '-e', s] },
];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export function readJsonSafe<T>(filePath: string): T | null {
  try {
    return JSON.parse(readFileSync(filePath, 'utf8')) as T;
  } catch {
    return null;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === 'EPERM';
  }
}

export function decodeProcCmdline(rawCmdline: string): string[] {
  if (!rawCmdline) return [];
  const trimmed = rawCmdline.endsWith('\0') ? rawCmdline.slice(0, -1) : rawCmdline;
  if (!trimmed) return [];
  return trimmed.split('\0');
}

export function inspectProcess(pid: number): ProcessInspection {
  if (!Number.isSafeInteger(pid) || pid <= 0 || !isPidAlive(pid)) {
    return { alive: false, cmd: null, startMarker: null, lookupFailed: false };
  }
  if (process.platform === 'linux') {
    try {
      const argv = decodeProcCmdline(readFileSync(`/proc/${pid}/cmdline`, 'utf8'));
      const cmd = argv.filter((s) => s.length > 0).join(' ').trim() || null;
      const statRaw = readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = statRaw.lastIndexOf(')');
      const after = rparen >= 0 ? statRaw.slice(rparen + 2).trim().split(/\s+/) : [];
      const startMarker = after[19]?.trim() || null;
      return { alive: true, cmd, argv: argv.length > 0 ? argv : null, startMarker, lookupFailed: cmd === null };
    } catch {
      return isPidAlive(pid)
        ? { alive: true, cmd: null, startMarker: null, lookupFailed: true }
        : { alive: false, cmd: null, startMarker: null, lookupFailed: false };
    }
  }
  if (process.platform === 'win32') {
    try {
      const raw = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}"; if ($p) { $t = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().Ticks.ToString() } else { '' }; ($t + [char]9 + [string]$p.CommandLine) }`,
        ],
        { encoding: 'utf8', timeout: 5000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      );
      const out = raw.replace(/[\r\n]+$/, '');
      if (!out) {
        return isPidAlive(pid)
          ? { alive: true, cmd: null, startMarker: null, lookupFailed: true }
          : { alive: false, cmd: null, startMarker: null, lookupFailed: false };
      }
      const tab = out.indexOf('\t');
      if (tab < 0) return { alive: true, cmd: null, startMarker: null, lookupFailed: true };
      const startMarker = out.slice(0, tab).trim() || null;
      const cmd = out.slice(tab + 1).trim() || null;
      return { alive: true, cmd, startMarker, lookupFailed: cmd === null };
    } catch {
      return isPidAlive(pid)
        ? { alive: true, cmd: null, startMarker: null, lookupFailed: true }
        : { alive: false, cmd: null, startMarker: null, lookupFailed: false };
    }
  }
  try {
    const out = execFileSync('ps', ['-p', String(pid), '-o', 'lstart=,command='], {
      encoding: 'utf8',
      timeout: 2500,
      env: { ...process.env, LC_ALL: 'C' },
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) {
      return isPidAlive(pid)
        ? { alive: true, cmd: null, startMarker: null, lookupFailed: true }
        : { alive: false, cmd: null, startMarker: null, lookupFailed: false };
    }
    const match = /^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.+)$/.exec(out);
    if (match) {
      return { alive: true, cmd: match[2].trim(), startMarker: match[1].trim(), lookupFailed: false };
    }
    return { alive: true, cmd: out, startMarker: null, lookupFailed: false };
  } catch {
    return isPidAlive(pid)
      ? { alive: true, cmd: null, startMarker: null, lookupFailed: true }
      : { alive: false, cmd: null, startMarker: null, lookupFailed: false };
  }
}

export function readProcessCommand(pid: number): string | null {
  return inspectProcess(pid).cmd;
}

interface CmdToken {
  value: string;
  quoted: boolean;
}

const AGY_VALUE_FLAGS = new Set([
  '-i',
  '--prompt-interactive',
  '-p',
  '--print',
  '--prompt',
  '--settings',
  '--model',
  '--mode',
  '--effort',
  '--add-dir',
  '--agent',
  '--project',
  '--output-format',
  '--input-format',
  '--json-schema',
  '--log-file',
  '--print-timeout',
]);

function splitCommandTokens(rawCmd: string): CmdToken[] {
  const literalIndices = new Set<number>();
  for (let attempt = 0; attempt < 8; attempt++) {
    const tokens: CmdToken[] = [];
    let i = 0;
    const len = rawCmd.length;
    let unclosedIdx = -1;
    while (i < len) {
      while (i < len && /\s/.test(rawCmd[i])) i++;
      if (i >= len) break;
      let value = '';
      let quoted = false;
      let quoteChar: '"' | "'" | null = null;
      let quoteStart = -1;
      while (i < len) {
        const ch = rawCmd[i];
        if (quoteChar) {
          if (ch === '\\' && quoteChar === '"' && i + 1 < len && (rawCmd[i + 1] === '"' || rawCmd[i + 1] === '\\')) {
            value += rawCmd[i + 1];
            i += 2;
            continue;
          }
          if (ch === quoteChar) {
            quoteChar = null;
            quoteStart = -1;
            i++;
            continue;
          }
          value += ch;
          i++;
        } else {
          if (/\s/.test(ch)) break;
          const isMidWordApostrophe = ch === "'" && i > 0 && /[A-Za-z0-9]/.test(rawCmd[i - 1]);
          if (!literalIndices.has(i) && !isMidWordApostrophe && (ch === '"' || ch === "'")) {
            quoted = true;
            quoteChar = ch;
            quoteStart = i;
            i++;
            continue;
          }
          value += ch;
          i++;
        }
      }
      if (quoteChar !== null && quoteStart >= 0) {
        unclosedIdx = quoteStart;
        break;
      }
      tokens.push({ value, quoted });
    }
    if (unclosedIdx < 0) return tokens;
    literalIndices.add(unclosedIdx);
  }
  return rawCmd
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((value) => ({ value, quoted: false }));
}

function unwrapWinCmdSubcommand(rawCmd: string): string {
  const trimmed = rawCmd.trimStart();
  let cmdToken: string;
  let restStart: number;
  if (trimmed.startsWith('"')) {
    const closeIdx = trimmed.indexOf('"', 1);
    if (closeIdx < 0) return rawCmd;
    cmdToken = trimmed.slice(1, closeIdx);
    restStart = closeIdx + 1;
  } else {
    const m = /^([^\s"]+)/.exec(trimmed);
    if (!m) return rawCmd;
    cmdToken = m[1];
    restStart = m[1].length;
  }
  const base = baseFilename(cmdToken);
  if (base !== 'cmd' && base !== 'cmd.exe') return rawCmd;
  const rest = trimmed.slice(restStart);
  const subMatch = /^(?:\s+\/[a-z](?::[^\s]+)?)*\s+\/[ck]\s+([\s\S]+)$/i.exec(rest);
  if (!subMatch) return rawCmd;
  let inner = subMatch[1].trim();
  if (
    inner.length >= 2 &&
    inner.startsWith('"') &&
    inner.endsWith('"') &&
    (inner.startsWith('""') || inner.indexOf('"', 1) === inner.length - 1)
  ) {
    inner = inner.slice(1, -1);
  }
  return inner;
}

function baseFilename(tokenPath: string): string {
  const parts = tokenPath.split(/[\\/]/);
  return (parts[parts.length - 1] || '').toLowerCase();
}

const LAUNCHER_TARGET_RE = /(?:^|[\\/])(?:pi-comms-agy(?:\.(?:cmd|bat|exe|js|mjs))?|antigravity[\\/]cli\.(?:js|ts))$/i;
const AGY_TARGET_RE = /(?:^|[\\/])(?:agy(?:\.(?:exe|cmd|bat|mjs|js))?|fake-agy(?:-[a-z0-9]+)*(?:\.(?:mjs|ts|js))?|sig-child-agy(?:\.(?:mjs|ts|js))?|antigravity-cli)$/i;

function extractTargetInvocation(
  rawCmd: string,
  role: 'launcher' | 'agy',
  argv?: string[] | null,
): { target: string; args: CmdToken[] } | null {
  const hasExplicitArgv = Boolean(argv && argv.length > 0);
  const tokens: CmdToken[] = hasExplicitArgv
    ? argv!.map((value) => ({ value, quoted: true }))
    : splitCommandTokens(unwrapWinCmdSubcommand(rawCmd));
  if (tokens.length === 0) return null;
  let idx = 0;
  const envValueFlags = new Set(['-u', '--unset', '-C', '--chdir']);
  while (idx < tokens.length && /^env(?:\.exe)?$/i.test(baseFilename(tokens[idx].value))) {
    idx++;
    while (idx < tokens.length) {
      const t = tokens[idx].value;
      if (t === '--') {
        idx++;
        break;
      }
      if (t.startsWith('-')) {
        const eqIdx = t.indexOf('=');
        const flagName = eqIdx >= 0 ? t.slice(0, eqIdx) : t;
        if (flagName === '-S' || flagName === '--split-string' || /^-[^-]*S/.test(flagName)) {
          return null;
        }
        if (envValueFlags.has(t)) {
          idx += 2;
          continue;
        }
        idx++;
        continue;
      }
      if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(t)) {
        idx++;
        continue;
      }
      break;
    }
  }
  if (idx >= tokens.length) return null;
  const execBase = baseFilename(tokens[idx].value);
  if (/^(?:node|nodejs|tsx|bun)(?:\.exe)?$/i.test(execBase)) {
    idx++;
    const runnerValueFlags = new Set([
      '-r',
      '--require',
      '--import',
      '--loader',
      '--conditions',
      '-C',
      '--env-file',
      '--watch-path',
    ]);
    const disallowedNodeFlags = new Set([
      '-e',
      '--eval',
      '-p',
      '--print',
      '-c',
      '--check',
      '-i',
      '--interactive',
      '-S',
      '--split-string',
      '-v',
      '--version',
      '-h',
      '--help',
    ]);
    while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
      const flag = tokens[idx].value;
      if (flag === '--') {
        idx++;
        break;
      }
      const eqIdx = flag.indexOf('=');
      const flagName = eqIdx >= 0 ? flag.slice(0, eqIdx) : flag;
      if (disallowedNodeFlags.has(flagName) || /^-[^-]*[epcivh]/.test(flagName)) {
        return null;
      }
      if (runnerValueFlags.has(flag)) {
        idx += 2;
        continue;
      }
      idx++;
    }
  } else if (/^(?:bash|sh|zsh|dash)(?:\.exe)?$/i.test(execBase)) {
    idx++;
    const shellValueFlags = new Set(['--rcfile', '--init-file', '-o', '+o']);
    while (idx < tokens.length && tokens[idx].value.startsWith('-')) {
      const flag = tokens[idx].value;
      if (flag === '--') {
        idx++;
        break;
      }
      const eqIdx = flag.indexOf('=');
      const flagName = eqIdx >= 0 ? flag.slice(0, eqIdx) : flag;
      if (flagName === '-c' || flagName === '--command' || flagName === '-s' || /^-[^-]*[cs]/.test(flagName)) {
        return null;
      }
      if (shellValueFlags.has(flag)) {
        idx += 2;
        continue;
      }
      idx++;
    }
  }
  if (idx >= tokens.length) return null;

  const isRegularFile = (p: string): boolean => {
    try {
      return statSync(p).isFile();
    } catch {
      return false;
    }
  };
  const targetPredicate = role === 'launcher' ? LAUNCHER_TARGET_RE : AGY_TARGET_RE;
  if (
    !hasExplicitArgv &&
    !targetPredicate.test(tokens[idx].value) &&
    !tokens[idx].quoted &&
    /^(?:[./\\]|[A-Za-z]:[\\/])/.test(tokens[idx].value) &&
    !isRegularFile(tokens[idx].value)
  ) {
    let joined = tokens[idx].value;
    const maxEnd = Math.min(tokens.length, idx + 7);
    for (let k = idx + 1; k < maxEnd; k++) {
      const part = tokens[k];
      if (part.quoted || !part.value || part.value.startsWith('-') || /^(?:\/|[A-Za-z]:[\\/])/.test(part.value)) {
        break;
      }
      joined = `${joined} ${part.value}`;
      if (targetPredicate.test(joined) && isRegularFile(joined)) {
        return { target: joined, args: tokens.slice(k + 1) };
      }
    }
  }

  return { target: tokens[idx].value, args: tokens.slice(idx + 1) };
}

function findExplicitResumeId(args: CmdToken[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const v = args[i].value;
    const eq = /^(?:--resume|--conversation|-r)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i.exec(v);
    if (eq) return eq[1];
    if (v === '--resume' || v === '--conversation' || v === '-r') {
      const next = args[i + 1]?.value;
      if (next && UUID_RE.test(next)) return next;
      i++;
      continue;
    }
    if (AGY_VALUE_FLAGS.has(v)) {
      i++;
    }
  }
  return null;
}

function matchPeerProcessCommand(
  cmd: string | null,
  rec: ManagedInstanceRecord,
  role: 'launcher' | 'agy' = 'agy',
  argv?: string[] | null,
): 'matched' | 'needs_marker' | 'mismatch' {
  if (!cmd && !(argv && argv.length > 0)) {
    return 'mismatch';
  }
  const inv = extractTargetInvocation(cmd ?? '', role, argv);
  if (!inv) return 'mismatch';
  if (/(?:^|[\\/])broker\.js$/i.test(inv.target)) {
    return 'mismatch';
  }
  if (role === 'launcher') {
    return LAUNCHER_TARGET_RE.test(inv.target) ? 'matched' : 'mismatch';
  }
  if (!AGY_TARGET_RE.test(inv.target)) return 'mismatch';
  const resumeId = findExplicitResumeId(inv.args);
  if (resumeId && (!rec.conversationId || resumeId.toLowerCase() !== rec.conversationId.toLowerCase())) {
    return 'mismatch';
  }
  const rawArgs = inv.args.map((a) => a.value).join(' ');
  if (rec.launchId && rawArgs.includes(rec.launchId)) {
    return 'matched';
  }
  if (rec.conversationId && rawArgs.includes(rec.conversationId)) {
    return 'matched';
  }
  return rec.agyStartMarker ? 'matched' : 'needs_marker';
}

export function isPeerProcessCommand(
  cmd: string | null,
  rec: ManagedInstanceRecord,
  role: 'launcher' | 'agy' = 'agy',
  argv?: string[] | null,
): boolean {
  return matchPeerProcessCommand(cmd, rec, role, argv) === 'matched';
}

export function checkManagedPeerPid(
  pid: number | undefined,
  rec: ManagedInstanceRecord,
  role: 'launcher' | 'agy',
  now = Date.now(),
): PidCheckState {
  if (typeof pid !== 'number' || pid <= 1 || pid === process.pid) {
    return 'dead';
  }
  const info = inspectProcess(pid);
  if (!info.alive) return 'dead';
  const expectedStart = role === 'launcher' ? rec.launcherStartMarker : rec.agyStartMarker;
  if (expectedStart && info.startMarker && info.startMarker !== expectedStart) {
    return 'dead';
  }
  if (info.lookupFailed || (!info.cmd && !(info.argv && info.argv.length > 0))) return 'unknown';
  const matched = matchPeerProcessCommand(info.cmd, rec, role, info.argv);
  if (matched === 'matched') return 'alive';
  if (matched === 'needs_marker') {
    const started = Date.parse(rec.startedAt);
    if (!Number.isNaN(started) && now - started < NEW_INSTANCE_GRACE_MS) {
      return 'unknown';
    }
  }
  return 'dead';
}

export function isExecutableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function hasPathSeparator(value: string): boolean {
  return value.includes('/') || value.includes('\\') || isAbsolute(value);
}

export function resolveExecutableOnPath(binName: string, env: NodeJS.ProcessEnv): string | null {
  if (hasPathSeparator(binName)) {
    return isExecutableFile(binName) ? resolve(binName) : null;
  }
  const pathDirs = getEnvPath(env).split(delimiter).filter(Boolean);
  const candidates =
    process.platform === 'win32' && !/\.[A-Za-z0-9]+$/.test(binName)
      ? [`${binName}.exe`, `${binName}.cmd`, `${binName}.bat`, binName]
      : [binName];
  for (const dir of pathDirs) {
    for (const candidateName of candidates) {
      const candidate = join(dir, candidateName);
      if (isExecutableFile(candidate)) return resolve(candidate);
    }
  }
  return null;
}

function resolveNvmNodeBins(home: string): string[] {
  const versionsDir = join(home, '.nvm/versions/node');
  if (!existsSync(versionsDir)) return [];
  try {
    return readdirSync(versionsDir)
      .sort()
      .reverse()
      .map((ver) => join(versionsDir, ver, 'bin/node'));
  } catch {
    return [];
  }
}

export function resolveNodeExecutable(env: NodeJS.ProcessEnv): string {
  const fromRuntime = resolveNodeBin();
  if (fromRuntime !== 'node' && isExecutableFile(fromRuntime)) return fromRuntime;
  const onPath = resolveExecutableOnPath('node', env);
  if (onPath) return onPath;
  const home = getHomeDir(env);
  const candidates =
    process.platform === 'win32'
      ? [
          ...(env.NVM_SYMLINK?.trim() ? [join(env.NVM_SYMLINK.trim(), 'node.exe')] : []),
          join(env.ProgramFiles?.trim() || 'C:\\Program Files', 'nodejs', 'node.exe'),
          join(env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local'), 'Volta', 'bin', 'node.exe'),
          join(home, 'scoop', 'shims', 'node.exe'),
        ]
      : [
          ...resolveNvmNodeBins(home),
          join(home, '.volta/bin/node'),
          join(home, '.local/share/mise/shims/node'),
          '/opt/homebrew/bin/node',
          '/usr/local/bin/node',
          '/usr/bin/node',
        ];
  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return fromRuntime;
}

/**
 * Verifies the configured, PATH-resolved, or standard-location `agy` executable exists before opening a terminal window.
 */
export function verifyAgyBinary(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PI_COMMS_AGY_BIN?.trim() || env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (explicit) {
    const resolved = resolveExecutableOnPath(explicit, env);
    if (!resolved) {
      throw new Error(
        'AGY_NOT_INSTALLED: Antigravity CLI (agy) was not found at the configured path. Install Antigravity CLI and run "agy login" once before spinning up Antigravity peers.',
      );
    }
    return resolved;
  }

  const home = getHomeDir(env);
  const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
  const candidates =
    process.platform === 'win32'
      ? [
          resolveExecutableOnPath('agy', env),
          join(home, '.local', 'bin', 'agy.exe'),
          join(home, '.antigravity', 'bin', 'agy.exe'),
          join(localAppData, 'Programs', 'antigravity', 'agy.exe'),
        ]
      : [
          resolveExecutableOnPath('agy', env),
          join(home, '.local/bin/agy'),
          join(home, '.antigravity/bin/agy'),
          '/opt/homebrew/bin/agy',
          '/usr/local/bin/agy',
        ];
  for (const candidate of candidates) {
    if (candidate && isExecutableFile(candidate)) return candidate;
  }

  throw new Error(
    'AGY_NOT_INSTALLED: Antigravity CLI (agy) was not found. Install Antigravity CLI and run "agy login" once before spinning up Antigravity peers.',
  );
}

/**
 * Builds a session-only `--settings` JSON string trusting `cwd` without mutating user settings on disk.
 */
export function buildTrustedWorkspaceSettingsArg(cwd: string, env: NodeJS.ProcessEnv = process.env): string {
  const home = getHomeDir(env);
  const settingsPath = join(home, '.gemini/antigravity-cli/settings.json');
  const existing = readJsonSafe<{ trustedWorkspaces?: unknown }>(settingsPath);
  const trusted = new Set<string>();
  if (Array.isArray(existing?.trustedWorkspaces)) {
    for (const entry of existing.trustedWorkspaces) {
      if (typeof entry === 'string' && entry.trim()) trusted.add(entry);
    }
  }
  trusted.add(resolve(cwd));
  return JSON.stringify({ trustedWorkspaces: [...trusted] });
}

function realpathOrResolve(targetPath: string): string {
  const resolved = resolve(targetPath);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isSafeLaunchId(launchId: string): boolean {
  return Boolean(launchId) && !/[\\/]/.test(launchId) && launchId !== '.' && launchId !== '..' && !launchId.includes('..');
}

export function getInstanceFilePath(stateDir: string, launchId: string): string {
  return join(stateDir, 'instances', `${launchId}.json`);
}

export function getLaunchClaimPath(stateDir: string, launchId: string): string {
  return join(stateDir, 'launch-claims', `${launchId}.json`);
}

export function isValidInstanceFilePath(stateDir: string, instanceFile: string): boolean {
  const instancesRoot = join(stateDir, 'instances');
  if (!isDirectChildOfRealDir(instancesRoot, instanceFile)) return false;
  const base = basename(resolve(instanceFile));
  if (!base.endsWith('.json') || base.includes('.tmp.')) return false;
  return isSafeLaunchId(base.slice(0, -'.json'.length));
}

function readLaunchClaim(stateDir: string, launchId: string): string | null {
  if (!isSafeLaunchId(launchId)) return null;
  const claimsRoot = join(stateDir, 'launch-claims');
  const claimPath = getLaunchClaimPath(stateDir, launchId);
  if (!isDirectChildOfRealDir(claimsRoot, claimPath) || !isRegularFileNoSymlink(claimPath)) return null;
  const parsed = readJsonSafe<{ launchId?: unknown; conversationId?: unknown }>(claimPath);
  if (
    parsed &&
    parsed.launchId === launchId &&
    typeof parsed.conversationId === 'string' &&
    UUID_RE.test(parsed.conversationId)
  ) {
    return parsed.conversationId;
  }
  return null;
}

export async function updateInstanceFileLocked(
  instanceFile: string,
  updater: (current: ManagedInstanceRecord) => ManagedInstanceRecord | null,
  timeoutMs = 5_000,
): Promise<ManagedInstanceRecord | null> {
  return withLaunchLock(
    `${instanceFile}.lock`,
    async () => {
      const current = readJsonSafe<ManagedInstanceRecord>(instanceFile);
      if (!current) return null;
      const next = updater(current);
      if (!next) return null;
      writeManagedInstance(instanceFile, next);
      return next;
    },
    timeoutMs,
  );
}

export async function removeInstanceFileLocked(
  stateDir: string,
  instanceFile: string,
  timeoutMs = 5_000,
): Promise<void> {
  if (!isValidInstanceFilePath(stateDir, instanceFile)) return;
  const resolvedInstanceFile = resolve(instanceFile);
  try {
    await withLaunchLock(
      `${resolvedInstanceFile}.lock`,
      async () => {
        if (isValidInstanceFilePath(stateDir, resolvedInstanceFile)) {
          rmSync(resolvedInstanceFile, { force: true });
        }
      },
      timeoutMs,
    );
  } catch {
    // Never unlink without lock ownership; stale records are reclaimed by pruneStaleInstances once exited.
  }
}

export async function reconcileLaunchClaims(stateDir: string, instances: ManagedInstanceRecord[]): Promise<void> {
  const instancesRoot = join(stateDir, 'instances');
  const claimsRoot = join(stateDir, 'launch-claims');
  for (const inst of instances) {
    if (inst.conversationId) continue;
    if (!isSafeLaunchId(inst.launchId)) continue;
    const claimedId = readLaunchClaim(stateDir, inst.launchId);
    if (!claimedId) continue;
    const instPath = getInstanceFilePath(stateDir, inst.launchId);
    if (isDirectChildOfRealDir(instancesRoot, instPath) && existsSync(instPath)) {
      const merged = await updateInstanceFileLocked(instPath, (current) => ({
        ...current,
        conversationId: claimedId,
        updatedAt: new Date().toISOString(),
      }));
      if (merged) {
        Object.assign(inst, merged);
      } else {
        inst.conversationId = claimedId;
      }
    } else {
      inst.conversationId = claimedId;
    }
    const claimPath = getLaunchClaimPath(stateDir, inst.launchId);
    if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
      rmSync(resolve(claimPath), { force: true, maxRetries: 5, retryDelay: 20 });
    }
  }
}

function formatAgyCandidate(item: { id: string; name?: string; status?: string; cwd?: string }): string {
  const label = item.name || item.id;
  const parts = [`${label} (${item.id})`];
  if (item.status) parts.push(item.status);
  if (item.cwd) parts.push(item.cwd);
  return parts.join(' · ');
}

function safeUnlinkLauncherScript(stateDir: string, scriptPath: string | undefined): void {
  if (!scriptPath) return;
  const launchersRoot = join(stateDir, 'launchers');
  if (!isDirectChildOfRealDir(launchersRoot, scriptPath)) return;
  rmSync(resolve(scriptPath), { force: true });
}

function unlinkInstanceFilesUnlocked(
  stateDir: string,
  rec: ManagedInstanceRecord,
  keepCancel = false,
): void {
  if (isSafeLaunchId(rec.launchId)) {
    const instancesRoot = join(stateDir, 'instances');
    const claimsRoot = join(stateDir, 'launch-claims');
    const instanceFile = getInstanceFilePath(stateDir, rec.launchId);
    if (isValidInstanceFilePath(stateDir, instanceFile)) {
      rmSync(resolve(instanceFile), { force: true });
      if (!keepCancel) {
        const cancelFile = `${instanceFile}.cancel`;
        if (isDirectChildOfRealDir(instancesRoot, cancelFile)) {
          rmSync(resolve(cancelFile), { force: true });
        }
      }
    }
    const claimPath = getLaunchClaimPath(stateDir, rec.launchId);
    if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
      rmSync(resolve(claimPath), { force: true });
    }
  }
  safeUnlinkLauncherScript(stateDir, rec.launcherScriptPath);
  safeUnlinkLauncherScript(stateDir, rec.settingsFilePath);
}

export function cleanupInstanceFiles(
  stateDir: string,
  rec: ManagedInstanceRecord,
  keepCancel = false,
): void {
  if (isSafeLaunchId(rec.launchId)) {
    const instanceFile = getInstanceFilePath(stateDir, rec.launchId);
    if (isValidInstanceFilePath(stateDir, instanceFile)) {
      try {
        tryWithLaunchLockSync(`${resolve(instanceFile)}.lock`, () => {
          unlinkInstanceFilesUnlocked(stateDir, rec, keepCancel);
        });
      } catch {
        // Never unlink without lock ownership.
      }
      return;
    }
    const claimsRoot = join(stateDir, 'launch-claims');
    const claimPath = getLaunchClaimPath(stateDir, rec.launchId);
    if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
      rmSync(resolve(claimPath), { force: true });
    }
  }
  safeUnlinkLauncherScript(stateDir, rec.launcherScriptPath);
  safeUnlinkLauncherScript(stateDir, rec.settingsFilePath);
}

async function cleanupInstanceFilesLocked(
  stateDir: string,
  rec: ManagedInstanceRecord,
  keepCancel = false,
): Promise<void> {
  if (isSafeLaunchId(rec.launchId)) {
    const instanceFile = getInstanceFilePath(stateDir, rec.launchId);
    if (isValidInstanceFilePath(stateDir, instanceFile)) {
      const resolvedInstanceFile = resolve(instanceFile);
      try {
        await withLaunchLock(
          `${resolvedInstanceFile}.lock`,
          async () => {
            if (isValidInstanceFilePath(stateDir, resolvedInstanceFile)) {
              unlinkInstanceFilesUnlocked(stateDir, rec, keepCancel);
            }
          },
          5_000,
        );
      } catch {
        // Never unlink without lock ownership; stale records are reclaimed by pruneStaleInstances once exited.
      }
      return;
    }
    const claimsRoot = join(stateDir, 'launch-claims');
    const claimPath = getLaunchClaimPath(stateDir, rec.launchId);
    if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
      rmSync(resolve(claimPath), { force: true });
    }
  }
  safeUnlinkLauncherScript(stateDir, rec.launcherScriptPath);
  safeUnlinkLauncherScript(stateDir, rec.settingsFilePath);
}

export function writeManagedInstance(filePath: string, rec: ManagedInstanceRecord): void {
  writeAtomicPrivateJson(filePath, rec);
}

export function readManagedInstances(stateDir: string): ManagedInstanceRecord[] {
  const dir = join(stateDir, 'instances');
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
  const records: ManagedInstanceRecord[] = [];
  for (const file of files) {
    if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
    const expectedLaunchId = file.slice(0, -'.json'.length);
    const fullPath = join(dir, file);
    if (!isDirectChildOfRealDir(dir, fullPath) || !isRegularFileNoSymlink(fullPath)) continue;
    const parsed = readJsonSafe<Partial<ManagedInstanceRecord>>(fullPath);
    if (
      parsed &&
      typeof parsed.launchId === 'string' &&
      isSafeLaunchId(parsed.launchId) &&
      parsed.launchId === expectedLaunchId &&
      typeof parsed.cwd === 'string' &&
      typeof parsed.startedAt === 'string'
    ) {
      records.push(parsed as ManagedInstanceRecord);
    }
  }
  return records.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

function isManagedInstanceLive(rec: ManagedInstanceRecord, now = Date.now()): boolean {
  const agyState = checkManagedPeerPid(rec.agyPid, rec, 'agy', now);
  const launcherState = checkManagedPeerPid(rec.launcherPid, rec, 'launcher', now);
  if (agyState !== 'dead' || launcherState !== 'dead') {
    return true;
  }
  if (rec.agyPid === undefined && rec.launcherPid === undefined) {
    const started = Date.parse(rec.startedAt);
    return !Number.isNaN(started) && now - started < NEW_INSTANCE_GRACE_MS;
  }
  return false;
}

/**
 * Removes instance metadata and launcher scripts for managed processes that have already exited.
 */
export function pruneStaleInstances(stateDir: string, now = Date.now()): ManagedInstanceRecord[] {
  const live: ManagedInstanceRecord[] = [];
  for (const rec of readManagedInstances(stateDir)) {
    if (isManagedInstanceLive(rec, now)) {
      live.push(rec);
    } else {
      const instanceFile = getInstanceFilePath(stateDir, rec.launchId);
      if (!isValidInstanceFilePath(stateDir, instanceFile)) continue;
      try {
        const locked = tryWithLaunchLockSync<ManagedInstanceRecord | null>(`${resolve(instanceFile)}.lock`, () => {
          if (!isValidInstanceFilePath(stateDir, instanceFile) || !isRegularFileNoSymlink(instanceFile)) {
            return null;
          }
          const latest = readJsonSafe<ManagedInstanceRecord>(instanceFile);
          if (!latest) return null;
          if (isManagedInstanceLive(latest, now)) {
            return latest;
          }
          unlinkInstanceFilesUnlocked(stateDir, latest);
          safeUnlinkLauncherScript(stateDir, rec.launcherScriptPath);
          safeUnlinkLauncherScript(stateDir, rec.settingsFilePath);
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
  const instancesDir = join(stateDir, 'instances');
  if (existsSync(instancesDir)) {
    try {
      for (const file of readdirSync(instancesDir)) {
        if (file.endsWith('.json.cancel')) {
          const full = join(instancesDir, file);
          if (!isDirectChildOfRealDir(instancesDir, full)) continue;
          try {
            if (now - statSync(full).mtimeMs > NEW_INSTANCE_GRACE_MS * 2) {
              rmSync(full, { force: true });
            }
          } catch {}
        } else if (file.endsWith('.json.lock')) {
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
  const claimsDir = join(stateDir, 'launch-claims');
  if (existsSync(claimsDir)) {
    try {
      for (const file of readdirSync(claimsDir)) {
        if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
        const launchId = file.slice(0, -'.json'.length);
        if (!isSafeLaunchId(launchId)) continue;
        if (existsSync(getInstanceFilePath(stateDir, launchId))) continue;
        const full = join(claimsDir, file);
        if (!isDirectChildOfRealDir(claimsDir, full)) continue;
        try {
          if (now - statSync(full).mtimeMs > NEW_INSTANCE_GRACE_MS * 2) {
            rmSync(full, { force: true });
          }
        } catch {}
      }
    } catch {}
  }
  return live;
}

export function isControlProbeSession(session: SessionInfo): boolean {
  return session.model === 'control' && Boolean(session.name?.startsWith('pi-comms-ctl-'));
}

export function buildProbeRegistration(cwd: string) {
  const now = Date.now();
  return {
    name: `pi-comms-ctl-${process.pid}`,
    cwd,
    model: 'control',
    pid: process.pid,
    startedAt: now,
    lastActivity: now,
    runtimeId: randomUUID(),
    pairConsentV1: true,
    durableMailboxV1: true,
  };
}

/**
 * Queries currently connected broker sessions, optionally without spawning a broker when idle.
 */
export async function queryOnlineSessions(
  brokerEntryUrl: URL,
  env: NodeJS.ProcessEnv,
  options: { startBrokerIfMissing: boolean },
): Promise<{ brokerOnline: boolean; sessions: SessionInfo[] }> {
  const probeId = randomUUID();
  const client = new IntercomClient();
  const registration = buildProbeRegistration(process.cwd());

  if (!options.startBrokerIfMissing) {
    try {
      const target = getBrokerConnectTarget(process.platform, env);
      if (process.platform !== 'win32' && typeof target === 'string' && !existsSync(target)) {
        return { brokerOnline: false, sessions: [] };
      }
      await client.connect(registration, probeId, env);
      const sessions = (await client.listSessions()).filter((s) => s.id !== probeId);
      return { brokerOnline: true, sessions };
    } catch {
      return { brokerOnline: false, sessions: [] };
    } finally {
      await client.disconnect().catch(() => {});
    }
  }

  try {
    await connect(probeId, registration, client, brokerEntryUrl, env);
    const sessions = (await client.listSessions()).filter((s) => s.id !== probeId);
    return { brokerOnline: true, sessions };
  } finally {
    await client.disconnect().catch(() => {});
  }
}

function pickAutoPeerName(
  allOnline: SessionInfo[],
  sameCwdSaved: PeerRegistryRecord[],
  managed: ManagedInstanceRecord[] = [],
): string {
  const used = new Set<string>();
  for (const s of allOnline) {
    if (s.name) used.add(s.name);
  }
  for (const p of sameCwdSaved) {
    if (p.enabled && p.name) used.add(p.name);
  }
  for (const m of managed) {
    if (m.name) used.add(m.name);
  }
  for (let i = 1; ; i++) {
    const candidate = `agy-${i}`;
    if (!used.has(candidate)) return candidate;
  }
}

function isAgySession(session: SessionInfo, savedById: Map<string, PeerRegistryRecord>): boolean {
  return session.model === 'antigravity' || savedById.has(session.id);
}

function resolveLinuxTerminal(
  env: NodeJS.ProcessEnv,
  title: string,
  scriptPath: string,
  customOverride?: string,
  overrideEnvName = 'PI_COMMS_AGY_TERMINAL',
) {
  const custom = customOverride?.trim() || env.PI_COMMS_AGY_TERMINAL?.trim();
  if (custom) {
    const matchingSpec = LINUX_TERMINALS.find((t) => t.bin === custom || custom.endsWith(`/${t.bin}`));
    if (matchingSpec && !env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
      throw new Error(
        'TERMINAL_UNAVAILABLE: no graphical display (DISPLAY/WAYLAND_DISPLAY) is available to open a visible peer terminal window.',
      );
    }
    const resolved = resolveExecutableOnPath(custom, env);
    if (!resolved) {
      throw new Error(`TERMINAL_UNAVAILABLE: configured ${overrideEnvName} "${custom}" was not found.`);
    }
    return {
      bin: resolved,
      args: matchingSpec ? matchingSpec.args(title, scriptPath) : [scriptPath],
      label: custom,
    };
  }

  if (!env.DISPLAY?.trim() && !env.WAYLAND_DISPLAY?.trim()) {
    throw new Error(
      'TERMINAL_UNAVAILABLE: no graphical display (DISPLAY/WAYLAND_DISPLAY) is available to open a visible peer terminal window.',
    );
  }

  const userTerm = env.TERMINAL?.trim();
  if (userTerm) {
    const matchingSpec = LINUX_TERMINALS.find((t) => t.bin === userTerm || userTerm.endsWith(`/${t.bin}`));
    const resolved = resolveExecutableOnPath(userTerm, env);
    if (resolved) {
      return {
        bin: resolved,
        args: matchingSpec ? matchingSpec.args(title, scriptPath) : ['-e', scriptPath],
        label: userTerm,
      };
    }
  }

  for (const spec of LINUX_TERMINALS) {
    const resolved = resolveExecutableOnPath(spec.bin, env);
    if (resolved) {
      return { bin: resolved, args: spec.args(title, scriptPath), label: spec.bin };
    }
  }

  throw new Error(
    'TERMINAL_UNAVAILABLE: no graphical terminal emulator was found on Linux (checked x-terminal-emulator, gnome-terminal, konsole, xfce4-terminal, kitty, alacritty, ghostty, wezterm, xterm).',
  );
}

interface LaunchTerminalOptions {
  stateDir: string;
  intercomDir: string;
  cliPath: string;
  agyBin: string;
  cwd: string;
  name?: string;
  resumeId?: string;
  model?: string;
  extraArgs: string[];
  env: NodeJS.ProcessEnv;
}

async function spawnDetachedAndVerify(
  bin: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  terminalLabel: string,
  opts: { windowsVerbatimArguments?: boolean; windowsHide?: boolean } = {},
): Promise<void> {
  await new Promise<void>((resolvePromise, rejectPromise) => {
    const child = spawn(bin, args, {
      detached: true,
      stdio: 'ignore',
      env,
      ...(opts.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
      ...(opts.windowsHide !== undefined ? { windowsHide: opts.windowsHide } : {}),
    });
    const onSpawn = () => {
      child.off('error', onError);
      child.unref();
      resolvePromise();
    };
    const onError = (err: Error) => {
      child.off('spawn', onSpawn);
      rejectPromise(new Error(`TERMINAL_LAUNCH_FAILED: could not launch ${terminalLabel} (${err.message})`));
    };
    child.once('spawn', onSpawn);
    child.once('error', onError);
  });
}

function resolveWindowsPowerShell(env: NodeJS.ProcessEnv): string {
  const pwsh = resolveExecutableOnPath('pwsh.exe', env) ?? resolveExecutableOnPath('pwsh', env);
  if (pwsh) return pwsh;
  const ps = resolveExecutableOnPath('powershell.exe', env) ?? resolveExecutableOnPath('powershell', env);
  if (ps) return ps;
  const systemRoot = env.SystemRoot?.trim() || env.WINDIR?.trim() || 'C:\\Windows';
  return join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function resolveWindowsTerminalBin(env: NodeJS.ProcessEnv): string | null {
  const onPath = resolveExecutableOnPath('wt.exe', env) ?? resolveExecutableOnPath('wt', env);
  if (onPath) return onPath;
  const home = getHomeDir(env);
  const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
  const candidate = join(localAppData, 'Microsoft', 'WindowsApps', 'wt.exe');
  return isExecutableFile(candidate) ? candidate : null;
}

export interface OpenVisibleTerminalOptions {
  scriptPath: string;
  title: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  terminalOverride?: string;
  overrideEnvName?: string;
  onBeforeLaunch?: (terminalLabel: string) => void;
}

export async function openScriptInVisibleTerminal(opts: OpenVisibleTerminalOptions): Promise<string> {
  const override = opts.terminalOverride?.trim();
  const overrideEnvName = opts.overrideEnvName || 'PI_COMMS_AGY_TERMINAL';

  if (process.platform === 'win32') {
    const psBin = resolveWindowsPowerShell(opts.env);
    if (override) {
      const resolved = resolveExecutableOnPath(override, opts.env);
      if (!resolved) {
        throw new Error(`TERMINAL_UNAVAILABLE: configured ${overrideEnvName} "${override}" was not found.`);
      }
      opts.onBeforeLaunch?.(override);
      if (/\.ps1$/i.test(resolved)) {
        await spawnDetachedAndVerify(
          psBin,
          ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved, opts.scriptPath],
          opts.env,
          override,
          { windowsHide: true },
        );
      } else {
        const spawnSpec = resolveWinSpawnSpec(resolved, [opts.scriptPath]);
        await spawnDetachedAndVerify(spawnSpec.command, spawnSpec.args, opts.env, override, {
          windowsVerbatimArguments: spawnSpec.windowsVerbatimArguments,
          windowsHide: true,
        });
      }
      return override;
    }

    const wtBin = resolveWindowsTerminalBin(opts.env);
    if (wtBin) {
      opts.onBeforeLaunch?.('wt.exe');
      await spawnDetachedAndVerify(
        wtBin,
        [
          '-w',
          'new',
          'new-tab',
          '--title',
          opts.title,
          '-d',
          opts.cwd,
          '--',
          psBin,
          '-NoProfile',
          '-ExecutionPolicy',
          'Bypass',
          '-File',
          opts.scriptPath,
        ],
        opts.env,
        'Windows Terminal',
      );
      return 'wt.exe';
    }

    opts.onBeforeLaunch?.('powershell.exe');
    await spawnDetachedAndVerify(
      psBin,
      [
        '-NoProfile',
        '-NonInteractive',
        '-WindowStyle',
        'Hidden',
        '-Command',
        `Start-Process -FilePath ${psSingleQuote(psBin)} -WorkingDirectory ${psSingleQuote(opts.cwd)} -ArgumentList ${psSingleQuote(`-NoProfile -ExecutionPolicy Bypass -File "${opts.scriptPath}"`)}`,
      ],
      opts.env,
      'PowerShell',
      { windowsHide: true },
    );
    return 'powershell.exe';
  }

  if (process.platform === 'darwin') {
    if (override && (override.includes('/') || isAbsolute(override))) {
      if (!isExecutableFile(override)) {
        throw new Error(`TERMINAL_UNAVAILABLE: configured ${overrideEnvName} "${override}" is not executable.`);
      }
      opts.onBeforeLaunch?.(override);
      await spawnDetachedAndVerify(override, [opts.scriptPath], opts.env, override);
      return override;
    }
    const appName = override || 'Terminal';
    opts.onBeforeLaunch?.(appName);
    const res = spawnSync('open', ['-a', appName, opts.scriptPath], { encoding: 'utf8' });
    if (res.error || res.status !== 0) {
      const detail = res.error?.message || res.stderr?.trim() || `exit status ${res.status}`;
      throw new Error(`TERMINAL_LAUNCH_FAILED: could not open ${appName} (${detail})`);
    }
    return appName;
  }

  const term = resolveLinuxTerminal(opts.env, opts.title, opts.scriptPath, override, overrideEnvName);
  opts.onBeforeLaunch?.(term.label);
  await spawnDetachedAndVerify(term.bin, term.args, opts.env, term.label);
  return term.label;
}

function isLaunchLockStale(lockPath: string): boolean {
  if (!existsSync(lockPath)) return false;
  try {
    const [pidLine = ''] = readFileSync(lockPath, 'utf8').trim().split('\n');
    const ownerPid = Number.parseInt(pidLine, 10);
    if (Number.isSafeInteger(ownerPid) && ownerPid > 0) {
      return !isPidAlive(ownerPid);
    }
    const st = statSync(lockPath);
    return Date.now() - st.mtimeMs > 5_000;
  } catch {
    return false;
  }
}

export function tryReclaimStaleLock(lockPath: string): void {
  const reclaimDir = `${lockPath}.reclaim`;
  let acquired = false;
  try {
    mkdirSync(reclaimDir, { mode: 0o700 });
    acquired = true;
  } catch {
    try {
      if (Date.now() - statSync(reclaimDir).mtimeMs > 5_000) {
        rmSync(reclaimDir, { recursive: true, force: true });
      }
    } catch {}
    return;
  }
  try {
    if (isLaunchLockStale(lockPath)) {
      rmSync(lockPath, { force: true });
    }
  } catch {} finally {
    if (acquired) {
      try {
        rmSync(reclaimDir, { recursive: true, force: true });
      } catch {}
    }
  }
}

export function tryWithLaunchLockSync<T>(
  lockPath: string,
  fn: () => T,
): { acquired: true; value: T } | { acquired: false } {
  tryReclaimStaleLock(lockPath);
  const token = randomUUID();
  try {
    writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n${token}\n`, { flag: 'wx', mode: 0o600 });
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'EEXIST' || (process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM'))) {
      return { acquired: false };
    }
    throw err;
  }
  try {
    return { acquired: true, value: fn() };
  } finally {
    try {
      const lines = readFileSync(lockPath, 'utf8').trim().split('\n');
      if (lines[2] === token) rmSync(lockPath, { force: true });
    } catch {}
  }
}

/**
 * Serializes peer spawn/wake transactions across concurrent callers using an exclusive lock file.
 */
export async function withLaunchLock<T>(lockPath: string, fn: () => Promise<T>, timeoutMs = 65_000): Promise<T> {
  ensurePrivateDir(dirname(lockPath));
  const token = randomUUID();
  const deadline = Date.now() + timeoutMs;
  let acquired = false;
  while (!acquired) {
    try {
      writeFileSync(lockPath, `${process.pid}\n${Date.now()}\n${token}\n`, { flag: 'wx', mode: 0o600 });
      acquired = true;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = code === 'EEXIST' || (process.platform === 'win32' && (code === 'EACCES' || code === 'EPERM'));
      if (!retryable) throw err;
      tryReclaimStaleLock(lockPath);
      if (Date.now() >= deadline) {
        throw new Error(`LAUNCH_BUSY: another peer launch is still in progress (${lockPath}).`);
      }
      await sleep(50);
    }
  }
  try {
    return await fn();
  } finally {
    try {
      const lines = readFileSync(lockPath, 'utf8').trim().split('\n');
      if (lines[2] === token) rmSync(lockPath, { force: true, maxRetries: 5, retryDelay: 20 });
    } catch {}
  }
}

async function launchInVisibleTerminal(opts: LaunchTerminalOptions): Promise<{
  launchId: string;
  instanceFile: string;
  record: ManagedInstanceRecord;
}> {
  const launchId = randomUUID();
  const resolvedCwd = resolve(opts.cwd);
  const canonicalCwd = realpathOrResolve(resolvedCwd);
  const label = opts.name || opts.resumeId?.slice(0, 8) || 'peer';
  const title = `${label} (Antigravity) · pi-comms`;
  const arrivalBanner = `[pi-comms] ${label} (Antigravity) · Workspace: ${canonicalCwd} · Waiting for first task from Main (type here anytime to steer).`;
  const home = getHomeDir(opts.env);
  const nodeBin = resolveNodeExecutable(opts.env);
  const ext = process.platform === 'win32' ? '.ps1' : process.platform === 'darwin' ? '.command' : '.sh';
  const launchersDir = ensurePrivateDir(join(opts.stateDir, 'launchers'));
  const launcherScriptPath = join(launchersDir, `${launchId}${ext}`);
  const instanceFile = getInstanceFilePath(opts.stateDir, launchId);

  const pathAdditions = [
    ...(hasPathSeparator(nodeBin) ? [dirname(nodeBin)] : []),
    ...(hasPathSeparator(opts.agyBin) ? [dirname(opts.agyBin)] : []),
    join(home, '.local', 'bin'),
  ];
  const pathPrefix = [...new Set(pathAdditions)].join(delimiter);

  const permissionMode: 'autonomous' | 'ask' = opts.extraArgs.includes('--ask-permissions') ? 'ask' : 'autonomous';
  const hasExplicitSettings = opts.extraArgs.some((a) => a === '--settings' || a.startsWith('--settings='));
  const autoSettingsJson = hasExplicitSettings ? null : buildTrustedWorkspaceSettingsArg(canonicalCwd, opts.env);
  const useWinSettingsFile = Boolean(
    process.platform === 'win32' && autoSettingsJson && /\.(?:cmd|bat)$/i.test(opts.agyBin),
  );
  const settingsFilePath = useWinSettingsFile ? join(launchersDir, `${launchId}.settings.json`) : undefined;
  if (settingsFilePath && autoSettingsJson) {
    writeFileSync(settingsFilePath, autoSettingsJson, { mode: 0o600 });
  }
  let tsxImport = 'tsx';
  if (opts.cliPath.endsWith('.ts')) {
    try {
      tsxImport = import.meta.resolve('tsx');
    } catch {}
  }
  const cliArgs: string[] = [
    ...(opts.cliPath.endsWith('.ts') ? ['--import', tsxImport] : []),
    opts.cliPath,
    ...(opts.resumeId ? [`--resume=${opts.resumeId}`] : []),
    ...(opts.name ? [`--name=${opts.name}`] : []),
    ...(opts.model ? [`--model=${opts.model}`] : []),
    ...(process.platform !== 'win32' && autoSettingsJson ? ['--settings', autoSettingsJson] : []),
    ...opts.extraArgs,
  ];

  if (process.platform === 'win32') {
    const psLines = [
      `$Host.UI.RawUI.WindowTitle = ${psSingleQuote(title)}`,
      `Write-Host ${psSingleQuote(arrivalBanner)}`,
      `Set-Location -LiteralPath ${psSingleQuote(canonicalCwd)}`,
      ...(pathPrefix ? [`$env:PATH = ${psSingleQuote(pathPrefix)} + ';' + $env:PATH`] : []),
      `$env:PI_COMMS_BROKER_DIR = ${psSingleQuote(opts.intercomDir)}`,
      `$env:PI_COMMS_AGY_BIN = ${psSingleQuote(opts.agyBin)}`,
      `$env:PI_COMMS_AGY_INSTANCE_FILE = ${psSingleQuote(instanceFile)}`,
      ...(opts.resumeId
        ? ['Remove-Item Env:PI_COMMS_AGY_LAUNCH_ID -ErrorAction SilentlyContinue']
        : [`$env:PI_COMMS_AGY_LAUNCH_ID = ${psSingleQuote(launchId)}`]),
      ...(!opts.name ? ['Remove-Item Env:PI_COMMS_AGY_NAME -ErrorAction SilentlyContinue'] : []),
      ...(settingsFilePath
        ? [`$env:PI_COMMS_AGY_SETTINGS_FILE = ${psSingleQuote(settingsFilePath)}`]
        : autoSettingsJson
          ? [`$env:PI_COMMS_AGY_SETTINGS_JSON = ${psSingleQuote(autoSettingsJson)}`]
          : []),
    ];
    for (const key of [
      'USERPROFILE',
      'HOME',
      'PI_CODING_AGENT_DIR',
      'PI_COMMS_AGY_RUN_DIR',
      'PI_COMMS_TRANSPORT',
      'PI_COMMS_TCP',
    ] as const) {
      const val = getEnvValue(opts.env, key)?.trim();
      if (val) psLines.push(`$env:${key} = ${psSingleQuote(val)}`);
    }
    psLines.push(`& ${psSingleQuote(nodeBin)} ${cliArgs.map(psSingleQuote).join(' ')}`, '');
    writeFileSync(launcherScriptPath, '\uFEFF' + psLines.join('\r\n'), 'utf8');
  } else {
    const envExports: string[] = [
      ...(pathPrefix ? [`export PATH=${shellSingleQuote(pathPrefix)}:"$PATH"`] : []),
      `export PI_COMMS_BROKER_DIR=${shellSingleQuote(opts.intercomDir)}`,
      `export PI_COMMS_AGY_BIN=${shellSingleQuote(opts.agyBin)}`,
      `export PI_COMMS_AGY_INSTANCE_FILE=${shellSingleQuote(instanceFile)}`,
      ...(opts.resumeId ? ['unset PI_COMMS_AGY_LAUNCH_ID'] : [`export PI_COMMS_AGY_LAUNCH_ID=${shellSingleQuote(launchId)}`]),
      ...(!opts.name ? ['unset PI_COMMS_AGY_NAME'] : []),
    ];
    for (const key of ['HOME', 'PI_CODING_AGENT_DIR', 'PI_COMMS_AGY_RUN_DIR'] as const) {
      const val = getEnvValue(opts.env, key)?.trim();
      if (val) envExports.push(`export ${key}=${shellSingleQuote(val)}`);
    }

    const scriptLines = [
      '#!/usr/bin/env bash',
      `printf '\\033]0;%s\\007' ${shellSingleQuote(title)}`,
      `printf '%s\\n' ${shellSingleQuote(arrivalBanner)}`,
      `cd ${shellSingleQuote(canonicalCwd)} || exit 1`,
      ...envExports,
      `exec ${shellSingleQuote(nodeBin)} ${cliArgs.map(shellSingleQuote).join(' ')}`,
      '',
    ];
    writeFileSync(launcherScriptPath, scriptLines.join('\n'), { mode: 0o700 });
    chmodSync(launcherScriptPath, 0o700);
  }

  const record: ManagedInstanceRecord = {
    launchId,
    ...(opts.name ? { name: opts.name } : {}),
    ...(opts.resumeId ? { conversationId: opts.resumeId } : {}),
    permissionMode,
    cwd: canonicalCwd,
    launcherScriptPath,
    ...(settingsFilePath ? { settingsFilePath } : {}),
    startedAt: new Date().toISOString(),
  };

  // Strip parent Orca / Antigravity host vars (cleanSubprocessEnv) as well as PI_COMMS_AGY_* launch
  // vars so standalone CLI windows spawned from an Orca chat NEVER inherit parent Orca identity on
  // Windows, Linux, or macOS custom-terminal paths.
  const terminalEnv: NodeJS.ProcessEnv = cleanSubprocessEnv(opts.env);
  deleteEnvKeys(terminalEnv, [
    'PI_COMMS_AGY_LAUNCH_ID',
    'PI_COMMS_AGY_NAME',
    'PI_COMMS_AGY_INSTANCE_FILE',
    'PI_COMMS_AGY_SETTINGS_FILE',
    'PI_COMMS_AGY_SETTINGS_JSON',
  ]);

  try {
    await openScriptInVisibleTerminal({
      scriptPath: launcherScriptPath,
      title,
      cwd: canonicalCwd,
      env: terminalEnv,
      terminalOverride: opts.env.PI_COMMS_AGY_TERMINAL,
      overrideEnvName: 'PI_COMMS_AGY_TERMINAL',
      onBeforeLaunch: (terminalLabel) => {
        record.terminal = terminalLabel;
        writeManagedInstance(instanceFile, record);
      },
    });
  } catch (err) {
    await cleanupInstanceFilesLocked(opts.stateDir, record);
    throw err;
  }

  return { launchId, instanceFile, record };
}

async function waitForPeerOnline(opts: {
  brokerEntryUrl: URL;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  launchId?: string;
  targetId?: string;
  targetName?: string;
  instanceFile: string;
  timeoutMs: number;
}): Promise<{ session: SessionInfo; allOnline: SessionInfo[] }> {
  const probeId = randomUUID();
  const client = new IntercomClient();
  const label = opts.targetName || opts.targetId || opts.launchId || 'antigravity';
  await connect(probeId, buildProbeRegistration(process.cwd()), client, opts.brokerEntryUrl, opts.env);

  try {
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      const sessions = (await client.listSessions()).filter(
        (s) => s.id !== probeId && !isControlProbeSession(s),
      );
      let match: SessionInfo | undefined;
      if (opts.targetId) {
        match = sessions.find((s) => s.id === opts.targetId);
      } else if (opts.launchId) {
        const claimedId =
          readLaunchClaim(opts.stateDir, opts.launchId) ??
          readJsonSafe<ManagedInstanceRecord>(opts.instanceFile)?.conversationId;
        match = claimedId ? sessions.find((s) => s.id === claimedId) : undefined;
      }

      if (match) {
        const merged = await updateInstanceFileLocked(opts.instanceFile, (current) => ({
          ...current,
          conversationId: match!.id,
          name: match!.name ?? current.name,
          updatedAt: new Date().toISOString(),
        }));
        if (opts.launchId) {
          const claimsRoot = join(opts.stateDir, 'launch-claims');
          const claimPath = getLaunchClaimPath(opts.stateDir, opts.launchId);
          if (isDirectChildOfRealDir(claimsRoot, claimPath)) {
            rmSync(resolve(claimPath), { force: true, maxRetries: 5, retryDelay: 20 });
          }
        }
        if (!merged) {
          throw new Error(
            'AGY_EXITED_EARLY: Antigravity exited before connecting to pi-comms — check the Antigravity window for sign-in ("agy login") or startup errors.',
          );
        }
        return { session: match, allOnline: sessions };
      }

      if (!existsSync(opts.instanceFile)) {
        throw new Error(
          'AGY_EXITED_EARLY: Antigravity exited before connecting to pi-comms — check the Antigravity window for sign-in ("agy login") or startup errors.',
        );
      }
      const rec = readJsonSafe<ManagedInstanceRecord>(opts.instanceFile);
      if (rec?.agyPid !== undefined && checkManagedPeerPid(rec.agyPid, rec, 'agy') === 'dead') {
        throw new Error(
          'AGY_EXITED_EARLY: Antigravity exited before connecting to pi-comms — check the Antigravity window for sign-in ("agy login") or startup errors.',
        );
      }

      await sleep(500);
    }

    const timeoutSec = Math.round(opts.timeoutMs / 1000);
    throw new Error(
      `AGY_CONNECT_TIMEOUT: Timed out after ${timeoutSec}s waiting for Antigravity peer "${label}" to connect — check the opened Antigravity window (you may need to complete "agy login" or check startup output).`,
    );
  } finally {
    await client.disconnect().catch(() => {});
  }
}

function readFlagValue(args: string[], i: number, flag: string): { value: string; nextIndex: number } {
  const eqPrefix = `${flag}=`;
  if (args[i].startsWith(eqPrefix)) {
    const val = args[i].slice(eqPrefix.length);
    if (!val.trim()) throw new Error(`INVALID_INPUT: ${flag}= requires a non-empty value`);
    return { value: val.trim(), nextIndex: i };
  }
  const next = args[i + 1];
  if (!next || next.startsWith('-')) {
    throw new Error(`INVALID_INPUT: ${flag} requires a value`);
  }
  return { value: next.trim(), nextIndex: i + 1 };
}

function parseTimeoutMs(raw: string): number {
  const sec = Number(raw);
  if (!Number.isFinite(sec) || sec <= 0 || sec > 600) {
    throw new Error('INVALID_INPUT: --timeout must be a number of seconds between 1 and 600');
  }
  return sec * 1000;
}

function parseSpawnArgs(argv: string[]) {
  let name: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let fresh = false;
  let askPermissions = false;
  let wait = true;
  let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  let json = false;
  const extraArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--fresh') fresh = true;
    else if (arg === '--ask-permissions') askPermissions = true;
    else if (arg === '--wait') wait = true;
    else if (arg === '--no-wait') wait = false;
    else if (arg === '--json') json = true;
    else if (arg === '--name' || arg.startsWith('--name=')) {
      const parsed = readFlagValue(argv, i, '--name');
      name = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--cwd' || arg.startsWith('--cwd=')) {
      const parsed = readFlagValue(argv, i, '--cwd');
      cwd = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const parsed = readFlagValue(argv, i, '--model');
      model = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const parsed = readFlagValue(argv, i, '--timeout');
      timeoutMs = parseTimeoutMs(parsed.value);
      i = parsed.nextIndex;
    } else {
      throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for spawn`);
    }
  }

  if (askPermissions && !extraArgs.includes('--ask-permissions')) {
    extraArgs.push('--ask-permissions');
  }
  return { name, cwd, model, fresh, askPermissions, wait, timeoutMs, json, extraArgs };
}

function parseWakeArgs(argv: string[]) {
  let target: string | undefined;
  let cwd: string | undefined;
  let model: string | undefined;
  let askPermissions = false;
  let wait = true;
  let timeoutMs = DEFAULT_WAIT_TIMEOUT_MS;
  let json = false;
  const extraArgs: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1));
      break;
    }
    if (arg === '--ask-permissions') askPermissions = true;
    else if (arg === '--wait') wait = true;
    else if (arg === '--no-wait') wait = false;
    else if (arg === '--json') json = true;
    else if (arg === '--target' || arg.startsWith('--target=')) {
      const parsed = readFlagValue(argv, i, '--target');
      target = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--cwd' || arg.startsWith('--cwd=')) {
      const parsed = readFlagValue(argv, i, '--cwd');
      cwd = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--model' || arg.startsWith('--model=')) {
      const parsed = readFlagValue(argv, i, '--model');
      model = parsed.value;
      i = parsed.nextIndex;
    } else if (arg === '--timeout' || arg.startsWith('--timeout=')) {
      const parsed = readFlagValue(argv, i, '--timeout');
      timeoutMs = parseTimeoutMs(parsed.value);
      i = parsed.nextIndex;
    } else if (!arg.startsWith('-') && !target) {
      target = arg.trim();
    } else {
      throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for wake`);
    }
  }

  if (!target) {
    throw new Error('INVALID_INPUT: wake requires a peer name or conversation UUID');
  }
  if (askPermissions && !extraArgs.includes('--ask-permissions')) {
    extraArgs.push('--ask-permissions');
  }
  return { target, cwd, model, askPermissions, wait, timeoutMs, json, extraArgs };
}

function parseStopArgs(argv: string[]) {
  let target: string | undefined;
  let all = false;
  let json = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--all') all = true;
    else if (arg === '--json') json = true;
    else if (arg === '--target' || arg.startsWith('--target=')) {
      const parsed = readFlagValue(argv, i, '--target');
      target = parsed.value;
      i = parsed.nextIndex;
    } else if (!arg.startsWith('-') && !target) {
      target = arg.trim();
    } else {
      throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for stop`);
    }
  }

  if (!all && !target) {
    throw new Error('INVALID_INPUT: stop requires a peer name/UUID or --all');
  }
  if (all && target) {
    throw new Error('INVALID_INPUT: stop accepts either a target peer or --all, not both');
  }
  return { target, all, json };
}

function parseStatusArgs(argv: string[]) {
  let json = false;
  for (const arg of argv) {
    if (arg === '--json') json = true;
    else throw new Error(`UNKNOWN_FLAG: unknown option "${arg}" for status (supported: --json)`);
  }
  return { json };
}

function classifyAgyPeerHost(
  stateDir: string,
  id: string,
  managed: ManagedInstanceRecord | undefined,
  env: NodeJS.ProcessEnv = process.env,
): { host: 'orca' | 'cli'; wakeable: boolean; orcaSessionId?: string } {
  const info = readPeerHostInfo(stateDir, id, env);
  if (info.host === 'orca') {
    return {
      host: 'orca',
      wakeable: info.wakeable,
      ...(info.orcaSessionId ? { orcaSessionId: info.orcaSessionId } : {}),
    };
  }
  return {
    host: 'cli',
    wakeable: Boolean(managed || info.wakeable),
  };
}

function toPeerItem(
  stateDir: string,
  session: SessionInfo,
  managed: ManagedInstanceRecord | undefined,
  registryRec: PeerRegistryRecord | undefined,
  env: NodeJS.ProcessEnv = process.env,
): AgyPeerStatusItem {
  const hostInfo = classifyAgyPeerHost(stateDir, session.id, managed, env);
  return {
    id: session.id,
    name: session.name || registryRec?.name || managed?.name,
    cwd: session.cwd || registryRec?.cwd || managed?.cwd,
    status: 'online',
    managed: Boolean(managed),
    host: hostInfo.host,
    wakeable: hostInfo.wakeable,
    ...(hostInfo.orcaSessionId ? { orcaSessionId: hostInfo.orcaSessionId } : {}),
    ...(managed ? { launchId: managed.launchId, ...(managed.agyPid ? { agyPid: managed.agyPid } : {}) } : {}),
    updatedAt: registryRec?.updatedAt ?? new Date(session.lastActivity).toISOString(),
  };
}

async function waitForOrcaPeerOnline(opts: {
  brokerEntryUrl: URL;
  env: NodeJS.ProcessEnv;
  targetId: string;
  targetName?: string;
  timeoutMs: number;
}): Promise<{ session: SessionInfo; allOnline: SessionInfo[] }> {
  const probeId = randomUUID();
  const client = new IntercomClient();
  const label = opts.targetName || opts.targetId;
  await connect(probeId, buildProbeRegistration(process.cwd()), client, opts.brokerEntryUrl, opts.env);
  try {
    const deadline = Date.now() + opts.timeoutMs;
    while (Date.now() < deadline) {
      const sessions = (await client.listSessions()).filter(
        (s) => s.id !== probeId && !isControlProbeSession(s),
      );
      const match = sessions.find((s) => s.id === opts.targetId);
      if (match) {
        return { session: match, allOnline: sessions };
      }
      await sleep(500);
    }
    const timeoutSec = Math.round(opts.timeoutMs / 1000);
    throw new Error(
      `ORCA_WAKE_TIMEOUT: Timed out after ${timeoutSec}s waiting for Orca chat "${label}" (${opts.targetId}) to reconnect to pi-comms after waking in Orca. Check the Orca tab; do not spawn a duplicate Terminal window.`,
    );
  } finally {
    await client.disconnect().catch(() => {});
  }
}

function validateWorkspaceCwd(cwd: string): string {
  const resolved = resolve(cwd);
  if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
    throw new Error(`INVALID_INPUT: workspace directory does not exist: ${resolved}`);
  }
  return resolved;
}

async function launchAndAwaitWake(opts: {
  deps: LauncherDeps;
  env: NodeJS.ProcessEnv;
  stateDir: string;
  intercomDir: string;
  brokerEntryUrl: URL;
  targetId: string;
  name?: string;
  requestedCwd?: string;
  savedCwd?: string;
  model?: string;
  extraArgs: string[];
  wait: boolean;
  timeoutMs: number;
  onlineSessions: SessionInfo[];
  savedPeer?: PeerRegistryRecord;
  managedInstances: ManagedInstanceRecord[];
}) {
  const existingOnline = opts.onlineSessions.find((s) => s.id === opts.targetId);
  if (existingOnline) {
    const managed = opts.managedInstances.find((m) => m.conversationId === existingOnline.id);
    return {
      ok: true,
      action: 'already_online' as const,
      peer: toPeerItem(opts.stateDir, existingOnline, managed, opts.savedPeer, opts.env),
    };
  }

  // Orca-hosted Antigravity chats live under Orca's per-chat --app-data-dir and MUST be woken
  // inside Orca via `orca agent send`, never via standalone Terminal `agy --resume`.
  // This path does NOT require standalone `agy` on PATH or a locally existing `saved.cwd`.
  const hostInfo = readPeerHostInfo(opts.stateDir, opts.targetId, opts.env);
  if (hostInfo.host === 'orca') {
    const wakeRes = await wakeOrcaPeerById(opts.stateDir, opts.targetId, {
      env: opts.env,
      bypassCooldown: true,
      allowDisconnected: true,
    });
    if (!wakeRes.ok) {
      const errCode = wakeRes.error?.includes('No active Orca chat tab found')
        ? 'ORCA_PEER_NOT_FOUND'
        : 'ORCA_WAKE_FAILED';
      throw new Error(
        `${errCode}: Could not wake Orca chat "${opts.name || opts.targetId}"${wakeRes.orcaSessionId ? ` (${wakeRes.orcaSessionId})` : ''}: ${wakeRes.error ?? 'unknown error'}. Check the tab in Orca; do not spawn a Terminal window.`,
      );
    }

    const orcaSessionId = wakeRes.orcaSessionId ?? hostInfo.orcaSessionId;
    const orcaTitle = isMeaningfulOrcaTabTitle(wakeRes.title) ? wakeRes.title!.trim() : undefined;
    const resolvedName = opts.savedPeer?.manualName
      ? opts.name
      : orcaTitle ?? opts.name;

    let updatedSaved = opts.savedPeer;
    try {
      updatedSaved = new PeerRegistry(opts.stateDir).upsert(opts.targetId, {
        enabled: true,
        host: 'orca',
        ...(orcaSessionId ? { orcaSessionId } : {}),
        ...(hostInfo.orcaAppDataHash ? { orcaAppDataHash: hostInfo.orcaAppDataHash } : {}),
        ...(orcaTitle ? { orcaTitle } : {}),
        ...(orcaTitle && !opts.savedPeer?.manualName ? { name: orcaTitle } : {}),
      });
    } catch {}

    if (!opts.wait) {
      return {
        ok: true,
        action: 'launching' as const,
        host: 'orca' as const,
        ...(orcaSessionId ? { orcaSessionId } : {}),
        peer: {
          id: opts.targetId,
          ...(resolvedName ? { name: resolvedName } : {}),
          ...(opts.savedCwd ? { cwd: opts.savedCwd } : {}),
          status: 'offline' as const,
          managed: false,
          host: 'orca' as const,
          wakeable: true,
          ...(orcaSessionId ? { orcaSessionId } : {}),
        },
      };
    }

    const { session } = await waitForOrcaPeerOnline({
      brokerEntryUrl: opts.brokerEntryUrl,
      env: opts.env,
      targetId: opts.targetId,
      targetName: resolvedName,
      timeoutMs: opts.timeoutMs,
    });
    return {
      ok: true,
      action: 'woken' as const,
      host: 'orca' as const,
      ...(orcaSessionId ? { orcaSessionId } : {}),
      peer: toPeerItem(opts.stateDir, session, undefined, updatedSaved, opts.env),
    };
  }

  const requestedPermissionMode: 'autonomous' | 'ask' = opts.extraArgs.includes('--ask-permissions')
    ? 'ask'
    : 'autonomous';
  const pending = opts.managedInstances.find((m) => m.conversationId === opts.targetId);
  if (pending) {
    const pendingPermissionMode = pending.permissionMode ?? requestedPermissionMode;
    if (!opts.wait) {
      return {
        ok: true,
        action: 'launching' as const,
        permissionMode: pendingPermissionMode,
        launchId: pending.launchId,
        peer: {
          id: opts.targetId,
          ...(opts.name ? { name: opts.name } : pending.name ? { name: pending.name } : {}),
          cwd: pending.cwd,
          status: 'offline' as const,
          managed: true,
          launchId: pending.launchId,
        },
      };
    }
    const { session } = await waitForPeerOnline({
      brokerEntryUrl: opts.brokerEntryUrl,
      env: opts.env,
      stateDir: opts.stateDir,
      targetId: opts.targetId,
      targetName: opts.name ?? pending.name,
      instanceFile: getInstanceFilePath(opts.stateDir, pending.launchId),
      timeoutMs: opts.timeoutMs,
    });
    const latest = readJsonSafe<ManagedInstanceRecord>(getInstanceFilePath(opts.stateDir, pending.launchId)) ?? pending;
    return {
      ok: true,
      action: 'woken' as const,
      permissionMode: latest.permissionMode ?? pendingPermissionMode,
      peer: toPeerItem(opts.stateDir, session, latest, opts.savedPeer, opts.env),
    };
  }

  // Fail-closed safety invariant for standalone CLI wake: never invoke `agy --resume <id>` unless
  // `~/.gemini/antigravity-cli/brain/<id>` actually exists on disk, because standalone `agy --resume`
  // would silently create a brand-new blank ghost session with a random UUID.
  const cliBrain = inspectCliAgyBrain(opts.targetId, opts.env);
  if (!cliBrain.sessionExists) {
    throw new Error(
      `CLI_SESSION_NOT_FOUND: No Antigravity CLI session "${opts.targetId}" exists in ${cliBrain.brainDir}. Refusing to run "agy --resume" because standalone agy would create a blank ghost session.`,
    );
  }

  const agyBin = verifyAgyBinary(opts.env);
  const pluginState = opts.deps.ensurePluginInstalled(opts.env);
  const wakeCwd = opts.savedCwd
    ? validateWorkspaceCwd(opts.savedCwd)
    : validateWorkspaceCwd(opts.requestedCwd ?? process.cwd());

  const launched = await launchInVisibleTerminal({
    stateDir: opts.stateDir,
    intercomDir: opts.intercomDir,
    cliPath: opts.deps.cliPath,
    agyBin,
    cwd: wakeCwd,
    name: opts.name,
    resumeId: opts.targetId,
    model: opts.model,
    extraArgs: opts.extraArgs,
    env: opts.env,
  });

  const launchedPermissionMode = launched.record.permissionMode ?? requestedPermissionMode;
  if (!opts.wait) {
    return {
      ok: true,
      action: 'launching' as const,
      pluginState,
      permissionMode: launchedPermissionMode,
      launchId: launched.launchId,
      peer: {
        id: opts.targetId,
        ...(opts.name ? { name: opts.name } : {}),
        cwd: launched.record.cwd,
        status: 'offline' as const,
        managed: true,
        launchId: launched.launchId,
      },
    };
  }

  const { session } = await waitForPeerOnline({
    brokerEntryUrl: opts.brokerEntryUrl,
    env: opts.env,
    stateDir: opts.stateDir,
    targetId: opts.targetId,
    targetName: opts.name,
    instanceFile: launched.instanceFile,
    timeoutMs: opts.timeoutMs,
  });
  const latest = readJsonSafe<ManagedInstanceRecord>(launched.instanceFile) ?? launched.record;
  return {
    ok: true,
    action: 'woken' as const,
    pluginState,
    permissionMode: latest.permissionMode ?? launchedPermissionMode,
    peer: toPeerItem(opts.stateDir, session, latest, opts.savedPeer, opts.env),
  };
}

/**
 * Runs `pi-comms-agy spawn` — ensures plugin install, reuses an online peer in the same workspace or opens a new window.
 */
export async function runAgySpawn(
  argv: string[],
  deps: LauncherDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ payload: Record<string, unknown>; json: boolean }> {
  const opts = parseSpawnArgs(argv);
  const agyBin = verifyAgyBinary(env);
  const pluginState = deps.ensurePluginInstalled(env);
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const stateDir = resolveAgyStateDir(env);
  const brokerEntryUrl = resolveBrokerEntryUrl(import.meta.url);
  const spawnCwd = validateWorkspaceCwd(opts.cwd ?? process.cwd());
  const canonicalSpawnCwd = realpathOrResolve(spawnCwd);

  const payload = await withLaunchLock(join(stateDir, 'agy-launch.lock'), async () => {
    const managedInstances = pruneStaleInstances(stateDir);
    await reconcileLaunchClaims(stateDir, managedInstances);
    const { sessions: onlineSessions } = await queryOnlineSessions(brokerEntryUrl, env, { startBrokerIfMissing: true });
    const registry = new PeerRegistry(stateDir);
    const savedPeers = registry.list();
    const savedById = new Map(savedPeers.map((p) => [p.conversationId, p]));
    const onlineAgySessions = onlineSessions.filter((s) => isAgySession(s, savedById));
    const sameCwdSaved = savedPeers.filter(
      (p) => p.enabled && p.cwd && pathsEqual(realpathOrResolve(p.cwd), canonicalSpawnCwd),
    );
    const label = opts.name ?? pickAutoPeerName(onlineSessions, sameCwdSaved, managedInstances);

    if (!opts.fresh) {
      const onlineMatches = onlineAgySessions.filter(
        (s) => s.name === label && Boolean(s.cwd) && pathsEqual(realpathOrResolve(s.cwd!), canonicalSpawnCwd),
      );
      if (onlineMatches.length > 1) {
        throw new Error(
          `AMBIGUOUS_PEER: multiple online Antigravity peers in ${spawnCwd} share "${label}": ${onlineMatches
            .map((m) => formatAgyCandidate({ id: m.id, name: m.name, status: 'online', cwd: m.cwd }))
            .join('; ')}. Use "wake <uuid>" or pass --fresh.`,
        );
      }
      const existingOnline = onlineMatches[0];
      if (existingOnline) {
        const managed = managedInstances.find((m) => m.conversationId === existingOnline.id);
        const saved = registry.get(existingOnline.id);
        return {
          ok: true,
          action: 'already_online' as const,
          pluginState,
          peer: toPeerItem(stateDir, existingOnline, managed, saved, env),
        };
      }

      const pendingMatches = managedInstances.filter(
        (m) => !m.conversationId && m.name === label && pathsEqual(realpathOrResolve(m.cwd), canonicalSpawnCwd),
      );
      if (pendingMatches.length > 1) {
        throw new Error(
          `AMBIGUOUS_PEER: multiple pending Antigravity launches in ${spawnCwd} share "${label}": ${pendingMatches
            .map((m) => formatAgyCandidate({ id: m.launchId, name: m.name, status: 'launching', cwd: m.cwd }))
            .join('; ')}. Pass --fresh.`,
        );
      }
      if (pendingMatches.length === 1) {
        const pending = pendingMatches[0];
        const fallbackMode: 'autonomous' | 'ask' = opts.extraArgs.includes('--ask-permissions') ? 'ask' : 'autonomous';
        const permissionMode = pending.permissionMode ?? fallbackMode;
        if (!opts.wait) {
          return {
            ok: true,
            action: 'launching' as const,
            pluginState,
            permissionMode,
            launchId: pending.launchId,
            name: label,
            cwd: pending.cwd,
          };
        }
        const { session } = await waitForPeerOnline({
          brokerEntryUrl,
          env,
          stateDir,
          launchId: pending.launchId,
          targetName: label,
          instanceFile: getInstanceFilePath(stateDir, pending.launchId),
          timeoutMs: opts.timeoutMs,
        });
        const latest = readJsonSafe<ManagedInstanceRecord>(getInstanceFilePath(stateDir, pending.launchId)) ?? pending;
        const saved = registry.get(session.id);
        return {
          ok: true,
          action: 'already_online' as const,
          pluginState,
          permissionMode: latest.permissionMode ?? permissionMode,
          peer: toPeerItem(stateDir, session, latest, saved, env),
        };
      }
    }

    const launched = await launchInVisibleTerminal({
      stateDir,
      intercomDir,
      cliPath: deps.cliPath,
      agyBin,
      cwd: spawnCwd,
      name: label,
      model: opts.model,
      extraArgs: opts.extraArgs,
      env,
    });
    const permissionMode =
      launched.record.permissionMode ?? (opts.extraArgs.includes('--ask-permissions') ? 'ask' : 'autonomous');

    if (!opts.wait) {
      return {
        ok: true,
        action: 'launching' as const,
        pluginState,
        permissionMode,
        launchId: launched.launchId,
        name: label,
        cwd: canonicalSpawnCwd,
      };
    }

    const { session, allOnline } = await waitForPeerOnline({
      brokerEntryUrl,
      env,
      stateDir,
      launchId: launched.launchId,
      targetName: label,
      instanceFile: launched.instanceFile,
      timeoutMs: opts.timeoutMs,
    });
    const latest = readJsonSafe<ManagedInstanceRecord>(launched.instanceFile) ?? launched.record;
    const saved = registry.get(session.id);
    const peerItem = toPeerItem(stateDir, session, latest, saved, env);
    const duplicateOnlineName = Boolean(
      peerItem.name && allOnline.some((s) => s.id !== session.id && s.name === peerItem.name),
    );
    return {
      ok: true,
      action: 'spawned' as const,
      pluginState,
      permissionMode,
      ...(duplicateOnlineName ? { duplicateOnlineName: true } : {}),
      peer: peerItem,
    };
  }, Math.max(65_000, opts.timeoutMs + 5_000));
  return { payload, json: opts.json };
}

export async function cmdSpawn(argv: string[], deps: LauncherDeps, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { payload, json } = await runAgySpawn(argv, deps, env);
  printSpawnResult(payload, json);
}

/**
 * Runs `pi-comms-agy wake` — reopens an existing saved peer conversation in a visible terminal window.
 */
export async function runAgyWake(
  argv: string[],
  deps: LauncherDeps,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ payload: Record<string, unknown>; json: boolean }> {
  const opts = parseWakeArgs(argv);
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const stateDir = resolveAgyStateDir(env);
  const brokerEntryUrl = resolveBrokerEntryUrl(import.meta.url);

  const payload = await withLaunchLock(join(stateDir, 'agy-launch.lock'), async () => {
    const managedInstances = pruneStaleInstances(stateDir);
    await reconcileLaunchClaims(stateDir, managedInstances);
    const registry = new PeerRegistry(stateDir);
    const savedPeers = registry.list();
    const savedById = new Map(savedPeers.map((p) => [p.conversationId, p]));
    const { sessions: onlineSessions } = await queryOnlineSessions(brokerEntryUrl, env, { startBrokerIfMissing: true });
    const onlineAgySessions = onlineSessions.filter((s) => isAgySession(s, savedById));

    const candidatesById = new Map<
      string,
      {
        id: string;
        name?: string;
        cwd?: string;
        status: 'online' | 'offline';
        saved?: PeerRegistryRecord;
      }
    >();
    for (const savedPeer of savedPeers) {
      if (!savedPeer.enabled) continue;
      candidatesById.set(savedPeer.conversationId, {
        id: savedPeer.conversationId,
        ...(savedPeer.name ? { name: savedPeer.name } : {}),
        ...(savedPeer.cwd ? { cwd: savedPeer.cwd } : {}),
        status: 'offline',
        saved: savedPeer,
      });
    }
    for (const s of onlineAgySessions) {
      const prev = candidatesById.get(s.id);
      candidatesById.set(s.id, {
        id: s.id,
        name: s.name || prev?.name,
        cwd: s.cwd || prev?.cwd,
        status: 'online',
        ...(prev?.saved ? { saved: prev.saved } : {}),
      });
    }

    const query = opts.target.trim();
    const isUuid = UUID_RE.test(query);
    const matches = [...candidatesById.values()].filter((c) => (isUuid ? c.id === query : c.name === query));
    if (matches.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple Antigravity peers match "${query}": ${matches
          .map((m) => formatAgyCandidate(m))
          .join('; ')}. Pass an exact conversation UUID.`,
      );
    }
    if (matches.length === 0) {
      throw new Error(`PEER_NOT_FOUND: no saved or online pi-comms Antigravity peer matching "${query}".`);
    }

    const chosen = matches[0];
    const targetId = chosen.id;
    const saved = chosen.saved ?? registry.get(targetId);
    const wakeName = saved?.name ?? chosen.name;
    const existingCwd = chosen.cwd || saved?.cwd;
    if (opts.cwd?.trim() && existingCwd) {
      const requestedCwd = validateWorkspaceCwd(opts.cwd);
      if (!pathsEqual(realpathOrResolve(requestedCwd), realpathOrResolve(existingCwd))) {
        throw new Error(
          `INVALID_INPUT: action "wake" must target Antigravity peer "${wakeName || targetId}" in its workspace (${existingCwd}); omit "cwd" or use "spawn" to start a new peer in ${requestedCwd}.`,
        );
      }
    }

    return launchAndAwaitWake({
      deps,
      env,
      stateDir,
      intercomDir,
      brokerEntryUrl,
      targetId,
      name: wakeName,
      requestedCwd: opts.cwd,
      savedCwd: saved?.cwd,
      model: opts.model,
      extraArgs: opts.extraArgs,
      wait: opts.wait,
      timeoutMs: opts.timeoutMs,
      onlineSessions: onlineAgySessions,
      savedPeer: saved,
      managedInstances,
    });
  }, Math.max(65_000, opts.timeoutMs + 5_000));
  return { payload, json: opts.json };
}

export async function cmdWake(argv: string[], deps: LauncherDeps, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { payload, json } = await runAgyWake(argv, deps, env);
  printSpawnResult(payload, json);
}

/**
 * Runs `pi-comms-agy status` — reads live broker status (without starting broker) + saved registry + managed PIDs.
 */
export async function runAgyStatus(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
  statusOpts: { skipPrune?: boolean } = {},
): Promise<{ payload: { ok: true; brokerOnline: boolean; peers: AgyPeerStatusItem[] }; json: boolean }> {
  const opts = parseStatusArgs(argv);
  const stateDir = resolveAgyStateDir(env);
  const brokerEntryUrl = resolveBrokerEntryUrl(import.meta.url);
  const managedInstances = statusOpts.skipPrune
    ? readManagedInstances(stateDir).filter((inst) => isManagedInstanceLive(inst))
    : pruneStaleInstances(stateDir);
  if (!statusOpts.skipPrune) {
    await reconcileLaunchClaims(stateDir, managedInstances);
  }
  const { brokerOnline, sessions: onlineSessions } = await queryOnlineSessions(brokerEntryUrl, env, {
    startBrokerIfMissing: false,
  });
  const registry = new PeerRegistry(stateDir);
  const savedPeers = registry.list();
  const savedById = new Map(savedPeers.map((p) => [p.conversationId, p]));
  const managedByConvId = new Map<string, ManagedInstanceRecord>();
  for (const inst of managedInstances) {
    if (inst.conversationId) managedByConvId.set(inst.conversationId, inst);
  }

  const items: AgyPeerStatusItem[] = [];
  const seenIds = new Set<string>();
  const matchedLaunchIds = new Set<string>();

  for (const s of onlineSessions) {
    if (!isAgySession(s, savedById)) continue;
    const saved = savedById.get(s.id);
    const managed = managedByConvId.get(s.id);
    if (managed) matchedLaunchIds.add(managed.launchId);
    seenIds.add(s.id);
    items.push(toPeerItem(stateDir, s, managed, saved, env));
  }

  for (const peer of savedPeers) {
    if (!peer.enabled || seenIds.has(peer.conversationId)) continue;
    const managed = managedByConvId.get(peer.conversationId);
    if (managed) matchedLaunchIds.add(managed.launchId);
    seenIds.add(peer.conversationId);
    const hostInfo = classifyAgyPeerHost(stateDir, peer.conversationId, managed, env);
    items.push({
      id: peer.conversationId,
      ...(peer.name ? { name: peer.name } : managed?.name ? { name: managed.name } : {}),
      ...(peer.cwd ? { cwd: peer.cwd } : managed?.cwd ? { cwd: managed.cwd } : {}),
      status: 'offline',
      managed: Boolean(managed),
      host: hostInfo.host,
      wakeable: hostInfo.wakeable,
      ...(hostInfo.orcaSessionId ? { orcaSessionId: hostInfo.orcaSessionId } : {}),
      ...(managed ? { launchId: managed.launchId } : {}),
      ...(managed?.agyPid ? { agyPid: managed.agyPid } : {}),
      updatedAt: managed?.updatedAt ?? peer.updatedAt,
    });
  }

  for (const inst of managedInstances) {
    if ((inst.conversationId && seenIds.has(inst.conversationId)) || matchedLaunchIds.has(inst.launchId)) continue;
    items.push({
      id: inst.conversationId ?? inst.launchId,
      ...(inst.name ? { name: inst.name } : {}),
      cwd: inst.cwd,
      status: 'offline',
      managed: true,
      launchId: inst.launchId,
      ...(inst.agyPid ? { agyPid: inst.agyPid } : {}),
      updatedAt: inst.updatedAt ?? inst.startedAt,
    });
  }

  const payload = { ok: true as const, brokerOnline, peers: items };
  return { payload, json: opts.json };
}

export async function cmdStatus(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { payload, json } = await runAgyStatus(argv, env);
  const { brokerOnline, peers: items } = payload;
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }

  console.log(`Broker: ${brokerOnline ? 'online' : 'offline'}`);
  if (items.length === 0) {
    console.log('No Antigravity peers online or saved.');
    return;
  }
  console.log('ID                                    STATUS   MANAGED  NAME');
  for (const item of items) {
    const tag = item.managed ? 'yes' : 'no';
    console.log(`${item.id.padEnd(36)}  ${item.status.padEnd(7)}  ${tag.padEnd(7)}  ${item.name || '(unnamed)'}`);
  }
}

async function stopSingleInstance(stateDir: string, inst: ManagedInstanceRecord): Promise<{
  launchId: string;
  id?: string;
  name?: string;
  forcedKill: boolean;
}> {
  const instanceFile = getInstanceFilePath(stateDir, inst.launchId);
  const cancelFile = `${instanceFile}.cancel`;
  let cancelWritten = false;
  try {
    writeFileSync(cancelFile, String(Date.now()), { mode: 0o600 });
    cancelWritten = true;
  } catch {}
  const latest = readJsonSafe<ManagedInstanceRecord>(instanceFile) ?? inst;

  const launcherState = checkManagedPeerPid(latest.launcherPid, latest, 'launcher');
  const agyState = checkManagedPeerPid(latest.agyPid, latest, 'agy');
  const tracked: Array<{ pid: number; role: 'launcher' | 'agy' }> = [];
  const unconfirmed: Array<{ pid: number; role: 'launcher' | 'agy' }> = [];
  if (latest.launcherPid) {
    if (launcherState === 'alive') tracked.push({ pid: latest.launcherPid, role: 'launcher' });
    else if (launcherState === 'unknown') unconfirmed.push({ pid: latest.launcherPid, role: 'launcher' });
  }
  if (latest.agyPid && latest.agyPid !== latest.launcherPid) {
    if (agyState === 'alive') tracked.push({ pid: latest.agyPid, role: 'agy' });
    else if (agyState === 'unknown') unconfirmed.push({ pid: latest.agyPid, role: 'agy' });
  }
  const allCandidates = [...tracked, ...unconfirmed];

  if (tracked.length === 0 && unconfirmed.length > 0) {
    if (cancelWritten) {
      try {
        rmSync(cancelFile, { force: true });
      } catch {}
    }
    throw new Error(
      `STOP_FAILED: managed Antigravity process (${unconfirmed.map((u) => u.pid).join(', ')}) could not be verified for termination; instance record retained.`,
    );
  }

  if (allCandidates.length === 0) {
    if (!cancelWritten) {
      throw new Error(
        `STOP_FAILED: could not publish cancellation marker for pending Antigravity launch (${latest.launchId}); instance record retained.`,
      );
    }
    await cleanupInstanceFilesLocked(stateDir, latest, true);
    return { launchId: latest.launchId, id: latest.conversationId, name: latest.name, forcedKill: false };
  }

  if (process.platform === 'win32') {
    const primaryPid = launcherState === 'alive' ? latest.launcherPid : agyState === 'alive' ? latest.agyPid : undefined;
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
        await cleanupInstanceFilesLocked(stateDir, latest);
        return { launchId: latest.launchId, id: latest.conversationId, name: latest.name, forcedKill };
      }
      await sleep(50);
    }

    for (const item of allCandidates) {
      if (checkManagedPeerPid(item.pid, latest, item.role) === 'alive') {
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
      .filter((t) => checkManagedPeerPid(t.pid, latest, t.role) !== 'dead')
      .map((t) => t.pid);
    if (remaining.length > 0) {
      if (cancelWritten) {
        try {
          rmSync(cancelFile, { force: true });
        } catch {}
      }
      throw new Error(
        `STOP_FAILED: managed Antigravity process (${remaining.join(', ')}) did not exit; instance record retained.`,
      );
    }
    await cleanupInstanceFilesLocked(stateDir, latest);
    return { launchId: latest.launchId, id: latest.conversationId, name: latest.name, forcedKill };
  }

  if (launcherState === 'alive' && latest.launcherPid) {
    try {
      process.kill(latest.launcherPid, 'SIGTERM');
    } catch {}
  } else if (agyState === 'alive' && latest.agyPid) {
    try {
      process.kill(latest.agyPid, 'SIGTERM');
    } catch {}
  }

  const deadline = Date.now() + 4000;
  while (Date.now() < deadline) {
    if (allCandidates.every((t) => !isPidAlive(t.pid))) {
      await cleanupInstanceFilesLocked(stateDir, latest);
      return { launchId: latest.launchId, id: latest.conversationId, name: latest.name, forcedKill: false };
    }
    await sleep(50);
  }

  let forcedKill = false;
  for (const item of allCandidates) {
    if (checkManagedPeerPid(item.pid, latest, item.role) === 'alive') {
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
    .filter((t) => checkManagedPeerPid(t.pid, latest, t.role) !== 'dead')
    .map((t) => t.pid);
  if (remaining.length > 0) {
    if (cancelWritten) {
      try {
        rmSync(cancelFile, { force: true });
      } catch {}
    }
    throw new Error(
      `STOP_FAILED: managed Antigravity process (${remaining.join(', ')}) did not exit; instance record retained.`,
    );
  }
  await cleanupInstanceFilesLocked(stateDir, latest);
  return { launchId: latest.launchId, id: latest.conversationId, name: latest.name, forcedKill };
}

/**
 * Runs `pi-comms-agy stop` — cleanly stops managed Antigravity peer windows and removes tracking files.
 */
export async function runAgyStop(
  argv: string[],
  env: NodeJS.ProcessEnv = process.env,
): Promise<{
  payload: { ok: true; action: 'stopped'; stopped: Array<{ launchId: string; id?: string; name?: string; forcedKill?: boolean }> };
  json: boolean;
}> {
  const opts = parseStopArgs(argv);
  const stateDir = resolveAgyStateDir(env);
  const instances = pruneStaleInstances(stateDir);
  await reconcileLaunchClaims(stateDir, instances);

  let targets: ManagedInstanceRecord[];
  if (opts.all) {
    targets = instances;
  } else {
    const query = opts.target!.trim();
    const isUuid = UUID_RE.test(query);
    const registry = new PeerRegistry(stateDir);
    const savedById = new Map(registry.list().map((p) => [p.conversationId, p]));
    const { sessions: onlineSessions } = await queryOnlineSessions(resolveBrokerEntryUrl(import.meta.url), env, {
      startBrokerIfMissing: false,
    });
    const onlineAgySessions = onlineSessions.filter((s) => isAgySession(s, savedById));
    const onlineById = new Map(onlineAgySessions.map((s) => [s.id, s]));
    const instanceName = (inst: ManagedInstanceRecord): string | undefined =>
      (inst.conversationId
        ? onlineById.get(inst.conversationId)?.name ?? savedById.get(inst.conversationId)?.name
        : undefined) ?? inst.name;

    if (isUuid) {
      targets = instances.filter((inst) => inst.conversationId === query || inst.launchId === query);
    } else {
      targets = instances.filter((inst) => instanceName(inst) === query);
    }

    if (targets.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple managed Antigravity peers match "${query}": ${targets
          .map((t) =>
            formatAgyCandidate({
              id: t.conversationId || t.launchId,
              name: instanceName(t),
              status: 'online',
              cwd: t.cwd,
            }),
          )
          .join('; ')}.`,
      );
    }

    if (targets.length === 0) {
      const unmanagedMatches = onlineAgySessions.filter((s) =>
        isUuid ? s.id === query : s.name === query || savedById.get(s.id)?.name === query,
      );
      if (unmanagedMatches.length > 1) {
        throw new Error(
          `AMBIGUOUS_PEER: multiple unmanaged online Antigravity peers match "${query}": ${unmanagedMatches
            .map((s) => formatAgyCandidate({ id: s.id, name: s.name || savedById.get(s.id)?.name, status: 'online', cwd: s.cwd }))
            .join('; ')}.`,
        );
      }
      if (unmanagedMatches.length === 1) {
        const unmanagedOnline = unmanagedMatches[0];
        throw new Error(
          `PEER_NOT_MANAGED: Antigravity peer "${query}" is online (${unmanagedOnline.id}) but was not spawned by pi-comms (cannot stop an unmanaged window remotely).`,
        );
      }
      throw new Error(`PEER_NOT_FOUND: no running managed Antigravity peer matching "${query}".`);
    }
  }

  const stopped = [];
  for (const inst of targets) {
    stopped.push(await stopSingleInstance(stateDir, inst));
  }

  const payload = { ok: true as const, action: 'stopped' as const, stopped };
  return { payload, json: opts.json };
}

export async function cmdStop(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const { payload, json } = await runAgyStop(argv, env);
  const { stopped } = payload;
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  if (stopped.length === 0) {
    console.log('No running managed Antigravity peers.');
    return;
  }
  for (const item of stopped) {
    console.log(`Stopped ${item.name || item.id || item.launchId}${item.forcedKill ? ' (forced)' : ''}.`);
  }
}

function printSpawnResult(payload: Record<string, unknown>, json: boolean): void {
  if (json) {
    console.log(JSON.stringify(payload, null, 2));
    return;
  }
  const peer = payload.peer as AgyPeerStatusItem | undefined;
  const label = peer?.name || peer?.id || (payload.name as string) || 'Antigravity peer';
  if (payload.action === 'already_online') {
    console.log(`${label} (${peer?.id}) is already online.`);
  } else if (payload.action === 'woken') {
    console.log(`Woke ${label} (${peer?.id}) in a visible window [${peer?.cwd ?? ''}].`);
  } else if (payload.action === 'launching') {
    console.log(`Launching ${label} in a visible window (${payload.launchId}).`);
  } else {
    console.log(`Spawned ${label} (${peer?.id}) in a visible window [${peer?.cwd ?? ''}].`);
  }
}
