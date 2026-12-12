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

Saved Pi sessions restore prior messages, linked work, return handles, historical access, and Pause before broker registration (Antigravity sessions similarly restore conversation records and return handles under `agy-state/`). The broker owns **one unordered A–B approval**, valid in both directions: **Allow this session** (`--session` in Antigravity) survives a brief socket drop while both original runtimes stay alive, but ends on runtime reload/replacement, normal unregister or broker restart; **Allow & remember** (default for `/pi-comms:comms-approve` in Antigravity) survives restarts until either peer revokes it (`/comms revoke` in Pi, `/pi-comms:comms-revoke` in Antigravity). A decline stores no refusal. Old F10 contact decisions are historical records, not new broker permission. Forked, `/clear`-ed, or replaced sessions inherit no approval. Users control consent; the agent cannot approve for them. `/comms approve` Cancel/Esc leaves consent unchanged. Fresh/ephemeral sessions may work live, but cannot claim saved receipts until saved to disk. Old local `comms_ask` waiters never resume.

## Managing visible Pi & Antigravity windows (`comms_windows`)

Use `comms_windows` to open, list, wake, or close visible Pi and Antigravity (`agy`) peer windows on Windows, macOS, and Linux:

```js
comms_windows({action: "spawn", name: "worker-1"})                   // opens a visible Pi window (defaults to Pi from Pi)
comms_windows({action: "spawn", runtime: "agy", name: "researcher"}) // opens a visible Antigravity window
comms_windows({action: "list"})                                      // lists online and saved offline Pi & Antigravity windows together
comms_windows({action: "wake", target: "researcher"})                // reopens a saved offline window (auto-detects Pi vs Antigravity)
comms_windows({action: "stop", target: "researcher"})                // closes a managed window (or {action: "stop", all: true})
```

- **First-time plugin install, trust & permissions (Antigravity):** Spawning or waking an Antigravity window automatically installs the `pi-comms` Antigravity plugin if missing and passes session-only workspace trust (`--settings`) without editing `~/.gemini/antigravity-cli/settings.json`. Spawned Antigravity windows run autonomously (`--dangerously-skip-permissions`) by default unless `askPermissions: true` is passed.
- **Auto-approval boundary:** Spawning a brand-new window (`action: "spawned"`) attempts to automatically create a remembered pair approval between this Pi session and that child window so you can message/ask it directly (skipped if this session is on a recovery hold; inspect the tool output if auto-approval did not confirm). Waking a saved offline window (`wake`) or matching an already-online pre-existing window never auto-approves — normal human consent still applies if unapproved.
- **No need to remember runtime on list/wake/stop:** Omit `runtime` on `list`, `wake`, and `stop` to view or resolve across both Pi and Antigravity automatically (pass `runtime: "pi" | "agy"` only when filtering or disambiguating). On `spawn`, omitting `runtime` opens a Pi window from Pi.
- **Explicit wake for offline windows:** When a saved offline window needs a live reply via `comms_ask`, call `comms_windows({action: "list"})` and wake it with `comms_windows({action: "wake", target})` before asking. Note: an async `comms_message` returning `delivery: "queued"` is already stored by the broker — wake optionally so the peer processes it, do **not** resend.
- **Human controls:** Humans can also run `/comms windows` in Pi to view, wake, or close managed windows directly without prompting the model.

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

