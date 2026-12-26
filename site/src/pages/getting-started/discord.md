---
layout: ../../layouts/DocLayout.astro
title: Discord
description: Connect a Discord bot and configure a single preauthorized owner.
section: Get Started
---

Discord is optional and off by default on fresh companion installations. Tars responds to direct
messages and addressed guild messages, then streams the supervised model response back to the same channel.

A configured primary Discord channel can also receive owner DM notices. Messages leave the host,
and other guild members may see guild replies. Prefer DMs for personal context. Enabling Discord
can also enable the [lane relay](/cli/lane-relay) by default; review that setting first. Bot
ownership is not a companion pairing or terminal approval.

## One conversation with the app

Your DM and the [companion app](/getting-started/companion) are the same conversation, live in both
directions:

- A message you send on Discord appears in the app while Tars works on it, and the other way round.
  App and voice messages are quoted in your DM with their reply. Private turns are not.
- Each turn has one activity message. It lists every tool call and is edited in place, so nothing
  scrolls away. Very long turns say how many calls are only in the app.
- A change asked for by voice shows **Approve** and **Decline**. The first answer wins on any surface.
  A change too long for one Discord message must be approved in the app.
- A fact that Tars saves shows **Saved** with **Undo** under the reply.
- An alert is a message you can answer. Use Discord's **Reply** to point at an older one.
- Answers about your mail, calendar, health or money are copied like any other reply. Use a private
  turn in the app to keep one off Discord.
- A reply that contains your saved home address stays in the app.

A mention in a server gets an answer without your memory, history or tools, because others can read it.

## Bot setup

1. Create an application and bot in the Discord Developer Portal.
2. Enable the Message Content privileged intent.
3. Invite the bot with only the permissions it needs: view channels, read message history, send
   messages, and attach files if you use attachments.
4. Enable Developer Mode in Discord, copy your own user ID, then stop Tars and run `tars setup`.
   Provide both the bot token and that 17–20 digit owner ID. Start the supervisor again with
   `tars start`.

`tars discord` prints setup and invitation guidance; it does not open a browser automatically.

## Owner authorization

Preconfigure `channels.discord.ownerId` or the legacy `discordOwnerId`. The setup wizard writes both
fields for compatibility. Tars accepts Discord messages only when their author matches that owner.

If no owner ID is configured, every Discord message is ignored. Direct messages never establish or
replace the owner. Run `tars setup` again, or set `DISCORD_OWNER_ID` before restarting the process.
Use `tars discord` to check whether the local workspace currently has an owner ID configured.

Set `channels.discord.enabled` to `false` to keep the Discord channel off. An explicit false value
wins even when `DISCORD_TOKEN` is present.

## Message commands

Send these as messages to the bot:

- `/help` — show supported message commands;
- `/stop` — stop the current request, wherever it started;
- `/stats` — show active-session usage;
- `/quota` — show provider rate-limit information;
- `/reset` or `/clear` — immediately delete the active conversation and start a new session.

There is no `$ping` command.

## Attachments

Tars constrains the Discord CDN source, filename, declared and streamed size, download time, and
local destination before placing a file in its temporary area. Treat every attachment type and its
content as untrusted prompt input. Do not upload credentials, private keys, or data the configured
model provider should not receive.
