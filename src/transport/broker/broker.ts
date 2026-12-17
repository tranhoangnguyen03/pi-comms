import net from "net";
import { chmodSync, mkdirSync, readdirSync, readFileSync, writeFileSync, unlinkSync, lstatSync } from "fs";
import { join } from "path";
import { createHash, randomUUID } from "crypto";
import { writeMessage, createMessageReader, MAX_FRAME_BYTES } from "./framing.ts";
import { isMessage, isMessageReceipt, isSessionId, isSessionRegistration, messageDeliveryFingerprint } from "./protocol.ts";
import {
  ensureIntercomRuntimeDir,
  getBrokerListenTarget,
  getBrokerPidFilePath,
  getBrokerPortFilePath,
  getIntercomDirPath,
  INTERCOM_DIR_MODE,
  INTERCOM_PROTOCOL_NAME,
  INTERCOM_PROTOCOL_VERSION,
  INTERCOM_RUNTIME_FILE_MODE,
  restrictIntercomRuntimeFile,
  type BrokerConnectTarget,
} from "./paths.ts";
import { getAskTimeoutMs } from "../config.ts";
import { PAIR_APPROVAL_FEATURE, PAIR_TABLE_V3_FEATURE, DURABLE_MAILBOX_FEATURE, EXACT_SEND_FEATURE, EXTENSION_BUS_FEATURE, SESSION_HELD_ERROR_CODE } from "../types.ts";
import type { DeliveryState, SessionInfo, Message, BrokerMessage, ExtensionCapability, MessageControl, MessageReceiptStatus } from "../types.ts";
import { ExtensionStateManager } from "./extension-state.ts";
import { PairApprovalStore } from "./pair-approvals.ts";
import { DurableMailbox, MAIL_TTL_MS, mailFingerprint, type MailItem } from "./mailbox-store.ts";
import { assertNoLiveBroker, INTERCOM_PACKAGE_VERSION, isProcessAlive } from "./runtime-claim.ts";

const INTERCOM_DIR = getIntercomDirPath();
const LISTEN_TARGET = getBrokerListenTarget();
const PID_PATH = getBrokerPidFilePath(INTERCOM_DIR);
const PORT_PATH = getBrokerPortFilePath(INTERCOM_DIR);
const PENDING_ASKS_DIR = join(INTERCOM_DIR, "pending-asks");
const BROKER_STATE_ID = randomUUID();
const BROKER_STARTED_AT = Date.now();
const MAX_SESSIONS = 128;
// During a broker upgrade, up to MAX_SESSIONS connected clients can probe health
// and re-register concurrently within the 1s reconnect window.
const MAX_UNREGISTERED_CONNECTIONS = MAX_SESSIONS * 2;
const REGISTRATION_TIMEOUT_MS = 1000;
const RATE_LIMIT_CAPACITY = 240;
const RATE_LIMIT_REFILL_PER_SECOND = 120;
const PRESENCE_HEARTBEAT_MS = 1000;
const MAX_EXTENSIONS_PER_SESSION = 32;
const MAX_EXTENSION_MESSAGE_BYTES = 16 * 1024;
const MAX_EXTENSION_STATE_BYTES = 64 * 1024;
const MESSAGE_RECEIPT_ROUTE_RETENTION_MS = 60 * 60 * 1000;
const DISCONNECTED_SESSION_RETENTION_MS = 24 * 60 * 60 * 1000;
const DELIVERY_RECORD_RETENTION_MS = 60 * 60 * 1000;
const MAX_DELIVERY_RECORDS = 4096;
// Must stay below the client's 10s send timeout, so an unconfirmed send resolves as unknown instead of throwing.
const RECEIPT_TIMEOUT_MS = readPositiveIntEnv(process.env.PI_COMMS_RECEIPT_TIMEOUT_MS, 5000, 10_000);
const RECEIPT_PROOF_STATUSES = new Set<MessageReceiptStatus>(["receiver_received", "receiver_recorded", "acknowledged", "queued", "injected"]);
const LIVENESS_MISSED_INTERVALS = 3;
const LIVENESS_SWEEP_MS = readPositiveIntEnv(process.env.PI_COMMS_LIVENESS_SWEEP_MS, 10_000);
const TCP_KEEPALIVE_DELAY_MS = 30_000;

function readPositiveIntEnv(raw: string | undefined, fallback: number, limit = Infinity): number {
  const value = Number(raw);
  return Number.isSafeInteger(value) && value > 0 && value < limit ? value : fallback;
}

function serializedPayloadSize(payload: unknown): number | null {
  try {
    const json = JSON.stringify(payload);
    return json === undefined ? null : Buffer.byteLength(json, "utf8");
  } catch {
    return null;
  }
}

interface ConnectedSession {
  socket: net.Socket;
  info: SessionInfo;
  key: string;
  scopeId?: string;
  lastPresenceBroadcastAt: number;
  ownerOrder: number;
  extensions?: ExtensionCapability[];
  /** Stable Pi session identity used only for live Herdr snapshot joins. This
   * is a self-asserted local-client hint, not authenticated location evidence. */
  herdrSessionPath?: string;
  acknowledgesReceipts: boolean;
  /** Heartbeat interval the client promised; absent for clients that never heartbeat. */
  livenessIntervalMs?: number;
  lastInboundAt: number;
  /** Pi runtime that owns this session's session-only pair approvals. */
  pairRuntime?: string;
}

/** A socket delivery whose success reply waits for the receiver's receipt. */
interface PendingReceipt {
  senderSocket: net.Socket;
  fromKey: string;
  messageId: string;
  targetSocket: net.Socket;
  scopeId?: string;
  replyTo?: string;
  timer: NodeJS.Timeout;
}

interface DeliveryRecord {
  fingerprint: string;
  state: DeliveryState;
  reason?: string;
  code?: string;
  retryable: boolean;
  createdAt: number;
}

interface NamespaceOwner {
  namespace: string;
  sessionKey: string;
  sessionId: string;
  socket: net.Socket;
  epoch: string;
  scopeId?: string;
}

interface ConnectionState {
  socket: net.Socket;
  tokens: number;
  lastRefillAt: number;
}

interface AskEdge {
  from: string;
  to: string;
  scopeId?: string;
  createdAt: number;
}

interface PendingAskRecord {
  askId: string;
  messageId: string;
  asker: { sessionId: string; name: string | null };
  target: { sessionId: string; name: string | null };
  question: string;
  createdAt: number;
  expiresAt: number;
}

interface MessageReceiptRoute {
  from: string;
  to: string;
  createdAt: number;
}

interface DisconnectedSession {
  info: SessionInfo;
  key: string;
  scopeId?: string;
  disconnectedAt: number;
}

function normalizeScopeId(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error("Invalid register scopeId");
  }
  const trimmed = value.trim();
  return trimmed ? trimmed : undefined;
}

function sameScope(a: string | undefined, b: string | undefined): boolean {
  return a === b;
}

function scopedSessionKey(scopeId: string | undefined, sessionId: string): string {
  return JSON.stringify([scopeId ?? null, sessionId]);
}

function scopedExtensionKey(scopeId: string | undefined, namespace: string): string {
  return JSON.stringify([scopeId ?? null, namespace]);
}

function scopedExtensionStateNamespace(scopeId: string | undefined, namespace: string): string {
  if (!scopeId) {
    return namespace;
  }
  return JSON.stringify(["scope", createHash("sha256").update(scopeId).digest("hex"), namespace]);
}

