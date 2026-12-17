---
name: comms-disconnect
description: Human-only slash command to deliberately disconnect Antigravity from pi-comms and disable auto-connect.
---

# Disconnect from pi-comms
<!-- pi-comms:comms-disconnect -->

Intercepted locally in `PreInvocation` before reaching the model (0 LLM calls).

Disables `pi-comms` auto-connect across Antigravity chats and disconnects the current conversation until you run `/pi-comms:comms-connect` again.
