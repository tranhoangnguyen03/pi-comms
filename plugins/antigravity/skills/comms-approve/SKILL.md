---
name: comms-approve
description: Human-only slash command to permanently approve one or more peers for Antigravity ↔ Antigravity and Antigravity ↔ Pi communication.
---

# Approve pi-comms Contact
<!-- pi-comms:comms-approve -->

Handled locally by the `pi-comms` `PreInvocation` hook so contact approval stays strictly under human control. Approvals are durable forever across restarts until deliberately revoked via `/pi-comms:comms-revoke`, and work for both online and offline peers. If a `comms_message` send was just blocked on approval, approving automatically dispatches the pending message.

Usage:
- `/pi-comms:comms-approve` — open an interactive `ask_question` picker (1-click local trust, approve all non-revoked online peers, or pick specific named/unnamed peers via multi-select)
- `/pi-comms:comms-approve --help` — print a compact peer summary and usage instantly (0 LLM calls)
- `/pi-comms:comms-approve <peer-id|name> [topic]` — approve permanently until revoked (0 LLM calls)
- `/pi-comms:comms-approve alice, bob, carol [--mesh] [topic]` — bulk-approve multiple peers (`--mesh` also connects them to each other; 0 LLM calls)
- `/pi-comms:comms-approve all [--mesh]` — approve all non-revoked online peers permanently (skips explicitly revoked peers; 0 LLM calls)
