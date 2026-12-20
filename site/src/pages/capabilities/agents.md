---
layout: ../../layouts/DocLayout.astro
title: Execution Model
description: How one host coordinates personal conversation, direct actions and background work.
section: Capabilities
---

The supervisor has one active model slot with separate owner and background queues. Pending owner
turns take priority. An arriving owner can interrupt eligible background work before a tool starts,
but not every running operation is interruptible. Queues are bounded.

## Companion turns

The gateway records personal conversation receipts and serializes turns. The host handles supported
reminder and memory commands directly. Ordinary companion model requests can include selected
memory and [connected reads](/use-cases/personal-assistant), but do not expose general model tools.
The private path starts fresh without workspace recall, history persistence or tools.

**End voice** stops media on the client. **Cancel work** requests cancellation of the active turn;
check its result before trying again. A host restart marks interrupted gateway turns failed instead
of automatically replaying them. A failure doesn't prove that nothing changed.

## Host and background work

Discord and terminal channels can use the configured host tools. Scheduled reminders don't need a
model slot. Calendar agent jobs use tool-free analysis outside the owner history; other host jobs
can have different restrictions. The host also has a worker runtime. Worker results aren't owner
authorization, and a named `TARS_INSTANCE_ROLE` isn't a separate security boundary.

Keep real separation in OS permissions and explicit policies. Review the
[security model](/capabilities/security) before enabling extensions or the lane relay.
