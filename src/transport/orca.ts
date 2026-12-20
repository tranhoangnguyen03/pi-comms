import { execFile } from 'node:child_process';
import {
  accessSync,
  chmodSync,
  constants,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export type PeerHostKind = 'orca' | 'cli' | 'pi' | 'external';

export interface OrcaHostEnvInfo {
  host: 'orca' | 'cli';
  orcaSessionId?: string;
  orcaAppDataHash?: string;
}

export interface OrcaAgentInfo {
  orcaSessionId: string;
  kind?: string;
  agent?: string;
  state?: string;
  title?: string;
  paneKey?: string;
  workspace?: string;
  worktreeId?: string;
}

export interface SavedPeerHostInfo {
  host: PeerHostKind;
  wakeable: boolean;
  enabled?: boolean;
  name?: string;
  orcaSessionId?: string;
  orcaAppDataHash?: string;
}

export interface OrcaWakeOutcome {
  ok: boolean;
  status: 'accepted' | 'deduped' | 'failed';
  orcaSessionId?: string;
  title?: string;
  requestId?: string;
  error?: string;
}

const ORCA_APP_DATA_HASH_RE = /[/\\]orca[/\\]agy-sessions[/\\]([0-9a-f-]{8,64})(?:[/\\]|$)/i;
const ORCA_WAKE_COOLDOWN_MS = 15_000;
const inflightWakeBySessionId = new Map<string, Promise<OrcaWakeOutcome>>();

export const ORCA_WAKE_PROMPT =
  '[pi-comms] Waking this Orca chat to reconnect pi-comms and receive queued messages. Reply "Awake" (no tool calls needed) so queued pi-comms messages deliver immediately.';

function normalizeHexId(raw: string): string {
  return raw.toLowerCase().replace(/-/g, '');
}

function getHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  return env.HOME?.trim() || env.USERPROFILE?.trim() || homedir();
}

