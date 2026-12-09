import { randomUUID } from 'node:crypto';
import { Asks, type AskItem } from '../ask.ts';
import { messageContextLines, peerActivity } from '../communication-view.ts';
import { modelView } from '../model-view.ts';
import { ASK_ADMISSION, Runtime, type Entry } from '../runtime.ts';
import {
  AskInput,
  EnvelopeSchema,
  Id,
  InspectInput,
  MAX_ENVELOPE_BYTES,
  MessageInput,
  PeersInput,
  checkSize,
  validate,
  type Envelope,
  type InspectInput as InspectInputType,
  type MessageInput as MessageInputType,
} from '../schema.ts';
import { IntercomClient } from '../transport/broker/client.ts';
import { INTERCOM_PACKAGE_VERSION, readBrokerArtifactVersion } from '../transport/broker/runtime-claim.ts';
import { sendExactSession } from '../transport/send.ts';
import { connect } from '../transport/start.ts';
import {
  DURABLE_MAILBOX_FEATURE,
  PAIR_APPROVAL_FEATURE,
  type BrokerMailEvidence,
  type Message as WireMessage,
  type PairStatus,
  type SessionInfo,
  type SessionRegistration,
} from '../transport/types.ts';
import {
  getConversationMetadata,
  injectAgentMessage,
  waitUntilConversationIdle,
  type ConversationMetadata,
  type LiveCreds,
} from './ls.ts';
import { resolveAgyBin, resolveAgyStateDir, resolveBrokerEntryUrl } from './paths.ts';
import { AgySessionStore, PeerRegistry, assertConversationId } from './store.ts';

export type HookNotification = {
  hookEventName: string;
  conversationId?: string | null;
  cwd?: string | null;
  terminationReason?: string | null;
};

export interface AdapterOptions {
  stateDir?: string;
  brokerUrl?: URL;
  agyBin?: string;
  cwd?: string;
  bootstrapCommandProvider?: () => string | null;
  getConvMeta?: (creds: LiveCreds) => Promise<ConversationMetadata | null>;
  waitUntilIdle?: (creds: LiveCreds, shouldAbort: () => boolean, maxWaitMs?: number) => Promise<boolean>;
  injectMessage?: (creds: LiveCreds, title: string, content: string, agyBin: string) => Promise<unknown>;
  onStateChange?: (status: AdapterStatus) => void;
}

export interface AdapterStatus {
  conversationId: string | null;
  name: string | null;
  enabled: boolean;
  connected: boolean;
  hasLiveCreds: boolean;
  busy: boolean;
  paused: boolean;
  holdReason: string | null;
  fencedConversations: string[];
  approvedPeers: string[];
  pendingWaiting: number;
  pendingUncertain: number;
  bootstrapCommand: string | null;
}

export interface ToolResultEnvelope {
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string; nextAction: string };
  observedAt: string;
  text: string;
}

function errorCode(error: unknown, fallback = 'TARGET_UNAVAILABLE'): string {
  const raw = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z0-9_]+)(?::|$)/.exec(raw.trim());
  if (match) return match[1];
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : fallback;
}

function nextActionFor(code: string, convId: string | null): string {
  switch (code) {
    case 'CONTACT_NOT_APPROVED':
    case 'E_PAIR_NOT_APPROVED':
      return `Open the target Pi session and run: /comms approve ${convId ?? '<this-session-id>'} (choose Allow & remember), then retry.`;
    case 'E_CONVERSATION_FENCED':
      return 'This return handle belongs to an earlier cleared conversation; do not reuse old handles.';
    case 'BROKER_OUTDATED':
    case 'PEER_OUTDATED':
      return 'Restart pi-comms sessions so all participants run matching versions.';
    case 'TARGET_UNAVAILABLE':
      return 'Ensure the colleague is connected to the same pi-comms broker directory or use its exact session ID.';
    case 'RECOVERY_BLOCKED':
      return 'Inspect the local pi-comms Antigravity store for corruption before resuming communication.';
    default:
      return 'Inspect communication status via comms_inspect before retrying.';
  }
}

export class AgyCommsAdapter {
  readonly stateDir: string;
  readonly registry: PeerRegistry;
  private readonly brokerUrl: URL;
  private readonly agyBin: string;
  private defaultCwd: string;
  private readonly bootstrapCommandProvider?: () => string | null;
  private readonly getConvMeta: (creds: LiveCreds) => Promise<ConversationMetadata | null>;
  private readonly waitUntilIdleFn: (creds: LiveCreds, shouldAbort: () => boolean, maxWaitMs?: number) => Promise<boolean>;
  private readonly injectFn: (creds: LiveCreds, title: string, content: string, agyBin: string) => Promise<unknown>;
  private readonly onStateChange?: (status: AdapterStatus) => void;

