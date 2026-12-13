---
name: pi-comms
description: Collaborate with Pi and Antigravity sessions over pi-comms MCP tools (comms_peers, comms_message, comms_ask, comms_inspect, comms_status, comms_windows).
---

# pi-comms Coordination

Coordinate with exact Pi (`pi`) and Antigravity (`agy`) sessions connected to the shared `pi-comms` broker. Contact approval is human-only for unrelated peers: ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi). Direct child windows you own (via `comms_windows` spawn, human-approved takeover, or `/clear` carry-over) auto-approve as remembered unless explicitly revoked.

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
- `comms_windows`: Open, list, wake, close, take over, or clean up visible Pi and Antigravity windows (`{ action: "spawn"|"list"|"wake"|"stop"|"takeover"|"cleanup", runtime?: "pi"|"agy", scope?: "mine"|"all", name?, target?, targets?, fromOwner?, mode?: "scan"|"close_orphans"|"takeover_orphans"|"prune_only", all?, cwd?, model?, fresh?, askPermissions?, timeoutSeconds? }`).

## Managing Pi & Antigravity Windows from Antigravity

- **Lineage ownership & squad segregation:** Every spawned window records who opened it. Routine `list` (default `scope: "mine"`), same-name reuse on `spawn`, `wake`, `stop`, and `stop all: true` stay strictly inside **your own lineage** (your children and grandchildren) so separate squads never collide or close each other's windows.
- **Spawn a window:** `comms_windows({ action: "spawn", name: "researcher" })` opens a new visible Antigravity window by default (pass `runtime: "pi"` for Pi). Reusing an already-online window only happens inside your own lineage; a same-named window in another squad opens a fresh child instead.
- **Ownership implies approval (except explicit revoke):** Spawning a child, taking over a teammate/squad, or carrying children across `/clear` grants remembered chat approval automatically — unless the user explicitly revoked that pair (revoked stays revoked while close control remains). Waking a saved window preserves its original permission mode (`askPermissions`) and never steals another chat's window.
- **Seamless `/clear` carry-over & subagent safety:** `/clear` fences old pre-`/clear` messages while carrying your owned windows forward to the fresh chat. Spawning helper subagents inside Antigravity never hijacks or locks out the root chat's `pi-comms` connection.
- **Take over & Clean up (always human-approved, never ask twice):**
  - When the user asks to take over a leftover squad, switch a teammate from Chat A to Chat B, or clean up leftover windows:
    1. Inspect read-only first: `comms_windows({ action: "list", scope: "all" })` or `comms_windows({ action: "cleanup", mode: "scan" })`.
    2. Preview in **one plain-English sentence** what will move or close (no raw IDs needed from the user).
    3. Call `takeover` (with `target`, `targets`, or `fromOwner`) or `cleanup` (`close_orphans` | `takeover_orphans` | `prune_only`) directly — Antigravity's `PreToolUse` hook pops the single native human final-approval prompt. Do **not** ask for separate chat consent first and then trigger approval again. Active teams and saved chat transcripts are never touched by cleanup.
- **Turn-end mail delivery timing (important on Antigravity):** Incoming peer messages are queued and delivered when your current turn ends (Stop hook), not mid-turn. After dispatching async work via `comms_message`, finish your turn (and let the user know replies will arrive once the turn finishes) instead of polling or resending because a teammate looks quiet.
- **Wake & stop your lineage:** Omit `runtime` on `list`, `wake`, and `stop` to resolve across both Pi and Antigravity automatically. Wake a saved offline window before `comms_ask` when you need a live reply; do **not** resend an already `queued` async `comms_message`.

## Operational Rules

- If `comms_status` reports `enabled: true` and `hasLiveCreds: false` (e.g., an already opted-in session restarted in a new process), run its `bootstrapCommand` with `run_command`.
- If `comms_status` reports `enabled: false` (including fresh sessions or after `/clear`), do NOT bootstrap automatically; ask the user to invoke `/pi-comms:comms-connect` first.
- Discover exact peer IDs with `comms_peers` rather than guessing.
- Unapproved sends fail immediately with `CONTACT_NOT_APPROVED` and send nothing: ask the user to run `/pi-comms:comms-approve <peer>` here (or `/comms approve` in Pi) and retry afterward.
- When working on a delegated request, send linked updates or completion back via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="comms_message", Arguments={ respondTo, text, report: { request, state } })`.
- Avoid courtesy, formality, or acknowledgement-only messages (`thanks`, `understood`, `standing by`); send only requested information, necessary questions, corrections, or material updates, then stop.
- Transport acceptance (`accepted` or offline `queued`) is not proof of delivery or completion, and a peer's `report.state: "complete"` is its statement rather than requester acceptance. Inspect via `comms_inspect` before retrying uncertain sends; do **not** resend an already `queued` async message (only wake an offline peer first when you need a live `comms_ask` reply or want it to process queued mail immediately).
- **Show message previews in chat:** Antigravity hides incoming peer messages and collapses MCP tool arguments behind `Ctrl+O`. Whenever you send or receive a peer message, briefly quote the sender/recipient, subject, and message text (or the first ~5 lines with a truncation note if long) in your reply to the user.
