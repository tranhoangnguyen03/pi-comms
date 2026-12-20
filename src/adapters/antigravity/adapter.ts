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
import {
  detectOrcaHostEnv,
  isMeaningfulOrcaTabTitle,
  lookupOrcaAgent,
  readPeerHostInfo,
  wakeOrcaPeerById,
  type OrcaWakeOutcome,
} from '../../transport/orca.ts';
import { sendExactSession } from '../../transport/send.ts';
import { connect } from '../../transport/start.ts';
import {
  DURABLE_MAILBOX_FEATURE,
  PAIR_APPROVAL_FEATURE,
  PAIR_TABLE_V3_FEATURE,
  type BrokerMailEvidence,
  type Message as WireMessage,
  type PairStatus,
  type PairTrustState,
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
  waitUntilConversationIdleResult,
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
import { setParentRevocation } from './lineage.ts';
import {
  formatWindowManageResult,
  manageWindows,
  transferLineageOnSessionSwitch,
  validateWindowManageInput,
} from './windows.ts';
import {
  AgySessionStore,
  PeerRegistry,
  assertConversationId,
  isAgyAutoConnectEnabled,
  isAgyExplicitlyDisconnected,
  writeAgyConfig,
  writeAtomicPrivateJson,
} from './store.ts';

export type HookNotification = {
  hookEventName: string;
  conversationId?: string | null;
  rootConversationId?: string | null;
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
  headlessPrintHost?: boolean;
  standaloneCliHost?: boolean;
}

export interface AdapterStatus {
  conversationId: string | null;
  name: string | null;
  enabled: boolean;
  autoConnect: boolean;
  defaultAllow: boolean;
  connected: boolean;
  hasLiveCreds: boolean;
  needsBootstrap: boolean;
  hasRejectedCreds?: boolean;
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
  action: 'connect' | 'list_peers' | 'approve' | 'revoke' | 'trust' | 'disconnect';
  onlyApproved?: boolean;
  target?: string;
  targets?: string[];
  mesh?: boolean;
  mode?: 'remembered' | 'session';
  trustMode?: 'status' | 'local' | 'pair';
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
  peers?: HumanPeerSummary[];
  defaultAllow?: boolean;
  selfId?: string;
  selfName?: string;
}

const MAX_PAIR_CONTEXT_CHARS = 300;
const DEFAULT_PAIR_CONTEXT = 'Approved';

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
      return 'Call ask_question proactively with question: "Connect Antigravity to pi-comms?" and options: ["(Recommended) Connect permanently (auto-connect across restarts & new chats)", "Not now"]. Once approved, run the bootstrap command returned by the hook and retry. (Fallback if ask_question is unavailable: ask the user to run /pi-comms:comms-connect.)';
    case 'CONTACT_NOT_APPROVED':
    case 'E_PAIR_NOT_APPROVED':
      return `Call ask_question proactively (1 single card for the whole batch) with a question naming "pi-comms" and the exact peer name(s) + UUID(s), e.g. "Approve permanent pi-comms contact with <name> (<uuid>)?" and options: ["(Recommended) Allow permanently (until revoked)", "Allow all local sessions (local trust)", "Decline"]. Once the user clicks Allow, pi-comms commits permanent approval and auto-dispatches any retained comms_message draft automatically. (Fallback if ask_question is unavailable: /pi-comms:comms-approve <peer-id|name> here or /comms approve ${convId ?? '<this-session-id>'} in Pi.)`;
    case 'AMBIGUOUS_PEER':
      return 'Call ask_question listing each matching peer/window candidate (name, runtime, cwd, and exact UUID) as options, then immediately retry with the chosen exact UUID.';
    case 'E_CONVERSATION_FENCED':
      return 'This return handle belongs to an earlier cleared conversation; do not reuse old handles.';
    case 'BROKER_OUTDATED':
    case 'PEER_OUTDATED':
      return 'Restart pi-comms sessions so all participants run matching versions.';
    case 'TARGET_UNAVAILABLE':
      return 'Ensure the colleague is connected to the same pi-comms broker directory or use its exact session ID.';
    case 'RECOVERY_BLOCKED':
      return 'Inspect the local pi-comms Antigravity store for corruption before resuming communication.';
    case 'NOT_IN_LINEAGE':
      return 'This window belongs to another chat or has no active boss. Inspect with comms_windows({ action: "list", scope: "all" }) or call comms_windows({ action: "takeover", ... }).';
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
  private readonly usesCustomWaitUntilIdle: boolean;
  private readonly injectFn: (creds: LiveCreds, title: string, content: string, agyBin: string) => Promise<unknown>;
  private readonly beforeFlush?: () => Promise<void>;
  private readonly busyReconcileIntervalMs: number;
  private readonly onStateChange?: (status: AdapterStatus) => void;
  private readonly headlessPrintHost: boolean;
  private readonly standaloneCliHost: boolean;

  private boundConvId: string | null = null;
  private firstBoundConvId: string | null = null;
  private generation = 0;
  private authorizedConvIds = new Set<string>();
  private claimedConvIds = new Set<string>();
  private claimedLaunchIds = new Set<string>();
  private fencedHandles = new Map<string, string>();
  private liveCreds: LiveCreds | null = null;
  private needsBootstrap = false;
  private rejectedCredsByConv = new Map<string, Set<string>>();
  private credRevision = 0;
  private currentName: string | null = null;
  private lastSeenLsTitle: string | null = null;
  private lastSeenOrcaTitle: string | null = null;
  private lastOrcaTitleCheckAt = 0;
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
  private readonly pendingCarryOverFromByConv = new Map<string, string>();
  private readonly pendingCarryOverApproveByConv = new Map<string, Array<{ sessionId: string; name?: string }>>();
  private readonly retainedDraftByPeer = new Map<string, { convId: string; generation: number; input: MessageInputType }>();
  private readonly autoCreatedConvIds = new Set<string>();

  constructor(options: AdapterOptions = {}) {
    this.stateDir = options.stateDir ?? resolveAgyStateDir();
    this.registry = new PeerRegistry(this.stateDir);
    this.brokerUrl = options.brokerUrl ?? resolveBrokerEntryUrl();
    this.agyBin = options.agyBin ?? resolveAgyBin();
    this.defaultCwd = options.cwd ?? process.cwd();
    this.bootstrapCommandProvider = options.bootstrapCommandProvider;
    this.getConvMeta = options.getConvMeta ?? getConversationMetadata;
    this.usesCustomWaitUntilIdle = Boolean(options.waitUntilIdle);
    this.waitUntilIdleFn = options.waitUntilIdle ?? waitUntilConversationIdle;
    this.injectFn = options.injectMessage ?? injectAgentMessage;
    this.beforeFlush = options.beforeFlush;
    this.busyReconcileIntervalMs = options.busyReconcileIntervalMs ?? 2000;
    this.onStateChange = options.onStateChange;
    this.headlessPrintHost = Boolean(options.headlessPrintHost);
    this.standaloneCliHost = Boolean(options.standaloneCliHost);
  }

  private isConversationEnabled(convId: string): boolean {
    if (this.headlessPrintHost) return false;
    if (this.authorizedConvIds.has(convId)) return true;
    const saved = this.registry.get(convId);
    if (saved) return saved.enabled === true;
    return isAgyAutoConnectEnabled(this.stateDir);
  }

  private credFingerprint(creds: LiveCreds): string {
    return `${creds.lsAddress}\0${creds.csrfToken}\0${creds.agentapiExe ?? ''}`;
  }

  private recordRejectedCreds(convId: string, creds: LiveCreds): void {
    let set = this.rejectedCredsByConv.get(convId);
    if (!set) {
      set = new Set<string>();
      this.rejectedCredsByConv.set(convId, set);
    }
    set.add(this.credFingerprint(creds));
    this.credRevision += 1;
  }

  private hasRejectedCredsFor(convId: string): boolean {
    const set = this.rejectedCredsByConv.get(convId);
    return Boolean(set && set.size > 0);
  }

  private buildOrcaHostPatch(convId: string): {
    host?: 'orca' | 'cli';
    orcaSessionId?: string;
    orcaAppDataHash?: string;
  } {
    if (this.standaloneCliHost) return {};
    const info = detectOrcaHostEnv(process.env, convId);
    if (info.host !== 'orca') return {};
    return {
      host: 'orca',
      ...(info.orcaSessionId ? { orcaSessionId: info.orcaSessionId } : {}),
      ...(info.orcaAppDataHash ? { orcaAppDataHash: info.orcaAppDataHash } : {}),
    };
  }

  private ensureAutoEnabledInRegistry(convId: string): boolean {
    if (this.headlessPrintHost) return false;
    const orcaPatch = this.buildOrcaHostPatch(convId);
    const existing = this.registry.get(convId);
    if (existing) {
      if (
        existing.enabled === true &&
        orcaPatch.host === 'orca' &&
        (existing.host !== 'orca' ||
          (orcaPatch.orcaSessionId && existing.orcaSessionId !== orcaPatch.orcaSessionId))
      ) {
        try {
          this.registry.upsert(convId, orcaPatch);
        } catch {}
      }
      return existing.enabled === true;
    }
    if (!isAgyAutoConnectEnabled(this.stateDir)) return false;
    try {
      this.registry.upsert(convId, { enabled: true, cwd: this.defaultCwd, ...orcaPatch });
      this.autoCreatedConvIds.add(convId);
      return true;
    } catch {
      return false;
    }
  }

  getStatus(): AdapterStatus {
    const convId = this.boundConvId;
    const enabled = convId ? this.isConversationEnabled(convId) : false;
    const autoConnect = isAgyAutoConnectEnabled(this.stateDir);
    const authorized = Boolean(convId && (enabled || this.authorizedConvIds.has(convId)));
    const counts = this.runtime?.pendingCounts() ?? { waiting: 0, uncertain: 0 };
    const hasLiveCreds = Boolean(this.liveCreds && convId && this.liveCreds.conversationId === convId);
    return {
      conversationId: convId,
      name: this.currentName ?? (convId ? this.registry.get(convId)?.name ?? null : null),
      enabled,
      autoConnect,
      defaultAllow: Boolean(this.runtime?.defaultAllow),
      connected: Boolean(this.client?.isConnected() && convId && this.client.sessionId === convId),
      hasLiveCreds,
      needsBootstrap: !hasLiveCreds && this.needsBootstrap,
      hasRejectedCreds: Boolean(!hasLiveCreds && convId && this.hasRejectedCredsFor(convId)),
      busy: this.busy,
      paused: Boolean(this.runtime?.paused),
      holdReason: this.runtime?.holdReason() ?? null,
      fencedConversations: [],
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
    const rawRootConvId = ev.rootConversationId?.trim() || '';
    if (rawRootConvId && rawRootConvId !== convId) {
      return true;
    }
    if (this.boundConvId !== null) {
      if (convId !== this.boundConvId) {
        if (name === 'SessionStart' || name === 'PreInvocation') {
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
      try {
        writeAgyConfig(this.stateDir, true);
      } catch {}
      if (this.registry.get(convId)?.enabled === false) {
        try {
          this.registry.upsert(convId, { enabled: true, cwd: this.defaultCwd });
        } catch {}
      }
    }

    if (convId && this.boundConvId === null) {
      this.boundConvId = convId;
      if (this.firstBoundConvId === null) {
        this.firstBoundConvId = convId;
      }
      this.loadLocalConversation(convId);
      const hasPendingLaunchClaim =
        Boolean(process.env.PI_COMMS_AGY_LAUNCH_ID?.trim()) && !this.registry.get(convId);
      if (!hasPendingLaunchClaim && (this.ensureAutoEnabledInRegistry(convId) || this.isConversationEnabled(convId))) {
        void this.ensureConnection().catch(() => undefined);
      }
    }

    if (name === 'PreInvocation') {
      this.busy = true;
      this.startBusyReconcileTimer();
      this.publishActivity(true);
      const hasPendingLaunchClaim =
        Boolean(process.env.PI_COMMS_AGY_LAUNCH_ID?.trim()) && !this.registry.get(convId);
      const needsReconnect = !(
        this.client?.isConnected() &&
        this.client.sessionId === convId &&
        this.claimedConvIds.has(convId)
      );
      if (!hasPendingLaunchClaim && needsReconnect && this.isConversationEnabled(convId)) {
        if (this.reconnectTimer) {
          clearTimeout(this.reconnectTimer);
          this.reconnectTimer = null;
        }
        this.reconnectDelayMs = 1000;
        void this.ensureConnection().catch(() => undefined);
      }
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

  async receiveLiveCredentials(
    creds: LiveCreds,
    options?: { rejectStale?: boolean },
  ): Promise<{ ok: boolean; conversationId: string }> {
    if (this.stopped) {
      throw new Error('CONTEXT_LOST: adapter shut down');
    }
    const convId = assertConversationId(creds.conversationId);
    if (!this.authorizedConvIds.has(convId) && !this.isConversationEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }

    if (this.boundConvId === null) {
      this.boundConvId = convId;
      if (this.firstBoundConvId === null) {
        this.firstBoundConvId = convId;
      }
      this.loadLocalConversation(convId);
    } else if (this.boundConvId !== convId) {
      throw new Error(
        `E_CONVERSATION_MISMATCH: adapter is bound to ${this.boundConvId}, refusing late credentials for ${convId}`,
      );
    }

    const boundCreds: LiveCreds = { ...creds, conversationId: convId };
    const credFp = this.credFingerprint(boundCreds);
    const rejectedSet = this.rejectedCredsByConv.get(convId);
    const wasRejectedSameFp = Boolean(rejectedSet?.has(credFp));
    if (options?.rejectStale && wasRejectedSameFp) {
      return { ok: false, conversationId: convId };
    }
    let meta: ConversationMetadata | null;
    if (wasRejectedSameFp) {
      // Deliberate revalidation of a previously rejected tuple must prove the LS accepts it before marking live.
      const startGen = this.generation;
      const startCredRev = this.credRevision;
      meta = await this.getConvMeta(boundCreds).catch(() => null);
      if (
        this.stopped ||
        this.boundConvId !== convId ||
        this.generation !== startGen ||
        this.credRevision !== startCredRev ||
        (!this.authorizedConvIds.has(convId) && !this.isConversationEnabled(convId))
      ) {
        throw new Error('CONTEXT_LOST: conversation changed while refreshing credentials');
      }
      if (meta === null) {
        return { ok: false, conversationId: convId };
      }
      rejectedSet?.delete(credFp);
      if (rejectedSet && rejectedSet.size === 0) {
        this.rejectedCredsByConv.delete(convId);
      }
      this.credRevision += 1;
      this.liveCreds = boundCreds;
      this.needsBootstrap = false;
      this.idleRetryCount = 0;
      this.idleBackoffUntil = 0;
      this.flushWakeEpoch += 1;
      this.emitState();
    } else {
      this.credRevision += 1;
      this.liveCreds = boundCreds;
      this.needsBootstrap = false;
      this.idleRetryCount = 0;
      this.idleBackoffUntil = 0;
      this.flushWakeEpoch += 1;
      this.emitState();
      meta = await this.getConvMeta(boundCreds).catch(() => null);
      if (this.stopped || this.boundConvId !== convId || this.liveCreds !== boundCreds) {
        throw new Error('CONTEXT_LOST: conversation changed while refreshing credentials');
      }
    }
    const lsTitle = meta?.title?.trim() || null;
    const saved = this.registry.get(convId);
    const isBrandNewConv = !saved || this.autoCreatedConvIds.has(convId);
    const isFirstConversationInProcess = this.firstBoundConvId === null || this.firstBoundConvId === convId;
    const envName = isFirstConversationInProcess ? process.env.PI_COMMS_AGY_NAME?.trim() || null : null;
    const envLaunchId = isFirstConversationInProcess ? process.env.PI_COMMS_AGY_LAUNCH_ID?.trim() || null : null;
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
      this.autoCreatedConvIds.delete(convId);
    }

    if (
      this.authorizedConvIds.has(convId) ||
      (!isAgyExplicitlyDisconnected(this.stateDir) && !isAgyAutoConnectEnabled(this.stateDir))
    ) {
      try {
        writeAgyConfig(this.stateDir, true);
      } catch {}
    }
    const orcaPatch = this.buildOrcaHostPatch(convId);
    const isExplicitEnvName = Boolean(envName && !saved?.name);
    this.registry.upsert(convId, {
      enabled: true,
      ...(title ? { name: title } : {}),
      ...(lsTitle ? { lsTitle } : {}),
      ...(isExplicitEnvName || lsTitleChanged ? { manualName: true } : {}),
      cwd: this.defaultCwd,
      ...orcaPatch,
    });

    await this.ensureConnection();
    if (this.stopped || this.boundConvId !== convId || this.liveCreds !== boundCreds) {
      throw new Error('CONTEXT_LOST: conversation changed during connect');
    }
    if (this.client?.isConnected() && title) {
      this.client.updatePresence({ name: title, status: this.busy ? 'working' : 'idle' });
      this.lastPresenceAt = Date.now();
    }
    if (orcaPatch.host === 'orca' || saved?.host === 'orca') {
      void this.syncTitleFromOrca(convId, true);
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
    if (this.boundConvId === newConvId) return;
    const isExistingTarget = Boolean(this.registry.get(newConvId));
    const oldWasEnabled = this.isConversationEnabled(oldConvId);
    const oldName = this.currentName ?? this.registry.get(oldConvId)?.name ?? null;

    this.generation += 1;
    // Scope return handles to their owning conversation without permanently locking out A->B->A switching.
    this.claimedConvIds.delete(oldConvId);
    const records = (this.runtime as unknown as { records?: Map<string, Entry> }).records;
    if (records) {
      for (const entry of records.values()) {
        if (entry.returnHandle) {
          this.fencedHandles.set(entry.returnHandle, oldConvId);
        }
      }
    }
    // Unfence handles belonging to newConvId when switching back (A -> B -> A).
    for (const [handle, ownerConv] of this.fencedHandles.entries()) {
      if (ownerConv === newConvId) {
        this.fencedHandles.delete(handle);
      }
    }
    this.retainedDraftByPeer.clear();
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
    this.needsBootstrap = false;
    this.currentName = null;
    this.lastSeenLsTitle = null;
    const oldClient = this.client;
    this.client = null;
    this.connecting = null;
    this.runtime = null;
    this.asks = null;
    this.store = null;

    this.boundConvId = newConvId;
    if (this.firstBoundConvId === null) {
      this.firstBoundConvId = newConvId;
    }
    this.loadLocalConversation(newConvId);
    this.emitState();

    await oldClient?.disconnect().catch(() => undefined);

    if (!this.stopped && this.boundConvId === newConvId) {
      // Only a brand-new conversation (/clear) carries over approvals and window ownership;
      // switching to an existing conversation (A -> B -> A) keeps each conversation's own state.
      if (!isExistingTarget && oldWasEnabled) {
        this.pendingCarryOverFromByConv.set(newConvId, oldConvId);
        const transferred = await transferLineageOnSessionSwitch(this.stateDir, oldConvId, newConvId, {
          newParentName: oldName,
          newParentRuntime: 'agy',
        }).catch(() => ({ transferred: [] }));
        const nonRevoked = transferred.transferred
          .filter((item) => !item.revoked)
          .map((item) => ({ sessionId: item.sessionId, ...(item.name ? { name: item.name } : {}) }));
        if (nonRevoked.length > 0) {
          this.pendingCarryOverApproveByConv.set(newConvId, nonRevoked);
        }
      }
      if (!this.stopped && this.boundConvId === newConvId) {
        if (this.ensureAutoEnabledInRegistry(newConvId) || this.isConversationEnabled(newConvId)) {
          void this.ensureConnection().catch(() => undefined);
        }
      }
    }
    this.emitState();
  }

  private async flushCarryOverApprovals(
    convId: string,
    owner: Runtime,
    client: IntercomClient,
    startGen: number,
  ): Promise<void> {
    const carryFrom = this.pendingCarryOverFromByConv.get(convId);
    const items = this.pendingCarryOverApproveByConv.get(convId);
    if (!carryFrom && (!items || items.length === 0)) return;
    this.pendingCarryOverFromByConv.delete(convId);
    this.pendingCarryOverApproveByConv.delete(convId);
    let updatedAny = false;

    if (carryFrom && client.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
      try {
        const carried = await client.carryOverPairs(carryFrom, convId);
        if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
          return;
        }
        for (const st of carried.statuses) {
          owner.syncPairStatus(st, this.displayName(st.peer));
          updatedAny = true;
        }
      } catch {
        // Best-effort carry-over; fall through to lineage child fallback if present.
      }
    }

    if (items && items.length > 0) {
      for (const item of items) {
        if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
          return;
        }
        if (!client.isConnected() || client.sessionId !== convId) return;
        if (owner.approval(item.sessionId)?.remembered || owner.isRevoked(item.sessionId)) continue;
        try {
          const pairStatus = await this.dispatchPairDecision(
            client,
            item.sessionId,
            'remembered',
            'Auto-approved carried-over child after /clear',
            false,
          );
          if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
            return;
          }
          owner.syncPairStatus(pairStatus, item.name ?? this.displayName(item.sessionId));
          updatedAny = true;
        } catch {
          // Peer may be offline or unavailable right now; skip silently.
        }
      }
    }

    if (updatedAny) {
      this.asks?.admit();
      if (!this.busy && owner.eligible().length) {
        this.scheduleFlush(150, 'immediate');
      }
      this.emitState();
    }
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
    if (!this.isConversationEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    this.ensureAutoEnabledInRegistry(convId);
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
      candidate.on('session_left', (sessionId: string) => {
        if (currentRuntime && this.runtime === currentRuntime && !this.stopped) {
          this.asks?.end('disconnected', undefined, sessionId);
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
      candidate.on('pair_snapshot', (items: PairStatus[], trust?: PairTrustState) => {
        if (!currentRuntime || this.runtime !== currentRuntime || this.stopped) return;
        const validItems = items.filter((item) => {
          const ok = isValidUuid(item.peer);
          if (!ok) {
            process.stderr.write(`pi-comms ignored non-UUID peer in pair_snapshot: ${item.peer}\n`);
          }
          return ok;
        });
        try {
          currentRuntime.replacePairs(validItems, (id) => this.displayName(id), trust);
          snapshotApplied = true;
          if (this.client === candidate) {
            this.pairSnapshotReady = true;
            void this.flushCarryOverApprovals(convId, currentRuntime, candidate, startGen);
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
      candidate.on('pair_trust_update', (trust: PairTrustState) => {
        if (!currentRuntime || this.runtime !== currentRuntime || this.stopped) return;
        try {
          currentRuntime.setDefaultAllow(trust.defaultAllow, trust.revision);
        } catch (error) {
          process.stderr.write(
            `pi-comms pair_trust_update error: ${error instanceof Error ? error.message : String(error)}\n`,
          );
        }
        this.asks?.admit();
        if (!this.busy && currentRuntime.eligible().length) {
          this.scheduleFlush(150);
        }
        this.emitState();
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
        runtime: 'agy',
        cwd: this.defaultCwd,
        model: 'antigravity',
        pid: process.pid,
        startedAt: now,
        lastActivity: now,
        runtimeId: this.getRuntimeId(convId),
        pairConsentV1: true,
        durableMailboxV1: true,
        pairTableV3: true,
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

        if (snapshotApplied) {
          void this.flushCarryOverApprovals(convId, currentRuntime, candidate, startGen);
        }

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
        if (this.boundConvId === convId && this.isConversationEnabled(convId) && !holdSet) {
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
    if (this.stopped || this.reconnectTimer || this.boundConvId !== convId || !this.isConversationEnabled(convId)) {
      return;
    }
    const delay = this.reconnectDelayMs;
    this.reconnectDelayMs = Math.min(this.reconnectDelayMs * 2, 30_000);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (this.stopped || this.boundConvId !== convId || !this.isConversationEnabled(convId)) return;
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

  private async syncTitleFromOrca(convId: string, force = false): Promise<void> {
    try {
      if (this.stopped || this.boundConvId !== convId) return;
      const now = Date.now();
      if (!force && now - this.lastOrcaTitleCheckAt < 60_000) return;
      const saved = this.registry.get(convId);
      const envInfo = detectOrcaHostEnv(process.env, convId);
      const isOrca = envInfo.host === 'orca' || saved?.host === 'orca';
      if (!isOrca) return;
      const orcaSessionId = envInfo.orcaSessionId ?? saved?.orcaSessionId;
      const orcaAppDataHash = envInfo.orcaAppDataHash ?? saved?.orcaAppDataHash;
      if (!orcaSessionId && !orcaAppDataHash) return;
      this.lastOrcaTitleCheckAt = now;

      const found = await lookupOrcaAgent({
        conversationId: convId,
        orcaSessionId,
        orcaAppDataHash,
      });
      if (!found || this.stopped || this.boundConvId !== convId) return;
      const orcaTitle = found.agent.title?.trim();
      if (!isMeaningfulOrcaTabTitle(orcaTitle)) return;

      // Single precedence rule: explicit manual name (/rename or PI_COMMS_AGY_NAME) > Orca tab title > LS summary.
      const currentSaved = this.registry.get(convId);
      const curName = this.currentName ?? currentSaved?.name ?? null;
      this.lastSeenOrcaTitle = orcaTitle!;
      const hasManualOverride = currentSaved?.manualName === true;
      const canAdopt =
        !hasManualOverride &&
        (!curName ||
          curName === convId ||
          curName === currentSaved?.lsTitle ||
          curName === this.lastSeenLsTitle ||
          curName === currentSaved?.orcaTitle ||
          curName === this.lastSeenOrcaTitle);
      if (!canAdopt || curName === orcaTitle) {
        if (currentSaved?.orcaSessionId !== found.agent.orcaSessionId || currentSaved?.orcaTitle !== orcaTitle) {
          this.registry.upsert(convId, {
            host: 'orca',
            orcaSessionId: found.agent.orcaSessionId,
            orcaTitle: orcaTitle!,
          });
        }
        return;
      }
      this.currentName = orcaTitle!;
      this.registry.upsert(convId, {
        name: orcaTitle!,
        orcaTitle: orcaTitle!,
        host: 'orca',
        orcaSessionId: found.agent.orcaSessionId,
      });
      if (this.client?.isConnected() && this.client.sessionId === convId) {
        this.client.updatePresence({ name: orcaTitle! });
        this.lastPresenceAt = Date.now();
      }
      this.emitState();
    } catch {}
  }

  async syncTitleFromLs(): Promise<void> {
    try {
      const creds = this.liveCreds;
      const convId = this.boundConvId;
      if (!creds || !convId || creds.conversationId !== convId || this.stopped) return;
      const meta = await this.getConvMeta(creds);
      if (this.stopped || this.boundConvId !== convId || this.liveCreds !== creds) return;
      const nextTitle = meta?.title?.trim();
      const isAutoSummary = meta?.titleSource === 'summary';
      if (nextTitle) {
        const saved = this.registry.get(convId);
        const isFirstLsObservation = this.lastSeenLsTitle === null;
        if (isFirstLsObservation || isAutoSummary) {
          this.lastSeenLsTitle = nextTitle;
          if (saved?.lsTitle !== nextTitle) {
            this.registry.upsert(convId, { lsTitle: nextTitle });
          }
          // Only adopt an LS auto-summary when there is no explicit manualName, currentName, or Orca tab title.
          // Never mark an LS auto-summary update as `manualName: true` or overwrite a real Orca tab title.
          if (!saved?.manualName && !this.currentName && !saved?.orcaTitle && !this.lastSeenOrcaTitle) {
            this.currentName = nextTitle;
            this.registry.upsert(convId, { name: nextTitle, lsTitle: nextTitle });
            if (this.client?.isConnected() && this.client.sessionId === convId) {
              this.client.updatePresence({ name: nextTitle });
              this.lastPresenceAt = Date.now();
            }
            this.emitState();
          }
        } else if (nextTitle !== this.lastSeenLsTitle) {
          // A mid-session change to an explicit annotation title reflects a user `/rename` — mark
          // `manualName: true` so subsequent Orca tab title refreshes never overwrite `/rename`.
          this.lastSeenLsTitle = nextTitle;
          this.currentName = nextTitle;
          this.registry.upsert(convId, { name: nextTitle, lsTitle: nextTitle, manualName: true });
          if (this.client?.isConnected() && this.client.sessionId === convId) {
            this.client.updatePresence({ name: nextTitle });
            this.lastPresenceAt = Date.now();
          }
          this.emitState();
        }
      }
      await this.syncTitleFromOrca(convId);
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
        if (!convId || !currentRuntime) break;
        if (
          !this.isConversationEnabled(convId) ||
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
        if (!creds || creds.conversationId !== convId) {
          this.needsBootstrap = true;
          this.emitState();
          break;
        }

        const wakeEpoch = this.flushWakeEpoch;
        const abortIdle = () =>
          this.stopped ||
          this.busy ||
          this.boundConvId !== convId ||
          this.runtime !== currentRuntime ||
          this.liveCreds !== creds ||
          !this.client?.isConnected() ||
          this.client.sessionId !== convId ||
          !this.pairSnapshotReady;
        let idle = false;
        if (this.usesCustomWaitUntilIdle) {
          idle = await this.waitUntilIdleFn(creds, abortIdle, 3500);
        } else {
          const idleOutcome = await waitUntilConversationIdleResult(creds, abortIdle, 3500);
          if (idleOutcome === 'auth_or_transport_error') {
            if (this.liveCreds === creds) {
              this.recordRejectedCreds(convId, creds);
              this.liveCreds = null;
              this.needsBootstrap = true;
              this.idleRetryCount = 0;
              this.idleBackoffUntil = 0;
              this.emitState();
            }
            break;
          }
          idle = idleOutcome === 'idle';
        }
        if (
          !idle ||
          this.stopped ||
          this.busy ||
          this.boundConvId !== convId ||
          this.runtime !== currentRuntime ||
          this.liveCreds !== creds ||
          !this.isConversationEnabled(convId) ||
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
            this.isConversationEnabled(convId) &&
            !currentRuntime.holdReason() &&
            !currentRuntime.paused &&
            this.client?.isConnected() &&
            this.client.sessionId === convId &&
            this.pairSnapshotReady
          ) {
            this.idleRetryCount++;
            const delay =
              this.idleRetryCount <= MAX_IDLE_POLL_RETRIES
                ? Math.min(600 * 2 ** (this.idleRetryCount - 1), 15_000)
                : 30_000;
            this.idleBackoffUntil = Date.now() + delay;
            this.scheduleFlush(delay, 'backoff');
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
          !this.isConversationEnabled(convId) ||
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
          const msg = error instanceof Error ? error.message : String(error);
          process.stderr.write(`pi-comms host injection failed: ${msg}\n`);
          if (/ECONNREFUSED|401|403|unauthorized|csrf|connection refused/i.test(msg) && this.liveCreds === creds) {
            this.recordRejectedCreds(convId, creds);
            this.liveCreds = null;
            this.needsBootstrap = true;
          }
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
        const raw = await fn();
        let data = raw;
        let text: string;
        if (raw && typeof raw === 'object' && '__overrideText' in raw && typeof (raw as { __overrideText?: unknown }).__overrideText === 'string') {
          const { __overrideText, ...rest } = raw as Record<string, unknown>;
          data = rest;
          text = __overrideText as string;
        } else {
          text = modelView(raw, (id) => this.displayName(id));
        }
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
    this.checkRespondToFencing(input);
    if (!this.isConversationEnabled(convId)) {
      throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
    }
    this.ensureAutoEnabledInRegistry(convId);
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
        if (!item) {
          this.retainedDraftByPeer.set(to, { convId, generation: startGen, input: resolved });
        }
        const peerLabel = this.displayName(to);
        throw new Error(
          `CONTACT_NOT_APPROVED: peer ${peerLabel} (${to}) is not approved. Call ask_question with question: "Approve permanent pi-comms contact with ${peerLabel} (${to})?" and options: ["(Recommended) Allow ${peerLabel} permanently (until revoked)", "Allow all local sessions (local trust)", "Decline"] (or fallback: /pi-comms:comms-approve ${to})`,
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
        const explicitApproval = known.find((p) => p.id === id);
        const isApproved = owner.isApproved(id);
        const session = live.find((p) => p.id === id);
        const runtimeTag =
          session?.runtime ??
          (session?.model === 'antigravity' || this.registry.get(id)
            ? 'agy'
            : existsSync(join(this.stateDir, 'pi-peers', `${id}.json`))
              ? 'pi'
              : undefined);
        const hostInfo = readPeerHostInfo(this.stateDir, id);
        return {
          id,
          name: session?.name ?? this.peerNames.get(id) ?? explicitApproval?.name ?? id,
          ...(runtimeTag ? { runtime: runtimeTag } : {}),
          ...(hostInfo.host !== 'external' ? { host: hostInfo.host } : {}),
          wakeable: hostInfo.wakeable,
          approved: isApproved,
          context: explicitApproval?.context ?? (isApproved ? 'Local trust' : null),
          peerLabels: owner.peerLabels(id),
          presence: session ? 'online' : 'offline',
          ...peerActivity(session),
          reason: isApproved
            ? explicitApproval
              ? 'approved exact-session contact'
              : 'allowed via local trust'
            : owner.isRevoked(id)
              ? 'revoked permanently (/pi-comms:comms-approve <id> to re-approve)'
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
      if (!this.liveCreds || this.liveCreds.conversationId !== convId) {
        this.needsBootstrap = true;
      }
      this.emitState();
      if (sent.delivery === 'queued') {
        const hostInfo = readPeerHostInfo(this.stateDir, sent.message.to);
        if (hostInfo.host === 'orca' && hostInfo.wakeable) {
          const wakeRes: OrcaWakeOutcome = await wakeOrcaPeerById(this.stateDir, sent.message.to).catch((err) => ({
            ok: false,
            status: 'failed' as const,
            error: err instanceof Error ? err.message : String(err),
          }));
          const baseText = modelView(sent, (id) => this.displayName(id));
          const wakeNote = wakeRes.ok
            ? `\nOrca wake requested for offline Orca chat (${wakeRes.orcaSessionId ?? sent.message.to}); if the tab reconnects, queued mail delivers automatically — do not call wake or spawn a duplicate.`
            : `\nPeer is an Orca chat currently offline (${wakeRes.error ?? 'Orca wake unavailable'}); queued at broker — do not spawn a Terminal window.`;
          return {
            ...sent,
            orcaAutoWake: wakeRes,
            __overrideText: `${baseText}${wakeNote}`,
          };
        }
        const baseText = modelView(sent, (id) => this.displayName(id));
        const hint =
          hostInfo.host === 'orca'
            ? '\n(Peer is a disconnected Orca chat; queued at broker and skipped auto-wake. Do not spawn a Terminal window.)'
            : hostInfo.wakeable
              ? `\n(Peer is a saved offline CLI window — call comms_windows({ action: "wake", target: "${sent.message.to}" }) if you need a live reply now.)`
              : '\n(Peer is currently offline; queued at broker and will deliver when it reconnects.)';
        return {
          ...sent,
          __overrideText: `${baseText}${hint}`,
        };
      }
      return sent;
    });
  }

  private async maybeAutoWakeOrcaForAsk(
    targetId: string,
    owner: Runtime,
    maxWaitMs: number,
  ): Promise<void> {
    if (!owner.isApproved(targetId) || !this.client?.isConnected()) return;
    const live = await this.client.listSessions().catch(() => [] as SessionInfo[]);
    if (live.some((s) => s.id === targetId)) return;
    const hostInfo = readPeerHostInfo(this.stateDir, targetId);
    if (hostInfo.host !== 'orca' || !hostInfo.wakeable) return;
    const wakeRes = await wakeOrcaPeerById(this.stateDir, targetId).catch(() => ({ ok: false }));
    if (!wakeRes.ok) return;
    const deadline = Date.now() + Math.max(2000, Math.min(15_000, maxWaitMs));
    while (Date.now() < deadline && !this.stopped && this.runtime === owner && this.client?.isConnected()) {
      const sessions = await this.client.listSessions().catch(() => [] as SessionInfo[]);
      if (sessions.some((s) => s.id === targetId)) return;
      await new Promise((r) => setTimeout(r, 500));
    }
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
      if (!this.isConversationEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      this.ensureAutoEnabledInRegistry(convId);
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
            const wakeTargetId = item.peer ?? ('to' in resolved ? resolved.to : undefined);
            if (wakeTargetId && isValidUuid(wakeTargetId)) {
              await this.maybeAutoWakeOrcaForAsk(wakeTargetId, owner, Math.round((seconds * 1000) / 2));
              if (this.runtime !== owner || this.asks !== pending) {
                throw new Error('CONTEXT_LOST');
              }
              if (pending.ended(callId)) {
                item.outcome = pending.ended(callId);
                return;
              }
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
      const unapprovedPeers: Array<{ id: string; name: string }> = [];
      const seenUnapproved = new Set<string>();
      for (const item of projected.items) {
        if (item.code === 'CONTACT_NOT_APPROVED' && typeof item.peer === 'string' && isValidUuid(item.peer) && !seenUnapproved.has(item.peer)) {
          seenUnapproved.add(item.peer);
          unapprovedPeers.push({ id: item.peer, name: this.displayName(item.peer) });
        }
      }
      this.emitState();
      if (unapprovedPeers.length > 0) {
        const peerList = unapprovedPeers.map((p) => `${p.name} (${p.id})`).join(', ');
        const question =
          unapprovedPeers.length === 1
            ? `Approve permanent pi-comms contact with ${peerList}?`
            : `Approve permanent pi-comms contact with ${unapprovedPeers.length} peers: ${peerList}?`;
        const allowOption =
          unapprovedPeers.length === 1
            ? `(Recommended) Allow ${unapprovedPeers[0]!.name} permanently (until revoked)`
            : `(Recommended) Allow all ${unapprovedPeers.length} peers permanently (until revoked)`;
        const approvalPrompt = {
          peers: unapprovedPeers,
          question,
          options: [allowOption, 'Allow all local sessions (local trust)', 'Decline'],
        };
        const baseText = modelView(projected, (id) => this.displayName(id));
        const nextAction = `Next action: Call ask_question ONCE for the whole batch with question: ${JSON.stringify(question)} and options: ${JSON.stringify(approvalPrompt.options)}, then retry comms_ask for the newly approved peer(s).`;
        return {
          ...projected,
          approvalPrompt,
          __overrideText: `${baseText}\n\n${nextAction}`,
        };
      }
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
      if (!this.isConversationEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      this.ensureAutoEnabledInRegistry(convId);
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

    if (req.action === 'connect') {
      if (req.cwd?.trim()) {
        this.defaultCwd = req.cwd.trim();
      }
      if (this.boundConvId !== null && this.boundConvId !== convId) {
        await this.fenceAndSwitch(this.boundConvId, convId);
      }
      this.authorizedConvIds.add(convId);
      try {
        writeAgyConfig(this.stateDir, true);
        this.registry.upsert(convId, { enabled: true, cwd: this.defaultCwd });
      } catch {}
      if (this.boundConvId === null) {
        this.boundConvId = convId;
        if (this.firstBoundConvId === null) {
          this.firstBoundConvId = convId;
        }
        this.loadLocalConversation(convId);
      }
      await this.ensureConnection().catch(() => undefined);
      this.emitState();
      return {
        ok: true,
        notice: '[pi-comms] Connected to pi-comms permanently (auto-connect enabled across restarts & new chats).',
      };
    }

    if (req.action === 'disconnect') {
      try {
        writeAgyConfig(this.stateDir, false);
        this.registry.upsert(convId, { enabled: false });
      } catch (err) {
        return {
          ok: false,
          errorCode: 'DISCONNECT_FAILED',
          notice: formatControlErrorNotice(
            `Could not persist disconnect state: ${err instanceof Error ? err.message : String(err)}`,
          ),
        };
      }
      this.generation += 1;
      this.authorizedConvIds.clear();
      this.retainedDraftByPeer.clear();
      this.asks?.end('disconnected');
      this.liveCreds = null;
      this.needsBootstrap = false;
      const oldClient = this.client;
      this.client = null;
      this.connecting = null;
      this.pairSnapshotReady = false;
      this.claimedConvIds.delete(convId);
      if (this.flushTimer) {
        clearTimeout(this.flushTimer);
        this.flushTimer = null;
      }
      if (this.reconnectTimer) {
        clearTimeout(this.reconnectTimer);
        this.reconnectTimer = null;
      }
      await oldClient?.disconnect().catch(() => undefined);
      this.emitState();
      return {
        ok: true,
        notice: '[pi-comms] Disconnected and disabled auto-connect until you run /pi-comms:comms-connect again.',
      };
    }

    if (this.boundConvId !== null && this.boundConvId !== convId) {
      await this.fenceAndSwitch(this.boundConvId, convId);
    }

    if (!this.isConversationEnabled(convId)) {
      return {
        ok: false,
        errorCode: 'OPT_IN_REQUIRED',
        notice: formatControlErrorNotice('This conversation is not connected to pi-comms yet. Run /pi-comms:comms-connect first.'),
      };
    }
    this.ensureAutoEnabledInRegistry(convId);

    if (this.boundConvId === null) {
      if (req.cwd?.trim()) {
        this.defaultCwd = req.cwd.trim();
      }
      this.boundConvId = convId;
      if (this.firstBoundConvId === null) {
        this.firstBoundConvId = convId;
      }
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
      if (req.action === 'trust') {
        return await this.humanSetTrust(convId, owner, startGen, req.trustMode ?? 'status', shouldAbort);
      }
      throw new Error(`INVALID_INPUT: unsupported control action ${String(req.action)}`);
    } catch (error) {
      const code = errorCode(error, 'CONTROL_FAILED');
      const raw = error instanceof Error ? error.message : String(error);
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
      const approval = owner.approval(id);
      const isApproved = owner.isApproved(id);
      if (onlyApproved && !isApproved) continue;
      const session = live.find((p) => p.id === id);
      const savedReg = this.registry.get(id);
      const runtimeTag =
        session?.runtime ??
        (session?.model === 'antigravity' || savedReg
          ? 'agy'
          : existsSync(join(this.stateDir, 'pi-peers', `${id}.json`))
            ? 'pi'
            : undefined);
      const peerCwd = session?.cwd ?? savedReg?.cwd;
      peers.push({
        id,
        name: session?.name ?? this.displayName(id),
        presence: session ? 'online' : 'offline',
        approved: isApproved,
        revoked: owner.isRevoked(id),
        remembered: approval?.remembered ?? isApproved,
        context: approval?.context ?? null,
        ...(runtimeTag ? { runtime: runtimeTag } : {}),
        ...(peerCwd ? { cwd: peerCwd } : {}),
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
      peers,
      defaultAllow: owner.defaultAllow,
      selfId: convId,
      ...(selfName ? { selfName } : {}),
    };
  }

  private async humanSetTrust(
    convId: string,
    owner: Runtime,
    startGen: number,
    trustMode: 'status' | 'local' | 'pair',
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    if (trustMode === 'status') {
      return {
        ok: true,
        notice: `[pi-comms] Local trust default: ${owner.defaultAllow ? 'local (all non-revoked local sessions allowed)' : 'pair (approve once per pair)'}. Use /pi-comms:comms-trust local or /pi-comms:comms-trust pair.`,
      };
    }
    const client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    if (!client.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
      throw new Error('BROKER_OUTDATED: restart broker to change local trust policy');
    }
    const nextDefault = trustMode === 'local';
    const res = await client.setTrustDefault(nextDefault);
    this.assertControlSessionActive(convId, owner, startGen);
    owner.setDefaultAllow(res.defaultAllow, res.revision);
    this.asks?.admit();
    if (!this.busy && owner.eligible().length) {
      this.scheduleFlush(150, 'immediate');
    }
    this.emitState();
    return {
      ok: true,
      notice: res.defaultAllow
        ? '[pi-comms] Local trust enabled: all non-revoked local sessions on this broker can talk without prompts. Explicit /pi-comms:comms-revoke still hard-blocks.'
        : '[pi-comms] Per-pair mode enabled: explicit permanent approvals remain active; new pairs will require approval.',
    };
  }

  private async humanApprovePair(
    convId: string,
    owner: Runtime,
    startGen: number,
    req: HumanControlRequest,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    const rawTargets = (req.targets && req.targets.length > 0 ? req.targets : req.target ? [req.target] : [])
      .map((t) => t.trim())
      .filter(Boolean);
    if (rawTargets.length === 0) {
      throw new Error('PAIR_INVALID_DECISION: missing target peer ID or name');
    }
    const context = req.context?.trim() || DEFAULT_PAIR_CONTEXT;
    if (context.length > MAX_PAIR_CONTEXT_CHARS) {
      throw new Error(`PAIR_INVALID_DECISION: topic exceeds ${MAX_PAIR_CONTEXT_CHARS} characters`);
    }

    let client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const live = (await client.listSessions()).filter((p) => p.id !== convId && isValidUuid(p.id));
    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const directory = new Map<string, string>();
    for (const saved of this.registry.list()) {
      if (saved.conversationId !== convId && saved.name) {
        directory.set(saved.conversationId, saved.name);
      }
    }
    for (const k of owner.known()) {
      if (k.id !== convId) directory.set(k.id, this.displayName(k.id));
    }
    for (const peer of live) {
      if (peer.name) {
        this.peerNames.set(peer.id, peer.name);
        directory.set(peer.id, peer.name);
      } else if (!directory.has(peer.id)) {
        directory.set(peer.id, peer.id);
      }
    }

    const resolveOne = (rawTarget: string): string => {
      if (isValidUuid(rawTarget)) {
        if (rawTarget === convId) {
          throw new Error('PAIR_INVALID_DECISION: cannot approve contact with your own session ID');
        }
        return rawTarget;
      }
      const lower = rawTarget.toLowerCase();
      const matches = [...directory.entries()].filter(([, pname]) => pname.toLowerCase() === lower);
      if (matches.length === 1) return matches[0]![0];
      if (matches.length > 1) {
        throw new Error(`AMBIGUOUS_PEER: ${matches.map(([id, name]) => `${name} · ${id}`).join('; ')}`);
      }
      const selfName = this.currentName ?? this.registry.get(convId)?.name;
      if (selfName && selfName.toLowerCase() === lower) {
        throw new Error(
          `PAIR_INVALID_DECISION: "${rawTarget}" is this session (cannot approve contact with yourself). Run /pi-comms:comms-approve to list other peers.`,
        );
      }
      throw new Error(`TARGET_UNAVAILABLE: no peer named "${rawTarget}". Run /pi-comms:comms-approve to list peer IDs.`);
    };

    let peerIds: string[];
    if (rawTargets.length === 1 && rawTargets[0]!.toLowerCase() === 'all') {
      peerIds = [...new Set(live.filter((p) => !owner.isRevoked(p.id)).map((p) => p.id))];
      if (peerIds.length === 0) {
        const revokedCount = live.filter((p) => owner.isRevoked(p.id)).length;
        return {
          ok: true,
          notice:
            revokedCount > 0
              ? `[pi-comms] No non-revoked online peers to approve (${revokedCount} explicitly revoked — target a peer by name or UUID to re-approve).`
              : '[pi-comms] No online peers found to approve.',
        };
      }
    } else {
      peerIds = [...new Set(rawTargets.map(resolveOne))];
    }

    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    if (req.mesh && peerIds.length > 1 && !client.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
      throw new Error('BROKER_OUTDATED: restart broker to use --mesh bulk linking');
    }
    const statuses =
      client.supportsFeature(PAIR_TABLE_V3_FEATURE) && (peerIds.length > 1 || req.mesh)
        ? await client.decidePairsMany(peerIds, 'remembered', context, { explicit: true, mesh: Boolean(req.mesh) })
        : await Promise.all(peerIds.map((pid) => this.dispatchPairDecision(client, pid, 'remembered', context, true)));
    this.assertControlSessionActive(convId, owner, startGen);

    try {
      for (const st of statuses) {
        const pname = directory.get(st.peer) ?? this.displayName(st.peer);
        if (pname && pname !== st.peer) this.peerNames.set(st.peer, pname);
        owner.syncPairStatus(st, pname);
      }
    } catch (error) {
      this.quarantineHeldConnection(owner);
      this.emitState();
      throw error;
    }

    for (const pid of peerIds) {
      await setParentRevocation(this.stateDir, convId, pid, false).catch(() => undefined);
    }

    // Auto-dispatch any single-use retained blocked comms_message draft for newly approved peers.
    const autoSentPeers: string[] = [];
    for (const pid of peerIds) {
      const draft = this.retainedDraftByPeer.get(pid);
      if (draft && draft.convId === convId && draft.generation === startGen && owner.isApproved(pid)) {
        this.retainedDraftByPeer.delete(pid);
        try {
          const sent = await owner.send(draft.input);
          if (sent.state === 'accepted') {
            autoSentPeers.push(directory.get(pid) ?? this.displayName(pid));
          }
        } catch {
          // Best-effort draft dispatch; approval is already committed.
        }
      }
    }

    this.asks?.admit();
    if (!this.busy && owner.eligible().length) {
      this.scheduleFlush(150, 'immediate');
    }
    this.emitState();

    const draftNote = autoSentPeers.length > 0 ? ` Pending message dispatched to ${autoSentPeers.join(', ')}.` : '';
    if (peerIds.length === 1) {
      const pid = peerIds[0]!;
      const pname = directory.get(pid) ?? this.displayName(pid);
      const st = statuses.find((s) => s.peer === pid);
      const effectiveContext = st?.context ?? context;
      return {
        ok: true,
        peerId: pid,
        peerName: pname,
        mode: 'remembered',
        context: effectiveContext,
        notice: `${formatApproveNotice(pname, pid, 'remembered', effectiveContext)}${draftNote}`,
      };
    }

    const labelList = peerIds.map((pid) => directory.get(pid) ?? pid.slice(0, 8)).join(', ');
    return {
      ok: true,
      mode: 'remembered',
      context,
      notice: `[pi-comms] Approved permanently (until revoked): ${labelList}${req.mesh ? ' (mesh linked)' : ''}.${draftNote}`,
    };
  }

  private async humanRevokePair(
    convId: string,
    owner: Runtime,
    startGen: number,
    req: HumanControlRequest,
    shouldAbort?: () => boolean,
  ): Promise<HumanControlResponse> {
    const rawTargets = (req.targets && req.targets.length > 0 ? req.targets : req.target ? [req.target] : [])
      .map((t) => t.trim())
      .filter(Boolean);
    if (rawTargets.length === 0) {
      throw new Error('PAIR_INVALID_DECISION: missing target peer ID or name');
    }

    let client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const live = (await client.listSessions()).filter((p) => p.id !== convId && isValidUuid(p.id));
    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const directory = new Map<string, string>();
    for (const saved of this.registry.list()) {
      if (saved.conversationId !== convId && saved.name) {
        directory.set(saved.conversationId, saved.name);
      }
    }
    for (const knownPeer of owner.known()) {
      if (knownPeer.id !== convId) directory.set(knownPeer.id, this.displayName(knownPeer.id));
    }
    for (const peer of live) {
      if (peer.name) {
        this.peerNames.set(peer.id, peer.name);
        directory.set(peer.id, peer.name);
      } else if (!directory.has(peer.id)) {
        directory.set(peer.id, peer.id);
      }
    }

    const resolveOne = (rawTarget: string): string => {
      if (isValidUuid(rawTarget)) {
        if (rawTarget === convId) {
          throw new Error('PAIR_INVALID_DECISION: cannot revoke your own session ID');
        }
        return rawTarget;
      }
      const lower = rawTarget.toLowerCase();
      // Prefer currently approved peers so an unapproved lookalike never blocks revoking an approved peer by name.
      const approvedCandidates = [...directory.entries()].filter(([pid]) => owner.isApproved(pid));
      const approvedMatches = approvedCandidates.filter(([, pname]) => pname.toLowerCase() === lower);
      if (approvedMatches.length === 1) return approvedMatches[0]![0];
      if (approvedMatches.length > 1) {
        throw new Error(`AMBIGUOUS_PEER: ${approvedMatches.map(([id, name]) => `${name} · ${id}`).join('; ')}`);
      }
      const selfName = this.currentName ?? this.registry.get(convId)?.name;
      if (selfName && selfName.toLowerCase() === lower) {
        throw new Error(
          `PAIR_INVALID_DECISION: "${rawTarget}" is this session (cannot revoke contact with yourself). Run /pi-comms:comms-revoke to list approved peers.`,
        );
      }
      throw new Error(`TARGET_UNAVAILABLE: no approved peer named "${rawTarget}". Run /pi-comms:comms-revoke to list approved peer IDs.`);
    };

    let peerIds: string[];
    if (rawTargets.length === 1 && rawTargets[0]!.toLowerCase() === 'all') {
      peerIds = [...new Set([...owner.known().map((p) => p.id), ...live.filter((p) => owner.isApproved(p.id)).map((p) => p.id)])];
      if (peerIds.length === 0) {
        return { ok: true, notice: '[pi-comms] No approved peers to revoke.' };
      }
    } else {
      peerIds = [...new Set(rawTargets.map(resolveOne))];
    }

    client = this.assertControlSessionActive(convId, owner, startGen, shouldAbort);
    const statuses =
      client.supportsFeature(PAIR_TABLE_V3_FEATURE) && peerIds.length > 1
        ? await client.decidePairsMany(peerIds, 'none', '', { explicit: true })
        : await Promise.all(peerIds.map((pid) => this.dispatchPairDecision(client, pid, 'none', '', true)));
    this.assertControlSessionActive(convId, owner, startGen);

    try {
      for (const st of statuses) {
        const pname = directory.get(st.peer) ?? this.displayName(st.peer);
        owner.syncPairStatus(st, pname);
      }
    } catch (error) {
      this.quarantineHeldConnection(owner);
      this.emitState();
      throw error;
    }

    for (const pid of peerIds) {
      this.retainedDraftByPeer.delete(pid);
      await setParentRevocation(this.stateDir, convId, pid, true).catch(() => undefined);
      this.asks?.end('revoked', undefined, pid);
    }
    this.emitState();

    if (peerIds.length === 1) {
      const pid = peerIds[0]!;
      const pname = directory.get(pid) ?? this.displayName(pid);
      return {
        ok: true,
        peerId: pid,
        peerName: pname,
        mode: 'none',
        notice: formatRevokeNotice(pname, pid),
      };
    }
    const labelList = peerIds.map((pid) => directory.get(pid) ?? pid.slice(0, 8)).join(', ');
    return {
      ok: true,
      mode: 'none',
      notice: `[pi-comms] Revoked permanently (both directions): ${labelList}.`,
    };
  }

  private async dispatchPairDecision(
    client: IntercomClient,
    peerId: string,
    mode: 'remembered' | 'session' | 'none',
    context: string,
    explicit = true,
  ): Promise<PairStatus> {
    try {
      return await client.decidePair(peerId, mode === 'session' ? 'remembered' : mode, context || DEFAULT_PAIR_CONTEXT, explicit);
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

  async toolWindows(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    try {
      const convId = this.boundConvId;
      const startGen = this.generation;
      if (!this.runtime || !convId) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      if (!this.isConversationEnabled(convId)) {
        throw new Error('OPT_IN_REQUIRED: run /pi-comms:comms-connect first to opt this conversation into pi-comms');
      }
      this.ensureAutoEnabledInRegistry(convId);
      const input = validateWindowManageInput(rawInput);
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
      const here = dirname(fileURLToPath(import.meta.url));
      const cliCandidates = [
        join(here, 'cli.js'),
        join(here, 'cli.ts'),
        join(here, '..', '..', '..', 'dist', 'antigravity', 'cli.js'),
      ];
      const cliPath = cliCandidates.find((p) => existsSync(p)) ?? join(here, 'cli.js');
      let res = await manageWindows(input as unknown as Record<string, unknown>, {
        defaultRuntime: 'agy',
        stateDir: this.stateDir,
        intercomDir,
        brokerUrl: this.brokerUrl,
        defaultCwd: this.defaultCwd,
        env: process.env,
        agyRegistry: this.registry,
        callerId: convId,
        callerName: this.currentName ?? this.registry.get(convId)?.name ?? null,
        authority: 'agent',
        ...(activeClient ? { listOnlineSessions: () => activeClient.listSessions() } : {}),
        agyDeps: {
          cliPath,
          ensurePluginInstalled: () => 'present',
        },
      });
      if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
        throw new Error('CONTEXT_LOST');
      }
      const peer =
        res.peer && typeof res.peer === 'object' && !Array.isArray(res.peer)
          ? (res.peer as { id?: unknown; name?: unknown; runtime?: unknown })
          : undefined;
      const peerId = typeof peer?.id === 'string' ? peer.id : undefined;
      const peerName = typeof peer?.name === 'string' && peer.name.trim() ? peer.name.trim() : undefined;
      const peerRuntime = peer?.runtime === 'pi' || res.runtime === 'pi' ? 'Pi' : 'Antigravity';
      if (peerId && peerName && peerName !== peerId) {
        this.peerNames.set(peerId, peerName);
      }
      if (
        (res.action === 'spawned' || (res.action === 'woken' && res.autoApproveOnWake === true)) &&
        peerId &&
        isValidUuid(peerId) &&
        peerId !== convId
      ) {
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
            const siblingIds = Array.isArray(res.siblingIds)
              ? (res.siblingIds as unknown[]).filter((s): s is string => typeof s === 'string' && isValidUuid(s) && s !== peerId && s !== convId)
              : [];
            let pairStatus: PairStatus | undefined;
            if (res.action === 'spawned' && siblingIds.length > 0 && client.supportsFeature(PAIR_TABLE_V3_FEATURE)) {
              const statuses = await client.decidePairsMany(
                [peerId, ...siblingIds],
                'remembered',
                `Auto-approved spawned ${peerRuntime} crew member`,
                { explicit: false, mesh: true, meshAnchorId: peerId },
              );
              pairStatus = statuses.find((s) => s.peer === peerId);
            } else {
              pairStatus = await this.dispatchPairDecision(
                client,
                peerId,
                'remembered',
                res.action === 'woken' ? `Auto-approved woken ${peerRuntime} peer` : `Auto-approved spawned ${peerRuntime} peer`,
                false,
              );
            }
            if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
              throw new Error('CONTEXT_LOST');
            }
            if (pairStatus) {
              try {
                owner.syncPairStatus(pairStatus, peerName ?? this.displayName(peerId));
              } catch (syncError) {
                this.quarantineHeldConnection(owner);
                this.emitState();
                throw syncError;
              }
            }
            this.asks?.admit();
            if (!this.busy && owner.eligible().length) {
              this.scheduleFlush(150, 'immediate');
            }
            this.emitState();
            res = { ...res, autoApproved: owner.isApproved(peerId) };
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
      if (
        (res.action === 'taken_over' || (res.action === 'cleanup' && res.mode === 'takeover_orphans')) &&
        Array.isArray(res.takenOver)
      ) {
        const updatedItems: Array<Record<string, unknown>> = [];
        for (const rawItem of res.takenOver as Array<Record<string, unknown>>) {
          const item = { ...rawItem };
          const tid = typeof item.id === 'string' ? item.id : '';
          const tname = typeof item.name === 'string' && item.name.trim() ? item.name.trim() : undefined;
          if (item.autoApproveEligible === true && tid && isValidUuid(tid) && tid !== convId) {
            if (owner.approval(tid)?.remembered) {
              item.autoApproved = true;
            } else {
              try {
                await this.ensureConnection();
                if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
                  throw new Error('CONTEXT_LOST');
                }
                const client = this.client;
                if (client?.isConnected() && client.sessionId === convId && this.claimedConvIds.has(convId)) {
                  const pairStatus = await this.dispatchPairDecision(
                    client,
                    tid,
                    'remembered',
                    'Auto-approved via ownership takeover',
                    false,
                  );
                  owner.syncPairStatus(pairStatus, tname ?? this.displayName(tid));
                  this.asks?.admit();
                  item.autoApproved = owner.isApproved(tid);
                }
              } catch {
                item.autoApproved = false;
              }
            }
          }
          updatedItems.push(item);
        }
        res = { ...res, takenOver: updatedItems };
        this.emitState();
      }
      if (res.action === 'woken_batch' && Array.isArray(res.woken)) {
        const updatedWoken: Array<Record<string, unknown>> = [];
        for (const rawItem of res.woken as Array<Record<string, unknown>>) {
          const item = { ...rawItem };
          const wPeer =
            item.peer && typeof item.peer === 'object' && !Array.isArray(item.peer)
              ? (item.peer as { id?: unknown; name?: unknown; runtime?: unknown })
              : undefined;
          const wid = typeof wPeer?.id === 'string' ? wPeer.id : undefined;
          const wname = typeof wPeer?.name === 'string' && wPeer.name.trim() ? wPeer.name.trim() : undefined;
          const wruntime = wPeer?.runtime === 'pi' || item.runtime === 'pi' ? 'Pi' : 'Antigravity';
          if (wid && wname && wname !== wid) {
            this.peerNames.set(wid, wname);
          }
          if (item.action === 'woken' && item.autoApproveOnWake === true && wid && isValidUuid(wid) && wid !== convId) {
            if (owner.approval(wid)?.remembered) {
              item.autoApproved = true;
            } else {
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
                  wid,
                  'remembered',
                  `Auto-approved woken ${wruntime} peer`,
                  false,
                );
                if (this.stopped || this.generation !== startGen || this.boundConvId !== convId || this.runtime !== owner) {
                  throw new Error('CONTEXT_LOST');
                }
                owner.syncPairStatus(pairStatus, wname ?? this.displayName(wid));
                item.autoApproved = owner.isApproved(wid);
              } catch (approveErr) {
                if (approveErr instanceof Error && approveErr.message === 'CONTEXT_LOST') {
                  throw approveErr;
                }
                item.autoApproved = false;
                item.autoApproveError = approveErr instanceof Error ? approveErr.message : String(approveErr);
              }
            }
          }
          updatedWoken.push(item);
        }
        res = { ...res, woken: updatedWoken };
        this.asks?.admit();
        if (!this.busy && owner.eligible().length) {
          this.scheduleFlush(150, 'immediate');
        }
        this.emitState();
      }
      const text = formatWindowManageResult(res, (id) => owner.isApproved(id), {
        host: 'agy',
        selfId: convId,
      });
      return {
        ok: res.ok !== false,
        data: res,
        observedAt: new Date().toISOString(),
        text,
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const code = errorCode(error, 'INVALID_INPUT');
      const nextAction =
        code === 'PI_NOT_INSTALLED'
          ? 'Install Pi ("pi") and run "pi install npm:pi-comms", or set PI_COMMS_PI_BIN.'
          : code === 'AGY_NOT_INSTALLED'
            ? 'Install Antigravity CLI ("agy") and sign in with "agy login", or set PI_COMMS_AGY_BIN.'
            : code === 'PEER_START_TIMEOUT'
              ? 'Inspect or close any timed-out terminal window, verify the target CLI is installed, and retry.'
              : code === 'TRANSCRIPT_NOT_FOUND'
                ? 'Run comms_windows({ action: "spawn", runtime: "pi", name: "<peer-name>", fresh: true }) to create a new Pi session.'
                : code === 'STOP_FAILED'
                  ? 'Close the terminal window manually or inspect running processes, then retry comms_windows({ action: "list" }).'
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

  async toolPi(rawInput: Record<string, unknown> = {}): Promise<ToolResultEnvelope> {
    return this.toolWindows({ ...rawInput, runtime: 'pi' });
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
