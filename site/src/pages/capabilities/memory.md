---
layout: ../../layouts/DocLayout.astro
title: Persistent Memory
description: Keep selected facts and notes beyond the active conversation.
section: Capabilities
---

Tars separates active conversation history from durable memory.

## Companion Memory

In a personal conversation, use **“Remember that I prefer morning meetings.”** The host recognizes
that explicit format and saves a fact directly. Check the receipt and open **+ → Memory** to review,
correct or forget entries. A suggested change appears separately in **Inbox** for review. The
companion ledger lives in `data/memory-ledger.db`; relevant records may be sent to the chosen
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

Tars does not reliably remember every statement. Ask it to store a fact when persistence matters,
and periodically review or delete stale information. Do not store passwords, tokens, private keys,
or data that should not be sent to the configured model provider.
