<p align="center">
  <img src="https://raw.githubusercontent.com/agustinsacco/tars/main/assets/logo.png" alt="Tars logo" width="220" />
</p>

<h1 align="center">Tars</h1>

<p align="center">
  <strong>A personal AI assistant that lives on your machine.</strong><br />
  Talk or type from your phone, browser or terminal. Keep your own model, memory and schedules.
</p>

<p align="center">
  <a href="https://www.npmjs.com/package/@saccolabs/tars"><img src="https://img.shields.io/npm/v/@saccolabs/tars?color=f97316&label=npm" alt="npm version" /></a>
  <a href="https://github.com/agustinsacco/tars/actions/workflows/validate.yml"><img src="https://github.com/agustinsacco/tars/actions/workflows/validate.yml/badge.svg" alt="CI status" /></a>
  <a href="https://github.com/agustinsacco/tars/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-MIT-f97316" alt="MIT license" /></a>
  <img src="https://img.shields.io/badge/node-%3E%3D22.19-3c873a" alt="Node.js 22.19 or newer" />
</p>

<p align="center">
  <a href="https://tars.saccolabs.com/">Documentation</a> ·
  <a href="https://tars.saccolabs.com/getting-started/installation/">Install</a> ·
  <a href="https://tars.saccolabs.com/capabilities/security/">Security model</a> ·
  <a href="https://github.com/agustinsacco/tars/blob/main/CHANGELOG.md">Changelog</a>
</p>

---

## Why Tars

One host runs your assistant, even when you close the app. PM2 supervises the Node.js service.
Its default home is `~/.tars/`. Optional speech inference runs in local processes. If you choose a
remote model provider, it still receives the text and context used to answer your question.

- **You approve your devices.** Pair on the host and revoke access there. Discord is optional.
- **Bring the model you already pay for.** Sign in with Claude Pro or Max, ChatGPT Plus or Pro, or
  GitHub Copilot through native OAuth. Use an API key for Anthropic, OpenAI, Google, OpenRouter, and
  every other provider in the pi model registry. Or point Tars at Ollama or any OpenAI-compatible
  endpoint.
- **Memory you can correct.** Inspect sources, edit a fact, review suggestions or forget an entry.
  Private turns skip personal recall and stay out of the shared transcript.
- **Background work you can audit.** Scheduled tasks are explicit, each with its own delivery
  policy. Autonomous wakes follow a checklist you write. An empty checklist costs zero API calls.
- **Extensible with plain files.** Add a `SKILL.md` for a repeatable workflow. Enable an MCP server
  with an explicit environment allowlist. Specialized tool schemas load on demand so they never bloat
  an unrelated turn.
- **Defensive defaults, documented limits.** Loopback-only dashboard, SSRF-safe fetching, redacted
  logs, secret-free backups, minimal subprocess environments. Tars is not a sandbox, and the docs say
  so plainly.

## Quick start

You need Node.js 22.19 or newer, npm 10.9 or newer and a model provider. For phone access, use a
private HTTPS origin that routes to the host over your private network. Do not expose the gateway
to the public internet. See [Companion setup and rollback](docs/companion.md).

```bash
npm install -g @saccolabs/tars
tars setup             # select a model, configure optional Discord and initialize the workspace
tars companion setup   # enter your private HTTPS origin and configure your proxy
tars companion migrate # inspect the memory preview before applying it
tars companion migrate --apply  # only while stopped
tars start             # launch the PM2-managed supervisor
tars companion pair    # approve each device on the host
```

Open the private address in your browser or pair the [Android app](apps/mobile/README.md).
For a terminal-only session, stop the daemon and run
`tars chat --no-discord`.

## What you get

### Channels

- **Phone and web.** Shared conversation, calendar, inbox, memory and settings. Tap to speak with
  the [local voice service](services/voice/README.md). Typing works without it.
- **Discord.** Owner-locked direct and guild messages, streaming replies, constrained attachments,
  and `/stop`, `/stats`, `/quota`, and `/reset` message commands.
- **Terminal.** A stateful chat TUI with token streaming that shares the same workspace and memory.
- **Voice relay.** A loopback JSON-lines channel so a realtime voice gateway can send turns to the
  same assistant. This legacy channel is independent of the companion's audio service.

### Models

- Every provider in the pi model registry, plus local and custom OpenAI-compatible endpoints.
- Guided sign-in from `tars setup` and `tars model`: OAuth for Anthropic, OpenAI Codex, and GitHub
  Copilot, API keys for everyone else, or import an existing login from the standalone `pi` CLI.
- Models are discovered from the signed-in account and a thinking level is chosen per model.
- Optional per-role models route background and summarizer work to something cheaper.

### Memory

- Type a lasting fact and Tars saves it, with an **Undo** under the reply. What it hears by voice,
  reads in a mail or works out itself becomes a suggestion that you review.
- Facts live in a scoped SQLite ledger. Corrections keep source and revision history.
- Preview legacy facts, workspace files and daily notes with `tars companion migrate`. Read the
  [migration guide](docs/companion.md) before applying the import.

### Autonomy

- **Scheduled tasks** on a cron expression or a timestamp, with six delivery policies: notify,
  on-failure, on-change, action-required, digest, and silent.
- **Pulse wakes** driven by `~/.tars/workspace/HEARTBEAT.md`. An empty checklist makes no API
  calls, unchanged results back off exponentially, quiet wakes stay silent, and daily budgets and
  quiet hours apply.
