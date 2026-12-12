import { spawn } from "child_process";
import { existsSync, mkdirSync, readFileSync, rmdirSync, statSync, unlinkSync, writeFileSync } from "fs";
import { join } from "path";
import { fileURLToPath } from "url";
import net from "net";
import { randomUUID } from "crypto";
import type { BrokerRuntimeInfo } from "../types.ts";
import { createMessageReader, writeMessage } from "./framing.ts";
import {
  ensureIntercomRuntimeDir,
  getAgentDirPath,
  getBrokerConnectTarget,
  getBrokerPidFilePath,
  getIntercomDirPath,
  INTERCOM_PROTOCOL_NAME,
  INTERCOM_PROTOCOL_VERSION,
  INTERCOM_RUNTIME_FILE_MODE,
  restrictIntercomRuntimeFile,
  type BrokerConnectTarget,
} from "./paths.ts";
import {
  isBrokerVersionOlder,
  isProcessAlive,
  readBrokerArtifactVersion,
  readBrokerPidMetadata,
  verifyBrokerProcess,
} from "./runtime-claim.ts";

export { verifyBrokerProcess } from "./runtime-claim.ts";

const BROKER_STARTUP_STDERR_LIMIT = 4_000;
const BROKER_RETIRE_TIMEOUT_MS = 2_500;
const BROKER_START_TIMEOUT_MS = 5_000;
const BROKER_LOCK_WAIT_TIMEOUT_MS = BROKER_RETIRE_TIMEOUT_MS + BROKER_START_TIMEOUT_MS + 1_500;

interface BrokerPaths {
  intercomDir: string;
  brokerPid: string;
  spawnLock: string;
  reclaimLock: string;
}

function currentBrokerPaths(env: NodeJS.ProcessEnv = process.env): BrokerPaths {
  const intercomDir = getIntercomDirPath(getAgentDirPath(env), env);
  const brokerPid = getBrokerPidFilePath(intercomDir);
  const spawnLock = join(intercomDir, "broker.spawn.lock");
  return {
    intercomDir,
    brokerPid,
    spawnLock,
    reclaimLock: `${spawnLock}.reclaim`,
  };
}

type BrokerLaunchSpec = {
  command: string;
  args: string[];
  captureStartupStderr: boolean;
};

export type BrokerHealthProbe = { ok: boolean; occupied?: boolean } & BrokerRuntimeInfo;

