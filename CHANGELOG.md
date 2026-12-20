# Changelog

## [0.7.4] - 2026-12-20

- **Headless Antigravity (`agy`) inference fix (resolves `v0.7.3` print-mode regression):**
  - Automatically detect unmanaged headless `agy` print and stream-json invocations (`--print`, `-p`, `--prompt`, `--input-format stream-json`, `--output-format`, including Go single-dash forms, Windows quoted paths, and unquoted paths with spaces) across both `hook.js` and `mcp.js`, cached per host PID in `runDir/host-mode.json`.
  - Keep unmanaged headless inference calls completely silent (`{}` from hooks, `isConversationEnabled` false in MCP, zero `bootstrap.mjs` injection, zero peer files) — even when `autoConnect: true` or parent launch env vars are inherited — without breaking interactive TUI, `-i`/`--prompt-interactive`, Orca `agy acp`, or explicitly opted-in headless peers (`PI_COMMS_AGY_HEADLESS_CONNECT=1`).
- **Native Orca-hosted Antigravity wake, auto-wake, tab titles & CLI ghost guard:**
  - Detect Orca-hosted Antigravity tabs (`host: 'orca'`, `orcaSessionId`, `orcaAppDataHash`, plus legacy `agy-sessions/` discovery) and wake them in-place inside Orca via `orca agent send` (never launching standalone Terminal `agy --resume` windows or requiring standalone `agy` on `PATH`).
  - Automatically wake sleeping, approved, enabled Orca chats in-place on both `comms_message` (queued mail) and `comms_ask` (fresh and reply-form live asks), with shared cross-process cooldown (`agy-state/orca-wake/<id>.json`), in-flight coalescing, 1-shot stale `orcaSessionId` recovery via `orcaAppDataHash`, and strict respect for deliberate disconnects (`enabled: false`).
  - Enforce a fail-closed CLI brain guard (`CLI_SESSION_NOT_FOUND`) before running standalone `agy --resume` so waking an unresumable or missing CLI session can never spawn a blank ghost session with a random UUID.
  - Sync real Orca tab titles over generic LS auto-summaries (e.g. `"Comms Trust"`), while preserving explicit `/rename` and `PI_COMMS_AGY_NAME` names (`manualName: true`) across refreshes, and show distinct `[Antigravity · Orca]` / `offline (Orca chat)` status wording in `comms_peers` and `comms_windows`.

## [0.7.3] - 2026-12-19

- **Reliable Antigravity (`agy`) auto-connect & fast reconnect:**
  - Always fall back to Turn-1 `bootstrap.mjs` once per turn (`invocationNum === 0`) when `autoConnect` is enabled and hook env omits `ANTIGRAVITY_LS_ADDRESS` (eliminating `SessionStart` vs. `PreInvocation` races while never repeating mid-turn and still honoring explicit `/pi-comms:comms-disconnect`).
  - Immediately clear backoff and reconnect a dropped broker connection on `PreInvocation` instead of waiting up to 30s.
  - Non-blocking `mcp.js` env-credential ingestion (`ANTIGRAVITY_LS_ADDRESS` / `ANTIGRAVITY_CSRF_TOKEN`) with immediate `mcp-state.json` emission once a conversation is bound and enabled.
  - Authoritative per-conversation rejected-credential tracking (`Set<string>` + `credRevision` guard) in `AgyCommsAdapter`: prevents stale MCP-env or `hook_env` (`SessionStart` / `PreInvocation` / `ask_question`) replays from suppressing recovery after idle-check or injection-time 401/transport failures, while allowing deliberate `bootstrap.mjs` revalidation once the LS recovers.

## [0.7.2] - 2026-12-17

