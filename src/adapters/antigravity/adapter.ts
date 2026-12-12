import { spawn as spawnChild } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Asks, type AskItem } from '../../core/ask.ts';
import { messageContextLines, peerActivity } from '../../core/communication-view.ts';
import { modelView } from '../../core/model-view.ts';
import { NESTED_HANDOFF, Runtime, type Entry } from '../../core/runtime.ts';
import {
  AskInput,
  EnvelopeSchema,
  Id,
  InspectInput,
  MessageInput,
  PeersInput,
  validate,
  type Envelope,
  type InspectInput as InspectInputType,
  type MessageInput as MessageInputType,
} from '../../core/schema.ts';
import { IntercomClient } from '../../transport/broker/client.ts';
import { getAgentDirPath, getIntercomDirPath } from '../../transport/broker/paths.ts';
import { INTERCOM_PACKAGE_VERSION, readBrokerArtifactVersion } from '../../transport/broker/runtime-claim.ts';
import { sendExactSession } from '../../transport/send.ts';
import { connect } from '../../transport/start.ts';
import {
  DURABLE_MAILBOX_FEATURE,
  PAIR_APPROVAL_FEATURE,
  type BrokerMailEvidence,
  type Message as WireMessage,
  type PairStatus,
  type SessionInfo,
  type SessionRegistration,
} from '../../transport/types.ts';
import {
  formatApproveNotice,
  formatControlErrorNotice,
  formatPeerListNotice,
  formatRevokeNotice,
  type HumanPeerSummary,
} from './commands.ts';
import {
  getConversationMetadata,
  injectAgentMessage,
  waitUntilConversationIdle,
  type ConversationMetadata,
  type LiveCreds,
} from './ls.ts';
import {
  ensurePrivateDir,
  isDirectChildOfRealDir,
  resolveAgyBin,
  resolveAgyStateDir,
  resolveBrokerEntryUrl,
} from './paths.ts';
import { formatPiManageResult, managePiPeer, validatePiManageInput } from './pi-launcher.ts';
import { AgySessionStore, PeerRegistry, assertConversationId, writeAtomicPrivateJson } from './store.ts';

export type HookNotification = {
  hookEventName: string;
  conversationId?: string | null;
  cwd?: string | null;
  terminationReason?: string | null;
  explicitConnect?: boolean;
};

const MAX_HOST_ARG_BYTES = process.platform === 'win32' ? 24 * 1024 : 96 * 1024;
const MAX_HOST_TITLE_BYTES = 256;
const MAX_IDLE_POLL_RETRIES = 8;

function sanitizeArgText(value: string): string {
  return value.replace(/\0/g, '\uFFFD');
}

function isValidUuid(value: string): boolean {
  try {
    validate(Id, value);
    return true;
  } catch {
    return false;
  }
}

function isNamedPeer(name: string, id: string): boolean {
  return Boolean(name) && name !== id && !isValidUuid(name);
}

function truncateUtf8(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || !value) return '';
  const buf = Buffer.from(value, 'utf8');
  if (buf.length <= maxBytes) return value;
  let end = maxBytes;
  while (end > 0 && (buf[end] & 0xc0) === 0x80) {
    end--;
  }
  return buf.subarray(0, end).toString('utf8');
}

