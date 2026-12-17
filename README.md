# pi-comms

> Turn your **Pi** or **Antigravity (`agy`)** session into the command center for a crew of independent agents (`pi ↔ pi`, `agy ↔ agy`, `pi ↔ agy`) on **Windows, macOS, and Linux**.

`pi-comms` connects real, independently running agent sessions over a local broker with explicit user consent, exact native session identities, cross-turn return handles, and durable offline mail. Both harnesses share one symmetric window manager (`comms_windows`) so either Pi or Antigravity can open, list, wake, and close visible Pi **and** Antigravity terminal windows — while each session keeps its own credentials, transcripts, permissions, and work ownership.

### Why `pi-comms`?

- **One local crew across harnesses (`pi ↔ pi`, `agy ↔ agy`, `pi ↔ agy`):** Zero cloud relay and zero runtime dependencies — Pi extensions, terminal `agy` sessions, and standalone `agy` teams collaborate over a local Unix socket (`broker.sock`) or Windows named pipe.
- **Approve once = permanent forever until revoked:** One broker-owned lookup table (`1` = allowed, `0` = revoked, absent = falls back to local default). First-contact approvals in Pi and `/pi-comms:comms-approve` in Antigravity are permanent across restarts, `/new`, and offline gaps — with comma-separated bulk approval (`alice, bob, carol` or `all`), optional `--mesh`, and a one-command `/comms trust local` toggle for zero-prompt local sessions.
- **Connect once = Antigravity stays connected:** Opting Antigravity in once enables durable `autoConnect` across restarts, `/clear`, and new chats until you deliberately run `/pi-comms:comms-disconnect`.
- **Flat, zero-ceremony window management (`comms_windows`, `pi-comms windows`):** Open, list, wake (single or bulk), adopt, or stop visible Pi and Antigravity terminal windows with silent auto-pruning of dead crash debris and zero routine confirmation modals.
- **Keep chatting while your crew works asynchronously:** Dispatch tasks with `comms_message` and return immediately; workers run in their own windows and push results back on reusable `respondTo` handles automatically — or ask up to 30 peers in parallel with a single `comms_ask` batch.
- **Survives restarts, `/resume`, and offline gaps:** Remembered approvals, saved Pi/AGY histories, return handles, and F12 offline mail persist across restarts. Offline Antigravity peers and managed offline Pi peers wake back up with their exact conversation/session ID and history intact.
- **You always stay at the helm:** Exact session addressing (zero unapproved blind broadcasts), one-click consent in Pi or zero-LLM `/pi-comms:comms-approve` in Antigravity, instant two-way revocation, `/comms windows`, `/comms pause`/`resume`, and human-input priority — plus you can click straight into any spawned window at any time to observe or steer manually.

```text
  You <─── chat ───> Main Session (Pi OR Antigravity via comms_windows)
                       │   ▲
    spawn/wake/stop    │   │  async updates, parallel answers,
    visible windows    │   │  or live human-steered replies
                       ▼   │
             Local Broker (pi-comms IPC)
             ├─── Visible Window 1 (Pi or AGY peer)  <── step in & steer anytime
             ├─── Visible Window 2 (Pi or AGY peer)  <── step in & steer anytime
             └─── Existing Independent Session
```

