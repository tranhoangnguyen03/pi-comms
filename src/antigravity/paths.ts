import { accessSync, chmodSync, constants, existsSync, lstatSync, mkdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { getAgentDirPath, getIntercomDirPath } from '../transport/broker/paths.ts';

export const TEMP_DIR_MODE = 0o700;
export const PRIVATE_FILE_MODE = 0o600;

export function assertSupportedPlatform(feature = 'Antigravity pi-comms plugin'): void {
  if (process.platform === 'win32') {
    throw new Error(`UNSUPPORTED_PLATFORM: ${feature} requires macOS or Linux (Windows is not supported)`);
  }
}

export function resolveSystemBin(name: string, fallbacks: string[]): string {
  const pathDirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, name);
    try {
      accessSync(candidate, constants.X_OK);
      if (statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  for (const fallback of fallbacks) {
    try {
      accessSync(fallback, constants.X_OK);
      if (statSync(fallback).isFile()) return fallback;
    } catch {}
  }
  return name;
}

export function resolveTempRunDir(agyPid: number = process.ppid, env: NodeJS.ProcessEnv = process.env): string {
  const override = env.PI_COMMS_AGY_RUN_DIR?.trim();
  if (override) {
    if (!isAbsolute(override)) throw new Error('PI_COMMS_AGY_RUN_DIR must be an absolute path');
    const candidate = join(resolve(override), `pc-agy-${agyPid}`);
    if (Buffer.byteLength(join(candidate, 'ipc.sock'), 'utf8') >= 100) {
      throw new Error(`RUN_DIR_PATH_TOO_LONG: socket path under ${candidate} exceeds 99 bytes`);
    }
    return candidate;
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
  chmodSync(dirPath, TEMP_DIR_MODE);
  return dirPath;
}

export function getTempRunFiles(runDir: string) {
  return {
    runDir,
    bootstrapPath: join(runDir, 'bootstrap.mjs'),
    fifoPath: join(runDir, 'cred.fifo'),
    ipcSockPath: join(runDir, 'ipc.sock'),
    hookStatePath: join(runDir, 'hook-state.json'),
    hookLockPath: join(runDir, 'hook-state.lock'),
    hookReclaimLockDir: join(runDir, 'hook-state.lock.reclaim'),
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

export function formatBootstrapCommand(nodeBin: string, bootstrapPath: string, fifoPath: string): string {
  return `${shellSingleQuote(nodeBin)} ${shellSingleQuote(bootstrapPath)} ${shellSingleQuote(fifoPath)}`;
}

export function resolveNodeBin(): string {
  const base = basename(process.execPath).toLowerCase();
  return base === 'node' || base === 'node.exe' ? process.execPath : 'node';
}

export function resolveAgyBin(env: NodeJS.ProcessEnv = process.env): string {
  const configured = env.PI_COMMS_AGY_BIN?.trim() || env.ANTIGRAVITY_AGENTAPI_EXE?.trim();
  if (configured) return configured;
  const home = env.HOME?.trim() || homedir();
  const homeLocal = join(home, '.local/bin/agy');
  if (existsSync(homeLocal)) return homeLocal;
  return 'agy';
}

export const BOOTSTRAP_SCRIPT_SOURCE = `import fs from "node:fs";

const fifoPath = process.argv[2] || "";
const conversationId = process.env.ANTIGRAVITY_CONVERSATION_ID || "";
const lsAddress = process.env.ANTIGRAVITY_LS_ADDRESS || "";
const csrfToken = process.env.ANTIGRAVITY_CSRF_TOKEN || "";
const agentapiExe = process.env.ANTIGRAVITY_AGENTAPI_EXE || "";

if (!fifoPath || !conversationId || !lsAddress || !csrfToken) {
  console.error(JSON.stringify({
    ok: false,
    error: "MISSING_BOOTSTRAP_CONTEXT",
    hasFifo: Boolean(fifoPath),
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
let sent = false;
let lastError = null;
for (let attempt = 0; attempt < 25; attempt++) {
  try {
    const fd = fs.openSync(fifoPath, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK);
    try {
      fs.writeSync(fd, payload);
      sent = true;
      break;
    } finally {
      fs.closeSync(fd);
    }
  } catch (err) {
    lastError = err;
    if (err && (err.code === "ENXIO" || err.code === "ENOENT")) {
      await sleep(100);
      continue;
    }
    throw err;
  }
}

if (!sent) {
  console.error(JSON.stringify({ ok: false, error: lastError ? lastError.code || lastError.message : "FIFO_UNAVAILABLE" }));
  process.exit(1);
}

console.log(JSON.stringify({ ok: true, conversationId, lsAddress }));
`;
