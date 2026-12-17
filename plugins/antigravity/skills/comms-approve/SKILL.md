---
name: comms-approve
description: Human-only slash command to permanently approve one or more peers for Antigravity ↔ Antigravity and Antigravity ↔ Pi communication.
---

# Approve pi-comms Contact
<!-- pi-comms:comms-approve -->

Intercepted locally by the `pi-comms` `PreInvocation` hook before reaching the model (0 LLM calls). Approvals are durable forever across restarts until deliberately revoked via `/pi-comms:comms-revoke`, and work for both online and offline peers. If a `comms_message` send was just blocked on approval, approving automatically dispatches the pending message.

Usage:
- `/pi-comms:comms-approve` — list visible peers and current approval status
- `/pi-comms:comms-approve <peer-id|name> [topic]` — approve permanently until revoked
- `/pi-comms:comms-approve alice, bob, carol [--mesh] [topic]` — bulk-approve multiple peers (`--mesh` also connects them to each other)
- `/pi-comms:comms-approve all [--mesh]` — approve all online peers permanently
