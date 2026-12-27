---
title: Alerts
heading: Reminders, routines and alerts
description: Set reminders and scheduled tasks, give TARS a checklist to watch, and choose when it may disturb you.
group: Use
order: 7
---

TARS can speak first: when a reminder is due, when a routine finds something, or when its own checklist does.

## Set a reminder

```text
Remind me on Friday at 9 to water the plants.
```

![Calendar in a browser, with two reminders and two routines for today.](../assets/desktop-calendar.webp)

Open **Calendar** to see, change or pause it. Times use your machine's time zone, which Calendar shows. A reminder doesn't need a model, so it works even when your provider is down. It does need your machine to be on.

## Give it a routine

```text
Every weekday at 7:30, check my calendar and tell me only if something overlaps.
```

A routine runs your request with all of TARS's tools, including the shell. Read what it will do before you turn it on, because nobody is watching when it runs. In **Calendar**, choose **+**, then the kind **agent**, to write one yourself.

You decide what reaches you:

| Delivery          | You hear about it                          |
| ----------------- | ------------------------------------------ |
| `notify`          | every time it runs                         |
| `on-change`       | when it reports something new              |
| `action-required` | when you have to do something, or it fails |
| `on-failure`      | when it fails                              |
| `digest`          | once a day, together with others           |
| `silent`          | never; the result is kept                  |

A routine can also start with a small check script, so that the model runs only when something changed. If nothing did, you hear nothing. Ask TARS to add one.

## Let it watch a checklist

Pulse is a check that TARS does by itself. It reads `~/.tars/workspace/HEARTBEAT.md`, looks at each line with its tools, and stays quiet unless something needs you.

```md
- Tell me when the disk is more than 85 percent full.
- Check the backup folder. Tell me if the newest file is older than two days.
```

An empty file means no checks and no cost. By default Pulse works from 7:00 to 23:00, waits longer each time nothing changes, and stops after 60 checks a day. You can change this in [Reference](/reference/#settings).

## Answer an alert

![Chat on a phone. An alert says that the backup disk is 91% full, with two facts and what to do. The owner answers “Keep the last ten”, and TARS does it.](../assets/alert.webp)

An alert is the news in one line, up to three short facts and what to do. It arrives in Chat, in **Inbox** and, if you use it, on Discord. Answer it like any message:

```text
I paid it.
```

Later checks read your recent conversation, so TARS doesn't ask again about something you already did.

## Keep it quiet

Open **Settings → Automations**, turn on **Quiet mode** and choose **Save settings**. Alerts then wait from 22:00 to 7:00, while Inbox still collects them.

On Android, turn on reminders in the app to get them as phone notifications.

> TARS checks its schedule once a minute. Don't depend on it for anything that must not fail.