function assertBrokerEndpointNotOccupied(health: BrokerHealthProbe, intercomDir: string): void {
  if (health.occupied) throw Error(
    `BROKER_ENDPOINT_OCCUPIED: another process answers at the pi-comms endpoint in ${intercomDir} ` +
    "but does not speak the required health protocol. Inspect or stop that listener and reload the compatible Pi agents. " +
    "The existing socket was not removed."
  );
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export function isBrokerHealthOkMessage(message: unknown, requestId: string): boolean {
  if (typeof message !== "object" || message === null || !("type" in message)) {
    return false;
  }
  const response = message as Record<string, unknown>;
  return response.type === "health_ok"
    && response.requestId === requestId
    && response.protocol === INTERCOM_PROTOCOL_NAME
    && response.version === INTERCOM_PROTOCOL_VERSION;
}

function isBrokerAcceptable(health: BrokerHealthProbe, targetVersion?: string): boolean {
  return health.ok && !isBrokerVersionOlder(health.packageVersion, targetVersion);
}

export function getBrokerSpawnArgs(brokerURL: URL, intercomDir: string = getIntercomDirPath()): string[] {
  return [fileURLToPath(brokerURL), "--broker-dir", intercomDir];
}

export function getBrokerSpawnOptions(
  env: NodeJS.ProcessEnv = process.env,
  captureStderr = true,
): {
  detached: true;
  stdio: "ignore" | ["ignore", "ignore", "pipe"];
  cwd: string;
  env: NodeJS.ProcessEnv;
  windowsHide: true;
} {
  const agentDir = getAgentDirPath(env);
  return {
    detached: true,
    stdio: captureStderr ? ["ignore", "ignore", "pipe"] : "ignore",
    // Windows locks a process's cwd against renames, so keep it outside the package.
    cwd: getIntercomDirPath(agentDir, env),
    env: { ...env, PI_CODING_AGENT_DIR: agentDir, NODE_NO_WARNINGS: "1" },
    windowsHide: true,
  };
}

function toError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

export async function spawnBrokerIfNeeded(brokerURL: URL, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const paths = currentBrokerPaths(env);
  ensureIntercomRuntimeDir(paths.intercomDir);
  const targetVersion = readBrokerArtifactVersion(brokerURL);
  const deadline = Date.now() + BROKER_LOCK_WAIT_TIMEOUT_MS;

  while (true) {
    const initial = await isBrokerRunning(paths, env);
    assertBrokerEndpointNotOccupied(initial, paths.intercomDir);
    if (isBrokerAcceptable(initial, targetVersion)) return;

    const lockToken = acquireSpawnLock(paths);
    if (!lockToken) {
      const outcome = await waitForBrokerOrReclaim(paths, env, targetVersion, Math.max(deadline - Date.now(), 250));
      if (outcome === "ready") {
        return;
      }
      continue;
    }

    try {
      const current = await isBrokerRunning(paths, env);
      assertBrokerEndpointNotOccupied(current, paths.intercomDir);
      if (isBrokerAcceptable(current, targetVersion)) {
        return;
      }
      if (current.ok && isBrokerVersionOlder(current.packageVersion, targetVersion)) {
        // Pre-F12 brokers keep any queued mail in RAM only; replacing an older broker
        // discards that RAM state. Verify the broker process before sending SIGTERM.
        if (!await retireOutdatedBroker(current, paths, env)) {
          return;
        }
      }

      const launch: BrokerLaunchSpec = { command: process.execPath, args: getBrokerSpawnArgs(brokerURL, paths.intercomDir), captureStartupStderr: true };
      const child = spawn(launch.command, launch.args, getBrokerSpawnOptions(env, launch.captureStartupStderr));
      let brokerStderr = "";
      const rememberBrokerStderr = (chunk: Buffer | string) => {
        brokerStderr = `${brokerStderr}${chunk.toString()}`.slice(-BROKER_STARTUP_STDERR_LIMIT);
      };
      const brokerStartupError = (message: string, cause?: unknown) => {
        const stderr = brokerStderr.trim();
        const errorMessage = stderr ? `${message}\nBroker stderr:\n${stderr}` : message;
        return cause === undefined ? new Error(errorMessage) : new Error(errorMessage, { cause });
      };
      child.stderr?.on("data", rememberBrokerStderr);
      // The detached broker's diagnostic pipe must not keep its starter alive.
      if (child.stderr instanceof net.Socket) child.stderr.unref();
      child.unref();

      await new Promise<void>((resolve, reject) => {
        const cleanup = () => {
          child.stderr?.off("data", rememberBrokerStderr);
          child.stderr?.resume();
          child.off("error", onError);
          child.off("close", onExit);
        };

        const onError = (error: Error) => {
          cleanup();
          reject(brokerStartupError(`Failed to spawn intercom broker: ${error.message}`, error));
        };

        const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
          cleanup();
          if (signal) {
            reject(brokerStartupError(`Intercom broker exited before startup with signal ${signal}`));
            return;
          }
          reject(brokerStartupError(`Intercom broker exited before startup with code ${code ?? "unknown"}`));
        };

        child.once("error", onError);
        child.once("close", onExit);
        waitForStartedBroker(paths, env, targetVersion, BROKER_START_TIMEOUT_MS).then(() => {
          cleanup();
          resolve();
        }, (error) => {
          cleanup();
          const startupError = toError(error);
          reject(brokerStartupError(startupError.message, startupError));
        });
      });
      return;
    } finally {
      releaseSpawnLock(paths, lockToken);
    }
  }
}