function isRunnableFile(filePath: string): boolean {
  try {
    accessSync(filePath, process.platform === 'win32' ? constants.F_OK : constants.X_OK);
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function extractOrcaAppDataHash(appDataDir?: string | null): string | undefined {
  if (!appDataDir) return undefined;
  const match = ORCA_APP_DATA_HASH_RE.exec(appDataDir.trim());
  return match?.[1] ? match[1].toLowerCase() : undefined;
}

/**
 * Detect whether the current Antigravity process is hosted inside Orca vs standalone CLI.
 * When `conversationId` is provided and `ANTIGRAVITY_CONVERSATION_ID` is set to a different
 * conversation (e.g. a test harness or CLI subprocess spawned from an Orca shell), returns `'cli'`.
 */
export function detectOrcaHostEnv(
  env: NodeJS.ProcessEnv = process.env,
  conversationId?: string,
): OrcaHostEnvInfo {
  const envConvId = env.ANTIGRAVITY_CONVERSATION_ID?.trim();
  if (conversationId && envConvId && envConvId.toLowerCase() !== conversationId.toLowerCase()) {
    return { host: 'cli' };
  }
  const orcaSessionId = env.ORCA_AGENT_SESSION_ID?.trim() || undefined;
  const orcaAppDataHash = extractOrcaAppDataHash(env.ANTIGRAVITY_APP_DATA_DIR);
  const structured = env.ORCA_STRUCTURED_SESSION?.trim() === '1';
  const hasOrca = Boolean(orcaSessionId || orcaAppDataHash || structured);
  if (!hasOrca) {
    return { host: 'cli' };
  }
  return {
    host: 'orca',
    ...(orcaSessionId ? { orcaSessionId } : {}),
    ...(orcaAppDataHash ? { orcaAppDataHash } : {}),
  };
}

export function getOrcaUserDataDir(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.ORCA_USER_DATA_PATH?.trim();
  if (explicit) return explicit;
  const home = getHomeDir(env);
  if (process.platform === 'darwin') {
    return join(home, 'Library', 'Application Support', 'orca');
  }
  if (process.platform === 'win32') {
    return join(env.APPDATA?.trim() || join(home, 'AppData', 'Roaming'), 'orca');
  }
  return join(env.XDG_CONFIG_HOME?.trim() || join(home, '.config'), 'orca');
}

/**
 * Check whether an Antigravity conversation UUID lives under Orca's per-chat `agy-sessions/`
 * directory (works even for legacy peer records created before v0.7.4).
 */
export function findOrcaSessionDirForConv(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): { appDataHash: string; brainDir: string } | null {
  const sessionsRoot = join(getOrcaUserDataDir(env), 'agy-sessions');
  if (!existsSync(sessionsRoot)) return null;
  let entries: string[];
  try {
    entries = readdirSync(sessionsRoot);
  } catch {
    return null;
  }
  for (const hash of entries) {
    if (!/^[0-9a-f-]{8,64}$/i.test(hash)) continue;
    const brainDir = join(sessionsRoot, hash, 'brain', conversationId);
    if (existsSync(brainDir)) {
      return { appDataHash: hash.toLowerCase(), brainDir };
    }
  }
  return null;
}

/**
 * Check whether `conversationId` has an actual standalone CLI brain directory under
 * `~/.gemini/antigravity-cli/brain/<conversationId>`. Fail-closed: returns `sessionExists: false`
 * whenever the directory is absent (including when the brain root itself is absent).
 */
export function inspectCliAgyBrain(
  conversationId: string,
  env: NodeJS.ProcessEnv = process.env,
): { cliBrainRootExists: boolean; sessionExists: boolean; brainDir: string } {
  const root = join(getHomeDir(env), '.gemini', 'antigravity-cli', 'brain');
  const brainDir = join(root, conversationId);
  let sessionExists = false;
  try {
    sessionExists = statSync(brainDir).isDirectory();
  } catch {
    sessionExists = false;
  }
  return {
    cliBrainRootExists: existsSync(root),
    sessionExists,
    brainDir,
  };
}

/**
 * Resolve the Orca CLI binary exclusively from sender-controlled environment and standard
 * installation locations (never from untrusted peer metadata files).
 */
export function resolveOrcaCliBin(env: NodeJS.ProcessEnv = process.env): string | null {
  const home = getHomeDir(env);
  const candidates: string[] = [];
  if (env.ORCA_CLI_COMMAND?.trim()) candidates.push(env.ORCA_CLI_COMMAND.trim());
  const winNames = process.platform === 'win32' ? ['orca.exe', 'orca.cmd', 'orca.bat'] : ['orca'];
  if (env.ORCA_CLI_BIN_DIR?.trim()) {
    for (const binName of winNames) {
      candidates.push(join(env.ORCA_CLI_BIN_DIR.trim(), binName));
    }
  }

  const rawPath = Object.entries(env).find(([k]) => k.toUpperCase() === 'PATH')?.[1] || '';
  for (const dir of rawPath.split(delimiter).filter(Boolean)) {
    for (const binName of winNames) {
      candidates.push(join(dir, binName));
    }
  }

  if (process.platform === 'darwin') {
    candidates.push(
      join(home, 'Documents', 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
      '/Applications/Orca.app/Contents/Resources/bin/orca',
      join(home, 'Applications', 'Orca.app', 'Contents', 'Resources', 'bin', 'orca'),
    );
  }

  for (const candidate of candidates) {
    if (isRunnableFile(candidate)) return candidate;
  }
  return null;
}

async function execOrcaCli(
  orcaCli: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  timeout: number,
  maxBuffer: number,
): Promise<{ stdout: string; stderr: string }> {
  if (process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(orcaCli)) {
    const quoteWin = (s: string) => `"${s.replace(/"/g, '""')}"`;
    const cmdLine = [quoteWin(orcaCli), ...args.map(quoteWin)].join(' ');
    return execFileAsync(process.env.ComSpec?.trim() || 'cmd.exe', ['/d', '/s', '/c', `"${cmdLine}"`], {
      env,
      timeout,
      maxBuffer,
      windowsHide: true,
      windowsVerbatimArguments: true,
    });
  }
  return execFileAsync(orcaCli, args, {
    env,
    timeout,
    maxBuffer,
    windowsHide: true,
  });
}

export async function queryOrcaAgentList(
  orcaCli: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<OrcaAgentInfo[]> {
  try {
    const { stdout } = await execOrcaCli(orcaCli, ['agent', 'list', '--json'], env, 5000, 4 * 1024 * 1024);
    const parsed = JSON.parse(stdout) as { result?: { agents?: unknown }; agents?: unknown };
    const rawList = Array.isArray(parsed?.result?.agents)
      ? parsed.result.agents
      : Array.isArray(parsed?.agents)
        ? parsed.agents
        : [];
    return rawList.filter(
      (item): item is OrcaAgentInfo =>
        Boolean(item) && typeof item === 'object' && typeof (item as OrcaAgentInfo).orcaSessionId === 'string',
    );
  } catch {
    return [];
  }
}

export function matchOrcaAgentByIdentifiers(
  agents: readonly OrcaAgentInfo[],
  opts: { orcaSessionId?: string; orcaAppDataHash?: string },
): OrcaAgentInfo | null {
  if (opts.orcaSessionId) {
    const byId = agents.find((a) => a.orcaSessionId === opts.orcaSessionId);
    if (byId) return byId;
  }
  if (opts.orcaAppDataHash) {
    const targetHex = normalizeHexId(opts.orcaAppDataHash);
    for (const agent of agents) {
      if (!agent.paneKey) continue;
      const suffix = agent.paneKey.split(':').at(-1);
      if (suffix && normalizeHexId(suffix) === targetHex) {
        return agent;
      }
    }
  }
  return null;
}

export async function lookupOrcaAgent(opts: {
  conversationId?: string;
  orcaSessionId?: string;
  orcaAppDataHash?: string;
  env?: NodeJS.ProcessEnv;
}): Promise<{ agent: OrcaAgentInfo; orcaCli: string; appDataHash?: string } | null> {
  const env = opts.env ?? process.env;
  const orcaCli = resolveOrcaCliBin(env);
  if (!orcaCli) return null;

  let appDataHash = opts.orcaAppDataHash;
  if (!opts.orcaSessionId && !appDataHash && opts.conversationId) {
    appDataHash = findOrcaSessionDirForConv(opts.conversationId, env)?.appDataHash;
  }
  if (!opts.orcaSessionId && !appDataHash) return null;

  const agents = await queryOrcaAgentList(orcaCli, env);
  const matched = matchOrcaAgentByIdentifiers(agents, {
    orcaSessionId: opts.orcaSessionId,
    orcaAppDataHash: appDataHash,
  });
  if (!matched) return null;
  return { agent: matched, orcaCli, ...(appDataHash ? { appDataHash } : {}) };
}

export function isMeaningfulOrcaTabTitle(title?: string | null): boolean {
  const trimmed = title?.trim();
  if (!trimmed) return false;
  if (/^(?:new\s+chat|untitled|antigravity)$/i.test(trimmed)) return false;
  return true;
}

/**
 * Authoritative host classification (`orca` | `cli` | `pi` | `external`) and wakeability
 * for a peer UUID from the shared `agy-state/` directory.
 * Validates embedded `conversationId === peerId` and honors deliberate disconnect (`enabled: false`).
 */
export function readPeerHostInfo(
  stateDir: string,
  peerId: string,
  env: NodeJS.ProcessEnv = process.env,
): SavedPeerHostInfo {
  const agyPeerPath = join(stateDir, 'peers', `${peerId}.json`);
  if (existsSync(agyPeerPath)) {
    try {
      const rec = JSON.parse(readFileSync(agyPeerPath, 'utf8')) as {
        conversationId?: unknown;
        enabled?: unknown;
        name?: unknown;
        host?: unknown;
        orcaSessionId?: unknown;
        orcaAppDataHash?: unknown;
      };
      if (rec && typeof rec === 'object' && rec.conversationId === peerId && typeof rec.enabled === 'boolean') {
        const name = typeof rec.name === 'string' ? rec.name : undefined;
        const orcaSessionId = typeof rec.orcaSessionId === 'string' ? rec.orcaSessionId : undefined;
        const orcaAppDataHash = typeof rec.orcaAppDataHash === 'string' ? rec.orcaAppDataHash : undefined;
        const isSavedOrca = rec.host === 'orca' || Boolean(orcaSessionId || orcaAppDataHash);
        const orcaDir = isSavedOrca ? null : findOrcaSessionDirForConv(peerId, env);
        if (isSavedOrca || orcaDir) {
          return {
            host: 'orca',
            wakeable: rec.enabled === true,
            enabled: rec.enabled,
            ...(name ? { name } : {}),
            ...(orcaSessionId ? { orcaSessionId } : {}),
            ...(orcaAppDataHash
              ? { orcaAppDataHash }
              : orcaDir
                ? { orcaAppDataHash: orcaDir.appDataHash }
                : {}),
          };
        }
        const cliBrain = inspectCliAgyBrain(peerId, env);
        return {
          host: 'cli',
          wakeable: Boolean(rec.enabled === true && cliBrain.sessionExists),
          enabled: rec.enabled,
          ...(name ? { name } : {}),
        };
      }
    } catch {}
  }

  const piPeerPath = join(stateDir, 'pi-peers', `${peerId}.json`);
  if (existsSync(piPeerPath)) {
    try {
      const rec = JSON.parse(readFileSync(piPeerPath, 'utf8')) as { name?: unknown };
      const name = typeof rec?.name === 'string' ? rec.name : undefined;
      return {
        host: 'pi',
        wakeable: true,
        ...(name ? { name } : {}),
      };
    } catch {
      return { host: 'pi', wakeable: true };
    }
  }

  const orcaDir = findOrcaSessionDirForConv(peerId, env);
  if (orcaDir) {
    return {
      host: 'orca',
      wakeable: true,
      orcaAppDataHash: orcaDir.appDataHash,
    };
  }

  return { host: 'external', wakeable: false };
}

interface WakeCooldownRecord {
  at: number;
  ok: boolean;
  error?: string;
}

function cooldownFilePath(stateDir: string, orcaSessionId: string): string {
  const safeId = orcaSessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(stateDir, 'orca-wake', `${safeId}.json`);
}

function claimFilePath(stateDir: string, orcaSessionId: string): string {
  const safeId = orcaSessionId.replace(/[^a-zA-Z0-9_-]/g, '_');
  return join(stateDir, 'orca-wake', `${safeId}.claim`);
}

const ORCA_WAKE_CLAIM_STALE_MS = 12_000;

function tryAcquireWakeClaim(stateDir: string | undefined, orcaSessionId: string): boolean {
  if (!stateDir) return true;
  const dir = join(stateDir, 'orca-wake');
  const claimPath = claimFilePath(stateDir, orcaSessionId);
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch {
    return true;
  }
  const payload = JSON.stringify({ at: Date.now(), pid: process.pid });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      writeFileSync(claimPath, payload, { flag: 'wx', mode: 0o600 });
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') return true;
      try {
        const existing = JSON.parse(readFileSync(claimPath, 'utf8')) as { at?: unknown };
        if (typeof existing?.at === 'number' && Date.now() - existing.at < ORCA_WAKE_CLAIM_STALE_MS) {
          return false;
        }
      } catch {}
      // Abandoned or unreadable claim older than ORCA_WAKE_CLAIM_STALE_MS — reclaim once.
      rmSync(claimPath, { force: true });
    }
  }
  return false;
}

function releaseWakeClaim(stateDir: string | undefined, orcaSessionId: string): void {
  if (!stateDir) return;
  try {
    rmSync(claimFilePath(stateDir, orcaSessionId), { force: true });
  } catch {}
}

function persistRecoveredOrcaSession(
  stateDir: string,
  peerId: string,
  orcaSessionId: string,
  orcaTitle?: string,
): void {
  const peerPath = join(stateDir, 'peers', `${peerId}.json`);
  if (!existsSync(peerPath)) return;
  try {
    const rec = JSON.parse(readFileSync(peerPath, 'utf8')) as Record<string, unknown>;
    if (!rec || typeof rec !== 'object' || rec.conversationId !== peerId) return;
    const next: Record<string, unknown> = {
      ...rec,
      host: 'orca',
      orcaSessionId,
      ...(orcaTitle ? { orcaTitle } : {}),
      ...(orcaTitle && !rec.manualName ? { name: orcaTitle } : {}),
      updatedAt: new Date().toISOString(),
    };
    const tmp = `${peerPath}.tmp.${process.pid}.${randomUUID()}`;
    writeFileSync(tmp, JSON.stringify(next, null, 2), { mode: 0o600 });
    renameSync(tmp, peerPath);
    if (process.platform !== 'win32') chmodSync(peerPath, 0o600);
  } catch {}
}

function readSharedWakeCooldown(stateDir: string | undefined, orcaSessionId: string): WakeCooldownRecord | null {
  if (!stateDir) return null;
  const filePath = cooldownFilePath(stateDir, orcaSessionId);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<WakeCooldownRecord>;
    if (typeof parsed?.at === 'number' && typeof parsed?.ok === 'boolean') {
      return parsed as WakeCooldownRecord;
    }
    return null;
  } catch {
    return null;
  }
}

function writeSharedWakeCooldown(stateDir: string | undefined, orcaSessionId: string, rec: WakeCooldownRecord): void {
  if (!stateDir) return;
  const dir = join(stateDir, 'orca-wake');
  const filePath = cooldownFilePath(stateDir, orcaSessionId);
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    writeFileSync(tmp, JSON.stringify(rec), { mode: 0o600 });
    renameSync(tmp, filePath);
    if (process.platform !== 'win32') chmodSync(filePath, 0o600);
  } catch {
    rmSync(tmp, { force: true });
  }
}

