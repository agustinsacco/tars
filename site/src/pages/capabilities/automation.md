---
layout: ../../layouts/DocLayout.astro
title: Scheduled Tasks
description: Use Calendar for reminders and tool-free scheduled prompts.
section: Capabilities
---

## Companion Calendar

In a personal conversation, try **“Remind me in ten minutes to pick up the prints.”** Use a single
future time and a short title. Check the saved time. For repeats, open **Calendar → +**, choose
**reminder**, then select daily, weekdays, weekly or a custom cron schedule. Review the host zone,
not just your phone clock. Open an entry to edit, pause or resume it.

Reminders use `notify` and run without a language model. Calendar **agent** tasks instead run a
tool-free prompt with a delivery policy. They cannot perform live checks or call external tools.
The Calendar view shows local next runs, not every future recurrence or external account event.

## Host task tools

The `tars-tasks` extension exposes one consolidated tool, `manage_tasks`. Its actions are `create`,
`list`, `delete`, `toggle`, and `modify`.

### Create a task

A task needs a title, prompt, and either a five-field cron expression or an ISO date/time. For
example:

```text
Create a notify task named "weekly report" with schedule "0 9 * * 1" and prompt
"Summarize the build failures recorded in the approved report directory."
```

The task store persists to `~/.tars/data/tasks.json` using cross-process locking and atomic writes.

## Execution

The cron service polls every 60 seconds. Reminders do not wait for a model slot. A busy supervisor can
defer scheduled model work. A successful one-time task is disabled; a recurring task
computes its next run.

Task creation requires an explicit mode. Modes control result delivery:

- `notify` records the result in Inbox;
- `on-failure` sends only execution failures;
- `on-change` sends when the normalized result changes;
- `action-required` sends warnings that require owner attention;
- `digest` batches routine results for daily delivery;
- `silent` records execution without sending the result.

Inbox is local. If Discord is enabled and primary, eligible notices can also go to the owner by DM.
Quiet hours can delay external delivery without hiding a local reminder. Inbox approval records a
review decision; it is not a general command to send email or run an external operation.

## Limits

The initiative service can propose work from explicit objectives and runtime findings, but it does
not silently create cron tasks or infer authority for consequential actions. Tars is not a durable
distributed job queue and does not guarantee second-level scheduling.

Use narrow prompts, avoid embedded secrets, and keep destructive automation behind deterministic
confirmation or an external policy boundary.
