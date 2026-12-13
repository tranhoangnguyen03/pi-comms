---
name: pi-comms
description: Use when coordinating existing Pi or Antigravity sessions, choosing send vs ask, requesting parallel reviews, handling clarifications, late replies or a handover. Short communication recipes.
---

# Communicate with colleagues

Use this skill for multi-step collaboration, not every message. pi-comms connects **existing** Pi and Antigravity (`agy`) sessions on the shared broker. Find peers with `comms_peers`, manage visible Pi and Antigravity windows with `comms_windows`, send requests with `comms_message`, wait for a first reply with `comms_ask`, and inspect available evidence with `comms_inspect`. The owner approves a new contact at first send from Pi (or via `/pi-comms:comms-approve` from Antigravity), choosing session-only or remembered consent (brand-new child windows spawned via `comms_windows` auto-approve as remembered).

## Choose the least disruptive call

- **Share information or assign work:** `comms_message({to:"Reviewer", subject:"Risk review", text:"Inspect the diff. Do not edit. Send findings with evidence."})`. Send is asynchronous; continue useful work. Transport acceptance does not mean the colleague read it or completed it.
- **Need a reply before proceeding:** `comms_ask({requests:[{to:"Reviewer", subject:"Review question", text:"Is the retry safe?"}], timeoutSeconds:60})`. The tool returns a collected result after each item receives its **first** linked reply or another ending. A clarification is a reply, not completed work.
- **Ask several colleagues:** Put independent requests in the same `requests` array. Each starts independently. An unavailable contact does not cancel another item. The default wait ends after 60 seconds per accepted request; a late reply can still arrive.
- **Continue a conversation:** A received message gives a reusable return handle. Use `comms_message({respondTo:"<actual return handle>", text:"..."})`, omitting `to` and `subject`. Never invent handles.

## Related work and contextual labels

For requests about the same ticket or investigation, add a short work reference. To describe a recipient's role **for that specific exchange**, add a sender-supplied recipient label:

```js
comms_message({to:"Reviewer", subject:"Retry review", text:"Check duplicate writes.", workRef:"AUTH-42", recipientLabel:"Security reviewer"})
comms_inspect({workRef:"AUTH-42"})
```

The label never grants authority, creates a team or changes native tool permissions. `comms_peers` can show labels you supplied for earlier accepted requests. Replies using `respondTo` inherit the work reference automatically; **do not** repeat `workRef` or `recipientLabel` on replies. Work-reference inspection shows exchanges this session may read, including previously authorized saved history after a contact expires or is revoked. It never reveals another session's private conversation. Use matching 0.1.4+ peers for metadata-bearing sends; uncertain delivery is not proof of a failed send.

## Structured findings and work reports

Keep a clear readable text answer. Add an optional `structured` JSON object for machine-readable details. When you need to report your work state, send a **reply** with `report`; this is your report, not the requester's acceptance:

```js
comms_message({
  respondTo: "<actual return handle>",
  text: "Found one unsafe retry. Tests pass.",
  report: { request: "<original received message ID>", state: "complete" },
  structured: { finding_count: 1, tests_passing: true, files_changed: [] }
})
```

The original request's **Message ID** appears in the incoming message. It is not the return handle. Keep `report.request` linked to that original message even after clarification rounds; `respondTo` may refer to a more recent message in the same exchange. A collapsed ask result shows which request a report targets and warns if its link is unverified. Nested `structured` values must be JSON-safe, including finite numbers; invalid values are rejected rather than silently changed. Available states: `progress`, `needs-input`, `blocked`, `complete`. Choose the state that describes your actual work and provide evidence; never treat the state as verified task acceptance. Plain replies need no report or structured data. Reports require both peers running pi-comms 0.1.5 or later.

The requester can use `comms_inspect({requests:["<original outgoing message ID>"]})` to see the latest reported state even if it arrived through a later clarification. `comms_ask` still ends at the first linked reply, which may be a question.

## Request-aware outcomes without more waiting

