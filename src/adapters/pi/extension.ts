import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent';
import { Text } from '@earendil-works/pi-tui';
import { Runtime, NESTED_HANDOFF, type Entry } from '../../core/runtime.ts';
import { NativeSessionRecords, RECORD_TYPE, isRecoveryEvent, type NativeEntry } from '../../core/session-records.ts';
import { Asks, type AskItem } from '../../core/ask.ts';
import { modelView } from '../../core/model-view.ts';
import { peerActivity, requestOutcomeLabel, messageContextLines } from '../../core/communication-view.ts';
import { Id, EnvelopeSchema, MessageInput, AskInput, PeersInput, InspectInput, Output, validate } from '../../core/schema.ts';
import { sendExactSession } from '../../transport/send.ts';
import { connect } from '../../transport/start.ts';
import { IntercomClient } from '../../transport/broker/client.ts';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, readSync } from 'node:fs';
import { join } from 'node:path';
import { PAIR_APPROVAL_FEATURE, PAIR_TABLE_V3_FEATURE, DURABLE_MAILBOX_FEATURE, type BrokerRuntimeInfo, type SessionInfo, type PairStatus, type PairTrustState, type Message as WireMessage } from '../../transport/types.ts';
import { readPeerHostInfo, wakeOrcaPeerById } from '../../transport/orca.ts';
import { registerInlineCards, type CardMessage } from './inline-card.ts';
import {
  WindowManageInput,
  formatWindowManageResult,
  markWindowParentRevocation,
  runWindowManage,
  transferWindowLineage,
} from './agy-bridge.ts';
import { approvalPrompt, contactDecisionTitle, explicitApprovalTitle, CONTACT_SESSION, CONTACT_REMEMBER, CONTACT_CHOICES, CONTACT_GRANT_CHOICES, admissionDecisionStorageNotice, showInspection } from './human-view.ts';
import { getAgentDirPath, getBrokerConnectTarget, getBrokerPidFilePath, getIntercomDirPath } from '../../transport/broker/paths.ts';
import { INTERCOM_PACKAGE_VERSION, isBrokerVersionOlder, readBrokerArtifactVersion, readBrokerPidMetadata, verifyBrokerProcess } from '../../transport/broker/runtime-claim.ts';
import { serveOrganizerApi, type OrganizerApi } from '../../core/organizer-api.ts';

const RESET = 'One approval covers both directions of an exact session pair permanently until either side runs /comms revoke (or toggle /comms trust local for zero-prompt local trust). Native Pi records retain communication history and Pause. Approved exact offline peers can receive durable async mail; asks remain live-only. No automatic new-ID replay.';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HELP = 'Stop ends the current run; later peers may wake it. Pause holds peer admission/wakes, not current work or already-posted content. /comms windows | approve | revoke | trust | pause | resume | status | inspect | requests';
const errorCode = (error: unknown, fallback = 'TARGET_UNAVAILABLE') =>
  (error instanceof Error ? error.message : String(error)).split(':')[0]?.trim() || fallback;

const LAST_SESSION_SYM = Symbol.for('pi-comms:last-pi-session-id');