Read the [product and development principles](https://github.com/tranhoangnguyen03/pi-comms/blob/main/docs/PRINCIPLES.md), [milestones and roadmap](https://github.com/tranhoangnguyen03/pi-comms/blob/main/docs/ROADMAP.md), [contributor guidance](https://github.com/tranhoangnguyen03/pi-comms/blob/main/AGENTS.md), and [release lifecycle](https://github.com/tranhoangnguyen03/pi-comms/blob/main/RELEASING.md). Published packages are on [npm](https://www.npmjs.com/package/pi-comms) and [GitHub Releases](https://github.com/tranhoangnguyen03/pi-comms/releases).

**Compatibility:** Node `>=22.19.0`; tested with **Pi `1.8.0`** and **Antigravity CLI `1.5.27–1.5.28`** on **Windows, macOS, and Linux**. **Pi does not need to be installed to use `pi-comms` with Antigravity.** CI verifies Linux Node 22.19.0/24, macOS Node 24, and Windows Node 24. See [Base integration evidence and limits](docs/BASE-3.md) and historical [spike delivery](docs/GATE-C-DELIVERY.md) / [Gate A/B report](docs/SPIKE-2-REPORT.md).

---

## See it in action (60-second crew walkthrough)

Once `pi-comms` is installed in Pi (with `agy` logged in via `agy login`), you can drive an entire multi-agent workflow from plain English in one Pi chat:

1. **Provision your crew from Pi:**
   > Spawn two Antigravity peers named researcher-1 and researcher-2 in this workspace.
   Pi calls `comms_windows({action: "spawn", runtime: "agy"})` twice — two visible terminal windows pop open, trust the workspace for that session only, run with autonomous tool permissions (`--dangerously-skip-permissions`, unless you pass `askPermissions: true`), join the local broker, and auto-approve cleanly with their parent Pi session.
2. **Dispatch async work without blocking Pi:**
   > Send separate async tasks to researcher-1 and researcher-2 to inspect different areas, report back on their return handles, and return to me immediately.
   Because `researcher-1` and `researcher-2` were freshly spawned by this Pi session, they are already permanently approved with both their parent and each other (whereas pre-existing unapproved peers open a one-click **Allow & remember** dialog on first contact, unless `/comms trust local` is enabled). Keep chatting with Pi (`"While they work, what's our test plan?"`). As each Antigravity peer finishes in its window, Pi automatically receives and surfaces its report.
3. **Collect parallel answers in one shot (`comms_ask`):**
   > Ask researcher-1 and researcher-2 in parallel for their top finding and give me a side-by-side summary.
4. **Step in, stop, and wake:** Click into `researcher-1`'s window to steer it yourself (e.g., *"Change approach X and send an update to main"*), or tell Pi `"Stop researcher-1"` to close the window cleanly and later `"Wake researcher-1 and ask what it found"` so Pi reopens that exact saved session (`comms_windows({action: "wake", target: "researcher-1"})`) with its prior memory and approval intact.

---

## Choose your setup (Quickstart)

### 1. Both Pi and Antigravity (`pi + agy`) — recommended crew workflow

1. **Install once:**
   ```sh
   pi install npm:pi-comms
   ```
   - **Zero-terminal / Pi Desktop users:** That's all you need (as long as `agy` CLI is installed and signed in with `agy login`). Ask Pi to spawn an Antigravity peer and `comms_windows` installs or repairs the Antigravity plugin automatically on first use.
   - **Optional CLI shortcut (keeps Pi and Antigravity in lockstep on `pi update`):**
     ```sh
     ~/.pi/agent/npm/node_modules/.bin/pi-comms-agy install --link-bin
     # On Windows PowerShell:
     # & "$env:USERPROFILE\.pi\agent\npm\node_modules\.bin\pi-comms-agy.cmd" install --link-bin
     ```
     Ensure `~/.local/bin` (`%USERPROFILE%\.local\bin` on Windows) is on your `PATH`. Avoid mixing `pi install npm:pi-comms` with a separate global `npm install -g pi-comms` so both harnesses run the same version.
2. **Broker discovery:** Both Pi and Antigravity default to `~/.pi/agent/comms` (`broker.sock` on macOS/Linux, Windows named pipe on Windows) automatically. If you run separate `PI_CODING_AGENT_DIR` homes or PiG-Agent, export the same **absolute** `PI_COMMS_BROKER_DIR` in every Pi, PiG, and `agy` shell while keeping each `PI_CODING_AGENT_DIR` private.
3. **Start and approve:**
   - **Pi-led (`comms_windows`):** Start your Pi session (`main`) and ask Pi to spin up Pi peers (`comms_windows({ action: "spawn", name: "worker-1" })`) or Antigravity peers (`comms_windows({ action: "spawn", runtime: "agy", name: "alpha" })`), or start `agy` manually (`pi-comms-agy --name reviewer`, or `agy` + `/pi-comms:comms-connect` once). Spawned `agy` windows run with autonomous `--dangerously-skip-permissions` by default (pass `askPermissions: true` to prompt before tool actions), and spawned children + siblings and woken non-revoked windows auto-approve permanently (unless explicitly revoked).
   - **Antigravity-led (`comms_windows`):** Start your Antigravity session (`pi-comms-agy --name lead`, or `agy` + `/pi-comms:comms-connect` once), make sure Pi already has `pi install npm:pi-comms` installed (spawning Pi does not auto-install into Pi), then ask Antigravity to spin up Antigravity peers (`comms_windows({ action: "spawn", name: "researcher" })`) or Pi peers (`comms_windows({ action: "spawn", runtime: "pi", name: "worker-1" })`). Spawned children, siblings, and woken non-revoked windows auto-approve permanently; pre-existing unapproved peers can be approved with `/pi-comms:comms-approve <p1,p2|all>` (or `/comms approve` in Pi, or `/pi-comms:comms-trust local`).
   - Approving from **either** side unlocks **both** directions permanently until explicitly revoked:
     - **Pi sends first (unapproved peer):** Pi opens a one-click **Allow & remember** / **Decline** dialog and immediately sends upon approval. Or run `/comms approve alice, bob` (comma-separated or `all`, `--mesh` optional) or `/comms trust local` once.
     - **Antigravity sends first (unapproved peer):** Run `/pi-comms:comms-approve alice, bob` (permanent by default; supports `all`, `--mesh`, and offline peers; automatically dispatches any pending blocked message) — or `/pi-comms:comms-trust local` once.
4. **Revoke from either side:** Run `/comms revoke` in Pi or `/pi-comms:comms-revoke` in Antigravity to end the pair in both directions, cancel active asks, and drop undelivered broker mail. *(If a remembered Pi peer is currently offline after an Antigravity restart without a cached name, run `/pi-comms:comms-revoke` in Antigravity to see its UUID and revoke by exact UUID.)*
5. **Restart, `/clear`, & upgrade:** Remembered pairs, Pi saved sessions, `pi-comms-agy --resume`, `comms_windows({ action: "wake", target })`, and F12 offline durable mail all survive restarts. Running `/new` in Pi or `/clear` in Antigravity clears Main's own conversation memory and fences old messages while silently carrying your owned windows and non-revoked approvals forward with zero permission prompts (in a manually opened Antigravity chat that hasn't opted in yet, run `/pi-comms:comms-connect` once). To upgrade, run `pi update` (or `pi-comms install` for Antigravity) and restart open `agy`/Pi sessions.

### 2. Pi only

1. **Install:**
   ```sh
   pi install npm:pi-comms
   ```
   *(No `pi-comms-agy` helper needed.)*
2. **Start two Pi sessions** (name them via `pi --name Reviewer` or `/name Reviewer`, or address peers by their exact session UUID):
   - Session 1 (`lead`) and Session 2 (`Reviewer`).
3. **Ask Session 1 to work with Session 2:**
   > Have Reviewer review the current diff and return findings. Do not edit.
4. **Approve once in the inline dialog:** First contact opens a short human choice — **Allow & remember** (default, permanent until revoked) or **Decline**. Approval continues that exact send immediately.
5. **Everyday controls:** `/comms` or `/comms status`, `/comms approve [peer[,peer2]|all] [--mesh]`, `/comms revoke [peer[,peer2]|all]`, `/comms trust [local|pair]`, `/comms pause`, `/comms resume`, `/comms requests`, `/comms inspect [message-id]`.
6. **Upgrade:** Run `pi update` (or pin a version with `pi install npm:pi-comms@<version>`).

### 3. Antigravity (`agy`) only — no Pi required

Works standalone with **Node `>=22.19.0`** and **`agy`** on Windows, macOS, and Linux. Even without Pi installed, the plugin auto-creates its local broker and conversation state directory under `~/.pi/agent/comms` (`%USERPROFILE%\.pi\agent\comms` on Windows; override with an absolute `PI_COMMS_BROKER_DIR`).

