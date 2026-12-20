import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, win32 as win32Path } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAgentDirPath, getIntercomDirPath } from '../../transport/broker/paths.ts';

export const TEMP_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export function assertSupportedPlatform(_feature = 'Antigravity pi-comms plugin'): void {
  // Windows, macOS, and Linux are all supported.
}

export function getHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

export function getEnvPath(env: NodeJS.ProcessEnv = process.env): string {
  if (typeof env.PATH === 'string') return env.PATH;
  const matchedKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH');
  return matchedKey ? env[matchedKey] || '' : '';
}

export function isWithinDir(
  parentDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const parent = resolve(parentDir);
  const target = resolve(targetPath);
  const rel = relative(
    platform === 'win32' ? parent.toLowerCase() : parent,
    platform === 'win32' ? target.toLowerCase() : target,
  );
  return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
}

export function isDirectChildOfRealDir(
  rootDir: string,
  targetPath: string,
  platform: NodeJS.Platform = process.platform,
): boolean {
  const resolvedRoot = resolve(rootDir);
  const resolvedTarget = resolve(targetPath);
  if (!isWithinDir(resolvedRoot, resolvedTarget, platform)) return false;
  if (!pathsEqual(dirname(resolvedTarget), resolvedRoot, platform)) return false;
  try {
    const stat = lstatSync(resolvedRoot);
    return stat.isDirectory() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function isRegularFileNoSymlink(filePath: string): boolean {
  try {
    const stat = lstatSync(filePath);
    return stat.isFile() && !stat.isSymbolicLink();
  } catch {
    return false;
  }
}

export function pathsEqual(a: string, b: string, platform: NodeJS.Platform = process.platform): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  return platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isRunnableFile(filePath: string, platform: NodeJS.Platform = process.platform): boolean {
  try {
    accessSync(filePath, platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveSystemBin(
  name: string,
  fallbacks: string[],
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const pathDirs = getEnvPath(env).split(delimiter).filter(Boolean);
  const names =
    platform === 'win32' && !/\.[A-Za-z0-9]+$/.test(name)
      ? [`${name}.exe`, `${name}.cmd`, `${name}.bat`, name]
      : [name];
  for (const dir of pathDirs) {
    for (const candidateName of names) {
      const candidate = join(dir, candidateName);
      if (isRunnableFile(candidate, platform)) return candidate;
    }
  }
  for (const fallback of fallbacks) {
    if (isRunnableFile(fallback, platform)) return fallback;
  }
  return name;
}

export function resolveTempRunDir(
  agyPid: number = process.ppid,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const override = env.PI_COMMS_AGY_RUN_DIR?.trim();
  if (override) {
    if (!isAbsolute(override)) throw new Error('PI_COMMS_AGY_RUN_DIR must be an absolute path');
    const candidate = join(resolve(override), `pc-agy-${agyPid}`);
    if (platform !== 'win32' && Buffer.byteLength(join(candidate, 'ipc.sock'), 'utf8') >= 100) {
      throw new Error(`RUN_DIR_PATH_TOO_LONG: socket path under ${candidate} exceeds 99 bytes`);
    }
    return candidate;
  }
  if (platform === 'win32') {
    const base = env.TEMP?.trim() || env.TMP?.trim() || env.TMPDIR?.trim() || tmpdir();
    return join(resolve(base), `pc-agy-${agyPid}`);
  }
  // Use a stable short per-user directory under /tmp on POSIX so hosts/wrappers
  // (such as Orca per-run TMPDIR sandboxes) never split hook.js and mcp.js.
  const uid = typeof process.getuid === 'function' ? String(process.getuid()) : 'u';
  return join('/tmp', `pc-agy-${uid}-${agyPid}`);
}

function assertPrivateDirOwnership(dirPath: string): void {
  const stat = lstatSync(dirPath);
  if (stat.isSymbolicLink() || !stat.isDirectory()) {
    throw new Error(`UNSAFE_RUN_DIR: ${dirPath} must be a real directory, not a symlink`);
  }
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) {
    throw new Error(`UNSAFE_RUN_DIR: ${dirPath} is owned by uid ${stat.uid}, expected ${process.getuid()}`);
  }
}

export function ensurePrivateDir(dirPath: string): string {
  let preExisting = true;
  try {
    lstatSync(dirPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') preExisting = false;
    else throw err;
  }
  if (preExisting) {
    assertPrivateDirOwnership(dirPath);
  }
  mkdirSync(dirPath, { recursive: true, mode: TEMP_DIR_MODE });
  assertPrivateDirOwnership(dirPath);
  if (process.platform !== 'win32') {
    chmodSync(dirPath, TEMP_DIR_MODE);
  }
  return dirPath;
}

export function getTempRunFiles(runDir: string, platform: NodeJS.Platform = process.platform) {
  const pipeHash =
    platform === 'win32'
      ? createHash('sha256').update(resolve(runDir).toLowerCase()).digest('hex').slice(0, 24)
      : '';
  return {
    runDir,
    bootstrapPath: join(runDir, 'bootstrap.mjs'),
    credSockPath: platform === 'win32' ? `\\\\.\\pipe\\pi-comms-agy-cred-${pipeHash}` : join(runDir, 'cred.sock'),
    ipcSockPath: platform === 'win32' ? `\\\\.\\pipe\\pi-comms-agy-ipc-${pipeHash}` : join(runDir, 'ipc.sock'),
    hookEventsPath: join(runDir, 'hook-events.jsonl'),
    mcpStatePath: join(runDir, 'mcp-state.json'),
    hostModePath: join(runDir, 'host-mode.json'),
  };
}

export function resolveAgyStateDir(env: NodeJS.ProcessEnv = process.env): string {
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  return join(intercomDir, 'agy-state');
}

export function resolveBrokerEntryUrl(moduleUrl: string = import.meta.url): URL {
  const here = dirname(fileURLToPath(moduleUrl));
  const candidates = [
    join(here, 'transport/broker/broker.js'),
    join(here, 'broker.js'),
    join(here, '../transport/broker/broker.js'),
    join(here, '../../dist/transport/broker/broker.js'),
    join(here, '../../../dist/transport/broker/broker.js'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) {
      return pathToFileURL(resolve(candidate));
    }
  }
  return new URL('../transport/broker/broker.js', moduleUrl);
}

export function shellSingleQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function psSingleQuote(value: string): string {
  return `'${value.replace(/'/g, "''")}'`;
}

export function formatWinCmdCommandLine(bin: string, args: string[]): string {
  for (const part of [bin, ...args]) {
    if (/["%\r\n\0!]/.test(part)) {
      throw new Error(
        'UNSAFE_CMD_WRAPPER: Windows .cmd/.bat wrappers cannot safely accept quotes, %, !, newlines, NUL bytes, or >8000-char arguments; configure PI_COMMS_AGY_BIN, PI_COMMS_PI_BIN, or ANTIGRAVITY_AGENTAPI_EXE to point directly to the native .exe or .js/.mjs binary.',
      );
    }
  }
  const quoteArg = (value: string, forceQuote = false): string => {
    if (!forceQuote && value.length > 0 && !/[\s&|<>^()=,;]/.test(value)) {
      return value;
    }
    // Double trailing backslashes so CommandLineToArgvW never treats \" as a literal quote.
    const escaped = value.replace(/(\\+)$/, '$1$1');
    return `"${escaped}"`;
  };
  const joined = [quoteArg(bin, true), ...args.map((arg) => quoteArg(arg, arg.length === 0))].join(' ');
  const full = `"${joined}"`;
  if (full.length > 8000) {
    throw new Error(
      'UNSAFE_CMD_WRAPPER: Windows .cmd/.bat wrappers cannot safely accept quotes, %, !, newlines, NUL bytes, or >8000-char arguments; configure PI_COMMS_AGY_BIN, PI_COMMS_PI_BIN, or ANTIGRAVITY_AGENTAPI_EXE to point directly to the native .exe or .js/.mjs binary.',
    );
  }
  return full;
}

export interface WinSpawnSpec {
  command: string;
  args: string[];
  windowsVerbatimArguments?: boolean;
}

export function resolveWinSpawnSpec(
  bin: string,
  args: string[],
  platform: NodeJS.Platform = process.platform,
): WinSpawnSpec {
  if (platform === 'win32') {
    if (/\.(?:mjs|js|cjs)$/i.test(bin)) {
      return { command: process.execPath, args: [bin, ...args] };
    }
    if (/\.(?:cmd|bat)$/i.test(bin)) {
      return {
        command: process.env.ComSpec?.trim() || 'cmd.exe',
        args: ['/d', '/s', '/c', formatWinCmdCommandLine(bin, args)],
        windowsVerbatimArguments: true,
      };
    }
  }
  return { command: bin, args };
}

export function formatBootstrapCommand(
  nodeBin: string,
  bootstrapPath: string,
  credEndpoint: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (platform !== 'win32') {
    return `${shellSingleQuote(nodeBin)} ${shellSingleQuote(bootstrapPath)} ${shellSingleQuote(credEndpoint)}`;
  }
  const hasShellSensitiveChars = (v: string) => /[$`%"\r\n]/.test(v);
  const nodeBase = basename(nodeBin).toLowerCase();
  const nodeIsBareOrOnPath =
    nodeBin.toLowerCase() === 'node' ||
    nodeBin.toLowerCase() === 'node.exe' ||
    ((nodeBase === 'node' || nodeBase === 'node.exe') &&
      resolveSystemBin('node', [], env, 'win32') !== 'node');
  if (nodeIsBareOrOnPath && !hasShellSensitiveChars(bootstrapPath) && !hasShellSensitiveChars(credEndpoint)) {
    return `node "${bootstrapPath}" "${credEndpoint}"`;
  }
  return `& ${psSingleQuote(nodeBin)} ${psSingleQuote(bootstrapPath)} ${psSingleQuote(credEndpoint)}`;
}

export function resolveNodeBin(): string {
  const base = basename(process.execPath).toLowerCase();
  return base === 'node' || base === 'node.exe' ? process.execPath : 'node';
}

export function resolveAgyBin(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  const configured = env.PI_COMMS_AGY_BIN?.trim() || env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (configured) return configured;
  const home = getHomeDir(env);
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || join(home, 'AppData', 'Local');
    return resolveSystemBin(
      'agy',
      [
        join(home, '.local', 'bin', 'agy.exe'),
        join(home, '.antigravity', 'bin', 'agy.exe'),
        join(localAppData, 'Programs', 'antigravity', 'agy.exe'),
      ],
      env,
      'win32',
    );
  }
  const homeLocal = join(home, '.local/bin/agy');
  if (existsSync(homeLocal)) return homeLocal;
  return 'agy';
}

export const BOOTSTRAP_SCRIPT_SOURCE = `import net from "node:net";

const credEndpoint = process.argv[2] || "";
const conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";
const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN ?? "";
const agentapiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE || "";

if (!credEndpoint || !conversationId || !lsAddress) {
  console.error(JSON.stringify({
    ok: false,
    error: "MISSING_BOOTSTRAP_CONTEXT",
    hasEndpoint: Boolean(credEndpoint),
    hasConvId: Boolean(conversationId),
    hasLsAddress: Boolean(lsAddress),
    hasCsrfToken: Boolean(csrfToken),
  }));
  process.exit(1);
}

const payload = JSON.stringify({
  type: "credentials",
  ts: new Date().toISOString(),
  conversationId,
  lsAddress,
  csrfToken,
  ...(agentapiExe ? { agentapiExe } : {}),
  pid: process.pid,
}) + "\\n";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const retryCodes = new Set(["ENOENT", "ECONNREFUSED", "EPIPE", "EAGAIN", "ENXIO"]);

const sendOnce = () => new Promise((resolve, reject) => {
  const sock = net.createConnection(credEndpoint);
  let settled = false;
  const fail = (err) => {
    if (settled) return;
    settled = true;
    sock.destroy();
    reject(err);
  };
  const timer = setTimeout(() => {
    const err = new Error("CRED_SOCKET_TIMEOUT");
    err.code = "ETIMEDOUT";
    fail(err);
  }, 2000);
  sock.on("error", (err) => {
    clearTimeout(timer);
    fail(err);
  });
  sock.on("connect", () => {
    sock.end(payload, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve();
    });
  });
});

let sent = false;
let lastError = null;
for (let attempt = 0; attempt < 25; attempt++) {
  try {
    await sendOnce();
    sent = true;
    break;
  } catch (err) {
    lastError = err;
    if (err && retryCodes.has(err.code)) {
      await sleep(100);
      continue;
    }
    throw err;
  }
}

if (!sent) {
  console.error(JSON.stringify({ ok: false, error: lastError ? lastError.code || lastError.message : "CRED_SOCKET_UNAVAILABLE" }));
  process.exit(1);
}

console.log(JSON.stringify({ ok: true, conversationId, lsAddress }));
`;

const AGY_HEADLESS_PRINT_FLAGS = new Set([
  '--print',
  '-print',
  '-p',
  '--prompt',
  '-prompt',
  '--input-format',
  '-input-format',
  '--output-format',
  '-output-format',
  '--print-timeout',
  '-print-timeout',
]);

const AGY_VALUE_TAKING_FLAGS = new Set([
  '--add-dir',
  '-add-dir',
  '--agent',
  '-agent',
  '--conversation',
  '-conversation',
  '-r',
  '--resume',
  '-resume',
  '--effort',
  '-effort',
  '--hub-port',
  '-hub-port',
  '--input-format',
  '-input-format',
  '--json-schema',
  '-json-schema',
  '--log-file',
  '-log-file',
  '--mode',
  '-mode',
  '--model',
  '-model',
  '--output-format',
  '-output-format',
  '--print-timeout',
  '-print-timeout',
  '--project',
  '-project',
  '--prompt-interactive',
  '-prompt-interactive',
  '-i',
  '--settings',
  '-settings',
  '--gemini-dir',
  '-gemini-dir',
  '--app-data-dir',
  '-app-data-dir',
]);

const AGY_INTERACTIVE_FLAGS = new Set([
  '-i',
  '--prompt-interactive',
  '-prompt-interactive',
]);

const SHELL_WRAPPERS_POSIX = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', '-sh', '-bash', '-zsh']);
const SHELL_WRAPPERS_WIN = new Set(['cmd.exe', 'powershell.exe', 'pwsh.exe', 'conhost.exe', 'bash.exe', 'sh.exe']);

function tokenizeProcessCommandLine(cmdLine: string): string[] {
  const tokens: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  let inToken = false;
  for (let i = 0; i < cmdLine.length; i++) {
    const ch = cmdLine[i]!;
    if (quote) {
      // Only treat `\"` as an escape inside double quotes so Windows paths like
      // `"C:\Program Files\Agy\agy.exe"` keep their backslashes intact.
      if (quote === '"' && ch === '\\' && i + 1 < cmdLine.length && cmdLine[i + 1] === '"') {
        cur += '"';
        i++;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      if (inToken) {
        tokens.push(cur);
        cur = '';
        inToken = false;
      }
      continue;
    }
    cur += ch;
    inToken = true;
  }
  if (inToken) tokens.push(cur);
  return tokens;
}

function isAgyExecutableToken(token: string): boolean {
  const base = (token.includes('\\') ? win32Path.basename(token) : basename(token)).toLowerCase();
  return base === 'agy' || base === 'agy.exe' || base === 'agy.cmd' || base.includes('antigravity');
}

function findAgyBinaryTokenIndex(tokens: readonly string[]): number {
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok.startsWith('-')) break;
    if (isAgyExecutableToken(tok)) return i;
  }
  return -1;
}

/**
 * Determine whether an Antigravity (`agy`) argv array represents a non-interactive headless
 * print/stream-json inference invocation (`--print`, `-print`, `-p`, `--prompt`, `-prompt`,
 * `--input-format`, `--output-format`, `--print-timeout`), as opposed to interactive TUI,
 * `-i`/`--prompt-interactive`, `--hub`, or `agy acp` (Orca structured chat).
 *
 * When `fromUnquotedPs` is true (macOS/BSD `ps -o args=`, which drops original shell quoting),
 * value-taking flags such as `--app-data-dir` or `--settings` may span multiple whitespace-separated
 * words, so non-flag continuation words are skipped until the next flag token, while `-i` /
 * `--prompt-interactive` immediately short-circuits to `false` (interactive mode always wins).
 */
export function isHeadlessAgyPrintArgv(tokens: readonly string[], fromUnquotedPs = false): boolean {
  if (tokens.length < 2) return false;
  const binIdx = findAgyBinaryTokenIndex(tokens);
  if (binIdx === -1 || binIdx + 1 >= tokens.length) return false;

  // Subcommands such as `agy acp ...` are interactive host protocols, not print-mode inference.
  const firstArg = tokens[binIdx + 1]!;
  if (firstArg === 'acp' || firstArg === 'agentview' || firstArg === 'server') {
    return false;
  }

  let skippingUnquotedValue = false;
  for (let i = binIdx + 1; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (tok === '--') break;
    if (!tok.startsWith('-')) {
      if (fromUnquotedPs && skippingUnquotedValue) {
        continue;
      }
      break;
    }
    skippingUnquotedValue = false;
    const eqIdx = tok.indexOf('=');
    const flag = eqIdx === -1 ? tok : tok.slice(0, eqIdx);
    // Interactive initial prompt (`-i` / `--prompt-interactive`) is mutually exclusive with
    // headless print mode, so flag-like words inside an interactive prompt never false-positive.
    if (AGY_INTERACTIVE_FLAGS.has(flag)) {
      return false;
    }
    if (AGY_HEADLESS_PRINT_FLAGS.has(flag)) {
      return true;
    }
    if (eqIdx === -1 && AGY_VALUE_TAKING_FLAGS.has(flag)) {
      i++;
      if (fromUnquotedPs) {
        skippingUnquotedValue = true;
      }
    }
  }
  return false;
}

export function isHeadlessAgyPrintCommandLine(cmdLine: string, fromUnquotedPs = true): boolean {
  const tokens = tokenizeProcessCommandLine(cmdLine.trim());
  return isHeadlessAgyPrintArgv(tokens, fromUnquotedPs);
}

/**
 * Return true when `tokens` explicitly invoke standalone CLI `agy` (not `agy acp` / `agentview` / `server`).
 * Used to prevent a standalone `agy` launched from an Orca shell from inheriting parent `ORCA_*` identity.
 */
export function isStandaloneCliAgyArgv(tokens: readonly string[]): boolean {
  const binIdx = findAgyBinaryTokenIndex(tokens);
  if (binIdx === -1) return false;
  const firstArg = tokens[binIdx + 1];
  return firstArg !== 'acp' && firstArg !== 'agentview' && firstArg !== 'server';
}

export function readProcessCommandLine(pid: number, platform: NodeJS.Platform = process.platform): string | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    if (platform === 'linux') {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const parts = raw.split('\0').filter((s) => s.length > 0);
      return parts.length > 0 ? parts.join(' ') : null;
    }
    if (platform === 'win32') {
      const out = execFileSync(
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `(Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue).CommandLine`,
        ],
        { encoding: 'utf8', timeout: 2500, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] },
      ).trim();
      return out || null;
    }
    const out = execFileSync('ps', ['-o', 'args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 1500,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    return out || null;
  } catch {
    return null;
  }
}

export function readProcessArgv(
  pid: number,
  platform: NodeJS.Platform = process.platform,
): { tokens: string[]; fromUnquotedPs: boolean } | null {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  if (platform === 'linux') {
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      const trimmed = raw.endsWith('\0') ? raw.slice(0, -1) : raw;
      const tokens = trimmed ? trimmed.split('\0').filter((s) => s.length > 0) : [];
      return tokens.length > 0 ? { tokens, fromUnquotedPs: false } : null;
    } catch {
      return null;
    }
  }
  const cmdLine = readProcessCommandLine(pid, platform);
  if (!cmdLine) return null;
  const tokens = tokenizeProcessCommandLine(cmdLine);
  return tokens.length > 0 ? { tokens, fromUnquotedPs: platform !== 'win32' } : null;
}