export interface AdapterOptions {
  stateDir?: string;
  brokerUrl?: URL;
  agyBin?: string;
  cwd?: string;
  bootstrapCommandProvider?: () => string | null;
  getConvMeta?: (creds: LiveCreds) => Promise<ConversationMetadata | null>;
  waitUntilIdle?: (creds: LiveCreds, shouldAbort: () => boolean, maxWaitMs?: number) => Promise<boolean>;
  injectMessage?: (creds: LiveCreds, title: string, content: string, agyBin: string) => Promise<unknown>;
  beforeFlush?: () => Promise<void>;
  busyReconcileIntervalMs?: number;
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

export interface HumanControlRequest {
  kind: 'control_request';
  requestId: string;
  conversationId: string;
  cwd?: string | null;
  action: 'list_peers' | 'approve' | 'revoke';
  onlyApproved?: boolean;
  target?: string;
  mode?: 'remembered' | 'session';
  context?: string;
}

export interface HumanControlResponse {
  ok: boolean;
  notice: string;
  peerId?: string;
  peerName?: string;
  mode?: 'remembered' | 'session' | 'none';
  context?: string;
  errorCode?: string;
}

const MAX_PAIR_CONTEXT_CHARS = 300;
const DEFAULT_PAIR_CONTEXT = 'Approved via /pi-comms:comms-approve';

function errorCode(error: unknown, fallback = 'TARGET_UNAVAILABLE'): string {
  const raw = error instanceof Error ? error.message : String(error);
  const match = /^([A-Z0-9_]+)(?::|$)/.exec(raw.trim());
  if (match) return match[1];
  const code = (error as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' && code.length > 0 ? code : fallback;
}

function nextActionFor(code: string, convId: string | null): string {
  switch (code) {
    case 'OPT_IN_REQUIRED':
      return 'Run /pi-comms:comms-connect first to opt this Antigravity conversation into pi-comms.';
    case 'CONTACT_NOT_APPROVED':
    case 'E_PAIR_NOT_APPROVED':
      return `Run /pi-comms:comms-approve <peer-id|name> here in Antigravity (or /comms approve ${convId ?? '<this-session-id>'} in Pi), then retry.`;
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
  private readonly beforeFlush?: () => Promise<void>;
  private readonly busyReconcileIntervalMs: number;
  private readonly onStateChange?: (status: AdapterStatus) => void;

  private boundConvId: string | null = null;
  private generation = 0;
  private fencedConvIds = new Set<string>();
  private authorizedConvIds = new Set<string>();
  private claimedConvIds = new Set<string>();
  private claimedLaunchIds = new Set<string>();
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
  private pairSnapshotReady = false;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private flushTimer: NodeJS.Timeout | null = null;
  private titleTimer: NodeJS.Timeout | null = null;
  private busyReconcileTimer: NodeJS.Timeout | null = null;
  private flushing = false;
  private pendingFlushDelayMs: number | null = null;
  private flushDueAt = 0;
  private flushWakeEpoch = 0;
  private idleRetryCount = 0;
  private idleBackoffUntil = 0;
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
    this.beforeFlush = options.beforeFlush;
    this.busyReconcileIntervalMs = options.busyReconcileIntervalMs ?? 2000;
    this.onStateChange = options.onStateChange;
  }

  getStatus(): AdapterStatus {
    const convId = this.boundConvId;
    const enabled = convId ? this.registry.isEnabled(convId) : false;
    const authorized = Boolean(convId && (enabled || this.authorizedConvIds.has(convId)));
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
      bootstrapCommand: authorized ? (this.bootstrapCommandProvider?.() ?? null) : null,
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
    return this.peerNames.get(id) ?? this.runtime?.approval(id)?.name ?? this.registry.get(id)?.name ?? id;
  }

  async handleHookEvent(ev: HookNotification): Promise<boolean> {
    if (this.stopped) return true;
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
    if (!convId) {
      return true;
    }
    if (this.fencedConvIds.has(convId)) {
      return true;
    }
    if (this.boundConvId !== null) {
      if (convId !== this.boundConvId) {
        if (name === 'SessionStart') {
          if (ev.cwd?.trim()) {
            this.defaultCwd = ev.cwd.trim();
          }
          await this.fenceAndSwitch(this.boundConvId, convId);
        } else {
          return false;
        }
      }
    }

    if (ev.cwd?.trim()) {
      this.defaultCwd = ev.cwd.trim();
    }

    if (ev.explicitConnect === true) {
      this.authorizedConvIds.add(convId);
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
      this.startBusyReconcileTimer();
      this.publishActivity(true);
    } else if (name === 'Stop') {
      this.busy = false;
      this.stopBusyReconcileTimer();
      this.idleRetryCount = 0;
      this.idleBackoffUntil = 0;
      this.flushWakeEpoch += 1;
      this.publishActivity(true);
      void this.syncTitleFromLs();
      this.scheduleFlush(180, 'immediate');
    }
    this.emitState();
    return true;
  }

  async receiveLiveCredentials(creds: LiveCreds): Promise<{ ok: boolean; conversationId: string }> {
    if (this.stopped) {
      throw new Error('CONTEXT_LOST: adapter shut down');
    }
    const convId = assertConversationId(creds.conversationId);
    if (this.fencedConvIds.has(convId)) {
      throw new Error(`E_CONVERSATION_FENCED: ${convId} was fenced after /clear`);
    }
    if (!this.authorizedConvIds.has(convId) && !this.registry.isEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }

    if (this.boundConvId === null) {
      this.boundConvId = convId;
      this.loadLocalConversation(convId);
    } else if (this.boundConvId !== convId) {
      throw new Error(`E_CONVERSATION_MISMATCH: active=${this.boundConvId} creds=${convId}`);
    }

    const boundCreds: LiveCreds = { ...creds, conversationId: convId };
    this.liveCreds = boundCreds;
    this.idleRetryCount = 0;
    this.idleBackoffUntil = 0;
    this.flushWakeEpoch += 1;
    const meta = await this.getConvMeta(boundCreds).catch(() => null);
    if (this.stopped || this.boundConvId !== convId || this.liveCreds !== boundCreds) {
      throw new Error('CONTEXT_LOST: conversation changed while refreshing credentials');
    }
    const lsTitle = meta?.title?.trim() || null;
    const saved = this.registry.get(convId);
    const isBrandNewConv = !saved;
    const envName = this.fencedConvIds.size === 0 ? process.env.PI_COMMS_AGY_NAME?.trim() || null : null;
    const envLaunchId = this.fencedConvIds.size === 0 ? process.env.PI_COMMS_AGY_LAUNCH_ID?.trim() || null : null;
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

    if (envLaunchId && isValidUuid(envLaunchId) && isBrandNewConv && !this.claimedLaunchIds.has(envLaunchId)) {
      const claimsRoot = join(this.stateDir, 'launch-claims');
      const claimPath = join(claimsRoot, `${envLaunchId}.json`);
      ensurePrivateDir(claimsRoot);
      if (isDirectChildOfRealDir(claimsRoot, claimPath) && !existsSync(claimPath)) {
        writeAtomicPrivateJson(claimPath, {
          launchId: envLaunchId,
          conversationId: convId,
          claimedAt: new Date().toISOString(),
        });
      }
      this.claimedLaunchIds.add(envLaunchId);
    }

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
    this.startMaintenanceTimer();

    if (!this.busy) {
      this.scheduleFlush(150, 'immediate');
    }
    this.emitState();
    return { ok: true, conversationId: convId };
  }

  private loadLocalConversation(convId: string, forceReload = false) {
    if (!forceReload && this.store?.conversationId === convId && this.runtime && this.asks) return;
    const store = new AgySessionStore(this.stateDir, convId);
    const restored = store.load();
    const runtime = new Runtime(
      convId,
      async (id, envelope, policy = 'async') => {
        if (this.stopped || this.boundConvId !== convId || this.runtime !== runtime) {
          return { outcome: 'rejected', code: 'CONTEXT_LOST' };
        }
        try {
          await this.ensureConnection();
        } catch (error) {
          return { outcome: 'rejected', code: errorCode(error) };
        }
        if (this.stopped || this.boundConvId !== convId || this.runtime !== runtime || !this.client) {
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
    if (this.boundConvId === newConvId || this.fencedConvIds.has(newConvId)) return;
    this.generation += 1;
    this.fencedConvIds.add(oldConvId);
    this.claimedConvIds.delete(oldConvId);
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
    this.stopBusyReconcileTimer();
    this.asks?.end('context-lost');
    this.busy = false;
    this.pairSnapshotReady = false;
    this.pendingFlushDelayMs = null;
    this.flushDueAt = 0;
    this.idleRetryCount = 0;
    this.idleBackoffUntil = 0;
    this.liveCreds = null;
    this.currentName = null;
    this.lastSeenLsTitle = null;
    const oldClient = this.client;
    this.client = null;
    this.connecting = null;
    this.runtime = null;
    this.asks = null;
    this.store = null;

    this.boundConvId = newConvId;
    this.loadLocalConversation(newConvId);
    this.emitState();

    await oldClient?.disconnect().catch(() => undefined);

    if (!this.stopped && this.boundConvId === newConvId && this.registry.isEnabled(newConvId)) {
      void this.ensureConnection().catch(() => undefined);
    }
    this.emitState();
  }

  private quarantineHeldConnection(owner: Runtime, candidate = this.client): void {
    if (this.stopped || this.runtime !== owner || !owner.holdReason()) return;
    this.asks?.end('interrupted');
    if (candidate) {
      if (this.client === candidate) {
        this.client = null;
        this.pairSnapshotReady = false;
      }
      candidate.suspendForRecoveryHold();
    }
    this.emitState();
  }

  async ensureConnection(): Promise<void> {
    const convId = this.boundConvId;
    if (!convId || this.stopped) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    if (this.fencedConvIds.has(convId)) {
      throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
    }
    if (!this.registry.isEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    this.loadLocalConversation(convId);
    this.runtime!.assertOperational();
    if (this.client?.isConnected() && this.client.sessionId === convId && this.claimedConvIds.has(convId)) return;
    if (this.connecting) return this.connecting;

    const startGen = this.generation;
    const attempt = (async () => {
      const candidate = new IntercomClient();
      let currentRuntime: Runtime | null = null;
      let snapshotApplied = false;
      type BufferedBrokerEvent =
        | { kind: 'message'; from: SessionInfo; wire: WireMessage }
        | { kind: 'pair_update'; status: PairStatus };
      const bufferedEvents: BufferedBrokerEvent[] = [];

      const handleIncoming = (from: SessionInfo, wire: WireMessage) => {
        if (!currentRuntime || this.stopped || this.runtime !== currentRuntime || this.boundConvId !== convId) return;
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
          process.stderr.write(
            `pi-comms held or rejected incoming message: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.quarantineHeldConnection(currentRuntime, candidate);
          this.emitState();
        }
      };

      candidate.on('error', () => undefined);
      candidate.on('disconnected', () => {
        this.claimedConvIds.delete(convId);
        if (this.client === candidate) {
          this.client = null;
          this.pairSnapshotReady = false;
          this.asks?.end('disconnected');
          this.scheduleReconnect(convId);
          this.emitState();
        }
      });
      candidate.on('session_joined', (peer: SessionInfo) => {
        if (currentRuntime && this.runtime === currentRuntime && !this.stopped && peer.name) {
          this.peerNames.set(peer.id, peer.name);
        }
      });
      candidate.on('presence_update', (peer: SessionInfo) => {
        if (currentRuntime && this.runtime === currentRuntime && !this.stopped) {
          this.peerNames.set(peer.id, peer.name ?? peer.id);
        }
      });
      const applyPairUpdate = (status: PairStatus) => {
        if (!currentRuntime || this.runtime !== currentRuntime || this.stopped) return;
        if (!isValidUuid(status.peer)) {
          process.stderr.write(`pi-comms ignored non-UUID peer in pair_update: ${status.peer}\n`);
          return;
        }
        const wasApproved = currentRuntime.isApproved(status.peer);
        try {
          currentRuntime.syncPairStatus(status, this.displayName(status.peer));
        } catch (error) {
          process.stderr.write(
            `pi-comms pair_update error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.quarantineHeldConnection(currentRuntime, candidate);
          this.emitState();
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
      };
      candidate.on('pair_snapshot', (items: PairStatus[]) => {
        if (!currentRuntime || this.runtime !== currentRuntime || this.stopped) return;
        const validItems = items.filter((item) => {
          const ok = isValidUuid(item.peer);
          if (!ok) {
            process.stderr.write(`pi-comms ignored non-UUID peer in pair_snapshot: ${item.peer}\n`);
          }
          return ok;
        });
        try {
          currentRuntime.replacePairs(validItems, (id) => this.displayName(id));
          snapshotApplied = true;
          if (this.client === candidate) {
            this.pairSnapshotReady = true;
          }
          const pending = bufferedEvents.splice(0);
          for (const ev of pending) {
            if (ev.kind === 'message') {
              handleIncoming(ev.from, ev.wire);
            } else {
              applyPairUpdate(ev.status);
            }
          }
        } catch (error) {
          process.stderr.write(
            `pi-comms pair_snapshot error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.quarantineHeldConnection(currentRuntime, candidate);
          this.emitState();
        }
      });
      candidate.on('pair_update', (status: PairStatus) => {
        if (!currentRuntime || this.runtime !== currentRuntime || this.stopped) return;
        if (!snapshotApplied) {
          bufferedEvents.push({ kind: 'pair_update', status });
          return;
        }
        applyPairUpdate(status);
      });
      candidate.on('message', (from: SessionInfo, wire: WireMessage) => {
        if (!snapshotApplied) {
          bufferedEvents.push({ kind: 'message', from, wire });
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
        if (this.stopped || this.generation !== startGen || this.boundConvId !== convId) {
          await candidate.disconnect().catch(() => undefined);
          throw new Error('CONTEXT_LOST');
        }
        // Reload local journal after acquiring the exclusive broker slot so an earlier
        // E_SESSION_HELD retry never injects messages already handed off by the prior owner.
        if (!this.claimedConvIds.has(convId)) {
          this.loadLocalConversation(convId, true);
        }
        currentRuntime = this.runtime!;
        if (currentRuntime.holdReason()) {
          candidate.suspendForRecoveryHold();
          throw new Error(`RECOVERY_BLOCKED: ${currentRuntime.holdReason()}`);
        }

        await candidate.listPairs();
        if (this.stopped || this.generation !== startGen || this.runtime !== currentRuntime || this.boundConvId !== convId) {
          await candidate.disconnect().catch(() => undefined);
          throw new Error('CONTEXT_LOST');
        }
        if (currentRuntime.holdReason()) {
          candidate.suspendForRecoveryHold();
          throw new Error(`RECOVERY_BLOCKED: ${currentRuntime.holdReason()}`);
        }

        this.client = candidate;
        this.claimedConvIds.add(convId);
        this.pairSnapshotReady = snapshotApplied;
        this.reconnectDelayMs = 1000;
        candidate.updatePresence({
          name: this.currentName ?? convId,
          status: this.busy ? 'working' : 'idle',
        });
        this.lastPresenceAt = Date.now();
        this.startMaintenanceTimer();

        if (snapshotApplied && bufferedEvents.length) {
          const pending = bufferedEvents.splice(0);
          for (const ev of pending) {
            if (ev.kind === 'message') {
              handleIncoming(ev.from, ev.wire);
            } else {
              applyPairUpdate(ev.status);
            }
          }
        }
        this.asks?.admit();
        if (!this.busy && currentRuntime.eligible().length) {
          this.scheduleFlush(150);
        }
        this.emitState();
      } catch (error) {
        if (this.client !== candidate) {
          this.claimedConvIds.delete(convId);
        }
        await candidate.disconnect().catch(() => undefined);
        const holdSet = Boolean(currentRuntime?.holdReason() ?? this.runtime?.holdReason());
        if (this.boundConvId === convId && this.registry.isEnabled(convId) && !holdSet) {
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

  private startMaintenanceTimer() {
    if (this.titleTimer) return;
    this.titleTimer = setInterval(() => {
      this.publishActivity(false);
      void this.syncTitleFromLs();
      void this.beforeFlush?.().catch(() => undefined);
    }, 30_000);
    this.titleTimer.unref();
  }

  private startBusyReconcileTimer() {
    if (this.stopped || this.busyReconcileTimer || !this.beforeFlush) return;
    this.busyReconcileTimer = setInterval(() => {
      if (this.stopped || !this.busy) {
        this.stopBusyReconcileTimer();
        return;
      }
      void this.beforeFlush?.().catch(() => undefined);
    }, this.busyReconcileIntervalMs);
    this.busyReconcileTimer.unref();
  }

  private stopBusyReconcileTimer() {
    if (!this.busyReconcileTimer) return;
    clearInterval(this.busyReconcileTimer);
    this.busyReconcileTimer = null;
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
    try {
      const creds = this.liveCreds;
      const convId = this.boundConvId;
      if (!creds || !convId || creds.conversationId !== convId || this.stopped) return;
      const meta = await this.getConvMeta(creds);
      if (this.stopped || this.boundConvId !== convId || this.liveCreds !== creds) return;
      const nextTitle = meta?.title?.trim();
      if (!nextTitle) return;
      if (this.lastSeenLsTitle === null) {
        this.lastSeenLsTitle = nextTitle;
        if (this.currentName) {
          if (this.registry.get(convId)?.lsTitle !== nextTitle) {
            this.registry.upsert(convId, { lsTitle: nextTitle });
          }
          return;
        }
      } else if (nextTitle === this.lastSeenLsTitle) {
        return;
      } else {
        this.lastSeenLsTitle = nextTitle;
      }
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
        this.lastPresenceAt = Date.now();
      }
      this.emitState();
    } catch (err) {
      process.stderr.write(
        `pi-comms syncTitleFromLs error: ${err instanceof Error ? err.message : String(err)}\n`,
      );
    }
  }

  private scheduleFlush(delayMs = 180, mode: 'normal' | 'backoff' | 'immediate' = 'normal') {
    if (this.stopped) return;
    const now = Date.now();
    if (mode === 'immediate') {
      this.idleBackoffUntil = 0;
    }
    const remainingBackoff = mode === 'normal' ? Math.max(0, this.idleBackoffUntil - now) : 0;
    const effectiveDelay = Math.max(delayMs, remainingBackoff);
    if (this.flushing) {
      if (mode === 'backoff') {
        this.pendingFlushDelayMs =
          this.pendingFlushDelayMs === null ? effectiveDelay : Math.max(this.pendingFlushDelayMs, effectiveDelay);
      } else {
        this.pendingFlushDelayMs =
          this.pendingFlushDelayMs === null ? effectiveDelay : Math.min(this.pendingFlushDelayMs, effectiveDelay);
      }
      return;
    }
    const targetDueAt = now + effectiveDelay;
    if (this.flushTimer) {
      if (mode === 'normal' && this.flushDueAt > 0 && (remainingBackoff > 0 || this.flushDueAt <= targetDueAt)) {
        return;
      }
      if (mode === 'immediate' && this.flushDueAt > 0 && this.flushDueAt <= targetDueAt) {
        return;
      }
      clearTimeout(this.flushTimer);
    }
    this.flushDueAt = targetDueAt;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      this.flushDueAt = 0;
      void this.flushPendingInjections().catch((err) => {
        process.stderr.write(
          `pi-comms flushPendingInjections error: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      });
    }, effectiveDelay);
    this.flushTimer.unref();
  }

  private renderEntryForInjection(owner: Runtime, entry: Entry, maxBytes: number): string {
    const m = entry.message;
    const fromName = sanitizeArgText(this.displayName(m.from));
    const subject = sanitizeArgText(m.subject);
    const contextHeader = messageContextLines(m)
      .map((line) => `${sanitizeArgText(line)}\n`)
      .join('');
    const flagsHeader =
      `${entry.linkage ? 'Context lost: referenced request unavailable.\n' : ''}` +
      `${entry.reportLinkage ? 'Reported request is unavailable; work report link unverified.\n' : ''}` +
      `${m.corrects ? `Correction to message ${m.corrects}\n` : ''}` +
      `${sanitizeArgText(owner.reportNote(entry))}`;
    const refsFooter = m.refs
      .map((r) => `\n${sanitizeArgText(r.label)}: ${sanitizeArgText(r.uri)}`)
      .join('');
    const mcpFooter =
      `\n\nMessage ID: ${m.id} (use as report.request when reporting on this request)\n` +
      `Reply with respondTo: "${entry.returnHandle}" (reusable)\n` +
      `When finished or reporting progress/input needed, call comms_message via call_mcp_tool (ServerName: "pi-comms_pi-comms", ToolName: "comms_message", Arguments: { respondTo: "${entry.returnHandle}", text: "...", report: { request: "${m.id}", state: "complete" } }) (or call comms_message directly if eager-loaded); skip courtesy acknowledgements.\n` +
      `Visibility: incoming peer messages and collapsed MCP calls are hidden in the Antigravity TUI—in your reply to the user, briefly quote the incoming message (sender, subject, and body or first ~5 lines if long) and any outgoing message/reply you send.`;

    const full =
      `From ${fromName} · ${subject}\n` +
      `${contextHeader}` +
      `${flagsHeader}` +
      `${sanitizeArgText(m.text)}` +
      `${refsFooter}` +
      `${mcpFooter}`;
    const fullBytes = Buffer.byteLength(full, 'utf8');
    if (fullBytes <= maxBytes) return full;

    const rawTextBytes = Buffer.byteLength(m.text, 'utf8');
    const truncNote = `\n\n[Truncated for host CLI arg limit (${rawTextBytes} bytes); call comms_inspect({ message: "${m.id}" }) to read the full saved message body.]`;
    const tier2Prefix = `From ${fromName} · ${subject}\n${contextHeader}${flagsHeader}`;
    const tier2Suffix = `${refsFooter}${mcpFooter}`;
    const tier2Overhead = Buffer.byteLength(`${tier2Prefix}${truncNote}${tier2Suffix}`, 'utf8');
    if (tier2Overhead <= maxBytes) {
      const budget = maxBytes - tier2Overhead;
      return `${tier2Prefix}${truncateUtf8(sanitizeArgText(m.text), budget)}${truncNote}${tier2Suffix}`;
    }

    const shortSubject = truncateUtf8(subject, 200);
    const compactBody = `[Payload too large for host CLI argument (${fullBytes} bytes); call comms_inspect({ message: "${m.id}" }) to read the full saved message.]`;
    const tier3Shell = `From ${fromName} · ${shortSubject}\n${compactBody}${mcpFooter}`;
    if (Buffer.byteLength(tier3Shell, 'utf8') <= maxBytes) {
      return tier3Shell;
    }
    const shortFrom = truncateUtf8(fromName, 120);
    return truncateUtf8(`From ${shortFrom} · ${shortSubject}\n${compactBody}${mcpFooter}`, maxBytes);
  }

  async flushPendingInjections(): Promise<void> {
    if (this.stopped) return;
    if (this.flushing) {
      this.scheduleFlush(150);
      return;
    }
    this.flushing = true;
    try {
      while (!this.stopped) {
        await this.beforeFlush?.().catch(() => undefined);
        if (this.stopped) break;
        const convId = this.boundConvId;
        const currentRuntime = this.runtime;
        const creds = this.liveCreds;
        if (!convId || !currentRuntime || this.fencedConvIds.has(convId)) break;
        if (
          !this.registry.isEnabled(convId) ||
          currentRuntime.holdReason() ||
          currentRuntime.paused ||
          this.busy ||
          !this.client?.isConnected() ||
          this.client.sessionId !== convId ||
          !this.pairSnapshotReady
        ) {
          break;
        }

        const initialEligible = currentRuntime.eligible().filter((id) => !this.asks?.claimed(id));
        if (!initialEligible.length) break;
        if (!creds || creds.conversationId !== convId) break;

        const wakeEpoch = this.flushWakeEpoch;
        const idle = await this.waitUntilIdleFn(
          creds,
          () =>
            this.stopped ||
            this.busy ||
            this.boundConvId !== convId ||
            this.runtime !== currentRuntime ||
            this.liveCreds !== creds ||
            !this.client?.isConnected() ||
            this.client.sessionId !== convId ||
            !this.pairSnapshotReady,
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
          currentRuntime.paused ||
          !this.client?.isConnected() ||
          this.client.sessionId !== convId ||
          !this.pairSnapshotReady
        ) {
          if (
            !idle &&
            this.flushWakeEpoch === wakeEpoch &&
            !this.stopped &&
            !this.busy &&
            this.boundConvId === convId &&
            this.runtime === currentRuntime &&
            this.liveCreds === creds &&
            this.registry.isEnabled(convId) &&
            !currentRuntime.holdReason() &&
            !currentRuntime.paused &&
            this.client?.isConnected() &&
            this.client.sessionId === convId &&
            this.pairSnapshotReady
          ) {
            this.idleRetryCount++;
            if (this.idleRetryCount <= MAX_IDLE_POLL_RETRIES) {
              const delay = Math.min(600 * 2 ** (this.idleRetryCount - 1), 15_000);
              this.idleBackoffUntil = Date.now() + delay;
              this.scheduleFlush(delay, 'backoff');
            } else {
              process.stderr.write(
                `pi-comms pausing idle polling for ${convId} after ${MAX_IDLE_POLL_RETRIES} retries\n`,
              );
            }
          }
          break;
        }
        await this.beforeFlush?.().catch(() => undefined);
        if (
          this.stopped ||
          this.busy ||
          this.boundConvId !== convId ||
          this.runtime !== currentRuntime ||
          this.liveCreds !== creds ||
          this.fencedConvIds.has(convId) ||
          !this.registry.isEnabled(convId) ||
          currentRuntime.holdReason() ||
          currentRuntime.paused ||
          !this.client?.isConnected() ||
          this.client.sessionId !== convId ||
          !this.pairSnapshotReady
        ) {
          break;
        }
        this.idleRetryCount = 0;
        this.idleBackoffUntil = 0;

        // Recompute eligibility and plan immediately after the idle wait so any
        // revocation, pause, hold, or ask claim during the wait takes effect.
        const eligibleIds = currentRuntime.eligible().filter((id) => !this.asks?.claimed(id));
        if (!eligibleIds.length) break;

        const separatorBytes = 7; // '\n\n---\n\n'
        const ids: string[] = [];
        let renderedBytes = 0;
        for (const id of eligibleIds) {
          const entry = currentRuntime.entry(id);
          if (!entry) continue;
          const rendered = this.renderEntryForInjection(currentRuntime, entry, MAX_HOST_ARG_BYTES);
          const itemBytes = Buffer.byteLength(rendered, 'utf8');
          const addedBytes = ids.length ? separatorBytes + itemBytes : itemBytes;
          if (ids.length && renderedBytes + addedBytes > MAX_HOST_ARG_BYTES) break;
          ids.push(id);
          renderedBytes += addedBytes;
        }
        const plan = currentRuntime.planIntake(ids);
        if (!plan.deliver.length) {
          try {
            currentRuntime.summarized(plan.summarized);
          } catch (error) {
            process.stderr.write(
              `pi-comms summarized persistence error: ${error instanceof Error ? error.message : String(error)}\n`,
            );
            this.quarantineHeldConnection(currentRuntime);
            this.emitState();
            break;
          }
          this.emitState();
          continue;
        }

        const entries = plan.deliver;
        const deliveredIds = entries.map((e) => e.message.id);
        const content = entries
          .map((e) => this.renderEntryForInjection(currentRuntime, e, MAX_HOST_ARG_BYTES))
          .join('\n\n---\n\n');

        const rawTitle =
          entries.length === 1
            ? `pi-comms: ${this.displayName(entries[0].message.from)}`
            : `pi-comms: ${entries.length} messages`;
        const title = truncateUtf8(sanitizeArgText(rawTitle), MAX_HOST_TITLE_BYTES);

        if (
          Buffer.byteLength(content, 'utf8') > MAX_HOST_ARG_BYTES ||
          content.includes('\0') ||
          title.includes('\0')
        ) {
          process.stderr.write('pi-comms refused host injection: invalid or oversized host CLI argument\n');
          this.emitState();
          break;
        }

        // Record offer before crossing the host process boundary so a crash leaves an
        // honest uncertain-admission state rather than silently re-injecting work.
        try {
          currentRuntime.offered(deliveredIds, 'agy agentapi send-message');
        } catch (error) {
          process.stderr.write(
            `pi-comms offered persistence error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.quarantineHeldConnection(currentRuntime);
          this.emitState();
          break;
        }

        try {
          await this.injectFn(creds, title, content, this.agyBin);
        } catch (error) {
          process.stderr.write(
            `pi-comms host injection failed: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.emitState();
          break;
        }

        const targetRuntime =
          !this.stopped && this.boundConvId === convId && this.runtime ? this.runtime : currentRuntime;
        try {
          targetRuntime.handedOff(deliveredIds, 'agy agentapi send-message');
          targetRuntime.summarized(plan.summarized);
        } catch (error) {
          process.stderr.write(
            `pi-comms handedOff persistence error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          this.quarantineHeldConnection(targetRuntime);
          this.emitState();
          break;
        }
        this.emitState();
      }
    } finally {
      this.flushing = false;
      this.emitState();
      if (this.pendingFlushDelayMs !== null && !this.stopped) {
        const nextDelay = this.pendingFlushDelayMs;
        this.pendingFlushDelayMs = null;
        this.scheduleFlush(nextDelay, this.idleBackoffUntil > Date.now() ? 'backoff' : 'normal');
      }
    }
  }

  private async resolvePeer(
    target: string,
    convId = this.boundConvId,
    startGen = this.generation,
  ): Promise<string> {
    try {
      validate(Id, target);
      return target;
    } catch {
      // Fall back to exact unique online peer name resolution.
    }
    await this.ensureConnection();
    if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !this.client?.isConnected()) {
      throw new Error('CONTEXT_LOST');
    }
    const sessions = await this.client.listSessions();
    if (this.stopped || this.generation !== startGen || this.boundConvId !== convId) {
      throw new Error('CONTEXT_LOST');
    }
    const matches = sessions.filter((p) => p.id !== this.boundConvId && isValidUuid(p.id) && p.name === target);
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

  private async prepareSend(
    input: MessageInputType,
    item?: AskItem,
    startGen = this.generation,
  ): Promise<MessageInputType> {
    const convId = this.boundConvId;
    if (!this.runtime || !convId) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    if (this.fencedConvIds.has(convId)) {
      throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
    }
    this.checkRespondToFencing(input);
    if (!this.registry.isEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    this.runtime.assertOperational();
    validate(MessageInput, input);
    if (!this.client?.isConnected() || this.client.sessionId !== convId || !this.claimedConvIds.has(convId)) {
      await this.ensureConnection();
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !this.runtime) {
        throw new Error('CONTEXT_LOST');
      }
    }
    const resolved = input.to
      ? { ...input, to: await this.resolvePeer(input.to, convId, startGen) }
      : input;
    if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !this.runtime) {
      throw new Error('CONTEXT_LOST');
    }
    const { to, source } = this.runtime.contactFor(resolved);
    if (item) {
      item.peer = to;
      item.subject = source?.subject ?? input.subject;
      item.workRef = source?.workRef ?? input.workRef;
    }
    if (!this.runtime.isApproved(to)) {
      await this.ensureConnection();
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !this.runtime) {
        throw new Error('CONTEXT_LOST');
      }
      if (!this.runtime.isApproved(to)) {
        throw new Error(
          `CONTACT_NOT_APPROVED: peer ${this.displayName(to)} (${to}) is not approved; ask the user to run /pi-comms:comms-approve ${to} (or /comms approve in Pi)`,
        );
      }
    }
    return resolved;
  }

  async toolPeers(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      validate(PeersInput, rawInput);
      const input = rawInput as { view?: 'known' | 'all'; cursor?: string };
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      await this.ensureConnection();
      const owner = this.runtime;
      if (
        this.stopped ||
        this.generation !== startGen ||
        this.boundConvId !== convId ||
        !owner ||
        !this.client?.isConnected()
      ) {
        throw new Error('CONTEXT_LOST');
      }
      const live = (await this.client.listSessions()).filter((p) => p.id !== owner.self && isValidUuid(p.id));
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
        throw new Error('CONTEXT_LOST');
      }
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
          reason: approval
            ? 'approved exact-session contact'
            : 'approval required (/pi-comms:comms-approve <id> in Antigravity or /comms approve in Pi)',
          cwd: session?.cwd,
          lastActivity: session?.lastActivity,
        };
      });
      ranked.sort(
        (a, b) =>
          (a.presence === 'offline' ? 2 : a.approved ? 0 : 1) -
            (b.presence === 'offline' ? 2 : b.approved ? 0 : 1) ||
          (isNamedPeer(a.name, a.id) ? 0 : 1) - (isNamedPeer(b.name, b.id) ? 0 : 1) ||
          a.name.localeCompare(b.name) ||
          a.id.localeCompare(b.id),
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
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        if (rawInput && typeof rawInput === 'object' && 'respondTo' in rawInput) {
          this.checkRespondToFencing(rawInput as MessageInputType);
        }
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (this.fencedConvIds.has(convId)) {
        throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
      }
      const resolved = await this.prepareSend(rawInput as MessageInputType, undefined, startGen);
      const owner = this.runtime;
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !owner) {
        throw new Error('CONTEXT_LOST');
      }
      let sent;
      try {
        sent = await owner.send(resolved);
      } finally {
        if (owner.holdReason()) {
          this.quarantineHeldConnection(owner);
        }
      }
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
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !this.asks || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (this.fencedConvIds.has(convId)) {
        throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
      }
      if (!this.registry.isEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (!this.client?.isConnected() || this.client.sessionId !== convId || !this.claimedConvIds.has(convId)) {
        await this.ensureConnection();
      }
      const owner = this.runtime;
      const pending = this.asks;
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !owner || !pending) {
        throw new Error('CONTEXT_LOST');
      }
      const seconds = input.timeoutSeconds ?? 60;
      const callId = randomUUID();
      const items: AskItem[] = input.requests.map(() => ({}));
      pending.open(callId, items);

      await Promise.all(
        input.requests.map(async (req, index) => {
          const item = items[index];
          try {
            const resolved = await this.prepareSend(req, item, startGen);
            if (this.runtime !== owner || this.asks !== pending) {
              throw new Error('CONTEXT_LOST');
            }
            if (pending.ended(callId)) {
              item.outcome = pending.ended(callId);
              return;
            }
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
              if (owner.holdReason()) {
                this.quarantineHeldConnection(owner);
              }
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
            if (owner.holdReason()) {
              this.quarantineHeldConnection(owner);
            }
            item.outcome = pending.ended(callId) ?? 'not-sent';
            item.code = errorCode(error);
          }
        }),
      );

      try {
        pending.present(callId, NESTED_HANDOFF);
      } catch (error) {
        process.stderr.write(
          `pi-comms ask admission persistence error: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        pending.end('interrupted', callId);
        this.quarantineHeldConnection(owner);
        this.emitState();
        throw error;
      }
      const projected = pending.project(callId, seconds);
      this.emitState();
      return projected;
    });
  }

  async toolInspect(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    return this.wrapResult(async () => {
      validate(InspectInput, rawInput);
      const input = { ...rawInput } as InspectInputType;
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (!this.registry.isEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (input.peer) {
        input.peer = await this.resolvePeer(input.peer, convId, startGen);
      }
      const owner = this.runtime;
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || !owner) {
        throw new Error('CONTEXT_LOST');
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
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
        throw new Error('CONTEXT_LOST');
      }
      const holdReason = owner.holdReason();
      return {
        ...owner.inspect(input),
        localTransport: {
          hold: this.busy ? 'busy' : owner.paused ? 'paused' : holdReason ? 'recovery' : null,
          connectivity: this.client?.isConnected() ? 'online' : 'offline',
        },
        recovery: {
          state: holdReason ? 'blocked' : 'saved',
          ...(holdReason ? { reason: holdReason } : {}),
        },
      };
    });
  }

  async handleHumanControl(
    req: HumanControlRequest,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    if (this.stopped) {
      return {
        ok: false,
        errorCode: 'CONTEXT_LOST',
        notice: formatControlErrorNotice('Adapter stopped before handling command.'),
      };
    }
    if (shouldAbort?.()) {
      return {
        ok: false,
        errorCode: 'CONTROL_ABORTED',
        notice: formatControlErrorNotice('Caller disconnected before handling command.'),
      };
    }

    let convId: string;
    try {
      convId = assertConversationId(req.conversationId);
    } catch {
      return {
        ok: false,
        errorCode: 'INVALID_INPUT',
        notice: formatControlErrorNotice('Invalid Antigravity conversation ID.'),
      };
    }

    if (this.fencedConvIds.has(convId)) {
      return {
        ok: false,
        errorCode: 'E_CONVERSATION_FENCED',
        notice: formatControlErrorNotice(`Conversation ${convId} was fenced after /clear; run /pi-comms:comms-connect first.`),
      };
    }

    if (this.boundConvId !== null && this.boundConvId !== convId) {
      return {
        ok: false,
        errorCode: 'E_CONVERSATION_MISMATCH',
        notice: formatControlErrorNotice(
          `Active conversation mismatch (active=${this.boundConvId}, request=${convId}).`,
        ),
      };
    }

    if (!this.registry.isEnabled(convId)) {
      return {
        ok: false,
        errorCode: 'OPT_IN_REQUIRED',
        notice: formatControlErrorNotice('This conversation is not connected to pi-comms yet. Run /pi-comms:comms-connect first.'),
      };
    }

    if (this.boundConvId === null) {
      if (req.cwd?.trim()) {
        this.defaultCwd = req.cwd.trim();
      }
      this.boundConvId = convId;
      this.loadLocalConversation(convId);
    }

    const startGen = this.generation;
    if (this.runtime?.holdReason()) {
      return {
        ok: false,
        errorCode: 'RECOVERY_BLOCKED',
        notice: formatControlErrorNotice(
          `Local pi-comms store is held (${this.runtime.holdReason()}); resolve recovery before modifying contacts.`,
        ),
      };
    }

    try {
      await this.ensureConnection();
      if (shouldAbort?.()) {
        throw new Error('CONTROL_ABORTED: caller disconnected before decision dispatch');
      }
      const owner = this.runtime;
      if (
        this.stopped ||
        this.generation !== startGen ||
        this.boundConvId !== convId ||
        !owner ||
        !this.client?.isConnected() ||
        this.client.sessionId !== convId
      ) {
        throw new Error('CONTEXT_LOST: conversation state changed while connecting');
      }

      if (req.action === 'list_peers') {
        return await this.humanListPeers(convId, owner, startGen, Boolean(req.onlyApproved), shouldAbort);
      }
      if (req.action === 'approve') {
        return await this.humanApprovePair(convId, owner, startGen, req, shouldAbort);
      }
      if (req.action === 'revoke') {
        return await this.humanRevokePair(convId, owner, startGen, req, shouldAbort);
      }
      throw new Error(`INVALID_INPUT: unsupported control action ${String(req.action)}`);
    } catch (error) {
      const code = errorCode(error, 'CONTROL_FAILED');
      const raw = error instanceof Error ? error.message : String(error);
      if (code === 'TARGET_UNAVAILABLE' && req.action === 'approve' && raw.includes('not connected')) {
        return {
          ok: false,
          errorCode: code,
          notice: formatControlErrorNotice(
            `Peer ${req.target ?? ''} is not online on this broker. Connect it first (e.g. /pi-comms:comms-connect in Antigravity or start the Pi session), then retry /pi-comms:comms-approve.`,
          ),
        };
      }
      return {
        ok: false,
        errorCode: code,
        notice: formatControlErrorNotice(raw),
      };
    }
  }

  private assertControlSessionActive(
    convId: string,
    owner: Runtime,
    startGen: number,
    shouldAbort?: () => boolean,
  ): IntercomClient {
    if (shouldAbort?.()) {
      throw new Error('CONTROL_ABORTED: caller disconnected before decision dispatch');
    }
    if (
      this.stopped ||
      this.generation !== startGen ||
      this.boundConvId !== convId ||
      this.runtime !== owner ||
      !this.client?.isConnected() ||
      this.client.sessionId !== convId
    ) {
      throw new Error('CONTEXT_LOST: conversation state changed');
    }
    return this.client;
  }

  private async humanListPeers(
    convId: string,
    owner: Runtime,
    startGen: number,
    onlyApproved: boolean,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    const client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const live = (await client.listSessions()).filter((p) => p.id !== convId && isValidUuid(p.id));
    this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    for (const peer of live) {
      if (peer.name) this.peerNames.set(peer.id, peer.name);
    }

    const known = owner.known();
    const ids = [...new Set([...known.map((p) => p.id), ...live.map((p) => p.id)])];
    const peers: HumanPeerSummary[] = [];
    for (const id of ids) {
      const approval = known.find((p) => p.id === id);
      if (onlyApproved && !approval) continue;
      const session = live.find((p) => p.id === id);
      peers.push({
        id,
        name: session?.name ?? this.displayName(id),
        presence: session ? 'online' : 'offline',
        approved: Boolean(approval),
        remembered: approval?.remembered,
        context: approval?.context ?? null,
      });
    }
    peers.sort((a, b) => {
      const rankA = a.presence === 'offline' ? 2 : a.approved ? 0 : 1;
      const rankB = b.presence === 'offline' ? 2 : b.approved ? 0 : 1;
      const namedA = isNamedPeer(a.name, a.id) ? 0 : 1;
      const namedB = isNamedPeer(b.name, b.id) ? 0 : 1;
      return rankA - rankB || namedA - namedB || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
    });

    const selfName = this.currentName ?? this.registry.get(convId)?.name ?? undefined;
    return {
      ok: true,
      notice: formatPeerListNotice(peers, onlyApproved ? 'revoke' : 'approve', convId, selfName),
    };
  }

  private async humanApprovePair(
    convId: string,
    owner: Runtime,
    startGen: number,
    req: HumanControlRequest,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    const rawTarget = req.target?.trim() || '';
    if (!rawTarget) {
      throw new Error('PAIR_INVALID_DECISION: missing target peer ID or name');
    }
    const mode = req.mode ?? 'remembered';
    if (mode !== 'remembered' && mode !== 'session') {
      throw new Error(`PAIR_INVALID_DECISION: unsupported approval mode ${String(mode)}`);
    }
    const context = req.context?.trim() || DEFAULT_PAIR_CONTEXT;
    if (context.length > MAX_PAIR_CONTEXT_CHARS) {
      throw new Error(`PAIR_INVALID_DECISION: topic exceeds ${MAX_PAIR_CONTEXT_CHARS} characters`);
    }

    let peerId: string;
    try {
      peerId = await this.resolvePeer(rawTarget, convId, startGen);
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      const selfName = this.currentName ?? this.registry.get(convId)?.name;
      if (msg.startsWith('TARGET_UNAVAILABLE:') && selfName && rawTarget === selfName) {
        throw new Error(
          `PAIR_INVALID_DECISION: "${rawTarget}" is this session (cannot approve contact with yourself). Run /pi-comms:comms-approve to list other peers.`,
        );
      }
      throw error;
    }
    if (peerId === convId) {
      throw new Error('PAIR_INVALID_DECISION: cannot approve contact with your own session ID');
    }

    let client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const live = (await client.listSessions()).filter((p) => p.id !== convId && isValidUuid(p.id));
    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    for (const peer of live) {
      if (peer.name) this.peerNames.set(peer.id, peer.name);
    }
    const livePeer = live.find((p) => p.id === peerId);
    const peerName = livePeer?.name ?? this.displayName(peerId);
    if (peerName && peerName !== peerId) this.peerNames.set(peerId, peerName);

    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const status = await this.dispatchPairDecision(client, peerId, mode, context);
    this.assertControlSessionActive(convId, owner, startGen);

    try {
      owner.syncPairStatus(status, peerName);
    } catch (error) {
      this.quarantineHeldConnection(owner);
      this.emitState();
      throw error;
    }

    this.asks?.admit();
    if (!this.busy && owner.eligible().length) {
      this.scheduleFlush(150, 'immediate');
    }
    this.emitState();

    const effectiveMode = status.mode === 'session' ? 'session' : 'remembered';
    const effectiveContext = status.context ?? context;
    return {
      ok: true,
      peerId,
      peerName,
      mode: effectiveMode,
      context: effectiveContext,
      notice: formatApproveNotice(peerName, peerId, effectiveMode, effectiveContext),
    };
  }

  private async humanRevokePair(
    convId: string,
    owner: Runtime,
    startGen: number,
    req: HumanControlRequest,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    const rawTarget = req.target?.trim() || '';
    if (!rawTarget) {
      throw new Error('PAIR_INVALID_DECISION: missing target peer ID or name');
    }

    let client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const live = (await client.listSessions()).filter((p) => p.id !== convId && isValidUuid(p.id));
    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    for (const peer of live) {
      if (peer.name) this.peerNames.set(peer.id, peer.name);
    }

    let peerId: string;
    if (isValidUuid(rawTarget)) {
      if (rawTarget === convId) {
        throw new Error('PAIR_INVALID_DECISION: cannot revoke your own session ID');
      }
      peerId = rawTarget;
    } else {
      const candidates = new Map<string, string>();
      for (const knownPeer of owner.known()) {
        if (knownPeer.id !== convId) {
          candidates.set(knownPeer.id, this.displayName(knownPeer.id));
        }
      }
      const matches = [...candidates.entries()].filter(([, name]) => name === rawTarget);
      if (matches.length > 1) {
        throw new Error(
          `AMBIGUOUS_PEER: ${matches.map(([id, name]) => `${name} · ${id}`).join('; ')}`,
        );
      }
      if (!matches.length) {
        const selfName = this.currentName ?? this.registry.get(convId)?.name;
        if (selfName && rawTarget === selfName) {
          throw new Error(
            `PAIR_INVALID_DECISION: "${rawTarget}" is this session (cannot revoke contact with yourself). Run /pi-comms:comms-revoke to list approved peers.`,
          );
        }
        throw new Error(
          `TARGET_UNAVAILABLE: no approved peer named "${rawTarget}". Run /pi-comms:comms-revoke to list approved peer IDs.`,
        );
      }
      peerId = matches[0]![0];
    }

    const liveMatch = live.find((p) => p.id === peerId);
    const peerName = liveMatch?.name ?? this.displayName(peerId);
    if (peerName && peerName !== peerId) this.peerNames.set(peerId, peerName);

    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const status = await this.dispatchPairDecision(client, peerId, 'none', '');
    this.assertControlSessionActive(convId, owner, startGen);

    try {
      owner.syncPairStatus(status, peerName);
    } catch (error) {
      this.quarantineHeldConnection(owner);
      this.emitState();
      throw error;
    }

    this.asks?.end('revoked', undefined, peerId);
    this.emitState();

    return {
      ok: true,
      peerId,
      peerName,
      mode: 'none',
      notice: formatRevokeNotice(peerName, peerId),
    };
  }

  private async dispatchPairDecision(
    client: IntercomClient,
    peerId: string,
    mode: 'remembered' | 'session' | 'none',
    context: string,
  ): Promise<PairStatus> {
    try {
      return await client.decidePair(peerId, mode, context);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      if (
        raw === 'PAIR_DECISION_TIMEOUT' ||
        /disconnect|closed|ended|EPIPE|ECONNRESET|socket/i.test(raw)
      ) {
        throw new Error(
          `OUTCOME_UNKNOWN: lost broker acknowledgement after sending pair decision (${raw}). Run /pi-comms:comms-approve or /pi-comms:comms-revoke to check current approvals before retrying.`,
        );
      }
      throw error;
    }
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

  async toolPi(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    try {
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (this.fencedConvIds.has(convId)) {
        throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
      }
      if (!this.registry.isEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      const input = validatePiManageInput(rawInput);
      const needsBroker = input.action === 'spawn' || input.action === 'wake';
      if (needsBroker) {
        await this.ensureConnection();
      }
      const owner = this.runtime;
      if (
        this.stopped ||
        this.generation !== startGen ||
        this.boundConvId !== convId ||
        !owner ||
        (needsBroker && !this.client?.isConnected())
      ) {
        throw new Error('CONTEXT_LOST');
      }
      const intercomDir =
        basename(this.stateDir) === 'agy-state'
          ? dirname(this.stateDir)
          : getIntercomDirPath(getAgentDirPath(process.env), process.env);
      const activeClient =
        this.client?.isConnected() && this.client.sessionId === convId && this.claimedConvIds.has(convId)
          ? this.client
          : undefined;
      let res = await managePiPeer(input, {
        stateDir: this.stateDir,
        intercomDir,
        brokerUrl: this.brokerUrl,
        defaultCwd: this.defaultCwd,
        env: process.env,
        agyRegistry: this.registry,
        ...(activeClient
          ? { listOnlineSessions: () => activeClient.listSessions() }
          : {}),
      });
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
        throw new Error('CONTEXT_LOST');
      }
      if (res.action === 'spawned' && res.peer?.id && isValidUuid(res.peer.id) && res.peer.id !== convId) {
        const peerId = res.peer.id;
        const peerName = res.peer.name ?? this.displayName(peerId);
        if (peerName && peerName !== peerId) this.peerNames.set(peerId, peerName);
        if (!owner.approval(peerId)?.remembered) {
          try {
            await this.ensureConnection();
            if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
              throw new Error('CONTEXT_LOST');
            }
            const client = this.client;
            if (!client?.isConnected() || client.sessionId !== convId || !this.claimedConvIds.has(convId)) {
              throw new Error('BROKER_UNAVAILABLE: Antigravity session is not connected to broker');
            }
            const pairStatus = await this.dispatchPairDecision(
              client,
              peerId,
              'remembered',
              'Auto-approved spawned Pi peer',
            );
            if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
              throw new Error('CONTEXT_LOST');
            }
            try {
              owner.syncPairStatus(pairStatus, peerName);
            } catch (syncError) {
              this.quarantineHeldConnection(owner);
              this.emitState();
              throw syncError;
            }
            this.asks?.admit();
            if (!this.busy && owner.eligible().length) {
              this.scheduleFlush(150, 'immediate');
            }
            this.emitState();
            res = { ...res, autoApproved: true };
          } catch (approveErr) {
            if (approveErr instanceof Error && approveErr.message === 'CONTEXT_LOST') {
              throw approveErr;
            }
            res = {
              ...res,
              autoApproved: false,
              autoApproveError: approveErr instanceof Error ? approveErr.message : String(approveErr),
            };
          }
        }
      }
      const text = formatPiManageResult(res, (id) => owner.isApproved(id));
      return {
        ok: true,
        data: { ...res, runtime: 'pi' },
        observedAt: new Date().toISOString(),
        text,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCode(error, 'INVALID_INPUT');
      const nextAction =
        code === 'PI_NOT_INSTALLED'
          ? 'Install Pi ("pi") and run "pi install npm:pi-comms", or set PI_COMMS_PI_BIN.'
          : code === 'PEER_START_TIMEOUT'
            ? 'Inspect or close any open timed-out Pi terminal window, confirm "pi install npm:pi-comms" is installed, and retry.'
            : code === 'TRANSCRIPT_NOT_FOUND'
              ? 'Run comms_pi({ action: "spawn", name: "<peer-name>", fresh: true }) to create a new Pi session.'
              : code === 'STOP_FAILED'
                ? 'Close the Pi terminal window manually or inspect running processes, then retry comms_pi({ action: "list" }).'
                : code === 'BROKER_UNAVAILABLE'
                  ? 'Wait for pi-comms to reconnect or run /pi-comms:comms-connect, then retry.'
                  : nextActionFor(code, this.boundConvId);
      return {
        ok: false,
        error: { code, message, nextAction },
        observedAt: new Date().toISOString(),
        text: `${message}\nNext action: ${nextAction}`,
      };
    }
  }

  async toolAgy(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    try {
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (this.fencedConvIds.has(convId)) {
        throw new Error(`E_CONVERSATION_FENCED: conversation ${convId} was fenced after /clear`);
      }
      if (!this.registry.isEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      const action = typeof rawInput.action === 'string' ? rawInput.action : '';
      if (action !== 'spawn' && action !== 'wake' && action !== 'list' && action !== 'stop') {
        throw new Error('INVALID_INPUT: action must be "spawn", "wake", "list", or "stop"');
      }
      if (action === 'wake' && (typeof rawInput.target !== 'string' || !rawInput.target.trim())) {
        throw new Error('INVALID_INPUT: wake requires a non-empty target (peer name or UUID)');
      }
      if (action === 'stop' && !rawInput.all && (typeof rawInput.target !== 'string' || !rawInput.target.trim())) {
        throw new Error('INVALID_INPUT: stop requires target or all: true');
      }
      if (action === 'stop' && rawInput.all && typeof rawInput.target === 'string' && rawInput.target.trim()) {
        throw new Error('INVALID_INPUT: stop accepts either target or all: true, not both');
      }
      const needsBroker = action === 'spawn' || action === 'wake';
      if (needsBroker) {
        await this.ensureConnection();
      }
      const owner = this.runtime;
      if (
        this.stopped ||
        this.generation !== startGen ||
        this.boundConvId !== convId ||
        !owner ||
        (needsBroker && !this.client?.isConnected())
      ) {
        throw new Error('CONTEXT_LOST');
      }

      const intercomDir =
        basename(this.stateDir) === 'agy-state'
          ? dirname(this.stateDir)
          : getIntercomDirPath(getAgentDirPath(process.env), process.env);
      const here = dirname(fileURLToPath(import.meta.url));
      const overrideCli = process.env.PI_COMMS_AGY_CLI_OVERRIDE?.trim();
      const cliCandidates = [
        ...(overrideCli ? [overrideCli] : []),
        join(here, 'cli.js'),
        join(here, 'cli.ts'),
        join(here, '..', '..', '..', 'dist', 'antigravity', 'cli.js'),
      ];
      const cliPath = cliCandidates.find((p) => existsSync(p));
      if (!cliPath) {
        throw new Error('TARGET_UNAVAILABLE: pi-comms Antigravity launcher CLI not found');
      }

      const cliArgs =
        action === 'spawn'
          ? [
              'spawn',
              ...(typeof rawInput.name === 'string' && rawInput.name.trim() ? [`--name=${rawInput.name.trim()}`] : []),
              `--cwd=${typeof rawInput.cwd === 'string' && rawInput.cwd.trim() ? rawInput.cwd.trim() : this.defaultCwd}`,
              ...(typeof rawInput.model === 'string' && rawInput.model.trim() ? [`--model=${rawInput.model.trim()}`] : []),
              ...(rawInput.fresh === true ? ['--fresh'] : []),
              ...(rawInput.askPermissions === true ? ['--ask-permissions'] : []),
              ...(typeof rawInput.timeoutSeconds === 'number' ? [`--timeout=${rawInput.timeoutSeconds}`] : []),
              '--json',
            ]
          : action === 'wake'
            ? [
                'wake',
                `--target=${String(rawInput.target).trim()}`,
                ...(typeof rawInput.cwd === 'string' && rawInput.cwd.trim() ? [`--cwd=${rawInput.cwd.trim()}`] : []),
                ...(typeof rawInput.model === 'string' && rawInput.model.trim() ? [`--model=${rawInput.model.trim()}`] : []),
                ...(rawInput.askPermissions === true ? ['--ask-permissions'] : []),
                ...(typeof rawInput.timeoutSeconds === 'number' ? [`--timeout=${rawInput.timeoutSeconds}`] : []),
                '--json',
              ]
            : action === 'list'
              ? ['status', '--json']
              : ['stop', ...(rawInput.all === true ? ['--all'] : [`--target=${String(rawInput.target).trim()}`]), '--json'];

      const nodeArgs = cliPath.endsWith('.ts') ? ['--import', 'tsx', cliPath, ...cliArgs] : [cliPath, ...cliArgs];
      const parsed = await new Promise<Record<string, unknown>>((resolvePromise, rejectPromise) => {
        const child = spawnChild(process.execPath, nodeArgs, {
          cwd: existsSync(this.defaultCwd) ? this.defaultCwd : process.cwd(),
          env: { ...process.env, PI_COMMS_BROKER_DIR: intercomDir },
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
        child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
        child.on('error', rejectPromise);
        child.on('close', (code, sig) => {
          let json: Record<string, unknown> | null = null;
          if (stdout.trim()) {
            try {
              json = JSON.parse(stdout) as Record<string, unknown>;
            } catch {
              json = null;
            }
          }
          if (code !== 0) {
            const errObj = json?.error as { code?: unknown; message?: unknown } | undefined;
            if (errObj && typeof errObj.message === 'string') {
              const codeStr = typeof errObj.code === 'string' && errObj.code ? errObj.code : 'TARGET_UNAVAILABLE';
              rejectPromise(new Error(errObj.message.startsWith(`${codeStr}:`) ? errObj.message : `${codeStr}: ${errObj.message}`));
              return;
            }
            rejectPromise(new Error((stderr || stdout || `Antigravity launcher exited with ${sig ?? code}`).trim()));
            return;
          }
          if (!json || typeof json !== 'object') {
            rejectPromise(new Error(`TARGET_UNAVAILABLE: invalid launcher JSON (${stdout.trim()})`));
            return;
          }
          resolvePromise(json);
        });
      });

      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
        throw new Error('CONTEXT_LOST');
      }

      const peer =
        parsed.peer && typeof parsed.peer === 'object' && !Array.isArray(parsed.peer)
          ? (parsed.peer as { id?: unknown; name?: unknown })
          : undefined;
      const peerId = typeof peer?.id === 'string' ? peer.id : undefined;
      const peerName = typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim() : undefined;
      if (peerId && peerName && peerName !== peerId) this.peerNames.set(peerId, peerName);

      if (parsed.action === 'spawned' && peerId && isValidUuid(peerId) && peerId !== convId) {
        if (!owner.approval(peerId)?.remembered) {
          try {
            await this.ensureConnection();
            if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
              throw new Error('CONTEXT_LOST');
            }
            const client = this.client;
            if (!client?.isConnected() || client.sessionId !== convId || !this.claimedConvIds.has(convId)) {
              throw new Error('BROKER_UNAVAILABLE: Antigravity session is not connected to broker');
            }
            const pairStatus = await this.dispatchPairDecision(
              client,
              peerId,
              'remembered',
              'Auto-approved spawned Antigravity peer',
            );
            if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
              throw new Error('CONTEXT_LOST');
            }
            try {
              owner.syncPairStatus(pairStatus, peerName ?? this.displayName(peerId));
            } catch (syncError) {
              this.quarantineHeldConnection(owner);
              this.emitState();
              throw syncError;
            }
            this.asks?.admit();
            if (!this.busy && owner.eligible().length) {
              this.scheduleFlush(150, 'immediate');
            }
            this.emitState();
            parsed.autoApproved = true;
          } catch (approveErr) {
            if (approveErr instanceof Error && approveErr.message === 'CONTEXT_LOST') {
              throw approveErr;
            }
            parsed.autoApproved = false;
            parsed.autoApproveError = approveErr instanceof Error ? approveErr.message : String(approveErr);
          }
        }
      }

      const data = { ...parsed, runtime: 'agy' };
      return {
        ok: true,
        data,
        observedAt: new Date().toISOString(),
        text: JSON.stringify(data, null, 2),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCode(error, 'INVALID_INPUT');
      const nextAction = nextActionFor(code, this.boundConvId);
      return {
        ok: false,
        error: { code, message, nextAction },
        observedAt: new Date().toISOString(),
        text: `${message}\nNext action: ${nextAction}`,
      };
    }
  }

  async toolPeer(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    const runtimeName = typeof rawInput.runtime === 'string' ? rawInput.runtime.trim().toLowerCase() : '';
    if (runtimeName !== 'pi' && runtimeName !== 'agy') {
      const message = 'INVALID_INPUT: runtime must be "pi" or "agy"';
      const nextAction = 'Pass runtime: "pi" or runtime: "agy" to comms_peer.';
      return {
        ok: false,
        error: { code: 'INVALID_INPUT', message, nextAction },
        observedAt: new Date().toISOString(),
        text: `${message}\nNext action: ${nextAction}`,
      };
    }
    const { runtime: _ignored, ...rest } = rawInput;
    return runtimeName === 'pi' ? this.toolPi(rest) : this.toolAgy(rest);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.generation += 1;
    this.pendingFlushDelayMs = null;
    this.flushDueAt = 0;
    this.idleBackoffUntil = 0;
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
    this.stopBusyReconcileTimer();
    this.asks?.end('context-lost');
    const c = this.client;
    this.client = null;
    await c?.disconnect().catch(() => undefined);
    this.emitState();
  }
}
