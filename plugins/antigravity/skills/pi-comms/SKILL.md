---
name: pi-comms
description: Collaborate with Pi and Antigravity sessions over pi-comms MCP tools (comms_peers, comms_message, comms_ask, comms_inspect, comms_status, comms_pi).
---

# pi-comms Coordination

Coordinate with exact Pi (`pi`) and Antigravity (`agy`) sessions connected to the shared `pi-comms` broker. Contact approval is human-only (except brand-new child peers spawned via `comms_pi`, which auto-approve as remembered): ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi).

## Tool Invocation Note

In Antigravity CLI, `pi-comms` MCP tools are normally lazy MCP tools under `ServerName: "pi-comms_pi-comms"` invoked via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="<tool>", Arguments={...})` (after reading `<appDataDir>/mcp/pi-comms_pi-comms/<tool>.json` if needed; if your runtime exposes them directly as top-level tools, direct calls also work).

## Core Tools

- `comms_peers`: Discover connected Pi and Antigravity sessions (`id`, `name`, `presence`, `approved`, `context`, `peerLabels`, `activity`). Unapproved peers require human `/pi-comms:comms-approve <peer-id|name>` (or `/comms approve` in Pi).
- `comms_message`:
  - New exchange: `{ to, subject, text, refs?, corrects?, workRef?, recipientLabel?, handoverFrom?, structured? }`
  - Reply or progress report on an open request: `{ respondTo, text, refs?, corrects?, structured?, report?: { request, state } }` where `state` is `progress`, `needs-input`, `blocked`, or `complete`.
- `comms_ask`: Ask 1–30 peers in parallel `{ requests: [...], timeoutSeconds? }` and wait for the first linked reply per item.
- `comms_inspect`: Non-destructively read records (`{}`, `{ requests: [...] }`, `{ exchange }`, `{ peer }`, `{ workRef }`, `{ message }`, `{ queue: "self" }`, `{ outbox: "self" }`).
- `comms_status`: Check live `conversationId`, `enabled`, `connected`, `hasLiveCreds`, `approvedPeers`, and `bootstrapCommand`.
- `comms_pi`: Spawn, wake, list, or stop visible Pi terminal windows (`{ action: "spawn"|"wake"|"list"|"stop", name?, target?, all?, cwd?, model?, fresh?, timeoutSeconds? }`).

## Managing Pi Peers from Antigravity

- **Spawn a Pi peer:** `comms_pi({ action: "spawn", name: "worker-1" })` opens a clean new visible terminal window running Pi in the target workspace and waits until it joins the broker (unless a Pi peer with that name is already online in that same workspace, in which case it returns `already_online` unless `fresh: true` is passed). Spawned Pi windows run interactive Pi with `pi-comms` installed (not auto-installed). Use `wake` explicitly to resume a saved offline Pi peer recorded under `agy-state/pi-peers/` in its saved workspace; if another online peer elsewhere shares the chosen name, address the new peer by its returned UUID.
- **Auto-approval boundary:** Spawning a brand-new Pi peer (`action: "spawned"`) automatically creates a remembered pair approval between this Antigravity session and that new child peer so you can message/ask it right away. Waking a saved offline peer (`action: "woken"`) or matching an already-online pre-existing peer (`action: "already_online"`) never auto-approves — if unapproved, ask the user to run `/pi-comms:comms-approve <uuid>` here (or `/comms approve` in Pi) before sending.
- **Wake offline Pi peers:** If a saved Pi peer in `comms_pi({ action: "list" })` is offline and needs a live reply via `comms_ask`, wake it with `comms_pi({ action: "wake", target: "<name|uuid>" })` before asking (`wake` always reopens in its saved workspace and resumes its saved transcript when present on disk). Note: an async `comms_message` that returns `queued` is already saved by the broker — wake optionally so the peer handles it, do **not** resend.
- **Stop managed windows:** `comms_pi({ action: "stop", target: "<name|uuid>" })` or `{ action: "stop", all: true }` closes live Pi windows spawned by `comms_pi`.

## Operational Rules

- If `comms_status` reports `enabled: true` and `hasLiveCreds: false` (e.g., an already opted-in session restarted in a new process), run its `bootstrapCommand` with `run_command`.
- If `comms_status` reports `enabled: false` (including fresh sessions or after `/clear`), do NOT bootstrap automatically; ask the user to invoke `/pi-comms:comms-connect` first.
- Discover exact peer IDs with `comms_peers` rather than guessing.
- Unapproved sends fail immediately with `CONTACT_NOT_APPROVED` and send nothing: ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi) and retry afterward.
- When working on a delegated request, send linked updates or completion back via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="comms_message", Arguments={ respondTo, text, report: { request, state } })`.
- Avoid courtesy, formality, or acknowledgement-only messages (`thanks`, `understood`, `standing by`); send only requested information, necessary questions, corrections, or material updates, then stop.
- Transport acceptance (`accepted` or offline `queued`) is not proof of delivery or completion, and a peer's `report.state: "complete"` is its statement rather than requester acceptance. Inspect via `comms_inspect` before retrying uncertain sends; do **not** resend an already `queued` async message (only wake an offline peer first when you need a live `comms_ask` reply or want it to process queued mail immediately).
- **Show message previews in chat:** Antigravity hides incoming peer messages and collapses MCP tool arguments behind `Ctrl+O`. Whenever you send or receive a peer message, briefly quote the sender/recipient, subject, and message text (or the first ~5 lines with a truncation note if long) in your reply to the user.