- **Hook-owned interactive `ask_question` pickers for `/pi-comms:comms-approve` & `/pi-comms:comms-revoke`:**
  - Bare `/pi-comms:comms-approve` opens a 1-click policy/bulk Card 1 (`Enable local trust`, `Approve all N online peers`, `Pick specific peers…`, `Cancel`) backed by exact hook-owned snapshots (`runDir/menus/<menuId>.json`).
  - `Pick specific peers…` opens a peer-only multi-select Card 2 (paginated, disambiguating duplicate names by runtime/folder/4-char ID, with explicit `Show N unnamed sessions…` navigation) and resolves selected `A1:` labels strictly by exact label partition (safely handling commas inside labels, zero regex guessing, and returning an explicit error notice on unmapped answers).
  - Bare `/pi-comms:comms-revoke` opens a peer-only multi-select picker of all approved peers (**online and offline**).
  - `/pi-comms:comms-approve --help`, `/pi-comms:comms-revoke --help`, headless runs, and typed args (`/pi-comms:comms-approve a, b --mesh`, `all`) stay instant 0-LLM-call.
- **Safer bulk `all` & ad-hoc `ask_question` parsing:**
  - `/pi-comms:comms-approve all` (Antigravity) and `/comms approve all` (Pi) now skip explicitly revoked (`0`) peers instead of silently resurrecting deliberate revocations.
  - Tightened ad-hoc `parseAskQuestionControlAction` so multi-UUID questions never fall back to all UUIDs in question prose on subset answers and never infer `--mesh` from stray prose.
- **Terse `/pi-comms:comms-connect` & compact peer summaries:**
  - Tightened `comms-connect/SKILL.md` to report verified status + summary counts without dumping raw UUID walls or triggering unsolicited approval cards.
  - Compacted `formatPeerListNotice` (named peers + `+N unnamed` summary, removed stale `--session` hints).

## [0.7.1] - 2026-12-17

- **Zero-connect Antigravity (`agy`) by default:**
  - Default `autoConnect` to `true` (matching Pi — installing the `pi-comms` plugin connects automatically until you explicitly run `/pi-comms:comms-disconnect` or disconnect via `ask_question`).
  - Silently deliver live Antigravity Language Server credentials (`ANTIGRAVITY_LS_ADDRESS`, `ANTIGRAVITY_CSRF_TOKEN`, `ANTIGRAVITY_AGENTAPI_EXE`) straight from `SessionStart` and `PreInvocation` hooks into `cred.sock`, eliminating `/pi-comms:comms-connect` and `bootstrap.mjs` `run_command` prompts on `agy` (keeping `bootstrap.mjs` as an automatic fallback for older hosts).

## [0.7.0] - 2026-12-17

- **Unified flat broker pair lookup table (`pair-approvals.json` v3):**
  - Every pair approval is now permanent on disk (`1`) forever across peer reloads, normal exits, and broker restarts until deliberately revoked (`0`) from either side — eliminating ephemeral session-only expiry, online-only approval gates, and mandatory topic prompts.
  - Deliberate revocations persist as durable `0` tombstones (including idempotent import of legacy `lineage.json` `revokedParents`) that always override automatic spawn/wake grants, bulk `--mesh`, and local trust until explicit human re-approval.
  - Add broker-wide local trust policy toggle (`/comms trust local|pair` in Pi, `/pi-comms:comms-trust local|pair` in Antigravity) with persisted `trustRevision` and cross-scope live updates.
  - Support comma-separated bulk approve/revoke, `all`, and `--mesh` linking in both Pi and Antigravity, plus full broker pair carry-over (`1` approvals and `0` revocations) across `/new` and `/clear`.
- **Durable Antigravity (`agy`) connectivity:**
  - Opt in once globally (`agy-state/config.json` `autoConnect: true`) and stay connected across restarts, `/clear`, and new chats until explicit `/pi-comms:comms-disconnect` (which disconnects the current chat and stops new chats from auto-connecting without breaking other already-running windows).
  - Fix POSIX run-dir `TMPDIR` drift across Orca sandbox runs, live IPC ping over stale `mcp-state.json`, typed LS auth/transport error recovery, and `A -> B -> A` chat switching without permanent `E_CONVERSATION_FENCED` lockout.
