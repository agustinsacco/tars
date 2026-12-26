---
layout: ../../layouts/DocLayout.astro
title: Scheduled Tasks
description: Use Calendar for reminders and scheduled agent work.
section: Capabilities
---

## Companion Calendar

In a personal conversation, try **“Remind me in ten minutes to pick up the prints.”** Use a single
future time and a short title. Check the saved time. For repeats, open **Calendar → +**, choose
**reminder**, then select daily, weekdays, weekly or a custom cron schedule. Review the host zone,
not just your phone clock. Open an entry to edit, pause or resume it.

Reminders use `notify` and run without a language model. Calendar **agent** tasks run a prompt with
your tools, skills, extensions and memory, including the shell. They can't save memories or message
you directly: the delivery policy decides what reaches you. A result without a clear outcome is
delivered as a warning, not dropped.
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

The cron service polls every 60 seconds. Reminders do not wait for a model slot. Agent tasks run in
their own background lane and let you go first between model requests. A successful one-time task is
disabled; a recurring task computes its next run. A recurring task that a restart interrupts keeps its
schedule and is not replayed.

A task can have a check script. It runs first, and the prompt runs only when the script's output
changed since the last successful run. Ask Tars to add, change or remove one.

Task creation requires an explicit mode. Modes control result delivery:

- `notify` records the result in Inbox;
- `on-failure` sends execution failures and results without a clear outcome;
- `on-change` sends when the normalized result changes;
- `action-required` sends warnings that require owner attention;
- `digest` batches routine results for daily delivery;
- `silent` records execution without sending the result.

## Alerts

Every alert has one layout: the news in bold, up to three short lines and what to do next. Tars uses
the tone and reply length from your profile. A longer report stays in Inbox.

An alert is also a message in your shared conversation, marked **Alert** in the app. Answer it like
any other message: “I paid it” works. Scheduled tasks and Pulse see the last three days of that
conversation as data, so they don't chase what you already did.

Pulse has to look before it reports. If the model answers without using a tool, Tars asks it once more
and never keeps “all fine” as a note for the next check.

If Discord is enabled and primary, alerts also go to your DM.
Quiet hours can delay external delivery without hiding a local reminder. Inbox approval records a
review decision; it is not a general command to send email or run an external operation.

## Limits

The initiative service can propose work from explicit objectives and runtime findings, but it does
not silently create cron tasks or infer authority for consequential actions. Tars is not a durable
distributed job queue and does not guarantee second-level scheduling.

Use narrow prompts, avoid embedded secrets, and keep destructive automation behind deterministic
confirmation or an external policy boundary.