export async function wakeOrcaChatSession(opts: {
  orcaSessionId: string;
  stateDir?: string;
  prompt?: string;
  env?: NodeJS.ProcessEnv;
  bypassCooldown?: boolean;
}): Promise<OrcaWakeOutcome> {
  const env = opts.env ?? process.env;
  const orcaCli = resolveOrcaCliBin(env);
  if (!orcaCli) {
    return {
      ok: false,
      status: 'failed',
      orcaSessionId: opts.orcaSessionId,
      error: 'Orca CLI binary not found (set ORCA_CLI_COMMAND or ensure orca is installed).',
    };
  }

  // Coalesce concurrent in-flight wake calls within the same process so callers observe the real outcome.
  const inflight = inflightWakeBySessionId.get(opts.orcaSessionId);
  if (inflight) {
    return inflight;
  }

  // Cross-process cooldown via shared agy-state/orca-wake/<orcaSessionId>.json (kept on failure too
  // so closed tabs do not stall every subsequent message with repeated 10s timeouts), plus atomic
  // claim file acquired BEFORE invoking `orca agent send` to prevent cross-process duplicate wakes.
  let claimAcquired = false;
  if (!opts.bypassCooldown) {
    const prior = readSharedWakeCooldown(opts.stateDir, opts.orcaSessionId);
    if (prior && Date.now() - prior.at < ORCA_WAKE_COOLDOWN_MS) {
      return prior.ok
        ? { ok: true, status: 'deduped', orcaSessionId: opts.orcaSessionId }
        : {
            ok: false,
            status: 'failed',
            orcaSessionId: opts.orcaSessionId,
            error: prior.error ?? 'Recent Orca wake failed (cooldown active).',
          };
    }
    claimAcquired = tryAcquireWakeClaim(opts.stateDir, opts.orcaSessionId);
    if (!claimAcquired) {
      return { ok: true, status: 'deduped', orcaSessionId: opts.orcaSessionId };
    }
  }

  const run = (async (): Promise<OrcaWakeOutcome> => {
    try {
      const { stdout } = await execOrcaCli(
        orcaCli,
        ['agent', 'send', `orca_session_id:${opts.orcaSessionId}`, opts.prompt ?? ORCA_WAKE_PROMPT, '--json'],
        env,
        10_000,
        1024 * 1024,
      );
      let parsed: { ok?: unknown; error?: unknown; result?: { requestId?: unknown } } | null = null;
      try {
        parsed = JSON.parse(stdout) as { ok?: unknown; error?: unknown; result?: { requestId?: unknown } };
      } catch {
        parsed = null;
      }
      if (!parsed || parsed.ok !== true) {
        const errMsg =
          typeof parsed?.error === 'string' && parsed.error.trim()
            ? parsed.error.trim()
            : 'Orca CLI did not confirm agent send acceptance.';
        writeSharedWakeCooldown(opts.stateDir, opts.orcaSessionId, { at: Date.now(), ok: false, error: errMsg });
        return { ok: false, status: 'failed', orcaSessionId: opts.orcaSessionId, error: errMsg };
      }
      const requestId = typeof parsed.result?.requestId === 'string' ? parsed.result.requestId : undefined;
      writeSharedWakeCooldown(opts.stateDir, opts.orcaSessionId, { at: Date.now(), ok: true });
      return {
        ok: true,
        status: 'accepted',
        orcaSessionId: opts.orcaSessionId,
        ...(requestId ? { requestId } : {}),
      };
    } catch (err) {
      const errMsg = (err instanceof Error ? err.message : String(err)).slice(0, 300);
      writeSharedWakeCooldown(opts.stateDir, opts.orcaSessionId, { at: Date.now(), ok: false, error: errMsg });
      return { ok: false, status: 'failed', orcaSessionId: opts.orcaSessionId, error: errMsg };
    } finally {
      if (claimAcquired) {
        releaseWakeClaim(opts.stateDir, opts.orcaSessionId);
      }
      inflightWakeBySessionId.delete(opts.orcaSessionId);
    }
  })();

  inflightWakeBySessionId.set(opts.orcaSessionId, run);
  return run;
}