1. **Install (choose one):**
   - **Recommended — global npm + `pi-comms-agy` CLI** (gives you `--name`, `list`, `--resume`, `spawn`, `wake`, `stop`, and easy upgrades via `npm install -g pi-comms@latest`):
     ```sh
     npm install -g pi-comms
     pi-comms-agy install
     ```
   - **One-shot copy — no global npm install** (bare `agy` + `/pi-comms:comms-connect` only; re-run with `@latest` to upgrade, or `uninstall` to remove):
     ```sh
     npx -y -p pi-comms pi-comms-agy install --copy
     ```
2. **Start two Antigravity sessions:**
   - **With `pi-comms-agy`:**
     ```sh
     # Terminal 1
     pi-comms-agy --name lead
     # Terminal 2
     pi-comms-agy --name reviewer
     ```
     *(Passes `--dangerously-skip-permissions` to `agy` by default so peers run unattended; pass `--ask-permissions` to keep interactive prompts, or extra flags such as `--model <model>` and `--mode auto`.)*
   - **With bare `agy`:** Start `agy` and type `/pi-comms:comms-connect` once to opt in globally — Antigravity stays connected across restarts, `/clear`, and new chats until you explicitly run `/pi-comms:comms-disconnect` (optionally `/rename lead` / `/rename reviewer`).
   - *Note on Turn 1 MCP loading:* `bootstrap.mjs` returning `ok: true` confirms credentials reached the local credential endpoint (`cred.sock` on macOS/Linux, named pipe on Windows); on a fresh session, MCP tool declarations may finish loading for Turn 2+ (`comms_status` confirms `connected: true`).
3. **Approve once from either terminal** *(works for online or offline peers)*:
   - Run `/pi-comms:comms-approve` to list visible peers, IDs, and approval status.
     *(In the `agy` TUI, plugin slash commands are namespaced: typing `/comms-approve` opens the autocomplete menu for `/pi-comms:comms-approve`, whereas submitting bare `/comms-approve` directly prints `Unknown command`. Press Enter to select from the menu, then add any arguments or press Enter again to submit.)*
   - Run `/pi-comms:comms-approve reviewer` (or bulk `/pi-comms:comms-approve alice, bob --mesh` or `/pi-comms:comms-approve all`) to approve **permanently until revoked**. Wrap spaced names in quotes (for example, `"Reviewer A"`) or pass the exact UUID. Or run `/pi-comms:comms-trust local` once to skip per-pair prompts across local sessions.
   - `/pi-comms:comms-approve`, `/pi-comms:comms-revoke`, `/pi-comms:comms-trust`, and `/pi-comms:comms-disconnect` are intercepted locally in `PreInvocation` (`invocationNum === 0`) before reaching the model: **0 LLM calls and no tool permission prompt**.
4. **Message and collaborate:** Ask `lead` to call `comms_peers` and `comms_message` / `comms_ask` targeting `reviewer`. If a `comms_message` hits `CONTACT_NOT_APPROVED`, Antigravity retains that pending draft so running `/pi-comms:comms-approve <peer>` commits permanent approval and dispatches the pending message automatically in one step.
5. **Revoke or inspect later:**
   - `/pi-comms:comms-revoke` lists approved peers; `/pi-comms:comms-revoke reviewer` blocks both directions immediately and ends active asks (works even when the peer is **offline** by exact UUID or unique known name).
   - List and resume peers cleanly with remembered approvals, history, and F12 offline mail preserved:
     ```sh
     pi-comms-agy list [--all]
     pi-comms-agy --resume reviewer   # or --resume <uuid>, or bare --resume
     ```
6. **Permission prompts:** `pi-comms-agy` passes `--dangerously-skip-permissions` by default so peers run unattended (pass `--ask-permissions` if you want interactive confirmation prompts). Bare `agy` prompts interactively to allow `run_command` (`bootstrap.mjs` on `/pi-comms:comms-connect` or restart) and MCP tools unless launched with `--dangerously-skip-permissions`.
7. **Uninstall:** Run `pi-comms-agy uninstall` (or `npx -y -p pi-comms pi-comms-agy uninstall` if installed via `--copy`).

---

## Pi vs Antigravity at a glance

| Capability | Pi | Antigravity (`agy`) |
| --- | --- | --- |
| **Opt-in** | Automatic when loaded | Opt in once (`pi-comms-agy` or `/pi-comms:comms-connect`); stays connected across restarts & new chats until `/pi-comms:comms-disconnect` |
| **Spawn / wake / takeover / cleanup** | `comms_windows` (`spawn`, `list`, `wake`, `stop`, `takeover`, `cleanup`); `/comms windows` human menu | `comms_windows` (same 6 actions, confirmation only on closing live orphans); `pi-comms windows` / `pi-comms cleanup` CLI |
| **Friendly name** | `pi --name <label>` or `/name` | `pi-comms-agy --name <label>` or `/rename` |
| **Approve command** | Inline dialog on send, or `/comms approve [p1,p2\|all] [--mesh]` | Human-only `/pi-comms:comms-approve [p1,p2\|all] [--mesh] [topic]` |
| **Default approval lifetime** | **Permanent forever until revoked** (plus optional `/comms trust local`) | **Permanent forever until revoked** (plus optional `/pi-comms:comms-trust local`) |
| **First send to unapproved peer** | Opens one-click **Allow & remember** dialog and sends immediately | Returns `CONTACT_NOT_APPROVED` and retains the draft; `/pi-comms:comms-approve` approves and auto-dispatches it |
| **Revoke command** | `/comms revoke [p1,p2\|all]` (permanent `0`, both directions) | `/pi-comms:comms-revoke [p1,p2\|all]` (permanent `0`, both directions; works offline) |
| **Pause / Resume & Windows UI** | `/comms windows`, `/comms trust`, `/comms pause`, `/comms resume`, `/comms requests`, `/comms inspect` | `/pi-comms:comms-trust`, `/pi-comms:comms-disconnect`, `pi-comms windows` CLI |
| **Agent MCP / Pi tools** | 5 tools (`comms_peers`, `comms_message`, `comms_ask`, `comms_inspect`, `comms_windows`) | 6 tools (`comms_peers`, `comms_message`, `comms_ask`, `comms_inspect`, `comms_status`, `comms_windows` — all with MCP `structuredContent`) |
| **History & F12 offline mail** | Saved Pi session records + broker mailbox | `<brokerDir>/agy-state/conversations/<uuid>.jsonl` + broker mailbox |
| **Delivery timing while busy** | Can deliver / steer promptly mid-turn | Queues incoming peer mail until the current turn finishes (finish your turn so replies arrive) |
| **`/clear` or `/new`** | Clears Main's memory and carries owned windows + pair table (`1` approvals and `0` revocations) forward with zero prompts | Clears Main's memory, fences old pre-`/clear` handles, carries owned windows + pair table forward, and allows clean `A -> B -> A` chat switching |
| **Max message payload** | `900,000` serialized bytes | `900,000` outgoing / `96 KiB` CLI injection inline (`24 KiB` on Windows; larger bodies fetched via `comms_inspect`) |
| **Platform** | Node `>=22.19.0` (Windows, Linux, macOS) | Node `>=22.19.0` (Windows, macOS, Linux) |