/**
 * Walk past intermediate shell wrappers (`sh`, `bash`, `zsh`, `cmd.exe`, `powershell.exe`)
 * to find the owning Antigravity host PID, shared consistently by hook.ts and mcp.ts.
 */
export function resolveAgyHostPid(
  startPid: number = process.ppid,
  platform: NodeJS.Platform = process.platform,
): number {
  if (platform !== 'win32') {
    let currentPid = startPid;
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
        if (!SHELL_WRAPPERS_POSIX.has(comm)) {
          return currentPid;
        }
        if (!Number.isSafeInteger(parentPid) || parentPid <= 1) break;
        currentPid = parentPid;
      } catch {
        break;
      }
    }
    return startPid;
  }
  try {
    const script = `$p = ${startPid}; $shells = @('cmd.exe','powershell.exe','pwsh.exe','conhost.exe','bash.exe','sh.exe'); for ($i = 0; $i -lt 4; $i++) { $w = Get-CimInstance Win32_Process -Filter "ProcessId = $p" -ErrorAction SilentlyContinue; if (-not $w) { break }; "$($w.Name)|$($w.ParentProcessId)"; if ($shells -notcontains $w.Name.ToLowerInvariant()) { break }; if (-not $w.ParentProcessId -or $w.ParentProcessId -le 0) { break }; $p = $w.ParentProcessId }`;
    const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      timeout: 4000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let currentPid = startPid;
    for (const rawLine of out.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      const [rawName, rawParent] = line.split('|');
      const name = (rawName || '').trim().toLowerCase();
      const parentPid = Number(rawParent);
      if (!SHELL_WRAPPERS_WIN.has(name)) {
        return currentPid;
      }
      if (!Number.isSafeInteger(parentPid) || parentPid <= 0) break;
      currentPid = parentPid;
    }
  } catch {}
  return startPid;
}