function scopedPendingAskRecordPath(scopeId: string | undefined, messageId: string): string {
  if (!scopeId) {
    return pendingAskRecordPath(messageId);
  }
  const scopeHash = createHash("sha256").update(scopeId).digest("hex");
  return join(PENDING_ASKS_DIR, `${scopeHash}-${encodeURIComponent(messageId)}.json`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPendingAskRecord(value: unknown): value is PendingAskRecord {
  if (!isRecord(value) || !isRecord(value.asker) || !isRecord(value.target)) {
    return false;
  }
  return typeof value.askId === "string"
    && typeof value.messageId === "string"
    && typeof value.asker.sessionId === "string"
    && (typeof value.asker.name === "string" || value.asker.name === null)
    && typeof value.target.sessionId === "string"
    && (typeof value.target.name === "string" || value.target.name === null)
    && typeof value.question === "string"
    && Number.isSafeInteger(value.createdAt)
    && Number.isSafeInteger(value.expiresAt)
    && value.expiresAt >= value.createdAt;
}

function pendingAskRecordPath(messageId: string): string {
  return join(PENDING_ASKS_DIR, `${encodeURIComponent(messageId)}.json`);
}

function ensurePendingAskRecordDir(): void {
  mkdirSync(PENDING_ASKS_DIR, { recursive: true, mode: INTERCOM_DIR_MODE });
  if (process.platform !== "win32") {
    chmodSync(PENDING_ASKS_DIR, INTERCOM_DIR_MODE);
  }
}

class IntercomBroker {
  private sessions = new Map<string, ConnectedSession>();
  private askEdges = new Map<string, AskEdge>();
  private messageReceiptRoutes = new Map<string, MessageReceiptRoute>();
  private disconnectedSessions = new Map<string, DisconnectedSession>();
  private readonly mailbox: DurableMailbox;
  private readonly offeredMail = new Set<string>();
  private deliveryRecords = new Map<string, DeliveryRecord>();
  private pendingReceipts = new Map<string, PendingReceipt>();
  private connections = new Set<net.Socket>();
  private unregisteredConnections = new Set<net.Socket>();
  private server: net.Server;
  private lastLivenessSweepAt = Date.now();
  private shutdownTimer: NodeJS.Timeout | null = null;
  private readonly askTimeoutMs = getAskTimeoutMs();
  private namespaceOwners = new Map<string, NamespaceOwner>();
  private nextOwnerOrder = 1;
  private extensionStateManager: ExtensionStateManager;
  private pairApprovals: PairApprovalStore;

  constructor() {
    ensureIntercomRuntimeDir(INTERCOM_DIR);
    assertNoLiveBroker(PID_PATH);
    ensurePendingAskRecordDir();
    this.prunePendingAskRecords();
    this.extensionStateManager = new ExtensionStateManager(INTERCOM_DIR);
    this.pairApprovals = new PairApprovalStore(INTERCOM_DIR);
    if (this.pairApprovals.recovered) console.log(this.pairApprovals.recovered);
    this.mailbox = new DurableMailbox(INTERCOM_DIR);
    if (this.mailbox.blocked) console.error(this.mailbox.blocked);
    this.server = net.createServer(this.handleConnection.bind(this));
  }

  // Unix socket cleanup belongs AFTER a connectability check. A foreign or
  // older listener can be live even when broker.pid does not exist. Deleting
  // its endpoint is never a valid way to claim this broker root.
  private async clearDeadUnixSocket(): Promise<void> {
    if (typeof LISTEN_TARGET !== "string" || process.platform === "win32") return;
    let stat;
    try { stat = lstatSync(LISTEN_TARGET); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      throw error;
    }
    if (!stat.isSocket()) throw Error("BROKER_ENDPOINT_OCCUPIED: broker endpoint is not a socket; refusing to remove it");
    const state = await new Promise<"occupied" | "stale">((resolve, reject) => {
      const probe = net.createConnection(LISTEN_TARGET);
      let complete = false;
      const finish = (value: "occupied" | "stale" | Error) => {
        if (complete) return;
        complete = true; clearTimeout(timeout); probe.destroy();
        if (value instanceof Error) reject(value); else resolve(value);
      };
      probe.once("connect", () => finish("occupied"));
      probe.once("error", error => {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ECONNREFUSED" || code === "ENOENT") finish("stale");
        else finish(error);
      });
      const timeout = setTimeout(() => finish(Error("BROKER_ENDPOINT_OCCUPIED: cannot verify whether the listener is alive")), 1000);
    });
    if (state === "occupied") throw Error("BROKER_ENDPOINT_OCCUPIED: existing live listener; socket not removed");
    try { unlinkSync(LISTEN_TARGET); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  }

  start(): void {
    void this.startListener().catch(error => {
      console.error("pi-comms broker startup failed:", error);
      process.exitCode = 1;
    });
  }

  private async startListener(): Promise<void> {
    await this.clearDeadUnixSocket();
    const onListening = () => {
      if (typeof LISTEN_TARGET === "string") {
        restrictIntercomRuntimeFile(LISTEN_TARGET);
      } else {
        const address = this.server.address();
        if (!address || typeof address === "string") {
          throw new Error("Intercom TCP broker started without a TCP address");
        }
        const endpoint: BrokerConnectTarget = {
          transport: "tcp",
          host: LISTEN_TARGET.host,
          port: address.port,
          stateId: BROKER_STATE_ID,
        };
        writeFileSync(PORT_PATH, `${JSON.stringify(endpoint)}\n`, { mode: INTERCOM_RUNTIME_FILE_MODE });
        restrictIntercomRuntimeFile(PORT_PATH);
      }
      writeFileSync(PID_PATH, String(process.pid), { mode: INTERCOM_RUNTIME_FILE_MODE });
      restrictIntercomRuntimeFile(PID_PATH);
      console.log(`Intercom broker started (pid: ${process.pid})`);
    };

    if (typeof LISTEN_TARGET === "string") {
      this.server.listen(LISTEN_TARGET, onListening);
    } else {
      this.server.listen({ host: LISTEN_TARGET.host, port: LISTEN_TARGET.port }, onListening);
    }
    process.on("SIGTERM", () => this.shutdown());
    process.on("SIGINT", () => this.shutdown());
    setInterval(() => { this.evictSilentSessions(); this.pruneMailboxMessages(); }, LIVENESS_SWEEP_MS).unref();
  }

  // A process that died without closing its socket can leave it open, and writes to it
  // still succeed. Dropping a session whose client stopped heartbeating hands its mail
  // to the mailbox through the normal close path.
  private evictSilentSessions(): void {
    const now = Date.now();
    const sinceLastSweepMs = now - this.lastLivenessSweepAt;
    this.lastLivenessSweepAt = now;
    // A sweep this late means the broker itself was paused (system sleep suspends the
    // broker and its clients together); a missed tick plus 1s covers ordinary timer lag.
    if (sinceLastSweepMs > 2 * LIVENESS_SWEEP_MS + 1000) {
      for (const session of this.sessions.values()) session.lastInboundAt = now;
      return;
    }
    for (const session of this.sessions.values()) {
      if (session.livenessIntervalMs === undefined) continue;
      const silentMs = now - session.lastInboundAt;
      if (silentMs <= session.livenessIntervalMs * LIVENESS_MISSED_INTERVALS) continue;
      console.log(`Dropping session ${session.info.id}: no heartbeat for ${silentMs}ms`);
      session.socket.destroy();
    }
  }

  private handleConnection(socket: net.Socket): void {
    this.connections.add(socket);
    // Lets the OS notice a dead peer on the TCP transport; pipes and Unix sockets ignore it.
    socket.setKeepAlive(true, TCP_KEEPALIVE_DELAY_MS);
    let sessionKey: string | null = null;
    let registrationTimeout: NodeJS.Timeout | null = null;
    const armRegistrationTimeout = () => {
      if (registrationTimeout) {
        clearTimeout(registrationTimeout);
      }
      this.unregisteredConnections.delete(socket);
      this.unregisteredConnections.add(socket);
      this.evictOldestUnregisteredConnections(socket);
      registrationTimeout = setTimeout(() => {
        if (!sessionKey) {
          socket.destroy();
        }
      }, REGISTRATION_TIMEOUT_MS);
      registrationTimeout.unref?.();
    };
    const clearRegistrationTimeout = () => {
      if (registrationTimeout) {
        clearTimeout(registrationTimeout);
        registrationTimeout = null;
      }
      this.unregisteredConnections.delete(socket);
    };
    armRegistrationTimeout();
    const connection: ConnectionState = {
      socket,
      tokens: RATE_LIMIT_CAPACITY,
      lastRefillAt: Date.now(),
    };

    const reader = createMessageReader((msg) => {
      if (!this.consumeToken(connection)) {
        writeMessage(socket, { type: "error", error: "Intercom broker rate limit exceeded" });
        socket.destroy(new Error("Intercom broker rate limit exceeded"));
        return;
      }
      const session = sessionKey ? this.sessions.get(sessionKey) : undefined;
      if (session?.socket === socket) session.lastInboundAt = Date.now();
      this.handleMessage(socket, msg, sessionKey, (id) => {
        sessionKey = id;
        if (id) {
          clearRegistrationTimeout();
        } else {
          armRegistrationTimeout();
        }
      });
    }, (error) => {
      socket.destroy(error);
    });

    socket.on("data", reader);

    socket.on("close", () => {
      clearRegistrationTimeout();
      this.connections.delete(socket);
      this.settlePendingReceiptsForSocket(socket);
      if (sessionKey) {
        const existing = this.sessions.get(sessionKey);
        // A dropped socket is not a runtime exit: the same runtime may reconnect.
        if (existing?.socket === socket) this.removeRegisteredSession(existing, existing.pairRuntime);
      }
    });

    socket.on("error", (error) => {
      console.error("Socket error:", error);
    });
  }

  private evictOldestUnregisteredConnections(currentSocket: net.Socket): void {
    while (this.unregisteredConnections.size > MAX_UNREGISTERED_CONNECTIONS) {
      const [oldest] = this.unregisteredConnections;
      if (!oldest) {
        return;
      }
      if (oldest === currentSocket && this.unregisteredConnections.size === 1) {
        return;
      }
      this.unregisteredConnections.delete(oldest);
      oldest.destroy();
    }
  }

  private consumeToken(connection: ConnectionState, now = Date.now()): boolean {
    const elapsedMs = now - connection.lastRefillAt;
    if (elapsedMs > 0) {
      connection.tokens = Math.min(
        RATE_LIMIT_CAPACITY,
        connection.tokens + elapsedMs * RATE_LIMIT_REFILL_PER_SECOND / 1000,
      );
      connection.lastRefillAt = now;
    }
    if (connection.tokens < 1) {
      return false;
    }
    connection.tokens -= 1;
    return true;
  }

  // Shared by unregister, socket loss and stale-holder replacement. Session-only
  // pairs end unless they belong to `keepRuntime` (the runtime that may return).
  private removeRegisteredSession(existing: ConnectedSession, keepRuntime?: string): void {
    if (this.sessions.get(existing.key)?.socket !== existing.socket) return;
    this.rememberDisconnectedSession(existing);
    this.sessions.delete(existing.key);
    this.clearMessageReceiptRoutesForSession(existing.key);
    // A socket offer is not durable proof. Forget its endpoint marker when
    // that connection ends so reconnects may safely receive the same ID.
    const endedEndpoint = ":" + existing.info.endpointEpoch;
    for (const offerKey of this.offeredMail) {
      if (offerKey.endsWith(endedEndpoint)) this.offeredMail.delete(offerKey);
    }
    this.broadcast({ type: "session_left", sessionId: existing.info.id }, existing.key, existing.scopeId);
    this.recomputeNamespaceOwners();
    this.scheduleShutdownCheck();
  }

  private scheduleShutdownCheck(delayMs = 5000): void {
    if (this.shutdownTimer) return;

    this.shutdownTimer = setTimeout(() => {
      this.shutdownTimer = null;
      if (this.sessions.size > 0) return;
      const now = Date.now();
      this.pruneMailboxMessages(now);
      // F12 mail is on disk; it does not need an idle broker process to survive.
      console.log("No sessions connected, shutting down");
      this.shutdown();
    }, delayMs);
  }

  private pairRuntime(scope: string | undefined, id: string): string | undefined {
    return this.sessions.get(scopedSessionKey(scope, id))?.pairRuntime;
  }

  // A committed pair decision is pushed to both live endpoints. Local Pi
  // records never override these broker-owned contact statuses.
  private publishPair(scope: string | undefined, a: string, b: string, reason?: "ended" | "expired"): void {
    for (const [id, peer] of [[a, b], [b, a]]) {
      const session = this.sessions.get(scopedSessionKey(scope, id));
      if (!session?.info.pairConsentV1) continue;
      const explicitStatus = this.pairApprovals.explicitState(scope, id, peer);
      const status = explicitStatus ?? this.pairApprovals.state(scope, id, peer);
      const wireStatus = session.info.pairTableV3
        ? { ...status, ...(reason && status.mode === "none" ? { reason } : {}) }
        : {
            peer: status.peer,
            mode: status.mode,
            revision: status.revision,
            ...(status.context !== undefined ? { context: status.context } : {}),
            ...(reason && status.mode === "none" ? { reason } : {}),
          };
      writeMessage(session.socket, { type: "pair_update", status: wireStatus });
    }
  }

  private publishTrustUpdate(defaultAllow: boolean, revision: number): void {
    for (const session of this.sessions.values()) {
      if (!session.info.pairTableV3) continue;
      writeMessage(session.socket, { type: "pair_trust_update", defaultAllow, revision });
    }
  }

  private handleMessage(
    socket: net.Socket,
    msg: unknown,
    currentKey: string | null,
    setKey: (key: string | null) => void,
  ): void {
    if (typeof msg !== "object" || msg === null || !("type" in msg) || typeof msg.type !== "string") {
      throw new Error("Invalid client message");
    }

    const clientMessage = msg as { type: string } & Record<string, unknown>;
    const requiresEndpointAuth = typeof LISTEN_TARGET !== "string";
    const hasEndpointAuth = clientMessage.stateId === BROKER_STATE_ID;

    if (clientMessage.type === "health") {
      if (typeof clientMessage.requestId !== "string") {
        throw new Error("Invalid health message");
      }
      if (requiresEndpointAuth && !hasEndpointAuth) {
        throw new Error("Invalid intercom TCP endpoint credentials");
      }
      writeMessage(socket, {
        type: "health_ok",
        requestId: clientMessage.requestId,
        protocol: INTERCOM_PROTOCOL_NAME,
        version: INTERCOM_PROTOCOL_VERSION,
        packageVersion: INTERCOM_PACKAGE_VERSION,
        pid: process.pid,
        startedAt: BROKER_STARTED_AT,
      });
      return;
    }

    if (requiresEndpointAuth && clientMessage.type === "register" && !hasEndpointAuth) {
      throw new Error("Invalid intercom TCP endpoint credentials");
    }

    if (currentKey === null && clientMessage.type !== "register") {
      throw new Error(`Received ${clientMessage.type} before register`);
    }

    switch (clientMessage.type) {
      case "register": {
        if (!isSessionRegistration(clientMessage.session)) {
          throw new Error("Invalid register message");
        }

        if (currentKey) {
          throw new Error("Received duplicate register message");
        }

        let id: string = randomUUID();
        if (clientMessage.sessionId !== undefined) {
          if (!isSessionId(clientMessage.sessionId)) {
            throw new Error("Invalid register sessionId");
          }
          id = clientMessage.sessionId;
        }
        const scopeId = normalizeScopeId(clientMessage.scopeId);
        const key = scopedSessionKey(scopeId, id);
        const session = clientMessage.session;
        const extensions = session.extensions;
        if (extensions !== undefined) {
          if (!Array.isArray(extensions) || extensions.length > MAX_EXTENSIONS_PER_SESSION) {
            throw new Error(`Invalid extensions field (maximum ${MAX_EXTENSIONS_PER_SESSION})`);
          }
          for (const extension of extensions) {
            if (!this.validateExtensionCapability(extension)) {
              throw new Error(`Invalid extension capability: ${JSON.stringify(extension)}`);
            }
          }
        }

        this.pruneDisconnectedSessions();
        this.pruneMailboxMessages();
        const previous = this.sessions.get(key);
        if (!previous && this.sessions.size >= MAX_SESSIONS) {
          writeMessage(socket, { type: "error", error: "Too many registered intercom sessions" });
          socket.destroy();
          break;
        }
        if (previous && !previous.socket.destroyed && isProcessAlive(previous.info.pid)) {
          // Another live process holds this id. Keep it; handing the id over makes the
          // two processes evict each other on every reconnect (#155).
          const holder = previous.info;
          writeMessage(socket, {
            type: "error",
            code: SESSION_HELD_ERROR_CODE,
            error: `Intercom session ${id} is held by live process ${holder.pid} in ${holder.cwd}`,
            holder: { pid: holder.pid, cwd: holder.cwd, ...(holder.name !== undefined ? { name: holder.name } : {}) },
          });
          socket.end();
          break;
        }
        if (previous) this.removeRegisteredSession(previous, session.runtimeId);
        if (previous) previous.socket.end(); // Its later close must not clean up the replacement.
        setKey(key);
        const info: SessionInfo = {
          id,
          endpointEpoch: randomUUID(),
          ...(session.name !== undefined ? { name: session.name } : {}),
          ...(session.runtime !== undefined ? { runtime: session.runtime } : {}),
          ...(session.runtimeFallbackAlias !== undefined ? { runtimeFallbackAlias: session.runtimeFallbackAlias } : {}),
          cwd: session.cwd,
          model: session.model,
          pid: session.pid,
          startedAt: session.startedAt,
          lastActivity: session.lastActivity,
          ...(session.status !== undefined ? { status: session.status, statusReportedAt: Date.now() } : {}),
          ...(session.tmuxPane !== undefined ? { tmuxPane: session.tmuxPane } : {}),
          ...(session.herdrPaneId !== undefined ? { herdrPaneId: session.herdrPaneId } : {}),
          trustedLocal: typeof LISTEN_TARGET === "string" && process.platform !== "win32",
          ...(session.pairConsentV1 === true ? { pairConsentV1: true } : {}),
          ...(session.durableMailboxV1 === true ? { durableMailboxV1: true } : {}),
          ...(session.pairTableV3 === true ? { pairTableV3: true } : {}),
        };

        const connectedSession: ConnectedSession = {
          socket,
          info,
          key,
          ...(scopeId ? { scopeId } : {}),
          lastPresenceBroadcastAt: Date.now(),
          ownerOrder: previous?.ownerOrder ?? this.nextOwnerOrder++,
          extensions,
          ...(session.herdrSessionPath ? { herdrSessionPath: session.herdrSessionPath } : {}),
          acknowledgesReceipts: session.acknowledgesReceipts === true,
          ...(session.livenessIntervalMs !== undefined ? { livenessIntervalMs: session.livenessIntervalMs } : {}),
          lastInboundAt: Date.now(),
          ...(session.pairConsentV1 === true ? { pairRuntime: session.runtimeId } : {}),
        };
        this.sessions.set(key, connectedSession);
        this.disconnectedSessions.delete(key);

        if (this.shutdownTimer) {
          clearTimeout(this.shutdownTimer);
          this.shutdownTimer = null;
        }

        // This must be the first broker message. Older clients ignore the
        // additive features field; newer clients use it to avoid sending
        // extension operations to an older broker.
        writeMessage(socket, {
          type: "registered",
          sessionId: id,
          features: [EXTENSION_BUS_FEATURE, EXACT_SEND_FEATURE, PAIR_APPROVAL_FEATURE, DURABLE_MAILBOX_FEATURE, PAIR_TABLE_V3_FEATURE],
          packageVersion: INTERCOM_PACKAGE_VERSION,
          pid: process.pid,
          startedAt: BROKER_STARTED_AT,
        });
        this.broadcast({ type: "session_joined", session: info }, key, scopeId);

        this.recomputeNamespaceOwners();
        // A capable recipient receives mail only after its pair snapshot.
        // An older recipient cannot receive the new mailbox frames at all;
        // settle incompatible pending items immediately on registration.
        if (!connectedSession.info.durableMailboxV1) this.flushMailboxForSession(connectedSession);

        if (extensions) {
          for (const ext of extensions) {
            const owner = this.namespaceOwners.get(scopedExtensionKey(scopeId, ext.namespace));
            writeMessage(socket, {
              type: "extension_owner",
              namespace: ext.namespace,
              ...(owner ? { ownerId: owner.sessionId, ownerEpoch: owner.epoch } : {}),
            });
            const state = this.extensionStateManager.loadState(scopedExtensionStateNamespace(scopeId, ext.namespace));
            if (state) {
              writeMessage(socket, {
                type: "extension_state",
                namespace: ext.namespace,
                revision: state.revision,
                payload: state.payload,
              });
            }
          }
        }
        break;
      }

      case "unregister": {
        if (!currentKey) throw new Error("Received unregister before register");
        const existing = this.sessions.get(currentKey);
        if (existing?.socket === socket) this.removeRegisteredSession(existing);
        setKey(null); // Unregister is a runtime exit; a later socket close is not.
        break;
      }

      case "extension_capabilities_update": {
        if (!currentKey) {
          throw new Error("Received extension_capabilities_update before register");
        }
        const session = this.sessions.get(currentKey);
        if (!session || session.socket !== socket) {
          throw new Error("Extension capability session not found");
        }
        const extensions = clientMessage.extensions;
        if (!Array.isArray(extensions) || extensions.length > MAX_EXTENSIONS_PER_SESSION) {
          throw new Error(`Invalid extensions field (maximum ${MAX_EXTENSIONS_PER_SESSION})`);
        }
        for (const extension of extensions) {
          if (!this.validateExtensionCapability(extension)) {
            throw new Error(`Invalid extension capability: ${JSON.stringify(extension)}`);
          }
        }
        session.extensions = extensions;
        this.recomputeNamespaceOwners();
        for (const extension of extensions) {
          const owner = this.namespaceOwners.get(scopedExtensionKey(session.scopeId, extension.namespace));
          writeMessage(socket, {
            type: "extension_owner",
            namespace: extension.namespace,
            ...(owner ? { ownerId: owner.sessionId, ownerEpoch: owner.epoch } : {}),
          });
          const state = this.extensionStateManager.loadState(scopedExtensionStateNamespace(session.scopeId, extension.namespace));
          if (state) {
            writeMessage(socket, {
              type: "extension_state",
              namespace: extension.namespace,
              revision: state.revision,
              payload: state.payload,
            });
          }
        }
        break;
      }

      case "list": {
        if (typeof clientMessage.requestId !== "string") {
          throw new Error("Invalid list message");
        }

        const requester = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!requester || requester.socket !== socket) {
          throw new Error("List session not found");
        }
        const sessions = Array.from(this.sessions.values())
          .filter(session => sameScope(session.scopeId, requester.scopeId))
          .map(s => s.info);
        const requestId = clientMessage.requestId;
        writeMessage(socket, { type: "sessions", requestId, sessions });
        break;
      }

      case "send": {
        if (!currentKey) {
          throw new Error("Received send before register");
        }
        const policy = clientMessage.dispatchPolicy ?? "live_only";
        const message = clientMessage.message;
        const messageId = isMessage(message) ? message.id : "unknown";

        if (typeof clientMessage.to !== "string" || !isMessage(message)) {
          this.writeDeliveryFailure(socket, messageId, "Invalid message format", "E_INVALID_MESSAGE");
          break;
        }
        const fromSession = this.sessions.get(currentKey);
        if (!fromSession || fromSession.socket !== socket) {
          this.writeDeliveryFailure(socket, message.id, "Sender session not found", "E_SENDER_NOT_FOUND");
          break;
        }

        const brokerReceivedAt = Date.now();
        this.pruneAskEdges();
        this.pruneMessageReceiptRoutes(brokerReceivedAt);
        const replyEdge = message.replyTo ? this.askEdges.get(message.replyTo) : undefined;

        const hasTargetId = clientMessage.targetId !== undefined;
        const hasTargetEpoch = clientMessage.targetEpoch !== undefined;
        if (policy !== "async" && policy !== "live_only") {
          this.writeDeliveryFailure(socket, message.id, "Invalid dispatch policy", "E_INVALID_TARGET");
          break;
        }
        if ((hasTargetEpoch && !hasTargetId) ||
            (hasTargetId && (!isSessionId(clientMessage.targetId) || (!hasTargetEpoch && policy !== "async"))) ||
            (hasTargetEpoch && (typeof clientMessage.targetEpoch !== "string" || !clientMessage.targetEpoch.length))) {
          this.writeDeliveryFailure(socket, message.id, "Invalid exact destination", "E_INVALID_TARGET");
          break;
        }
        if (hasTargetId) {
          const targetId = clientMessage.targetId as string;
          const fingerprint = messageDeliveryFingerprint(message, targetId);
          // A replay is evidence inspection, not a renewed send authority.
          // A revoke or expiry may have happened since the earlier queued ACK.
          this.pruneMailboxMessages(brokerReceivedAt);
          // Replay validation checks the original content first, then expiry
          // and current approval. It never treats unsettled mail as queued.
          if (this.replayOrReject(socket, currentKey, message.id, fingerprint)) break;
          const exactTarget = this.sessions.get(scopedSessionKey(fromSession.scopeId, targetId));
          if (!exactTarget) {
            if (policy !== "async" || !fromSession.info.durableMailboxV1) {
              this.writeDeliveryFailure(socket, message.id, "Exact peer is offline; live asks are never queued", "E_TARGET_DISCONNECTED");
              break;
            }
            const approval = this.pairApprovals.state(fromSession.scopeId, fromSession.info.id, targetId);
            if (approval.mode === "none") {
              this.writeDeliveryFailure(socket, message.id, "This exact session pair is not approved", "E_PAIR_NOT_APPROVED");
              break;
            }
            const known = this.disconnectedSessions.get(scopedSessionKey(fromSession.scopeId, targetId));
            if (known && !known.info.durableMailboxV1) {
              this.writeDeliveryFailure(socket, message.id, "The exact peer uses an older pi-comms", "PEER_OUTDATED");
              break;
            }
            if (message.expectsReply) {
              this.writeDeliveryFailure(socket, message.id, "Live asks cannot enter the offline mailbox", "E_TARGET_DISCONNECTED");
              break;
            }
            try {
              this.queueMailboxMessage(fromSession, targetId, message, brokerReceivedAt);
              this.recordDelivery(currentKey, message.id, fingerprint, "queued");
              this.writeDeliverySuccess(socket, message.id, "queued");
            } catch (error) {
              const code = String(error).includes("MAILBOX_MESSAGE_TOO_LARGE") ? "E_MESSAGE_TOO_LARGE"
                : String(error).includes("MAILBOX_FULL") ? "MAILBOX_FULL"
                : String(error).includes("MAILBOX_UNREADABLE") ? "MAILBOX_UNREADABLE" : "MAILBOX_SAVE_FAILED";
              this.writeDeliveryFailure(socket, message.id, "Offline mail was not confirmed saved: " + String(error), code, false, code !== "MAILBOX_SAVE_FAILED");
            }
            break;
          }
          if (hasTargetEpoch && exactTarget.info.endpointEpoch !== clientMessage.targetEpoch) {
            this.recordDelivery(currentKey, message.id, fingerprint, "failed", "Target endpoint changed before delivery", "E_TARGET_REBOUND", true);
            this.writeDeliveryFailure(socket, message.id, "Target endpoint changed before delivery", "E_TARGET_REBOUND", true);
            break;
          }
          clientMessage.to = targetId;
        }

        const targets = this.findSessions(clientMessage.to, fromSession.scopeId);
        if (targets.length === 1) {
          if (message.replyTo && !replyEdge) {
            this.writeDeliveryFailure(socket, message.id, "Reply target does not match a pending ask", "E_REPLY_TARGET");
            break;
          }
          const target = targets[0];
          if (fromSession.info.durableMailboxV1 !== target.info.durableMailboxV1) {
            this.writeDeliveryFailure(socket, message.id, "The exact peer runs a different pi-comms mail protocol", "PEER_OUTDATED");
            break;
          }
          if (fromSession.info.pairConsentV1 || target.info.pairConsentV1) {
            if (!fromSession.info.pairConsentV1 || !target.info.pairConsentV1) {
              this.writeDeliveryFailure(socket, message.id, "One session runs an older pi-comms without shared pair approval", "PEER_OUTDATED");
              break;
            }
            if (this.pairApprovals.state(fromSession.scopeId, fromSession.info.id, target.info.id).mode === "none") {
              this.writeDeliveryFailure(socket, message.id, "This exact session pair is not approved", "E_PAIR_NOT_APPROVED");
              break;
            }
          }
          const fingerprint = messageDeliveryFingerprint(message, target.info.id);
          if (this.replayOrReject(socket, currentKey, message.id, fingerprint)) {
            break;
          }
          if (message.supersedes) {
            const supersededRoute = this.messageReceiptRoutes.get(message.supersedes);
            if (!supersededRoute || supersededRoute.from !== currentKey || supersededRoute.to !== target.key) {
              this.writeDeliveryFailure(socket, message.id, "Supersede target does not match a previous message from this sender to this receiver", "E_SUPERSEDE_TARGET");
              break;
            }
          }
          if (replyEdge && (replyEdge.to !== currentKey || replyEdge.from !== target.key)) {
            this.writeDeliveryFailure(socket, message.id, "Reply target does not match the pending ask", "E_REPLY_TARGET");
            break;
          }
          if (message.expectsReply) {
            const reverseEdge = Array.from(this.askEdges.entries()).find(([edgeMessageId, edge]) => edgeMessageId !== message.replyTo && edge.from === target.key && edge.to === currentKey);
            if (reverseEdge) {
              this.writeDeliveryFailure(socket, message.id, "Mutual ask refused: target session is already waiting for a reply from this session.", "E_MUTUAL_ASK");
              break;
            }
            this.writePendingAskRecord(message, fromSession, target.info, brokerReceivedAt);
            this.askEdges.set(message.id, {
              from: currentKey,
              to: target.key,
              ...(fromSession.scopeId ? { scopeId: fromSession.scopeId } : {}),
              createdAt: brokerReceivedAt,
            });
          }
          const deliveredMessage: Message = {
            ...message,
            brokerReceivedAt,
            brokerDeliveredAt: Date.now(),
          };
          if (message.supersedes) {
            const control: MessageControl = {
              action: "supersede",
              messageId: message.supersedes,
              supersededBy: message.id,
              timestamp: Date.now(),
            };
            writeMessage(target.socket, {
              type: "message_control",
              from: fromSession.info,
              control,
            });
            this.updateDeliveryRecord(currentKey, message.supersedes, "failed", `Superseded by ${message.id}`, "E_DELIVERY_SUPERSEDED");
          }
          this.messageReceiptRoutes.set(message.id, { from: currentKey, to: target.key, createdAt: brokerReceivedAt });
          writeMessage(target.socket, {
            type: "message",
            from: fromSession.info,
            message: deliveredMessage,
          });
          this.completeSocketDelivery(socket, currentKey, fromSession.scopeId, target, message, fingerprint);
          break;
        }

        if (targets.length > 1) {
          this.writeDeliveryFailure(socket, message.id, `Multiple sessions named \"${clientMessage.to}\" are connected. Use the session ID instead.`, "E_AMBIGUOUS_TARGET");
          break;
        }

        // No name/cwd/prefix offline routing. F12 queues only an exact, approved
        // targetId on the async policy path above. Never substitute a successor.

        this.writeDeliveryFailure(socket, message.id, "Session not found", "E_TARGET_NOT_FOUND");
        break;
      }

      case "message_receipt": {
        if (!currentKey) {
          throw new Error("Received message_receipt before register");
        }
        if (!isMessageReceipt(clientMessage.receipt)) {
          throw new Error("Invalid message_receipt message");
        }
        this.pruneMessageReceiptRoutes();
        // Only a receiver with a verified native-session write may release the
        // broker's durable copy. "queued" and socket receipt are not proof.
        if (clientMessage.receipt.status === "receiver_recorded") {
          const receiver = this.sessions.get(currentKey);
          const mail = this.mailbox.pending.find(item => item.message.id === clientMessage.receipt.messageId && item.targetKey === currentKey);
          if (receiver?.socket === socket && receiver.info.durableMailboxV1 && mail) {
            try {
              if (this.mailbox.settle(mail.fromKey, mail.message.id, "receiver_recorded")) {
                this.offeredMail.delete(mail.fromKey + ":" + mail.message.id + ":" + receiver.info.endpointEpoch);
              }
            } catch (error) { console.error("Durable receipt could not be saved:", error); }
          }
          // Continue through the original live-receipt route too. A sender
          // waiting for a receipt must not time out merely because a saved Pi
          // receiver used the new receiver_recorded status instead of queued.
        }
        const route = this.messageReceiptRoutes.get(clientMessage.receipt.messageId);
        const receiver = this.sessions.get(currentKey);
        const sender = route ? this.sessions.get(route.from) : undefined;
        if (route?.to === currentKey && receiver?.socket === socket && RECEIPT_PROOF_STATUSES.has(clientMessage.receipt.status)) {
          this.confirmPendingReceipt(this.deliveryRecordKey(route.from, clientMessage.receipt.messageId), socket);
        }
        if (route?.to === currentKey && receiver?.socket === socket && sender) {
          writeMessage(sender.socket, {
            type: "message_receipt",
            from: receiver.info,
            receipt: clientMessage.receipt,
          });
        }
        break;
      }

      case "cancel_message": {
        if (!currentKey) {
          throw new Error("Received cancel_message before register");
        }
        if (typeof clientMessage.messageId !== "string") {
          throw new Error("Invalid cancel_message message");
        }
        this.pruneMessageReceiptRoutes();
        this.pruneMailboxMessages();
        const sender = this.sessions.get(currentKey);
        const mail = this.mailbox.pending.find(x => x.message.id === clientMessage.messageId && x.fromKey === currentKey);
        if (mail && sender?.socket === socket) {
          try {
            this.mailbox.settle(mail.fromKey, mail.message.id, "cancelled");
            this.updateDeliveryRecord(currentKey, clientMessage.messageId, "failed", "Sender cancelled the queued delivery", "E_DELIVERY_CANCELLED");
            writeMessage(socket, { type: "delivered", messageId: clientMessage.messageId });
          } catch (error) {
            this.writeDeliveryFailure(socket, clientMessage.messageId, String(error), "MAILBOX_SAVE_FAILED");
          }
          break;
        }
        const route = this.messageReceiptRoutes.get(clientMessage.messageId);
        const receiver = route ? this.sessions.get(route.to) : undefined;
        if (route?.from !== currentKey || sender?.socket !== socket || !receiver) {
          writeMessage(socket, {
            type: "delivery_failed",
            messageId: clientMessage.messageId,
            reason: "Message cannot be cancelled by this session",
          });
          break;
        }
        writeMessage(receiver.socket, {
          type: "message_control",
          from: sender.info,
          control: {
            action: "cancel",
            messageId: clientMessage.messageId,
            timestamp: Date.now(),
          },
        });
        const edge = this.askEdges.get(clientMessage.messageId);
        if (edge?.from === currentKey) {
          this.askEdges.delete(clientMessage.messageId);
          this.removePendingAskRecord(clientMessage.messageId, sender.scopeId);
        }
        this.updateDeliveryRecord(currentKey, clientMessage.messageId, "failed", "Sender cancelled the delivery", "E_DELIVERY_CANCELLED");
        writeMessage(socket, { type: "delivered", messageId: clientMessage.messageId });
        break;
      }

      case "cancel_ask": {
        if (!currentKey) {
          throw new Error("Received cancel_ask before register");
        }
        if (typeof clientMessage.messageId !== "string") {
          throw new Error("Invalid cancel_ask message");
        }
        const session = this.sessions.get(currentKey);
        const edge = this.askEdges.get(clientMessage.messageId);
        if (session?.socket === socket && edge?.from === currentKey) {
          this.askEdges.delete(clientMessage.messageId);
          this.removePendingAskRecord(clientMessage.messageId, session.scopeId);
        }
        break;
      }

      case "presence": {
        if (!currentKey) {
          throw new Error("Received presence before register");
        }
        const session = this.sessions.get(currentKey);
        if (session?.socket === socket) {
          let changed = false;
          if (clientMessage.name !== undefined) {
            if (typeof clientMessage.name !== "string") {
              throw new Error("Invalid presence name");
            }
            if (session.info.name !== clientMessage.name) {
              session.info.name = clientMessage.name;
              changed = true;
            }
          }
          if (clientMessage.runtimeFallbackAlias !== undefined) {
            if (typeof clientMessage.runtimeFallbackAlias !== "boolean") {
              throw new Error("Invalid presence runtimeFallbackAlias");
            }
            if (session.info.runtimeFallbackAlias !== clientMessage.runtimeFallbackAlias) {
              session.info.runtimeFallbackAlias = clientMessage.runtimeFallbackAlias;
              changed = true;
            }
          }
          if (clientMessage.status !== undefined) {
            if (typeof clientMessage.status !== "string") {
              throw new Error("Invalid presence status");
            }
            if (session.info.status !== clientMessage.status) {
              session.info.status = clientMessage.status;
              changed = true;
            }
            // Only a status-bearing report refreshes this timestamp. Name-only updates
            // and other broker traffic must not make old activity appear current.
            session.info.statusReportedAt = Date.now();
          }
          if (clientMessage.model !== undefined) {
            if (typeof clientMessage.model !== "string") {
              throw new Error("Invalid presence model");
            }
            if (session.info.model !== clientMessage.model) {
              session.info.model = clientMessage.model;
              changed = true;
            }
          }
          // Context-usage fields: a number updates, an explicit null CLEARS (the
          // value is unknown right after a compaction — delete rather than carry
          // the stale-high value forward), undefined leaves the field untouched.
          if (clientMessage.contextPct !== undefined) {
            if (clientMessage.contextPct === null) {
              if (session.info.contextPct !== undefined) { delete session.info.contextPct; changed = true; }
            } else if (typeof clientMessage.contextPct !== "number") {
              throw new Error("Invalid presence contextPct");
            } else if (session.info.contextPct !== clientMessage.contextPct) {
              session.info.contextPct = clientMessage.contextPct;
              changed = true;
            }
          }
          if (clientMessage.contextTokens !== undefined) {
            if (clientMessage.contextTokens === null) {
              if (session.info.contextTokens !== undefined) { delete session.info.contextTokens; changed = true; }
            } else if (typeof clientMessage.contextTokens !== "number") {
              throw new Error("Invalid presence contextTokens");
            } else if (session.info.contextTokens !== clientMessage.contextTokens) {
              session.info.contextTokens = clientMessage.contextTokens;
              changed = true;
            }
          }
          if (clientMessage.contextWindow !== undefined) {
            if (clientMessage.contextWindow === null) {
              if (session.info.contextWindow !== undefined) { delete session.info.contextWindow; changed = true; }
            } else if (typeof clientMessage.contextWindow !== "number") {
              throw new Error("Invalid presence contextWindow");
            } else if (session.info.contextWindow !== clientMessage.contextWindow) {
              session.info.contextWindow = clientMessage.contextWindow;
              changed = true;
            }
          }
          const now = Date.now();
          session.info.lastActivity = now;
          if (changed || now - session.lastPresenceBroadcastAt >= PRESENCE_HEARTBEAT_MS) {
            session.lastPresenceBroadcastAt = now;
            this.broadcast({ type: "presence_update", session: session.info }, currentKey, session.scopeId);
          }
        }
        break;
      }

      case "mailbox_evidence": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || session.socket !== socket || !session.info.durableMailboxV1 ||
            typeof clientMessage.requestId !== "string" ||
            !Array.isArray(clientMessage.ids) || clientMessage.ids.length > 30 ||
            clientMessage.ids.some(id => typeof id !== "string")) {
          throw Error("Invalid mailbox evidence query");
        }
        this.pruneMailboxMessages();
        const items = clientMessage.ids.map(id => {
          const item = this.mailbox.lookup(currentKey!, id);
          if (!item) return { id, state: "unknown" as const, ...(this.mailbox.blocked ? { reason: "broker mailbox unreadable; delivery evidence cannot be checked" } : {}) };
          if ("message" in item) {
            const expired = item.expiresAt <= Date.now();
            const ended = this.pairApprovals.state(item.scope ?? undefined, item.from.id, item.targetId).mode === "none";
            if (expired || ended) {
              return { id, state: "unknown" as const,
                reason: expired ? "mail expired but its terminal outcome could not be saved" :
                  "pair approval ended but its terminal outcome could not be saved",
                targetId: item.targetId, at: item.queuedAt };
            }
          }
          return { id, state: ("message" in item ? "queued" : item.outcome),
            targetId: item.targetId, at: "message" in item ? item.queuedAt : item.at,
            fingerprint: item.fingerprint };
        });
        writeMessage(socket, { type: "mailbox_evidence_result", requestId: clientMessage.requestId, items });
        break;
      }

      case "pair_list": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || !session.info.pairConsentV1 || typeof clientMessage.requestId !== "string") {
          throw Error("Invalid pair list request");
        }
        const allItems = this.pairApprovals.list(session.scopeId, session.info.id);
        if (session.info.pairTableV3) {
          writeMessage(socket, {
            type: "pair_list_result",
            requestId: clientMessage.requestId,
            items: allItems,
            defaultAllow: this.pairApprovals.defaultAllow,
            trustRevision: this.pairApprovals.currentRevision,
          });
        } else {
          const legacyItems = allItems
            .filter((item) => item.mode !== "none")
            .map(({ revoked: _revoked, ...rest }) => rest);
          writeMessage(socket, { type: "pair_list_result", requestId: clientMessage.requestId, items: legacyItems });
        }
        this.flushMailboxForSession(session);
        break;
      }

      case "pair_decide": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || !session.info.pairConsentV1 || typeof clientMessage.requestId !== "string") {
          throw Error("Invalid pair decision request");
        }
        const peerId = clientMessage.peerId;
        const mode = clientMessage.mode;
        const context = typeof clientMessage.context === "string" ? clientMessage.context : "";
        const explicit = clientMessage.explicit !== false;
        if (typeof peerId !== "string" || !isSessionId(peerId) || peerId === session.info.id ||
            (mode !== "session" && mode !== "remembered" && mode !== "none") ||
            context.length > 300) {
          writeMessage(socket, { type: "pair_decision_result", requestId: clientMessage.requestId, error: "PAIR_INVALID_DECISION" });
          break;
        }
        if (mode !== "none") {
          if (!session.info.durableMailboxV1) {
            writeMessage(socket, { type: "pair_decision_result", requestId: clientMessage.requestId,
              error: "PEER_OUTDATED: both sessions need the durable-mailbox-v1 protocol to approve new contact" });
            break;
          }
          const onlinePeer = this.sessions.get(scopedSessionKey(session.scopeId, peerId));
          if (onlinePeer && (!onlinePeer.info.pairConsentV1 || !onlinePeer.info.durableMailboxV1)) {
            writeMessage(socket, { type: "pair_decision_result", requestId: clientMessage.requestId,
              error: "PEER_OUTDATED: both sessions need the durable-mailbox-v1 protocol to approve new contact" });
            break;
          }
        }
        try {
          const status = this.pairApprovals.decide(
            session.scopeId,
            session.info.id,
            peerId,
            mode,
            context.trim() || "Approved",
            {
              explicit,
              beforeGrant: (a, b) => this.mailbox.endPendingPair(session.scopeId ?? null, a, b),
            },
          );
          this.pruneMailboxMessages(); // revocation ends undelivered mail before acknowledgment
          this.publishPair(session.scopeId, session.info.id, peerId, mode === "none" ? "ended" : undefined);
          const wireStatus = session.info.pairTableV3
            ? status
            : { peer: status.peer, mode: status.mode, revision: status.revision, ...(status.context !== undefined ? { context: status.context } : {}) };
          writeMessage(socket, { type: "pair_decision_result", requestId: clientMessage.requestId, status: wireStatus });
        } catch (error) {
          // Only this decision fails; earlier approvals and other pairs are unchanged.
          const text = error instanceof Error ? error.message : String(error);
          writeMessage(socket, { type: "pair_decision_result", requestId: clientMessage.requestId, error: text.startsWith("MAILBOX_UNREADABLE:") || text.startsWith("PAIR_SAVE_FAILED:") ? text : `PAIR_SAVE_FAILED: ${text}` });
        }
        break;
      }

      case "pair_decide_many": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || !session.info.pairConsentV1 || typeof clientMessage.requestId !== "string") {
          throw Error("Invalid pair batch request");
        }
        const rawPeerIds = clientMessage.peerIds;
        const mode = clientMessage.mode;
        const context = typeof clientMessage.context === "string" ? clientMessage.context : "Approved";
        const explicit = clientMessage.explicit !== false;
        const mesh = clientMessage.mesh === true;
        const meshAnchorId = typeof clientMessage.meshAnchorId === "string" && isSessionId(clientMessage.meshAnchorId)
          ? clientMessage.meshAnchorId
          : undefined;
        if (
          !Array.isArray(rawPeerIds) ||
          rawPeerIds.length === 0 ||
          rawPeerIds.length > 200 ||
          rawPeerIds.some((id) => typeof id !== "string" || !isSessionId(id)) ||
          (mode !== "session" && mode !== "remembered" && mode !== "none") ||
          context.length > 300
        ) {
          writeMessage(socket, { type: "pair_batch_result", requestId: clientMessage.requestId, error: "PAIR_INVALID_DECISION" });
          break;
        }
        const peerIds = rawPeerIds as string[];
        if (mode !== "none") {
          if (!session.info.durableMailboxV1) {
            writeMessage(socket, { type: "pair_batch_result", requestId: clientMessage.requestId,
              error: "PEER_OUTDATED: both sessions need the durable-mailbox-v1 protocol to approve new contact" });
            break;
          }
          let outdatedFound = false;
          for (const peerId of peerIds) {
            const onlinePeer = this.sessions.get(scopedSessionKey(session.scopeId, peerId));
            if (onlinePeer && (!onlinePeer.info.pairConsentV1 || !onlinePeer.info.durableMailboxV1)) {
              outdatedFound = true;
              break;
            }
          }
          if (outdatedFound) {
            writeMessage(socket, { type: "pair_batch_result", requestId: clientMessage.requestId,
              error: "PEER_OUTDATED: both sessions need the durable-mailbox-v1 protocol to approve new contact" });
            break;
          }
        }
        try {
          const { statuses, affectedPairs } = this.pairApprovals.decideMany(
            session.scopeId,
            session.info.id,
            peerIds,
            mode,
            context.trim() || "Approved",
            {
              explicit,
              mesh,
              ...(meshAnchorId ? { meshAnchorId } : {}),
              beforeGrant: (a, b) => this.mailbox.endPendingPair(session.scopeId ?? null, a, b),
            },
          );
          this.pruneMailboxMessages();
          for (const [a, b] of affectedPairs) {
            this.publishPair(session.scopeId, a, b, mode === "none" ? "ended" : undefined);
          }
          writeMessage(socket, { type: "pair_batch_result", requestId: clientMessage.requestId, statuses });
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          writeMessage(socket, { type: "pair_batch_result", requestId: clientMessage.requestId, error: text.startsWith("MAILBOX_UNREADABLE:") || text.startsWith("PAIR_SAVE_FAILED:") ? text : `PAIR_SAVE_FAILED: ${text}` });
        }
        break;
      }

      case "pair_carry_over": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || !session.info.pairConsentV1 || typeof clientMessage.requestId !== "string") {
          throw Error("Invalid pair carry-over request");
        }
        const fromSessionId = clientMessage.fromSessionId;
        const toSessionId = clientMessage.toSessionId;
        if (
          typeof fromSessionId !== "string" ||
          !isSessionId(fromSessionId) ||
          typeof toSessionId !== "string" ||
          !isSessionId(toSessionId) ||
          (toSessionId !== session.info.id && fromSessionId !== session.info.id)
        ) {
          writeMessage(socket, { type: "pair_carry_over_result", requestId: clientMessage.requestId, error: "PAIR_INVALID_DECISION" });
          break;
        }
        try {
          const { statuses, affectedPairs, copied } = this.pairApprovals.carryOver(
            session.scopeId,
            fromSessionId,
            toSessionId,
            {
              beforeGrant: (a, b) => this.mailbox.endPendingPair(session.scopeId ?? null, a, b),
            },
          );
          this.pruneMailboxMessages();
          for (const [a, b] of affectedPairs) {
            this.publishPair(session.scopeId, a, b);
          }
          writeMessage(socket, { type: "pair_carry_over_result", requestId: clientMessage.requestId, statuses, copied });
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          writeMessage(socket, { type: "pair_carry_over_result", requestId: clientMessage.requestId, error: text.startsWith("MAILBOX_UNREADABLE:") || text.startsWith("PAIR_SAVE_FAILED:") ? text : `PAIR_SAVE_FAILED: ${text}` });
        }
        break;
      }

      case "pair_trust_set": {
        const session = currentKey ? this.sessions.get(currentKey) : undefined;
        if (!session || !session.info.pairConsentV1 || typeof clientMessage.requestId !== "string") {
          throw Error("Invalid pair trust request");
        }
        if (typeof clientMessage.defaultAllow !== "boolean") {
          writeMessage(socket, { type: "pair_trust_result", requestId: clientMessage.requestId, error: "PAIR_INVALID_DECISION" });
          break;
        }
        try {
          const result = this.pairApprovals.setDefaultAllow(clientMessage.defaultAllow, {
            beforeEnable: () => {
              // Ensure no stale denied/unapproved pending mail is revived when turning local trust on.
              for (const item of [...this.mailbox.pending]) {
                if (this.pairApprovals.state(item.scope ?? undefined, item.from.id, item.targetId).mode === "none") {
                  this.mailbox.endPendingPair(item.scope, item.from.id, item.targetId);
                }
              }
            },
          });
          this.pruneMailboxMessages();
          if (result.changed) {
            this.publishTrustUpdate(result.defaultAllow, result.revision);
          }
          writeMessage(socket, {
            type: "pair_trust_result",
            requestId: clientMessage.requestId,
            defaultAllow: result.defaultAllow,
            revision: result.revision,
          });
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          writeMessage(socket, { type: "pair_trust_result", requestId: clientMessage.requestId, error: text.startsWith("MAILBOX_UNREADABLE:") || text.startsWith("PAIR_SAVE_FAILED:") ? text : `PAIR_SAVE_FAILED: ${text}` });
        }
        break;
      }

      case "extension_publish": {
        this.handleExtensionPublish(socket, currentKey, clientMessage);
        break;
      }

      case "extension_state_commit": {
        this.handleExtensionStateCommit(socket, currentKey, clientMessage);
        break;
      }

      default:
        throw new Error(`Unknown client message type: ${clientMessage.type}`);
    }
  }

  private rememberDisconnectedSession(session: ConnectedSession, now = Date.now()): void {
    this.disconnectedSessions.set(session.key, {
      info: { ...session.info },
      key: session.key,
      ...(session.scopeId ? { scopeId: session.scopeId } : {}),
      disconnectedAt: now,
    });
    this.pruneDisconnectedSessions(now);
  }

  private pruneDisconnectedSessions(now = Date.now()): void {
    for (const [sessionId, session] of this.disconnectedSessions) {
      if (now - session.disconnectedAt > DISCONNECTED_SESSION_RETENTION_MS) {
        this.disconnectedSessions.delete(sessionId);
      }
    }
  }

  private pruneMailboxMessages(now = Date.now()): void {
    try {
      const ended = this.mailbox.expire(now, item =>
        this.pairApprovals.state(item.scope ?? undefined, item.from.id, item.targetId).mode !== "none");
      for (const outcome of ended) {
        const code = outcome.outcome === "expired" ? "E_DELIVERY_EXPIRED" : "E_PAIR_NOT_APPROVED";
        this.updateDeliveryRecord(outcome.fromKey, outcome.id, "failed", outcome.outcome, code);
      }
    } catch (error) { console.error("Mailbox expiry could not be committed:", error); }
  }

  private queueMailboxMessage(from: ConnectedSession, targetId: string, message: Message, brokerReceivedAt: number): void {
    // An accepted payload must remain deliverable through the existing 1 MiB
    // frame, including the broker's delivery metadata and sender identity.
    const deliveryFrame = { type: "message", from: from.info,
      message: { ...message, brokerReceivedAt, brokerDeliveredAt: brokerReceivedAt } };
    if (Buffer.byteLength(JSON.stringify(message), "utf8") > 900_000 ||
        Buffer.byteLength(JSON.stringify(deliveryFrame), "utf8") > MAX_FRAME_BYTES)
      throw Error("MAILBOX_MESSAGE_TOO_LARGE");
    this.pruneMailboxMessages(brokerReceivedAt);
    const item: MailItem = {
      from: { ...from.info }, fromKey: from.key, targetKey: scopedSessionKey(from.scopeId, targetId),
      targetId, scope: from.scopeId ?? null, message: { ...message },
      queuedAt: brokerReceivedAt, expiresAt: brokerReceivedAt + MAIL_TTL_MS,
      fingerprint: mailFingerprint(message, targetId),
    };
    this.mailbox.enqueue(item); // atomic commit happens before "queued" is acknowledged
  }

  private writeDeliverySuccess(socket: net.Socket, messageId: string, delivery: "socket_delivered" | "queued" | "receiver_recorded"): void {
    writeMessage(socket, { type: "delivered", messageId, delivery, retryable: false, outcomeKnown: true });
  }

  private writeDeliveryFailure(socket: net.Socket, messageId: string, reason: string, code: string, retryable = false, outcomeKnown = true): void {
    writeMessage(socket, { type: "delivery_failed", messageId, reason, delivery: outcomeKnown ? "failed" : "unknown", code, retryable, outcomeKnown });
  }

  private releaseReplyEdge(replyTo: string | undefined, scopeId: string | undefined): void {
    if (!replyTo) return;
    this.askEdges.delete(replyTo);
    this.removePendingAskRecord(replyTo, scopeId);
  }

  // A receiver that promised receipts must confirm before the sender hears "delivered":
  // a socket whose process died still accepts writes.
  private completeSocketDelivery(senderSocket: net.Socket, fromKey: string, scopeId: string | undefined, target: ConnectedSession, message: Message, fingerprint: string): void {
    if (!target.acknowledgesReceipts) {
      this.releaseReplyEdge(message.replyTo, scopeId);
      this.recordDelivery(fromKey, message.id, fingerprint, "socket_delivered");
      this.writeDeliverySuccess(senderSocket, message.id, "socket_delivered");
      return;
    }
    const key = this.deliveryRecordKey(fromKey, message.id);
    this.recordDelivery(fromKey, message.id, fingerprint, "unknown");
    const timer = setTimeout(() => {
      this.failPendingReceipt(key, `Receiver did not confirm receipt within ${RECEIPT_TIMEOUT_MS}ms`, "E_RECEIPT_TIMEOUT");
    }, RECEIPT_TIMEOUT_MS);
    timer.unref();
    this.pendingReceipts.set(key, {
      senderSocket,
      fromKey,
      messageId: message.id,
      targetSocket: target.socket,
      ...(scopeId ? { scopeId } : {}),
      ...(message.replyTo ? { replyTo: message.replyTo } : {}),
      timer,
    });
  }

  private confirmPendingReceipt(key: string, receiverSocket: net.Socket): void {
    const pending = this.pendingReceipts.get(key);
    if (!pending || pending.targetSocket !== receiverSocket) return;
    clearTimeout(pending.timer);
    this.pendingReceipts.delete(key);
    // A cancel or supersede may already have settled the record while the receipt was in flight.
    if (this.deliveryRecords.get(key)?.state === "unknown") {
      this.updateDeliveryRecord(pending.fromKey, pending.messageId, "socket_delivered");
    }
    // Release the answered ask only now, so a retry of an unconfirmed reply still matches it.
    this.releaseReplyEdge(pending.replyTo, pending.scopeId);
    if (pending.senderSocket.writable) this.writeDeliverySuccess(pending.senderSocket, pending.messageId, "socket_delivered");
  }

  private failPendingReceipt(key: string, reason: string, code: string): void {
    const pending = this.pendingReceipts.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    this.pendingReceipts.delete(key);
    // An unconfirmed ask keeps its edge, so a receiver that was only slow can still
    // reply. pruneAskEdges expires it after the ask timeout if no reply comes.
    if (pending.senderSocket.writable) {
      writeMessage(pending.senderSocket, { type: "delivery_failed", messageId: pending.messageId, reason, delivery: "unknown", code, retryable: true, outcomeKnown: false });
    }
  }

  private settlePendingReceiptsForSocket(socket: net.Socket): void {
    for (const [key, pending] of this.pendingReceipts) {
      // A closed sender socket is unwritable, so this reason only ever reaches a live sender.
      if (pending.targetSocket === socket || pending.senderSocket === socket) {
        this.failPendingReceipt(key, "Receiver disconnected before confirming receipt", "E_RECEIVER_DISCONNECTED");
      }
    }
  }

  private deliveryRecordKey(fromSessionId: string, messageId: string): string {
    return JSON.stringify([fromSessionId, messageId]);
  }

  private replayOrReject(socket: net.Socket, fromSessionId: string, messageId: string, fingerprint: string): boolean {
    this.pruneDeliveryRecords();
    const key = this.deliveryRecordKey(fromSessionId, messageId);
    const persisted = this.mailbox.lookup(fromSessionId, messageId);
    if (persisted) {
      if (persisted.fingerprint !== createHash('sha256').update(fingerprint).digest('hex')) {
        this.writeDeliveryFailure(socket, messageId, "Message ID reused with different content", "E_MESSAGE_ID_REUSE");
      } else if ("message" in persisted) {
        if (persisted.expiresAt <= Date.now()) {
          this.writeDeliveryFailure(socket, messageId, "Queued mail expired but its terminal outcome could not be saved",
            "MAILBOX_SAVE_FAILED", false, false);
        } else if (this.pairApprovals.state(persisted.scope ?? undefined, persisted.from.id, persisted.targetId).mode === "none") {
          this.writeDeliveryFailure(socket, messageId, "Queued mail was revoked but its terminal outcome could not be saved",
            "E_PAIR_NOT_APPROVED");
        } else {
          this.writeDeliverySuccess(socket, messageId, "queued");
        }
      } else if (persisted.outcome === "receiver_recorded") {
        this.writeDeliverySuccess(socket, messageId, "receiver_recorded");
      } else {
        const code = persisted.outcome === "expired" ? "E_DELIVERY_EXPIRED" :
          persisted.outcome === "contact_ended" ? "E_PAIR_NOT_APPROVED" :
          persisted.outcome === "peer_outdated" ? "PEER_OUTDATED" : "E_DELIVERY_CANCELLED";
        this.writeDeliveryFailure(socket, messageId, "Prior queued mail ended: " + persisted.outcome, code);
      }
      return true;
    }
    const record = this.deliveryRecords.get(key);
    if (!record) return false;
    if (record.fingerprint !== fingerprint) {
      this.writeDeliveryFailure(socket, messageId, "Message id was reused with different authored content", "E_MESSAGE_ID_REUSE");
      return true;
    }
    if (record.state === "unknown") {
      const pending = this.pendingReceipts.get(key);
      if (pending) {
        // The receipt is still in flight; its outcome answers this retry.
        pending.senderSocket = socket;
        return true;
      }
      // Receivers drop duplicate message ids, so a retry of an unconfirmed delivery is safe.
      this.deliveryRecords.delete(key);
      return false;
    }
    if (record.code === "E_TARGET_REBOUND" && record.retryable) {
      return false;
    }
    if (record.state === "socket_delivered" || record.state === "queued") {
      this.writeDeliverySuccess(socket, messageId, record.state);
    } else {
      this.writeDeliveryFailure(socket, messageId, record.reason ?? "Previous delivery failed", record.code ?? "E_DELIVERY_FAILED", record.retryable);
    }
    return true;
  }

  private recordDelivery(fromSessionId: string, messageId: string, fingerprint: string, state: DeliveryState, reason?: string, code?: string, retryable = false): void {
    this.pruneDeliveryRecords();
    while (this.deliveryRecords.size >= MAX_DELIVERY_RECORDS) {
      const oldest = this.deliveryRecords.keys().next().value;
      if (oldest === undefined) break;
      this.deliveryRecords.delete(oldest);
    }
    this.deliveryRecords.set(this.deliveryRecordKey(fromSessionId, messageId), {
      fingerprint,
      state,
      ...(reason ? { reason } : {}),
      ...(code ? { code } : {}),
      retryable,
      createdAt: Date.now(),
    });
  }

  private pruneDeliveryRecords(now = Date.now()): void {
    for (const [key, record] of this.deliveryRecords) {
      if (now - record.createdAt > DELIVERY_RECORD_RETENTION_MS) this.deliveryRecords.delete(key);
    }
  }

  private updateDeliveryRecord(fromSessionId: string, messageId: string, state: DeliveryState, reason?: string, code?: string): void {
    const record = this.deliveryRecords.get(this.deliveryRecordKey(fromSessionId, messageId));
    if (!record) return;
    record.state = state;
    record.reason = reason;
    record.code = code;
    record.retryable = false;
  }

  private flushMailboxForSession(session: ConnectedSession, now = Date.now()): void {
    this.pruneMailboxMessages(now);
    if (this.mailbox.blocked || this.sessions.get(session.key) !== session) return;
    for (const item of this.mailbox.pending) {
      if (item.targetKey !== session.key || item.targetId !== session.info.id ||
          item.scope !== (session.scopeId ?? null) || item.expiresAt <= now) continue;
      // An expired payload is held if its terminal outcome could not be saved.
      const permission = this.pairApprovals.state(session.scopeId, item.from.id, session.info.id);
      if (permission.mode === "none" || !session.info.durableMailboxV1 || !session.info.pairConsentV1) {
        try { this.mailbox.settle(item.fromKey, item.message.id, permission.mode === "none" ? "contact_ended" : "peer_outdated"); }
        catch (error) { console.error("Mailbox terminal save failed:", error); }
        continue;
      }
      const offerKey = item.fromKey + ":" + item.message.id + ":" + session.info.endpointEpoch;
      if (this.offeredMail.has(offerKey)) continue;
      if (session.socket.writableLength >= MAX_FRAME_BYTES) {
        session.socket.once("drain", () => {
          if (this.sessions.get(session.key) === session) this.flushMailboxForSession(session);
        });
        return;
      }
      this.offeredMail.add(offerKey);
      this.messageReceiptRoutes.set(item.message.id, {
        from: item.fromKey, to: session.key, createdAt: now,
      });
      writeMessage(session.socket, {
        type: "message", from: item.from,
        message: { ...item.message, brokerReceivedAt: item.queuedAt, brokerDeliveredAt: Date.now() },
      });
      // Keep the payload until the receiver confirms an actual saved native
      // entry. A dropped socket can reoffer the SAME ID on its next registration.
    }
  }

  private pruneAskEdges(now = Date.now()): void {
    this.prunePendingAskRecords(now);
    for (const [messageId, edge] of this.askEdges) {
      if (now - edge.createdAt > this.askTimeoutMs) {
        this.askEdges.delete(messageId);
        this.removePendingAskRecord(messageId, edge.scopeId);
      }
    }
  }

  private clearAskEdgesForSession(sessionKey: string): void {
    for (const [messageId, edge] of this.askEdges) {
      if (edge.from === sessionKey || edge.to === sessionKey) {
        this.askEdges.delete(messageId);
        this.removePendingAskRecord(messageId, edge.scopeId);
      }
    }
  }

  private writePendingAskRecord(message: Message, from: ConnectedSession, target: SessionInfo, createdAt: number): void {
    ensurePendingAskRecordDir();
    const record: PendingAskRecord = {
      askId: message.id,
      messageId: message.id,
      asker: { sessionId: from.info.id, name: from.info.name ?? null },
      target: { sessionId: target.id, name: target.name ?? null },
      question: message.content.text,
      createdAt,
      expiresAt: createdAt + this.askTimeoutMs,
    };
    const filePath = scopedPendingAskRecordPath(from.scopeId, message.id);
    writeFileSync(filePath, `${JSON.stringify(record, null, 2)}\n`, { mode: INTERCOM_RUNTIME_FILE_MODE });
    restrictIntercomRuntimeFile(filePath);
  }

  private removePendingAskRecord(messageId: string, scopeId?: string): void {
    try {
      unlinkSync(scopedPendingAskRecordPath(scopeId, messageId));
    } catch (error) {
      if (!isRecord(error) || error.code !== "ENOENT") {
        throw error;
      }
    }
  }

  private prunePendingAskRecords(now = Date.now()): void {
    ensurePendingAskRecordDir();
    for (const entry of readdirSync(PENDING_ASKS_DIR, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".json")) {
        continue;
      }
      const filePath = join(PENDING_ASKS_DIR, entry.name);
      let parsed: unknown;
      try {
        parsed = JSON.parse(readFileSync(filePath, "utf-8"));
      } catch {
        unlinkSync(filePath);
        continue;
      }
      if (!isPendingAskRecord(parsed) || now > parsed.expiresAt) {
        unlinkSync(filePath);
      }
    }
  }

  private pruneMessageReceiptRoutes(now = Date.now()): void {
    for (const [messageId, route] of this.messageReceiptRoutes) {
      if (now - route.createdAt > MESSAGE_RECEIPT_ROUTE_RETENTION_MS) {
        this.messageReceiptRoutes.delete(messageId);
      }
    }
  }

  private clearMessageReceiptRoutesForSession(sessionKey: string): void {
    for (const [messageId, route] of this.messageReceiptRoutes) {
      if (route.from === sessionKey || route.to === sessionKey) {
        this.messageReceiptRoutes.delete(messageId);
      }
    }
  }

  private findSessions(nameOrId: string, scopeId: string | undefined): ConnectedSession[] {
    const byId = this.sessions.get(scopedSessionKey(scopeId, nameOrId));
    if (byId) {
      return [byId];
    }

    const lowerName = nameOrId.toLowerCase();
    const byName = Array.from(this.sessions.values()).filter(session => sameScope(session.scopeId, scopeId) && session.info.name?.toLowerCase() === lowerName);
    if (byName.length > 0) {
      return byName;
    }

    return Array.from(this.sessions.entries())
      .filter(([, session]) => sameScope(session.scopeId, scopeId) && session.info.id.startsWith(nameOrId))
      .map(([, session]) => session);
  }

  private broadcast(msg: BrokerMessage, exclude?: string, scopeId?: string): void {
    for (const [id, session] of this.sessions) {
      if (id !== exclude && sameScope(session.scopeId, scopeId)) {
        writeMessage(session.socket, msg);
      }
    }
  }

  private validateExtensionCapability(cap: unknown): cap is ExtensionCapability {
    if (typeof cap !== "object" || cap === null) {
      return false;
    }
    const c = cap as Record<string, unknown>;
    if (typeof c.namespace !== "string" || typeof c.ownerEligible !== "boolean") {
      return false;
    }
    return this.validateNamespace(c.namespace);
  }

  private validateNamespace(ns: string): boolean {
    // ^[a-z0-9][a-z0-9._/-]{0,63}$
    if (ns.length === 0 || ns.length > 64) {
      return false;
    }
    if (!/^[a-z0-9]/.test(ns)) {
      return false;
    }
    if (!/^[a-z0-9][a-z0-9._/-]*$/.test(ns)) {
      return false;
    }
    return true;
  }

  private recomputeNamespaceOwners(): void {
    const namespaces = new Map<string, { namespace: string; scopeId?: string }>();
    for (const [key, owner] of this.namespaceOwners) {
      namespaces.set(key, {
        namespace: owner.namespace,
        ...(owner.scopeId ? { scopeId: owner.scopeId } : {}),
      });
    }
    for (const session of this.sessions.values()) {
      for (const extension of session.extensions ?? []) {
        namespaces.set(scopedExtensionKey(session.scopeId, extension.namespace), {
          namespace: extension.namespace,
          ...(session.scopeId ? { scopeId: session.scopeId } : {}),
        });
      }
    }

    // For each namespace, elect owner by (startedAt, sessionId).
    for (const [namespaceKey, scopedNamespace] of namespaces) {
      const { namespace, scopeId } = scopedNamespace;
      const candidates: Array<{ sessionKey: string; session: ConnectedSession }> = [];
      for (const [sessionKey, session] of this.sessions) {
        if (session.extensions) {
          const hasNamespace = session.extensions.some(
            (ext) => sameScope(session.scopeId, scopeId) && ext.namespace === namespace && ext.ownerEligible
          );
          if (hasNamespace) {
            candidates.push({ sessionKey, session });
          }
        }
      }

      if (candidates.length === 0) {
        if (this.namespaceOwners.delete(namespaceKey)) {
          for (const session of this.sessions.values()) {
            const isCapable = sameScope(session.scopeId, scopeId)
              && session.extensions?.some((extension) => extension.namespace === namespace);
            if (isCapable) {
              writeMessage(session.socket, { type: "extension_owner", namespace });
            }
          }
        }
        continue;
      }

      // Use broker-owned registration order so clients cannot seize authority
      // by backdating their advertised session start time. Stable-ID socket
      // replacements preserve the original order.
      candidates.sort((a, b) => {
        if (a.session.ownerOrder !== b.session.ownerOrder) {
          return a.session.ownerOrder - b.session.ownerOrder;
        }
        return a.session.info.id.localeCompare(b.session.info.id);
      });

      const winner = candidates[0];
      const existing = this.namespaceOwners.get(namespaceKey);

      const ownerChanged = !existing || existing.sessionKey !== winner.sessionKey;
      const socketChanged = existing && existing.socket !== winner.session.socket;

      if (ownerChanged || socketChanged) {
        const epoch = randomUUID();
        this.namespaceOwners.set(namespaceKey, {
          namespace,
          sessionKey: winner.sessionKey,
          sessionId: winner.session.info.id,
          socket: winner.session.socket,
          epoch,
          ...(scopeId ? { scopeId } : {}),
        });

        for (const session of this.sessions.values()) {
          if (session.extensions?.length) {
            const isCapable = sameScope(session.scopeId, scopeId)
              && session.extensions.some((ext) => ext.namespace === namespace);
            if (isCapable) {
              writeMessage(session.socket, {
                type: "extension_owner",
                namespace,
                ownerId: winner.session.info.id,
                ownerEpoch: epoch,
              });
            }
          }
        }
      }
    }
  }

  private handleExtensionPublish(
    socket: net.Socket,
    currentKey: string | null,
    msg: Record<string, unknown>
  ): void {
    if (!currentKey) {
      throw new Error("Received extension_publish before register");
    }

    const session = this.sessions.get(currentKey);
    if (!session || session.socket !== socket) {
      writeMessage(socket, { type: "error", error: "Session not found" });
      return;
    }

    if (!session.extensions?.length) {
      writeMessage(socket, { type: "error", error: "Session has not advertised extension capability" });
      return;
    }

    const namespace = msg.namespace;
    const audience = msg.audience;
    const ownerOnly = msg.ownerOnly === true;
    const ownerEpoch = msg.ownerEpoch;
    const payload = msg.payload;

    if (typeof namespace !== "string" || !this.validateNamespace(namespace)) {
      writeMessage(socket, { type: "error", error: "Invalid namespace" });
      return;
    }

    if (audience !== "owner" && audience !== "capable") {
      writeMessage(socket, { type: "error", error: "Invalid audience" });
      return;
    }

    const payloadSize = serializedPayloadSize(payload);
    if (payloadSize === null || payloadSize > MAX_EXTENSION_MESSAGE_BYTES) {
      writeMessage(socket, { type: "error", error: "Invalid extension payload or payload exceeds 16 KiB limit" });
      return;
    }

    // Verify sender has capability for this namespace
    const hasCapability = session.extensions?.some((ext) => ext.namespace === namespace);
    if (!hasCapability) {
      writeMessage(socket, { type: "error", error: "Sender does not have capability for this namespace" });
      return;
    }

    const owner = this.namespaceOwners.get(scopedExtensionKey(session.scopeId, namespace));
    if ((audience === "owner" || ownerOnly) && !owner) {
      writeMessage(socket, { type: "error", error: "No owner for this namespace" });
      return;
    }

    // For owner-only messages, validate exact socket and epoch
    if (ownerOnly && owner) {
      if (typeof ownerEpoch !== "string") {
        writeMessage(socket, { type: "error", error: "ownerEpoch required for owner-only messages" });
        return;
      }
      if (currentKey !== owner.sessionKey || socket !== owner.socket || ownerEpoch !== owner.epoch) {
        writeMessage(socket, { type: "error", error: "Owner validation failed" });
        return;
      }
    }

    // Route message to appropriate audience
    for (const [recipientId, recipientSession] of this.sessions) {
      if (!sameScope(recipientSession.scopeId, session.scopeId)) {
        continue;
      }
      if (!recipientSession.extensions?.length) {
        continue;
      }

      const isCapable = recipientSession.extensions.some((ext) => ext.namespace === namespace);
      if (!isCapable) {
        continue;
      }

      const shouldReceive =
        audience === "capable" ||
        (audience === "owner" && owner !== undefined &&
          recipientId === owner.sessionKey &&
          recipientSession.socket === owner.socket);

      if (shouldReceive) {
        writeMessage(recipientSession.socket, {
          type: "extension_message",
          namespace,
          fromSessionId: session.info.id,
          ...(owner ? { ownerId: owner.sessionId, ownerEpoch: owner.epoch } : {}),
          payload,
        });
      }
    }
  }

  private handleExtensionStateCommit(
    socket: net.Socket,
    currentKey: string | null,
    msg: Record<string, unknown>
  ): void {
    if (!currentKey) {
      throw new Error("Received extension_state_commit before register");
    }

    const session = this.sessions.get(currentKey);
    if (!session || session.socket !== socket) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace: String(msg.namespace || ""),
        committed: false,
        revision: 0,
        reason: "Session not found",
      });
      return;
    }

    if (!session.extensions?.length) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace: String(msg.namespace || ""),
        committed: false,
        revision: 0,
        reason: "Session has not advertised extension capability",
      });
      return;
    }

    const namespace = msg.namespace;
    const ownerEpoch = msg.ownerEpoch;
    const expectedRevision = msg.expectedRevision;
    const payload = msg.payload;

    if (typeof namespace !== "string" || !this.validateNamespace(namespace)) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace: String(namespace),
        committed: false,
        revision: 0,
        reason: "Invalid namespace",
      });
      return;
    }
    const stateNamespace = scopedExtensionStateNamespace(session.scopeId, namespace);

    if (typeof ownerEpoch !== "string") {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "Invalid ownerEpoch",
      });
      return;
    }

    if (typeof expectedRevision !== "number" || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "Invalid expectedRevision",
      });
      return;
    }

    const payloadSize = serializedPayloadSize(payload);
    if (payloadSize === null || payloadSize > MAX_EXTENSION_STATE_BYTES) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "Invalid extension state or payload exceeds 64 KiB limit",
      });
      return;
    }

    // Verify sender has capability for this namespace
    const hasCapability = session.extensions?.some((ext) => ext.namespace === namespace);
    if (!hasCapability) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "Sender does not have capability for this namespace",
      });
      return;
    }

    const owner = this.namespaceOwners.get(scopedExtensionKey(session.scopeId, namespace));
    if (!owner) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "No owner for this namespace",
      });
      return;
    }

    // Validate owner, socket, and epoch
    if (currentKey !== owner.sessionKey || socket !== owner.socket || ownerEpoch !== owner.epoch) {
      writeMessage(socket, {
        type: "extension_state_result",
        namespace,
        committed: false,
        revision: this.extensionStateManager.getCurrentRevision(stateNamespace),
        reason: "Owner validation failed",
      });
      return;
    }

    const result = this.extensionStateManager.commitState(stateNamespace, expectedRevision, payload);

    // Send result to committer
    writeMessage(socket, {
      type: "extension_state_result",
      namespace,
      committed: result.committed,
      revision: result.revision,
      reason: result.reason,
    });

    // If committed, broadcast new state to all capable sessions
    if (result.committed) {
      for (const recipientSession of this.sessions.values()) {
        if (!sameScope(recipientSession.scopeId, session.scopeId)) {
          continue;
        }
        if (!recipientSession.extensions?.length) {
          continue;
        }

        const isCapable = recipientSession.extensions.some((ext) => ext.namespace === namespace);
        if (isCapable) {
          writeMessage(recipientSession.socket, {
            type: "extension_state",
            namespace,
            revision: result.revision,
            payload,
          });
        }
      }
    }
  }

  private shutdown(): void {
    console.log("Broker shutting down");
    for (const session of this.sessions.values()) {
      session.socket.end();
    }
    this.sessions.clear();
    this.askEdges.clear();
    this.messageReceiptRoutes.clear();
    this.disconnectedSessions.clear();
    this.offeredMail.clear();
    if (typeof LISTEN_TARGET === "string" && process.platform !== "win32") {
      try {
        unlinkSync(LISTEN_TARGET);
      } catch {
        // The socket may already be gone if shutdown started after a disconnect.
      }
    }
    try {
      unlinkSync(PORT_PATH);
    } catch {
      // The TCP endpoint file only exists when opt-in TCP transport is active.
    }
    try {
      unlinkSync(PID_PATH);
    } catch {
      // The PID file may already be gone if startup never completed.
    }
    this.server.close();
    process.exit(0);
  }
}

new IntercomBroker().start();