async function retireOutdatedBroker(
  current: BrokerHealthProbe,
  paths: BrokerPaths,
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  const filePid = readBrokerPidMetadata(paths.brokerPid).pid;
  if (current.pid !== undefined && filePid !== undefined && current.pid !== filePid) {
    return false;
  }
  const pid = current.pid ?? filePid;
  if (!pid || !verifyBrokerProcess(pid, paths.intercomDir)) {
    return false;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ESRCH") return true;
    return false;
  }
  const deadline = Date.now() + BROKER_RETIRE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid) && !(await probeBrokerHealth(paths, env)).ok) {
      return true;
    }
    await sleep(20);
  }
  return !isProcessAlive(pid) && !(await probeBrokerHealth(paths, env)).ok;
}

async function isBrokerRunning(paths: BrokerPaths, env: NodeJS.ProcessEnv): Promise<BrokerHealthProbe> {
  const first = await probeBrokerHealth(paths, env);
  if (first.ok || first.occupied) return first;

  const { pid } = readBrokerPidMetadata(paths.brokerPid);
  if (!pid || !isProcessAlive(pid)) {
    return { ok: false };
  }
  return probeBrokerHealth(paths, env);
}

function connectToBrokerTarget(target: BrokerConnectTarget): net.Socket {
  return typeof target === "string"
    ? net.connect(target)
    : net.connect({ host: target.host, port: target.port });
}

function probeBrokerHealth(paths: BrokerPaths, env: NodeJS.ProcessEnv): Promise<BrokerHealthProbe> {
  return new Promise((resolve) => {
    let target: BrokerConnectTarget;
    try {
      target = getBrokerConnectTarget(process.platform, env, paths.intercomDir);
    } catch {
      resolve({ ok: false });
      return;
    }

    const socket = connectToBrokerTarget(target);
    const requestId = randomUUID();
    const expectedStateId = typeof target === "string" ? undefined : target.stateId;
    let settled = false;
    let connected = false;
    const finish = (probe: BrokerHealthProbe) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timeout);
      socket.off("connect", onConnect);
      socket.off("error", onError);
      socket.off("data", reader);
      socket.destroy();
      resolve(probe);
    };
    const onConnect = () => {
      connected = true;
      try {
        writeMessage(socket, {
          type: "health",
          requestId,
          ...(expectedStateId ? { stateId: expectedStateId } : {}),
        });
      } catch {
        finish({ ok: false, occupied: true });
      }
    };
    const onError = () => finish({ ok: false, ...(connected ? { occupied: true } : {}) });
    const reader = createMessageReader((message) => {
      if (!isBrokerHealthOkMessage(message, requestId)) {
        finish({ ok: false, occupied: true });
        return;
      }
      const response = message as Record<string, unknown>;
      finish({
        ok: true,
        ...(typeof response.packageVersion === "string" ? { packageVersion: response.packageVersion } : {}),
        ...(Number.isSafeInteger(response.pid) && Number(response.pid) > 0 ? { pid: Number(response.pid) } : {}),
        ...(Number.isSafeInteger(response.startedAt) && Number(response.startedAt) > 0 ? { startedAt: Number(response.startedAt) } : {}),
      });
    }, () => finish({ ok: false, occupied: true }));
    socket.on("connect", onConnect);
    socket.on("error", onError);
    socket.on("data", reader);
    const timeout = setTimeout(() => finish({ ok: false, ...(connected ? { occupied: true } : {}) }), 1000);
  });
}

function writeSpawnLockFile(paths: BrokerPaths, token: string): void {
  writeFileSync(paths.spawnLock, `${process.pid}\n${Date.now()}\n${token}\n`, {
    flag: "wx",
    mode: INTERCOM_RUNTIME_FILE_MODE,
  });
  restrictIntercomRuntimeFile(paths.spawnLock);
}