- **Native `ask_question` flows in Antigravity & Pi bulk approval dialog:**
  - Antigravity proactively uses native `ask_question` cards (host-verified by `hook.js` on `PostToolUse` + `PreInvocation` fallback with per-step deduplication) for first-time connect, single & 1-card bulk contact approval (+ local trust & automatic retained-draft dispatch), ambiguous peer/window picking, and plain-English revoke/trust/disconnect.
  - Pi `comms_ask` opens one single bulk approval dialog (`Allow all N & remember`, `Allow all local sessions`, `Choose one by one`, or `Decline all`) when asking 2+ unapproved peers.
- **Flat window management & zero bureaucratic rituals:**
  - Silently auto-prune confirmed-dead launch debris on `list`, `wake`, and `stop`; add bulk `wake` (`targets[]`) with non-revoked auto-approval and `stop --orphans`; run `takeover`, `takeover_orphans`, and `prune_only` directly without nagging modals (keeping confirmation only when closing live orphaned OS windows).
  - Burn core anti-sandbagging and zero-friction engineering principles into `AGENTS.md` and `docs/PRINCIPLES.md`.

## [0.6.1] - 2026-12-13

- **Lineage-based window authority & multi-squad isolation:**
  - Persist window parent/child lineage, saved `askPermissions` mode, and explicit revocations in `<stateDir>/lineage.json` across both Pi and Antigravity.
  - Scope routine agent `comms_windows` actions (`list` default `scope: "mine"`, same-name reuse on `spawn`, `wake`, `stop`, and `stop all: true`) strictly to the caller's own descendants so parallel squads never collide or close each other's windows.
- **Ownership implies chat approval (except explicit revoke):**
  - Opening a child window, taking over a teammate/squad, or carrying children across `/new` or `/clear` automatically grants remembered chat approval — while always honoring explicit revocations (including child-initiated revocations).
- **Frictionless `/new` and `/clear` carry-over & Antigravity subagent fix:**
  - Clearing a Main chat clears Main's conversation memory and fences old messages while silently carrying direct children and non-revoked approvals forward (in Pi, reading `event.previousSessionFile` across extension reloads on `/new`).
  - Ignore Antigravity subagent hooks where `rootConversationId && rootConversationId !== conversationId` so launching background subagents never hijacks or locks out the root chat.
- **Plain-English Take over & Clean up leftovers (host-enforced human confirmation):**
  - Add `comms_windows({ action: "takeover", target | targets | fromOwner })` and `comms_windows({ action: "cleanup", mode: "scan" | "close_orphans" | "takeover_orphans" | "prune_only" })`, plus `pi-comms cleanup` and `/comms windows` takeover/cleanup flows.
  - Enforce native human final approval before crossing lineage boundaries (Cancel-first `ctx.ui.select` in Pi; `PreToolUse` `force_ask` in Antigravity), while keeping `list scope: "all"` and `cleanup mode: "scan"` strictly read-only.

## [0.6.0] - 2026-12-12

- Unify visible window lifecycle management under `comms_windows` (`spawn`, `list`, `wake`, `stop`) and the `pi-comms` CLI across Pi and Antigravity, with typed MCP `structuredContent` outputs and symmetric Pi ↔ Antigravity spawning.

## [0.5.0] - 2026-12-11

