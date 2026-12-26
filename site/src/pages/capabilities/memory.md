---
layout: ../../layouts/DocLayout.astro
title: Persistent Memory
description: Keep selected facts and notes beyond the active conversation.
section: Capabilities
---

Tars separates active conversation history from durable memory.

## Companion Memory

Type something lasting in a personal conversation, such as **“I prefer morning meetings”**. Tars
saves it and shows **Saved** with **Undo** under the reply, in the app and on Discord. You don't have
to ask, but “Remember that…” works too. Tars reads your message after it answers, so the note can take
a few seconds. Open **+ → Memory** to review, correct or forget entries.

When something changes, such as “I work at Globex now”, the note also shows the entry it replaced. **Undo**
brings that back. When a
message doesn't say exactly which entry it corrects, TARS puts a suggestion in Inbox instead.

The host decides what counts as yours: your own typed message must have the words that would be saved.
These only make a suggestion in **Inbox**:

- what you say by voice, because it can be misheard;
- messages from another agent;
- text that Tars read in a mail, page or file;
- anything Tars worked out itself.

Your confirmed facts, and the `USER.md` and `MEMORY.md` you imported, are part of every personal
conversation. Older facts and notes are looked up when a message is about them.
`tars doctor --capabilities` prints both counts.

The companion ledger lives in `data/memory-ledger.db`; relevant records may be sent to the chosen
model. Corrections don't remove copies already in chat history, backups or provider systems.

Private turns skip recall and saving. See [privacy boundaries](/capabilities/security) and
[legacy memory import](/getting-started/migration). `tars memory sync` rebuilds the knowledge index;
it isn't a companion import or two-way synchronization.

## Active session

The current session persists under `~/.tars/chats/` with metadata in
`~/.tars/data/session.json`. Token-aware compression summarizes older context atomically. If summary
generation fails, Tars preserves the original history.

An idle period does not automatically create a new agent or archive every conversation. The
heartbeat can garbage-collect eligible old chat files according to retention limits.

## Host memory tools

The built-in memory extension exposes:

- `manage_facts` with `store`, `delete`, and `list` actions for intentional key/value facts;
- `manage_notes` with `add` and `search` actions for timestamped daily notes and retrieval.

Facts are stored under `~/.tars/data/memory/facts.json`; notes live beside them. `tars memory sync`
indexes facts, skills, and eligible chat history into the local knowledge database.

## Data discipline

Tars never keeps a password, PIN or key that it recognizes, and skips a message that names one. It can
also miss a statement. Look for the **Saved** note when a fact matters, or ask it to remember,
and periodically review or delete stale information. Do not store passwords, tokens, private keys,
or data that should not be sent to the configured model provider.