function readSessionIdFromFile(filePath?: string): string | undefined {
  if (!filePath || typeof filePath !== 'string') return undefined;
  try {
    const fd = openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(4096);
      const n = readSync(fd, buf, 0, buf.length, 0);
      if (n <= 0) return undefined;
      const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/, 1)[0]?.trim();
      if (!firstLine) return undefined;
      const header = JSON.parse(firstLine) as { type?: unknown; id?: unknown };
      return header?.type === 'session' && typeof header.id === 'string' && UUID_RE.test(header.id)
        ? header.id
        : undefined;
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

export function formatBrokerOutdatedError(
  info: BrokerRuntimeInfo | undefined,
  sessionVersion: string = INTERCOM_PACKAGE_VERSION,
  diskVersion?: string,
  intercomDir: string = getIntercomDirPath(),
): string {
  const pidPath = getBrokerPidFilePath(intercomDir);
  const fallback = readBrokerPidMetadata(pidPath);
  const candidatePid = info?.pid !== undefined && (fallback.pid === undefined || info.pid === fallback.pid)
    ? info.pid
    : info?.pid === undefined
      ? fallback.pid
      : undefined;
  const verifiedPid = candidatePid !== undefined && verifyBrokerProcess(candidatePid, intercomDir) ? candidatePid : undefined;
  const versionText = info?.packageVersion ? `v${info.packageVersion}` : 'version unreported (pre-0.1.11)';
  const startedText = info?.startedAt
    ? `started ${new Date(info.startedAt).toISOString()}`
    : fallback.mtimeMs
      ? `pid-file timestamp ${new Date(fallback.mtimeMs).toISOString()}`
      : 'start time unknown';
  if (verifiedPid !== undefined) {
    if (diskVersion && isBrokerVersionOlder(diskVersion, sessionVersion)) {
      return `BROKER_OUTDATED: running broker (pid ${verifiedPid}, ${versionText}, ${startedText}) and on-disk broker (v${diskVersion}) are older than this session (v${sessionVersion}); ask the user to update the installed pi-comms package and then stop broker pid ${verifiedPid} (kill ${verifiedPid}) so sessions reconnect to the updated broker`;
    }
    return `BROKER_OUTDATED: running broker (pid ${verifiedPid}, ${versionText}, ${startedText}) is older than this session (v${sessionVersion}); ask the user to stop broker pid ${verifiedPid} (kill ${verifiedPid}) so connected sessions reconnect and start the${diskVersion ? ` v${diskVersion}` : ' current'} broker`;
  }
  const unverifiedText = fallback.pid !== undefined ? `unverified broker.pid ${fallback.pid}` : `no verified broker.pid at ${pidPath}`;
  return `BROKER_OUTDATED: running broker (${unverifiedText}, ${versionText}, ${startedText}) is older than this session (v${sessionVersion}); broker.pid could not be verified as this pi-comms broker, so do not kill it blindly — ask the user to inspect the process holding ${JSON.stringify(getBrokerConnectTarget())} or reload older Pi sessions`;
}

const recovery: Record<string, string> = {
  CONTACT_NOT_APPROVED: 'Contact is not approved. Nothing was sent. Do not retry in this turn; if the contact is still needed, tell the user. You may ask again after their next message, or they can use /comms approve.',
  CONTACT_APPROVAL_REQUIRED: 'No message was sent. Contact needs a human confirmation UI; open /comms approve in an interactive session.',
  AMBIGUOUS_PEER: 'Choose one of the listed native IDs; no message was sent. Exact names must be unique.',
  BROKER_OUTDATED: 'The shared broker lacks a required pi-comms capability. Nothing was sent. Restarting this session alone will not replace a broker held open by other sessions. Ask the user to follow the broker details above (stop a verified PID or inspect an unverified holder); update the installed package when needed.',
  BROKER_ENDPOINT_OCCUPIED: 'An existing process holds the selected pi-comms broker endpoint but does not answer the supported health protocol. No message was sent. Inspect the exact broker directory and its live listener; stop or update that process, then reload the participating Pi/PiG sessions. The socket was preserved; do not delete or kill an unverified process.',
  PEER_OUTDATED: 'The colleague runs an older pi-comms without the required shared communication protocol. Nothing was sent. Ask the user to update pi-comms in that session and reload it, then try again.',
  MAILBOX_FULL: 'The offline mailbox is full; this new message was rejected, not queued. Wait for delivery/expiry or ask the user to address capacity. Do not substitute a different peer.',
  MAILBOX_UNREADABLE: 'The broker cannot trust its saved mailbox state, so it rejected this new message. Preserve the unreadable file, repair storage and restart the broker; no automatic resend.',
  MAILBOX_SAVE_FAILED: 'The broker could not confirm the offline write. Treat the result as uncertain if storage may have committed; inspect the original message ID before any retry.',
  E_DELIVERY_EXPIRED: 'The older queued message expired. Do not assume the colleague saw it; tell the user if the work is still needed.',
  E_TARGET_DISCONNECTED: 'The exact peer is offline. Live-only asks are not queued; try again later only on a new user request.',
  E_PAIR_NOT_APPROVED: 'The contact approval ended before delivery. Nothing was delivered. Ask again only if the user still wants this contact.',
  PAIR_SAVE_FAILED: 'The broker could not save the remembered approval; nothing changed. Choose "Allow this session", or free disk space / fix permissions in the Pi agent directory and try again.',
  CONTACT_CANCELLED: 'The operation was stopped or the session changed. Nothing was sent. Wait for the user to continue.',
  CONTEXT_LOST: 'Linkage/evidence is unavailable in this exact saved session. Inspect available records; never invent a return handle or silently replace the colleague.',
  IDENTITY_CONFLICT: 'Close the other live process claiming this saved session, then reload.',
  OUTCOME_UNKNOWN: 'Inspect the prior message/outbox. Do not blindly resend; verify through the approved colleague if needed.',
  TARGET_UNAVAILABLE: 'The exact session is unavailable. Call comms_windows({ action: "list", scope: "all" }) to check whether it is a wakeable window or sleeping Orca chat before calling comms_windows({ action: "wake", target }); do not substitute a similar name or spawn a duplicate.',
  ORCA_PEER_NOT_FOUND: 'That Antigravity peer is hosted in Orca, but no matching Orca chat tab was found. Ask the user to reopen the chat in Orca; do not spawn a Terminal window.',
  ORCA_WAKE_FAILED: 'Could not wake the Orca chat tab via Orca CLI. Check the chat in Orca; queued broker mail will deliver once it reconnects. Do not spawn a Terminal window.',
  ORCA_WAKE_TIMEOUT: 'The Orca chat was nudged to wake but did not reconnect to pi-comms before timing out. Check the Orca tab; do not spawn a duplicate Terminal window.',
  CLI_SESSION_NOT_FOUND: 'No standalone Antigravity CLI session exists on disk for that UUID. Refusing to open a blank Terminal ghost window; verify the peer ID via comms_windows({ action: "list", scope: "all" }).',
  PERSISTENCE_FAILED: 'The native session save failed. Inspect the outbox before any retry. Repair the session storage and reload; a live Pause or revoke may not yet be saved.',
  RECOVERY_BLOCKED: 'Communication is held because saved state is incomplete. Verified history remains inspectable. Preserve and repair the native session file, then reload; do not resend uncertain work.',
  INVALID_INPUT: 'Follow the specific validation message above. Supply only fields needed for this operation; never fabricate IDs to fill optional fields. If the tool interface still forces optional fields, stop retrying and report the provider schema issue.',
  AGY_NOT_INSTALLED: 'Antigravity CLI (agy) was not found. Ask the user to install Antigravity CLI and run "agy login" once on this machine before spinning up Antigravity peers.',
  AGY_CONNECT_TIMEOUT: 'The Antigravity window opened, but did not finish joining pi-comms before timing out. Ask the user to check the Antigravity window (e.g. sign in with "agy login" or complete any startup prompt), then check comms_windows({ action: "list" }).',
  AGY_EXITED_EARLY: 'The Antigravity window closed before connecting to pi-comms. Ask the user to verify Antigravity sign-in ("agy login") or startup errors.',
  TERMINAL_UNAVAILABLE: 'No graphical terminal application was found to open a visible Antigravity window.',
  TERMINAL_LAUNCH_FAILED: 'Could not open the visible Antigravity terminal window. Check OS permissions or launch manually.',
  PEER_NOT_MANAGED: 'That Antigravity peer is running in an external window not started by Pi, so Pi cannot stop it remotely. The user can inspect or close that window directly.',
  AGY_CLI_UNAVAILABLE: 'The bundled pi-comms Antigravity launcher could not be found. Reinstall or update pi-comms.',
  UNSUPPORTED_PLATFORM: 'The requested platform operation is not supported in this environment.',
};

export default function comms(pi: ExtensionAPI) {
  let ctx: ExtensionContext | undefined;
  let client: IntercomClient | undefined;
  let runtime: Runtime | undefined;
  let records: NativeSessionRecords | undefined;
  let asks: Asks | undefined;
  const askStops = new Map<string, AbortController>();
  const pendingSavedReceipts = new Set<string>();
  let lastReceiptScanAt = 0;
  let timer: NodeJS.Timeout | undefined;
  let active = false;
  let wakeReserved = false;
  let connecting: Promise<void> | undefined;
  let connectionError: string | undefined;
  let connectionErrorDetail: string | undefined;
  let approvalDialog = false;
  let stopped = true;
  let nextReconnect = 0;
  let reconnectDelay = 1000;
  const declined = new Set<string>();
  const localPairDecisions = new Set<string>();
  let runtimeId = randomUUID(); // Session-only pair approvals last for this runtime.
  const peerNames = new Map<string, string>();
  const prompted = new Set<string>();
  let dialogTail: Promise<unknown> = Promise.resolve();
  const contactStops = new Map<string, AbortController>();
  let lifetime = new AbortController();
  let lastWidget: string | undefined | null = null;
  let lastStatus: string | undefined;
  let lastPresenceSentAt = 0;
  registerInlineCards(pi);
  serveOrganizerApi(pi.events, () => {
    const current = runtime;
    if (!current || stopped) return undefined;
    const activeRuntime = () => {
      if (stopped || runtime !== current || ctx?.sessionManager.getSessionId() !== current.self) throw new Error('CONTEXT_LOST: organizer API belongs to an earlier Pi session');
    };
    const api: OrganizerApi = Object.freeze({
      version: 1, sessionId: current.self,
      peers: async (input = {}) => (await run(async () => {
        validate(PeersInput, input); const found = await peers(input.view, input.cursor); activeRuntime(); return found;
      }, false, activeRuntime)).structuredContent,
      send: async (input, signal) => (await run(() => sendApproved(input, signal), false, activeRuntime)).structuredContent,
      inspect: async input => (await run(() => inspectCommunication(input, activeRuntime), false, activeRuntime)).structuredContent,
    });
    return api;
  });
  // Cancelling an outgoing request is transient, not a durable peer refusal.
  pi.on('input', event => { if (event.source !== 'extension') { declined.clear(); endAsks('interrupted'); } });
  function endAsks(reason: Parameters<Asks['end']>[0], peer?: string) {
    asks?.end(reason, undefined, peer);
    if (!peer) for (const stop of askStops.values()) stop.abort();
  }
  function admitAsks() {
    if (!runtime || !asks) return;
    if (runtime.holdReason()) return endAsks('interrupted');
    if (runtime.paused) return endAsks('paused');
    if (ctx?.hasPendingMessages() || (ctx?.hasUI && ctx.ui.getEditorText().length)) return endAsks('interrupted');
    if (!approvalDialog) asks.admit();
  }
  async function approveContact(id: string, label: string, work: string, text: string, direction: 'send' | 'receive', signal?: AbortSignal, explicit = false) {
    const current = runtime, context = ctx;
    if (!current || !context || lifetime.signal.aborted || signal?.aborted) throw new Error('CONTACT_CANCELLED');
    current.assertOperational();
    if (current.isApproved(id)) return;
    if (!context.hasUI) throw new Error('CONTACT_APPROVAL_REQUIRED');
    if (direction === 'send' && declined.has(id) && !explicit) throw new Error('CONTACT_NOT_APPROVED');
    const stop = contactStops.get(id) ?? new AbortController(); contactStops.set(id, stop);
    await withDialog(async abort => {
      if (runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
      if (current.isApproved(id)) return;
      if (direction === 'send' && declined.has(id) && !explicit) throw new Error('CONTACT_NOT_APPROVED');
      if (direction === 'receive') prompted.add(id);
      const prompt = approvalPrompt(id, label, work, text, direction);
      const choice = await context.ui.select(contactDecisionTitle(prompt.title, prompt.message), CONTACT_CHOICES, { signal: abort });
      if (abort.aborted || runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
      // Decline and Esc both mean "not approved". Nothing is stored; the agent
      // may ask again after the user's next input.
      if (choice !== CONTACT_SESSION && choice !== CONTACT_REMEMBER) { declined.add(id); throw new Error('CONTACT_NOT_APPROVED'); }
      // All approvals are permanent until deliberately revoked.
      const state = await submitPairDecision(id, 'remembered', work.trim().slice(0, 300) || 'Approved', current, signal, true);
      current.syncPairStatus(state, label);
      declined.delete(id);
      context.ui.notify(`Contact with ${label} allowed permanently (until revoked).`, 'info');
    }, signal ? AbortSignal.any([signal, stop.signal]) : stop.signal);
  }
  async function submitPairDecision(
    peer: string,
    mode: 'session' | 'remembered' | 'none',
    work: string,
    expectedOwner: Runtime | undefined = runtime,
    signal?: AbortSignal,
    explicit = true,
  ) {
    if (stopped || signal?.aborted || !expectedOwner || runtime !== expectedOwner) throw new Error('CONTACT_CANCELLED');
    await ensureConnection();
    if (stopped || signal?.aborted || runtime !== expectedOwner || !client || client.sessionId !== expectedOwner.self) {
      throw new Error('CONTACT_CANCELLED');
    }
    const activeClient = client;
    localPairDecisions.add(peer);
    try { return await activeClient.decidePair(peer, mode === 'session' ? 'remembered' : mode, work || 'Approved', explicit); }
    finally { localPairDecisions.delete(peer); }
  }
  async function submitPairBatch(
    peerIds: string[],
    mode: 'remembered' | 'none',
    work: string,
    expectedOwner: Runtime | undefined = runtime,
    signal?: AbortSignal,
    options: { explicit?: boolean; mesh?: boolean; meshAnchorId?: string } = {},
  ): Promise<PairStatus[]> {
    if (stopped || signal?.aborted || !expectedOwner || runtime !== expectedOwner) throw new Error('CONTACT_CANCELLED');
    await ensureConnection();
    if (stopped || signal?.aborted || runtime !== expectedOwner || !client || client.sessionId !== expectedOwner.self) {
      throw new Error('CONTACT_CANCELLED');
    }
    const activeClient = client;
    for (const p of peerIds) localPairDecisions.add(p);
    try {
      if (activeClient.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
        return await activeClient.decidePairsMany(peerIds, mode, work || 'Approved', options);
      }
      if (options.mesh && peerIds.length > 1) {
        throw new Error('BROKER_OUTDATED: restart broker to use --mesh bulk linking');
      }
      const results: PairStatus[] = [];
      for (const p of peerIds) {
        if (p === expectedOwner.self) continue;
        results.push(await activeClient.decidePair(p, mode, work || 'Approved', options.explicit ?? true));
      }
      return results;
    } finally {
      for (const p of peerIds) localPairDecisions.delete(p);
    }
  }
  async function submitCarryOver(
    fromSessionId: string,
    toSessionId: string,
    expectedOwner: Runtime | undefined = runtime,
    signal?: AbortSignal,
  ) {
    if (stopped || signal?.aborted || !expectedOwner || runtime !== expectedOwner) return { statuses: [] as PairStatus[], copied: 0 };
    await ensureConnection();
    if (stopped || signal?.aborted || runtime !== expectedOwner || !client || client.sessionId !== expectedOwner.self) {
      return { statuses: [] as PairStatus[], copied: 0 };
    }
    if (!client.supportsFeature(PAIR_TABLE_V3_FEATURE)) return { statuses: [] as PairStatus[], copied: 0 };
    return client.carryOverPairs(fromSessionId, toSessionId);
  }
  async function submitTrustDefault(
    defaultAllow: boolean,
    expectedOwner: Runtime | undefined = runtime,
    signal?: AbortSignal,
  ) {
    if (stopped || signal?.aborted || !expectedOwner || runtime !== expectedOwner) throw new Error('CONTACT_CANCELLED');
    await ensureConnection();
    if (stopped || signal?.aborted || runtime !== expectedOwner || !client || client.sessionId !== expectedOwner.self) {
      throw new Error('CONTACT_CANCELLED');
    }
    if (!client.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
      throw new Error('BROKER_OUTDATED: restart broker to use local trust policy');
    }
    return client.setTrustDefault(defaultAllow);
  }
  function cancelContact(id: string) { contactStops.get(id)?.abort(); contactStops.set(id, new AbortController()); }
  async function withDialog<T>(work: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const owner = runtime;
    const abort = signal ? AbortSignal.any([lifetime.signal, signal]) : lifetime.signal;
    let cancel: () => void = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      cancel = () => reject(new Error('CONTACT_CANCELLED'));
      if (abort.aborted) cancel(); else abort.addEventListener('abort', cancel, { once: true });
    });
    const operation = dialogTail.catch(() => {}).then(async () => {
      if (abort.aborted || stopped || runtime !== owner) throw new Error('CONTACT_CANCELLED');
      approvalDialog = true; asks?.approvalDialog(true);
      try { return await work(abort); }
      finally { if (runtime === owner) { approvalDialog = false; asks?.approvalDialog(false); admitAsks(); status(); } }
    });
    dialogTail = operation.catch(() => {});
    try { return await Promise.race([operation, cancelled]); }
    finally { abort.removeEventListener('abort', cancel); }
  }
  function contactRequests() {
    const requests = new Map<string, { name: string; subject: string; text: string }>();
    if (!runtime) return [...requests.entries()];
    for (const id of runtime.waiting) {
      const entry = runtime.entry(id)!;
      if (entry.intake !== 'waiting') continue; // Ambiguous admission is not another permission request.
      const message = entry.message;
      if (!runtime.isApproved(message.from) && !requests.has(message.from)) requests.set(message.from, { name: name(message.from), subject: message.subject, text: message.text });
    }
    return [...requests.entries()];
  }
  function offerIncoming() {
    if (!ctx?.hasUI || !runtime || runtime.holdReason() || approvalDialog || runtime.paused || !ctx.isIdle() || ctx.hasPendingMessages() || ctx.ui.getEditorText().length) return;
    const request = contactRequests().find(([id]) => !prompted.has(id));
    if (!request) return;
    const [id, peer] = request; prompted.add(id);
    void approveContact(id, peer.name, peer.subject, peer.text, 'receive').catch(error => {
      if (!stopped) ctx?.ui.notify(error instanceof Error && error.message === 'CONTACT_NOT_APPROVED' ? `Contact not approved. Messages from ${peer.name} remain held for you, not the agent. /comms requests reopens the decision.` : String(error), 'info');
    });
  }
  function hold() {
    if (runtime?.holdReason()) return 'recovery';
    if (runtime?.paused) return 'paused';
    if (approvalDialog || ctx?.hasPendingMessages() || (ctx?.hasUI && ctx.ui.getEditorText().length)) return 'human-pending';
    if (ctx && !ctx.isIdle()) return 'busy';
    return null;
  }
  function publishActivity(force = false) {
    if (!client?.isConnected()) return;
    const now = Date.now(); if (!force && now - lastPresenceSentAt < 60_000) return;
    client.updatePresence({ status: active ? 'working' : 'idle' }); lastPresenceSentAt = now;
  }
  function status() {
    if (!ctx || !runtime) return;
    const unapproved = runtime.waiting.filter(id => { const entry = runtime!.entry(id)!; return entry.intake === 'waiting' && !runtime!.isApproved(entry.message.from); }).length;
    const pending = runtime.pendingCounts();
    const hints = [
      unapproved ? `${unapproved} message(s) held for contact approval · /comms requests to review · /comms inspect for full content` : '',
      pending.uncertain ? `${pending.uncertain} uncertain message(s) need your choice: deliver again (possible duplicate) or dismiss · /comms requests` : '',
    ].filter(Boolean);
    const widget = runtime.holdReason() ? `Communication held: ${runtime.holdReason()} /comms inspect retains available history.` : hints.join('\n') || undefined;
    if (widget !== lastWidget) { ctx.ui.setWidget('comms-requests', widget ? [widget] : undefined); lastWidget = widget; }
    const line = `${runtime.paused ? 'Paused' : 'Receiving'} · ${pending.waiting} waiting${pending.uncertain ? ` · ${pending.uncertain} uncertain` : ''}${unapproved ? ` (${unapproved} unapproved)` : ''} · ${runtime.holdReason() ? 'recovery hold' : connectionError ?? hold() ?? 'ready'}${records?.info().state === 'volatile' ? ' · live-only records' : ''}`;
    if (line !== lastStatus) { ctx.ui.setStatus('comms', line); lastStatus = line; }
  }
  function name(id: string) { return id === runtime?.self ? ctx?.sessionManager.getSessionName() ?? 'You' : peerNames.get(id) ?? runtime?.known().find(p => p.id === id)?.name ?? id; }
  function card(entry: Entry, reportNote = ''): CardMessage {
    const m = entry.message; const kinds = entry.facts.map(f => f.kind);
    const fact = kinds.includes('saved') ? 'saved' : kinds.includes('handed-off') ? 'handed-off' : kinds.includes('posted') ? 'posted' : kinds.includes('queued') ? 'queued' : 'unknown';
    return { id: m.id, from: name(m.from), to: name(m.to), subject: m.subject, workRef: m.workRef, recipientLabel: m.recipientLabel, handoverFrom: m.handoverFrom, report: m.report, structured: m.structured, reportLinkage: entry.reportLinkage, text: (entry.linkage ? 'Context lost: referenced request is unavailable; do not infer restored linkage.\n' : '') + reportNote + m.text + m.refs.map(r => `\n${r.label}: ${r.uri}`).join(''), exchange: m.exchange, replyTo: m.replyTo, corrects: m.corrects, at: m.createdAt, fact };
  }
  function pump(busyBoundary = false) {
    if (!ctx || !runtime || runtime.holdReason() || runtime.paused || approvalDialog || ctx.hasPendingMessages() || (ctx.hasUI && ctx.ui.getEditorText().length)) return;
    if (busyBoundary ? !active || ctx.isIdle() : !ctx.isIdle() || wakeReserved) return;
    const current = runtime;
    const ids: string[] = []; let bytes = 0;
    for (const id of current.eligible()) {
      if (asks?.claimed(id)) continue;
      const entry = current.entry(id)!; const size = Buffer.byteLength(JSON.stringify(entry));
      if (ids.length && bytes + size > 900_000) break;
      ids.push(id); bytes += size;
    }
    if (!ids.length) return;
    const plan = current.planIntake(ids);
    try {
      if (!plan.deliver.length) { current.summarized(plan.summarized); status(); return; }
      const entries = plan.deliver, deliveredIds = entries.map(entry => entry.message.id);
      const content = entries.map(e => `From ${name(e.message.from)} · ${e.message.subject}\n${messageContextLines(e.message).map(line => `${line}\n`).join('')}${e.linkage ? 'Context lost: referenced request unavailable.\n' : ''}${e.reportLinkage ? 'Reported request is unavailable; work report link unverified.\n' : ''}${e.message.corrects ? `Correction to message ${e.message.corrects}\n` : ''}${current.reportNote(e)}${e.message.text}${e.message.refs.map(r => `\n${r.label}: ${r.uri}`).join('')}\n\nMessage ID: ${e.message.id} (use as report.request when reporting on this request)\nReply with respondTo: "${e.returnHandle}" (reusable)`).join('\n\n---\n\n');
      // Save the attempt before crossing the host boundary. If posting or its
      // confirmation is interrupted, recovery holds it instead of guessing.
      current.offered(deliveredIds);
      if (!busyBoundary) wakeReserved = true;
      pi.sendMessage({ customType: 'comms_batch', display: true, content,
        details: { owner: current.self, messages: entries.map(e => ({ ...card(e, current.reportNote(e)), fact: 'posted' })), ids: deliveredIds } },
        busyBoundary ? { deliverAs: 'steer' } : { triggerTurn: true });
      // pi.sendMessage() can only queue a steer. It does NOT confirm that Pi
      // admitted this batch: queued items can be interrupted or cleared.
      // Keep the offer uncertain until a matching native Pi entry appears.
      current.summarized(plan.summarized);
    } catch (error) { wakeReserved = false; ctx.ui.notify(`pi-comms could not confirm batch admission: ${String(error)}. Inspect before repeating work.`, 'error'); }
    status();
  }
  // A held receiver must stop advertising a usable live socket. Otherwise
  // senders get socket_delivered while current.receive rejects the payload,
  // instead of using the same exact pair's durable offline mailbox.
  function quarantineHeldConnection(owner: Runtime, candidate = client) {
    if (stopped || runtime !== owner || !owner.holdReason() || !candidate) return;
    if (client === candidate) client = undefined;
    endAsks('interrupted');
    // Destroy only this socket. A transient recovery hold is not a Pi runtime
    // exit, so preserve F11 session-only approval until that runtime ends.
    candidate.suspendForRecoveryHold();
  }
  async function ensureConnection() {
    if (!ctx || !runtime || stopped) throw new Error('TARGET_UNAVAILABLE');
    runtime.assertOperational();
    if (client?.isConnected()) return;
    if (connecting) return connecting;
    const current = runtime, context = ctx;
    connecting = (async () => {
      const candidate = new IntercomClient();
      candidate.on('error', () => undefined);
      candidate.on('disconnected', () => { if (client === candidate) { endAsks('disconnected'); connectionError = 'offline; reconnecting'; connectionErrorDetail = undefined; nextReconnect = Date.now() + 1000; status(); } });
      candidate.on('session_left', (sessionId: string) => { if (runtime === current && !stopped) endAsks('disconnected', sessionId); });
      candidate.on('presence_update', (peer: SessionInfo) => { if (runtime === current && !stopped) peerNames.set(peer.id, peer.name ?? peer.id); });
      candidate.on('pair_update', (state: PairStatus) => {
        if (runtime !== current || stopped) return;
        const wasApproved = current.isApproved(state.peer);
        try { current.syncPairStatus(state, name(state.peer)); }
        catch (error) { context.ui.notify(`Pair contact state could not be applied: ${String(error)}`, 'warning'); return; }
        if (state.mode === 'none' && state.reason === 'ended') {
          // An owner ended the contact: no automatic re-prompt until the user's next input.
          endAsks('revoked', state.peer);
          if (!localPairDecisions.has(state.peer)) cancelContact(state.peer);
          declined.add(state.peer); prompted.add(state.peer);
        } else if (wasApproved && state.mode === 'none') endAsks('disconnected', state.peer);
        status();
      });
      candidate.on('pair_snapshot', (items: PairStatus[], trust?: PairTrustState) => {
        if (runtime !== current || stopped) return;
        try { current.replacePairs(items, name, trust); }
        catch (error) { context.ui.notify(`Pair contact state could not be applied: ${String(error)}`, 'warning'); }
      });
      candidate.on('pair_trust_update', (trust: PairTrustState) => {
        if (runtime !== current || stopped) return;
        try { current.setDefaultAllow(trust.defaultAllow, trust.revision); }
        catch (error) { context.ui.notify(`Trust state could not be applied: ${String(error)}`, 'warning'); }
        admitAsks();
        status();
      });
      candidate.on('message', (from: SessionInfo, wire: WireMessage) => {
        if (runtime !== current || stopped) return;
        try {
          const envelope = JSON.parse(wire.content.text ?? ''); validate(EnvelopeSchema, envelope);
          if (envelope.id !== wire.id) throw new Error('INVALID_INPUT: envelope ID mismatch');
          const fresh = current.receive(from.id, envelope);
          // Modern pair consent is a broker decision, never transported message metadata.
          peerNames.set(from.id, from.name ?? from.id);
          if (fresh && !current.isApproved(from.id)) context.ui.notify(`Contact request from ${from.name ?? from.id}: ${envelope.subject}. Held for you, not the agent. Approval appears when idle; /comms requests to review.`, 'info');
          // Native Pi may buffer a fresh session's custom entry before its
          // first conversation. Keep broker responsibility until it really saves.
          const saved = current.isSavedIncoming(wire.id);
          if (saved) pendingSavedReceipts.delete(wire.id);
          else pendingSavedReceipts.add(wire.id);
          candidate.sendMessageReceipt({ messageId: wire.id, status: saved ? 'receiver_recorded' : 'queued', timestamp: Date.now() });
          admitAsks(); status();
        } catch (error) {
          context.ui.notify(`pi-comms held or rejected incoming message: ${String(error)}`, 'warning');
          quarantineHeldConnection(current, candidate);
          status();
        }
      });
      try {
        const brokerURL = new URL('./transport/broker/broker.js', import.meta.url);
        await connect(current.self, { name: context.sessionManager.getSessionName() ?? current.self, runtime: 'pi', cwd: context.cwd, model: context.model?.id ?? 'unknown', pid: process.pid, startedAt: Date.now(), lastActivity: Date.now(), pairConsentV1: true, durableMailboxV1: true, pairTableV3: true, runtimeId }, candidate, brokerURL);
        if (!candidate.supportsFeature(PAIR_APPROVAL_FEATURE) || !candidate.supportsFeature(DURABLE_MAILBOX_FEATURE)) {
          throw Error(formatBrokerOutdatedError(candidate.brokerInfo, INTERCOM_PACKAGE_VERSION, readBrokerArtifactVersion(brokerURL)));
        }
        // The pair_snapshot handler replaces the cache: approvals may have ended while offline.
        await candidate.listPairs();
        if (current.holdReason()) {
          candidate.suspendForRecoveryHold();
          throw Error('RECOVERY_BLOCKED: receiver must not remain online while its records are held');
        }
        if (runtime !== current || stopped) { await candidate.disconnect(); return; }
        client = candidate; candidate.updatePresence({ name: context.sessionManager.getSessionName() ?? current.self, status: active ? 'working' : 'idle' }); lastPresenceSentAt = Date.now();
        connectionError = undefined; connectionErrorDetail = undefined; reconnectDelay = 1000; status();
      } catch (error) {
        await candidate.disconnect();
        if (runtime !== current || stopped) throw new Error('CONTEXT_LOST');
        const reason = error instanceof Error ? error.message : String(error);
        const code = errorCode(error);
        const actionableBrokerFailure = code === 'BROKER_OUTDATED' || code === 'BROKER_ENDPOINT_OCCUPIED';
        connectionError = (error as { code?: string }).code === 'E_SESSION_HELD'
          ? 'IDENTITY_CONFLICT'
          : actionableBrokerFailure ? code : 'TARGET_UNAVAILABLE';
        connectionErrorDetail = actionableBrokerFailure ? reason : undefined;
        nextReconnect = Date.now() + reconnectDelay; reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
        status(); throw new Error(actionableBrokerFailure ? reason : connectionError);
      }
    })().finally(() => { if (runtime === current) connecting = undefined; });
    return connecting;
  }
  function observeSaved(owner = runtime, log = records, entries?: NativeEntry[]) {
    if (!owner || !log) return;
    // Only the real native file proves a disk save. Pi's in-memory session
    // entries can prove a live host append, but not restart durability.
    const native = entries ?? log.nativeEntries();
    if (log.info().state === 'blocked') {
      owner.holdRecovery(log.info().reason ?? 'Native session recovery failed');
      quarantineHeldConnection(owner);
    }
    const savedIds = new Set(native.map(entry => entry.id).filter((id): id is string => !!id));
    for (const entry of native) {
      if (entry.type === 'custom' && entry.customType === RECORD_TYPE) {
        const data = entry.data as { version?: number; owner?: string; scope?: string; event?: unknown } | undefined;
        if (data?.version === 1 && data.owner === owner.self && data.scope === log.scope && isRecoveryEvent(data.event) && data.event.kind === 'message') owner.observedRecord(data.event.entry.message);
      }
      if (entry.type === 'custom_message' && entry.customType === 'comms_batch') {
        const details = entry.details as { owner?: string; ids?: string[] } | undefined;
        if (details?.owner && details.owner !== owner.self) continue;
        const ids = Array.isArray(details?.ids) ? details.ids.filter(id => typeof id === 'string') : [];
        if (entry.id) owner.observedNative(ids, entry.id, 'batch', true);
      }
      if (entry.type === 'message' && entry.message?.role === 'toolResult' && entry.message.toolName === 'comms_ask') {
        const details = entry.message.details as { data?: { items?: AskItem[] } } | undefined;
        const items = details?.data?.items;
        if (Array.isArray(items) && entry.id) owner.observedNative(items.flatMap(item => typeof item?.reply === 'string' ? [item.reply] : []), entry.id, 'ask', true);
      }
    }
    if (log.info().state === 'blocked' || !ctx || ctx.sessionManager.getSessionId() !== owner.self) return;
    for (const entry of ctx.sessionManager.getEntries() as unknown as NativeEntry[]) {
      // An actually appended host entry may still be live-only in a fresh or
      // ephemeral session. Do not label it saved or claim model consumption.
      if (entry.type !== 'custom_message' || entry.customType !== 'comms_batch' || !entry.id || savedIds.has(entry.id)) continue;
      const details = entry.details as { owner?: string; ids?: string[] } | undefined;
      if (details?.owner && details.owner !== owner.self) continue;
      const ids = Array.isArray(details?.ids) ? details.ids.filter(id => typeof id === 'string') : [];
      owner.observedNative(ids, entry.id, 'batch', false);
    }
  }
  // When Pi later flushes an initially volatile session, upgrade the receipt
  // without another broker offer, user prompt, or message ID.
  function flushSavedReceipts(now = Date.now()) {
    const owner = runtime, log = records, currentClient = client;
    if (!pendingSavedReceipts.size || !owner || !log || !currentClient?.isConnected() ||
        now - lastReceiptScanAt < 1000) return;
    lastReceiptScanAt = now;
    observeSaved(owner, log);
    if (owner.holdReason()) { quarantineHeldConnection(owner); return; }
    for (const id of pendingSavedReceipts) {
      if (!owner.isSavedIncoming(id)) continue;
      try {
        currentClient.sendMessageReceipt({ messageId: id, status: 'receiver_recorded', timestamp: now });
        pendingSavedReceipts.delete(id);
      } catch { /* Same-ID broker reoffer on reconnect remains safe. */ }
    }
  }
  let lastSessionId: string | undefined;
  async function stopRuntime() {
    if (runtime?.self) {
      lastSessionId = runtime.self;
      (globalThis as Record<symbol, unknown>)[LAST_SESSION_SYM] = runtime.self;
    }
    stopped = true; endAsks('context-lost'); lifetime.abort(); records?.close();
    if (timer) clearInterval(timer); timer = undefined;
    const old = client; client = undefined; runtime = undefined; records = undefined; asks = undefined; ctx = undefined; connecting = undefined;
    active = false; wakeReserved = false; approvalDialog = false; lastPresenceSentAt = 0;
    pendingSavedReceipts.clear(); lastReceiptScanAt = 0;
    askStops.clear(); contactStops.clear(); declined.clear(); localPairDecisions.clear(); prompted.clear(); peerNames.clear(); dialogTail = Promise.resolve();
    lastWidget = null; lastStatus = undefined; connectionError = undefined; connectionErrorDetail = undefined; nextReconnect = 0; reconnectDelay = 1000;
    await old?.disconnect();
  }
  pi.on('session_start', async (event, context) => {
    const isNewSession = event?.reason === 'new';
    const previousSessionId = isNewSession
      ? (readSessionIdFromFile(event?.previousSessionFile) ??
        runtime?.self ??
        lastSessionId ??
        (typeof (globalThis as Record<symbol, unknown>)[LAST_SESSION_SYM] === 'string'
          ? ((globalThis as Record<symbol, unknown>)[LAST_SESSION_SYM] as string)
          : undefined))
      : undefined;
    await stopRuntime();
    ctx = context; stopped = false; lifetime = new AbortController();
    const self = context.sessionManager.getSessionId();
    (globalThis as Record<symbol, unknown>)[LAST_SESSION_SYM] = self;
    runtimeId = randomUUID();
    const log = new NativeSessionRecords(self, getAgentDirPath(), {
      getSessionId: () => context.sessionManager.getSessionId(), getSessionFile: () => context.sessionManager.getSessionFile(),
      getEntries: () => context.sessionManager.getEntries() as unknown as NativeEntry[],
      append: (type, data) => pi.appendEntry(type, data),
    });
    const current = new Runtime(self, async (id, envelope, policy) => {
      if (runtime !== current || stopped) return { outcome: 'rejected', code: 'CONTEXT_LOST' };
      try { await ensureConnection(); }
      catch (error) { return { outcome: 'rejected', code: errorCode(error) }; }
      if (runtime !== current || stopped || !client) return { outcome: 'rejected', code: 'CONTEXT_LOST' };
      return sendExactSession(client, current.isApproved, id, envelope, policy);
    }, log.append);
    runtime = current; records = log;
    const restored = log.load();
    current.restore(restored.events, log.info().state === 'saved' ? 'saved' : 'volatile');
    observeSaved(current, log, restored.native);
    asks = new Asks(current);
    const note = current.holdReason() ? `Communication held: ${current.holdReason()}` : restored.events.length ? 'Saved communication restored with durable approvals.' : restored.legacy ? 'Earlier native messages remain in Pi history; their old memory-only reply handles cannot be reconstructed.' : 'Approving a peer once lasts permanently until revoked.';
    context.ui.notify(`pi-comms ready. ${note}\n${RESET}\nStop ends a run; /comms pause holds peer messages. /comms shows status.`, current.holdReason() ? 'warning' : 'info');
    if (!current.holdReason()) try { await ensureConnection(); } catch { /* Tools/status expose the connection failure. */ }
    if (stopped || ctx !== context) return;
    // Seamlessly carry over all durable approvals + revocations and owned windows across /new.
    if (isNewSession && previousSessionId && previousSessionId !== self) {
      const carrySignal = lifetime.signal;
      try {
        if (!stopped && runtime === current && !carrySignal.aborted && !current.holdReason()) {
          const carried = await submitCarryOver(previousSessionId, self, current, carrySignal);
          if (!stopped && runtime === current && !carrySignal.aborted) {
            for (const pairState of carried.statuses) {
              current.syncPairStatus(pairState, name(pairState.peer));
            }
          }
        }
        const transferred = await transferWindowLineage(previousSessionId, self, {
          defaultCwd: context.cwd || process.cwd(),
          callerName: pi.getSessionName() ?? undefined,
        });
        if (!stopped && runtime === current && !carrySignal.aborted && !current.holdReason()) {
          for (const item of transferred) {
            if (item.revoked || current.isRevoked(item.sessionId) || current.approval(item.sessionId)?.remembered) continue;
            try {
              const pairState = await submitPairDecision(
                item.sessionId,
                'remembered',
                'Auto-approved carried-over child after /new',
                current,
                carrySignal,
                false,
              );
              if (stopped || runtime !== current || carrySignal.aborted) break;
              current.syncPairStatus(pairState, item.name ?? name(item.sessionId));
            } catch {
              // Non-fatal fallback for older brokers.
            }
          }
          admitAsks();
          status();
        }
      } catch {
        // Best-effort carry-over on /new.
      }
    }
    timer = setInterval(() => {
      if (runtime !== current || stopped) return;
      if (current.holdReason()) { quarantineHeldConnection(current); status(); return; }
      if (!client?.isConnected() && !connecting && Date.now() >= nextReconnect) void ensureConnection().catch(() => undefined);
      try { publishActivity(); flushSavedReceipts(); offerIncoming(); admitAsks(); pump(); status(); }
      catch (error) { current.holdRecovery(String(error)); quarantineHeldConnection(current); status(); }
    }, 150); timer.unref();
    status();
  });
  pi.on('session_info_changed', event => { if (runtime) client?.updatePresence({ name: event.name ?? runtime.self }); });
  pi.on('agent_start', () => { active = true; wakeReserved = false; publishActivity(true); });
  pi.on('agent_end', () => { active = false; publishActivity(true); endAsks('interrupted'); observeSaved(); status(); });
  pi.on('agent_settled', () => { wakeReserved = false; });
  pi.on('turn_end', event => { if (event.message.role === 'assistant' && event.message.stopReason !== 'aborted' && event.message.stopReason !== 'error') pump(true); });
  pi.on('session_shutdown', stopRuntime);
  pi.events?.on?.('pi-comms:approve-taken-over', (payload: unknown) => {
    const owner = runtime;
    if (!owner || stopped || owner.holdReason()) return;
    const items =
      payload && typeof payload === 'object' && Array.isArray((payload as { items?: unknown }).items)
        ? ((payload as { items: Array<{ id?: unknown; name?: unknown; autoApproveEligible?: unknown }> }).items)
        : [];
    const sessionSignal = lifetime.signal;
    void (async () => {
      for (const item of items) {
        if (stopped || runtime !== owner || sessionSignal.aborted) return;
        const tid = typeof item.id === 'string' ? item.id : '';
        const tname = typeof item.name === 'string' ? item.name : undefined;
        if (item.autoApproveEligible !== true || !tid || !UUID_RE.test(tid) || tid === owner.self) continue;
        if (owner.approval(tid)?.remembered) continue;
        try {
          const pairState = await submitPairDecision(tid, 'remembered', 'Auto-approved via ownership takeover', owner, sessionSignal);
          if (stopped || runtime !== owner || sessionSignal.aborted) return;
          owner.syncPairStatus(pairState, tname ?? name(tid));
          declined.delete(tid);
        } catch {
          // Best-effort sync; peer may be offline.
        }
      }
      admitAsks();
      status();
    })();
  });
  async function resolvePeer(target: string) {
    try { validate(Id, target); return target; } catch { /* Otherwise resolve a current exact name. */ }
    await ensureConnection();
    const matches = (await client!.listSessions()).filter(peer => peer.id !== runtime!.self && peer.name === target);
    if (matches.length > 1) throw new Error(`AMBIGUOUS_PEER: ${matches.map(peer => `${peer.name} · ${peer.id}`).join('; ')}`);
    if (!matches.length) throw new Error('TARGET_UNAVAILABLE: no current exact-name match');
    peerNames.set(matches[0].id, matches[0].name!); return matches[0].id;
  }
  async function peers(view = 'all', cursor?: string) {
    const owner = runtime;
    if (!owner || stopped) throw new Error('CONTEXT_LOST');
    await ensureConnection();
    if (stopped || runtime !== owner) throw new Error('CONTEXT_LOST');
    const live = (await client!.listSessions()).filter(p => p.id !== owner.self);
    if (stopped || runtime !== owner) throw new Error('CONTEXT_LOST');
    live.forEach(peer => peerNames.set(peer.id, peer.name ?? peer.id));
    const known = owner.known();
    const all = [...new Set([...known.map(p => p.id), ...(view === 'all' ? live.map(p => p.id) : [])])];
    const agyStateDir = join(getIntercomDirPath(getAgentDirPath()), 'agy-state');
    const ranked = all.map(id => {
      const explicitApproval = known.find(p => p.id === id); const isApproved = owner.isApproved(id); const session = live.find(p => p.id === id);
      const hostInfo = readPeerHostInfo(agyStateDir, id);
      const runtimeTag =
        session?.runtime ??
        (session?.model === 'antigravity' || hostInfo.host === 'orca' || hostInfo.host === 'cli'
          ? 'agy'
          : hostInfo.host === 'pi'
            ? 'pi'
            : undefined);
      return {
        id,
        name: session?.name ?? peerNames.get(id) ?? explicitApproval?.name ?? hostInfo.name ?? id,
        ...(runtimeTag ? { runtime: runtimeTag } : {}),
        ...(hostInfo.host !== 'external' ? { host: hostInfo.host } : {}),
        wakeable: hostInfo.wakeable,
        approved: isApproved,
        context: explicitApproval?.context ?? (isApproved ? 'Local trust' : null),
        peerLabels: owner.peerLabels(id),
        presence: session ? 'online' : 'offline',
        ...peerActivity(session),
        reason: isApproved ? (explicitApproval ? 'approved exact-session contact' : 'allowed via local trust') : owner.isRevoked(id) ? 'revoked permanently' : 'approval required',
        cwd: session?.cwd,
        lastActivity: session?.lastActivity,
      };
    });
    ranked.sort((a, b) => (a.presence === 'offline' ? 2 : a.approved ? 0 : 1) - (b.presence === 'offline' ? 2 : b.approved ? 0 : 1));
    const start = cursor ? ranked.findIndex(p => p.id === cursor) + 1 : 0;
    if (cursor && !start) throw new Error('CONTEXT_LOST');
    const items = ranked.slice(start, start + 30);
    return { items, nextCursor: start + items.length < ranked.length ? items.at(-1)!.id : null, nextAction: !live.length ? 'No reachable pi-comms peers. All participants must load pi-comms and share the broker agent directory. Legacy intercom-only sessions are not bridged. /comms status shows runtime location.' : view === 'known' && !items.length ? 'No approved peers. Omit view to discover online colleagues.' : 'Send to a native ID or exact unique name. First contact asks the requester for approval.' };
  }
  const COMMS_SUBCOMMANDS = [
    { value: 'windows', label: 'windows', description: 'View, wake, or close Pi & Antigravity windows' },
    { value: 'status', label: 'status', description: 'Show connection, broker, and approved peers' },
    { value: 'approve', label: 'approve', description: 'Approve one or more peers permanently (comma-separated or "all")' },
    { value: 'revoke', label: 'revoke', description: 'Revoke one or more peers permanently' },
    { value: 'trust', label: 'trust', description: 'Set local trust policy: /comms trust local | pair' },
    { value: 'pause', label: 'pause', description: 'Hold incoming peer messages' },
    { value: 'resume', label: 'resume', description: 'Resume incoming peer messages' },
    { value: 'requests', label: 'requests', description: 'Review pending approval or delivery decisions' },
    { value: 'inspect', label: 'inspect', description: 'Inspect waiting messages' },
  ];
  pi.registerCommand('comms', {
    description: HELP,
    getArgumentCompletions: (prefix) => {
      const trimmed = prefix.trimStart().toLowerCase();
      if (trimmed.includes(' ')) return null;
      const matches = COMMS_SUBCOMMANDS.filter((item) => item.value.startsWith(trimmed));
      return matches.length > 0 ? matches : null;
    },
    handler: async (args, commandCtx) => {
    if (!runtime) return commandCtx.ui.notify('pi-comms unavailable', 'error');
    const tokens = args.trim().split(/\s+/).filter(Boolean);
    const rawAction = (tokens[0] ?? 'status').toLowerCase();
    const action = rawAction === 'window' || rawAction === 'w' ? 'windows' : rawAction;
    const id = tokens[1];
    if (action === 'windows') {
      const owner = runtime;
      const sessionSignal = lifetime.signal;
      const stale = () => stopped || runtime !== owner || sessionSignal.aborted;
      const globalBridgeOpts = {
        defaultCwd: commandCtx.cwd || process.cwd(),
        signal: sessionSignal,
        callerId: owner.self,
        callerName: pi.getSessionName() ?? undefined,
        authority: 'global' as const,
      };
      const approveTakenOver = async (data: Record<string, unknown>) => {
        const items = Array.isArray(data.takenOver) ? (data.takenOver as Array<Record<string, unknown>>) : [];
        for (const item of items) {
          const tid = typeof item.id === 'string' ? item.id : '';
          const tname = typeof item.name === 'string' ? item.name : undefined;
          if (item.autoApproveEligible !== true || !tid || !UUID_RE.test(tid) || tid === owner.self || owner.holdReason()) continue;
          if (owner.approval(tid)?.remembered) { item.autoApproved = true; continue; }
          try {
            const pairState = await submitPairDecision(tid, 'remembered', 'Auto-approved via ownership takeover', owner, sessionSignal, false);
            if (stale()) return;
            owner.syncPairStatus(pairState, tname ?? name(tid));
            declined.delete(tid);
            item.autoApproved = owner.isApproved(tid);
          } catch {
            item.autoApproved = false;
          }
        }
        admitAsks();
        status();
      };
      try {
        const listed = await runWindowManage({ action: 'list', scope: 'all' }, globalBridgeOpts);
        if (stale()) return;
        const peersList = Array.isArray(listed.peers)
          ? (listed.peers as Array<{
              id: string;
              name?: string;
              runtime?: 'pi' | 'agy';
              cwd?: string;
              status: string;
              managed: boolean;
              ownership?: string;
              ownerName?: string | null;
            }>)
          : [];
        const leftovers = listed.leftoverSummary as { orphanedLiveCount?: number; staleDeadCount?: number; brokenLinkCount?: number } | undefined;
        const leftoverTotal = (leftovers?.orphanedLiveCount ?? 0) + (leftovers?.staleDeadCount ?? 0) + (leftovers?.brokenLinkCount ?? 0);
        if (!commandCtx.hasUI || (peersList.length === 0 && leftoverTotal === 0)) {
          commandCtx.ui.notify(formatWindowManageResult(listed, (peerId) => Boolean(owner?.isApproved(peerId))), 'info');
          return;
        }
        const CLEANUP_LABEL = `⚠ Clean up leftovers (${leftovers?.orphanedLiveCount ?? 0} open without boss, ${(leftovers?.staleDeadCount ?? 0) + (leftovers?.brokenLinkCount ?? 0)} stale/broken)`;
        const CLOSE_ALL_LABEL = 'Close all managed windows (global)';
        const rows = peersList.map((p) => {
          const badge = p.runtime === 'pi' ? '[Pi]' : p.runtime === 'agy' ? '[Antigravity]' : '[Peer]';
          const state = p.managed ? `${p.status} (managed)` : p.status === 'online' ? 'online (external)' : 'saved offline';
          const ownerTag =
            p.ownership === 'mine'
              ? 'owned by this chat'
              : p.ownership === 'orphan'
                ? 'no boss (leftover)'
                : p.ownership === 'other'
                  ? `owned by ${p.ownerName || 'another chat'}`
                  : '';
          return {
            peer: p,
            label: `${badge} ${p.name || p.id.slice(0, 8)} · ${state}${ownerTag ? ` · ${ownerTag}` : ''}${p.cwd ? ` · ${p.cwd}` : ''} · ${p.id}`,
          };
        });
        const menuLabels = [
          ...(leftoverTotal > 0 ? [CLEANUP_LABEL] : []),
          ...rows.map((r) => r.label),
          ...(peersList.some((p) => p.managed) ? [CLOSE_ALL_LABEL] : []),
        ];
        const pickedLabel = await commandCtx.ui.select('Windows (Pi & Antigravity)', menuLabels);
        if (!pickedLabel || stale()) return;
        if (pickedLabel === CLEANUP_LABEL) {
          const scan = await runWindowManage({ action: 'cleanup', mode: 'scan' }, globalBridgeOpts);
          if (stale()) return;
          const summary = formatWindowManageResult(scan);
          const choice = await commandCtx.ui.select(summary, [
            'Cancel',
            'Close leftovers & tidy up',
            'Take them over here',
            'Tidy dead records only',
          ]);
          if (!choice || choice === 'Cancel' || stale()) return;
          const mode =
            choice === 'Close leftovers & tidy up'
              ? 'close_orphans'
              : choice === 'Take them over here'
                ? 'takeover_orphans'
                : 'prune_only';
          const cleaned = await runWindowManage({ action: 'cleanup', mode }, globalBridgeOpts);
          if (stale()) return;
          if (mode === 'takeover_orphans') await approveTakenOver(cleaned);
          commandCtx.ui.notify(formatWindowManageResult(cleaned), 'info');
          return;
        }
        if (pickedLabel === CLOSE_ALL_LABEL) {
          const ok = await commandCtx.ui.select(
            'Close ALL managed Pi & Antigravity windows across all squads? (Saved chat history stays intact.)',
            ['Cancel', 'Close all managed windows'],
          );
          if (ok !== 'Close all managed windows' || stale()) return;
          const closed = await runWindowManage({ action: 'stop', all: true }, globalBridgeOpts);
          if (stale()) return;
          commandCtx.ui.notify(formatWindowManageResult(closed), 'info');
          return;
        }
        const picked = rows.find((r) => r.label === pickedLabel)?.peer;
        if (!picked) return;
        const canTakeOver = picked.ownership !== 'mine' && picked.ownership !== 'self' && picked.id !== owner.self;
        if (picked.status === 'offline') {
          const actions = [
            ...(canTakeOver ? ['Take over here'] : []),
            ...(picked.managed ? ['Close window'] : []),
            'Wake window',
            'Cancel',
          ];
          const choice = await commandCtx.ui.select(
            `${picked.name || picked.id} is ${picked.managed ? 'disconnected / starting (managed)' : 'saved offline'}`,
            actions,
          );
          if (stale() || !choice || choice === 'Cancel') return;
          if (choice === 'Take over here') {
            const moved = await runWindowManage(
              { action: 'takeover', target: picked.id, ...(picked.runtime ? { runtime: picked.runtime } : {}) },
              globalBridgeOpts,
            );
            if (stale()) return;
            await approveTakenOver(moved);
            commandCtx.ui.notify(formatWindowManageResult(moved), 'info');
            return;
          }
          if (choice === 'Close window') {
            const closed = await runWindowManage(
              { action: 'stop', target: picked.id, ...(picked.runtime ? { runtime: picked.runtime } : {}) },
              globalBridgeOpts,
            );
            if (stale()) return;
            commandCtx.ui.notify(formatWindowManageResult(closed), 'info');
            return;
          }
          if (choice !== 'Wake window') return;
          const woke = await runWindowManage(
            { action: 'wake', target: picked.id, ...(picked.runtime ? { runtime: picked.runtime } : {}) },
            globalBridgeOpts,
          );
          if (stale()) return;
          commandCtx.ui.notify(
            formatWindowManageResult(woke, (peerId) => Boolean(owner?.isApproved(peerId)), {
              hasUI: true,
              holdReason: owner?.holdReason() ?? null,
              selfId: owner?.self ?? null,
            }),
            'info',
          );
          return;
        }
        if (!picked.managed && !canTakeOver) {
          commandCtx.ui.notify(`${picked.name || picked.id} is an external window not opened by pi-comms (cannot be stopped remotely).`, 'info');
          return;
        }
        const actions = [
          ...(canTakeOver ? ['Take over here'] : []),
          ...(picked.managed ? ['Close window'] : []),
          'Cancel',
        ];
        const choice = await commandCtx.ui.select(`${picked.name || picked.id} is running`, actions);
        if (!choice || choice === 'Cancel' || stale()) return;
        if (choice === 'Take over here') {
          const moved = await runWindowManage(
            { action: 'takeover', target: picked.id, ...(picked.runtime ? { runtime: picked.runtime } : {}) },
            globalBridgeOpts,
          );
          if (stale()) return;
          await approveTakenOver(moved);
          commandCtx.ui.notify(formatWindowManageResult(moved), 'info');
          return;
        }
        const closed = await runWindowManage(
          { action: 'stop', target: picked.id, ...(picked.runtime ? { runtime: picked.runtime } : {}) },
          globalBridgeOpts,
        );
        if (stale()) return;
        commandCtx.ui.notify(formatWindowManageResult(closed), 'info');
      } catch (error) {
        if (!stale()) commandCtx.ui.notify(String(error), 'error');
      }
      return;
    }
    if (action === 'pause' || action === 'resume') {
      if (action === 'pause') endAsks('paused');
      try {
        runtime.paused = action === 'pause'; status();
        commandCtx.ui.notify(`${runtime.paused ? 'Reception paused; arrivals remain buffered.' : 'Reception resumed.'} ${records?.info().state === 'volatile' ? 'This control is live-only until Pi saves the session. ' : ''}${HELP}`, 'info');
        if (!runtime.paused) pump();
      } catch (error) { commandCtx.ui.notify(`${String(error)}. Live control: ${runtime.paused ? 'paused' : 'receiving'}; save not confirmed.`, 'error'); status(); }
      return;
    }
    if (action === 'requests') {
      if (!commandCtx.hasUI) return commandCtx.ui.notify('Pending contact and admission decisions require a human confirmation UI; messages remain held.', 'warning');
      const current = runtime;
      observeSaved();
      const requests = contactRequests();
      const uncertain = current.uncertainIncoming();
      const choices = [
        ...requests.map(([peer, request]) => ({ kind: 'contact' as const, peer, label: `Contact · ${request.name} · ${request.subject} · ${peer}` })),
        ...uncertain.map(entry => ({ kind: 'uncertain' as const, id: entry.message.id, peer: entry.message.from,
          label: `Uncertain admission · ${name(entry.message.from)} · ${entry.message.subject} · ${entry.message.id}` })),
      ];
      if (!choices.length) return commandCtx.ui.notify('No contact or uncertain-admission decisions waiting.', 'info');
      try {
        const selected = choices.length === 1 ? choices[0].label :
          await commandCtx.ui.select('Pending communication decisions', choices.map(choice => choice.label));
        if (!selected || runtime !== current || stopped) return;
        const choice = choices.find(item => item.label === selected);
        if (!choice) return;
        if (choice.kind === 'contact') {
          const request = requests.find(([peer]) => peer === choice.peer);
          if (!request) return;
          const [peer, details] = request;
          await approveContact(peer, details.name, details.subject, details.text, 'receive', undefined, true);
          return;
        }
        const entry = current.entry(choice.id!);
        if (!entry || !current.uncertainIncoming().some(item => item.message.id === choice.id)) {
          return commandCtx.ui.notify('Native admission has since been reconciled. Inspect the message before acting.', 'info');
        }
        const deliver = 'Deliver again (may make the agent act twice)';
        const dismiss = 'Dismiss (stop pi-comms redelivery)';
        const actionChoice = await commandCtx.ui.select(`Uncertain admission from ${name(entry.message.from)} · ${entry.message.subject}`,
          [deliver, dismiss, 'Keep unresolved']);
        if (!actionChoice || actionChoice === 'Keep unresolved' || runtime !== current || stopped) return;
        const retry = actionChoice === deliver;
        if (retry && !current.isApproved(entry.message.from)) {
          // Reuse the existing human contact flow; resolving delivery is not
          // a backdoor around a prior refusal or expired approval.
          await approveContact(entry.message.from, name(entry.message.from), entry.message.subject,
            entry.message.text, 'receive', undefined, true);
        }
        let resolved = false;
        let persisted: 'saved' | 'volatile' | 'partial' | undefined;
        await withDialog(async signal => {
          if (runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
          observeSaved();
          if (!current.uncertainIncoming().some(item => item.message.id === choice.id)) {
            throw new Error('CONTEXT_LOST: native admission has changed; inspect again before deciding');
          }
          const consequence = retry
            ? 'Pi may have already received this message. Delivering it again with the SAME message ID and return handle may make the agent act twice. This is not an outgoing resend.'
            : 'pi-comms will stop offering this message. If Pi still has a previously queued steer, dismissal cannot withdraw it from Pi. The original record stays inspectable.';
          const confirmed = await commandCtx.ui.confirm(retry ? 'Deliver this message again?' : 'Dismiss uncertain message?',
            `${entry.message.subject} · ${entry.message.id}\n\n${consequence}\n\n${admissionDecisionStorageNotice(records?.info().state)}`, { signal });
          if (signal.aborted || runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
          if (!confirmed) return;
          // A queued steer could have reached native Pi while the human read
          // the warning. Reconcile again before changing the saved intake.
          observeSaved();
          const outcome = current.resolveUncertainFromOwner(choice.id!, retry ? 'retry' : 'dismiss');
          persisted = outcome.record.state;
          resolved = true;
        });
        if (!resolved || runtime !== current || stopped) return;
        status();
        const storageNote = persisted === 'saved'
          ? 'Choice saved in your Pi session.'
          : 'Choice is live-only until Pi saves this session; it may be lost on restart.';
        commandCtx.ui.notify((retry
          ? 'You approved another admission attempt. Original ID retained; duplicate action was possible. Normal Pause, user input and contact approval still govern delivery.'
          : 'Uncertain message dismissed from pi-comms intake. Its history remains inspectable. A pre-existing native Pi steer cannot be recalled.') + ' ' + storageNote, 'info');
        if (retry) pump();
      } catch (error) {
        commandCtx.ui.notify(`${String(error)}. No uncertain message was automatically replayed.`, 'warning');
        status();
      }
      return;
    }
    if (action === 'trust') {
      const current = runtime;
      const modeArg = (tokens[1] ?? '').toLowerCase();
      if (!modeArg || modeArg === 'status') {
        commandCtx.ui.notify(`Local trust default: ${current.defaultAllow ? 'local (all non-revoked local sessions allowed)' : 'pair (approve once per pair)'}.\nUse /comms trust local or /comms trust pair to change.`, 'info');
        return;
      }
      if (!['local', 'all', 'on', 'pair', 'off'].includes(modeArg)) {
        commandCtx.ui.notify('Usage: /comms trust local | pair', 'warning');
        return;
      }
      const nextDefault = modeArg === 'local' || modeArg === 'all' || modeArg === 'on';
      try {
        const res = await submitTrustDefault(nextDefault, current);
        current.setDefaultAllow(res.defaultAllow, res.revision);
        admitAsks();
        status();
        commandCtx.ui.notify(
          res.defaultAllow
            ? 'Local trust enabled: all non-revoked local sessions on this broker can talk without prompts. Explicit /comms revoke still hard-blocks.'
            : 'Per-pair mode enabled: explicit permanent approvals remain active; new pairs will ask once.',
          'info',
        );
      } catch (error) {
        commandCtx.ui.notify(String(error), 'error');
      }
      return;
    }
    if (action === 'approve' || action === 'revoke') {
      if (!commandCtx.hasUI) return commandCtx.ui.notify('Contact approval requires a human confirmation UI. No approval was recorded.', 'error');
      try {
        const rawRest = args.trim().replace(/^\S+\s*/, '').trim();
        const parseBatchArgs = (inputText: string): { targets: string[]; mesh: boolean; topic: string } => {
          const parts: string[] = [];
          let i = 0;
          while (i < inputText.length) {
            while (i < inputText.length && /\s/.test(inputText[i]!)) i++;
            if (i >= inputText.length) break;
            const ch = inputText[i]!;
            if (ch === '"' || ch === "'") {
              const q = ch; i++;
              let val = '';
              while (i < inputText.length && inputText[i] !== q) { val += inputText[i]; i++; }
              if (i < inputText.length) i++;
              parts.push(val);
            } else {
              const start = i;
              while (i < inputText.length && !/\s/.test(inputText[i]!)) i++;
              parts.push(inputText.slice(start, i));
            }
          }
          let mesh = false;
          const nonFlags: string[] = [];
          for (const tok of parts) {
            if (tok === '--mesh') { mesh = true; continue; }
            if (tok === '--remember' || tok === '--session') continue;
            nonFlags.push(tok);
          }
          if (nonFlags.length === 0) return { targets: [], mesh, topic: 'Approved' };
          const targetParts: string[] = [];
          let idx = 0;
          while (idx < nonFlags.length) {
            const tok = nonFlags[idx]!;
            if (tok === ',') { idx++; continue; }
            const endedWithComma = tok.endsWith(',');
            const split = tok.split(',').map((s) => s.trim()).filter(Boolean);
            targetParts.push(...split);
            idx++;
            if (!endedWithComma) {
              if (idx < nonFlags.length && nonFlags[idx]!.startsWith(',')) continue;
              break;
            }
          }
          const topic = nonFlags.slice(idx).join(' ').trim() || 'Approved';
          return { targets: targetParts, mesh, topic };
        };

        const parsed = parseBatchArgs(rawRest);
        // Cancel any in-flight first-contact dialog for explicitly targeted revoke UUIDs immediately (before acquiring dialogTail).
        if (action === 'revoke') {
          for (const t of parsed.targets) {
            if (UUID_RE.test(t)) cancelContact(t);
          }
        }

        const runApprovalAction = async (signal?: AbortSignal) => {
          const current = runtime!;
          const available: Awaited<ReturnType<typeof peers>>['items'] = [];
          let cursor: string | undefined;
          do { const page = await peers('all', cursor); available.push(...page.items); cursor = page.nextCursor ?? undefined; } while (cursor);
          const knownPeers = current.known().map(peer => ({ id: peer.id, name: name(peer.id) }));
          const directory = new Map<string, string>();
          for (const p of knownPeers) directory.set(p.id, p.name);
          for (const p of available) directory.set(p.id, p.name);

          const resolveTargetId = (query: string): string => {
            if (UUID_RE.test(query)) {
              if (query === current.self) throw new Error('INVALID_INPUT: cannot target own session');
              return query;
            }
            const lower = query.toLowerCase();
            const matches = [...directory.entries()].filter(([pid, pname]) => pid !== current.self && pname.toLowerCase() === lower);
            if (matches.length === 1) return matches[0]![0];
            if (matches.length > 1) {
              throw new Error(`AMBIGUOUS_PEER: multiple peers named "${query}" (${matches.map(([pid]) => pid.slice(0, 8)).join(', ')}); pass exact UUID.`);
            }
            throw new Error(`TARGET_UNAVAILABLE: no peer named "${query}". Use /comms status or exact UUID.`);
          };

          let resolvedIds: string[] = [];
          const revocablePeers = [...new Map([
            ...knownPeers.map((p) => [p.id, p] as const),
            ...available.filter((p) => current.isApproved(p.id)).map((p) => [p.id, { id: p.id, name: p.name }] as const),
          ]).values()];
          if (parsed.targets.length === 0) {
            const choices = action === 'revoke'
              ? revocablePeers
              : available.map((p) => ({ id: p.id, name: p.name }));
            const labels = choices.map(p => `${p.name} · ${p.id}`);
            const picked = (await commandCtx.ui.select(`${action === 'approve' ? 'Approve permanently' : 'Revoke'} colleague`, labels))?.split(' · ').at(-1);
            if (!picked) return;
            validate(Id, picked);
            resolvedIds = [picked];
          } else if (parsed.targets.length === 1 && parsed.targets[0]!.toLowerCase() === 'all') {
            resolvedIds = (
              action === 'revoke'
                ? revocablePeers.map((p) => p.id)
                : available.filter((p) => p.presence === 'online' && !current.isRevoked(p.id)).map((p) => p.id)
            ).filter((pid) => pid !== current.self);
            if (resolvedIds.length === 0) {
              const revokedCount = action === 'approve'
                ? available.filter((p) => p.presence === 'online' && current.isRevoked(p.id)).length
                : 0;
              commandCtx.ui.notify(
                action === 'revoke'
                  ? 'No approved peers to revoke.'
                  : revokedCount > 0
                    ? `No non-revoked online peers to approve (${revokedCount} explicitly revoked — target by name or UUID to re-approve).`
                    : 'No online peers found to approve.',
                'info',
              );
              return;
            }
          } else {
            resolvedIds = [...new Set(parsed.targets.map(resolveTargetId))];
          }

          if (action === 'revoke') {
            for (const rid of resolvedIds) cancelContact(rid);
            const statuses = await submitPairBatch(resolvedIds, 'none', '', current, signal, { explicit: true });
            for (const st of statuses) {
              current.syncPairStatus(st, directory.get(st.peer) ?? name(st.peer));
              void markWindowParentRevocation(current.self, st.peer, true, { defaultCwd: commandCtx.cwd || process.cwd() });
              endAsks('revoked', st.peer);
              declined.add(st.peer);
              prompted.add(st.peer);
            }
            status();
            commandCtx.ui.notify(
              resolvedIds.length === 1
                ? `Contact ended permanently for ${directory.get(resolvedIds[0]!) ?? resolvedIds[0]} (both directions).`
                : `Contact ended permanently for ${resolvedIds.length} peers (both directions).`,
              'info',
            );
            return;
          }

          const statuses = await submitPairBatch(resolvedIds, 'remembered', parsed.topic.slice(0, 300), current, signal, {
            explicit: true,
            mesh: parsed.mesh,
          });
          for (const st of statuses) {
            current.syncPairStatus(st, directory.get(st.peer) ?? name(st.peer));
            void markWindowParentRevocation(current.self, st.peer, false, { defaultCwd: commandCtx.cwd || process.cwd() });
            declined.delete(st.peer);
          }
          admitAsks();
          status();
          const labelList = resolvedIds.map((rid) => directory.get(rid) ?? rid.slice(0, 8)).join(', ');
          commandCtx.ui.notify(
            `Approved permanently (until revoked): ${labelList}${parsed.mesh && resolvedIds.length > 1 ? ' (mesh linked)' : ''}.`,
            'info',
          );
        };

        if (parsed.targets.length === 0) {
          await withDialog(signal => runApprovalAction(signal));
        } else {
          await runApprovalAction(lifetime.signal);
        }
      } catch (error) { commandCtx.ui.notify(String(error), 'error'); status(); }
      return;
    }
    if (action === 'inspect') {
      const current = runtime;
      if (id !== undefined) {
        try { validate(Id, id); }
        catch { commandCtx.ui.notify('That is not a valid message ID. Use an exact message ID, or /comms inspect with no ID to view waiting messages.', 'warning'); return; }
        if (!current.entry(id)) { commandCtx.ui.notify('That message is not available in this saved session. Older memory-only records cannot be reconstructed. /comms inspect with no ID shows waiting messages.', 'info'); return; }
      }
      observeSaved();
      if (id && current.isBrokerMailCandidate(id)) await refreshMailEvidence([id]);
      if (stopped || runtime !== current) return;
      try { await withDialog(signal => showInspection(commandCtx, cursor => id !== undefined ? current.inspect({ message: id }, 'human') : current.inspect({ queue: 'self', ...(cursor ? { cursor } : {}) }, 'human'), { self: current.self, name, approved: current.isApproved }, signal)); }
      catch (error) { commandCtx.ui.notify(String(error), 'info'); }
      return;
    }
    if (action !== 'status') {
      commandCtx.ui.notify(`Unknown /comms action "${tokens[0]}". Try: /comms windows | status | approve | revoke | pause | resume | requests | inspect`, 'warning');
      return;
    }
    const connectedInfo = client?.isConnected() ? client.brokerInfo : undefined;
    const brokerDetails = connectedInfo ? [
      connectedInfo.pid ? `pid ${connectedInfo.pid}` : '',
      connectedInfo.packageVersion ? `v${connectedInfo.packageVersion}` : '',
      connectedInfo.startedAt ? `started ${new Date(connectedInfo.startedAt).toISOString()}` : '',
    ].filter(Boolean).join(' · ') : '';
    commandCtx.ui.notify(`${HELP}\n${runtime.pendingCounts().waiting} waiting · ${runtime.pendingCounts().uncertain} uncertain · ${runtime.holdReason() ? 'recovery hold' : connectionError ?? hold() ?? 'ready'} · trust: ${runtime.defaultAllow ? 'local' : 'pair'}\n${runtime.known().map(p => `${name(p.id)} · ${p.id} · ${p.context} · remembered until revoked`).join('\n')}\n${RESET}\nRecord storage: ${records?.info().state ?? 'volatile'}${runtime.holdReason() ? ` · ${runtime.holdReason()}` : ''}\nBroker: ${JSON.stringify(getBrokerConnectTarget())}${brokerDetails ? ` (${brokerDetails})` : ''}${connectionErrorDetail ? `\n${connectionErrorDetail}` : ''}`, 'info');
  } });
  const result = (data: unknown, error?: { code: string; message: string; nextAction: string }) => {
    const body = { ok: !error, ...(error ? { error, ...(data ? { data } : {}) } : { data }), observedAt: new Date().toISOString() };
    return { content: [{ type: 'text' as const, text: error ? `${error.message}\n${error.nextAction}` : modelView(data, name) }], details: body, structuredContent: JSON.parse(JSON.stringify(body)), ...(error ? { isError: true } : {}) };
  };
  const run = async (work: () => Promise<unknown> | unknown, compact = false, guard?: () => void) => {
    try {
      guard?.(); if (!runtime) throw new Error('TARGET_UNAVAILABLE');
      const data = await work(); const output = result(data);
      if (compact) {
        const sent = data as ReturnType<Runtime['view']> & {
          orcaAutoWake?: { ok: boolean; orcaSessionId?: string; error?: string };
          offlineHint?: string;
        };
        const offlineHint = sent.offlineHint ?? '';
        output.content = [{ type: 'text', text: `${sent.delivery === 'queued' ? 'Queued at broker for exact offline peer' : sent.delivery === 'receiver_recorded' ? 'Receiver recorded' : 'Sent'} to ${name(sent.message.to)} · ${sent.message.subject}.${sent.message.workRef ? ` Work: ${sent.message.workRef}.` : ''}${sent.message.recipientLabel ? ` Recipient label (sender-supplied, not authority): ${sent.message.recipientLabel}.` : ''}${sent.message.handoverFrom ? ` Handover from exchange ${sent.message.handoverFrom} (link only, no authority transferred).` : ''}${sent.message.report ? ` Peer reports ${sent.message.report.state} on request ${sent.message.report.request} (not acceptance).` : ''} Replies may arrive later; sending does not prove reading or completion.${offlineHint}\nMessage: ${sent.message.id} · Exchange: ${sent.message.exchange}${sent.record.state === 'partial' ? `\n${sent.record.warning}` : sent.record.state === 'volatile' ? '\nCommunication record is live-only until Pi saves this session.' : ''}` }];
      }
      return output;
    } catch (error) {
      status(); const message = error instanceof Error ? error.message : String(error); const code = errorCode(error);
      return result(undefined, { code, message, nextAction: recovery[code] ?? 'Inspect current runtime status with /comms; do not infer delivery or retry an uncertain send.' });
    }
  };
  const renderResult = (value: { details?: unknown; content?: { type: string; text?: string }[] }, _options: unknown, theme: { fg: (color: string, text: string) => string }) => {
    const body = value.details as { ok?: boolean; data?: any; error?: { message: string; nextAction: string } };
    if (typeof body?.ok !== 'boolean') return new Text(value.content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n') || 'No textual communication result available.', 0, 0);
    const summary = body.data?.timeoutSeconds !== undefined
      ? body.data.items.map((item: AskItem & { response?: { message: { report?: { request: string; state: string } }; reportLinkage?: 'context-lost'; linkage?: 'context-lost' } }) => {
          const report = item.response?.message.report;
          const outcome = `${item.peer ? name(item.peer) : 'Request'} · ${item.subject ?? ''}${item.workRef ? ` · ${item.workRef}` : ''} · ${requestOutcomeLabel(item.outcome)}`;
          if (!report) return outcome;
          const differentRequest = report.request !== item.request ? ` (not this ask${item.request ? ` ${item.request}` : ''})` : '';
          const linkWarning = item.response?.reportLinkage ? ' · Reported request unavailable: link unverified' : '';
          const replyWarning = item.response?.linkage ? ' · Reply link unavailable' : '';
          return `${outcome} · Peer reports ${report.state} on request ${report.request}${differentRequest} (not requester acceptance)${linkWarning}${replyWarning}`;
        }).join('\n')
      : value.content?.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n').split('\n').slice(0, 3).join('\n');
    return new Text(body?.ok ? `${summary}${(_options as { expanded?: boolean }).expanded ? `\n${JSON.stringify(body.data, null, 2)}` : '\nCtrl+O expands evidence'}` : theme.fg('error', body?.error ? `${body.error.message}\n${body.error.nextAction}` : 'Communication failed'), 0, 0);
  };
  pi.registerTool({ name: 'comms_peers', label: 'Communication colleagues', description: 'Discover exact colleagues and requester-supplied labels for each collaboration. Reachability is separate from working/idle status; labels are not authority. Approved online peers first; discovery sends nothing. For examples load /skill:pi-comms.', parameters: PeersInput, outputSchema: Output,
    execute: async (_id, input) => run(() => { validate(PeersInput, input); return peers(input.view, input.cursor); }), renderResult });
  async function prepareSend(input: MessageInput, signal?: AbortSignal, item?: AskItem) {
    const current = runtime!; current.assertOperational(); validate(MessageInput, input);
    const resolved = input.to ? { ...input, to: await resolvePeer(input.to) } : input;
    const { to, source } = current.contactFor(resolved);
    if (item) { item.peer = to; item.subject = source?.subject ?? input.subject; item.workRef = source?.workRef ?? input.workRef; }
    if (!current.isApproved(to)) {
      await ensureConnection();
      // Remembered A-B works whichever endpoint sends first after restart.
      if (current.isApproved(to)) return resolved;
      const peer = (await client!.listSessions()).find(p => p.id === to);
      if (!peer || to === current.self) throw new Error('TARGET_UNAVAILABLE');
      if (!peer.durableMailboxV1)
        throw Error('PEER_OUTDATED: the colleague must update pi-comms before contact approval');
      await approveContact(to, peer.name ?? to, source?.subject ?? input.subject!, input.text, 'send', signal);
    }
    if (signal?.aborted || runtime !== current) throw new Error('CONTACT_CANCELLED');
    return resolved;
  }
  async function maybeAutoWakeOrcaForAsk(targetId: string, current: Runtime, maxWaitMs: number, abort: AbortSignal) {
    if (abort.aborted || stopped || runtime !== current || !current.isApproved(targetId) || !client?.isConnected()) return;
    const live = await client.listSessions().catch(() => [] as SessionInfo[]);
    if (live.some(s => s.id === targetId)) return;
    const stateDir = join(getIntercomDirPath(getAgentDirPath()), 'agy-state');
    const hostInfo = readPeerHostInfo(stateDir, targetId);
    if (hostInfo.host !== 'orca' || !hostInfo.wakeable) return;
    const wakeRes = await wakeOrcaPeerById(stateDir, targetId).catch(() => ({ ok: false }));
    if (!wakeRes.ok) return;
    const deadline = Date.now() + Math.max(2000, Math.min(15_000, maxWaitMs));
    while (Date.now() < deadline && !abort.aborted && !stopped && runtime === current && client?.isConnected()) {
      const sessions = await client.listSessions().catch(() => [] as SessionInfo[]);
      if (sessions.some(s => s.id === targetId)) return;
      await new Promise(r => setTimeout(r, 500));
    }
  }
  async function sendApproved(input: MessageInput, signal?: AbortSignal) {
    const current = runtime!;
    const sent = await current.send(await prepareSend(input, signal));
    if (sent.state !== 'accepted') throw new Error(`${sent.code ?? (sent.state === 'unknown' ? 'OUTCOME_UNKNOWN' : 'TARGET_UNAVAILABLE')}: message ${sent.message.id}; inspect outbox for evidence`);
    if (sent.delivery === 'queued') {
      const stateDir = join(getIntercomDirPath(getAgentDirPath()), 'agy-state');
      const hostInfo = readPeerHostInfo(stateDir, sent.message.to);
      if (hostInfo.host === 'orca' && hostInfo.wakeable) {
        const wakeRes = await wakeOrcaPeerById(stateDir, sent.message.to).catch(err => ({
          ok: false,
          status: 'failed' as const,
          error: err instanceof Error ? err.message : String(err),
        }));
        const offlineHint = wakeRes.ok
          ? ' (Orca wake requested for offline Orca chat — if the tab reconnects, queued mail delivers automatically; do not call wake or spawn a duplicate.)'
          : ` (Peer is an Orca chat currently offline: ${wakeRes.error ?? 'Orca wake unavailable'}. Queued at broker; do not spawn a Terminal window.)`;
        return { ...sent, orcaAutoWake: wakeRes, offlineHint };
      }
      const offlineHint =
        hostInfo.host === 'orca'
          ? ' (Peer is a disconnected Orca chat; queued at broker and skipped auto-wake. Do not spawn a Terminal window.)'
          : hostInfo.wakeable
            ? ` (Saved offline CLI window — call comms_windows({ action: "wake", target: "${sent.message.to}" }) if you need a live reply now.)`
            : ' (Peer is currently offline; queued at broker and will deliver when it reconnects.)';
      return { ...sent, offlineHint };
    }
    return sent;
  }
  const guidance = 'Send only necessary requests, questions, findings, corrections or material updates. Skip acknowledgement-only exchanges; stop when the request is satisfied.';
  pi.registerTool({ name: 'comms_message', label: 'Peer message', description: 'Send {to,subject,text,workRef?,recipientLabel?,handoverFrom?,structured?}. For explicit handover, supply earlier exchange ID in handoverFrom on a new request and author the brief; no automatic context or approval transfer. Reply {respondTo,text,structured?,report?}; report:{request:originalMessageId,state:progress|needs-input|blocked|complete} is a peer claim, not work acceptance. Reply inherits workRef; omit to/subject/workRef/recipientLabel. Exact identity and current owner approval still apply after recovery. Unknown send: inspect before retry.', promptGuidelines: [guidance], parameters: MessageInput, outputSchema: Output,
    execute: async (_id, input, signal) => run(() => sendApproved(input, signal), true), renderResult });
  async function preApproveAskBatch(requests: MessageInput[], signal: AbortSignal) {
    const current = runtime, context = ctx;
    if (!current || !context?.hasUI || stopped || signal.aborted || requests.length < 2) return;
    current.assertOperational();
    try { await ensureConnection(); } catch { return; }
    if (stopped || signal.aborted || runtime !== current || !client?.isConnected()) return;
    const liveSessions = await client.listSessions().catch(() => [] as SessionInfo[]);
    if (stopped || signal.aborted || runtime !== current) return;
    const unapproved = new Map<string, { id: string; label: string; work: string }>();
    for (const req of requests) {
      if (!req.to) continue;
      let targetId: string | undefined;
      if (UUID_RE.test(req.to)) {
        targetId = req.to;
      } else {
        const exact = liveSessions.filter(p => p.id !== current.self && p.name === req.to);
        if (exact.length === 1) targetId = exact[0]!.id;
      }
      if (!targetId || targetId === current.self || current.isApproved(targetId) || declined.has(targetId) || unapproved.has(targetId)) continue;
      const peer = liveSessions.find(p => p.id === targetId);
      if (!peer || !peer.durableMailboxV1) continue;
      peerNames.set(peer.id, peer.name ?? peer.id);
      unapproved.set(peer.id, { id: peer.id, label: peer.name ?? peer.id, work: (req.subject ?? 'Approved').trim() || 'Approved' });
    }
    if (unapproved.size < 2) return;
    await withDialog(async abort => {
      if (runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
      const remaining = [...unapproved.values()].filter(p => !current.isApproved(p.id) && !declined.has(p.id));
      if (remaining.length < 2) return;
      const allowAll = `Allow all ${remaining.length} & remember`;
      const allowLocal = 'Allow all local sessions (local trust)';
      const oneByOne = 'Choose one by one';
      const declineAll = 'Decline all';
      const listLines = remaining.map(p => `- ${p.label} (${p.id.slice(0, 8)}…) · ${p.work}`).join('\n');
      const title = `Allow permanent contact with ${remaining.length} colleagues?\n\n${listLines}\n\nApproving once lasts permanently until revoked.`;
      const choice = await context.ui.select(title, [allowAll, allowLocal, oneByOne, declineAll], { signal: abort });
      if (abort.aborted || runtime !== current || stopped) throw new Error('CONTACT_CANCELLED');
      if (choice === oneByOne) return;
      if (choice === allowLocal) {
        const res = await submitTrustDefault(true, current, signal);
        current.setDefaultAllow(res.defaultAllow, res.revision);
        for (const p of remaining) declined.delete(p.id);
        context.ui.notify('Local trust enabled: all non-revoked local sessions on this broker can talk without prompts.', 'info');
        return;
      }
      if (choice === allowAll) {
        const topic = remaining.map(p => p.work).filter(Boolean).slice(0, 3).join('; ').slice(0, 300) || 'Approved';
        const statuses = await submitPairBatch(remaining.map(p => p.id), 'remembered', topic, current, signal, { explicit: true });
        for (const st of statuses) {
          current.syncPairStatus(st, name(st.peer));
          declined.delete(st.peer);
        }
        context.ui.notify(`Approved permanently (until revoked): ${remaining.map(p => p.label).join(', ')}.`, 'info');
        return;
      }
      for (const p of remaining) declined.add(p.id);
    }, signal);
  }
  pi.registerTool({ name: 'comms_ask', label: 'Ask colleagues', description: 'Ask 1–30 existing peers: {requests:[{to,subject,text,workRef?,recipientLabel?,handoverFrom?},...],timeoutSeconds?}. Optional workRef groups each exchange; labels describe recipients, not authority. Returns the first linked reply (possibly clarification) or local ending, not work completion. Wait starts after acceptance; late replies remain possible. Restart ends the wait, not the request. Never automatically resend.', promptGuidelines: [guidance], parameters: AskInput, outputSchema: Output,
    execute: async (call, input, signal) => run(async () => {
      validate(AskInput, input);
      const current = runtime!, pending = asks!;
      const seconds = input.timeoutSeconds ?? 60;
      const items: AskItem[] = input.requests.map(() => ({})); pending.open(call, items);
      const stop = new AbortController(); askStops.set(call, stop);
      const abort = signal ? AbortSignal.any([signal, stop.signal, lifetime.signal]) : AbortSignal.any([stop.signal, lifetime.signal]);
      const interrupted = () => pending.end(pending.ended(call) ?? 'interrupted', call);
      abort.addEventListener('abort', interrupted, { once: true }); if (abort.aborted) interrupted();
      try {
        try { await preApproveAskBatch(input.requests, abort); } catch { /* Fall through to per-item handling on cancellation/error. */ }
        await Promise.all(input.requests.map(async (input, index) => {
          const item = items[index];
          try {
            const resolved = await prepareSend(input, abort, item);
            if (pending.ended(call)) { item.outcome = pending.ended(call); return; }
            if (current.paused) { item.outcome = 'paused'; return; }
            const wakeTargetId = item.peer ?? ('to' in resolved ? resolved.to : undefined);
            if (wakeTargetId && UUID_RE.test(wakeTargetId)) {
              await maybeAutoWakeOrcaForAsk(wakeTargetId, current, Math.round((seconds * 1000) / 2), abort);
              if (runtime !== current || abort.aborted) throw new Error('CONTACT_CANCELLED');
              if (pending.ended(call)) { item.outcome = pending.ended(call); return; }
            }
            let waiting: Promise<void> | undefined;
            const sending = current.send(resolved, entry => { waiting = pending.register(call, item, entry, seconds); }, 'live_only');
            const dispatched = sending.then(sent => { pending.sent(sent.message.id, sent.state, sent.code); if (runtime === current) admitAsks(); });
            if (waiting) { void dispatched.catch(() => pending.end('unknown', call)); await waiting; } else await dispatched;
          } catch (error) { item.outcome = pending.ended(call) ?? 'not-sent'; item.code = errorCode(error); }
        }));
        return pending.project(call, seconds);
      } finally { abort.removeEventListener('abort', interrupted); if (askStops.get(call) === stop) askStops.delete(call); }
    }), renderResult });
  const admissionFailure = (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    const code = errorCode(error, 'PERSISTENCE_FAILED');
    status();
    return result(undefined, { code, message, nextAction: recovery[code] ?? recovery.PERSISTENCE_FAILED });
  };
  pi.on('tool_result', (event, context) => {
    if (event.toolName !== 'comms_ask' || !asks?.has(event.toolCallId)) return;
    if (context.signal?.aborted || approvalDialog) asks.end('interrupted', event.toolCallId);
    admitAsks();
    try {
      if (event.parentToolCallId) asks.present(event.toolCallId, NESTED_HANDOFF);
      return result(asks.project(event.toolCallId, Number(event.input.timeoutSeconds ?? 60)));
    } catch (error) { return admissionFailure(error); }
  });
  pi.on('context', (event, context) => {
    // A queued steer becomes real only after the host appends its native
    // message. Reconcile before the model uses this context.
    observeSaved();
    if (!asks) return;
    if (context.signal?.aborted || approvalDialog) endAsks('interrupted');
    admitAsks();
    return { messages: event.messages.map(message => {
      if (message.role !== 'toolResult' || message.toolName !== 'comms_ask') return message;
      const data = (message.details as { data?: { timeoutSeconds?: number } })?.data;
      if (!asks!.has(message.toolCallId)) {
        const restored = asks!.restoredProjection(data);
        if (restored === undefined) return message;
        const output = result(restored);
        return { ...message, content: output.content, details: output.structuredContent };
      }
      try {
        asks!.present(message.toolCallId);
        const output = result(asks!.project(message.toolCallId, data?.timeoutSeconds ?? 60));
        return { ...message, content: output.content, details: output.structuredContent };
      } catch (error) {
        const output = admissionFailure(error);
        return { ...message, content: output.content, details: output.structuredContent };
      }
    }) };
  });
  async function refreshMailEvidence(ids: string[]) {
    const owner = runtime, transport = client;
    if (!owner || !transport?.isConnected() || !transport.supportsFeature(DURABLE_MAILBOX_FEATURE)) return;
    for (let i = 0; i < ids.length; i += 30) {
      try {
        const evidence = await transport.mailboxEvidence(ids.slice(i, i + 30));
        if (stopped || runtime !== owner || client !== transport) return;
        owner.updateBrokerEvidence(evidence);
      } catch { /* No new broker evidence; saved sender observations remain. */ }
    }
  }
  async function inspectCommunication(input: InspectInput, guard: () => void = () => {}) {
    guard(); validate(InspectInput, input);
    const owner = runtime; if (!owner || stopped) throw new Error('CONTEXT_LOST');
    const resolved = input.peer ? { ...input, peer: await resolvePeer(input.peer) } : input;
    guard(); if (stopped || runtime !== owner) throw new Error('CONTEXT_LOST');
    observeSaved();
    const projected = owner.inspect(resolved);
    const ids = new Set<string>();
    if (input.requests) for (const id of input.requests) if (owner.isBrokerMailCandidate(id)) ids.add(id);
    const visit = (value: any, depth = 0) => {
      if (!value || typeof value !== 'object' || depth > 5) return;
      if (typeof value.message?.id === 'string' && owner.isBrokerMailCandidate(value.message.id)) ids.add(value.message.id);
      if (Array.isArray(value)) for (const item of value) visit(item, depth + 1);
      else if (depth < 5) for (const [key, item] of Object.entries(value)) if (key !== 'message' && key !== 'text' && key !== 'structured') visit(item, depth + 1);
    };
    visit(projected);
    await refreshMailEvidence([...ids].slice(0, 30));
    guard();
    if (stopped || runtime !== owner) throw Error('CONTEXT_LOST: inspection belongs to an earlier Pi session');
    return { ...owner.inspect(resolved), localTransport: { hold: hold(), connectivity: client?.isConnected() ? 'online' : 'offline' }, recovery: records?.info() };
  }
  pi.registerTool({ name: 'comms_inspect', label: 'Inspect communication', description: 'Inspect without consuming: {} overview; {requests:[messageId,...]} reply progress and current peer report; {workRef:"TICKET"}, {peer}, {exchange}, {message}, {queue:"self"}, {outbox:"self"}. One selector. Saved authorized history remains readable after approval expires; previously withheld content stays hidden. Historical access is not current contact permission. Peer reports are claims, not acceptance.', parameters: InspectInput, outputSchema: Output,
    execute: async (_id, input) => run(() => inspectCommunication(input)), renderResult });
  const windowGuidance =
    'Use comms_windows({action:"spawn"|"list"|"wake"|"stop"|"takeover"|"cleanup", runtime?:"pi"|"agy", scope?:"mine"|"all", ...}) to manage visible Pi and Antigravity windows. Spawn auto-approves the new peer and links siblings; wake accepts a single target or targets[] and auto-approves woken non-revoked peers; list silently prunes dead launch debris; takeover, takeover_orphans, and prune_only run directly without confirmation; only closing live orphaned windows (cleanup close_orphans or stop orphans:true) asks human confirmation. An async comms_message returning delivery:"queued" is already stored by the broker — wake optionally, do not resend.';

  async function executeWindowManage(
    input: WindowManageInput,
    signal?: AbortSignal,
  ) {
    try {
      const owner = runtime;
      const combinedSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const agentBridgeOpts = {
        defaultCwd: ctx?.cwd || process.cwd(),
        signal: combinedSignal,
        callerId: owner?.self ?? undefined,
        callerName: pi.getSessionName() ?? undefined,
        authority: 'agent' as const,
      };

      // Only killing live orphaned OS windows asks human confirmation; routine takeover/prune/wake run directly.
      const requiresApproval =
        (input.action === 'cleanup' && input.mode === 'close_orphans') ||
        (input.action === 'stop' && input.orphans === true);
      if (requiresApproval) {
        if (!ctx?.hasUI) {
          throw new Error(
            'APPROVAL_REQUIRED: Human confirmation UI is required to close orphaned windows.',
          );
        }
        const scan = await runWindowManage({ action: 'cleanup', mode: 'scan', ...(input.runtime ? { runtime: input.runtime } : {}) }, agentBridgeOpts);
        if (stopped || (owner && runtime !== owner) || combinedSignal.aborted) {
          throw new Error('CONTACT_CANCELLED');
        }
        const summary = formatWindowManageResult(scan);
        const promptTitle = `${summary}\n\nClose leftover windows & clear dead records?`;
        const approveLabel = 'Close leftovers & tidy up';
        const confirmed = await withDialog(async (dialogSignal) => {
          const choice = await ctx!.ui.select(promptTitle, ['Cancel', approveLabel], { signal: dialogSignal });
          return choice === approveLabel;
        });
        if (stopped || (owner && runtime !== owner) || combinedSignal.aborted || !confirmed) {
          throw new Error('CONTACT_CANCELLED: User cancelled the window operation.');
        }
      }

      const data = await runWindowManage(input, agentBridgeOpts);
      if (stopped || (owner && runtime !== owner)) {
        throw new Error('CONTACT_CANCELLED');
      }
      const peer =
        data.peer && typeof data.peer === 'object' && !Array.isArray(data.peer)
          ? (data.peer as { id?: unknown; name?: unknown; runtime?: unknown })
          : undefined;
      const peerId = typeof peer?.id === 'string' ? peer.id : undefined;
      const peerName = typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim() : undefined;
      const peerRuntimeLabel = peer?.runtime === 'agy' || data.runtime === 'agy' ? 'Antigravity' : 'Pi';
      if (peerId && peerName && peerName !== peerId) {
        peerNames.set(peerId, peerName);
      }
      if (
        (data.action === 'taken_over' || (data.action === 'cleanup' && data.mode === 'takeover_orphans')) &&
        owner &&
        !stopped &&
        runtime === owner &&
        Array.isArray(data.takenOver)
      ) {
        const holdReason = owner.holdReason();
        const updatedItems: Array<Record<string, unknown>> = [];
        for (const rawItem of data.takenOver as Array<Record<string, unknown>>) {
          const item = { ...rawItem };
          const tid = typeof item.id === 'string' ? item.id : '';
          const tname = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
          if (item.autoApproveEligible === true && tid && UUID_RE.test(tid) && tid !== owner.self && !holdReason) {
            if (owner.approval(tid)?.remembered) {
              item.autoApproved = true;
            } else {
              try {
                const pairState = await submitPairDecision(
                  tid,
                  'remembered',
                  'Auto-approved via ownership takeover',
                  owner,
                  combinedSignal,
                  false,
                );
                if (stopped || combinedSignal.aborted || runtime !== owner) {
                  throw new Error('CONTACT_CANCELLED');
                }
                owner.syncPairStatus(pairState, tname ?? name(tid));
                declined.delete(tid);
                item.autoApproved = owner.isApproved(tid);
              } catch (approveErr) {
                if (
                  approveErr instanceof Error &&
                  (approveErr.message === 'CONTACT_CANCELLED' || approveErr.message === 'CONTEXT_LOST')
                ) {
                  throw approveErr;
                }
                item.autoApproved = false;
              }
            }
          }
          updatedItems.push(item);
        }
        data.takenOver = updatedItems;
        admitAsks();
        status();
      }
      if (
        (data.action === 'spawned' || (data.action === 'woken' && data.autoApproveOnWake === true)) &&
        owner &&
        !stopped &&
        runtime === owner &&
        peerId &&
        UUID_RE.test(peerId) &&
        peerId !== owner.self &&
        !owner.approval(peerId)?.remembered
      ) {
        const holdReason = owner.holdReason();
        if (holdReason) {
          data.autoApproved = false;
          data.autoApproveError = `RECOVERY_BLOCKED: ${holdReason}`;
        } else {
          try {
            const siblingIds = Array.isArray(data.siblingIds)
              ? (data.siblingIds as unknown[]).filter((s): s is string => typeof s === 'string' && UUID_RE.test(s) && s !== peerId && s !== owner.self)
              : [];
            let pairState: PairStatus | undefined;
            if (data.action === 'spawned' && siblingIds.length > 0) {
              const statuses = await submitPairBatch(
                [peerId, ...siblingIds],
                'remembered',
                `Auto-approved spawned ${peerRuntimeLabel} crew member`,
                owner,
                combinedSignal,
                { explicit: false, mesh: true, meshAnchorId: peerId },
              );
              pairState = statuses.find((s) => s.peer === peerId);
            } else {
              pairState = await submitPairDecision(
                peerId,
                'remembered',
                data.action === 'woken'
                  ? `Auto-approved woken ${peerRuntimeLabel} peer`
                  : `Auto-approved spawned ${peerRuntimeLabel} peer`,
                owner,
                combinedSignal,
                false,
              );
            }
            if (stopped || combinedSignal.aborted || runtime !== owner) {
              throw new Error('CONTACT_CANCELLED');
            }
            if (pairState) {
              try {
                owner.syncPairStatus(pairState, peerName ?? name(peerId));
              } catch (syncErr) {
                quarantineHeldConnection(owner);
                status();
                throw syncErr;
              }
            }
            declined.delete(peerId);
            admitAsks();
            status();
            const approvedNow = owner.isApproved(peerId);
            if (ctx?.hasUI && approvedNow) {
              ctx.ui.notify(`Auto-approved ${data.action === 'woken' ? 'woken' : 'spawned'} peer ${peerName ?? peerId} (permanent).`, 'info');
            }
            data.autoApproved = approvedNow;
          } catch (approveErr) {
            if (
              approveErr instanceof Error &&
              (approveErr.message === 'CONTACT_CANCELLED' || approveErr.message === 'CONTEXT_LOST')
            ) {
              throw approveErr;
            }
            data.autoApproved = false;
            data.autoApproveError = approveErr instanceof Error ? approveErr.message : String(approveErr);
          }
        }
      }
      if (
        data.action === 'woken_batch' &&
        owner &&
        !stopped &&
        runtime === owner &&
        Array.isArray(data.woken)
      ) {
        const holdReason = owner.holdReason();
        const updatedWoken: Array<Record<string, unknown>> = [];
        for (const rawItem of data.woken as Array<Record<string, unknown>>) {
          const item = { ...rawItem };
          const wPeer =
            item.peer && typeof item.peer === 'object' && !Array.isArray(item.peer)
              ? (item.peer as { id?: unknown; name?: unknown; runtime?: unknown })
              : undefined;
          const wid = typeof wPeer?.id === 'string' ? wPeer.id : undefined;
          const wname = typeof wPeer?.name === 'string' && wPeer.name.trim() ? wPeer.name.trim() : undefined;
          const wruntimeLabel = wPeer?.runtime === 'agy' || item.runtime === 'agy' ? 'Antigravity' : 'Pi';
          if (wid && wname && wname !== wid) {
            peerNames.set(wid, wname);
          }
          if (item.action === 'woken' && item.autoApproveOnWake === true && wid && UUID_RE.test(wid) && wid !== owner.self) {
            if (owner.approval(wid)?.remembered) {
              item.autoApproved = true;
            } else if (holdReason) {
              item.autoApproved = false;
              item.autoApproveError = `RECOVERY_BLOCKED: ${holdReason}`;
            } else {
              try {
                const pairState = await submitPairDecision(
                  wid,
                  'remembered',
                  `Auto-approved woken ${wruntimeLabel} peer`,
                  owner,
                  combinedSignal,
                  false,
                );
                if (stopped || combinedSignal.aborted || runtime !== owner) {
                  throw new Error('CONTACT_CANCELLED');
                }
                owner.syncPairStatus(pairState, wname ?? name(wid));
                declined.delete(wid);
                item.autoApproved = owner.isApproved(wid);
              } catch (approveErr) {
                if (
                  approveErr instanceof Error &&
                  (approveErr.message === 'CONTACT_CANCELLED' || approveErr.message === 'CONTEXT_LOST')
                ) {
                  throw approveErr;
                }
                item.autoApproved = false;
                item.autoApproveError = approveErr instanceof Error ? approveErr.message : String(approveErr);
              }
            }
          }
          updatedWoken.push(item);
        }
        data.woken = updatedWoken;
        admitAsks();
        status();
      }
      const formattedText = formatWindowManageResult(data, (id) => Boolean(owner?.isApproved(id)), {
        hasUI: Boolean(ctx?.hasUI),
        holdReason: owner?.holdReason() ?? null,
        selfId: owner?.self ?? null,
      });
      const output =
        data.ok === false
          ? result(data, {
              code: 'WAKE_PARTIAL_FAILURE',
              message: formattedText,
              nextAction: 'Inspect failed target(s) above and retry comms_windows({ action: "wake", ... }).',
            })
          : result(data);
      output.content = [{ type: 'text', text: formattedText }];
      return output;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCode(error);
      return result(undefined, {
        code,
        message,
        nextAction:
          recovery[code] ??
          'Check comms_windows({ action: "list" }) or inspect Pi/Antigravity CLI status.',
      });
    }
  }

  pi.registerTool({
    name: 'comms_windows',
    label: 'Visible peer windows (Pi & Antigravity)',
    description:
      'Open, list, wake, close, take over, or clean up visible Pi and Antigravity windows: {action:"spawn"|"list"|"wake"|"stop"|"takeover"|"cleanup", runtime?:"pi"|"agy", scope?:"mine"|"all", name?, target?, targets?, fromOwner?, mode?:"scan"|"close_orphans"|"takeover_orphans"|"prune_only", all?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds?}. Routine actions stay strictly inside your own lineage; takeover and mutating cleanup require a native human final-approval prompt.',
    promptGuidelines: [windowGuidance],
    parameters: WindowManageInput,
    outputSchema: Output,
    execute: async (_id, input, signal) => executeWindowManage(input, signal),
    renderResult,
  });
}