---

## Common calls

```js
comms_windows({action: "spawn", name: "worker-1"})                   // open visible window (defaults to caller's runtime)
comms_windows({action: "spawn", runtime: "agy", name: "researcher"}) // open visible Antigravity window explicitly
comms_windows({action: "spawn", runtime: "pi", name: "backend"})     // open visible Pi window explicitly
comms_windows({action: "list"})                                      // list windows in your lineage (default scope:"mine")
comms_windows({action: "list", scope: "all"})                        // inspect all windows + owners/leftovers (read-only)
comms_windows({action: "wake", target: "researcher"})                // reopen saved offline window (or targets:["a","b"] for bulk wake)
comms_windows({action: "stop", target: "researcher"})                // close your managed window (or {action: "stop", all: true} or {action: "stop", orphans: true})
comms_windows({action: "takeover", target: "old-helper"})            // move a leftover or another chat's teammate here directly
comms_windows({action: "takeover", fromOwner: "yesterday-main"})     // move an entire old Main's squad here directly
comms_windows({action: "cleanup"})                                   // dry-run scan of leftover windows & dead records
comms_windows({action: "cleanup", mode: "close_orphans"})            // close live orphaned windows & tidy dead records (asks human confirmation)
comms_peers({})
comms_message({to: "Reviewer", subject: "Risk review", text: "Review the current diff."})
comms_message({respondTo: "<return handle>", text: "The retry can duplicate a write."})
comms_ask({requests: [
  {to: "Reviewer B", subject: "Risk review", text: "Check correctness."},
  {to: "Reviewer C", subject: "Risk review", text: "Check recovery."}
], timeoutSeconds: 60})
comms_inspect({requests: ["<outgoing message ID>", "<outgoing message ID>"]})
comms_message({to: "Reviewer", subject: "Security review", text: "Check retry safety.", workRef: "AUTH-42", recipientLabel: "Security reviewer"})
comms_inspect({workRef: "AUTH-42"})
comms_message({respondTo: "<real handle>", text: "Risk found; tests pass.", report: {request: "<original message ID>", state: "complete"}, structured: {tests_passing: true, files_changed: []}})
comms_inspect({requests: ["<original message ID>"]})
comms_status({}) // Antigravity only: conversationId, enabled, connected, hasLiveCreds, approvedPeers, bootstrapCommand
```

Send is asynchronous; ask waits for the first linked reply to each independent request. **A reply is not task completion.** Common outputs are plain text alongside matching typed structured payloads (`details` in Pi; MCP `structuredContent` in Antigravity). A send reports acceptance without promising a reply. An ask reports `Reviewer — Reply received`, the full answer and a reusable return handle. Timeout says the wait ended and a late reply can still arrive. Sent means transport accepted, not read or completed.

**Do not send courtesy, formality, acknowledgement-only or closing messages. No “thanks”, “you’re welcome”, “understood”, or “standing by” messages. Send only requested information, necessary questions, corrections or material updates. Once the task is satisfied, stop messaging.** This is guidance, not filtering: substantive polite messages, corrections and late useful answers remain allowed.

---

## Lineage ownership, Take over & Clean up

When you run multiple squads or helpers on the same machine, `pi-comms` tracks **who opened each window** so separate teams never clash:

- **Flat window map & squad hygiene:** Each Main chat owns the windows it opened (plus any helpers its children opened), and confirmed-dead launch debris is silently auto-pruned on `list`, `wake`, and `stop`. Routine `list` (default `scope: "mine"`), same-name reuse on `spawn`, and `stop` stay inside that chat's own lineage so squads never close each other's active windows. Any chat can `wake` saved offline windows directly (single `target` or bulk `targets[]`, never stealing another live chat's active worker).
- **Ownership implies permanent approval (except explicit revoke):** Opening a child window (auto-linked with parent and siblings), waking a non-revoked offline window, taking over a teammate/squad, or carrying children across `/clear` / `/new` grants permanent chat approval automatically. If you explicitly revoked chat with a teammate (`0` in the pair table), chat stays revoked until you re-approve (while close control remains).
- **Frictionless `/clear` and `/new`:** Clearing a Main window clears its chat memory (old pre-clear handles stay fenced) and silently carries your owned windows and pair table entries (both `1` approvals and `0` revocations) over to the fresh chat with zero permission prompts.
- **Direct Take over & low-friction Clean up:** `takeover`, `cleanup({ mode: "takeover_orphans" })`, and `cleanup({ mode: "prune_only" })` run directly without nagging confirmation modals. Only closing live orphaned OS windows (`cleanup({ mode: "close_orphans" })` or `stop({ orphans: true })`) asks human confirmation. Cleanup never touches active teams, never closes manually opened windows, and never deletes saved chat transcripts.
- **Honest scope:** Lineage is a guardrail against accidental cross-squad interference across cooperating agents on one machine; for strict adversarial isolation between separate teams, give each team its own `PI_COMMS_BROKER_DIR`.

---

## Work references and contextual labels

New messages and `comms_ask` requests can include optional `workRef` (such as `"AUTH-42"`) and `recipientLabel` (such as `"Security reviewer"`). The reference groups an exchange with related work. The label describes the **exact recipient for this exchange** as supplied by the sending session. It is neither a global profile nor permission to direct the recipient. Agents may pass labels supplied by their user; organizing packages can use the same fields without managing roles inside `pi-comms`.

Replies use `{respondTo, text}` (plus optional `refs`, `corrects`, `report`, and `structured`): the runtime **inherits the exchange's work reference**, and the sender's recipient label stays attached to the original request. `comms_peers` lists recent sender-supplied labels with their exchange and optional work reference; labels may differ between collaborations. `comms_inspect({workRef:"AUTH-42"})` lists exchanges under that exact reference **only from communication this session may read**; use `comms_inspect({exchange:"<actual UUID>"})` to read that exchange. Previously withheld contents and references remain unavailable to the agent. Earlier authorized history stays readable after a contact's approval expires.

Both `workRef` and `recipientLabel` are optional. Ordinary unscoped messages keep their existing wire format. Older peers predating `0.1.4` do not understand the added fields and may reject them; treat uncertain outcomes as uncertain and never blindly resend. Work references do not confer access, infer task completion or combine transcripts across participants. Saved-session recovery restores work-linked records in saved Pi sessions and opted-in Antigravity conversation journals, not in fresh or ephemeral sessions.

## Structured replies and colleague-reported work

Use **plain text** for the result; add `structured` as an optional JSON object when a caller needs fields such as `tests_passing`, `files_changed` or counts. `pi-comms` transports the object without interpreting the claims or requiring a domain schema. Nested values must be JSON-safe (strings, booleans, null, arrays, plain objects and **finite** numbers). Invalid values are rejected before sending rather than silently converted, omitted or changed on the wire. The existing message-size bound applies to the combined payload.

A reply may also include `report: {request:"<original request message ID>", state:"complete"}`. The report is **the colleague's statement**, not transport evidence or the requester's acceptance. State can be `progress`, `needs-input` (a question or decision is required), `blocked` or `complete`. Reports are optional; an ordinary reply remains valid and does not require a status.

The original request ID appears in the recipient's incoming message as **Message ID**. The `respondTo` return handle is a separate value. A report must refer to a request actually received from this colleague in the **same exchange**. After a clarification round, reply using the current handle but continue to reference the original request ID in `report.request`. The collapsed ask view names **the reported request**, distinguishes it from the current ask when different, and warns when the report link is unverified. `comms_inspect({requests:[...]})` exposes the latest verified report and how many reports the peer sent, separate from direct reply progress—even when the report replies to a later clarification. Unknown original request records are marked unverified rather than accepted as evidence.

Reports and structured data remain available in human inspection and tool output. Contact revocation blocks new communication but does not hide previously authorized history from the same saved session. `comms_ask` continues to wait for the **first linked reply**; it does not wait for the final report. Later peer reports follow the normal incoming path, with progress-only updates grouped rather than forcing extra model turns. (`report` and `structured` require `pi-comms >=0.1.5` on both sessions.)

## Explicit handover to a chosen successor

A handover is an **authored new request** to a specific existing Pi or Antigravity session. The lead or organizing system chooses the successor and provides the brief. Use `handoverFrom` with the **earlier exchange ID** (not a message ID or reply handle):

```js
comms_message({
  to: "<successor's exact session ID>",
  subject: "Continue AUTH-42 review",
  text: "Goal: review retries. Known: write duplication risk. Open: test idempotency guard. Report findings.",
  handoverFrom: "<earlier exchange ID>",
  workRef: "AUTH-42",
  refs: [{label:"Proposed fix", uri:"file:///path/to/proposal.md"}]
})
comms_inspect({exchange:"<earlier exchange ID>"}) // shows successor links and actual send outcomes
```

The new recipient must be separately approved. The former session stays unchanged and receives no automatic notice. Nothing copies the earlier transcript, permissions, identity, pending messages, acceptance or return handles. The source exchange must be available to this sending session; unknown or withheld sources fail before dispatch. The successor receives a **sender-supplied pointer**, not access to the old conversation. The sender can inspect the original exchange to find the new one and the observed send outcome. Do not retry uncertain sends blindly.

`handoverFrom` may also be passed in an ordinary `comms_ask` request; it still waits only for the first reply. The successor reports work on the **new** request ID. Both participants need `pi-comms >=0.1.8` (`>=0.3.0` for Antigravity peers).

## Automatic request-aware outcome delivery

No new commands or waiting modes are required. Use `comms_message` to send work without waiting, or ordinary `comms_ask` when the **first reply** is needed. After that, the colleague can use the existing reply handle and optional `report` field to send questions, findings and outcomes. `pi-comms` delivers useful follow-ups through its **normal incoming-message path**, even when the original ask has finished or timed out.

- A plain reply or `needs-input` report reaches the requester when reception is eligible. Answer a question with its actual `respondTo` handle.
- A `blocked` or `complete` report is delivered with its text, evidence and exact original request ID. It is the colleague's claim, **not** the requester's approval.
- A `progress`-only report remains in that session's communication records and `comms_inspect`, without forcing extra model turns. Earlier progress is summarized when an actionable report is delivered. This applies to normal incoming traffic, **not** the first linked reply that an active `comms_ask` is already collecting.
- If progress arrives **after** completion or blockage, it cannot replace the last actionable state or cause a late progress wake. **Exception:** An explicit `corrects` message is delivered even when it reports `progress`—the correction may retract evidence already shown. A corrective progress report becomes the current reported state. `comms_inspect({requests:[...]})` shows `currentReport` for the latest actionable claim (including a correction), `latestReport` for the latest received report, and `laterProgressCount` when relevant. Progress remains visible in conversation previews until an actual actionable report supersedes it. All original messages remain available via exact message and exchange inspection.
- A later correction that reports `blocked` or `complete` still reaches the requester. The reported state follows receipt order; it is **not** a verified task lifecycle or an ordering guarantee for remote work.

Normal contact approval, revocation, Pause (on Pi), editor-draft priority, exact session identities and delivery uncertainty still govern incoming messages. Progress-only records held during Pause or pending approval are retained in inspection rather than silently admitted to model context.

## Presence, message outcomes and bundled skills

`comms_peers({})` distinguishes whether each colleague is **online/offline** from host-observed **working/idle/unknown** activity, alongside the timestamp of the last status-bearing report. Working/idle reports normally refresh every 60 seconds and become stale after 180 seconds. A stale status is shown as **unknown**, with the earlier report kept as history, not current progress. Offline peers show unavailable activity. The legacy `lastActivity` field is a general broker-contact timestamp; use `activityObservedAt` for the last working/idle report. A working session may be busy on unrelated work; these observations do not establish progress or completion of your request.

Tool results, message inspection and expanded cards use consistent labels for transport acceptance, receiver buffering, native posting, observed saving, responses and uncertain outcomes.

**Bundled agent skills:**
- **Pi:** `/skill:pi-comms` provides on-demand coordination recipes (`comms_message` vs `comms_ask`, `comms_windows`, clarifications, late replies, Pause, and deliberate handovers). Loading the skill is optional; the five Pi tools work without it.
- **Antigravity:** Installs `/pi-comms:comms-connect`, `/pi-comms:comms-disconnect`, `/pi-comms:comms-approve`, `/pi-comms:comms-revoke`, `/pi-comms:comms-trust`, and the `pi-comms` coordination skill inside `~/.gemini/config/plugins/pi-comms`. `/pi-comms:comms-connect` opts in once globally; `/pi-comms:comms-approve`, `/pi-comms:comms-revoke`, `/pi-comms:comms-trust`, and `/pi-comms:comms-disconnect` are intercepted directly by the `PreInvocation` hook before the model runs.

## Contact approval and trust model

The broker owns **one flat unordered A–B pair lookup table** (`pair-approvals.json`, v3), valid in both directions and keyed by broker scope + sorted exact session IDs:

- **`1` (Approved forever):** Saved atomically to `pair-approvals.json` before confirming success. Survives restarts of both sessions and the broker indefinitely — there is no temporary session-only expiry. Works for online or offline peers, single or bulk (`a, b, c`, `all`, optional `--mesh`).
- **`0` (Deliberately revoked forever):** Written by `/comms revoke` (Pi) or `/pi-comms:comms-revoke` (Antigravity) from either side. Hard-blocks both directions, ends active asks, drops undelivered broker mail, and **always wins** over local trust, spawn auto-approve, wake auto-approve, and bulk `--mesh` until explicit human re-approval.
- **Absent (Undecided):** Governed by the broker's single `defaultAllow` toggle:
  - `pair` (default, `defaultAllow: false`): requires one-time approval (`Allow & remember` in Pi or `/pi-comms:comms-approve` in Antigravity).
  - `local` (`/comms trust local` or `/pi-comms:comms-trust local`, `defaultAllow: true`): all non-revoked local sessions on this broker can talk with zero prompts, while `0` revocations still hard-block.
- **Decline / Esc (Pi):** Leaves the pair undecided (`absent`). Nothing is stored; the Pi agent does not ask again in the same turn.
- **`/new` and `/clear` carry-over vs forks:** Forking a Pi session assigns a brand-new UUID that inherits nothing. Running `/new` in Pi or `/clear` in Antigravity fences old pre-clear return handles and carries owned window lineage plus pair table entries (both `1` approvals and `0` revocations) forward automatically. Renaming a session updates display labels without breaking existing approvals.
- **Same-owner local trust boundary:** Spawning a child window (auto-linked with parent and siblings), waking a non-revoked offline window, or taking over ownership grants permanent approval unless explicitly revoked (`0`). Remembered history stays readable in the same saved session after revocation, while withheld unapproved content stays withheld. This trust model assumes one owner's local sessions under the same OS user account, not mutually untrusted local users.

## Saved-session recovery and durable offline mail

### Saved-session recovery (Pi F10 & Antigravity `agy-state`)

Saved Pi sessions and opted-in Antigravity conversations (`<brokerDir>/agy-state/conversations/<uuid>.jsonl`) retain communication records, request/reply/report/correction/handover links, reusable return handles, and previously authorized history across restarts before broker registration.

- **Past access is not new permission:** Previously readable messages stay inspectable in the same saved conversation after contact approval is revoked, while withheld unapproved messages stay withheld until newly approved.
- **Antigravity `/clear` & chat switching:** Switching to a brand-new conversation (`/clear`) fences old pre-`/clear` return handles (`E_CONVERSATION_FENCED`), stays auto-connected under global `autoConnect`, and carries owned windows + pair table entries forward. Switching between existing conversations (`A -> B -> A`) rebinds cleanly without lockout or transferring children.
- **Limits & holds:** Fresh, unused, or Pi `--no-session` runs hold live-only records until persisted on disk (`saved` vs `volatile` / `partial` evidence). Corrupt or incompatible local communication records hold unsafe sends/intake (`RECOVERY_BLOCKED`) while keeping readable prior history inspectable.

### Durable offline mail (F12)

`comms_message` and the organizing-package `send` helper may send to an **exact native session ID** (Pi or Antigravity) whose A–B pair is already approved, even while that peer is offline. A friendly name resolves only against **currently online** peers; offline sends always require the exact UUID and never fall back to name, `cwd`, prefix, or successor identity.

- Broker acceptance returns `queued` **only after** persisting the message to `mailbox.json` on disk. Re-check consent runs again when the peer reconnects; if approval was revoked before delivery, the broker marks the item `contact_ended` and drops the queued copy without reviving it later.
- Retention limits: up to **7 days** and **256 pending messages / 32 MiB**, plus **14 days / 4,096 records / 4 MiB** of delivery/receipt evidence (40 MiB max mailbox file). Full or unreadable mailbox files fail closed (`PAIR_SAVE_FAILED` / holds) without silently evicting mail.
- `comms_ask` stays **live-only** and immediately marks an offline peer unavailable (other live targets in the same batch still run). Both peers need F12-capable `pi-comms` (`>=0.1.12` on Pi; `>=0.3.0` on Antigravity).

## Everyday controls reference

### Pi slash commands & cards

- `/comms` or `/comms status`: current approval, waiting count, recovery/storage state and broker location.
- `/comms requests`: review held incoming contact requests **and uncertain native admission**. Choose **Deliver again** (retains ID; requires current consent) or **Dismiss** (no further intake).
- `/comms approve [peer[,peer2]|all] [--mesh]`: approve one or more peers permanently until revoked (works offline too). **Cancel/Esc** leaves existing grants and active asks unchanged.
- `/comms revoke [peer[,peer2]|all]`: permanently revoke (`0`) in both directions; queued undelivered traffic remains held and active asks end.
- `/comms trust [local|pair]`: view or toggle broker local trust mode (`local` allows all non-revoked local sessions without prompts; `pair` approves once per pair).
- `/comms pause` / `/comms resume`: buffer incoming peer admission/wakes until resumed (existing work and already-admitted messages continue; **Stop** ends the current run without pausing future peer wakes).
- `/comms inspect [message-id]`: read-only view of waiting or specific saved messages (`Ctrl+O` reveals IDs, timestamps, and receipt evidence on inline cards; `d`/`n`/`p`/`Esc`/`q` inside `/comms inspect`).

### Antigravity CLI (`pi-comms-agy`) & slash commands

- **CLI commands:**
  - `pi-comms-agy install [--copy] [--link-bin] [--force]`
  - `pi-comms-agy uninstall [--force]`
  - `pi-comms-agy list [--all]`
  - `pi-comms-agy spawn [--name <label>] [--cwd <dir>] [--model <model>] [--fresh] [--ask-permissions] [--timeout <sec>] [--no-wait] [--json]`
  - `pi-comms-agy wake <name|uuid> [--cwd <dir>] [--model <model>] [--ask-permissions] [--timeout <sec>] [--no-wait] [--json]`
  - `pi-comms-agy stop <name|uuid> | --all [--json]`
  - `pi-comms-agy status [--json]`
  - `pi-comms-agy [--name <label>] [--ask-permissions] [--resume | -r [name|uuid]] [-i <prompt>] [agy args...]`
- **In-TUI slash commands:**
  - `/pi-comms:comms-connect`: opt in once globally (persists across restarts, `/clear`, and new chats) and run `bootstrap.mjs` against the local credential socket (`cred.sock` on macOS/Linux, Windows named pipe on Windows).
  - `/pi-comms:comms-disconnect`: disconnect this chat and turn off global auto-connect until you run `/pi-comms:comms-connect` again.
  - `/pi-comms:comms-approve`: list visible peers; `/pi-comms:comms-approve <p1,p2|all> [--mesh] [topic]` approves permanently until revoked (and dispatches any retained pending message).
  - `/pi-comms:comms-revoke`: list approved peers; `/pi-comms:comms-revoke <p1,p2|all>` revokes permanently (`0`) in both directions (including offline peers).
  - `/pi-comms:comms-trust [local|pair]`: view or toggle local trust mode (`local` allows all non-revoked local sessions without prompts; `pair` requires one-time approval per pair).
- **Environment variables:**
  - `PI_COMMS_BROKER_DIR`: absolute directory for shared `broker.sock` (named pipe on Windows), `pair-approvals.json`, `mailbox.json`, and `agy-state/` (defaults to `~/.pi/agent/comms` or `$PI_CODING_AGENT_DIR/comms`).
  - `PI_COMMS_AGY_BIN`: override path to native `agy` executable (`agy.exe` on Windows — `.cmd`/`.bat` shims cannot safely carry message/settings payloads).
  - `PI_COMMS_PI_BIN`: override path to `pi` executable used by `comms_windows` (`runtime: "pi"`).
  - `PI_COMMS_TERMINAL` / `PI_COMMS_AGY_TERMINAL`: override visible terminal emulator used by `comms_windows` (`PI_COMMS_TERMINAL` then `PI_COMMS_AGY_TERMINAL` for Pi; `PI_COMMS_AGY_TERMINAL` for Antigravity).
  - `PI_COMMS_AGY_RUN_DIR`: override base temp dir for per-process `ipc.sock` / `cred.sock` (named pipes on Windows).

## Agent tools reference

- `comms_peers({view?, cursor?})`: approved online peers first, other online peers marked approval-required, then known offline peers (`view: "known"` filters to approved peers). Discovery never sends traffic.
- `comms_message({to, subject, text, refs?, corrects?, workRef?, recipientLabel?, handoverFrom?, structured?})`: start an exchange using an exact session ID or current unique online name.
- `comms_message({respondTo, text, refs?, corrects?, structured?, report?})`: reply on a **reusable** return handle (omit `to` and `subject`). `respondTo` handles persist in saved Pi sessions and `agy-state/` journals across restarts.
- `comms_ask({requests:[messageInput,...], timeoutSeconds?})`: 1–30 independent requests in parallel. Wait clock (`0.1–600s`, default `60s`) starts per item after acceptance (excluding Pi approval dialog time). Returns first linked reply, timeout, or local ending per item.
- `comms_inspect({}| {requests} | {peer,cursor?} | {workRef} | {exchange,cursor?} | {message} | {queue:"self",cursor?} | {outbox:"self",cursor?})`: non-consuming runtime evidence using one selector at a time. Never exposes withheld unapproved content/handles.
- `comms_windows({action:"spawn"|"list"|"wake"|"stop", runtime?:"pi"|"agy", name?, target?, all?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds?})` *(Pi & Antigravity)*: open a new visible Pi or Antigravity terminal window in the target workspace (defaults to the caller's own runtime on `spawn`; returns `already_online` if one with that name is already running in that workspace unless `fresh: true`; auto-approves strictly brand-new spawned children as `remembered`), list online and saved offline windows across both runtimes together, wake a saved offline window in its saved workspace (auto-detecting Pi vs Antigravity when `runtime` is omitted; never auto-approving), or stop live managed window(s).
- `comms_status({})` *(Antigravity only)*: inspect `conversationId`, `name`, `enabled`, `connected`, `hasLiveCreds`, `busy`, `paused`, `holdReason`, `approvedPeers`, and `bootstrapCommand`.

### Provider schema recovery

For a routing validation error, pass `{to, subject, text}` for a new exchange or `{respondTo, text}` for a reply without inventing `corrects`. On custom `openai-completions` gateways that require all properties unless `strict: false` is explicit, configure `"compat": {"supportsStrictMode": true}` in `~/.pi/agent/models.json`.

Same-ID reconnect refresh runs automatically once after stale-epoch rejection; unknown send outcomes (`OUTCOME_UNKNOWN`) never automatically retry.

## Facts and volatile state

- **Accepted:** broker/socket transport accepted the payload. Not proof the recipient model saw it.
- **Queued:** broker saved offline mail to disk before ack, or receiver buffered live incoming content. Not proof of native posting.
- **Offered:** adapter handed the message batch to the host boundary (`Pi` steer or `agy agentapi send-message`); if interrupted before admission, it remains **uncertain** until observed in native history (or resolved via Pi `/comms requests`).
- **Posted:** matching message observed in native session intake or direct ask context.
- **Handed off:** nested ask reply handed back to calling tool, or Antigravity CLI delivery confirmed.
- **Dismissed:** Pi owner stopped intake for one uncertain item via `/comms requests`.
- **Saved:** communication record observed persisted on disk.
- **Response:** linked peer message exists (not proof of task completion).

## Cross-home shared broker & organizer API

- **Cross-home (`PI_COMMS_BROKER_DIR`):** Export the same **absolute** `PI_COMMS_BROKER_DIR` for Pi, PiG-Agent, and Antigravity processes to share one local broker while keeping each `PI_CODING_AGENT_DIR` private. Scripted cross-home checks are documented in [PiG cross-home qualification](docs/PIG-CROSS-HOME-QUALIFICATION.md).
- **Organizing-package integration API:** Pi extensions can discover `pi-comms` over Pi's shared event bus using the session's own discovery, send, and inspection paths without bypassing human pair consent. See [the organizer integration guide](docs/INTEGRATION.md).

## Update, rollback and version compatibility

Finish or pause outstanding work before upgrading. When a newer broker artifact is installed on disk, the next connecting session verifies any older running broker process and replaces it cleanly under the spawn lock (stale/unverified `broker.pid` files are never killed). Replacing a running broker ends in-memory session-only grants and active local `comms_ask` waits (`disconnected`); remembered grants in `pair-approvals.json`, F12 offline mail in `mailbox.json`, saved Pi records, and `agy-state/` journals survive. Never downgrade into corrupt saved files, and inspect uncertain sends rather than retrying blindly.

| Feature | Minimum version (Pi) | Minimum version (Antigravity) |
| --- | --- | --- |
| `workRef`, `recipientLabel` | `0.1.4+` | `0.3.0+` |
| `report`, `structured` | `0.1.5+` | `0.3.0+` |
| Automatic outcome routing | `0.1.6+` | `0.3.0+` |
| Organizing extension API | `0.1.7+` | — |
| `handoverFrom` | `0.1.8+` | `0.3.0+` |
| F10 saved-session recovery | `0.1.9+` | `0.3.0+` (`agy-state`) |
| F11 unordered pair consent | `0.1.10+` | `0.3.0+` (Pi approval), **`0.4.0+`** (native AGY `/pi-comms:comms-approve` & `agy ↔ agy`) |
| F12 durable offline mailbox | `0.1.12+` | `0.3.0+` |
| Cross-home `PI_COMMS_BROKER_DIR` | `0.2.0+` | `0.3.0+` |
| Unified symmetric window manager (`comms_windows`, `pi-comms windows`, MCP `structuredContent`) | `0.6.0+` | `0.6.0+` |
| Windows cross-platform AGY/Pi support (named pipes, `wt.exe`/PowerShell) | `0.5.0+` | `0.5.0+` |

## Build and try in isolation

To test local repository changes without modifying your regular Pi or Antigravity setup:

```sh
npm ci --ignore-scripts
npm run build
npm run test:base
npm pack --ignore-scripts   # creates pi-comms-<version>.tgz (for example pi-comms-0.5.0.tgz)
```

Unpack the built tarball into a throwaway directory and run Pi against isolated `PI_CODING_AGENT_DIR` / `PI_COMMS_BROKER_DIR` (using `--no-extensions -e ... --no-skills --skill ...` so an already-installed `npm:pi-comms` does not collide):

```sh
mkdir -p /tmp/comms-try
tar -xzf pi-comms-0.5.0.tgz -C /tmp/comms-try
PI_CODING_AGENT_DIR=/tmp/comms-try/agent PI_COMMS_BROKER_DIR=/tmp/comms-try/comms \
  pi --no-extensions -e /tmp/comms-try/package/dist/extension.js \
     --no-skills --skill /tmp/comms-try/package/skills
```

*(Pin published npm versions when reproducing released builds, for example `pi install npm:pi-comms@0.5.0` or `npm install -g pi-comms@0.5.0`.)*

## Verification

After `npm ci --ignore-scripts`, run the full verification gate:

```sh
npm run verify
```

`npm run verify` executes these steps in order:

```sh
node .github/scripts/release-utils.mjs selftest
npm run prepare:fixture   # downloads pinned MIT upstream for original-intercom regressions
npm run build
npm run check             # tsc --noEmit on Pi extension
npm run check:agy         # tsc --noEmit on Antigravity adapter
npm run check:boundaries  # enforces core / transport / adapters layer imports
npm test                  # core, transport, Pi, Antigravity & prototype suites (no paid calls)
npm run test:original     # upstream intercom regression tests
npm run test:artifact     # packs tarball, installs into clean prefix, tests Pi & standalone AGY plugin
```

Artifact installation tests always use isolated temporary directories and never modify a user's live config. See [BASE-3.md](docs/BASE-3.md) for dependency assessment and manual validation notes.