- Add bidirectional visible peer window management across Windows, macOS, and Linux sharing the active `PI_COMMS_BROKER_DIR`:
  - **Pi → Antigravity (`comms_agy` tool & `pi-comms-agy spawn|wake|status|stop`):** opens clean new visible `agy` terminal windows in the target workspace (or returns `already_online` when a peer with that name is already live in that same workspace unless `fresh: true`), explicitly `wake`s saved offline peers in their saved workspace, passes session-only workspace trust via `--settings` without mutating `~/.gemini/antigravity-cli/settings.json`, runs `--dangerously-skip-permissions` by default (`askPermissions: true` / `--ask-permissions` opts into interactive prompts), auto-installs/repairs the Antigravity plugin on first use, binds brand-new AGY spawns to their exact launch via `PI_COMMS_AGY_LAUNCH_ID`, and auto-approves strictly brand-new spawned child peers (`action: "spawned"` only; `wake` and pre-existing peers require explicit human consent).
  - **Antigravity → Pi (`comms_pi` MCP tool):** opens clean new visible Pi (`pi`) terminal windows in the target workspace (or returns `already_online` when a Pi peer with that name is already live in that same workspace unless `fresh: true`), explicitly `wake`s saved offline Pi peers tracked under `agy-state/pi-peers/` in their saved workspace (resuming transcripts via `--session <path>`), lists/stops live managed Pi windows cleanly without being blocked by dead offline history, and auto-approves strictly brand-new spawned child peers (`action: "spawned"` only).
  - **Antigravity explicit naming fix:** preserve explicit `PI_COMMS_AGY_NAME` / `--name` and saved peer names when Antigravity's Turn 1 Language Server auto-title arrives asynchronously after connect (while still honoring explicit `/rename` changes afterwards).
- Add full cross-platform Windows support across the Antigravity plugin, broker verification, and launchers: pure-Node credential sockets (`cred.sock` on POSIX, deterministic Windows named pipes on Windows) with `bootstrap.mjs`, `--broker-dir` verification via PowerShell `Get-CimInstance` with process creation-time identity checks, case-insensitive path comparisons, `.cmd`/junction installer support, and Windows Terminal (`wt.exe`) / PowerShell console spawning + `taskkill /T /F` tree shutdown (`windows-latest` CI verified).

## [0.4.4] - 2026-12-11

- Instruct Antigravity peers (in incoming message footers, `comms_message`/`comms_ask` MCP tool descriptions, and the `pi-comms` Antigravity skill) to briefly quote sent and received message contents in chat replies since Antigravity hides incoming `SYSTEM_MESSAGE` payloads and collapses MCP arguments behind `Ctrl+O`.

## [0.4.3] - 2026-12-11

- Pass `--dangerously-skip-permissions` to `agy` by default in `pi-comms-agy` so Antigravity peers run without repeated interactive tool-permission prompts; pass `--ask-permissions` to opt back into interactive confirmation prompts.

## [0.4.2] - 2026-12-10

- Prevent incoming `agy agentapi send-message` wakes with stale `lastUserInput` from re-triggering `/pi-comms:comms-approve` or `/pi-comms:comms-revoke` in a loop by verifying against `transcriptPath` (`initialNumSteps - 1`) that the current invocation was triggered by a fresh `USER_EXPLICIT` `USER_INPUT` step.
- Render Antigravity CLI (`antigravity-cli`) approve/revoke success notices with green ANSI text (`\x1b[32m✓ ...`) and peer list notices with neutral terminal styling (highlighting approved peers in green), while keeping plain text for Orca/IDE and `NO_COLOR`.
- Update all user-facing Antigravity slash command hints, skills, `pi-comms-agy`, and `README.md` to use namespaced `/pi-comms:comms-connect`, `/pi-comms:comms-approve`, and `/pi-comms:comms-revoke` (keeping parsers accepting both namespaced and unprefixed forms).

## [0.4.1] - 2026-12-10

- Allow empty `ANTIGRAVITY_CSRF_TOKEN` in Antigravity `bootstrap.mjs` and `mcp.js` credential validation so Orca GUI sessions can `/comms-connect` alongside terminal `agy`.
- Sort named peers ahead of unnamed UUID sessions in `/comms-approve`, `/comms-revoke`, and `comms_peers` listings.
- Return clear `PAIR_INVALID_DECISION` errors when `/comms-approve` or `/comms-revoke` targets this session's own friendly name.

## [0.4.0] - 2026-12-10