  private boundConvId: string | null = null;
  private fencedConvIds = new Set<string>();
  private fencedHandles = new Map<string, string>();
  private liveCreds: LiveCreds | null = null;
  private currentName: string | null = null;
  private lastSeenLsTitle: string | null = null;
  private busy = false;
  private stopped = false;

  private runtime: Runtime | null = null;
  private asks: Asks | null = null;
  private store: AgySessionStore | null = null;
  private client: IntercomClient | null = null;
  private connecting: Promise<void> | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private titleTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private reconnectDelayMs = 1000;
  private lastPresenceAt = 0;

  private readonly runtimeIdByConv = new Map<string, string>();
  private readonly peerNames = new Map<string, string>();

  constructor(options: AdapterOptions = {}) {
    this.stateDir = options.stateDir ?? resolveAgyStateDir();
    this.registry = new PeerRegistry(this.stateDir);
    this.brokerUrl = options.brokerUrl ?? resolveBrokerEntryUrl();
    this.agyBin = options.agyBin ?? resolveAgyBin();
    this.defaultCwd = options.cwd ?? process.cwd();
    this.bootstrapCommandProvider = options.bootstrapCommandProvider;
    this.getConvMeta = options.getConvMeta ?? getConversationMetadata;
    this.waitUntilIdleFn = options.waitUntilIdle ?? waitUntilConversationIdle;
    this.injectFn = options.injectMessage ?? injectAgentMessage;
    this.onStateChange = options.onStateChange;
  }

  getStatus(): AdapterStatus {
    const convId = this.boundConvId;
    const enabled = convId ? this.registry.isEnabled(convId) : false;
    const counts = this.runtime?.pendingCounts() ?? { waiting: 0, uncertain: 0 };
    return {
      conversationId: convId,
      name: this.currentName ?? (convId ? this.registry.get(convId)?.name ?? null : null),
      enabled,
      connected: Boolean(this.client?.isConnected() && convId && this.client.sessionId === convId),
      hasLiveCreds: Boolean(this.liveCreds && convId && this.liveCreds.conversationId === convId),
      busy: this.busy,
      paused: Boolean(this.runtime?.paused),
      holdReason: this.runtime?.holdReason() ?? null,
      fencedConversations: [...this.fencedConvIds],
      approvedPeers: this.runtime?.known().map((p) => p.id) ?? [],
      pendingWaiting: counts.waiting,
      pendingUncertain: counts.uncertain,
      bootstrapCommand: this.bootstrapCommandProvider?.() ?? null,
    };
  }

  private emitState() {
    this.onStateChange?.(this.getStatus());
  }

  private getRuntimeId(convId: string): string {
    let rid = this.runtimeIdByConv.get(convId);
    if (!rid) {
      rid = randomUUID();
      this.runtimeIdByConv.set(convId, rid);
    }
    return rid;
  }

  private displayName(id: string): string {
    if (id === this.boundConvId) {
      return this.currentName ?? id;
    }
    return this.peerNames.get(id) ?? this.runtime?.approval(id)?.name ?? id;
  }

  async handleHookEvent(ev: HookNotification): Promise<void> {
    if (this.stopped) return;
    const name = ev.hookEventName || 'unknown';
    const rawConvId = ev.conversationId?.trim() || '';
    let convId: string | null = null;
    if (rawConvId) {
      try {
        convId = assertConversationId(rawConvId);
      } catch {
        convId = null;
      }
    }
    if (this.boundConvId !== null && convId && convId !== this.boundConvId) {
      if (name === 'SessionStart') {
        if (ev.cwd?.trim()) {
          this.defaultCwd = ev.cwd.trim();
        }
        await this.fenceAndSwitch(this.boundConvId, convId);
      }
      return;
    }

    if (ev.cwd?.trim()) {
      this.defaultCwd = ev.cwd.trim();
    }

    if (convId && this.boundConvId === null) {
      this.boundConvId = convId;
      this.loadLocalConversation(convId);
      if (this.registry.isEnabled(convId)) {
        void this.ensureConnection().catch(() => undefined);
      }
    }

    if (name === 'PreInvocation') {
      this.busy = true;
      this.publishActivity(true);
    } else if (name === 'Stop') {
      this.busy = false;
      this.publishActivity(true);
      void this.syncTitleFromLs();
      this.scheduleFlush(180);
    }
    this.emitState();
  }

