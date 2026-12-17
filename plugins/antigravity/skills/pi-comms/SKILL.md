---
name: pi-comms
description: Collaborate with Pi and Antigravity sessions over pi-comms MCP tools (comms_peers, comms_message, comms_ask, comms_inspect, comms_status, comms_windows).
---

# pi-comms Coordination

Coordinate with exact Pi (`pi`) and Antigravity (`agy`) sessions connected to the shared `pi-comms` broker. Contact approval is durable forever once granted (only invalidated by deliberate revocation): ask the user to run `/pi-comms:comms-approve <peer[,peer2,...]|all>` here (or `/comms approve` in Pi), or enable `/pi-comms:comms-trust local` once for zero-prompt local sessions. Spawned windows and sibling crew members auto-approve permanently unless explicitly revoked.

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

- **Flat window management & squad hygiene:** `comms_windows` keeps a flat ownership map and silently auto-prunes confirmed-dead launch debris on `list`, `wake`, and `stop`. Routine `list` (default `scope: "mine"`), same-name reuse on `spawn`, and `stop` stay inside **your own lineage** so squads never close each other's active windows.
- **Spawn & wake:** `comms_windows({ action: "spawn", name: "researcher" })` opens a visible Antigravity window by default (pass `runtime: "pi"` for Pi) and auto-approves parent + siblings permanently. Any chat can `wake` saved offline windows directly (single `target` or bulk `targets[]`), preserving original permission mode, auto-approving non-revoked woken peers, and never stealing another live chat's active worker.
- **Ownership implies permanent approval (except explicit revoke):** Spawning a child, waking a non-revoked offline window, taking over a teammate/squad, or carrying children across `/clear` grants permanent chat approval automatically — unless explicitly revoked (`0` always stays revoked until explicit human re-approval).
- **Seamless `/clear` carry-over & subagent safety:** `/clear` fences old pre-`/clear` handles while carrying owned windows and pair table entries (both `1` approvals and `0` revocations) forward to the fresh chat. Switching back to an existing chat (`A -> B -> A`) rebinds cleanly without transferring children or approvals. Helper subagents never hijack or lock out the root chat.
- **Direct takeover & cleanup:** `takeover`, `cleanup({ mode: "takeover_orphans" })`, and `cleanup({ mode: "prune_only" })` run directly without nagging confirmation modals. Only closing live orphaned OS windows (`cleanup({ mode: "close_orphans" })` or `stop({ orphans: true })`) asks human confirmation.
- **Turn-end mail delivery timing (important on Antigravity):** Incoming peer messages are queued and delivered when your current turn ends (Stop hook), not mid-turn. After dispatching async work via `comms_message`, finish your turn instead of polling or resending because a teammate looks quiet.

## Proactive `ask_question` Flows (Zero Slash-Command Friction)

When `ask_question` is available in your toolset, proactively use it instead of stopping and telling the user to type slash commands or UUIDs. Antigravity's `pi-comms` hook verifies the user's answer directly from the host transcript and executes it immediately in the **same turn**:

1. **First-time Connect (`OPT_IN_REQUIRED`):** Call `ask_question` with:
   - `question`: `"Connect Antigravity to pi-comms?"`
   - `options`: `["(Recommended) Connect permanently (auto-connect across restarts & new chats)", "Not now"]`
   - When approved, run the `bootstrap.mjs` command returned by the hook via `run_command` and continue the user's original request.
2. **Single or Bulk Contact Approval (`CONTACT_NOT_APPROVED`):** Always ask **ONCE for the entire batch** (never spam individual prompts when messaging or asking multiple unapproved peers):
   - Single: `question`: `"Approve permanent pi-comms contact with <name> (<uuid>)?"`, `options`: `["(Recommended) Allow <name> permanently (until revoked)", "Allow all local sessions (local trust)", "Decline"]`
   - Bulk (2+ peers): `question`: `"Approve permanent pi-comms contact with <N> peers: <name1> (<uuid1>), <name2> (<uuid2>)?"`, `options`: `["(Recommended) Allow all <N> peers permanently (until revoked)", "Allow all local sessions (local trust)", "Decline"]`
   - Always include `"pi-comms"` and the exact peer UUID(s) in `question`. Once the user picks Allow, the hook commits permanent approval and auto-dispatches any retained `comms_message` draft automatically (for `comms_ask`, retry the newly approved peer(s)).
3. **Ambiguous Peer / Window Disambiguation (`AMBIGUOUS_PEER`):** Call `ask_question` listing each matching candidate (`name · runtime · cwd · uuid`) as an option, then immediately retry with the user's chosen exact UUID.
4. **Plain-English Revoke / Trust / Disconnect:** When the user asks in plain English to revoke peer(s), change local trust, or disconnect from `pi-comms`, call `ask_question`:
   - Revoke: `question`: `"Revoke permanent pi-comms contact with <name(s)> (<uuid(s)>)?"`, `options`: `["(Recommended) Revoke permanently (both directions)", "Cancel"]`
   - Local trust: `question`: `"Change pi-comms local trust policy?"`, `options`: `["(Recommended) Enable local trust (allow all non-revoked local sessions)", "Use per-pair approval (ask once per pair)", "Cancel"]`
   - Disconnect: `question`: `"Disconnect Antigravity from pi-comms?"`, `options`: `["(Recommended) Disconnect and disable auto-connect", "Keep connected"]`

*(Fallback: in headless/print runs without `ask_question`, ask the user to run `/pi-comms:comms-connect`, `/pi-comms:comms-approve <peer>`, `/pi-comms:comms-revoke <peer>`, `/pi-comms:comms-trust local|pair`, or `/pi-comms:comms-disconnect`.)*

## Operational Rules

- Antigravity connects to `pi-comms` automatically when the plugin is installed (hooks deliver live credentials silently on startup) and stays connected across restarts, `/clear`, and new chats until you explicitly disconnect.
- If `comms_status` reports `hasLiveCreds: false` and `bootstrapCommand` is present while `enabled: true` (for example on an older host that doesn't pass LS env vars to hooks), run `bootstrapCommand` with `run_command` to restore live push delivery.
- Discover exact peer IDs with `comms_peers` rather than guessing.
- When working on a delegated request, send linked updates or completion back via `call_mcp_tool(ServerName="pi-comms_pi-comms", ToolName="comms_message", Arguments={ respondTo, text, report: { request, state } })`.
- Avoid courtesy, formality, or acknowledgement-only messages (`thanks`, `understood`, `standing by`); send only requested information, necessary questions, corrections, or material updates, then stop.
- Transport acceptance (`accepted` or offline `queued`) is not proof of delivery or completion, and a peer's `report.state: "complete"` is its statement rather than requester acceptance. Inspect via `comms_inspect` before retrying uncertain sends; do **not** resend an already `queued` async message.
