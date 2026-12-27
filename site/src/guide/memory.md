---
title: Memory
heading: What TARS remembers
description: What TARS saves, how to undo it, and how to correct or forget a fact.
group: Use
order: 6
---

Type something that lasts, such as “I prefer morning meetings”. TARS answers first, then reads your message again and saves the fact. A **Saved** note appears under the reply, with **Undo**.

![Chat on a phone. Under a reply, a Saved note says: Moved to Rome. Before: Lives in Paris. Next to it is Undo.](../assets/memory.webp)

When a fact changes, the note also shows what it replaced. **Undo** brings the old one back.

## What it saves, and what waits for you

Only what you type is saved at once. These become suggestions in **Inbox**, and you decide:

- what you say by voice, because it can be misheard;
- what another agent sends;
- what TARS reads in a mail, a page or a file;
- what TARS works out itself.

TARS can miss something. If a fact matters, look for the note, or ask:

```text
Remember that my passport expires in March.
```

## Look, correct, forget

Open **+**, then **Memory**. You can search, see where each fact came from, correct it or forget it. Or ask:

```text
Forget my old address.
```

The facts you confirmed are part of every conversation. Older facts and notes are looked up when a message is about them. `tars doctor --capabilities` shows how many of each there are.

## What it never keeps

- **Passwords, PINs and keys.** A message that names one is never read for facts. It does stay in your chat history, so don't send one.
- **Anything from a private conversation.**

Forgetting a fact doesn't delete your chat history, your backups or what your model provider has already received.

## Memories from an older TARS

A new installation remembers from the first start. If your TARS is from before version 1.54, it may hold memories in the old form. `tars companion setup` tells you. Make a copy of your TARS folder, then look at the import first. It prints only counts:

```sh
tars stop
```

```sh
tars companion migrate
```

```sh
tars companion migrate --apply
```

Your old files stay as they are.
