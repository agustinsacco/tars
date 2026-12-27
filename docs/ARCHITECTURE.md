# Tars architecture

Tars is a bare-metal Node.js application. PM2 manages the long-running supervisor; the CLI is the
operator interface around setup, lifecycle, logs, secrets, backup, and maintenance commands.

## Runtime model

```mermaid
flowchart LR
    User["Owner"] --> Discord["Discord channel"]
    User --> TUI["Terminal chat"]
    User --> App["Web and Android app"]
    User --> Live["Live voice"]
    Agent["Agents on the owner's hosts"] --> Relay["Lane relay"]
    Discord --> Harness["Harness"]
    TUI --> Harness
    App --> Harness
    Live --> Harness
    Relay --> Harness
    Harness --> Log["Turn log"]
    Log --> Discord
    Log --> App
    Harness --> Supervisor["Supervisor"]
    Supervisor --> Engine["Tars engine"]
    Engine --> Provider["Cloud or compatible local model"]
    Engine --> Bridge["MCP bridge"]
    Bridge --> Extensions["Enabled extension subprocesses"]
    Supervisor --> Session["Active session"]
    Cron["60-second cron poller"] --> Supervisor
    Heartbeat["Maintenance heartbeat"] --> Session
    Heartbeat --> Memory["Knowledge sync and cleanup"]
```

There is one assistant and one active-session history, shared by every surface.

## The harness and the surfaces

`src/harness/` owns what Tars can do: the Pi SDK, tools, skills, permissions, approvals, order and
progress. Nothing outside it imports the SDK, and ESLint enforces that. A **surface** (Discord, the
app, Live voice, the relay, the terminal) turns its own input into a `TurnRequest` and shows what the
harness reports. A request has no field for tools, prompts or limits, so a surface can't give Tars
more or less ability.

**Permissions.** Every turn sees the same prompt and the same tool list. The host sets an authority
from how the turn arrived, never from a client field, a transcript or model output. One table in
`src/harness/policy.ts` then decides at each call:

| Turn                               | Look up | Files, tasks | Memory   | Other services | Shell | Notify |
| ---------------------------------- | ------- | ------------ | -------- | -------------- | ----- | ------ |
| Discord, app Chat, terminal, relay | runs    | runs         | runs     | runs           | runs  | runs   |
| Live voice                         | runs    | asks         | suggests | asks           | no    | no     |
| Scheduled tasks, Pulse             | runs    | runs         | no       | runs           | runs  | no     |
| Private chat, Discord servers      | no      | no           | no       | no             | no    | no     |

"Asks" holds the exact call for ten minutes. The owner approves or declines it in the app or on
Discord, and the first answer wins. A tool that nobody has reviewed counts as a change to another service.
A change too long to show in full can't be approved: Tars asks for it in Chat instead. By voice, files
that can hold a login stay closed. Memory saves at once only what the owner's own typed message says
or asks to keep, never a relay or voice message (`src/memory/grounding.ts`). After the reply, one short
request without tools or history lists the lasting facts in that message
(`src/harness/memory-review.ts`), so saving does not depend on the main model calling a tool. A new
owner turn goes first. The owner sees each save with Undo. Anything else becomes a suggestion in Inbox. `tars doctor --capabilities` prints this table with the real tools, extensions
and skills of an installation, and fails if something is missing.

**Sync.** Shared turns are written to one in-memory turn log: text, thinking, every tool call,
partial reply, approvals and the result. The Discord mirror and the app read the same log, so a turn
that starts on one surface is visible on the others while it runs. Private turns never enter it.
Reasoning text, raw arguments and personal results don't either.

**Alerts.** Pulse, tasks, workers and the initiative service write a notice to the attention outbox.
`src/attention/alert.ts` gives each one the same layout. The scheduler sends it through
`Harness.announce()`, which keeps a place in the shared conversation, sends the message, and then
records it as a labelled host note and a reply. An answer from the owner always comes after it. When
sending fails, nothing is recorded. Background work gets the end of the shared conversation as data.

**Cache.** Facts that change (time, origin, recalled memories) go after the owner's words in the same
message. The system prompt and tool list stay the same across surfaces, so the model server can reuse
its cached prefix.

## Components

### CLI and PM2

`src/cli/` implements the `tars` command. `tars start` launches the compiled supervisor through PM2
with `TARS_SUPERVISOR_MODE=true`. The guard prevents an accidental direct production launch. Local
development uses `npm run dev`.

New supervisor and dashboard processes carry `TARS_MANAGED_PROCESS=true` and an explicit
`TARS_PROCESS_KIND`. Lifecycle discovery requires that identity and a canonical `TARS_HOME`; only
narrow executable/cwd/name signatures recognize processes created by older Tars releases. An
unrelated PM2 application that merely inherits `TARS_HOME` is never lifecycle-managed as Tars.

The default PM2 process is `tars-supervisor`. A custom `--name` can start another process, but not all
convenience commands are fully instance-aware. Multi-instance operators must isolate `TARS_HOME` and
manage named processes directly.

### Channels