function acquireSpawnLock(paths: BrokerPaths): string | null {
  const token = randomUUID();
  const maxRetries = 5;
  for (let attempt = 0; attempt < maxRetries; attempt++) {
    try {
      writeSpawnLockFile(paths, token);
      return token;
    } catch (error) {
      if (!(error instanceof Error) || (error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
      if (!isSpawnLockStale(paths)) {
        return null;
      }
      if (reclaimStaleSpawnLock(paths, token)) {
        return token;
      }
    }
  }
  return null;
}

function reclaimStaleSpawnLock(paths: BrokerPaths, token: string): boolean {
  let acquiredReclaimDir = false;
  try {
    mkdirSync(paths.reclaimLock, { mode: 0o700 });
    acquiredReclaimDir = true;
  } catch {
    try {
      if (Date.now() - statSync(paths.reclaimLock).mtimeMs > 5_000) {
        rmdirSync(paths.reclaimLock);
      }
    } catch {}
    return false;
  }

  try {
    if (!isSpawnLockStale(paths)) {
      return false;
    }
    try {
      unlinkSync(paths.spawnLock);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return false;
    }
    writeSpawnLockFile(paths, token);
    return true;
  } catch {
    return false;
  } finally {
    if (acquiredReclaimDir) {
      try { rmdirSync(paths.reclaimLock); } catch {}
    }
  }
}

function isSpawnLockStale(paths: BrokerPaths): boolean {
  if (!existsSync(paths.spawnLock)) {
    return false;
  }

  try {
    const [pidLine = "", createdAtLine = "0"] = readFileSync(paths.spawnLock, "utf-8").trim().split("\n");
    const pid = Number.parseInt(pidLine, 10);
    const createdAt = Number.parseInt(createdAtLine, 10);
    // Never preempt a live lock owner based on elapsed time alone.
    if (Number.isSafeInteger(pid) && pid > 0) {
      return !isProcessAlive(pid);
    }
    return !Number.isFinite(createdAt) || Date.now() - createdAt > 10_000;
  } catch {
    // Unreadable lock contents are treated as stale so a new broker can start.
    return true;
  }
}

function releaseSpawnLock(paths: BrokerPaths, token: string): void {
  try {
    const [, , currentToken = ""] = readFileSync(paths.spawnLock, "utf-8").trim().split("\n");
    if (currentToken !== token) return;
    unlinkSync(paths.spawnLock);
  } catch {
    // Another cleanup path may already have removed the lock.
  }
}

async function waitForStartedBroker(
  paths: BrokerPaths,
  env: NodeJS.ProcessEnv,
  targetVersion?: string,
  timeoutMs = BROKER_START_TIMEOUT_MS,
): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const health = await probeBrokerHealth(paths, env);
    assertBrokerEndpointNotOccupied(health, paths.intercomDir);
    if (isBrokerAcceptable(health, targetVersion)) return;
    await sleep(50);
  }
  throw new Error("Broker failed to start within timeout");
}

async function waitForBrokerOrReclaim(
  paths: BrokerPaths,
  env: NodeJS.ProcessEnv,
  targetVersion: string | undefined,
  timeoutMs: number,
): Promise<"ready" | "reclaim"> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const health = await probeBrokerHealth(paths, env);
    assertBrokerEndpointNotOccupied(health, paths.intercomDir);
    if (isBrokerAcceptable(health, targetVersion)) {
      return "ready";
    }
    if (!existsSync(paths.spawnLock) || isSpawnLockStale(paths)) {
      const latest = await probeBrokerHealth(paths, env);
      assertBrokerEndpointNotOccupied(latest, paths.intercomDir);
      return isBrokerAcceptable(latest, targetVersion) ? "ready" : "reclaim";
    }
    await sleep(50);
  }
  throw new Error("Broker failed to start within timeout");
}
