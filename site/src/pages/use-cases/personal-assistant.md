---
layout: ../../layouts/DocLayout.astro
title: Personal Assistant
description: Try a reminder, correct a memory and understand what connected reads can tell you.
section: Operational Guides
---

Use [Talk](/getting-started/companion) in personal mode. These are example requests, not a live
session. Try text first, then [speech](/getting-started/voice).

## Set a reminder

“Remind me in ten minutes to pick up the prints.” Check the confirmation and the next run in
**Calendar**. For a repeat, use **Calendar → + → reminder**, choose the schedule and check the
preview and host time zone. Open the entry to edit or pause it. The host must run to deliver a
notice to **Inbox**; don't rely on a phone alarm or background push.

## Correct a preference

“Remember that I prefer morning meetings.” Open **+ → Memory** to check the saved wording, history
and source. Correct it there if the preference changes. In **Inbox**, inspect a proposed memory
before approving or declining it. A memory approval is about that entry, not permission to send a
message. TARS saves a fact at once only when you type a clear request such as “Remember that…”. Anything
you say by voice or mention in passing waits in Inbox. A private conversation skips memory and reminders.

## Ask about an account

This is optional. On the host, `tars connect setup google` and `tars connect setup microsoft`
show provider-specific instructions. Google uses a dedicated community `gws` profile; Microsoft
uses a personal account and your own client registration. Choose only the read permissions you
need. Verify interoperability with a test account before relying on it. See the
[connector guide](https://github.com/agustinsacco/tars/tree/main/src/connectors).

- **“What meetings are on my calendar?”** Calendar-related requests can include up to 20 connected
  events from a 30-day window starting today and up to 20 enabled local tasks. The Calendar screen
  itself shows local task runs, not a full external calendar or a sync editor.
- **“Check mail from sam@example.com.”** Use an exact sender address. This can pass recent Inbox
  subjects and times from ready mail accounts to your chosen model, limited to the last seven days.
  Type or dictate and review the address if speech recognition is uncertain.
- Reads are capped. An unavailable or incomplete source cannot establish that nobody replied. No
  message bodies, attachments, email sending, calendar writes or automatic follow-up watches.

`tars connect status` reports last known health. `tars connect check google` performs a live check;
substitute `microsoft` as appropriate. Disconnect locally using `tars connect disconnect google` or
`tars connect disconnect microsoft`. Remove provider consent and external credentials separately.

## Separate host features

[Skills](/capabilities/skills), [memory tools](/extensions/tars-memory),
[task tools](/extensions/tars-tasks) and your own extensions work from typed chat as they do on
Discord. The optional [dedicated browser](https://github.com/agustinsacco/tars/tree/main/src/browser) needs its
own isolated Linux account and explicit site grants. The companion can manage a session's lifecycle,
not view your desktop, perform agent browsing or remotely enter credentials.
