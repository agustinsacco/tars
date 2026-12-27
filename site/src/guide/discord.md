---
title: Discord
heading: Use TARS on Discord
description: Create a Discord bot, connect it to TARS, and use it as the same conversation.
group: Use
order: 8
---

Discord is optional. A direct message with your bot is the same conversation as the app: messages, tool calls, approvals and alerts appear on both, live.

## Create the bot

1. Open the [Discord Developer Portal](https://discord.com/developers/applications) and create an application.
2. Under **Bot**, turn on **Message Content Intent** and copy the token.
3. Under **OAuth2 → URL Generator**, choose `bot`, then the permissions View Channels, Send Messages, Read Message History and Attach Files. Open the link and add the bot to a server of your own.
4. In Discord, open **Settings → Advanced** and turn on **Developer Mode**. Right-click your name and choose **Copy User ID**.

`tars discord` prints these steps too.

## Connect it

```sh
tars stop
```

```sh
tars setup
```

Answer Yes to Discord, then paste the token and your user ID. The other answers keep their current values.

```sh
tars start
```

Send your bot a direct message.

<p class="result">It answers, and the same message appears in the app.</p>

## Good to know

- TARS answers only you. It ignores everybody else, and it ignores everyone until your user ID is set.
- In a server, mention the bot to ask it something. Other people can read that answer, so it has no memory, no history and no tools there.
- What you type or say in the app is copied to your direct messages, with the reply. That includes answers about your mail, calendar, health or money. Use a [private conversation](/talk/#talk-in-private) to keep one off Discord.
- The files you attach and your private conversations are never copied. A reply can quote a file, and that reply is copied.
- A reply with your saved home address stays in the app. Your own messages are copied as you wrote them.

## Commands

Send these as a normal message:

| Message              | What it does                                   |
| -------------------- | ---------------------------------------------- |
| `/stop`              | Stops the current request, wherever it started |
| `/stats` or `/quota` | Shows how much of the model's context you use  |
| `/reset` or `/clear` | Starts a new session. Your saved facts stay    |
| `/help`              | Lists these commands                           |

## If it doesn't answer

- Check `tars status` and `tars logs`.
- Check that **Message Content Intent** is on.
- Run `tars setup` again and compare the user ID.

To turn Discord off, run `tars setup` and answer No.
