---
layout: ../../layouts/DocLayout.astro
title: Supervisor
description: The long-running coordinator for channels, sessions, tools, and background services.
section: Architecture
---

The supervisor is the center of the Tars runtime. PM2 runs it as `tars-supervisor`, and the CLI
provides lifecycle and diagnostics around that process.

## Responsibilities

- start the optional companion gateway and route configured channels;
- serialize model work against the active session;
- show each turn's progress on every connected surface, not only the one that sent it;
- check each tool call against one [permission table](/capabilities/security);
- refresh system context after durable fact changes;
- coordinate model jobs separately from clock-driven reminders;
- coordinate the heartbeat, cron service, and optional dashboard;
- report long-running work without unlocking an operation that is still active.

## Concurrency

Your turns run one at a time against the shared session. Scheduled work has its own lane and session,
and waits for you before each model request. See the
[execution model](/capabilities/agents) for private sessions, interruption and background limits.

The heartbeat treats a run longer than ten minutes as diagnostically stale, but never clears its
lock while the run is still executing.

## Process modes

Production startup requires `TARS_SUPERVISOR_MODE=true`; `tars start` sets it through PM2. The
foreground terminal chat requires the daemon to be stopped. It does not run the gateway,
heartbeat, cron or dashboard. Use `tars chat --no-discord` to skip Discord too.
