import { createHash, randomUUID } from 'node:crypto';
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// One broker-owned durable lookup table per unordered exact pair:
//   state === 1: approved forever until deliberately revoked
//   state === 0: deliberately revoked forever until explicitly re-approved
//   absent:      falls back to `defaultAllow` (false = per-pair, true = local trust)
export type PairMode = 'session' | 'remembered' | 'none';
export type PairView = { peer: string; mode: PairMode; context?: string; revision: number; revoked?: boolean };
type StoredPair = { a: string; b: string; scope: string | null; state: 1 | 0; context: string; revision: number };
type LegacyRememberedV2 = { a: string; b: string; scope: string | null; context: string; revision: number };
type FileDataV2 = { formatVersion: 2; pairs: LegacyRememberedV2[]; sha256: string };
type FileDataV3 = { formatVersion: 3; defaultAllow: boolean; trustRevision?: number; pairs: StoredPair[]; sha256: string };

const DEFAULT_CONTEXT = 'Approved';
const json = (value: unknown) => JSON.stringify(value);
const hash = (value: unknown) => createHash('sha256').update(json(value)).digest('hex');

export const pairKey = (scope: string | undefined, a: string, b: string) =>
  json([scope ?? null, ...[a, b].sort()]);

function orderedPair(a: string, b: string): [string, string] {
  return a < b ? [a, b] : [b, a];
}

export interface DecideOptions {
  /** Only explicit human approvals may flip a deliberate `0` revocation back to `1`. Defaults to `true`. */
  explicit?: boolean;
  /** Called before transitioning a pair from effectively denied to allowed (e.g., to settle old revoked mail). */
  beforeGrant?: (a: string, b: string) => void;
}

export interface DecideManyOptions extends DecideOptions {
  /** When `mode !== 'none'` and `mesh: true`, also link peer-to-peer edges among targets (never overwriting `0`). */
  mesh?: boolean;
  /** When set with `mesh: true` (e.g., spawning a new child), only add edges incident to this anchor ID. */
  meshAnchorId?: string;
}

export class PairApprovalStore {
  private readonly file: string;
  private readonly pairs = new Map<string, StoredPair>();
  private _defaultAllow = false;
  private revision = 0;
  // Set when an unreadable file was moved aside at startup; reported once in broker logs.
  readonly recovered: string | undefined;

