---
name: comms-trust
description: Human-only slash command to toggle pi-comms local trust default (local vs per-pair).
---

# Configure pi-comms Local Trust
<!-- pi-comms:comms-trust -->

Intercepted locally in `PreInvocation` before reaching the model (0 LLM calls).

Usage:
- `/pi-comms:comms-trust` — show current local trust mode
- `/pi-comms:comms-trust local` — allow all non-revoked local sessions on this broker automatically (deliberate `/pi-comms:comms-revoke` still hard-blocks)
- `/pi-comms:comms-trust pair` — require one-time permanent approval per pair (default)
