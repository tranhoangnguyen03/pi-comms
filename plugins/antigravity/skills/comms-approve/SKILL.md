---
name: comms-approve
description: Human-only slash command to approve exact peer contact for Antigravity ↔ Antigravity and Antigravity ↔ Pi communication.
---

# Approve pi-comms Contact
<!-- pi-comms:comms-approve -->

This command is intercepted locally by the `pi-comms` `PreInvocation` hook before reaching the model so contact approval stays strictly under human control.

Usage:

- `/comms-approve` — list visible peers and current approval status
- `/comms-approve <peer-id|name> [topic]` — approve and remember across restarts (default)
- `/comms-approve <peer-id|name> --session [topic]` — approve for this session only
