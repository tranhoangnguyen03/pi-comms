import { basename } from 'node:path';

export type HumanPairCommand =
  | { kind: 'approve_list' }
  | { kind: 'approve_help' }
  | { kind: 'approve'; target: string; targets: string[]; mode: 'remembered' | 'session'; mesh?: boolean; context: string }
  | { kind: 'revoke_list' }
  | { kind: 'revoke_help' }
  | { kind: 'revoke'; target: string; targets: string[] }
  | { kind: 'trust'; mode: 'status' | 'local' | 'pair' }
  | { kind: 'disconnect' }
  | { kind: 'error'; command: 'approve' | 'revoke' | 'trust' | 'disconnect'; message: string };

export type AskQuestionControlAction =
  | { kind: 'connect' }
  | { kind: 'approve'; targets: string[]; mesh?: boolean }
  | { kind: 'revoke'; targets: string[] }
  | { kind: 'trust'; mode: 'local' | 'pair' }
  | { kind: 'disconnect' };

export interface HumanPeerSummary {
  id: string;
  name: string;
  presence: 'online' | 'offline';
  approved: boolean;
  revoked?: boolean;
  remembered?: boolean;
  context?: string | null;
  runtime?: 'pi' | 'agy';
  cwd?: string;
}

export type PiCommsMenuOptionAction =
  | { kind: 'trust_local' }
  | { kind: 'approve_peers'; peerIds: string[]; mesh?: boolean }
  | { kind: 'revoke_peers'; peerIds: string[] }
  | { kind: 'open_peer_picker'; filter: 'named' | 'unnamed'; page: number }
  | { kind: 'open_revoke_page'; page: number }
  | { kind: 'cancel' };

export interface PiCommsMenuOption {
  label: string;
  action: PiCommsMenuOptionAction;
}

export interface PiCommsMenuRecord {
  menuId: string;
  conversationId: string;
  createdAt: string;
  mode: 'approve_root' | 'approve_pick' | 'revoke_pick';
  isMultiSelect: boolean;
  question: string;
  options: PiCommsMenuOption[];
  peers: HumanPeerSummary[];
  defaultAllow: boolean;
}

export type MenuSelectionResult =
  | { status: 'invalid' }
  | { status: 'cancel' }
  | { status: 'resolved'; actions: PiCommsMenuOptionAction[] };

const UUID_EXACT_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ASK_UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ASK_DECLINE_RE = /^\s*(?:\(recommended\)\s*)?(?:decline|cancel|not\s+now|no\b|keep\s+connected|skip\b)/i;
const MENU_ID_RE = /\[pi-comms:#([0-9a-f]{6,16})\]/i;
export const MENU_PAGE_SIZE = 6;

function extractUniqueUuids(text: string): string[] {
  const matches = text.match(ASK_UUID_GLOBAL_RE);
  if (!matches) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const m of matches) {
    const lower = m.toLowerCase();
    if (!seen.has(lower)) {
      seen.add(lower);
      out.push(lower);
    }
  }
  return out;
}

export function isNamedHumanPeer(peer: Pick<HumanPeerSummary, 'id' | 'name'>): boolean {
  const name = peer.name?.trim();
  return Boolean(name) && name !== peer.id && !UUID_EXACT_RE.test(name);
}

/**
 * Extract the hook-owned menu token `[pi-comms:#<hex>]` from an `ask_question` prompt.
 */
export function extractPiCommsMenuId(questionText: string): string | null {
  const m = MENU_ID_RE.exec(questionText);
  return m?.[1] ? m[1].toLowerCase() : null;
}

/**
 * Extract the host-written A1 answer line from an Antigravity `ask_question` transcript step.
 */
export function extractAskQuestionAnswer(stepContent: string): string | null {
  const m = /(?:^|\r?\n)A1:\s*([^\r\n]+)/.exec(stepContent);
  const ans = m?.[1]?.trim();
  return ans ? ans : null;
}

/**
 * Parse a host-written `A1:` answer against the exact finite list of option labels from a
 * hook-owned menu. Empirically verified on both Antigravity CLI and Orca: multi-select
 * answers serialize selected option labels joined by `", "` on `A1:`.
 *
 * Uses exact prefix partitioning so option labels that themselves contain `", "` match
 * unambiguously without regex guessing or silent fallback.
 */
