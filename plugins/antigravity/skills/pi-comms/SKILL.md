---
name: pi-comms
description: Collaborate with Pi sessions over pi-comms MCP tools (comms_peers, comms_message, comms_ask, comms_inspect, comms_status).
---

# pi-comms Coordination

Coordinate with exact Pi (`pi`) and Antigravity (`agy`) sessions connected to the shared `pi-comms` broker. Contact approval is human-only: ask the user to run `/comms-approve <peer>` here (or `/comms approve` in Pi).

## Tool Invocation Note

In Antigravity CLI, `pi-comms` MCP tools are normally lazy MCP tools under `ServerName: "pi-comms_pi-comms"` invoked via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="<tool>", Arguments={...})` (after reading `<appDataDir>/mcp/pi-comms_pi-comms/<tool>.json` if needed; if your runtime exposes them directly as top-level tools, direct calls also work).

## Core Tools

- `comms_peers`: Discover connected Pi and Antigravity sessions (`id`, `name`, `presence`, `approved`, `context`, `peerLabels`, `activity`). Unapproved peers require human `/comms-approve <peer-id|name>` (or `/comms approve` in Pi).
- `comms_message`:
  - New exchange: `{ to, subject, text, workRef?, recipientLabel?, handoverFrom?, structured? }`
  - Reply or progress report on an open request: `{ respondTo, text, structured?, report?: { request, state } }` where `state` is `progress`, `needs-input`, `blocked`, or `complete`.
- `comms_ask`: Ask 1–30 peers in parallel `{ requests: [...], timeoutSeconds? }` and wait for linked replies.
- `comms_inspect`: Non-destructively read records (`{}`, `{ requests: [...] }`, `{ exchange }`, `{ peer }`, `{ workRef }`, `{ message }`, `{ queue: "self" }`, `{ outbox: "self" }`).
- `comms_status`: Check live `conversationId`, `connected`, `hasLiveCreds`, `approvedPeers`, and `bootstrapCommand`.

## Operational Rules

- If `comms_status` reports `enabled: true` and `hasLiveCreds: false` (e.g., an already opted-in session restarted in a new process), run its `bootstrapCommand` with `run_command`.
- If `comms_status` reports `enabled: false` (including fresh sessions or after `/clear`), do NOT bootstrap automatically; ask the user to invoke `/comms-connect` first.
- Discover exact peer IDs with `comms_peers` rather than guessing.
- When working on a delegated request from a coordinator (such as Pi `main`), send linked updates or completion back via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="comms_message", Arguments={ respondTo, text, report: { request, state } })`.
- Pair approval (`Allow & remember`) protects new cross-session traffic; wait for the peer or user when a send reports pending approval.
