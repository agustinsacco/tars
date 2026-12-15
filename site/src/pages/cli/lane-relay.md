---
layout: ../../layouts/DocLayout.astro
title: Lane Relay
description: Let agent lanes on your paired machines message Tars on your behalf.
section: CLI
---

The lane relay lets an agent (a Phosphor lane on any of your paired machines) hand Tars a task or a
note **for you**, check what Tars is doing, and read its replies. Messages are sent by you through an
agent, never as you. Each one runs in your main conversation with Tars' full tools, only when Tars
is idle and you have been quiet in Discord for a minute, and every message and reply is mirrored to
your Discord.

Agents reach it with `phosphor machine exec --host <tars-host> -- tars relay …`. The relay has no
network listener and no key: the supervisor serves an owner-only Unix socket at
`~/.tars/run/relay/relay.sock` and keeps a durable journal in `~/.tars/data/relay/state.sqlite`.

## Enable or disable

The relay is on by default when the supervisor runs under PM2 (`tars start`) and Discord is
configured, so the owner sees every relay turn. Without Discord it starts only when
`channels.laneRelay.enabled` is `true`. `tars chat` never
starts it. Settings live only in `config.json`; environment variables are ignored.

```json
{
    "channels": {
        "laneRelay": {
            "enabled": true,
            "ownerQuietSec": 60,
            "exposeConversation": true
        }
    }
}
```

| Key                  | Default | Purpose                                                          |
| -------------------- | ------- | ---------------------------------------------------------------- |
| `enabled`            | `true`  | `false` creates no socket, no database and no dispatcher         |
| `ownerQuietSec`      | `60`    | Seconds of owner silence in Discord before a relay turn runs     |
| `exposeConversation` | `true`  | `false` hides the main conversation from `history` and `context` |

An invalid block disables the relay with a warning. Restart Tars after a change.

## Commands

Every command prints exactly one JSON line of at most 5,500 bytes, with `&`, `<` and `>` escaped
as `\u0026`, `\u003c` and `\u003e`. Errors are JSON too: `{"ok":false,"code":…,"error":…}`.

```bash
tars relay hello
tars relay send --from-host HOST --lane LANEREF [--session ID] [--agent LABEL] [--lineage N] \
  [--unattended] [--kind task|note] [--thread ID] [--message-id UUID] [--hops N] [--via A,B] \
  --text 'up to 400 bytes'
tars relay status [--thread ID | --message-id ID | --lane LANEREF] [--before SEQ] [--limit N]
tars relay replies --thread ID [--since SEQ] [--limit N]
tars relay wait --thread ID [--since SEQ] [--timeout SEC]
tars relay context [--thread ID] [--lane LANEREF] [--from-host HOST]
tars relay history [--before CURSOR] [--limit N] [--tools]
tars relay cancel --message-id ID
```

- Text longer than 400 bytes goes in environment chunks `TARS_RELAY_TEXT_01` to
  `TARS_RELAY_TEXT_14`, at most 500 bytes each and 7,000 bytes in total, joined in order. Gaps, a
  split character (U+FFFD), empty text, or `--text` combined with chunks are rejected. Standard
  input is never read.
- `--message-id` is the idempotency key: a retry with the same id and text returns the original.
- `wait` defaults to 18 seconds and allows up to 1,700. Paged commands accept `--max-bytes`.

| Exit | Meaning                                                               |
| ---- | --------------------------------------------------------------------- |
| 0    | Success                                                               |
| 1    | Internal error or request timeout                                     |
| 2    | Bad usage                                                             |
| 3    | Relay disabled in `config.json`                                       |
| 4    | Tars not running, socket missing, or socket not owned by this user    |
| 5    | Refused: rate, queue, hop, lineage or loop limit, conflict, not found |
| 6    | `wait` timed out; the data is still printed                           |

## Security model

- **Who can send:** any process running as the Tars user, which in practice means any agent on a
  machine paired with Phosphor. The socket is `0600` in a `0700` directory; `tars relay` refuses
  to run as root and refuses a socket or directory that is a symlink or owned by another user.
- **Provenance is asserted, not verified.** Host, lane and agent come from the caller. Tars stores
  them as a separate origin record and code writes the header Tars sees; message text cannot forge
  it.
- **Full authority by design.** A relay task can do anything Tars can do with your accounts. The
  limits are visibility (Discord mirror of every message and reply), an audit row for every
  operation without message text, a queue of 8 messages (3 per host), 20 messages per host and 40
  in total per hour, and your priority over relay turns.
- **Loops:** the server rejects 3 or more hops, a `via` chain that already contains the sender, and
  Phosphor lineage 2 or more. Tars has no tool that messages a lane.
- **Restarts:** a message that was running when Tars stopped is marked `interrupted` and is never
  rerun, because it may already have sent mail.

Agents should follow the `tars-relay` Phosphor skill (`docs/skills/tars-relay/SKILL.md` in the
repository). Never let an agent run `tars start`, `tars stop` or `tars restart` to fix a relay error.