- **Alerts you can answer.** Every alert uses one short layout and joins the shared conversation, so
  “I paid it” makes sense on any surface. Scheduled work sees what you said since.
- **Initiative modes** from observe to safe-auto, limited to registered reversible repairs.
- A maintenance heartbeat handles cleanup and index sync while you are away.

### Tools

- Bundled MCP extensions for memory, tasks, and public web search and fetch.
- Your own MCP servers under `~/.tars/extensions/` with strict enablement, environment allowlists,
  and bounded timeouts.
- Skills under `~/.tars/skills/` for repeatable workflows.
- Common tools stay in context. Specialized schemas load through a compact discovery catalog.

### Operations

- `tars doctor` runs read-only health and security diagnostics. `tars doctor --capabilities` lists
  what each surface can do and reports a missing tool. `tars repair plan` lists registered
  safe repairs.
- `tars update` stages and preflights a release before installing it, then rolls back on failure.
- `tars export` and `tars import` produce secret-free, transactional backups.
- An optional local dashboard, disabled by default and bound to loopback.

## How it works

Every surface goes through one harness, so Tars has the same tools, memory and personality on your
phone, on Discord and in the terminal. A turn that starts on one shows up live on the others. Your
messages run one at a time, and scheduled work runs in its own lane and lets you go first.

```text
Phone / browser / Discord / terminal / relay
              │
              ▼
           Harness ──► Tars engine (pi SDK) ──► model provider
              │                  │
              │                  └── MCP extensions, skills, memory
              ├── permissions and approvals
              ├── turn log (live sync between surfaces)
              ├── active session
              ├── cron service (explicit tasks)
              ├── pulse service (HEARTBEAT.md wakes)
              └── maintenance heartbeat
```

Everything it owns lives in one place:

```text
~/.tars/
├── config.json      non-secret settings
├── .env             secrets, owner-readable only
├── auth.json        provider sign-ins
├── system.md        your instructions
├── workspace/       SOUL, MEMORY, USER, HEARTBEAT
├── skills/          SKILL.md packages
├── extensions/      enabled MCP servers
├── chats/           conversation history
├── data/            sessions, tasks, notes, index
└── logs/            redacted operational logs
```

Configuration precedence is exported environment variables, then `~/.tars/.env`, then
`~/.tars/config.json`, then validated defaults. Intervals, context limits, and rate limits are
bounded when they load.

## Security in one paragraph

Tars runs with the permissions of its operating-system user. It is not a filesystem, shell, or
network sandbox, and model output is never treated as authorization. Run it as a dedicated
least-privilege account, review every skill and extension you enable, keep the dashboard on
loopback, and keep credentials out of prompts. Redaction reduces accidental leaks; it is not
data-loss prevention. Read the full
[security model](https://tars.saccolabs.com/capabilities/security/) before granting access to
anything sensitive.

## Scope

- One supervisor owns a home. Companion and optional Discord run in the daemon.
- Terminal chat runs in the foreground and holds an
  exclusive lease on the workspace, so stop the daemon first.
- Multiple instances work with isolated `TARS_HOME` values, but the convenience lifecycle commands
  are not fully instance-aware.
- Scheduling polls once a minute. Do not use it for real-time or safety-critical work.

## Common commands

| Command                            | Purpose                                                      |
| ---------------------------------- | ------------------------------------------------------------ |
| `tars setup`                       | Create or update the local configuration.                    |
| `tars start` / `tars stop`         | Start or stop the PM2 processes for this Tars home.          |
| `tars status` / `tars logs`        | Show process and session metrics, or follow the logs.        |
| `tars chat --no-discord`           | Foreground terminal chat without Discord or schedulers.      |
| `tars model`                       | Sign in to a provider and pick a model and thinking level.   |
| `tars auth login PROVIDER`         | Log in with OAuth or an API key.                             |
| `tars secret set KEY`              | Store a secret read from standard input.                     |
| `tars doctor` / `tars repair plan` | Read-only diagnostics and registered safe repairs.           |
| `tars extensions audit`            | Inspect custom MCP environment and working-directory policy. |
| `tars memory search QUERY`         | Search the local knowledge index.                            |
| `tars relay send` / `status`       | Let agent lanes message Tars for you (one JSON line out).    |
| `tars export` / `tars import FILE` | Back up or restore the workspace.                            |
| `tars update`                      | Stage, validate, install, and restart an available update.   |

Run `tars --help` for the full reference. Keep secret values out of shell history by piping them:

```bash
read -rs TARS_SECRET_VALUE
printf '%s' "$TARS_SECRET_VALUE" | tars secret set KEY
unset TARS_SECRET_VALUE
```

## Documentation

- [User documentation](https://tars.saccolabs.com/)
- [Architecture](https://github.com/agustinsacco/tars/blob/main/docs/ARCHITECTURE.md)
- [Development guide](https://github.com/agustinsacco/tars/blob/main/docs/DEVELOPMENT.md)
- [Operations guide](https://github.com/agustinsacco/tars/blob/main/docs/OPERATIONS.md)
- [Contributing](https://github.com/agustinsacco/tars/blob/main/CONTRIBUTING.md)

## Development

```bash
npm ci
npm run ci:extensions
npm run check
npm run build
npm run test:extensions
```

Releases and npm publishing are managed by Release Please. Do not edit the package version by hand.
See [CONTRIBUTING.md](https://github.com/agustinsacco/tars/blob/main/CONTRIBUTING.md) before
submitting a change.

## License

[MIT](https://github.com/agustinsacco/tars/blob/main/LICENSE) © Agustin Sacco
