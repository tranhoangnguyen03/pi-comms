export type HumanPairCommand =
  | { kind: 'approve_list' }
  | { kind: 'approve'; target: string; mode: 'remembered' | 'session'; context: string }
  | { kind: 'revoke_list' }
  | { kind: 'revoke'; target: string }
  | { kind: 'error'; command: 'approve' | 'revoke'; message: string };

export interface HumanPeerSummary {
  id: string;
  name: string;
  presence: 'online' | 'offline';
  approved: boolean;
  remembered?: boolean;
  context?: string | null;
}

const APPROVE_USAGE = 'Usage: /pi-comms:comms-approve <peer-id|name> [--session|--remember] [topic]';
const REVOKE_USAGE = 'Usage: /pi-comms:comms-revoke <peer-id|name>';
const DEFAULT_APPROVE_CONTEXT = 'Approved via /pi-comms:comms-approve';
const MAX_PAIR_CONTEXT_CHARS = 300;

const APPROVE_CMD_RE = /^\/(?:pi-comms:)?comms-approve(?:\s+([\s\S]*))?$/i;
const REVOKE_CMD_RE = /^\/(?:pi-comms:)?comms-revoke(?:\s+([\s\S]*))?$/i;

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

function parseFlagToken(token: string): 'session' | 'remember' | 'unknown' | null {
  if (!token.startsWith('-')) return null;
  if (token === '--session') return 'session';
  if (token === '--remember') return 'remember';
  return 'unknown';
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

    while (idx < tokens.length) {
      const flag = parseFlagToken(tokens[idx]!);
      if (flag === null) break;
      if (flag === 'session') sawSession = true;
      else if (flag === 'remember') sawRemember = true;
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

    const target = tokens[idx]!.trim();
    idx++;
    if (!target) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Peer ID or name cannot be empty. ${APPROVE_USAGE}`,
      };
    }

    while (idx < tokens.length) {
      const flag = parseFlagToken(tokens[idx]!);
      if (flag === null) break;
      if (flag === 'session') sawSession = true;
      else if (flag === 'remember') sawRemember = true;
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
      else break;
      end--;
    }

    const misplaced = tokens.slice(idx, end).find((t) => t === '--session' || t === '--remember');
    if (misplaced !== undefined) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Misplaced option "${misplaced}". Place --session or --remember before or after the topic. ${APPROVE_USAGE}`,
      };
    }

    if (sawSession && sawRemember) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Conflicting flags: choose either --session or --remember, not both. ${APPROVE_USAGE}`,
      };
    }

    const mode: 'remembered' | 'session' = sawSession ? 'session' : 'remembered';
    const rawContext = tokens.slice(idx, end).join(' ').trim();
    const context = rawContext || DEFAULT_APPROVE_CONTEXT;
    if (context.length > MAX_PAIR_CONTEXT_CHARS) {
      return {
        kind: 'error',
        command: 'approve',
        message: `Topic exceeds ${MAX_PAIR_CONTEXT_CHARS} characters (${context.length}).`,
      };
    }

    return { kind: 'approve', target, mode, context };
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
    if (tokens.length > 1) {
      return {
        kind: 'error',
        command: 'revoke',
        message: `Expected one peer ID or name (wrap names with spaces in quotes). ${REVOKE_USAGE}`,
      };
    }
    const target = tokens[0]!.trim();
    if (!target) {
      return {
        kind: 'error',
        command: 'revoke',
        message: `Peer ID or name cannot be empty. ${REVOKE_USAGE}`,
      };
    }
    return { kind: 'revoke', target };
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
