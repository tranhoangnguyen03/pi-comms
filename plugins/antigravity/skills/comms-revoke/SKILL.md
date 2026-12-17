---
name: comms-revoke
description: Human-only slash command to revoke an approved pi-comms peer contact in both directions.
---

# Revoke pi-comms Contact
<!-- pi-comms:comms-revoke -->

Handled locally by the `pi-comms` `PreInvocation` hook so contact revocation stays strictly under human control.

Notes:
- Revocation blocks both directions immediately and ends any active `comms_ask` waits.
- Works for both **online and offline** approved peers (the interactive picker includes offline approved peers, and typed args accept exact UUID or unique known name).

Usage:
- `/pi-comms:comms-revoke` — open an interactive multi-select `ask_question` picker of all approved peers (online and offline)
- `/pi-comms:comms-revoke --help` — print currently approved peers and usage instantly (0 LLM calls)
- `/pi-comms:comms-revoke <peer-id|name>[,peer2,...]` — revoke one or more peers in both directions (0 LLM calls)
- `/pi-comms:comms-revoke all` — revoke all approved peers permanently (0 LLM calls)
