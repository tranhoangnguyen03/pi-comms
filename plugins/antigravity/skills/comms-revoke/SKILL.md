---
name: comms-revoke
description: Human-only slash command to revoke an approved pi-comms peer contact in both directions.
---

# Revoke pi-comms Contact
<!-- pi-comms:comms-revoke -->

This command is intercepted locally by the `pi-comms` `PreInvocation` hook before reaching the model so contact revocation stays strictly under human control.

Usage:

- `/comms-revoke` — list currently approved peers
- `/comms-revoke <peer-id|name>` — revoke pair approval in both directions and end active asks