export function parseExactMultiSelectLabels(
  answerText: string,
  validLabels: readonly string[],
  isMultiSelect: boolean,
): string[] | null {
  const trimmed = answerText.trim();
  if (!trimmed || validLabels.length === 0) return null;
  if (validLabels.includes(trimmed)) return [trimmed];
  if (!isMultiSelect) return null;

  const solve = (offset: number, used: Set<string>): string[] | null => {
    if (offset === trimmed.length) return [];
    for (const label of validLabels) {
      if (used.has(label)) continue;
      if (!trimmed.startsWith(label, offset)) continue;
      const next = offset + label.length;
      if (next === trimmed.length) return [label];
      if (trimmed.startsWith(', ', next)) {
        used.add(label);
        const rest = solve(next + 2, used);
        used.delete(label);
        if (rest !== null) return [label, ...rest];
      }
    }
    return null;
  };
  return solve(0, new Set());
}

/**
 * Resolve a host-written `A1:` answer strictly against a saved hook-owned menu record.
 */
export function resolveMenuSelection(menu: PiCommsMenuRecord, answerText: string): MenuSelectionResult {
  const matchedLabels = parseExactMultiSelectLabels(
    answerText,
    menu.options.map((o) => o.label),
    menu.isMultiSelect,
  );
  if (!matchedLabels || matchedLabels.length === 0) {
    return { status: 'invalid' };
  }
  const byLabel = new Map(menu.options.map((o) => [o.label, o.action]));
  const actions: PiCommsMenuOptionAction[] = [];
  for (const label of matchedLabels) {
    const act = byLabel.get(label);
    if (!act) return { status: 'invalid' };
    actions.push(act);
  }
  if (actions.every((a) => a.kind === 'cancel')) {
    return { status: 'cancel' };
  }
  return { status: 'resolved', actions: actions.filter((a) => a.kind !== 'cancel') };
}

function cleanLabelSegment(raw: string, maxChars = 48): string {
  const flat = raw.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (flat.length <= maxChars) return flat;
  return `${flat.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function peerFolderLabel(cwd?: string): string | null {
  const trimmed = cwd?.trim();
  if (!trimmed) return null;
  const cleaned = trimmed.replace(/[\\/]+$/, '');
  if (!cleaned) return null;
  const base = basename(cleaned);
  return base ? cleanLabelSegment(base, 24) : null;
}

function runtimeBadge(runtime?: 'pi' | 'agy'): string | null {
  if (runtime === 'pi') return 'Pi';
  if (runtime === 'agy') return 'Antigravity';
  return null;
}

function buildPeerOptionLabels(
  peers: readonly HumanPeerSummary[],
  mode: 'approve' | 'revoke',
): Map<string, string> {
  const nameCounts = new Map<string, number>();
  const prefix4Counts = new Map<string, number>();
  for (const p of peers) {
    if (isNamedHumanPeer(p)) {
      const key = cleanLabelSegment(p.name, 48).toLowerCase();
      nameCounts.set(key, (nameCounts.get(key) ?? 0) + 1);
    }
    const p4 = p.id.slice(0, 4).toLowerCase();
    prefix4Counts.set(p4, (prefix4Counts.get(p4) ?? 0) + 1);
  }

  const out = new Map<string, string>();
  const usedLabels = new Set<string>();
  for (const p of peers) {
    const named = isNamedHumanPeer(p);
    const baseName = named ? cleanLabelSegment(p.name, 48) : `Unnamed #${p.id.slice(0, 8)}`;
    const dupName = named && (nameCounts.get(baseName.toLowerCase()) ?? 0) > 1;
    const parts: string[] = [baseName];

    const rt = runtimeBadge(p.runtime);
    if (rt) parts.push(rt);

    const folder = peerFolderLabel(p.cwd);
    if (folder) parts.push(folder);

    if (mode === 'revoke') {
      parts.push(p.presence === 'offline' ? 'offline' : 'online');
    } else if (p.revoked) {
      parts.push('revoked');
    } else if (p.presence === 'offline') {
      parts.push('offline');
    }

    if (named && dupName) {
      const p4 = p.id.slice(0, 4).toLowerCase();
      const shortTag = (prefix4Counts.get(p4) ?? 0) > 1 ? p.id.slice(0, 8) : p.id.slice(0, 4);
      parts.push(`#${shortTag}`);
    }

    let label = parts.join(' · ');
    if (usedLabels.has(label)) {
      label = `${label} · #${p.id.slice(0, 8)}`;
    }
    usedLabels.add(label);
    out.set(p.id, label);
  }
  return out;
}