`src/channels/` contains Discord and terminal adapters. The channel manager normalizes inbound
messages and routes streaming output back to the source. `discord/turn-mirror.ts` follows the turn
log: one activity message per turn lists every tool call and is edited in place, and turns from the
app or voice are quoted with their reply.

Discord messages are accepted only from the preconfigured owner ID. With no owner ID, every inbound
Discord message is ignored; direct and guild messages never establish or replace trust. An explicit
`channels.discord.enabled: false` takes precedence over a configured token. Attachments are copied
into local temporary storage only after source URL, filename, declared and streamed size, download
time, and destination checks.

`tars chat --no-discord` runs a foreground terminal session without connecting Discord or
starting daemon-only heartbeat, cron, and dashboard services. It must be started after `tars stop`.
Startup serialization and a cross-process home lease enforce single ownership; the lease remains
held until TUI or signal shutdown. Home-mutating CLI operations refuse the live lease, and a lease
whose owner process predates the current boot or no longer exists is recovered automatically.

### Supervisor

`src/harness/supervisor.ts` has two lanes. The owner lane runs one turn at a time against the active
session. The background lane runs scheduled work in its own session with the same tools, and lets the
owner go first before each model request. A task in `notify` mode sends its result to the owner;
`silent` records execution without a notification.

### Engine and sessions

`src/harness/tars-engine.ts` adapts the Pi Agent SDK event stream, tools, usage, and history to
Tars. `SessionManager` persists active-session metadata and coordinates token-aware compression.
Compression is explicit-session, atomic, and leaves the original history intact if summary
generation fails.

Conversation history lives under `~/.tars/chats/`; session metadata lives in
`~/.tars/data/session.json`. Idle cleanup targets chat history, not the active-session metadata.

### Heartbeat and cron

These are separate services:

- The heartbeat runs on the configured interval and performs maintenance: stale-lock checks,
  attachment cleanup, idle handling, and at-most-hourly memory synchronization. It never releases a
  lock whose work is still running.
- The cron service polls every 60 seconds and runs only explicit one-time or cron-scheduled tasks.
  It does not invent work. A task interrupted by a restart keeps its next run and isn't replayed.

### MCP bridge

`src/harness/mcp-bridge.ts` discovers manifests under `~/.tars/extensions/` and maps MCP schemas
to agent tools. `extension-enablement.json` is a strict allowlist: a missing or invalid file disables
all extensions. Bootstrap adds missing entries for bundled extensions while preserving explicit
disablement; custom directories are never silently authorized.

Each manifest server may specify `cwd`, `envAllowlist`, `startupTimeoutMs`, and `toolTimeoutMs`.
Subprocesses receive a minimal runtime environment, explicitly allowlisted host variables, and
manifest-defined values. Tool names remain raw when unique; collisions receive deterministic
extension namespaces.

The CLI exposes the same trust-boundary checks through `tars extensions audit` and the transactional
`tars extensions migrate` workflow. Migration suggestions come from a bounded static scan for
`process.env` references; the operator remains responsible for the final allowlist. `tars restart`
runs this review before restarting, while non-interactive restarts fail closed when a decision is
required.

Updates stage the target package before installation and run its versioned, structured preflight in
a separate Node process with a minimal environment and JSON-only output. This lets a new release
report configuration blockers that the currently installed release did not know about without
exposing exported credentials to preflight. A blocked preflight leaves both the global package and
Tars workspace unchanged.

Extensions are trusted local code and are not sandboxed.

## Configuration and state

Runtime state is rooted at `TARS_HOME`, which defaults to `~/.tars/`:

```text
~/.tars/
├── config.json
├── .env
├── settings.json
├── system.md
├── skills/
├── extensions/
│   └── extension-enablement.json
├── chats/
├── tmp/
├── logs/
└── data/
    ├── tasks.json
    ├── session.json
    ├── knowledge.db
    └── memory/
        ├── facts.json
        └── notes/
```

Precedence is exported environment, `~/.tars/.env`, `config.json`, then defaults. Exported values
are not overwritten when the secrets file loads. External configuration is schema-validated and
numeric settings are bounded.

Durable task writes use cross-process locking and atomic replacement. Backup imports and package
refreshes stage and validate their inputs, then use an atomic swap with rollback.

## Trust boundaries

- Tars has the authority of its OS user; it is not a command or filesystem sandbox.
- The permission table limits what a turn may start. It is not a sandbox: an owner turn, a relay
  message or a scheduled task can run any shell command.
- App and voice messages, replies and file names are copied to Discord when that channel is on.
  That includes answers about mail, calendar, health and money. Private turns, file contents, and
  replies with the saved home address are not copied.
- Model-provider traffic leaves the host unless a local endpoint is configured.
- MCP extensions and skills are trusted operator-installed code and instructions.
- Log/event redaction limits common secret exposure, but is not comprehensive DLP.
- Public web fetches reject non-HTTP schemes and private or loopback destinations and enforce
  redirect, response-size, and time limits.
- The optional dashboard is disabled by default, binds to loopback, and requires a non-default
  password of at least 16 characters. Its file endpoints use containment and credential-file checks.

See the [security documentation](../site/src/guide/privacy.md) for operational
guidance and explicit limitations.