  async receiveLiveCredentials(creds: LiveCreds): Promise<{ ok: boolean; conversationId: string }> {
    if (this.stopped) {
      throw new Error('CONTEXT_LOST: adapter shut down');
    }
    const convId = assertConversationId(creds.conversationId);
    if (this.fencedConvIds.has(convId)) {
      throw new Error(`E_CONVERSATION_FENCED: ${convId} was fenced after /clear`);
    }

    if (this.boundConvId === null) {
      this.boundConvId = convId;
      this.loadLocalConversation(convId);
    } else if (this.boundConvId !== convId) {
      throw new Error(`E_CONVERSATION_MISMATCH: active=${this.boundConvId} creds=${convId}`);
    }

    const boundCreds: LiveCreds = { ...creds, conversationId: convId };
    this.liveCreds = boundCreds;
    const meta = await this.getConvMeta(boundCreds).catch(() => null);
    if (this.stopped || this.boundConvId !== convId || this.liveCreds !== boundCreds) {
      throw new Error('CONTEXT_LOST: conversation changed while refreshing credentials');
    }
    const lsTitle = meta?.title?.trim() || null;
    const saved = this.registry.get(convId);
    const envName = this.fencedConvIds.size === 0 ? process.env.PI_COMMS_AGY_NAME?.trim() || null : null;
    const lsTitleChanged = Boolean(lsTitle && saved?.lsTitle && lsTitle !== saved.lsTitle);
    const title =
      envName && !saved?.name
        ? envName
        : lsTitleChanged && lsTitle
          ? lsTitle
          : saved?.name || lsTitle || envName || undefined;
    if (title) {
      this.currentName = title;
    }
    this.lastSeenLsTitle = lsTitle ?? saved?.lsTitle ?? null;

    this.registry.upsert(convId, {
      enabled: true,
      ...(title ? { name: title } : {}),
      ...(lsTitle ? { lsTitle } : {}),
      cwd: this.defaultCwd,
    });

    await this.ensureConnection();
    if (this.stopped || this.boundConvId !== convId || this.liveCreds !== boundCreds) {
      throw new Error('CONTEXT_LOST: conversation changed during connect');
    }
    if (this.client?.isConnected() && title) {
      this.client.updatePresence({ name: title, status: this.busy ? 'working' : 'idle' });
      this.lastPresenceAt = Date.now();
    }
    if (!this.titleTimer) {
      this.titleTimer = setInterval(() => void this.syncTitleFromLs(), 30_000);
      this.titleTimer.unref();
    }

    if (!this.busy) {
      this.scheduleFlush(150);
    }
    this.emitState();
    return { ok: true, conversationId: convId };
  }

  private loadLocalConversation(convId: string) {
    if (this.store?.conversationId === convId && this.runtime && this.asks) return;
    const store = new AgySessionStore(this.stateDir, convId);
    const restored = store.load();
    const runtime = new Runtime(
      convId,
      async (id, envelope, policy = 'async') => {
        if (this.stopped || this.boundConvId !== convId) {
          return { outcome: 'rejected', code: 'CONTEXT_LOST' };
        }
        try {
          await this.ensureConnection();
        } catch (error) {
          return { outcome: 'rejected', code: errorCode(error) };
        }
        if (this.stopped || this.boundConvId !== convId || !this.client) {
          return { outcome: 'rejected', code: 'CONTEXT_LOST' };
        }
        return sendExactSession(this.client, runtime.isApproved, id, envelope, policy);
      },
      store.append,
    );

    if (restored.events.length) {
      runtime.restore(restored.events, restored.state);
    }
    if (restored.blocked) {
      runtime.holdRecovery(restored.reason ?? 'Corrupt Antigravity communication store');
    }

    const saved = this.registry.get(convId);
    if (saved?.name && !this.currentName) {
      this.currentName = saved.name;
    }

    this.store = store;
    this.runtime = runtime;
    this.asks = new Asks(runtime);
  }

  async fenceAndSwitch(oldConvId: string, newConvId: string): Promise<void> {
    this.fencedConvIds.add(oldConvId);
    const records = (this.runtime as unknown as { records?: Map<string, Entry> }).records;
    if (records) {
      for (const entry of records.values()) {
        if (entry.returnHandle) {
          this.fencedHandles.set(entry.returnHandle, oldConvId);
        }
      }
    }
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.asks?.end('context-lost');
    this.liveCreds = null;
    this.currentName = null;
    this.lastSeenLsTitle = null;
    const oldClient = this.client;
    this.client = null;
    this.connecting = null;
    this.runtime = null;
    this.asks = null;
    this.store = null;
    await oldClient?.disconnect().catch(() => undefined);

    this.boundConvId = newConvId;
    this.loadLocalConversation(newConvId);
    if (this.registry.isEnabled(newConvId)) {
      void this.ensureConnection().catch(() => undefined);
    }
    this.emitState();
  }

