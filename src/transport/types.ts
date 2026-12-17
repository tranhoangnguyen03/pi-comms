export const EXTENSION_BUS_FEATURE = "extension-bus-v1";
export const EXACT_SEND_FEATURE = "exact-send-v1";
export const PAIR_APPROVAL_FEATURE = "pair-consent-v1";
export const DURABLE_MAILBOX_FEATURE = "durable-mailbox-v1";
export const PAIR_TABLE_V3_FEATURE = "pair-table-v3";
/** Approved (`remembered` = 1) or not approved (`none`, with `revoked: true` = 0). `session` is accepted only for wire compatibility with older clients. */
export type PairMode = "session" | "remembered" | "none";
/** Pair status in the broker's durable lookup table. */
export interface PairStatus {
  peer: string;
  mode: PairMode;
  revision: number;
  context?: string;
  revoked?: boolean;
  reason?: "ended" | "expired";
}
export interface PairTrustState {
  defaultAllow: boolean;
  revision: number;
}
/** Broker refused a register because another live process holds the session id. */
export const SESSION_HELD_ERROR_CODE = "E_SESSION_HELD";

export interface BrokerRuntimeInfo {
  packageVersion?: string;
  pid?: number;
  startedAt?: number;
}

export type DeliveryState = "socket_delivered" | "queued" | "receiver_recorded" | "failed" | "unknown";
export type BrokerMailEvidence = {
  id: string;
  state: "queued" | "receiver_recorded" | "expired" | "contact_ended" | "peer_outdated" | "cancelled" | "unknown";
  targetId?: string; at?: number; fingerprint?: string; reason?: string;
};

export interface DeliveryDetails {
  delivery: DeliveryState;
  code?: string;
  retryable: boolean;
  outcomeKnown: boolean;
}

export type HerdrLocation =
  | {
      status: "current";
      workspace: { id: string; label: string };
      tab: { id: string; label: string };
      paneId: string;
      /** Time when the broker requested the live Herdr snapshot. */
      refreshedAt: number;
    }
  | { status: "not_hosted" }
  | {
      status: "unavailable";
      paneId: string;
      reason: "herdr_unavailable" | "unsupported" | "command_failed" | "pane_missing" | "invalid_response";
      detail?: string;
    };

export interface SessionInfo {
  id: string;
  /** Broker-owned lifetime of this live endpoint. */
  endpointEpoch?: string;
  name?: string;
  /** Optional host runtime tag reported at registration ("pi" or "agy"). */
  runtime?: "pi" | "agy";
  /** True only when the extension synthesized name for an unnamed runtime. */
  runtimeFallbackAlias?: boolean;
  cwd: string;
  model: string;
  pid: number;
  startedAt: number;
  lastActivity: number;
  status?: string;
  /** Broker receipt time (milliseconds) for the last status-bearing presence report; independent of lastActivity. */
  statusReportedAt?: number;
  peerUid?: number;
  trustedLocal?: boolean;
  pairConsentV1?: boolean;
  /** F12 persistent-receipt support; older peers cannot accept durable mailbox offers. */
  durableMailboxV1?: boolean;
  /** v0.7 durable lookup-table pair consent + trust updates support. */
  pairTableV3?: boolean;
  /** Live context-window usage, pushed via presence from the source session's
   *  getContextUsage(). contextPct is 0..100 (rounded); contextTokens /
   *  contextWindow are raw token counts. All optional: unknown right after a
   *  compaction (before the next assistant response), when no model is selected,
   *  or on older clients that never report it. */
  contextPct?: number;
  contextTokens?: number;
  contextWindow?: number;
  /** tmux pane id (e.g. "%212") of the session's terminal, read from
   *  $TMUX_PANE at registration. Present only when the session runs inside a
   *  tmux pane; absent for cloud, headless, IDE-embedded, or Herdr sessions.
   *  The pane id is immutable for the process lifetime — unlike the window
   *  name, which is mutable — so a peer can live-resolve the current window
   *  from it via tmux when it needs to introspect or drive that pane. */
  tmuxPane?: string;
  /** Launch-time Herdr pane alias. It may differ from the current pane id after a move. */
  herdrPaneId?: string;
  /** Present on list responses. `current` is freshly resolved for that request;
   *  other states explicitly distinguish non-Herdr sessions from failures. */
  herdrLocation?: HerdrLocation;
}

export type SessionHolder = Pick<SessionInfo, "pid" | "cwd" | "name">;

export interface CrossMachineOrigin {
  name: string;
  sessionId: string;
  machine: string;
}

export interface CrossMachineProvenance {
  type: "ssh-relay";
  version: 1;
  origin: CrossMachineOrigin;
  trust: "ssh-asserted";
}

export interface Message {
  id: string;
  timestamp: number;
  senderSequence?: number;
  brokerReceivedAt?: number;
  brokerDeliveredAt?: number;
  receiverReceivedAt?: number;
  injectedAt?: number;
  supersedes?: string;
  retryOf?: string;
  replyTo?: string;
  expectsReply?: boolean;
  provenance?: MessageProvenance;
  crossMachine?: CrossMachineProvenance;
  content: {
    text: string;
    attachments?: Attachment[];
  };
}

export interface MessageProvenance {
  type: "extension_outbox";
  extensionId: string;
  extensionName: string;
  requestId: string;
}

