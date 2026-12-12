---
name: pi-comms
description: Collaborate with Pi and Antigravity sessions over pi-comms MCP tools (comms_peers, comms_message, comms_ask, comms_inspect, comms_status, comms_windows).
---

# pi-comms Coordination

Coordinate with exact Pi (`pi`) and Antigravity (`agy`) sessions connected to the shared `pi-comms` broker. Contact approval is human-only (except brand-new child windows spawned via `comms_windows`, which auto-approve as remembered): ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi).

## Tool Invocation Note

In Antigravity CLI, `pi-comms` MCP tools are normally lazy MCP tools under `ServerName: "pi-comms_pi-comms"` invoked via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="<tool>", Arguments={...})` (after reading `<appDataDir>/mcp/pi-comms_pi-comms/<tool>.json` if needed; if your runtime exposes them directly as top-level tools, direct calls also work). All MCP tools return both human-readable `content` text and typed `structuredContent`.

## Core Tools

- `comms_peers`: Discover connected Pi and Antigravity sessions (`id`, `name`, `runtime`, `presence`, `approved`, `context`, `peerLabels`, `activity`). Unapproved peers require human `/pi-comms:comms-approve <peer-id|name>` (or `/comms approve` in Pi).
- `comms_message`:
  - New exchange: `{ to, subject, text, refs?, corrects?, workRef?, recipientLabel?, handoverFrom?, structured? }`
  - Reply or progress report on an open request: `{ respondTo, text, refs?, corrects?, structured?, report?: { request, state } }` where `state` is `progress`, `needs-input`, `blocked`, or `complete`.
- `comms_ask`: Ask 1–30 peers in parallel `{ requests: [...], timeoutSeconds? }` and wait for the first linked reply per item.
- `comms_inspect`: Non-destructively read records (`{}`, `{ requests: [...] }`, `{ exchange }`, `{ peer }`, `{ workRef }`, `{ message }`, `{ queue: "self" }`, `{ outbox: "self" }`).
- `comms_status`: Check live `conversationId`, `enabled`, `connected`, `hasLiveCreds`, `approvedPeers`, and `bootstrapCommand`.
- `comms_windows`: Open, list, wake, or close visible Pi and Antigravity peer windows (`{ action: "spawn"|"list"|"wake"|"stop", runtime?: "pi"|"agy", name?, target?, all?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds? }`).

## Managing Pi & Antigravity Windows from Antigravity

- **Spawn a window:** `comms_windows({ action: "spawn", name: "researcher" })` opens a new visible Antigravity window by default (pass `runtime: "pi"` to open a visible Pi window) and waits until it joins the broker — unless a window with that name is already online in that exact workspace, in which case it returns `already_online` unless `fresh: true` is passed.
- **No need to remember runtime on list/wake/stop:** Omit `runtime` on `list`, `wake`, and `stop` to view or resolve across both Pi and Antigravity automatically (pass `runtime: "pi" | "agy"` only to filter or disambiguate).
- **Auto-approval boundary:** Spawning a brand-new window (`action: "spawned"`) automatically creates a remembered pair approval between this Antigravity session and that new child window so you can message/ask it right away. Waking a saved offline window (`action: "woken"`) or matching an already-online pre-existing window (`action: "already_online"`) never auto-approves — if unapproved, ask the user to run `/pi-comms:comms-approve <uuid>` here (or `/comms approve` in Pi) before sending.
- **Wake offline windows:** If a saved window in `comms_windows({ action: "list" })` is offline and needs a live reply via `comms_ask`, wake it with `comms_windows({ action: "wake", target: "<name|uuid>" })` before asking. Note: an async `comms_message` that returns `queued` is already saved by the broker — wake optionally so the peer handles it, do **not** resend.
- **Stop managed windows:** `comms_windows({ action: "stop", target: "<name|uuid>" })` or `{ action: "stop", all: true }` closes live managed window(s).

## Operational Rules

- If `comms_status` reports `enabled: true` and `hasLiveCreds: false` (e.g., an already opted-in session restarted in a new process), run its `bootstrapCommand` with `run_command`.
- If `comms_status` reports `enabled: false` (including fresh sessions or after `/clear`), do NOT bootstrap automatically; ask the user to invoke `/pi-comms:comms-connect` first.
- Discover exact peer IDs with `comms_peers` rather than guessing.
- Unapproved sends fail immediately with `CONTACT_NOT_APPROVED` and send nothing: ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi) and retry afterward.
- When working on a delegated request, send linked updates or completion back via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="comms_message", Arguments={ respondTo, text, report: { request, state } })`.
- Avoid courtesy, formality, or acknowledgement-only messages (`thanks`, `understood`, `standing by`); send only requested information, necessary questions, corrections, or material updates, then stop.
- Transport acceptance (`accepted` or offline `queued`) is not proof of delivery or completion, and a peer's `report.state: "complete"` is its statement rather than requester acceptance. Inspect via `comms_inspect` before retrying uncertain sends; do **not** resend an already `queued` async message (only wake an offline peer first when you need a live `comms_ask` reply or want it to process queued mail immediately).
- **Show message previews in chat:** Antigravity hides incoming peer messages and collapses MCP tool arguments behind `Ctrl+O`. Whenever you send or receive a peer message, briefly quote the sender/recipient, subject, and message text (or the first ~5 lines with a truncation note if long) in your reply to the user.
