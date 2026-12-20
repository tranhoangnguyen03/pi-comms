import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  existsSync,
  fsyncSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Id, validate } from '../../core/schema.ts';
import { isRecoveryEvent, type RecoveryEvent, type SaveState } from '../../core/session-records.ts';
import { PRIVATE_FILE_MODE, ensurePrivateDir } from './paths.ts';

export interface PeerRegistryRecord {
  conversationId: string;
  enabled: boolean;
  name?: string;
  lsTitle?: string;
  orcaTitle?: string;
  manualName?: boolean;
  cwd?: string;
  host?: 'orca' | 'cli';
  orcaSessionId?: string;
  orcaAppDataHash?: string;
  updatedAt: string;
}

export interface AgyConfigRecord {
  formatVersion: 1;
  autoConnect: boolean;
  updatedAt: string;
}

export function readAgyConfig(stateDir: string): AgyConfigRecord | null {
  const filePath = join(stateDir, 'config.json');
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<AgyConfigRecord>;
    if (parsed?.formatVersion === 1 && typeof parsed.autoConnect === 'boolean') {
      return {
        formatVersion: 1,
        autoConnect: parsed.autoConnect,
        updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date().toISOString(),
      };
    }
    return null;
  } catch {
    return null;
  }
}

export function writeAgyConfig(stateDir: string, autoConnect: boolean): AgyConfigRecord {
  const filePath = join(stateDir, 'config.json');
  const record: AgyConfigRecord = {
    formatVersion: 1,
    autoConnect,
    updatedAt: new Date().toISOString(),
  };
  writeAtomicPrivateJson(filePath, record);
  return record;
}

export function isAgyAutoConnectEnabled(stateDir: string): boolean {
  const cfg = readAgyConfig(stateDir);
  return cfg ? cfg.autoConnect : true;
}

export function isAgyExplicitlyDisconnected(stateDir: string): boolean {
  return readAgyConfig(stateDir)?.autoConnect === false;
}

interface LegacyPeerRegistryFile {
  formatVersion: 1;
  peers: Record<string, PeerRegistryRecord>;
}

type PeerReadResult =
  | { status: 'missing' }
  | { status: 'ok'; record: PeerRegistryRecord }
  | { status: 'corrupt'; reason: string };

export function assertConversationId(conversationId: string): string {
  validate(Id, conversationId);
  return conversationId;
}

function isValidPeerRecord(value: unknown, expectedId: string): value is PeerRegistryRecord {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<PeerRegistryRecord>;
  return (
    rec.conversationId === expectedId &&
    typeof rec.enabled === 'boolean' &&
    typeof rec.updatedAt === 'string' &&
    (rec.name === undefined || typeof rec.name === 'string') &&
    (rec.lsTitle === undefined || typeof rec.lsTitle === 'string') &&
    (rec.orcaTitle === undefined || typeof rec.orcaTitle === 'string') &&
    (rec.manualName === undefined || typeof rec.manualName === 'boolean') &&
    (rec.cwd === undefined || typeof rec.cwd === 'string') &&
    (rec.host === undefined || rec.host === 'orca' || rec.host === 'cli') &&
    (rec.orcaSessionId === undefined || typeof rec.orcaSessionId === 'string') &&
    (rec.orcaAppDataHash === undefined || typeof rec.orcaAppDataHash === 'string')
  );
}

