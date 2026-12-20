---
layout: ../../layouts/DocLayout.astro
title: What is Tars?
description: One self-hosted assistant for your phone and browser, with optional local speech.
section: Get Started
---

Tars runs on a machine you control. Its Node.js supervisor serves the companion app, keeps the
calendar and memory on disk, and talks to your chosen model. You don't need a Tars account, Discord
bot, public gateway or separate dashboard to use the companion.

## A first conversation

Try **“Remind me in ten minutes to pick up the prints.”** In a personal conversation the host can
schedule this directly, without asking a language model. Check the time in **Calendar**, then look
in **Inbox** when it's due. This is a host reminder, not a phone alarm. Leave the host running.

Try **“Remember that I prefer morning meetings.”** Open **+ → Memory** to check the wording.
A later model answer can use relevant memories. Use **Private conversation** for a fresh turn
without recall, tools, or a shared transcript. The model provider's own retention still applies.

## Choose your interface

| Interface                                   | Best for                                                           | Requirements and limits                                                  |
| ------------------------------------------- | ------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| [Private web](/getting-started/companion)   | Talk, text, Calendar, Inbox and Memory                             | Paired browser tab; app and API served by your host                      |
| [Android preview](/getting-started/android) | Same companion with native pairing, device key storage and haptics | Foreground WebView, private network, test APK; not an offline assistant  |
| [Terminal](/cli/process)                    | Local foreground chat and recovery                                 | Stop the daemon before `tars chat --no-discord`; not an attached session |
| [Discord](/getting-started/discord)         | Optional owner messages and eligible DM notifications              | Separate bot and owner ID; Discord receives those messages               |

[Local voice](/getting-started/voice) works with the web and phone companion. The older loopback
voice relay accepts text from a separate client. It isn't a microphone service or an internet gateway.

## What you control

- Choose a [model provider](/cli/models) or a [local endpoint](/capabilities/local-inference).
  Local speech does not make cloud model requests private.
- Review [scheduled work](/capabilities/automation) and [memory](/capabilities/memory). A paired
  device has owner access, not a guest view.
- Extend the host with reviewed [skills](/capabilities/skills) and [MCP servers](/capabilities/extensions).
  The companion model does not have a general-purpose tool or shell interface.

Start with the [installation guide](/getting-started/installation). Already have a Tars home?
Read [migration and rollback](/getting-started/migration) before changing it.