  async ensureConnection(): Promise<void> {
    const convId = this.boundConvId;
    if (!convId || this.stopped || this.fencedConvIds.has(convId)) {
      throw new Error('TARGET_UNAVAILABLE');
    }
    if (!this.registry.isEnabled(convId)) {
      throw new Error('TARGET_UNAVAILABLE: run /comms-connect first to opt this conversation into pi-comms');
    }
    this.loadLocalConversation(convId);
    const currentRuntime = this.runtime!;
    currentRuntime.assertOperational();
    if (this.client?.isConnected() && this.client.sessionId === convId) return;
    if (this.connecting) return this.connecting;

    const attempt = (async () => {
      const candidate = new IntercomClient();
      let snapshotApplied = false;
      const bufferedMessages: Array<{ from: SessionInfo; wire: WireMessage }> = [];

      const handleIncoming = (from: SessionInfo, wire: WireMessage) => {
        if (this.stopped || this.runtime !== currentRuntime || this.boundConvId !== convId) return;
        try {
          const envelope = JSON.parse(wire.content.text ?? '') as unknown;
          validate(EnvelopeSchema, envelope);
          if ((envelope as Envelope).id !== wire.id) {
            throw new Error('INVALID_INPUT: envelope ID mismatch');
          }
          const fresh = currentRuntime.receive(from.id, envelope as Envelope);
          this.peerNames.set(from.id, from.name ?? from.id);
          const saved = currentRuntime.isSavedIncoming(wire.id);
          if (!saved) {
            candidate.sendMessageReceipt({ messageId: wire.id, status: 'queued', timestamp: Date.now() });
            return;
          }
          candidate.sendMessageReceipt({
            messageId: wire.id,
            status: 'receiver_recorded',
            timestamp: Date.now(),
          });
          this.asks?.admit();
          if (fresh && !this.busy) {
            this.scheduleFlush(150);
          }
          this.emitState();
        } catch (error) {
          currentRuntime.holdRecovery(error instanceof Error ? error.message : String(error));
          candidate.suspendForRecoveryHold();
          if (this.client === candidate) this.client = null;
          this.emitState();
        }
      };

      candidate.on('error', () => undefined);
      candidate.on('disconnected', () => {
        if (this.client === candidate) {
          this.client = null;
          this.asks?.end('disconnected');
          this.scheduleReconnect(convId);
          this.emitState();
        }
      });
      candidate.on('presence_update', (peer: SessionInfo) => {
        if (this.runtime === currentRuntime && !this.stopped) {
          this.peerNames.set(peer.id, peer.name ?? peer.id);
        }
      });
      candidate.on('pair_snapshot', (items: PairStatus[]) => {
        if (this.runtime !== currentRuntime || this.stopped) return;
        try {
          currentRuntime.replacePairs(items, (id) => this.displayName(id));
        } catch (error) {
          currentRuntime.holdRecovery(error instanceof Error ? error.message : String(error));
        }
      });
      candidate.on('pair_update', (status: PairStatus) => {
        if (this.runtime !== currentRuntime || this.stopped) return;
        const wasApproved = currentRuntime.isApproved(status.peer);
        try {
          currentRuntime.syncPairStatus(status, this.displayName(status.peer));
        } catch (error) {
          currentRuntime.holdRecovery(error instanceof Error ? error.message : String(error));
          return;
        }
        if (status.mode === 'none' && status.reason === 'ended') {
          this.asks?.end('revoked', undefined, status.peer);
        } else if (wasApproved && status.mode === 'none') {
          this.asks?.end('disconnected', undefined, status.peer);
        }
        this.asks?.admit();
        if (!this.busy && currentRuntime.eligible().length) {
          this.scheduleFlush(150);
        }
        this.emitState();
      });
      candidate.on('message', (from: SessionInfo, wire: WireMessage) => {
        if (!snapshotApplied) {
          bufferedMessages.push({ from, wire });
          return;
        }
        handleIncoming(from, wire);
      });

      const now = Date.now();
      const registration: SessionRegistration = {
        name: this.currentName ?? convId,
        cwd: this.defaultCwd,
        model: 'antigravity',
        pid: process.pid,
        startedAt: now,
        lastActivity: now,
        runtimeId: this.getRuntimeId(convId),
        pairConsentV1: true,
        durableMailboxV1: true,
        acknowledgesReceipts: true,
      };

      try {
        await connect(convId, registration, candidate, this.brokerUrl);
        if (!candidate.supportsFeature(PAIR_APPROVAL_FEATURE) || !candidate.supportsFeature(DURABLE_MAILBOX_FEATURE)) {
          const brokerVer = candidate.brokerInfo.packageVersion ?? 'unknown';
          const localVer = readBrokerArtifactVersion(this.brokerUrl) ?? INTERCOM_PACKAGE_VERSION;
          throw new Error(`BROKER_OUTDATED: broker=${brokerVer} adapter=${localVer}`);
        }
        const pairs = await candidate.listPairs();
        currentRuntime.replacePairs(pairs, (id) => this.displayName(id));
        snapshotApplied = true;

        if (currentRuntime.holdReason()) {
          candidate.suspendForRecoveryHold();
          throw new Error(`RECOVERY_BLOCKED: ${currentRuntime.holdReason()}`);
        }
        if (this.stopped || this.runtime !== currentRuntime || this.boundConvId !== convId) {
          await candidate.disconnect();
          return;
        }

        this.client = candidate;
        this.reconnectDelayMs = 1000;
        candidate.updatePresence({
          name: this.currentName ?? convId,
          status: this.busy ? 'working' : 'idle',
        });
        this.lastPresenceAt = Date.now();

        for (const item of bufferedMessages) {
          handleIncoming(item.from, item.wire);
        }
        this.asks?.admit();
        if (!this.busy && currentRuntime.eligible().length) {
          this.scheduleFlush(150);
        }
        this.emitState();
      } catch (error) {
        await candidate.disconnect().catch(() => undefined);
        if (this.boundConvId === convId && this.registry.isEnabled(convId) && !currentRuntime.holdReason()) {
          this.scheduleReconnect(convId);
        }
        throw error;
      }
    })().finally(() => {
      if (this.connecting === attempt) {
        this.connecting = null;
      }
      this.emitState();
    });

    this.connecting = attempt;
    return attempt;
  }