  constructor(runtimeDir: string) {
    this.file = join(runtimeDir, 'pair-approvals.json');
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    if (existsSync(this.file)) {
      try {
        const parsed: unknown = JSON.parse(readFileSync(this.file, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw Error('invalid root object');
        }
        const raw = parsed as Record<string, unknown>;
        if (raw.formatVersion === 3) {
          const defaultAllow = raw.defaultAllow;
          const pairs = raw.pairs;
          const trustRevision = raw.trustRevision;
          if (typeof defaultAllow !== 'boolean' || !Array.isArray(pairs)) {
            throw Error('invalid v3 schema');
          }
          const expectedV3WithRev =
            typeof trustRevision === 'number' && Number.isSafeInteger(trustRevision)
              ? hash([3, defaultAllow, trustRevision, pairs])
              : null;
          const expectedV3Legacy = hash([3, defaultAllow, pairs]);
          if (raw.sha256 !== expectedV3WithRev && raw.sha256 !== expectedV3Legacy) {
            throw Error('invalid v3 checksum');
          }
          this._defaultAllow = defaultAllow;
          if (typeof trustRevision === 'number' && Number.isSafeInteger(trustRevision)) {
            this.revision = Math.max(this.revision, trustRevision);
          }
          for (const item of pairs) {
            const value = item as Partial<StoredPair> | null;
            if (
              !value ||
              typeof value.a !== 'string' ||
              typeof value.b !== 'string' ||
              value.a >= value.b ||
              (typeof value.scope !== 'string' && value.scope !== null) ||
              (value.state !== 1 && value.state !== 0) ||
              typeof value.context !== 'string' ||
              !Number.isSafeInteger(value.revision)
            ) {
              throw Error('malformed v3 pair entry');
            }
            const stored = value as StoredPair;
            this.pairs.set(pairKey(stored.scope ?? undefined, stored.a, stored.b), stored);
            this.revision = Math.max(this.revision, stored.revision);
          }
        } else if (raw.formatVersion === 2) {
          const pairs = raw.pairs;
          if (!Array.isArray(pairs) || hash([2, pairs]) !== raw.sha256) {
            throw Error('invalid v2 checksum or schema');
          }
          this._defaultAllow = false;
          for (const item of pairs) {
            const value = item as Partial<LegacyRememberedV2> | null;
            if (
              !value ||
              typeof value.a !== 'string' ||
              typeof value.b !== 'string' ||
              value.a >= value.b ||
              (typeof value.scope !== 'string' && value.scope !== null) ||
              typeof value.context !== 'string' ||
              !Number.isSafeInteger(value.revision)
            ) {
              throw Error('malformed v2 pair entry');
            }
            const legacy = value as LegacyRememberedV2;
            const migrated: StoredPair = {
              a: legacy.a,
              b: legacy.b,
              scope: legacy.scope,
              state: 1,
              context: legacy.context,
              revision: legacy.revision,
            };
            this.pairs.set(pairKey(migrated.scope ?? undefined, migrated.a, migrated.b), migrated);
            this.revision = Math.max(this.revision, migrated.revision);
          }
        } else {
          throw Error('invalid version');
        }
      } catch (error) {
        // An unreadable file can only lose stored approvals, never grant one.
        // Keep it for inspection and continue with a clean table.
        this.pairs.clear();
        this._defaultAllow = false;
        const aside = `${this.file}.unreadable-${Date.now()}`;
        renameSync(this.file, aside);
        this.recovered = `Unreadable pair approvals (${String(error)}) moved to ${aside}; approvals must be granted again.`;
      }
    }
    this.importLegacyLineageRevocations(runtimeDir);
  }

  private importLegacyLineageRevocations(runtimeDir: string) {
    const lineagePath = join(runtimeDir, 'agy-state', 'lineage.json');
    if (!existsSync(lineagePath)) return;
    let imported = false;
    try {
      const parsed: unknown = JSON.parse(readFileSync(lineagePath, 'utf8'));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const raw = parsed as { formatVersion?: unknown; nodes?: unknown };
      if (raw.formatVersion !== 1 || !raw.nodes || typeof raw.nodes !== 'object' || Array.isArray(raw.nodes)) return;
      for (const [childId, nodeRaw] of Object.entries(raw.nodes as Record<string, unknown>)) {
        if (!nodeRaw || typeof nodeRaw !== 'object' || Array.isArray(nodeRaw)) continue;
        const revokedParents = (nodeRaw as { revokedParents?: unknown }).revokedParents;
        if (!Array.isArray(revokedParents)) continue;
        for (const parentId of revokedParents) {
          if (typeof parentId !== 'string' || !parentId || parentId === childId) continue;
          const key = pairKey(undefined, childId, parentId);
          if (this.pairs.has(key)) continue;
          const [a, b] = orderedPair(childId, parentId);
          this.pairs.set(key, {
            a,
            b,
            scope: null,
            state: 0,
            context: '',
            revision: ++this.revision,
          });
          imported = true;
        }
      }
      if (imported) {
        this.persist(this.pairs, this._defaultAllow, this.revision);
      }
    } catch {
      // Best-effort legacy revocation import; never fail broker startup if lineage.json is unreadable.
    }
  }

  get defaultAllow(): boolean {
    return this._defaultAllow;
  }

  get currentRevision(): number {
    return this.revision;
  }

  private persist(nextPairs: Map<string, StoredPair>, nextDefaultAllow: boolean, nextTrustRevision: number) {
    const pairs = [...nextPairs.values()].sort((x, y) =>
      pairKey(x.scope ?? undefined, x.a, x.b).localeCompare(pairKey(y.scope ?? undefined, y.a, y.b)),
    );
    const temp = `${this.file}.tmp.${process.pid}.${randomUUID()}`;
    try {
      const payload: FileDataV3 = {
        formatVersion: 3,
        defaultAllow: nextDefaultAllow,
        trustRevision: nextTrustRevision,
        pairs,
        sha256: hash([3, nextDefaultAllow, nextTrustRevision, pairs]),
      };
      writeFileSync(temp, json(payload), { mode: 0o600 });
      const fd = openSync(temp, 'r+');
      try { fsyncSync(fd); } finally { closeSync(fd); }
      renameSync(temp, this.file);
      try {
        const dir = openSync(dirname(this.file), 'r');
        try { fsyncSync(dir); } finally { closeSync(dir); }
      } catch { /* Directory fsync is unsupported on some platforms. */ }
    } finally {
      rmSync(temp, { force: true });
    }
  }

  /** Effective permission lookup: explicit `1` -> allowed, explicit `0` -> denied/revoked, absent -> `defaultAllow`. */
  state(scope: string | undefined, id: string, peer: string): PairView {
    const saved = this.pairs.get(pairKey(scope, id, peer));
    if (saved) {
      if (saved.state === 1) {
        return { peer, mode: 'remembered', context: saved.context, revision: saved.revision };
      }
      return { peer, mode: 'none', revoked: true, revision: saved.revision };
    }
    if (this._defaultAllow) {
      return { peer, mode: 'remembered', context: 'Local trust', revision: this.revision };
    }
    return { peer, mode: 'none', revision: this.revision };
  }

  /** Explicit table entry only (never synthesizes default-derived rows). */
  explicitState(scope: string | undefined, id: string, peer: string): PairView | undefined {
    const saved = this.pairs.get(pairKey(scope, id, peer));
    if (!saved) return undefined;
    if (saved.state === 1) {
      return { peer, mode: 'remembered', context: saved.context, revision: saved.revision };
    }
    return { peer, mode: 'none', revoked: true, revision: saved.revision };
  }

  /** Lists all explicit rows (both `1` approved and `0` revoked) for `id` in `scope`. */
  list(scope: string | undefined, id: string): PairView[] {
    const rows: PairView[] = [];
    for (const p of this.pairs.values()) {
      if (p.scope !== (scope ?? null)) continue;
      if (p.a !== id && p.b !== id) continue;
      const peer = p.a === id ? p.b : p.a;
      rows.push(
        p.state === 1
          ? { peer, mode: 'remembered', context: p.context, revision: p.revision }
          : { peer, mode: 'none', revoked: true, revision: p.revision },
      );
    }
    return rows.sort((x, y) => x.peer.localeCompare(y.peer));
  }

  private applyEdge(
    next: Map<string, StoredPair>,
    scope: string | undefined,
    idA: string,
    idB: string,
    targetState: 1 | 0,
    context: string,
    explicit: boolean,
    nextRevision: () => number,
    beforeGrant?: (a: string, b: string) => void,
  ): boolean {
    if (idA === idB) return false;
    const [a, b] = orderedPair(idA, idB);
    const key = pairKey(scope, a, b);
    const existing = next.get(key);
    const wasEffectivelyAllowed = existing ? existing.state === 1 : this._defaultAllow;

    if (targetState === 1) {
      if (existing?.state === 0 && !explicit) {
        return false; // Deliberate revocation wins over every automatic grant.
      }
      const cleanContext = context.trim().slice(0, 300) || DEFAULT_CONTEXT;
      if (existing?.state === 1 && existing.context === cleanContext) {
        return false; // Already approved with same context; no-op.
      }
      if (!wasEffectivelyAllowed) {
        beforeGrant?.(a, b);
      }
      next.set(key, { a, b, scope: scope ?? null, state: 1, context: cleanContext, revision: nextRevision() });
      return true;
    }

    // targetState === 0 (deliberate revocation)
    if (existing?.state === 0) {
      return false;
    }
    next.set(key, { a, b, scope: scope ?? null, state: 0, context: '', revision: nextRevision() });
    return true;
  }

  /**
   * Commit one durable pair decision (`1` for allow, `0` for revoke).
   * Works whether the peer is online or offline. Legacy `'session'` is stored durably as `1` (never expires or downgrades).
   */
  decide(
    scope: string | undefined,
    id: string,
    peer: string,
    mode: PairMode,
    context: string,
    optionsOrRuntimes?: DecideOptions | ((id: string) => string | undefined),
  ): PairView {
    if (id === peer) throw Error('INVALID_INPUT: cannot approve own session');
    const options: DecideOptions = typeof optionsOrRuntimes === 'function' ? {} : (optionsOrRuntimes ?? {});
    const explicit = options.explicit ?? true;
    const targetState: 1 | 0 = mode === 'none' ? 0 : 1;
    const next = new Map(this.pairs);
    let rev = this.revision;
    const changed = this.applyEdge(
      next,
      scope,
      id,
      peer,
      targetState,
      context,
      explicit,
      () => ++rev,
      options.beforeGrant,
    );
    if (changed) {
      this.persist(next, this._defaultAllow, rev);
      this.pairs.clear();
      for (const [k, v] of next) this.pairs.set(k, v);
      this.revision = rev;
    }
    return this.explicitState(scope, id, peer) ?? this.state(scope, id, peer);
  }

  /**
   * Commit multiple pair decisions atomically.
   * When `mode !== 'none'` and `mesh: true`:
   * - If `meshAnchorId` is set (e.g., spawning a new child), links `(id, meshAnchorId)` plus `(target, meshAnchorId)` for each other target.
   * - Otherwise links `(id, target)` for each target plus `(target_i, target_j)` among targets (incidental mesh edges never overwrite `0`).
   */
  decideMany(
    scope: string | undefined,
    id: string,
    peerIds: readonly string[],
    mode: PairMode,
    context: string,
    options: DecideManyOptions = {},
  ): { statuses: PairView[]; affectedPairs: Array<[string, string]> } {
    const uniqueTargets = [...new Set(peerIds.filter((p) => typeof p === 'string' && p.length > 0 && p !== id))];
    const explicit = options.explicit ?? true;
    const targetState: 1 | 0 = mode === 'none' ? 0 : 1;
    const next = new Map(this.pairs);
    let rev = this.revision;
    const affectedKeys = new Set<string>();
    const affectedPairs: Array<[string, string]> = [];

    const record = (x: string, y: string, edgeExplicit: boolean) => {
      if (x === y) return;
      const changed = this.applyEdge(next, scope, x, y, targetState, context, edgeExplicit, () => ++rev, options.beforeGrant);
      if (changed) {
        const [a, b] = orderedPair(x, y);
        const k = pairKey(scope, a, b);
        if (!affectedKeys.has(k)) {
          affectedKeys.add(k);
          affectedPairs.push([a, b]);
        }
      }
    };

    if (targetState === 1 && options.mesh && options.meshAnchorId && options.meshAnchorId !== id) {
      const anchor = options.meshAnchorId;
      record(id, anchor, explicit);
      for (const peer of uniqueTargets) {
        if (peer !== anchor) record(peer, anchor, false);
      }
    } else {
      for (const peer of uniqueTargets) {
        record(id, peer, explicit);
      }
      if (targetState === 1 && options.mesh) {
        for (let i = 0; i < uniqueTargets.length; i++) {
          for (let j = i + 1; j < uniqueTargets.length; j++) {
            record(uniqueTargets[i]!, uniqueTargets[j]!, false);
          }
        }
      }
    }

    if (affectedPairs.length > 0) {
      this.persist(next, this._defaultAllow, rev);
      this.pairs.clear();
      for (const [k, v] of next) this.pairs.set(k, v);
      this.revision = rev;
    }

    const statusPeers = options.meshAnchorId && options.meshAnchorId !== id
      ? [...new Set([options.meshAnchorId, ...uniqueTargets])]
      : uniqueTargets;
    const statuses = statusPeers.map((peer) => this.explicitState(scope, id, peer) ?? this.state(scope, id, peer));
    return { statuses, affectedPairs };
  }

  /**
   * Copy all explicit rows (`1` approvals and `0` revocations) of `fromId` onto `toId` atomically.
   * Existing `0` revocations on `toId` are never overwritten.
   */
  carryOver(
    scope: string | undefined,
    fromId: string,
    toId: string,
    options: { beforeGrant?: (a: string, b: string) => void } = {},
  ): { statuses: PairView[]; affectedPairs: Array<[string, string]>; copied: number } {
    if (fromId === toId) return { statuses: [], affectedPairs: [], copied: 0 };
    const next = new Map(this.pairs);
    let rev = this.revision;
    const affectedPairs: Array<[string, string]> = [];
    const targetPeers: string[] = [];

    for (const row of this.pairs.values()) {
      if (row.scope !== (scope ?? null)) continue;
      if (row.a !== fromId && row.b !== fromId) continue;
      const other = row.a === fromId ? row.b : row.a;
      if (other === toId) continue;
      const changed = this.applyEdge(
        next,
        scope,
        toId,
        other,
        row.state,
        row.context,
        false,
        () => ++rev,
        options.beforeGrant,
      );
      if (changed) {
        affectedPairs.push(orderedPair(toId, other));
        targetPeers.push(other);
      }
    }

    if (affectedPairs.length > 0) {
      this.persist(next, this._defaultAllow, rev);
      this.pairs.clear();
      for (const [k, v] of next) this.pairs.set(k, v);
      this.revision = rev;
    }

    const statuses = targetPeers.map((peer) => this.explicitState(scope, toId, peer) ?? this.state(scope, toId, peer));
    return { statuses, affectedPairs, copied: affectedPairs.length };
  }

  /** Toggle the broker's local default (`false` = per-pair, `true` = allow all non-revoked local pairs). */
  setDefaultAllow(
    defaultAllow: boolean,
    options: { beforeEnable?: () => void } = {},
  ): { defaultAllow: boolean; revision: number; changed: boolean } {
    if (this._defaultAllow === defaultAllow) {
      return { defaultAllow: this._defaultAllow, revision: this.revision, changed: false };
    }
    if (defaultAllow) {
      options.beforeEnable?.();
    }
    const nextRev = this.revision + 1;
    this.persist(this.pairs, defaultAllow, nextRev);
    this._defaultAllow = defaultAllow;
    this.revision = nextRev;
    return { defaultAllow: this._defaultAllow, revision: this.revision, changed: true };
  }
}
