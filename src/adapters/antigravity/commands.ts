export type HumanPairCommand =
  | { kind: 'approve_list' }
  | { kind: 'approve'; target: string; targets: string[]; mode: 'remembered' | 'session'; mesh?: boolean; context: string }
  | { kind: 'revoke_list' }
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

const ASK_UUID_GLOBAL_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const ASK_DECLINE_RE = /^\s*(?:\(recommended\)\s*)?(?:decline|cancel|not\s+now|no\b|keep\s+connected|skip\b)/i;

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

/**
 * Extract the host-written A1 answer line from an Antigravity `ask_question` transcript step.
 */
export function extractAskQuestionAnswer(stepContent: string): string | null {
  const m = /(?:^|\r?\n)A1:\s*([^\r\n]+)/.exec(stepContent);
  const ans = m?.[1]?.trim();
  return ans ? ans : null;
}

/**
 * Verify a completed host-written `ask_question` question + user answer pair and map it
 * to a pi-comms human control action. Requires explicit `pi-comms` mention in the question
 * and exact UUID(s) for peer-scoped approve/revoke actions.
 */
export function parseAskQuestionControlAction(
  questionText: string,
  answerText: string,
): AskQuestionControlAction | null {
  const q = questionText.trim();
  const a = answerText.trim();
  if (!q || !a) return null;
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
      const targets = answerUuids.length > 0 ? answerUuids : extractUniqueUuids(q);
      if (targets.length === 0) return null;
      const mesh = /\bmesh\b/i.test(a) || /\bmesh\b/i.test(q);
      return { kind: 'approve', targets, ...(mesh ? { mesh: true } : {}) };
    }
    return null;
  }

  if (/\brevoke\b/i.test(q) && /\brevoke\b/i.test(a)) {
    const answerUuids = extractUniqueUuids(a);
    const questionUuids = extractUniqueUuids(q);
    const targets = answerUuids.length > 0 ? answerUuids : questionUuids;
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

export interface HumanPeerSummary {
  id: string;
  name: string;
  presence: 'online' | 'offline';
  approved: boolean;
  remembered?: boolean;
  context?: string | null;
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
    if (tokens.length === 0 || (tokens.length === 1 && (tokens[0] === '--help' || tokens[0] === '-h'))) {
      return { kind: 'approve_list' };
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
    if (tokens.length === 0 || (tokens.length === 1 && (tokens[0] === '--help' || tokens[0] === '-h'))) {
      return { kind: 'revoke_list' };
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

export function formatPeerListNotice(
  peers: readonly HumanPeerSummary[],
  mode: 'approve' | 'revoke',
  selfId: string,
  selfName?: string,
): string {
  const selfLabel = selfName && selfName !== selfId ? `${selfName} (${selfId})` : selfId;
  if (mode === 'approve') {
    if (!peers.length) {
      return `[pi-comms] No other peers connected or known for ${selfLabel}. Start another Pi or Antigravity session on the same broker, then run /pi-comms:comms-approve <peer-id|name> [--session] [topic].`;
    }
    const lines = [
      `[pi-comms] Peers visible to ${selfLabel}:`,
      ...peers.map((peer, idx) => {
        const display = peer.name && peer.name !== peer.id ? `${peer.name} (${peer.id})` : peer.id;
        const consent = peer.approved
          ? `approved (${peer.remembered ? 'remembered' : 'session'})`
          : 'not approved';
        const topic = peer.approved && peer.context ? ` · topic="${peer.context}"` : '';
        return `${idx + 1}. ${display} · ${peer.presence} · ${consent}${topic}`;
      }),
      `Run: /pi-comms:comms-approve <peer-id|name> [--session] [topic] (default persists across restarts; e.g. /pi-comms:comms-approve ${peerArgToken(peers[0]!)})`,
    ];
    return lines.join('\n');
  }

  if (!peers.length) {
    return `[pi-comms] No approved peers to revoke for ${selfLabel}.`;
  }
  const lines = [
    `[pi-comms] Approved peers for ${selfLabel}:`,
    ...peers.map((peer, idx) => {
      const display = peer.name && peer.name !== peer.id ? `${peer.name} (${peer.id})` : peer.id;
      const scope = peer.remembered ? 'remembered' : 'session';
      return `${idx + 1}. ${display} · ${peer.presence} · ${scope}`;
    }),
    `Run: /pi-comms:comms-revoke <peer-id|name> (e.g. /pi-comms:comms-revoke ${peerArgToken(peers[0]!)})`,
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