/**
 * Resolve an Orca-hosted peer by `peerId` and wake its real Orca chat tab in-place via `orca agent send`.
 * Honors deliberate disconnect (`enabled: false`) unless `allowDisconnected` is set (manual wake).
 * If a saved `orcaSessionId` fails and `orcaAppDataHash` is available, retries once via `lookupOrcaAgent`
 * and persists the recovered `orcaSessionId` back into the peer record.
 */
export async function wakeOrcaPeerById(
  stateDir: string,
  peerId: string,
  opts: { env?: NodeJS.ProcessEnv; prompt?: string; bypassCooldown?: boolean; allowDisconnected?: boolean } = {},
): Promise<OrcaWakeOutcome> {
  const env = opts.env ?? process.env;
  const info = readPeerHostInfo(stateDir, peerId, env);
  if (info.host !== 'orca') {
    return { ok: false, status: 'failed', error: `Peer ${peerId} is not hosted in Orca.` };
  }
  if (!opts.allowDisconnected && !info.wakeable) {
    return {
      ok: false,
      status: 'failed',
      error: `Orca peer ${peerId} was deliberately disconnected from pi-comms (skipping auto-wake).`,
    };
  }

  let orcaSessionId = info.orcaSessionId;
  // Only populate `title` from live `orca agent list` results — never echo saved `info.name`
  // (which may be a stale LS auto-summary such as "Comms Trust") back as an Orca tab title.
  let title: string | undefined;
  const appDataHash = info.orcaAppDataHash;

  if (!orcaSessionId) {
    const found = await lookupOrcaAgent({
      conversationId: peerId,
      orcaAppDataHash: appDataHash,
      env,
    });
    if (!found) {
      return {
        ok: false,
        status: 'failed',
        error: `No active Orca chat tab found for peer ${peerId} (reopen the chat in Orca; do not spawn a Terminal window).`,
      };
    }
    orcaSessionId = found.agent.orcaSessionId;
    if (isMeaningfulOrcaTabTitle(found.agent.title)) {
      title = found.agent.title!.trim();
    }
  }

  const first = await wakeOrcaChatSession({
    orcaSessionId,
    stateDir,
    prompt: opts.prompt,
    env,
    bypassCooldown: opts.bypassCooldown,
  });
  if (first.ok || !info.orcaSessionId) {
    if (first.ok && !info.orcaSessionId) {
      persistRecoveredOrcaSession(stateDir, peerId, orcaSessionId, title);
    }
    return { ...first, ...(title ? { title } : {}) };
  }

  // If the saved orcaSessionId failed (e.g. reissued after Orca restart), re-resolve once via appDataHash.
  const reResolved = await lookupOrcaAgent({
    conversationId: peerId,
    orcaAppDataHash: appDataHash,
    env,
  });
  if (reResolved && reResolved.agent.orcaSessionId !== orcaSessionId) {
    const retryTitle = isMeaningfulOrcaTabTitle(reResolved.agent.title)
      ? reResolved.agent.title!.trim()
      : undefined;
    const retry = await wakeOrcaChatSession({
      orcaSessionId: reResolved.agent.orcaSessionId,
      stateDir,
      prompt: opts.prompt,
      env,
      bypassCooldown: opts.bypassCooldown,
    });
    if (retry.ok) {
      persistRecoveredOrcaSession(stateDir, peerId, reResolved.agent.orcaSessionId, retryTitle);
    }
    return { ...retry, ...(retryTitle ? { title: retryTitle } : {}) };
  }

  return { ...first, ...(title ? { title } : {}) };
}

/**
 * Reset in-memory and on-disk wake cooldowns (for unit tests).
 */
export function _resetOrcaWakeCooldownForTests(stateDir?: string): void {
  inflightWakeBySessionId.clear();
  if (stateDir) {
    rmSync(join(stateDir, 'orca-wake'), { recursive: true, force: true });
  }
}