export interface Attachment {
  type: "file" | "snippet" | "context";
  name: string;
  content: string;
  language?: string;
}

export type MessageReceiptStatus = "receiver_received" | "receiver_recorded" | "queued" | "injected" | "acknowledged" | "expired" | "cancelled" | "superseded" | "cancellation_requested";

export interface MessageReceipt {
  messageId: string;
  status: MessageReceiptStatus;
  timestamp: number;
  detail?: string;
}

export type MessageControlAction = "cancel" | "supersede";

export interface MessageControl {
  messageId: string;
  action: MessageControlAction;
  timestamp: number;
  supersededBy?: string;
  detail?: string;
}

export interface ExtensionCapability {
  namespace: string;
  ownerEligible: boolean;
}

export type SessionRegistration = Omit<SessionInfo, "id" | "endpointEpoch" | "statusReportedAt" | "peerUid" | "trustedLocal" | "herdrLocation"> & {
  extensions?: ExtensionCapability[];
  /** Broker-only join hint; never returned in the public roster. */
  herdrSessionPath?: string;
  /** The client sends `receiver_received` for every message it is handed, so the broker may wait for it before reporting delivery. */
  acknowledgesReceipts?: boolean;
  /** The client sends a frame at least this often, so the broker may drop it after several silent intervals. */
  livenessIntervalMs?: number;
  /** Per Pi runtime; session-only pair approvals survive reconnects of the same runtime only. Required for pair-aware peers. */
  runtimeId?: string;
};

export type ClientMessage =
  | { type: "register"; session: SessionRegistration; sessionId?: string; stateId?: string; scopeId?: string }
  | { type: "unregister" }
  | { type: "extension_capabilities_update"; extensions: ExtensionCapability[] }
  | { type: "list"; requestId: string }
  | { type: "send"; to: string; message: Message; targetId?: string; targetEpoch?: string; dispatchPolicy?: "async" | "live_only" }
  | { type: "message_receipt"; receipt: MessageReceipt }
  | { type: "mailbox_evidence"; requestId: string; ids: string[] }
  | { type: "cancel_message"; messageId: string }
  | { type: "cancel_ask"; messageId: string }
  | { type: "pair_list"; requestId: string }
  | { type: "pair_decide"; requestId: string; peerId: string; mode: PairMode; context: string; explicit?: boolean }
  | { type: "pair_decide_many"; requestId: string; peerIds: string[]; mode: PairMode; context?: string; explicit?: boolean; mesh?: boolean; meshAnchorId?: string }
  | { type: "pair_carry_over"; requestId: string; fromSessionId: string; toSessionId: string }
  | { type: "pair_trust_set"; requestId: string; defaultAllow: boolean }
  | { type: "presence"; name?: string; runtimeFallbackAlias?: boolean; status?: string; model?: string; contextPct?: number | null; contextTokens?: number | null; contextWindow?: number | null }
  | {
      type: "extension_publish";
      namespace: string;
      audience: "owner" | "capable";
      ownerEpoch?: string;
      ownerOnly?: boolean;
      payload: unknown;
    }
  | {
      type: "extension_state_commit";
      namespace: string;
      ownerEpoch: string;
      expectedRevision: number;
      payload: unknown;
    };

export type BrokerMessage =
  | ({ type: "registered"; sessionId: string; features?: string[] } & BrokerRuntimeInfo)
  | { type: "pair_list_result"; requestId: string; items?: PairStatus[]; defaultAllow?: boolean; trustRevision?: number; error?: string }
  | { type: "mailbox_evidence_result"; requestId: string; items: BrokerMailEvidence[] }
  | { type: "pair_decision_result"; requestId: string; status?: PairStatus; error?: string }
  | { type: "pair_batch_result"; requestId: string; statuses?: PairStatus[]; error?: string }
  | { type: "pair_carry_over_result"; requestId: string; statuses?: PairStatus[]; copied?: number; error?: string }
  | { type: "pair_trust_result"; requestId: string; defaultAllow?: boolean; revision?: number; error?: string }
  | { type: "pair_trust_update"; defaultAllow: boolean; revision: number }
  | { type: "pair_update"; status: PairStatus }
  | { type: "sessions"; requestId: string; sessions: SessionInfo[] }
  | { type: "message"; from: SessionInfo; message: Message }
  | { type: "presence_update"; session: SessionInfo }
  | { type: "session_joined"; session: SessionInfo }
  | { type: "session_left"; sessionId: string }
  | { type: "error"; error: string; code?: string; holder?: SessionHolder }
  | ({ type: "delivered"; messageId: string } & DeliveryDetails)
  | ({ type: "delivery_failed"; messageId: string; reason: string } & DeliveryDetails)
  | { type: "message_receipt"; from: SessionInfo; receipt: MessageReceipt }
  | { type: "message_control"; from: SessionInfo; control: MessageControl }
  | { type: "extension_owner"; namespace: string; ownerId?: string; ownerEpoch?: string }
  | {
      type: "extension_message";
      namespace: string;
      fromSessionId: string;
      ownerId?: string;
      ownerEpoch?: string;
      payload: unknown;
    }
  | {
      type: "extension_state";
      namespace: string;
      revision: number;
      payload: unknown;
    }
  | {
      type: "extension_state_result";
      namespace: string;
      committed: boolean;
      revision: number;
      reason?: string;
    };
