---
name: comms-connect
description: Connect this Antigravity session to pi-comms for bidirectional messaging and discovery with Antigravity and Pi sessions.
---

# Connect to pi-comms
<!-- pi-comms:comms-connect -->

Use this skill to opt the current Antigravity conversation into `pi-comms` (new chats auto-connect by default unless you ran `/pi-comms:comms-disconnect`).

## Tool Invocation Note

In Antigravity CLI, `pi-comms` MCP tools live under server `"pi-comms_pi-comms"` and may be exposed either via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="<tool>", Arguments={...})` or directly as `pi-comms_pi-comms/*` tools once loaded.

## Steps

1. If a `[pi-comms]` system instruction injected for this turn gave you a bootstrap `run_command` (running `bootstrap.mjs` against the local credential socket `cred.sock` or Windows named pipe), execute that exact command via `run_command` immediately. Note that `bootstrap.mjs` returning `ok: true` means credentials were delivered to the local MCP server — not yet confirmed broker connectivity by itself.
   - If no system instruction appeared and `comms_status` is in your toolset, call `comms_status` first; if `hasLiveCreds` is `false` and `bootstrapCommand` is set, run `bootstrapCommand` via `run_command`.
2. When `comms_status` / `comms_peers` are exposed in your current turn's toolset, call them to verify `connected: true` and count online peers. (On Turn 1 of a fresh launch, plugin MCP tool declarations can finish loading for Turn 2+; if they aren't declared yet after `bootstrap.mjs` delivers credentials, report clearly that credentials were sent and `comms_status` can confirm live broker state on the next turn.)
3. Reply tersely (3–5 lines max — do **not** dump raw UUID lists or trigger unsolicited `ask_question` approval cards):
   - Connection status (`connected: true` only when verified via `comms_status`), peer name (mention `/rename <label>` if unnamed), and `conversationId`.
   - Peer summary counts only: e.g. `23 online (11 named, 12 unnamed)` and current trust mode (`local trust` vs `per-pair`). If there are 5 or fewer named online peers, you may list just their names on one line.
   - One-line next step: run `/pi-comms:comms-approve` for an interactive picker (or `/pi-comms:comms-trust local` to allow all local sessions).