  private scheduleReconnect(convId: string) {
    if (this.stopped || this.reconnectTimer || this.boundConvId !== convId || !this.registry.isEnabled(convId)) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.boundConvId !== convId || !this.registry.isEnabled(convId)) return;
      void this.ensureConnection().catch(() => undefined);
    }, delay);
    this.reconnectTimer.unref();
  }

  private publishActivity(force = false) {
    if (!this.client?.isConnected()) return;
    const now = Date.now();
    if (!force && now - this.lastPresenceAt < 60_000) return;
    this.client.updatePresence({
      ...(this.currentName ? { name: this.currentName } : {}),
      status: this.busy ? 'working' : 'idle',
    });
    this.lastPresenceAt = now;
  }

  async syncTitleFromLs(): Promise<void> {
    const creds = this.liveCreds;
    const convId = this.boundConvId;
    if (!creds || !convId || creds.conversationId !== convId || this.stopped) return;
    const meta = await this.getConvMeta(creds);
    if (this.stopped || this.boundConvId !== convId || this.liveCreds !== creds) return;
    const nextTitle = meta?.title?.trim();
    if (!nextTitle) return;
    if (this.lastSeenLsTitle !== null && nextTitle === this.lastSeenLsTitle) return;
    this.lastSeenLsTitle = nextTitle;
    if (nextTitle === this.currentName) {
      if (this.registry.get(convId)?.lsTitle !== nextTitle) {
        this.registry.upsert(convId, { lsTitle: nextTitle });
      }
      return;
    }
    this.currentName = nextTitle;
    this.registry.upsert(convId, { name: nextTitle, lsTitle: nextTitle });
    if (this.client?.isConnected() && this.client.sessionId === convId) {
      this.client.updatePresence({ name: nextTitle });
    }
    this.emitState();
  }

  private scheduleFlush(delayMs = 180) {
    if (this.stopped) return;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flushPendingInjections();
    }, delayMs);
    this.flushTimer.unref();
  }

  async flushPendingInjections(): Promise<void> {
    if (this.flushing || this.stopped) return;
    this.flushing = true;
    try {
      while (!this.stopped) {
        const convId = this.boundConvId;
        const currentRuntime = this.runtime;
        const creds = this.liveCreds;
        if (!convId || !currentRuntime || this.fencedConvIds.has(convId)) break;
        if (
          !this.registry.isEnabled(convId) ||
          currentRuntime.holdReason() ||
          currentRuntime.paused ||
          this.busy
        ) {
          break;
        }

        const initialEligible = currentRuntime.eligible().filter((id) => !this.asks?.claimed(id));
        if (!initialEligible.length) break;
        if (!creds || creds.conversationId !== convId) break;

        const idle = await this.waitUntilIdleFn(
          creds,
          () =>
            this.stopped ||
            this.busy ||
            this.boundConvId !== convId ||
            this.runtime !== currentRuntime ||
            this.liveCreds !== creds,
          3500,
        );
        if (
          !idle ||
          this.stopped ||
          this.busy ||
          this.boundConvId !== convId ||
          this.runtime !== currentRuntime ||
          this.liveCreds !== creds ||
          this.fencedConvIds.has(convId) ||
          !this.registry.isEnabled(convId) ||
          currentRuntime.holdReason() ||
          currentRuntime.paused
        ) {
          if (
            !idle &&
            !this.stopped &&
            !this.busy &&
            this.boundConvId === convId &&
            this.runtime === currentRuntime &&
            this.liveCreds === creds &&
            this.registry.isEnabled(convId) &&
            !currentRuntime.holdReason() &&
            !currentRuntime.paused
          ) {
            this.scheduleFlush(600);
          }
          break;
        }

        // Recompute eligibility and plan immediately after the idle wait so any
        // revocation, pause, hold, or ask claim during the wait takes effect.
        const eligibleIds = currentRuntime.eligible().filter((id) => !this.asks?.claimed(id));
        if (!eligibleIds.length) break;

        const ids: string[] = [];
        let bytes = 0;
        for (const id of eligibleIds) {
          const entry = currentRuntime.entry(id);
          if (!entry) continue;
          const size = Buffer.byteLength(JSON.stringify(entry));
          if (ids.length && bytes + size > MAX_ENVELOPE_BYTES) break;
          ids.push(id);
          bytes += size;
        }
        const plan = currentRuntime.planIntake(ids);
        if (!plan.deliver.length) {
          currentRuntime.summarized(plan.summarized);
          this.emitState();
          continue;
        }

        const entries = plan.deliver;
        const deliveredIds = entries.map((e) => e.message.id);
        const content = entries
          .map((e) => {
            const m = e.message;
            return (
              `From ${this.displayName(m.from)} · ${m.subject}\n` +
              `${messageContextLines(m).map((line) => `${line}\n`).join('')}` +
              `${e.linkage ? 'Context lost: referenced request unavailable.\n' : ''}` +
              `${e.reportLinkage ? 'Reported request is unavailable; work report link unverified.\n' : ''}` +
              `${m.corrects ? `Correction to message ${m.corrects}\n` : ''}` +
              `${currentRuntime.reportNote(e)}` +
              `${m.text}` +
              `${m.refs.map((r) => `\n${r.label}: ${r.uri}`).join('')}\n\n` +
              `Message ID: ${m.id} (use as report.request when reporting on this request)\n` +
              `Reply with respondTo: "${e.returnHandle}" (reusable)\n` +
              `When finished or reporting progress/input needed, call comms_message via call_mcp_tool (ServerName: "pi-comms_pi-comms", ToolName: "comms_message", Arguments: { respondTo: "${e.returnHandle}", text: "...", report: { request: "${m.id}", state: "complete" } }) (or call comms_message directly if eager-loaded); skip courtesy acknowledgements.`
            );
          })
          .join('\n\n---\n\n');

        const title =
          entries.length === 1
            ? `pi-comms: ${this.displayName(entries[0].message.from)}`
            : `pi-comms: ${entries.length} messages`;

        // Record offer before crossing the host process boundary so a crash leaves an
        // honest uncertain-admission state rather than silently re-injecting work.
        currentRuntime.offered(deliveredIds, 'agy agentapi send-message');
        try {
          await this.injectFn(creds, title, content, this.agyBin);
          currentRuntime.posted(deliveredIds, 'agy agentapi send-message');
          currentRuntime.summarized(plan.summarized);
        } catch {
          this.emitState();
          break;
        }
        this.emitState();
      }
    } finally {
      this.flushing = false;
      this.emitState();
    }
  }

  private async resolvePeer(target: string): Promise<string> {
    try {
      validate(Id, target);
      return target;
    } catch {
      // Fall back to exact unique online peer name resolution.
    }
    await this.ensureConnection();
    const sessions = await this.client!.listSessions();
    const matches = sessions.filter((p) => p.id !== this.boundConvId && p.name === target);
    if (matches.length > 1) {
      throw new Error(
        `AMBIGUOUS_PEER: ${matches.map((p) => `${p.name} · ${p.id}`).join('; ')}`,
      );
    }
    if (!matches.length) {
      throw new Error(`TARGET_UNAVAILABLE: no online peer named "${target}"`);
    }
    this.peerNames.set(matches[0].id, matches[0].name!);
    return matches[0].id;
  }

  private async refreshMailEvidence(ids: string[]): Promise<void> {
    const owner = this.runtime;
    const transport = this.client;
    if (!owner || !transport?.isConnected() || !transport.supportsFeature(DURABLE_MAILBOX_FEATURE)) return;
    for (let i = 0; i < ids.length; i += 30) {
      try {
        const evidence = await transport.mailboxEvidence(ids.slice(i, i + 30));
        if (this.stopped || this.runtime !== owner || this.client !== transport) return;
        owner.updateBrokerEvidence(evidence);
      } catch {
        // Keep existing local observations if mailbox query fails.
      }
    }
  }

  private wrapResult(fn: () => Promise<unknown>): Promise<ToolResultEnvelope> {
    return (async () => {
      try {
        const data = await fn();
        const text = modelView(data, (id) => this.displayName(id));
        return { ok: true, data, observedAt: new Date().toISOString(), text };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const code = errorCode(error);
        const nextAction = nextActionFor(code, this.boundConvId);
        return {
          ok: false,
          error: { code, message, nextAction },
          observedAt: new Date().toISOString(),
          text: `${message}\nNext action: ${nextAction}`,
        };
      }
    })();
  }

  private checkRespondToFencing(input: MessageInputType): void {
    if ('respondTo' in input && input.respondTo) {
      const fencedConv = this.fencedHandles.get(input.respondTo);
      if (fencedConv) {
        throw new Error(
          `E_CONVERSATION_FENCED: respondTo belongs to fenced conversation ${fencedConv}`,
        );
      }
    }
  }

  private async prepareSend(input: MessageInputType): Promise<MessageInputType> {
    const owner = this.runtime;
    if (!owner || !this.boundConvId || this.fencedConvIds.has(this.boundConvId)) {
      throw new Error('E_CONVERSATION_FENCED: no active pi-comms conversation');
    }
    this.checkRespondToFencing(input);
    if (!this.registry.isEnabled(this.boundConvId)) {
      throw new Error('TARGET_UNAVAILABLE: run /comms-connect first to opt this conversation into pi-comms');
    }
    owner.assertOperational();
    validate(MessageInput, input);
    const resolved = input.to ? { ...input, to: await this.resolvePeer(input.to) } : input;
    const { to } = owner.contactFor(resolved);
    if (!owner.isApproved(to)) {
      throw new Error(`CONTACT_NOT_APPROVED: peer ${this.displayName(to)} (${to}) is not approved`);
    }
    return resolved;
  }

  async toolPeers(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      validate(PeersInput, rawInput);
      const input = rawInput as { view?: 'known' | 'all'; cursor?: string };
      const owner = this.runtime;
      if (!owner || !this.boundConvId) {
        throw new Error('TARGET_UNAVAILABLE: run /comms-connect first to bind this session');
      }
      await this.ensureConnection();
      const live = (await this.client!.listSessions()).filter((p) => p.id !== owner.self);
      for (const peer of live) {
        this.peerNames.set(peer.id, peer.name ?? peer.id);
      }
      const known = owner.known();
      const all = [...new Set([...known.map((p) => p.id), ...(input.view === 'known' ? [] : live.map((p) => p.id))])];
      const ranked = all.map((id) => {
        const approval = known.find((p) => p.id === id);
        const session = live.find((p) => p.id === id);
        return {
          id,
          name: session?.name ?? this.peerNames.get(id) ?? approval?.name ?? id,
          approved: Boolean(approval),
          context: approval?.context ?? null,
          peerLabels: owner.peerLabels(id),
          presence: session ? 'online' : 'offline',
          ...peerActivity(session),
          reason: approval ? 'approved exact-session contact' : 'approval required in Pi',
          cwd: session?.cwd,
          lastActivity: session?.lastActivity,
        };
      });
      ranked.sort(
        (a, b) =>
          (a.presence === 'offline' ? 2 : a.approved ? 0 : 1) -
          (b.presence === 'offline' ? 2 : b.approved ? 0 : 1),
      );
      const start = input.cursor ? ranked.findIndex((p) => p.id === input.cursor) + 1 : 0;
      if (input.cursor && !start) throw new Error('CONTEXT_LOST');
      const items = ranked.slice(start, start + 30);
      return {
        items,
        nextCursor: start + items.length < ranked.length ? items.at(-1)!.id : null,
        nextAction: !live.length
          ? 'No reachable pi-comms peers. Ensure Pi/Antigravity peers are running on the same broker directory.'
          : 'Reply with comms_message({respondTo, text, report?}) or send to an approved peer ID/name.',
      };
    });
  }

  async toolMessage(rawInput: Record<string, unknown>): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      const owner = this.runtime;
      if (!owner || !this.boundConvId || this.fencedConvIds.has(this.boundConvId)) {
        throw new Error('E_CONVERSATION_FENCED: run /comms-connect first');
      }
      const resolved = await this.prepareSend(rawInput as MessageInputType);
      const sent = await owner.send(resolved);
      if (sent.state !== 'accepted') {
        throw new Error(
          `${sent.code ?? (sent.state === 'unknown' ? 'OUTCOME_UNKNOWN' : 'TARGET_UNAVAILABLE')}: message ${sent.message.id}; inspect outbox for evidence`,
        );
      }
      this.emitState();
      return sent;
    });
  }

  async toolAsk(rawInput: Record<string, unknown>): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      validate(AskInput, rawInput);
      const input = rawInput as { requests: MessageInputType[]; timeoutSeconds?: number };
      const owner = this.runtime;
      const pending = this.asks;
      if (!owner || !pending || !this.boundConvId || this.fencedConvIds.has(this.boundConvId)) {
        throw new Error('E_CONVERSATION_FENCED: run /comms-connect first');
      }
      const seconds = input.timeoutSeconds ?? 60;
      const callId = randomUUID();
      const items: AskItem[] = input.requests.map(() => ({}));
      pending.open(callId, items);

      await Promise.all(
        input.requests.map(async (req, index) => {
          const item = items[index];
          try {
            const resolved = await this.prepareSend(req);
            const { to, source } = owner.contactFor(resolved);
            item.peer = to;
            item.subject = source?.subject ?? req.subject;
            item.workRef = source?.workRef ?? req.workRef;
            if (owner.paused) {
              item.outcome = 'paused';
              return;
            }
            let waiting: Promise<void> | undefined;
            const sending = owner.send(
              resolved,
              (entry) => {
                waiting = pending.register(callId, item, entry, seconds);
              },
              'live_only',
            );
            const dispatched = sending.then((sent) => {
              pending.sent(sent.message.id, sent.state, sent.code);
              if (this.runtime === owner) pending.admit();
            });
            if (waiting) {
              void dispatched.catch(() => pending.end('unknown', callId));
              await waiting;
            } else {
              await dispatched;
            }
          } catch (error) {
            item.outcome = pending.ended(callId) ?? 'not-sent';
            item.code = errorCode(error);
          }
        }),
      );

      pending.present(callId, ASK_ADMISSION);
      const projected = pending.project(callId, seconds);
      this.emitState();
      return projected;
    });
  }

  async toolInspect(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      validate(InspectInput, rawInput);
      const input = rawInput as InspectInputType;
      const owner = this.runtime;
      if (!owner || !this.boundConvId) {
        throw new Error('TARGET_UNAVAILABLE: run /comms-connect first to bind this session');
      }
      if (input.peer) {
        input.peer = await this.resolvePeer(input.peer);
      }
      const projected = owner.inspect(input);
      const ids = new Set<string>();
      if (input.requests) {
        for (const id of input.requests) {
          if (owner.isBrokerMailCandidate(id)) ids.add(id);
        }
      }
      const visit = (value: unknown, depth = 0) => {
        if (!value || typeof value !== 'object' || depth > 5) return;
        const rec = value as Record<string, unknown>;
        const msg = rec.message as { id?: unknown } | undefined;
        if (typeof msg?.id === 'string' && owner.isBrokerMailCandidate(msg.id)) {
          ids.add(msg.id);
        }
        if (Array.isArray(value)) {
          for (const item of value) visit(item, depth + 1);
        } else if (depth < 5) {
          for (const [k, v] of Object.entries(rec)) {
            if (k !== 'message' && k !== 'text' && k !== 'structured') visit(v, depth + 1);
          }
        }
      };
      visit(projected);
      await this.refreshMailEvidence([...ids].slice(0, 30));
      return {
        ...owner.inspect(input),
        localTransport: {
          hold: this.busy ? 'busy' : owner.paused ? 'paused' : owner.holdReason() ? 'recovery' : null,
          connectivity: this.client?.isConnected() ? 'online' : 'offline',
        },
        recovery: { state: owner.holdReason() ? 'blocked' : 'saved' },
      };
    });
  }

  async toolStatus(): Promise<ToolResultEnvelope> {
    const status = this.getStatus();
    return {
      ok: true,
      data: status,
      observedAt: new Date().toISOString(),
      text: JSON.stringify(status, null, 2),
    };
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.titleTimer) {
      clearInterval(this.titleTimer);
      this.titleTimer = null;
    }
    this.asks?.end('context-lost');
    const c = this.client;
    this.client = null;
    await c?.disconnect().catch(() => undefined);
    this.emitState();
  }
}