/**
 * Only an explicit headless opt-in (`PI_COMMS_AGY_HEADLESS_CONNECT=1`) exempts a headless print
 * invocation from the headless guard. Inherited `PI_COMMS_AGY_LAUNCH_ID` / `PI_COMMS_AGY_NAME`
 * env vars must NEVER bypass headless detection because subprocesses (e.g. `pi-bro`) launched
 * from inside a managed Antigravity window inherit them.
 */
export function isExplicitHeadlessOptIn(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.PI_COMMS_AGY_HEADLESS_CONNECT?.trim() === '1';
}

export interface AgyHostMode {
  headless: boolean;
  standaloneCli: boolean;
}

export function inspectAgyHostProcess(
  hostPid: number,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cacheDir?: string,
): AgyHostMode {
  const override = env.PI_COMMS_AGY_HEADLESS?.trim();
  const cachePath = cacheDir ? join(cacheDir, 'host-mode.json') : null;
  if (override === undefined && cachePath && existsSync(cachePath)) {
    try {
      const cached = JSON.parse(readFileSync(cachePath, 'utf8')) as {
        pid?: unknown;
        headless?: unknown;
        standaloneCli?: unknown;
      };
      if (
        cached?.pid === hostPid &&
        typeof cached?.headless === 'boolean' &&
        typeof cached?.standaloneCli === 'boolean'
      ) {
        return { headless: cached.headless, standaloneCli: cached.standaloneCli };
      }
    } catch {}
  }

  const inspected = readProcessArgv(hostPid, platform);
  const detectedHeadless = Boolean(inspected && isHeadlessAgyPrintArgv(inspected.tokens, inspected.fromUnquotedPs));
  const standaloneCli = Boolean(inspected && isStandaloneCliAgyArgv(inspected.tokens));
  const headless = override === '1' ? true : override === '0' ? false : detectedHeadless;

  if (override === undefined && cachePath) {
    try {
      ensurePrivateDir(cacheDir!);
      writeFileSync(cachePath, JSON.stringify({ pid: hostPid, headless, standaloneCli }), { mode: PRIVATE_FILE_MODE });
      if (platform !== 'win32') chmodSync(cachePath, PRIVATE_FILE_MODE);
    } catch {}
  }
  return { headless, standaloneCli };
}

export function isHeadlessAgyProcess(
  hostPid: number,
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  cacheDir?: string,
): boolean {
  return inspectAgyHostProcess(hostPid, env, platform, cacheDir).headless;
}
