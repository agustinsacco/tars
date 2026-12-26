---
layout: ../../layouts/DocLayout.astro
title: Migration and rollback
description: Add the companion to an existing Tars home without resetting it or starting a second scheduler.
section: Get Started
---

Adding a web or phone client and importing legacy memory are separate decisions. The companion
can run without importing old facts. Never run two supervisors against the same home or start a
second copy of live jobs for a rehearsal.

## Preserve the current installation

1. Record the current CLI version, package source, `TARS_HOME`, PM2 identity, provider, enabled
   channels and schedule time zone. Review active jobs and extensions. Keep the old package available.
2. Choose a maintenance window. Stop the supervisor with `tars stop`, exit foreground chat and stop
   separate services that write to this home. Protect a consistent, **encrypted offline snapshot**
   of the home including databases and secrets. Verify it can be restored in isolation without
   starting services or connecting accounts. Don't copy a running SQLite file by itself.
3. Optionally make a separate [portable export](/cli/portability). It is not a complete rollback
   snapshot: the companion gateway database (including pairings and shared history), listener,
   voice directory and machine-local connector state are excluded by the companion build.
4. [Install a companion-capable build](/getting-started/installation) as the same user. Don't reset
   the home. Check `tars doctor`, `tars extensions audit` and existing Discord settings. Review any
   proposed extension policy changes individually. Use `tars setup` only if configuration is needed.

## Preview legacy memory

Set the [private origin](/getting-started/companion) with `tars companion setup` before previewing. Keep the host stopped.

```bash
tars companion migrate
```

This is a counts-only dry run for `data/memory/facts.json`, `data/memory/notes/`,
`workspace/USER.md` and `workspace/MEMORY.md`. Identity, heartbeat instructions, chats and the
knowledge index are deferred, not rewritten into facts. Review `counts`, especially invalid, excluded and quarantined units. Stop on a
verification error or unexpected totals. `balanced` and `originalsUnchanged` verify accounting and
source integrity, not the accuracy of the facts.

## Apply only after review

If the preview makes sense and your backup is verified, run:

```bash
tars companion migrate --apply
```

The command repeats the preview, then imports into `data/memory-ledger.db` without changing the
source files. Keep the batch ID and report private. After cutover, repeated runs report `already`. Disabling the companion does not reactivate legacy memory. Imported values aren't owner confirmations; review conflicts in Inbox and corrections in
Memory. `USER.md` and `MEMORY.md` stay part of every personal conversation. Other facts and notes are looked
up when a message is about them. This is not a two-way sync, a history migration or a conversion of old schedules. Existing schedules
and their check scripts stay as they are.

## Resume and verify

[Set up private HTTPS and start the host](/getting-started/companion) once. Pair a browser, check
Memory, Inbox, Calendar and the displayed time zone, then try a harmless reminder. Check the actual
delivery and your existing channels. Only then add [Android](/getting-started/android) and
[voice](/getting-started/voice). Keep the backup until you've verified recovery and normal operation.

## Roll back

If the issue is just network access, remove the private proxy route, run `tars companion disable`
and restart. This preserves pairings and data; revoke unwanted devices separately.

For a full rollback, stop all writers, preserve the failed state separately and restore the matched
old package and verified snapshot offline. Don't merge database files. Restoring old trust state can
revive revoked devices; keep the route closed and review credentials and pairings before reconnecting.
Reconcile any work completed since the snapshot and check overdue schedules before starting one
supervisor. Restoring local files cannot retract messages or external actions.