No special wait mode is needed. Ask once with `comms_ask` when a first reply matters, or send asynchronously with `comms_message`. The colleague replies with plain text, questions or an optional `report`, using the original request ID. If clarification is needed, answer with the returned handle and continue your work; do not re-send the original request just to keep waiting.

Normal incoming delivery brings later `needs-input`, `blocked`, `complete` and useful plain replies to you. Progress-only reports are recorded and remain inspectable but do not wake you on their own. When a later outcome arrives, earlier progress is summarized and retained in the exchange history. A delayed progress update cannot override the last actionable reported state. Use `comms_inspect({requests:["<original outgoing message ID>"]})` when you need the detailed history or current peer-reported outcome.

A peer's `complete` is a **report**, not your acceptance of the work. A later correction may change the reported state. Keep exact request links and evaluate the evidence; do not invent extra task authority.

## Clarification and findings

If a colleague asks a question, reply using the handle on its message. The colleague may later send the final findings on the same exchange. Link any correction to your own earlier message only when you have its real ID. The work owner judges completion; a transport receipt or first reply does not prove it.

Avoid acknowledgement-only traffic. Send questions, corrections, findings and material updates; stop when no more information is needed.

## Late, missing and interrupted replies

Use `comms_inspect({requests:["<actual outgoing message ID>"]})` to check **that request**, or `comms_inspect({})` for a quick overview. Do not poll repeatedly without a reason. Timeout ends the local wait, not the colleague's work. Pause holds incoming admission until `/comms resume`; Stop only stops the current run. Human input and drafts take priority over peer messages.

An asynchronous `comms_message` to an **exact, previously approved offline session ID** (Pi or Antigravity) may be saved by the broker and later offered to that same session when it returns or resumes. `queued` means broker disk acceptance, **not** model reading or task completion. `comms_ask` stays live-only; an offline item ends independently and other batch items may continue. Never choose an offline recipient by a similar name or successor session, and do not send an uncertain operation again with a new ID.

Inspect uncertain outgoing operations before retrying. For **uncertain incoming Pi admission**, do not use tools to replay messages: tell the owner to use read-only `/comms inspect` and choose **Deliver again** (possible duplicate work) or **Dismiss** via `/comms requests`. Normal waiting and uncertain messages have separate counts.

Saved Pi sessions restore prior messages, linked work, return handles, historical access, and Pause before broker registration (Antigravity sessions similarly restore conversation records and return handles under `agy-state/`). The broker owns **one unordered A–B approval**, valid in both directions: **Allow this session** (`--session` in Antigravity) survives a brief socket drop while both original runtimes stay alive, but ends on runtime reload/replacement, normal unregister or broker restart; **Allow & remember** (default for `/pi-comms:comms-approve` in Antigravity) survives restarts until either peer revokes it (`/comms revoke` in Pi, `/pi-comms:comms-revoke` in Antigravity). A decline stores no refusal. Old F10 contact decisions are historical records, not new broker permission. Forked or unrelated sessions inherit no approval; `/new` and `/clear` inside the same Main window fence old messages while carrying owned child window lineage and non-revoked direct-child approvals forward. Users control consent; the agent cannot approve unrelated peers for them. `/comms approve` Cancel/Esc leaves consent unchanged. Fresh/ephemeral sessions may work live, but cannot claim saved receipts until saved to disk. Old local `comms_ask` waiters never resume.

## Managing visible Pi & Antigravity windows (`comms_windows`)

Use `comms_windows` to open, list, wake, close, take over, or clean up visible Pi and Antigravity (`agy`) peer windows on Windows, macOS, and Linux:

