---
layout: ../../layouts/DocLayout.astro
title: Execution Model
description: How one host coordinates personal conversation, direct actions and background work.
section: Capabilities
---

Every surface uses one harness. It owns the tools, skills, permissions and order of work. Your turns
run one at a time in the owner lane. Scheduled work has its own lane and session, and lets you go
first before each model request. Queues are bounded.

A turn is visible everywhere while it runs. Start on Discord and the app shows the same thinking,
tool calls and partial text. Stop it from either one.

## Companion turns

The gateway records personal conversation receipts and serializes turns. Typed messages have the same
tools as Discord and the terminal. Live voice can look things up, and a spoken change waits for your
OK on screen. The private path starts fresh without workspace recall, history persistence or tools.

**End voice** stops media on the client. **Cancel work** requests cancellation of the active turn;
check its result before trying again. A host restart marks interrupted gateway turns failed instead
of automatically replaying them. A failure doesn't prove that nothing changed.

## Host and background work

Scheduled reminders don't need a model slot. Calendar agent jobs use the same tools outside the owner
history, but can't save memories or message you. The host also has a worker runtime. Worker results
aren't owner authorization, and a named `TARS_INSTANCE_ROLE` isn't a separate security boundary.

Run `tars doctor --capabilities` to see what each surface can do on your host.

Keep real separation in OS permissions and explicit policies. Review the
[security model](/capabilities/security) before enabling extensions or the lane relay.
