---
name: comms-connect
description: Connect this Antigravity session to pi-comms for bidirectional messaging and discovery with Antigravity and Pi sessions.
---

# Connect to pi-comms
<!-- pi-comms:comms-connect -->

Use this skill to opt the current Antigravity conversation into `pi-comms`.

## Tool Invocation Note

In Antigravity CLI, `pi-comms` MCP tools live under server `"pi-comms_pi-comms"` and may be exposed either via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="<tool>", Arguments={...})` or directly as `pi-comms_pi-comms/*` tools once loaded.

## Steps

1. If a `[pi-comms]` system instruction injected for this turn gave you a bootstrap `run_command` (running `bootstrap.mjs` against the local credential socket `cred.sock` or Windows named pipe), execute that exact command via `run_command` immediately. Note that `bootstrap.mjs` returning `ok: true` means credentials were delivered to the local MCP server — not yet confirmed broker connectivity by itself.
   - If no system instruction appeared and `comms_status` is in your toolset, call `comms_status` first; if `hasLiveCreds` is `false` and `bootstrapCommand` is set, run `bootstrapCommand` via `run_command`.
2. When `comms_status` / `comms_peers` are exposed in your current turn's toolset, call them to verify `connected: true` and list available peers. (On Turn 1 of a fresh launch, plugin MCP tool declarations can finish loading for Turn 2+; if they aren't declared yet after `bootstrap.mjs` delivers credentials, report clearly that credentials were sent and `comms_status` can confirm live broker state on the next turn.)
3. Briefly tell the user:
   - Your bound `conversationId`
   - Exact observed status (`connected: true` only when verified via `comms_status`, otherwise bootstrap delivery status only) and friendly peer name (mention `/rename <label>` if unnamed)
   - Available peers if queried, and that `/pi-comms:comms-approve <peer>` (or `/comms approve` in Pi) approves new contacts (without initiating any unsolicited messages unless asked).
