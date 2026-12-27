---
title: Talk
heading: One conversation everywhere
description: How TARS keeps one conversation across the app, voice, Discord and the terminal, and how approvals and private chat work.
group: Use
order: 5
---

Your phone, your browser, your voice, Discord and the terminal all show the same conversation. Start on one and finish on another. While TARS works, every screen shows the same tool calls and the same reply.

## Ask for things

TARS can use the shell and files on its machine, the web, your calendar and mail headers, its own schedule, and the [skills and extensions](/extend/) you add. A few things to try:

```text
How much free space is left on this machine?
```

```text
Every weekday at 8, tell me what's on my calendar.
```

```text
Read this PDF and list what I have to sign.
```

Tap a tool call to see what it did. **Cancel work** stops the current request on every screen. It can't undo a step that has already finished.

## Approve a change

![Chat on a phone. “Move my morning reminder to nine” was said by voice. A card shows the exact change, with Decline and Approve.](../assets/approval.webp)

What you type runs. What you say by voice is only looked up: a change shows a card with the action, and hides secrets in it. **Approve** or **Decline** it in the app or on Discord within ten minutes. An action that is too long for Discord can only be approved in the app. The first answer counts, and the action runs once.

## Attach files

Attach up to four photos, documents or text files. Your phone prepares them, and your model reads them. TARS keeps the file names and the answer, not the files.

> Text inside a file can try to give TARS instructions. Attach only what you trust.

## Talk in private

Open **+**, then **Privacy & context**, and turn on **Private conversation**. A private conversation has no memory and no tools, isn't saved in your history and never appears on Discord. Your model provider still receives what you type.

## Change how it talks

**Settings → Assistant** sets its name, its humor and how much it says. You can also just ask:

```text
Keep your answers shorter, and set your humor to 60 percent.
```

## Use the terminal

```sh
tars chat --no-discord
```

It opens the same conversation in your terminal. Stop TARS first with `tars stop`: only one of them can run at a time.