- Add human-only `/comms-approve` and `/comms-revoke` slash commands in the Antigravity plugin so `agy ↔ agy` (standalone with no Pi required) and `agy ↔ pi` sessions can approve and revoke exact pairs directly without adding any model-callable approval/revocation MCP tool.
- Default `/comms-approve <peer-id|name> [topic]` to `remembered` (persists across restarts), with `--session` for session-only contact, bare `/comms-approve` / `/comms-revoke` peer listings, and offline-by-name revocation support.
- Update `PreInvocation` interception (`invocationNum === 0` + strict slash-prefix parsing) to settle human control requests over the private `ipc.sock` without invoking the model or logging replayable approval events to `hook-events.jsonl`.
- Rewrite `README.md`, bundled Antigravity/Pi skills, and `pi-comms-agy --help` with dedicated quickstarts for **Pi only**, **Antigravity (`agy`) only**, and **Both Pi + Antigravity** setups.

## [0.3.0] - 2026-12-09

- Add packaged Antigravity CLI plugin (`plugins/antigravity`) and `pi-comms-agy` CLI (`bin`) so Pi and Antigravity sessions share exact-ID communication, F11 pair approval, `Stop`-hook + idle gating, and F12 offline durable mailbox delivery over `pi-comms`.
- Support standalone installation across machines via `pi install npm:pi-comms` + `pi-comms-agy install --link-bin` (symlinked updates on `pi update`), `npm install -g pi-comms` + `pi-comms-agy install`, or `npx -y -p pi-comms pi-comms-agy install --copy` (self-contained staged copy with ownership marker `.pi-comms-install.json`).
- Enforce opt-in `/comms-connect` boundary before broker registration, re-evaluate delivery eligibility after LS idle waits, isolate per-UUID peer metadata files, scope hook/async completions to the active conversation, and fall back to Cascade `GetAllCascadeTrajectories` (`CASCADE_RUN_STATUS_IDLE`) when `GetConversation` returns 404 on resumed sessions.

## [0.2.0] - 2026-11-10

- Add opt-in absolute `PI_COMMS_BROKER_DIR` so independently installed native Pi and PiG agents can join the same same-user local broker while keeping distinct private agent homes, model credentials, session histories and settings. The default per-home broker location is unchanged.
- Preserve the merged 0.1.12 F10/F11/F12 contract: exact native IDs, one broker-owned unordered A–B approval, session-only and remembered lifetimes, broker-persisted offline async mail, and live-only asks. Never grant permission from role, model or shared broker membership.
- Reject incompatible live broker endpoints with no verified broker PID without unlinking their socket. Verify safe shared spawn/listen/lock/health and version replacement from the selected broker root.
- Add actual OS-process cross-home shared/default broker and exact-ID messaging checks, with a separate installed-package broker run, plus a Pi ↔ PiG ↔ PiG hands-on acceptance recipe. Automated process clients do not establish real human approval or PiG TUI qualification.


## [0.1.12] - 2026-11-09

- M4-C / F12: accept asynchronous messages to an exact previously approved offline saved session, and save the broker mailbox before returning `queued`. No name, cwd or successor fallback. Ordinary `comms_message` and M3 organizer send share this path; `comms_ask` remains live-only.
- Persist bounded pending mail and outcome/fingerprint evidence in `comms/mailbox.json`, with checksum and atomic fsync/rename. Use seven-day expiry, 256 messages / 32 MiB of pending mail, and fourteen-day terminal evidence (4,096 records / 4 MiB); reject new work when full, without evicting accepted mail.
- Keep broker responsibility until the receiver has saved the native Pi arrival and sends `receiver_recorded`; a live `queued` receipt is not a disk receipt. Recheck pair approval and exact session on delivery; same-ID broker offers are deduplicated by native Pi records. Never automatically resend with a new ID.
- On revoke, never let later reapproval revive an earlier queued message, even if the earlier terminal write failed; hold reapproval until that mail is safely ended. Treat uncertain mailbox writes as unknown, not definitely unsent. Reject offline payloads that cannot fit the later delivery frame and clear stale socket-offer markers on reconnect.
- Limit broker-mail evidence to queued/uncertain async sends; ordinary live or rejected messages must not gain fictitious `Broker mail: unknown`. Preserve saved queued facts after native restart. Unsettled revoked/expired mail reports unknown or an explicit refusal, not a fresh queued acknowledgment.
- Disconnect the live socket of a receiver whose native records enter recovery hold, without changing its Pi runtime's session-only approval lifetime. Refuse known older peers before asking the owner for contact approval, and remove dead fuzzy offline routing helpers.
- Gate the durable mailbox protocol for older brokers/peers, maintain F11 snapshot-before-queue wire order, and preserve broker-upgrade and restart evidence without adding new agent tools or a second inbox.


