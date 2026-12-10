---
name: comms-approve
description: Human-only slash command to approve exact peer contact for Antigravity ↔ Antigravity and Antigravity ↔ Pi communication.
---

# Approve pi-comms Contact
<!-- pi-comms:comms-approve -->

This command is intercepted locally by the `pi-comms` `PreInvocation` hook before reaching the model so contact approval stays strictly under human control.

Requirements:
- Run `/pi-comms:comms-connect` first (or launch with `pi-comms-agy`).
- The target peer must be **online** on the shared broker to create an approval; wrap names containing spaces in quotes (for example, `"Reviewer A"`), or pass the exact UUID shown by `/pi-comms:comms-approve`.

Usage:

- `/pi-comms:comms-approve` — list visible peers and current approval status
- `/pi-comms:comms-approve <peer-id|name> [topic]` — approve and remember across restarts (default; `--remember` is accepted explicitly)
- `/pi-comms:comms-approve <peer-id|name> --session [topic]` — approve for this session only
