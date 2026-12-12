import { createHash } from 'node:crypto';
import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve } from 'node:path';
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
  const base = env.TMPDIR?.trim() || tmpdir();
  const preferred = join(resolve(base), `pc-agy-${agyPid}`);
  if (Buffer.byteLength(join(preferred, 'ipc.sock'), 'utf8') < 100) {
    return preferred;
  }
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
