import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { isPidAlive, withLaunchLock } from './launcher.ts';
import { ensurePrivateDir } from './paths.ts';
import { writeAtomicPrivateJson } from './store.ts';

export type LineageRuntime = 'pi' | 'agy';
export type LineagePermissionMode = 'autonomous' | 'ask';
export type OwnershipKind = 'mine' | 'self' | 'orphan' | 'other' | 'unassigned';

export interface LineageNode {
  sessionId: string;
  parentId: string | null;
  runtime?: LineageRuntime;
  name?: string;
  cwd?: string;
  permissionMode?: LineagePermissionMode;
  revokedParents?: string[];
  updatedAt: string;
}

export interface LineageStoreFile {
  formatVersion: 1;
  nodes: Record<string, LineageNode>;
}

export interface LineageOwnershipInfo {
  parentId: string | null;
  ownerId: string | null;
  ownerName: string | null;
  ownership: OwnershipKind;
  directChild: boolean;
  hasBrokenLink: boolean;
  permissionMode?: LineagePermissionMode;
}

export interface StaleInstanceSummary {
  runtime: LineageRuntime;
  launchId: string;
  id?: string;
  name?: string;
  filePath: string;
}

export interface BrokenLinkSummary {
  sessionId: string;
  name?: string;
  parentId: string | null;
  reason: 'self_parent' | 'cycle';
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function lineageFilePath(stateDir: string): string {
  return join(stateDir, 'lineage.json');
}

function lineageLockPath(stateDir: string): string {
  return join(stateDir, 'lineage.lock');
}

function emptyStore(): LineageStoreFile {
  return { formatVersion: 1, nodes: {} };
}

function sanitizeNode(id: string, raw: unknown): LineageNode | null {
  if (!UUID_RE.test(id) || !raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const parentId = typeof r.parentId === 'string' && UUID_RE.test(r.parentId) ? r.parentId : null;
  const runtime = r.runtime === 'pi' || r.runtime === 'agy' ? r.runtime : undefined;
  const name = typeof r.name === 'string' && r.name.trim() ? r.name.trim() : undefined;
  const cwd = typeof r.cwd === 'string' && r.cwd.trim() ? r.cwd.trim() : undefined;
  const permissionMode = r.permissionMode === 'autonomous' || r.permissionMode === 'ask' ? r.permissionMode : undefined;
  const revokedParents = Array.isArray(r.revokedParents)
    ? [...new Set(r.revokedParents.filter((x): x is string => typeof x === 'string' && UUID_RE.test(x)))]
    : undefined;
  const updatedAt = typeof r.updatedAt === 'string' ? r.updatedAt : new Date().toISOString();
  return {
    sessionId: id,
    parentId,
    ...(runtime ? { runtime } : {}),
    ...(name ? { name } : {}),
    ...(cwd ? { cwd } : {}),
    ...(permissionMode ? { permissionMode } : {}),
    ...(revokedParents && revokedParents.length > 0 ? { revokedParents } : {}),
    updatedAt,
  };
}

export function readLineageStore(stateDir: string): LineageStoreFile {
  const filePath = lineageFilePath(stateDir);
  if (!existsSync(filePath)) return emptyStore();
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<LineageStoreFile>;
    if (!parsed || parsed.formatVersion !== 1 || !parsed.nodes || typeof parsed.nodes !== 'object') {
      return emptyStore();
    }
    const nodes: Record<string, LineageNode> = {};
    for (const [id, raw] of Object.entries(parsed.nodes)) {
      const clean = sanitizeNode(id, raw);
      if (clean) nodes[id] = clean;
    }
    return { formatVersion: 1, nodes };
  } catch {
    return emptyStore();
  }
}

async function mutateLineageStore<T>(stateDir: string, fn: (store: LineageStoreFile) => T): Promise<T> {
  ensurePrivateDir(stateDir);
  return withLaunchLock(lineageLockPath(stateDir), async () => {
    const store = readLineageStore(stateDir);
    const result = fn(store);
    writeAtomicPrivateJson(lineageFilePath(stateDir), store);
    return result;
  });
}

export function getAncestors(
  store: LineageStoreFile,
  sessionId: string,
): { ancestors: string[]; hasCycle: boolean; selfParent: boolean } {
  const ancestors: string[] = [];
  const visited = new Set<string>([sessionId]);
  let current = store.nodes[sessionId]?.parentId ?? null;
  let selfParent = false;
  let hasCycle = false;

  while (current) {
    if (current === sessionId && ancestors.length === 0) {
      selfParent = true;
      hasCycle = true;
      break;
    }
    if (visited.has(current)) {
      hasCycle = true;
      break;
    }
    visited.add(current);
    ancestors.push(current);
    current = store.nodes[current]?.parentId ?? null;
  }

  return { ancestors, hasCycle, selfParent };
}

export function isDescendantOf(store: LineageStoreFile, candidateId: string, ancestorId: string): boolean {
  if (!candidateId || !ancestorId || candidateId === ancestorId) return false;
  return getAncestors(store, candidateId).ancestors.includes(ancestorId);
}

export function getDescendants(store: LineageStoreFile, ancestorId: string): string[] {
  const out: string[] = [];
  for (const id of Object.keys(store.nodes)) {
    if (isDescendantOf(store, id, ancestorId)) {
      out.push(id);
    }
  }
  return out;
}

export function getDepthFromAncestor(store: LineageStoreFile, candidateId: string, ancestorId: string): number {
  const { ancestors } = getAncestors(store, candidateId);
  const idx = ancestors.indexOf(ancestorId);
  return idx === -1 ? -1 : idx + 1;
}

export function isParentRevoked(store: LineageStoreFile, parentId: string, childId: string): boolean {
  const revoked = store.nodes[childId]?.revokedParents;
  return Boolean(revoked && revoked.includes(parentId));
}

export function classifyOwnership(
  store: LineageStoreFile,
  sessionId: string,
  opts: {
    onlineIds: Set<string>;
    callerId?: string | null;
    managed: boolean;
    namesById?: Map<string, string>;
  },
): LineageOwnershipInfo {
  const node = store.nodes[sessionId];
  const parentId = node?.parentId ?? null;
  const { ancestors, hasCycle } = getAncestors(store, sessionId);
  const lookupName = (id: string | null): string | null => {
    if (!id) return null;
    return opts.namesById?.get(id) ?? store.nodes[id]?.name ?? null;
  };

  if (opts.callerId && sessionId === opts.callerId) {
    return {
      parentId,
      ownerId: parentId,
      ownerName: lookupName(parentId),
      ownership: 'self',
      directChild: false,
      hasBrokenLink: hasCycle,
      ...(node?.permissionMode ? { permissionMode: node.permissionMode } : {}),
    };
  }

  if (opts.callerId && ancestors.includes(opts.callerId)) {
    return {
      parentId,
      ownerId: opts.callerId,
      ownerName: lookupName(opts.callerId) ?? 'this chat',
      ownership: 'mine',
      directChild: parentId === opts.callerId,
      hasBrokenLink: hasCycle,
      ...(node?.permissionMode ? { permissionMode: node.permissionMode } : {}),
    };
  }

  if (parentId) {
    const activeAncestor = ancestors.find((id) => opts.onlineIds.has(id)) ?? null;
    if (activeAncestor) {
      return {
        parentId,
        ownerId: activeAncestor,
        ownerName: lookupName(activeAncestor),
        ownership: 'other',
        directChild: false,
        hasBrokenLink: hasCycle,
        ...(node?.permissionMode ? { permissionMode: node.permissionMode } : {}),
      };
    }
    return {
      parentId,
      ownerId: parentId,
      ownerName: lookupName(parentId),
      ownership: 'orphan',
      directChild: false,
      hasBrokenLink: hasCycle,
      ...(node?.permissionMode ? { permissionMode: node.permissionMode } : {}),
    };
  }

  // No recorded parentId: legacy managed window is an orphan; human-opened unmanaged window is unassigned.
  return {
    parentId: null,
    ownerId: null,
    ownerName: null,
    ownership: opts.managed ? 'orphan' : 'unassigned',
    directChild: false,
    hasBrokenLink: hasCycle,
    ...(node?.permissionMode ? { permissionMode: node.permissionMode } : {}),
  };
}

export async function recordSpawnLineage(
  stateDir: string,
  entry: {
    sessionId: string;
    parentId?: string | null;
    parentName?: string | null;
    parentRuntime?: LineageRuntime;
    runtime: LineageRuntime;
    name?: string;
    cwd?: string;
    permissionMode?: LineagePermissionMode;
  },
): Promise<LineageNode> {
  const now = new Date().toISOString();
  return mutateLineageStore(stateDir, (store) => {
    const validParent = entry.parentId && UUID_RE.test(entry.parentId) && entry.parentId !== entry.sessionId ? entry.parentId : null;
    if (validParent) {
      const existingParent = store.nodes[validParent];
      store.nodes[validParent] = {
        sessionId: validParent,
        parentId: existingParent?.parentId ?? null,
        ...(existingParent?.runtime ?? entry.parentRuntime ? { runtime: existingParent?.runtime ?? entry.parentRuntime } : {}),
        ...(entry.parentName || existingParent?.name ? { name: entry.parentName || existingParent?.name } : {}),
        ...(existingParent?.cwd ? { cwd: existingParent.cwd } : {}),
        ...(existingParent?.permissionMode ? { permissionMode: existingParent.permissionMode } : {}),
        ...(existingParent?.revokedParents?.length ? { revokedParents: existingParent.revokedParents } : {}),
        updatedAt: now,
      };
    }
    const prev = store.nodes[entry.sessionId];
    const next: LineageNode = {
      sessionId: entry.sessionId,
      parentId: validParent ?? prev?.parentId ?? null,
      runtime: entry.runtime,
      ...(entry.name || prev?.name ? { name: entry.name || prev?.name } : {}),
      ...(entry.cwd || prev?.cwd ? { cwd: entry.cwd || prev?.cwd } : {}),
      ...(entry.permissionMode || prev?.permissionMode ? { permissionMode: entry.permissionMode || prev?.permissionMode } : {}),
      ...(prev?.revokedParents?.length ? { revokedParents: prev.revokedParents } : {}),
      updatedAt: now,
    };
    store.nodes[entry.sessionId] = next;
    return next;
  });
}

export async function setParentRevocation(
  stateDir: string,
  actorId: string,
  targetId: string,
  revoked: boolean,
): Promise<void> {
  if (!UUID_RE.test(actorId) || !UUID_RE.test(targetId) || actorId === targetId) return;
  await mutateLineageStore(stateDir, (store) => {
    const updateChild = (childId: string, parentId: string) => {
      const node = store.nodes[childId];
      if (!node) return;
      const set = new Set(node.revokedParents ?? []);
      if (revoked) set.add(parentId);
      else set.delete(parentId);
      if (set.size > 0) node.revokedParents = [...set];
      else delete node.revokedParents;
      node.updatedAt = new Date().toISOString();
    };
    if (store.nodes[targetId]?.parentId === actorId) {
      updateChild(targetId, actorId);
    }
    if (store.nodes[actorId]?.parentId === targetId) {
      updateChild(actorId, targetId);
    }
  });
}

/**
 * Seamlessly transfers direct children from oldParentId -> newParentId on /clear or /new.
 * Preserves any explicit revoke marks so clearing never silently undoes a human revocation.
 */
export async function transferDirectChildren(
  stateDir: string,
  oldParentId: string,
  newParentId: string,
  opts?: { newParentName?: string | null; newParentRuntime?: LineageRuntime },
): Promise<{ transferred: Array<{ sessionId: string; runtime?: LineageRuntime; name?: string; revoked: boolean }> }> {
  if (!UUID_RE.test(oldParentId) || !UUID_RE.test(newParentId) || oldParentId === newParentId) {
    return { transferred: [] };
  }
  const now = new Date().toISOString();
  return mutateLineageStore(stateDir, (store) => {
    const directChildren = Object.values(store.nodes).filter((n) => n.parentId === oldParentId && n.sessionId !== newParentId);
    if (directChildren.length === 0) return { transferred: [] };

    const oldParentNode = store.nodes[oldParentId];
    const existingNew = store.nodes[newParentId];
    store.nodes[newParentId] = {
      sessionId: newParentId,
      parentId: existingNew?.parentId ?? oldParentNode?.parentId ?? null,
      ...(opts?.newParentRuntime ?? existingNew?.runtime ?? oldParentNode?.runtime
        ? { runtime: opts?.newParentRuntime ?? existingNew?.runtime ?? oldParentNode?.runtime }
        : {}),
      ...(opts?.newParentName || existingNew?.name || oldParentNode?.name
        ? { name: opts?.newParentName || existingNew?.name || oldParentNode?.name }
        : {}),
      ...(existingNew?.cwd || oldParentNode?.cwd ? { cwd: existingNew?.cwd || oldParentNode?.cwd } : {}),
      ...(existingNew?.permissionMode || oldParentNode?.permissionMode
        ? { permissionMode: existingNew?.permissionMode || oldParentNode?.permissionMode }
        : {}),
      ...(existingNew?.revokedParents?.length ? { revokedParents: existingNew.revokedParents } : {}),
      updatedAt: now,
    };

    const transferred: Array<{ sessionId: string; runtime?: LineageRuntime; name?: string; revoked: boolean }> = [];
    for (const child of directChildren) {
      const wasRevoked = Boolean(child.revokedParents?.includes(oldParentId));
      child.parentId = newParentId;
      if (wasRevoked) {
        const set = new Set(child.revokedParents ?? []);
        set.add(newParentId);
        child.revokedParents = [...set];
      }
      child.updatedAt = now;
      transferred.push({
        sessionId: child.sessionId,
        ...(child.runtime ? { runtime: child.runtime } : {}),
        ...(child.name ? { name: child.name } : {}),
        revoked: wasRevoked,
      });
    }
    return { transferred };
  });
}

export async function reparentTargets(
  stateDir: string,
  targets: Array<{ sessionId: string; runtime?: LineageRuntime; name?: string; cwd?: string }>,
  newParentId: string,
  opts?: { newParentName?: string | null; newParentRuntime?: LineageRuntime },
): Promise<
  Array<{
    sessionId: string;
    previousParentId: string | null;
    revoked: boolean;
  }>
> {
  if (!UUID_RE.test(newParentId)) {
    throw new Error('INVALID_INPUT: takeover requires a valid destination session ID.');
  }
  const now = new Date().toISOString();
  return mutateLineageStore(stateDir, (store) => {
    const existingNew = store.nodes[newParentId];
    store.nodes[newParentId] = {
      sessionId: newParentId,
      parentId: existingNew?.parentId ?? null,
      ...(opts?.newParentRuntime ?? existingNew?.runtime ? { runtime: opts?.newParentRuntime ?? existingNew?.runtime } : {}),
      ...(opts?.newParentName || existingNew?.name ? { name: opts?.newParentName || existingNew?.name } : {}),
      ...(existingNew?.cwd ? { cwd: existingNew.cwd } : {}),
      ...(existingNew?.permissionMode ? { permissionMode: existingNew.permissionMode } : {}),
      ...(existingNew?.revokedParents?.length ? { revokedParents: existingNew.revokedParents } : {}),
      updatedAt: now,
    };

    const results: Array<{ sessionId: string; previousParentId: string | null; revoked: boolean }> = [];
    for (const t of targets) {
      if (!UUID_RE.test(t.sessionId) || t.sessionId === newParentId) continue;
      // Guard against creating a cycle if newParentId is currently a descendant of t.sessionId
      if (isDescendantOf(store, newParentId, t.sessionId)) {
        const newParentNode = store.nodes[newParentId];
        if (newParentNode) newParentNode.parentId = null;
      }
      const prev = store.nodes[t.sessionId];
      const previousParentId = prev?.parentId ?? null;
      const next: LineageNode = {
        sessionId: t.sessionId,
        parentId: newParentId,
        ...(t.runtime ?? prev?.runtime ? { runtime: t.runtime ?? prev?.runtime } : {}),
        ...(t.name ?? prev?.name ? { name: t.name ?? prev?.name } : {}),
        ...(t.cwd ?? prev?.cwd ? { cwd: t.cwd ?? prev?.cwd } : {}),
        ...(prev?.permissionMode ? { permissionMode: prev.permissionMode } : {}),
        ...(prev?.revokedParents?.length ? { revokedParents: prev.revokedParents } : {}),
        updatedAt: now,
      };
      store.nodes[t.sessionId] = next;
      results.push({
        sessionId: t.sessionId,
        previousParentId,
        revoked: Boolean(next.revokedParents?.includes(newParentId)),
      });
    }
    return results;
  });
}

export function findBrokenLinks(store: LineageStoreFile): BrokenLinkSummary[] {
  const broken: BrokenLinkSummary[] = [];
  for (const node of Object.values(store.nodes)) {
    if (!node.parentId) continue;
    const { hasCycle, selfParent } = getAncestors(store, node.sessionId);
    if (hasCycle) {
      broken.push({
        sessionId: node.sessionId,
        ...(node.name ? { name: node.name } : {}),
        parentId: node.parentId,
        reason: selfParent ? 'self_parent' : 'cycle',
      });
    }
  }
  return broken;
}

export async function repairBrokenLinks(stateDir: string): Promise<BrokenLinkSummary[]> {
  return mutateLineageStore(stateDir, (store) => {
    const broken = findBrokenLinks(store);
    const now = new Date().toISOString();
    for (const item of broken) {
      const node = store.nodes[item.sessionId];
      if (node) {
        node.parentId = null;
        node.updatedAt = now;
      }
    }
    return broken;
  });
}

const INSTANCE_GRACE_MS = 15_000;

/**
 * Scans both AGY (`instances/`) and Pi (`pi-instances/`) managed tracking directories for
 * dead/crashed instance files without deleting them (used by cleanup scan preview).
 */
export function scanStaleInstances(stateDir: string): StaleInstanceSummary[] {
  const stale: StaleInstanceSummary[] = [];
  const now = Date.now();

  const scanDir = (dirPath: string, runtime: LineageRuntime) => {
    if (!existsSync(dirPath)) return;
    let files: string[] = [];
    try {
      files = readdirSync(dirPath).filter((f) => f.endsWith('.json'));
    } catch {
      return;
    }
    for (const file of files) {
      const full = join(dirPath, file);
      try {
        const rec = JSON.parse(readFileSync(full, 'utf8')) as Record<string, unknown>;
        const startedMs = typeof rec.startedAt === 'string' ? Date.parse(rec.startedAt) : NaN;
        if (Number.isFinite(startedMs) && now - startedMs < INSTANCE_GRACE_MS) continue;
        const pids = [rec.agyPid, rec.piPid, rec.launcherPid, rec.shellPid].filter(
          (p): p is number => typeof p === 'number' && Number.isSafeInteger(p) && p > 0,
        );
        const anyAlive = pids.some((p) => isPidAlive(p));
        if (!anyAlive) {
          const id =
            typeof rec.conversationId === 'string'
              ? rec.conversationId
              : typeof rec.sessionId === 'string'
                ? rec.sessionId
                : undefined;
          stale.push({
            runtime,
            launchId: typeof rec.launchId === 'string' ? rec.launchId : file.replace(/\.json$/, ''),
            ...(id ? { id } : {}),
            ...(typeof rec.name === 'string' && rec.name.trim() ? { name: rec.name.trim() } : {}),
            filePath: full,
          });
        }
      } catch {
        stale.push({
          runtime,
          launchId: file.replace(/\.json$/, ''),
          filePath: full,
        });
      }
    }
  };

  scanDir(join(stateDir, 'instances'), 'agy');
  scanDir(join(stateDir, 'pi-instances'), 'pi');
  return stale;
}

export function removeStaleInstances(items: StaleInstanceSummary[]): number {
  let removed = 0;
  for (const item of items) {
    try {
      if (existsSync(item.filePath)) {
        rmSync(item.filePath, { force: true });
        removed += 1;
      }
    } catch {
      // Ignore concurrent cleanup
    }
  }
  return removed;
}