## [0.1.11] - 2026-11-09

- Automatically retire and replace an older running `pi-comms` broker under `BROKER_SPAWN_LOCK` when a connecting session has a newer broker artifact on disk (#37). Verify that the target PID runs `transport/broker/broker.(js|ts)` for the current comms directory before sending `SIGTERM`—a stale or unverified `broker.pid` is never terminated.
- Stamp the package version into built bundles and include `{ packageVersion, pid, startedAt }` on broker `health_ok` and `registered` responses, surfaced in `/comms status`. Raise the broker's unregistered-connection cap to `2 × MAX_SESSIONS` (`256`) so simultaneous health probes and registrations during a broker-upgrade reconnect burst do not evict each other.
- Keep version replacement monotonic (`runningBrokerVersion < diskBrokerVersion`, including SemVer prerelease precedence) and protect `BROKER_SPAWN_LOCK` with per-acquisition tokens, live-owner preservation, and atomic stale-lock reclamation when a starter exits early.
- Document broker-replacement interruption limits: remembered pair approvals in `pair-approvals.json` survive, while in-memory session-only approvals, active `comms_ask` waits, and any RAM-only mail in a pre-F12 broker end on replacement. Record the F12 automatic-upgrade offline-mail survival regression in the M4 contract.
- Include broker version (`unreported (pre-0.1.11)` when absent), start/PID-file timestamp, and verified-versus-unverified PID guidance in `BROKER_OUTDATED` and `/comms status` when a pre-F11 broker cannot be replaced automatically, without advising users or agents to blindly kill an unverified PID.

## [0.1.10] - 2026-11-08

- M4-B / F11: one owner approval for an **unordered exact A–B pair**, valid in either direction. **Allow this session** (default) lasts until either Pi session reloads or is replaced, or the broker restarts; a dropped connection that reconnects in the same Pi session keeps it. **Allow & remember** survives restart of both original sessions and the broker.
- Contact is **approved or not approved**; there is no stored refusal or block list. **Decline**/Esc stores nothing; the agent does not re-prompt in the same turn and may ask again after the user's next message. `/comms revoke` from either side ends an approval for both directions and affected asks.
- Shorten the first-contact decision to **who, topic, request preview and effect**. Detailed UUIDs and transport rules move to inspection/help.
- The broker stores only remembered approvals, in one atomic file under the comms directory. Session-only approvals stay in memory, and ended pairs leave no records. The broker checks approval at send admission and pushes status changes to both endpoints.
- A failed save rejects only that remembered choice (`PAIR_SAVE_FAILED`); other pairs keep working. An unreadable approvals file is moved aside and grants nothing.
- Approvals now live only in the broker. Removed the per-message transported approval and the native record's approval role. Approvals and refusals saved by 0.1.9 are history only; message readability they granted is kept.
- **Upgrade:** all sessions sharing a broker must run 0.1.10. Older peers yield `PEER_OUTDATED`; an older running broker yields `BROKER_OUTDATED` until its sessions reload. Both carry recovery guidance for agents. The four agent tools and the organizer API are unchanged. F12 durable offline delivery is not part of F11.

## [0.1.9] - 2026-11-04

- M4-A / F10: restore communication messages, work/report/correction/handover links, return handles, known outcomes and historical agent readability for the **same saved Pi session**, using Pi's native extension-state entries instead of another transcript database.
- Restore records, Pause and explicit negative contact decisions before broker registration; new outgoing/incoming communication still requires current approval. Old authorized history remains readable after approval expires or the peer is revoked; previously withheld content stays withheld.
- Keep native Pi's real persistence limits visible: fresh/ephemeral sessions can be live-only; failed writes, malformed records and uncertain native admission are not silently reported as saved or replayed. Restore without reviving local `comms_ask` waits or automatically resending unknown operations.
- Preserve existing four agent tools, human-first intake, corrections and M3 organizer API. F11 remembered positive approvals and F12 broker-crash-durable offline mail are **not** included.
- Cover saved-session restart, Pause/revocation, read versus admission, withheld mail, forks/branches, corruption, storage failure and installed-package recovery paths. See the M4 contract for remaining host and acceptance limits.
- Keep a busy-boundary batch **offered/uncertain** until native Pi history proves admission; a cleared steering queue cannot manufacture a posted receipt. Keep a completed nested-ask **handed-off** result out of the recovery waiting queue, without claiming a saved child transcript or model consumption.
- Add human resolution of uncertain intake via existing `/comms requests`: owner-confirmed same-ID redelivery (possible duplicate work, current contact approval required) or dismissal, persisted when Pi confirms a saved session entry, otherwise marked live-only until the host saves them; confirmation and outcome text reflect this limit. Separate uncertain from normal waiting counts; no automatic resend or new agent tool.
- Treat a completed **No/Esc** on both incoming and outgoing first-contact prompts as a persisted refusal; explicit owner reapproval is required to clear it. Stop/abort only cancels the attempt and never saves a refusal. Tests cover transport assertion and same-session restart.

## [0.1.8] - 2026-11-02

- M3-B/F09: optional `handoverFrom` on a new `comms_message` or `comms_ask` request links a visible earlier exchange to an explicitly addressed successor.
- The lead authors the brief and artifact pointers. No former transcript, identity, approvals, pending work, return handles or task acceptance transfer.
- The sender's `comms_inspect({exchange:oldId})` derives successor-exchange links and observed send outcomes from the same records; recipient messages and native cards label provenance as sender-supplied.
- Preserve original tools, first-reply waits, normal first-contact approvals, privacy boundaries and uncertain-send evidence. No handover task store.
- Test three-session delivery, lineage, unchanged old work, lack of automatic disclosure and invalid-link rejection, including native Pi behavior.

## [0.1.7] - 2026-11-02

- M3-A: introduce an optional, versioned **same-Pi-runtime** organizer integration API using Pi's shared `pi.events` bus. Supports peer discovery, exact-session send/reply, and read-only inspection over the existing pi-comms records.
- Reuse ordinary first-contact human confirmation, exact-recipient resolution, bidirectional pair approval, Pause/revoke and transport-result handling. Other extensions cannot assert owner approval or grant permissions through this interface.
- Give integration clients session-scoped capabilities that reject use after runtime replacement; no added model tools, broker transport, independent inbox, task ledger or persistent state.
- Verify a separate organizing extension uses the published local bus contract and returns original-request reports via the same inspection as standalone tools. F09 explicit handover remains a separate reviewed step.
- Share exact inspection logic between the organizer API and `comms_inspect`; keep peer discovery bound to its starting session across async calls. New calls through stale organizer handles now return the same structured `CONTEXT_LOST` error shape as normal tool failures; a send already dispatched retains its observed delivery result rather than being misreported as unsent. Drop an unused, unshipped discovery helper so the event bus remains the one documented entry point.

## [0.1.6] - 2026-11-02

- Deliver request-linked questions, blocked reports, completion reports and later corrections automatically through the existing human-first incoming-message path. No new ask mode or follow-up waiting call.
- Keep progress-only reports in the existing communication record and inspection without waking the model. Group the progress history with the next actionable report; retain exact original messages and source evidence.
- Preserve the last actionable peer-reported state when later progress arrives. Expose both the latest received report and current reported state in request inspection, noting any later progress. A later blocked or complete report updates that state; no peer claim becomes requester acceptance.
- Keep `comms_ask`'s existing first-linked-reply behavior and all four agent tools unchanged. Preserve approval, Pause, human-input priority and exact request/peer linkage.
- Verify automatic delivery and no-progress wake, late progress after completion, corrections, held/unapproved intake, native cards and installed Pi behavior.
- Preserve conversation previews when no real actionable report supersedes progress; deliver explicit progress-state corrections even after the earlier result reached the requester. Corrective progress updates become the current reported state without letting ordinary late progress override them.
- Clarify that approval belongs to the exact session pair for both communication tools and both directions during the current runtime; work labels are context rather than per-message consent limits. Add three-session pairwise consent regression.

## [0.1.5] - 2026-11-01

- Allow optional `structured` JSON objects alongside readable messages and replies without a new tool or data store.
- Add optional reply-only `report: { request, state }` for colleague-reported progress, needs-input, blocked and complete, linked to the exact original request in the same exchange.
- Preserve report links across clarification turns; `comms_inspect({requests:[...]})` exposes the latest attributed report separately from the first direct reply and never infers work acceptance.
- Show reported states and structured evidence in incoming native messages, human cards, inspection and tool results. Expose original message IDs to recipients so reports can name the correct request.
- Test schema conversions, attribution, mixed-version limits, privacy, error cases and packaged native communication. Reporting metadata requires both peers on 0.1.5 or later.
- Keep the original report target and unverified-link warning in collapsed ask results; reject non-JSON nested structured data, including non-finite numbers, before transport can change values.

## [0.1.4] - 2026-11-01

- Add optional `workRef` to new messages and independent asks. Linked replies inherit it, and `comms_inspect({workRef})` groups exchanges visible to the inspecting participant.
- Add optional `recipientLabel` on new requests to describe a colleague's role in that exchange, not their global identity or authority. Discovery shows requester-supplied labels with their exchange/work context.
- Show work references and attributed labels in native incoming messages, human cards, tool outputs and inspection; preserve existing unscoped messages and the four-tool API.
- Validate scope immutability through reply rounds, exact recipient identity, selector privacy and backwards-compatible unscoped wire payloads. Metadata-bearing messages require participating sessions running 0.1.4 or later; mixed-version delivery may be uncertain.

## [0.1.3] - 2026-11-01

- Report observed working/idle activity and timestamp freshness in peer discovery, separately from connection state. Preserve unknown and offline activity instead of guessing.
- Use a shared, plain-language status vocabulary for request results, message inspection and expanded human cards; surface useful recovery actions without changing delivery guarantees.
- Ship an on-demand pi-comms skill for practical collaboration patterns; keep the existing four agent tools and send/ask behavior.
- Add focused presence, projection and native lifecycle regression coverage.
- Clarify that activity freshness comes from status-bearing broker reports, not unrelated presence updates; align user/tool guidance and test installed-package skill discovery.

## [0.1.2] - 2026-11-01

- Remove duplicate error-code prefix in plain-text tool error results (`INVALID_INPUT: ...` instead of `INVALID_INPUT: INVALID_INPUT: ...`).
- Instruct models to stop retrying in a loop and report the provider schema issue when a tool interface forces optional fields to be populated.
- Document and test `compat.supportsStrictMode: true` for custom `openai-completions` gateways that require explicit `"strict": false`.

## [0.1.1] - 2026-10-30

- Clarify routing validation errors with explicit new-message and reply forms, without inferring intent from conflicting fields or encouraging fabricated IDs.
- Document recovery from provider schemas that incorrectly require optional routing fields.
- Add offline regression coverage for serialized schemas and Google/OpenAI provider conversions.

## [0.1.0] - 2026-10-29

Initial public release.

- User-approved communication between existing Pi sessions, exact native identities and reusable reply handles.
- Independent batched asks with bounded waits, partial outcomes, late replies and exact-request response progress.
- Human-first intake: Pause, revoke, interruption and open contact decisions hold unadmitted replies.
- Plain-text tool results with structured evidence, full payload inspection and response links.
- Isolated artifact verification, Linux/macOS CI and versioned npm/GitHub release automation.

State is memory-only. Reloads/restarts lose approval and runtime linkage. Scripted native-session tests do not establish real-model compliance or human usability. Tested against Pi 1.4.0; other Pi versions are not claimed.
