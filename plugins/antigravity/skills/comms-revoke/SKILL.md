---
name: comms-revoke
description: Human-only slash command to revoke an approved pi-comms peer contact in both directions.
---

# Revoke pi-comms Contact
<!-- pi-comms:comms-revoke -->

This command is intercepted locally by the `pi-comms` `PreInvocation` hook before reaching the model so contact revocation stays strictly under human control.

Notes:
- Run `/pi-comms:comms-connect` first (or launch with `pi-comms-agy`).
- Revocation blocks both directions immediately and ends any active `comms_ask` waits.
- Works even when the target peer is **offline** (by exact UUID, or by unique known name); wrap names containing spaces in quotes or use the UUID listed by `/pi-comms:comms-revoke`.

Usage:

- `/pi-comms:comms-revoke` — list currently approved peers
- `/pi-comms:comms-revoke <peer-id|name>` — revoke pair approval in both directions and end active asks