/**
 * Build Card 1 for bare `/pi-comms:comms-approve` (policy vs bulk vs specific peer picker).
 * Returns `null` when there are no unapproved/revoked peers to act on (instant 0-LLM-call fallback).
 */
export function buildApproveRootMenu(
  menuId: string,
  conversationId: string,
  peers: readonly HumanPeerSummary[],
  defaultAllow: boolean,
): PiCommsMenuRecord | null {
  const unapprovedOnline = peers.filter((p) => p.presence === 'online' && !p.approved && !p.revoked);
  const namedCandidates = peers.filter((p) => !p.approved && isNamedHumanPeer(p));
  const unnamedCandidates = peers.filter((p) => !p.approved && !isNamedHumanPeer(p));

  if (namedCandidates.length === 0 && unnamedCandidates.length === 0) {
    return null;
  }

  const onlineNamed = unapprovedOnline.filter(isNamedHumanPeer).length;
  const onlineUnnamed = unapprovedOnline.length - onlineNamed;
  const options: PiCommsMenuOption[] = [];

  if (!defaultAllow) {
    options.push({
      label: '(Recommended) Enable local trust — allow all non-revoked local sessions',
      action: { kind: 'trust_local' },
    });
  }

  if (unapprovedOnline.length > 0) {
    const breakdown =
      onlineUnnamed > 0 ? ` (${onlineNamed} named, ${onlineUnnamed} unnamed)` : '';
    options.push({
      label: `Approve all ${unapprovedOnline.length} online ${unapprovedOnline.length === 1 ? 'peer' : 'peers'}${breakdown}`,
      action: { kind: 'approve_peers', peerIds: unapprovedOnline.map((p) => p.id) },
    });
  }

  if (namedCandidates.length > 0) {
    const extra = unnamedCandidates.length > 0 ? `, +${unnamedCandidates.length} unnamed` : '';
    options.push({
      label: `Pick specific peers… (${namedCandidates.length} named${extra})`,
      action: { kind: 'open_peer_picker', filter: 'named', page: 0 },
    });
  } else if (unnamedCandidates.length > 0) {
    options.push({
      label: `Pick specific peers… (${unnamedCandidates.length} unnamed)`,
      action: { kind: 'open_peer_picker', filter: 'unnamed', page: 0 },
    });
  }

  options.push({ label: 'Cancel', action: { kind: 'cancel' } });

  const totalPending = namedCandidates.length + unnamedCandidates.length;
  const summaryParts: string[] = [];
  if (namedCandidates.length > 0) summaryParts.push(`${namedCandidates.length} named`);
  if (unnamedCandidates.length > 0) summaryParts.push(`${unnamedCandidates.length} unnamed`);
  const summary = summaryParts.length > 0 ? ` (${summaryParts.join(', ')})` : '';

  return {
    menuId,
    conversationId,
    createdAt: new Date().toISOString(),
    mode: 'approve_root',
    isMultiSelect: false,
    question: `Approve pi-comms peers — ${totalPending} unapproved${summary}? [pi-comms:#${menuId}]`,
    options,
    peers: [...peers],
    defaultAllow,
  };
}

/**
 * Build Card 2 for `/pi-comms:comms-approve` peer-only multi-select (paginated).
 */