```js
comms_windows({action: "spawn", name: "worker-1"})                   // opens a visible Pi window owned by this chat
comms_windows({action: "spawn", runtime: "agy", name: "researcher"}) // opens a visible Antigravity window
comms_windows({action: "list"})                                      // lists windows in YOUR lineage (default scope:"mine")
comms_windows({action: "list", scope: "all"})                        // read-only view of all windows + owners/leftovers
comms_windows({action: "wake", target: "researcher"})                // reopens your saved offline window (auto-detects runtime)
comms_windows({action: "stop", target: "researcher"})                // closes your managed window (or {action: "stop", all: true} for all your descendants)
comms_windows({action: "takeover", target: "old-helper"})            // move a leftover or another chat's teammate here (asks human final approval)
comms_windows({action: "takeover", fromOwner: "yesterday-main"})     // move all direct teammates (+ their helpers) from an old Main here
comms_windows({action: "cleanup"})                                   // read-only scan (mode:"scan") of leftover windows & dead records
comms_windows({action: "cleanup", mode: "close_orphans"})            // close leftovers & tidy records (asks human final approval)
```

- **Lineage ownership & squad segregation:** Every spawned window records who opened it. Routine `list` (default `scope: "mine"`), same-name reuse on `spawn`, `wake`, `stop`, and `stop all: true` stay strictly inside **your own lineage** (direct children and grandchildren) so two separate squads never collide or close each other's windows.
- **Ownership implies approval (except explicit revoke):** Spawning a new window, taking over a teammate/squad, or carrying children across `/new` automatically grants remembered chat approval with direct children — unless the user explicitly revoked that pair (revoked stays revoked while close control remains). Waking a saved window preserves its original permission mode (`--ask-permissions` vs autonomous) and never hijacks another chat's window.
- **Seamless `/new` carry-over:** Switching to a fresh session in the same Pi window clears old chat history while carrying your owned windows and approvals forward silently (zero permission nags).
- **Take over & Clean up (always human-approved):** When the user asks to take over a leftover squad, switch a teammate from Chat A to Chat B, or run cleanup:
  1. Inspect read-only first (`comms_windows({action: "list", scope: "all"})` or `comms_windows({action: "cleanup", mode: "scan"})`).
  2. Explain what you found in plain English (no raw UUIDs required from the user).
  3. Call `takeover` or `cleanup` (`close_orphans` | `takeover_orphans` | `prune_only`) — Pi automatically pops a native cancel-first human confirmation dialog before changing ownership or closing leftovers. Active teams and saved chat transcripts are never touched by cleanup.
- **First-time plugin install, trust & permissions (Antigravity):** Spawning or waking an Antigravity window automatically installs the `pi-comms` Antigravity plugin if missing and passes session-only workspace trust (`--settings`) without editing `~/.gemini/antigravity-cli/settings.json`. Spawned Antigravity windows run autonomously (`--dangerously-skip-permissions`) by default unless `askPermissions: true` is passed.
- **Explicit wake for offline windows:** When a saved offline window in your lineage needs a live reply via `comms_ask`, wake it with `comms_windows({action: "wake", target})` before asking. An async `comms_message` returning `delivery: "queued"` is already stored by the broker — wake optionally, do **not** resend.
- **Human controls:** Humans can also run `/comms windows` (or `/squads` → Windows if `pi-squads` is installed) to see all squads with owner/leftover tags, click **Take over here**, press **`c`** for **Clean up**, or globally close all managed windows.

## Explicit handover without changing identities

A human or organizing system chooses a successor. Write a concise brief (goal, findings, decisions, open questions, work-product links) and send a **new request**:

```js
comms_message({
  to: "<selected successor's exact session ID>",
  subject: "Continue AUTH-42 review",
  text: "Goal: check retry safety. Finding: duplicate-write risk. Open: assess guard. Please report findings.",
  handoverFrom: "<earlier exchange ID>",
  workRef: "AUTH-42",
  refs: [{label:"Proposed fix",uri:"file:///path/to/proposal.md"}]
})
```

Use `comms_inspect({exchange:"<earlier exchange ID>"})` to find the new exchange via its outgoing handover links. The earlier ID must exist in your readable session records; never invent it. The successor gets only your authored brief and a sender-supplied pointer, not the former transcript, permissions or pending work. The old colleague remains unchanged and new contact approval still applies.

`handoverFrom` is optional on a new `comms_message` or `comms_ask` request, never on a reply. First-reply waiting remains unchanged; work reports on the successor's request reference the **new** message ID. Both peers need pi-comms 0.1.8+. Inspect uncertain delivery before resending.