function renameWithWinRetry(fromPath: string, toPath: string): void {
  if (process.platform !== 'win32') {
    renameSync(fromPath, toPath);
    return;
  }
  const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      renameSync(fromPath, toPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === 4) {
        throw err;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
}

export class PeerRegistry {
  private readonly peersDir: string;
  private readonly legacyFilePath: string;

  constructor(stateDir: string) {
    this.peersDir = join(stateDir, 'peers');
    this.legacyFilePath = join(stateDir, 'peers.json');
  }

  private peerFilePath(conversationId: string): string {
    assertConversationId(conversationId);
    return join(this.peersDir, `${conversationId}.json`);
  }

  private readPeerFile(conversationId: string): PeerReadResult {
    const filePath = this.peerFilePath(conversationId);
    if (!existsSync(filePath)) {
      return { status: 'missing' };
    }
    try {
      const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
      if (!isValidPeerRecord(parsed, conversationId)) {
        return { status: 'corrupt', reason: `Invalid peer metadata record in ${filePath}` };
      }
      return { status: 'ok', record: parsed };
    } catch (err) {
      return { status: 'corrupt', reason: err instanceof Error ? err.message : String(err) };
    }
  }

  private readLegacyPeers(): Record<string, PeerRegistryRecord> {
    if (!existsSync(this.legacyFilePath)) return {};
    try {
      const parsed = JSON.parse(readFileSync(this.legacyFilePath, 'utf8')) as Partial<LegacyPeerRegistryFile>;
      if (parsed.formatVersion !== 1 || !parsed.peers || typeof parsed.peers !== 'object') {
        return {};
      }
      const out: Record<string, PeerRegistryRecord> = {};
      for (const [id, rec] of Object.entries(parsed.peers)) {
        try {
          assertConversationId(id);
        } catch {
          continue;
        }
        if (isValidPeerRecord(rec, id)) {
          out[id] = rec;
        }
      }
      return out;
    } catch {
      return {};
    }
  }

  private writePeerFile(record: PeerRegistryRecord): void {
    const filePath = this.peerFilePath(record.conversationId);
    ensurePrivateDir(dirname(filePath));
    const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
    try {
      writeFileSync(tmp, JSON.stringify(record, null, 2) + '\n', { mode: PRIVATE_FILE_MODE });
      const fd = openSync(tmp, 'r+');
      try {
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameWithWinRetry(tmp, filePath);
      if (process.platform !== 'win32') {
        chmodSync(filePath, PRIVATE_FILE_MODE);
      }
    } finally {
      rmSync(tmp, { force: true });
    }
  }

  isEnabled(conversationId: string): boolean {
    assertConversationId(conversationId);
    return this.get(conversationId)?.enabled === true;
  }

  get(conversationId: string): PeerRegistryRecord | undefined {
    assertConversationId(conversationId);
    const res = this.readPeerFile(conversationId);
    if (res.status === 'ok') return { ...res.record };
    if (res.status === 'corrupt') return undefined;
    const legacy = this.readLegacyPeers()[conversationId];
    return legacy ? { ...legacy } : undefined;
  }

  upsert(
    conversationId: string,
    patch: {
      enabled?: boolean;
      name?: string;
      lsTitle?: string;
      orcaTitle?: string;
      manualName?: boolean;
      cwd?: string;
      host?: 'orca' | 'cli';
      orcaSessionId?: string;
      orcaAppDataHash?: string;
    },
  ): PeerRegistryRecord {
    assertConversationId(conversationId);
    const current = this.readPeerFile(conversationId);
    if (current.status === 'corrupt') {
      throw new Error(`PEER_REGISTRY_CORRUPT: ${current.reason}`);
    }
    const existing =
      current.status === 'ok' ? current.record : this.readLegacyPeers()[conversationId];
    const next: PeerRegistryRecord = {
      conversationId,
      enabled: patch.enabled ?? existing?.enabled ?? false,
      ...(patch.name !== undefined ? { name: patch.name } : existing?.name ? { name: existing.name } : {}),
      ...(patch.lsTitle !== undefined
        ? { lsTitle: patch.lsTitle }
        : existing?.lsTitle
          ? { lsTitle: existing.lsTitle }
          : {}),
      ...(patch.orcaTitle !== undefined
        ? { orcaTitle: patch.orcaTitle }
        : existing?.orcaTitle
          ? { orcaTitle: existing.orcaTitle }
          : {}),
      ...(patch.manualName !== undefined
        ? { manualName: patch.manualName }
        : existing?.manualName !== undefined
          ? { manualName: existing.manualName }
          : {}),
      ...(patch.cwd !== undefined ? { cwd: patch.cwd } : existing?.cwd ? { cwd: existing.cwd } : {}),
      ...(patch.host !== undefined ? { host: patch.host } : existing?.host ? { host: existing.host } : {}),
      ...(patch.orcaSessionId !== undefined
        ? { orcaSessionId: patch.orcaSessionId }
        : existing?.orcaSessionId
          ? { orcaSessionId: existing.orcaSessionId }
          : {}),
      ...(patch.orcaAppDataHash !== undefined
        ? { orcaAppDataHash: patch.orcaAppDataHash }
        : existing?.orcaAppDataHash
          ? { orcaAppDataHash: existing.orcaAppDataHash }
          : {}),
      updatedAt: new Date().toISOString(),
    };
    this.writePeerFile(next);
    return { ...next };
  }

  list(): PeerRegistryRecord[] {
    const byId = new Map<string, PeerRegistryRecord>();
    for (const [id, rec] of Object.entries(this.readLegacyPeers())) {
      byId.set(id, rec);
    }
    if (existsSync(this.peersDir)) {
      let entries: string[] = [];
      try {
        entries = readdirSync(this.peersDir);
      } catch {
        entries = [];
      }
      for (const file of entries) {
        if (!file.endsWith('.json') || file.includes('.tmp.')) continue;
        const convId = file.slice(0, -'.json'.length);
        try {
          assertConversationId(convId);
        } catch {
          continue;
        }
        const res = this.readPeerFile(convId);
        if (res.status === 'ok') {
          byId.set(convId, res.record);
        } else if (res.status === 'corrupt') {
          // Do not fall back to stale legacy entry if the primary per-peer file is corrupt.
          byId.delete(convId);
        }
      }
    }
    return [...byId.values()].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt));
  }

  resolve(query: string): string {
    try {
      validate(Id, query);
      return query;
    } catch {
      // Fall back to exact unique peer name lookup.
    }
    const matches = this.list().filter((p) => p.enabled && p.name === query);
    if (matches.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: multiple peers named "${query}": ${matches.map((m) => m.conversationId).join(', ')}`,
      );
    }
    if (matches.length === 1) {
      return matches[0].conversationId;
    }
    throw new Error(`PEER_NOT_FOUND: no saved Antigravity peer matching "${query}"`);
  }
}

export class AgySessionStore {
  private readonly filePath: string;
  private blockedReason: string | undefined;

  constructor(stateDir: string, readonly conversationId: string) {
    assertConversationId(conversationId);
    this.filePath = join(stateDir, 'conversations', `${conversationId}.jsonl`);
  }

  load(): { events: RecoveryEvent[]; state: SaveState; blocked: boolean; reason?: string } {
    if (!existsSync(this.filePath)) {
      this.blockedReason = undefined;
      return { events: [], state: 'saved', blocked: false };
    }
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.blockedReason = `Unreadable Antigravity communication log: ${reason}`;
      return { events: [], state: 'volatile', blocked: true, reason: this.blockedReason };
    }

    const events: RecoveryEvent[] = [];
    for (const line of raw.split('\n')) {
      if (!line.trim()) continue;
      try {
        const parsed = JSON.parse(line) as unknown;
        if (!isRecoveryEvent(parsed)) {
          throw new Error('Invalid recovery event record');
        }
        events.push(parsed);
      } catch (err) {
        const reason = err instanceof Error ? err.message : String(err);
        this.blockedReason = `Corrupt Antigravity communication record: ${reason}`;
        return { events, state: 'volatile', blocked: true, reason: this.blockedReason };
      }
    }

    this.blockedReason = undefined;
    return { events, state: 'saved', blocked: false };
  }

  append = (event: RecoveryEvent): SaveState => {
    if (this.blockedReason) {
      throw new Error(`RECOVERY_BLOCKED: ${this.blockedReason}`);
    }
    try {
      ensurePrivateDir(dirname(this.filePath));
      const fd = openSync(this.filePath, 'a', PRIVATE_FILE_MODE);
      try {
        const buf = Buffer.from(JSON.stringify(event) + '\n', 'utf8');
        let offset = 0;
        while (offset < buf.length) {
          const written = writeSync(fd, buf, offset, buf.length - offset);
          if (written <= 0) {
            throw new Error('Short write (0 bytes) while appending communication record');
          }
          offset += written;
        }
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      return 'saved';
    } catch (err) {
      this.blockedReason ??= `Failed writing Antigravity communication log: ${err instanceof Error ? err.message : String(err)}`;
      throw err;
    }
  };
}

export function writeAtomicPrivateJson(filePath: string, value: unknown): void {
  ensurePrivateDir(dirname(filePath));
  const tmp = `${filePath}.tmp.${process.pid}.${randomUUID()}`;
  try {
    writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', { mode: PRIVATE_FILE_MODE });
    renameWithWinRetry(tmp, filePath);
    if (process.platform !== 'win32') {
      chmodSync(filePath, PRIVATE_FILE_MODE);
    }
  } finally {
    rmSync(tmp, { force: true });
  }
}