export function buildApprovePeerPickerMenu(
  menuId: string,
  conversationId: string,
  peers: readonly HumanPeerSummary[],
  defaultAllow: boolean,
  filter: 'named' | 'unnamed',
  page = 0,
): PiCommsMenuRecord | null {
  const namedCandidates = peers.filter((p) => !p.approved && isNamedHumanPeer(p));
  const unnamedCandidates = peers.filter((p) => !p.approved && !isNamedHumanPeer(p));
  const pool = filter === 'named' ? namedCandidates : unnamedCandidates;
  if (pool.length === 0) return null;

  const totalPages = Math.max(1, Math.ceil(pool.length / MENU_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * MENU_PAGE_SIZE;
  const slice = pool.slice(start, start + MENU_PAGE_SIZE);
  const labels = buildPeerOptionLabels(pool, 'approve');

  const options: PiCommsMenuOption[] = slice.map((peer) => ({
    label: labels.get(peer.id)!,
    action: { kind: 'approve_peers', peerIds: [peer.id] },
  }));

  const remaining = pool.length - (start + slice.length);
  if (remaining > 0) {
    options.push({
      label: `Show ${remaining} more ${filter} ${remaining === 1 ? 'peer' : 'peers'}…`,
      action: { kind: 'open_peer_picker', filter, page: safePage + 1 },
    });
  } else if (safePage > 0) {
    options.push({
      label: `Back to first ${filter} page…`,
      action: { kind: 'open_peer_picker', filter, page: 0 },
    });
  }

  if (filter === 'named' && unnamedCandidates.length > 0) {
    options.push({
      label: `Show ${unnamedCandidates.length} unnamed ${unnamedCandidates.length === 1 ? 'session' : 'sessions'}…`,
      action: { kind: 'open_peer_picker', filter: 'unnamed', page: 0 },
    });
  } else if (filter === 'unnamed' && namedCandidates.length > 0) {
    options.push({
      label: `Back to ${namedCandidates.length} named ${namedCandidates.length === 1 ? 'peer' : 'peers'}…`,
      action: { kind: 'open_peer_picker', filter: 'named', page: 0 },
    });
  }

  const pageTag = totalPages > 1 ? ` (page ${safePage + 1}/${totalPages})` : '';
  const kindWord = filter === 'named' ? 'named peers' : 'unnamed sessions';

  return {
    menuId,
    conversationId,
    createdAt: new Date().toISOString(),
    mode: 'approve_pick',
    isMultiSelect: true,
    question: `Select pi-comms ${kindWord} to approve permanently${pageTag}: [pi-comms:#${menuId}]`,
    options,
    peers: [...peers],
    defaultAllow,
  };
}

/**
 * Build peer-only multi-select menu for bare `/pi-comms:comms-revoke` (includes offline approved peers).
 */
export function buildRevokePickerMenu(
  menuId: string,
  conversationId: string,
  peers: readonly HumanPeerSummary[],
  defaultAllow: boolean,
  page = 0,
): PiCommsMenuRecord | null {
  const approved = peers.filter((p) => p.approved);
  if (approved.length === 0) return null;

  const totalPages = Math.max(1, Math.ceil(approved.length / MENU_PAGE_SIZE));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const start = safePage * MENU_PAGE_SIZE;
  const slice = approved.slice(start, start + MENU_PAGE_SIZE);
  const labels = buildPeerOptionLabels(approved, 'revoke');

  const options: PiCommsMenuOption[] = slice.map((peer) => ({
    label: labels.get(peer.id)!,
    action: { kind: 'revoke_peers', peerIds: [peer.id] },
  }));

  const remaining = approved.length - (start + slice.length);
  if (remaining > 0) {
    options.push({
      label: `Show ${remaining} more approved ${remaining === 1 ? 'peer' : 'peers'}…`,
      action: { kind: 'open_revoke_page', page: safePage + 1 },
    });
  } else if (safePage > 0) {
    options.push({
      label: 'Back to first page…',
      action: { kind: 'open_revoke_page', page: 0 },
    });
  }

  if (approved.length >= 2) {
    options.push({
      label: `Revoke all ${approved.length} approved peers`,
      action: { kind: 'revoke_peers', peerIds: approved.map((p) => p.id) },
    });
  }

  const pageTag = totalPages > 1 ? ` (page ${safePage + 1}/${totalPages})` : '';
  return {
    menuId,
    conversationId,
    createdAt: new Date().toISOString(),
    mode: 'revoke_pick',
    isMultiSelect: true,
    question: `Select pi-comms peers to revoke permanently${pageTag}: [pi-comms:#${menuId}]`,
    options,
    peers: [...peers],
    defaultAllow,
  };
}

export function formatMenuAskQuestionArgs(menu: PiCommsMenuRecord): {
  questions: Array<{ question: string; is_multi_select: boolean; options: string[] }>;
} {
  return {
    questions: [
      {
        question: menu.question,
        is_multi_select: menu.isMultiSelect,
        options: menu.options.map((o) => o.label),
      },
    ],
  };
}

export function formatMenuPromptInstruction(menu: PiCommsMenuRecord, fallbackNotice?: string): string {
  const argsJson = JSON.stringify(formatMenuAskQuestionArgs(menu));
  const fallback = fallbackNotice
    ? ` If ask_question is not available in your toolset, output this summary verbatim instead:\n${fallbackNotice}`
    : '';
  return `[pi-comms] Call ask_question IMMEDIATELY with these EXACT JSON arguments (do not edit the question, [pi-comms:#${menu.menuId}] token, or any option label, and do not add extra commentary before calling ask_question): ${argsJson}${fallback}`;
}

/**
 * Verify a completed host-written ad-hoc `ask_question` question + user answer pair and map it
 * to a pi-comms human control action. Hook-owned menus (`[pi-comms:#<id>]`) are resolved
 * exclusively via `resolveMenuSelection` and never fall through here.
 */
export function parseAskQuestionControlAction(
  questionText: string,
  answerText: string,
): AskQuestionControlAction | null {
  const q = questionText.trim();
  const a = answerText.trim();
  if (!q || !a) return null;
  if (extractPiCommsMenuId(q)) return null;
  if (!/\bpi-comms\b/i.test(q)) return null;
  if (ASK_DECLINE_RE.test(a)) return null;

  if (/\bdisconnect\b/i.test(q) && /\bdisconnect\b/i.test(a)) {
    return { kind: 'disconnect' };
  }

  if (/\bconnect\b/i.test(q) && !/\bdisconnect\b/i.test(q) && /\bconnect\b/i.test(a)) {
    return { kind: 'connect' };
  }

  if (/\bapprove\b/i.test(q)) {
    if (/\ballow\s+all\s+local\s+sessions\b|\blocal\s+trust\b/i.test(a)) {
      return { kind: 'trust', mode: 'local' };
    }
    if (/\ballow\b/i.test(a)) {
      const answerUuids = extractUniqueUuids(a);
      const questionUuids = extractUniqueUuids(q);
      const targets =
        answerUuids.length > 0
          ? answerUuids
          : questionUuids.length === 1
            ? questionUuids
            : questionUuids.length > 1 && /\ballow\s+all\b/i.test(a)
              ? questionUuids
              : [];
      if (targets.length === 0) return null;
      const mesh = /--mesh\b|\bmesh\s+link/i.test(a);
      return { kind: 'approve', targets, ...(mesh ? { mesh: true } : {}) };
    }
    return null;
  }

  if (/\brevoke\b/i.test(q) && /\brevoke\b/i.test(a)) {
    const answerUuids = extractUniqueUuids(a);
    const questionUuids = extractUniqueUuids(q);
    const targets =
      answerUuids.length > 0
        ? answerUuids
        : questionUuids.length === 1
          ? questionUuids
          : questionUuids.length > 1 && /^(?:\(recommended\)\s*)?revoke\s+(?:all\b|permanently\b|\d+\b)/i.test(a)
            ? questionUuids
            : [];
    if (targets.length > 0) {
      return { kind: 'revoke', targets };
    }
    if (/\ball\s+approved\s+peers\b/i.test(q) || /\brevoke\s+all\b/i.test(a)) {
      return { kind: 'revoke', targets: ['all'] };
    }
    return null;
  }

  if (/\btrust\b/i.test(q)) {
    if (/\benable\s+local\s+trust\b|\blocal\s+trust\b|\ballow\s+all\s+local\b/i.test(a)) {
      return { kind: 'trust', mode: 'local' };
    }
    if (/\bper-pair\b|\bpair\s+mode\b/i.test(a)) {
      return { kind: 'trust', mode: 'pair' };
    }
  }

  return null;
}

const APPROVE_USAGE = 'Usage: /pi-comms:comms-approve <peer[,peer2,...]|all> [--mesh] [topic]';
const REVOKE_USAGE = 'Usage: /pi-comms:comms-revoke <peer[,peer2,...]|all>';
const TRUST_USAGE = 'Usage: /pi-comms:comms-trust [local|pair]';
const DEFAULT_APPROVE_CONTEXT = 'Approved';
const MAX_PAIR_CONTEXT_CHARS = 300;

const APPROVE_CMD_RE = /^\/(?:pi-comms:)?comms-approve(?:\s+([\s\S]*))?$/i;
const REVOKE_CMD_RE = /^\/(?:pi-comms:)?comms-revoke(?:\s+([\s\S]*))?$/i;
const TRUST_CMD_RE = /^\/(?:pi-comms:)?comms-trust(?:\s+([\s\S]*))?$/i;
const DISCONNECT_CMD_RE = /^\/(?:pi-comms:)?comms-disconnect(?:\s+([\s\S]*))?$/i;

function tokenizeArgs(raw: string): { tokens: string[]; error?: undefined } | { tokens?: undefined; error: string } {
  const tokens: string[] = [];
  const len = raw.length;
  let i = 0;

  while (i < len) {
    while (i < len && /\s/.test(raw[i]!)) i++;
    if (i >= len) break;

    const ch = raw[i]!;
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i++;
      let value = '';
      let closed = false;
      while (i < len) {
        const cur = raw[i]!;
        if (quote === '"' && cur === '\\' && i + 1 < len) {
          const next = raw[i + 1]!;
          if (next === '"' || next === '\\') {
            value += next;
            i += 2;
            continue;
          }
        }
        if (cur === quote) {
          closed = true;
          i++;
          break;
        }
        value += cur;
        i++;
      }
      if (!closed) {
        return { error: `Unclosed ${quote} quote in command arguments.` };
      }
      if (i < len && !/\s/.test(raw[i]!)) {
        return { error: `Unexpected characters immediately after closing ${quote} quote.` };
      }
      tokens.push(value);
    } else {
      const start = i;
      while (i < len && !/\s/.test(raw[i]!)) i++;
      tokens.push(raw.slice(start, i));
    }
  }

  return { tokens };
}

function parseFlagToken(token: string): 'session' | 'remember' | 'mesh' | 'unknown' | null {
  if (!token.startsWith('-')) return null;
  if (token === '--session') return 'session';
  if (token === '--remember') return 'remember';
  if (token === '--mesh') return 'mesh';
  return 'unknown';
}

function collectCommaTargetTokens(tokens: string[], startIdx: number): { targets: string[]; nextIdx: number } {
  const targets: string[] = [];
  let idx = startIdx;
  while (idx < tokens.length) {
    const tok = tokens[idx]!;
    if (tok.startsWith('-')) break;
    if (tok === ',') {
      idx++;
      continue;
    }
    const endedWithComma = tok.endsWith(',');
    const parts = tok.split(',').map((s) => s.trim()).filter(Boolean);
    targets.push(...parts);
    idx++;
    if (!endedWithComma) {
      if (idx < tokens.length && tokens[idx]!.startsWith(',')) continue;
      break;
    }
  }
  return { targets, nextIdx: idx };
}

export function parseHumanPairCommand(lastUserInput: string, invocationNum: unknown): HumanPairCommand | null {
  if (invocationNum !== 0) {
    return null;
  }
  const trimmed = lastUserInput.trim();
  if (!trimmed.startsWith('/')) {
    return null;
  }

  const approveMatch = APPROVE_CMD_RE.exec(trimmed);
  if (approveMatch) {
    const tokenized = tokenizeArgs(approveMatch[1] ?? '');
    if (tokenized.error !== undefined) {
      return { kind: 'error', command: 'approve', message: `${tokenized.error} ${APPROVE_USAGE}` };
    }
    const tokens = tokenized.tokens!;
    if (tokens.length === 0) {
      return { kind: 'approve_list' };
    }
    if (tokens.length === 1 && (tokens[0] === '--help' || tokens[0] === '-h')) {
      return { kind: 'approve_help' };
    }

    let idx = 0;
    let sawSession = false;
    let sawRemember = false;
    let sawMesh = false;

    while (idx < tokens.length) {
      const flag = parseFlagToken(tokens[idx]!);
      if (flag === null) break;
      if (flag === 'session') sawSession = true;
      else if (flag === 'remember') sawRemember = true;
      else if (flag === 'mesh') sawMesh = true;
      else {
        return {
          kind: 'error',
          command: 'approve',
          message: `Unknown option "${tokens[idx]}". ${APPROVE_USAGE}`,
        };
      }
      idx++;
    }

    if (idx >= tokens.length) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Missing peer ID or name. ${APPROVE_USAGE}`,
      };
    }

    const collected = collectCommaTargetTokens(tokens, idx);
    const targets = collected.targets;
    idx = collected.nextIdx;
    if (targets.length === 0) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Peer ID or name cannot be empty. ${APPROVE_USAGE}`,
      };
    }
    const target = targets[0]!;

    while (idx < tokens.length) {
      const flag = parseFlagToken(tokens[idx]!);
      if (flag === null) break;
      if (flag === 'session') sawSession = true;
      else if (flag === 'remember') sawRemember = true;
      else if (flag === 'mesh') sawMesh = true;
      else {
        return {
          kind: 'error',
          command: 'approve',
          message: `Unknown option "${tokens[idx]}". ${APPROVE_USAGE}`,
        };
      }
      idx++;
    }

    let end = tokens.length;
    while (end > idx) {
      const tail = tokens[end - 1]!;
      if (tail === '--session') sawSession = true;
      else if (tail === '--remember') sawRemember = true;
      else if (tail === '--mesh') sawMesh = true;
      else break;
      end--;
    }

    const misplaced = tokens.slice(idx, end).find((t) => t === '--session' || t === '--remember' || t === '--mesh');
    if (misplaced !== undefined) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Misplaced option "${misplaced}". Place options before or after the topic. ${APPROVE_USAGE}`,
      };
    }

    if (sawSession && sawRemember) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Conflicting flags: choose either --session or --remember, not both. ${APPROVE_USAGE}`,
      };
    }

    // Permanent approval is the universal durable model.
    const mode: 'remembered' | 'session' = 'remembered';
    const rawContext = tokens.slice(idx, end).join(' ').trim();
    const context = rawContext || DEFAULT_APPROVE_CONTEXT;
    if (context.length > MAX_PAIR_CONTEXT_CHARS) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Topic exceeds ${MAX_PAIR_CONTEXT_CHARS} characters (${context.length}).`,
      };
    }

    return { kind: 'approve', target, targets, mode, ...(sawMesh ? { mesh: true } : {}), context };
  }

  const revokeMatch = REVOKE_CMD_RE.exec(trimmed);
  if (revokeMatch) {
    const tokenized = tokenizeArgs(revokeMatch[1] ?? '');
    if (tokenized.error !== undefined) {
      return { kind: 'error', command: 'revoke', message: `${tokenized.error} ${REVOKE_USAGE}` };
    }
    const tokens = tokenized.tokens!;
    if (tokens.length === 0) {
      return { kind: 'revoke_list' };
    }
    if (tokens.length === 1 && (tokens[0] === '--help' || tokens[0] === '-h')) {
      return { kind: 'revoke_help' };
    }
    if (tokens[0]!.startsWith('-')) {
      return {
        kind: 'error',
        command: 'revoke',
        message: `Unknown option "${tokens[0]}". ${REVOKE_USAGE}`,
      };
    }
    const collected = collectCommaTargetTokens(tokens, 0);
    if (collected.nextIdx < tokens.length) {
      return {
        kind: 'error',
        command: 'revoke',
        message: `Expected peer IDs or names separated by commas (wrap names with spaces in quotes). ${REVOKE_USAGE}`,
      };
    }
    if (collected.targets.length === 0) {
      return {
        kind: 'error',
        command: 'revoke',
        message: `Peer ID or name cannot be empty. ${REVOKE_USAGE}`,
      };
    }
    return { kind: 'revoke', target: collected.targets[0]!, targets: collected.targets };
  }

  const trustMatch = TRUST_CMD_RE.exec(trimmed);
  if (trustMatch) {
    const arg = (trustMatch[1] ?? '').trim().toLowerCase();
    if (!arg || arg === 'status' || arg === '--help' || arg === '-h') {
      return { kind: 'trust', mode: 'status' };
    }
    if (arg === 'local' || arg === 'all' || arg === 'on') {
      return { kind: 'trust', mode: 'local' };
    }
    if (arg === 'pair' || arg === 'off') {
      return { kind: 'trust', mode: 'pair' };
    }
    return { kind: 'error', command: 'trust', message: `Unknown trust mode "${arg}". ${TRUST_USAGE}` };
  }

  const disconnectMatch = DISCONNECT_CMD_RE.exec(trimmed);
  if (disconnectMatch) {
    return { kind: 'disconnect' };
  }

  return null;
}

function peerArgToken(peer: HumanPeerSummary): string {
  return /\s/.test(peer.id) ? JSON.stringify(peer.id) : peer.id;
}

function formatPeerListLine(peer: HumanPeerSummary, idx: number, mode: 'approve' | 'revoke'): string {
  const named = isNamedHumanPeer(peer);
  const display = named ? `${cleanLabelSegment(peer.name, 48)} (${peer.id})` : peer.id;
  const rt = runtimeBadge(peer.runtime);
  const folder = peerFolderLabel(peer.cwd);
  const meta = [rt, folder, peer.presence].filter(Boolean).join(' · ');
  if (mode === 'revoke') {
    return `${idx + 1}. ${display} · ${meta} · permanent`;
  }
  const consent = peer.approved
    ? 'approved (remembered)'
    : peer.revoked
      ? 'revoked'
      : 'not approved';
  const topic = peer.approved && peer.context ? ` · topic="${peer.context}"` : '';
  return `${idx + 1}. ${display} · ${meta} · ${consent}${topic}`;
}

export function formatPeerListNotice(
  peers: readonly HumanPeerSummary[],
  mode: 'approve' | 'revoke',
  selfId: string,
  selfName?: string,
): string {
  const selfLabel = selfName && selfName !== selfId ? `${selfName} (${selfId})` : selfId;
  if (mode === 'approve') {
    if (!peers.length) {
      return `[pi-comms] No other peers connected or known for ${selfLabel}. Start another Pi or Antigravity session on the same broker, then run /pi-comms:comms-approve <peer-id|name>.`;
    }
    const named = peers.filter(isNamedHumanPeer);
    const unnamed = peers.filter((p) => !isNamedHumanPeer(p));
    const lines = [
      `[pi-comms] Peers visible to ${selfLabel} (${named.length} named, ${unnamed.length} unnamed):`,
      ...named.map((peer, idx) => formatPeerListLine(peer, idx, 'approve')),
    ];
    if (unnamed.length > 0 && unnamed.length <= 3) {
      lines.push(...unnamed.map((peer, idx) => formatPeerListLine(peer, named.length + idx, 'approve')));
    } else if (unnamed.length > 3) {
      const sample = unnamed.slice(0, 2).map((p) => p.id.slice(0, 8)).join(', ');
      lines.push(`+ ${unnamed.length} unnamed sessions (${sample}, …)`);
    }
    lines.push(
      `Quick actions: /pi-comms:comms-approve ${peerArgToken(peers[0]!)} | /pi-comms:comms-approve all | /pi-comms:comms-trust local`,
    );
    return lines.join('\n');
  }

  if (!peers.length) {
    return `[pi-comms] No approved peers to revoke for ${selfLabel}.`;
  }
  const lines = [
    `[pi-comms] Approved peers for ${selfLabel} (${peers.length}):`,
    ...peers.map((peer, idx) => formatPeerListLine(peer, idx, 'revoke')),
    `Quick actions: /pi-comms:comms-revoke ${peerArgToken(peers[0]!)} | /pi-comms:comms-revoke all`,
  ];
  return lines.join('\n');
}

export function formatApproveNotice(
  peerName: string,
  peerId: string,
  mode: 'remembered' | 'session',
  context: string,
): string {
  const display = peerName && peerName !== peerId ? `${peerName} (${peerId})` : peerId;
  const lifetime = mode === 'remembered' ? 'remembered across restarts' : 'session-only';
  return `[pi-comms] Approved contact: ${display} · ${lifetime} · topic="${context}". Bidirectional messages/asks are now allowed.`;
}

export function formatRevokeNotice(peerName: string, peerId: string): string {
  const display = peerName && peerName !== peerId ? `${peerName} (${peerId})` : peerId;
  return `[pi-comms] Revoked contact: ${display}. Both directions are blocked and any active asks with this peer have ended.`;
}

export function formatControlErrorNotice(message: string): string {
  const trimmed = message.trim();
  return trimmed.startsWith('[pi-comms]') ? trimmed : `[pi-comms] ${trimmed}`;
}
