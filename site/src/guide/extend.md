---
title: Extend
heading: Teach TARS something new
description: Add a skill, connect an extension, change how TARS thinks, and let other agents send it work.
group: Know
order: 9
---

There are three ways to give TARS more to work with. Start with the first one that does the job.

- **A skill** explains how to do something with the tools TARS already has. It's a text file.
- **An extension** adds new tools, such as a service it can't reach today. It's a small program.
- **The lane relay** lets your other agents send TARS work.

## Add a skill

A skill is a folder with a `SKILL.md` file. This one makes a backup report:

```sh
mkdir -p ~/.tars/skills/backup-report
```

Save this as `~/.tars/skills/backup-report/SKILL.md`:

```md
---
name: backup-report
description: Reports the newest backup. Use it when asked about backups.
---

1. List the files in /srv/backups, newest first.
2. Say the name, age and size of the newest file.
3. If it's older than two days, say so first.
```

Then ask:

```text
How are my backups?
```

The description decides when TARS uses the skill, so say when to use it. Don't put passwords in a skill. You can also ask TARS to write the skill for you.

## Add an extension

An extension is a local [MCP](https://modelcontextprotocol.io) server. Put it in its own folder with a `tars-extension.json` file:

```json
{
    "name": "example",
    "version": "1.0.0",
    "mcpServers": {
        "main": {
            "command": "node",
            "args": ["${extensionPath}/server.js"],
            "envAllowlist": ["EXAMPLE_API_KEY"]
        }
    }
}
```

1. Copy the folder to `~/.tars/extensions/example/`.
2. Store its key. The command asks for it and hides what you type:

```sh
tars secret set EXAMPLE_API_KEY
```

3. Allow it in `~/.tars/extensions/extension-enablement.json`, next to the entries that are already there:

```json
{
    "example": {
        "enabled": true,
        "envAllowlist": ["EXAMPLE_API_KEY"]
    }
}
```

4. Check it and restart:

```sh
tars extensions audit
```

```sh
tars restart
```

```sh
tars doctor --capabilities
```

<p class="result">Your extension and its tools are in the list.</p>

An extension gets basic variables such as `PATH`, and only the others that you name. One that isn't allowed, or has no `envAllowlist`, stays off; `tars extensions migrate` helps you fix that.

> An extension is a program with the same rights as TARS. Read its code before you turn it on.

New extension tools count as changes until TARS knows that they only read. So by voice, each call asks you first.

## Change how it behaves

- `~/.tars/system.md` holds its instructions.
- `~/.tars/workspace/SOUL.md` holds its character.

TARS keeps your edits when it updates. These files guide the model. They can't add or remove a [permission](/privacy/).

## Let your agents message TARS

Coding agents on your machines, such as [Phosphor](https://phosphor.saccolabs.com) lanes, can give TARS a task or a note for you:

```sh
tars relay send --from-host studio --lane review --text "The nightly build failed twice."
```

TARS runs it in your conversation when you've been quiet for a minute, and Discord shows you both the message and the reply.

The relay is on when Discord is on. Only programs that run as your own user can reach it, and a message has your full authority. To turn it off, set `channels.laneRelay.enabled` to `false` in `config.json`. The [protocol](https://github.com/agustinsacco/tars/blob/main/docs/lane-relay.md) lists every command.
