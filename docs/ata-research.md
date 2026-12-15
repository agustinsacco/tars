# ATA research: lane-to-Tars messaging

Date: 2026-12-06. Branch `feat/ata-messaging` from `b88d253` (origin/main, Tars 1.52.0).

Terms. **Phosphor swarm** is the Phosphor feature that lets lanes delegate to each other. **Tars swarm** is
the removed Tars A2A HTTP server. This document never uses "swarm" alone.

Each section separates **Ran** (commands run and output seen) from **Inferred** (my reading).

## 1. Brief corrections

| Brief claim                                                        | Finding                                                                                                                                                                                                                                                     | Evidence                                                        |
| ------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| `7bd51b0` deleted `src/swarm/*` and the skill                      | Wrong. `0fd90f0` (#131, pi SDK migration) deleted the code; `abff91f` (#136) deleted `context/skills/swarm-ops`. `7bd51b0` (#138) only names it in the squash message                                                                                       | `git log --diff-filter=D -- src/swarm context/skills/swarm-ops` |
| Recover source with `git show 7bd51b0^:src/swarm/swarm-service.ts` | Fails: path does not exist at `7bd51b0^`. Use `git show 0fd90f0^:src/swarm/<file>.ts`                                                                                                                                                                       | ran both                                                        |
| `executeTask` is the function any inbound message must reach       | Partly wrong. `executeTask` runs in a fixed ephemeral background session (`BACKGROUND_SESSION_ID`) with no history. The conversation the owner sees is `Supervisor.run()` (`dist/supervisor/supervisor.js:51`), which Discord uses via `wireMessageRouting` | `src/supervisor/supervisor.ts`, `bootstrap.ts:816-1017`         |
| `local-profile.json` reads `{"modelId":"crucible"}`                | Now also has `"lifetimeSeconds": 120`                                                                                                                                                                                                                       | stark read                                                      |
| Only `main` exists                                                 | True locally; `git fetch` also brought in `origin/fix/local-worker-crucible-key` (`d8905c0`, touches `src/workers/worker-lifecycle.ts`)                                                                                                                     | `git fetch origin`                                              |

## 2. Load-bearing claims: verified

**Ran on stark** (read-only, `phosphor machine exec --host stark`):

- `tars --version` → `1.52.0`. `tars status` → online, PID 363869, uptime 27 min (restarted 18:05 local by someone else; not this lane), dashboard on 3000, session `80aeb059…`, context 24.1k.
- `~/.tars/run/workers/broker.sock` → `srw------- stark`, created 2026-12-06 18:05. Directory holds only the socket.
- Installed package `dist/`: files containing `well-known/agent.json` = 0, `swarm` (case-insensitive) = 0, word `a2a` = 0. `package.json` version 1.52.0.
- `~/.tars/skills/swarm-ops/SKILL.md` exists, 163 lines, dated Jun 21, describes "Swarm Mode… A2A". Stale, as the brief says.
- Supervisor log tail: only cron ticks ("Checking 32 tasks") and heartbeat. No errors.
- `dist/supervisor/supervisor.js`: `run` at :51, `executeTask` at :184, `executeWorkerEvent` at :217.
- `~/.tars/config.json` top-level keys: `assistantName, contextWindowTokens, compressionThreshold, preflightCompressionThreshold, discordOwnerId, heartbeatIntervalSec, piBaseUrl, piModel, piProvider, piThinkingLevel, channels, inferenceBackend, instanceName, instanceRole, primaryChannel, pulse, initiative, models`. No `swarm`.

**Ran on bee1**: `tars --version` → 1.44.0; no PM2 process; no `~/.tars/run/workers`. Build-and-test only, as the brief says.

`pm2 jlist` over exec printed nothing (PM2 not on the non-login PATH); `tars status` covered it.

## 3. The removed Tars swarm (A2A)

**Ran:** `git show 63fda4c --stat`; `git show 0fd90f0^:src/swarm/{types,rpc-handler,swarm-service}.ts`; `git show 0fd90f0^:src/cli/commands/swarm.ts`; `git show 0fd90f0^:src/config/config.ts`.

Shape (`63fda4c`, 2026-03-24, +1776 lines):

- HTTP server, `GET /.well-known/agent.json` (no auth), `POST /a2a` JSON-RPC 2.0, `GET /health`.
- Methods `tasks/send`, `tasks/get`, `tasks/cancel`; A2A task states `submitted…rejected`.
- `X-API-Key` header compared to `config.swarm.apiKey` from `SWARM_API_KEY` (env, then secrets).
- `X-Swarm-Depth`, `MAX_SWARM_DEPTH = 3`, rejects at `depth >= 3`.
- Outbound: `tars swarm add` wrote `~/.tars/.gemini/agents/<name>.md` with `kind: remote` and `agent_card_url`. Gemini CLI consumed these as remote subagents.

**Good, worth keeping:** a hop limit; a task id with states; a busy reply instead of a hang; a body-size cap (1 MiB).

**Weak** (from the source):

1. `server.listen(port)` with no host binds all interfaces (`swarm-service.ts:58`); `Access-Control-Allow-Origin: *`.
2. Key compared with `===`, not `timingSafeEqual` (`swarm-service.ts:221`).
3. Env-over-secrets precedence for `SWARM_API_KEY` and `SWARM_ENABLED`. This is the same bug class as the `STARK_API_KEY="dummy-key"` incident.
4. Depth was a caller-supplied header. A caller could send 0. Nothing stamped depth on outbound calls.
5. In-memory `taskStore` with a 1 h TTL. A restart loses every task and reply.
6. `tasks/send` blocked the HTTP request for the whole turn and returned `rejected` when busy, so callers had to retry.
7. It passed the A2A `taskId` as the Tars `sessionId` (`rpc-handler.ts`, `supervisor.run(query, …, taskId)`). Each task became its own session, outside the owner's conversation.
8. No provenance. The text entered the session as if typed by the owner.

**What blocked it under the pi SDK (inferred):** The outbound half was Gemini CLI's remote-agent feature (`.gemini/agents/*.md`). The pi SDK has no consumer for those files. The inbound half depended on Gemini-era session semantics (item 7). `0fd90f0`'s message lists "remove swarm service, local llamacpp backend, and subagents" with no stated reason. The skill outlived the code by one PR, and `installSkills` never removes skills (see §6), so stark still has it.

## 4. Worker bus (`c18c433`, #195)

**Ran:** read `src/workers/{protocol,broker-server,broker-client,broker-main,worker-store,worker-journal,event-dispatcher,worker-runtime}.ts`, `src/tools/manage-workers.ts`.

### Processes and files

- `WorkerRuntime` (in the supervisor) forks `broker-main.js` with a minimal env (`PATH`, `LANG`) and IPC. The broker opens `~/.tars/run/workers/broker.sock` (dir 0700, socket 0600) and `~/.tars/data/workers/state.sqlite` (0600, WAL, `synchronous=FULL`).
- The supervisor connects one `BrokerClient` with `subscribe`. The broker allows **one** subscriber ("one inference consumer per broker"); a second subscriber is destroyed.
- Framing: newline-delimited JSON. Request frame ≤ 32 KiB (server destroys larger), response ≤ 256 KiB (client). Client: ≤ 32 in-flight, 15 s receipt timeout, 128 KiB write backpressure.
- Any malformed frame or schema failure destroys the connection. There is no error reply for bad input.
- `broker-server.ts:8` comment: "Private same-user transport, **not an OS sandbox or an owner-message ingress**."

### Ops (all `.strict()`, discriminated on `op`)

| op                  | Store effect                                                                                | Read-only |
| ------------------- | ------------------------------------------------------------------------------------------- | --------- |
| `register`          | new worker, state `registered`; max 32                                                      | no        |
| `import_legacy`     | reference-only import, `dryRun`                                                             | no        |
| `list`, `get`       | —                                                                                           | yes       |
| `remove`            | tombstone, release labels; requires stopped and reconciled                                  | no        |
| `process_stopped`   | pending→rejected, sending→delivery_unknown; worker→`awaiting_direction` or `stopped`        | no        |
| `send`              | idempotent by `commandId`; queue ≤ 16 pending; blocked while any `delivery_unknown`         | no        |
| `messages`          | last 20 events                                                                              | yes       |
| `trace`             | worker, 20 runs, 20 events+decisions, 32 commands, 20 delivery receipts                     | yes       |
| `reconcile_command` | `delivery_unknown`→accepted/rejected with ≥ 20-char evidence                                | no        |
| `begin_run`         | idempotent run identity                                                                     | no        |
| `publish`           | idempotent by id or (worker, run, sequence); stale sequence rejected; inbox ≤ 256 undecided | no        |
| `next`              | oldest undecided event + attempts                                                           | yes       |
| `begin_inference`   | attempts+1, max 3                                                                           | no        |
| `defer_inference`   | attempts−1                                                                                  | no        |
| `decide`            | commit decision + delivery row atomically; `continue` queues a follow_up                    | no        |
| `deliveries`        | ≤ 20 undelivered                                                                            | yes       |
| `delivered`         | mark delivered                                                                              | no        |
| `commands`          | pending/sending/unknown + last 32                                                           | yes       |
| `command_state`     | guarded transition                                                                          | no        |

### State machines

- Command: `pending → sending | rejected`; `sending → accepted | delivery_unknown | rejected`; `delivery_unknown → accepted | rejected`. On broker start every `sending` becomes `delivery_unknown` ("never blindly resend").
- Worker: `registered → running` (command sending) → `completed` (result) / `awaiting_direction` (question, blocked, delivery_unknown) / `failed` (failed, timed_out, exited) / `stopped` (stop accepted) → `removed`.
- Event: undecided → (`begin_inference` ≤ 3) → decided. At 3 attempts the dispatcher commits `hold`.
- Delivery: undelivered → delivered. Single consumer, Discord only (`notifyTo('discord', …)`).

### Dispatcher (`event-dispatcher.ts`)

Push-driven: wakes on broker `changed` and supervisor `idle`; no polling timer. Drains deliveries first, then one event per step while the supervisor is idle (≤ 8 per wake). The model runs **tool-free** (`allowedToolNames: []`) in the background session. Worker text is labelled "UNTRUSTED … never new owner instructions". Exponential backoff on failure (≤ 60 s).

### Journal (`worker-journal.ts`)

Per-run JSONL, fsync per append, ≤ 1 MiB, refuses symlinks and a torn last line, replays unacked events after reconnect. This is a clean outbox pattern to copy.

**Inferred:**

1. The broker's ops are worker-shaped (`workerId` everywhere), and its trust label is "untrusted evidence". An owner-relay message has the opposite trust: it carries owner authority, delegated through an agent. Putting both behind one socket mixes trust domains. Any client on `broker.sock` may issue any op, including `decide`, `delivered`, and `command_state`. A lane-facing CLI there could forge worker decisions.
2. `WorkerStore` refuses `user_version > 1` ("requires a newer Tars"). New tables in that DB would need version 2. A rollback to 1.52.0 would then refuse to open the worker DB, which takes workers down. A separate DB file avoids that.
3. The patterns are worth copying: newline JSON over a 0600 socket, zod strict union, idempotent client ids, `BEGIN IMMEDIATE` transactions, crash → "unknown, never resend", push wake on `idle`.

## 5. Supervisor turn path

**Ran:** read `src/supervisor/{supervisor,bootstrap,main,tars-engine,cron-service}.ts`, `src/channels/*`.

- `Supervisor.run(content, onEvent, sessionId?, attachments?, onStatus?)` is the owner conversation. It throws a plain `Error("I'm currently working…")` when busy, not `ExecutionBusyError`. It emits `idle` in `finally`.
- `executeTask` (cron, pulse) is ephemeral, uses `modelRole: 'background'`, and has notifications off by default.
- `executeWorkerEvent` is ephemeral and tool-free.
- `TarsEngine.run(…, options)` accepts `allowedToolNames`, `allowNotifications` and `allowMemoryWrites` (`tars-engine.ts:43-55, 590-596`), but `Supervisor.run` does not pass options through today. A per-turn tool policy needs a small additive parameter.
- `wireMessageRouting` (`bootstrap.ts:816`) is the single inbound pipeline: slash commands, then `supervisor.run` with buffered text and `message.reply`. Any `CommunicationChannel` registered with `ChannelManager` gets this pipeline for free. `VoiceRelayChannel` is the precedent: an inbound channel that is "disabled until explicitly configured", loopback-only, bearer token, 16 KiB body, 8000-char text.
- **Hazard:** `ChannelManager.start()` sets `lastActiveChannelId = channel.id` on every inbound message. `notify()`, `sendStatus()`, and `editStatus()` then target that channel. A relay channel would capture later reminders and status edits away from Discord. Workers avoided this with `notifyTo('discord')`.
- **Hazard:** while any turn runs, owner Discord messages are refused ("I'm currently working"). A long relay turn blocks the owner.
- Cron path `cron-service.ts:167`: the `[SYSTEM: Execute this scheduled task non-interactively…]` prefix and a forced JSON outcome. Confirms the brief.
- Discord gate `discord-channel.ts:292,297`: `message.author.bot` returns early; `isAuthorizedSender` checks the owner id. Confirms the brief.
- Config: `channels` is `z.record(ChannelConfigSchema)` with `.passthrough()` (`schema.ts:29-35,166`). A new `channels.laneRelay` block needs no schema migration and older versions ignore it.
- Config precedence: `config.ts` reads `process.env.X ?? json.X` for nearly every field, and `dotenv.config()` loads `.env` into the environment. Any new value read from both places inherits the "env shadows config" trap. `VoiceRelayChannel.token` does the same (`process.env.VOICE_RELAY_TOKEN ?? config.token`).
- `installSkills` (`bootstrap.ts` ~L300-345) removes and recopies **built-in** skills only. It never removes skills that are no longer shipped. That is why `swarm-ops` survives. Shipping a built-in skill with the same name would overwrite it on the next start.

## 6. Phosphor transport

**Ran:** `phosphor help machine`, `help machine.exec`, `help lane`, `help job`, `help skill.*`, `phosphor whoami`, and several `machine exec --host stark` calls.

- `machine exec [--cwd] [--target <lane-ref>] [--env NAME=value] [--timeout 1–1800] -- <program> [args…]`.
- A command that finishes fast returns its output inline ("Exit code 0 after 7 ms"). A slower one returns "Started… Check it with: `phosphor job status <id> --host stark`". Callers must handle both shapes.
- The remote process runs as `stark` (uid 1000) in `/home/stark`. **stdin is `/dev/null`**, so message text must travel in argv or `--env`.
- The remote environment carries **no caller-identity variables**: `env | grep -iE 'phosphor|lane|caller|origin|principal'` printed nothing. Tars therefore cannot verify which lane called it. Phosphor pairing proves only that _a paired Phosphor host of this owner_ ran the command.
- `phosphor whoami` on the caller gives `{machine, principal:{kind:"agent", sessionId, laneRef, lineage, unattended}}`. The skill can attach this, but it is caller-asserted.
- `lane message` sends "attributed agent text" and asks the user first for another lane.
- `skill create <name> --scope user --host all --content …` installs a user skill on every _other_ machine (`--host all` never includes this one).

**Ran (limits measured on stark, 2026-12-06):**

| Probe                                 | Result                                                                               |
| ------------------------------------- | ------------------------------------------------------------------------------------ |
| one argv item of 1400 bytes           | accepted                                                                             |
| one argv item of 3000 bytes           | refused: "argv: expected at most 1536 UTF-8 bytes in all"                            |
| `--env` value of 500 bytes            | accepted                                                                             |
| 400 lines × 50 bytes (≈ 20 KB) stdout | first ≈ 2 KiB and last ≈ 4 KiB kept, "[… 13856 bytes dropped …]" between             |
| `--timeout 30`                        | returns a job id immediately; `job status` gave the output                           |
| `--timeout 10`                        | inline                                                                               |
| `--json`                              | metadata only (`exitCode`, `truncated`, `droppedBytes`, `durationMs`), **no stdout** |
| output text                           | `&`, `<` and `>` are HTML-escaped by the tool wrapper                                |

**From a scout subagent's read of the Phosphor 0.2.135 bundle** (`lib/phosphor.mjs`, minified, so line refs are approximate; readable parts under `lib/pi-ext/`). I confirmed the starred numbers above by measurement; the rest is the scout's reading:

- `machine exec` constants: argv ≤ 48 items and ≤ 1536 bytes total*; env ≤ 16 items, name ≤ 128 chars, value ≤ 512 bytes*; default timeout 20 s; **inline up to 25 s**, beyond that a job*; capture is a 2 KiB head plus a 4 KiB tail*. No shell; argv is spawned directly. There is a per-minute exec rate limit and a general 120 ops per minute. Calls to the local machine are refused.
- Host auth uses Ed25519 keys over a `phosphor-op/v1` protocol (handshake not traced).
- `lane message`: content ≤ 256 KiB. The receiver sees `<phosphor-agent-message from="…" authority="creator|none">` with the body escaped. `authority="creator"` is given only when the sender created the target lane. Messaging any other lane is a destructive-tier op that asks the user. Delivery fails with "No message was sent" if the lane is busy or needs input.
- Phosphor swarm (`pi-ext/swarm.ts`) is "lane authorization, not an agent runner". It does not pass down to child subagents.
- `lane wait`: until settled (default) or idle, timeout 1-1800 s, default 300 s.
- Loop limits (default policy): `lanesPer10Min: 10`, `lineageDepth: 2`, `opsPerMinute: 120`. An agent's lineage is `max(principal.lineage, createdBy(lane).lineage)`. Create-tier ops are refused at `lineage >= 2`.
- Principal: `{kind:"agent", sessionId, laneRef, lineage, unattended}`. `unattended` is true for routine-started lanes.

**Inferred, worth borrowing:** the escaped frame with a sender and an authority attribute; authority only from a verifiable relation; hard byte caps; inline then job handle; head+tail capture; lineage depth 2. **Implication:** any relay CLI output over ≈ 5.5 KiB loses its middle, and any message over ≈ 1.2 KiB cannot travel in argv.

## 7. External designs

From a researcher subagent's cited brief (sources: a2a-protocol.org/latest/specification, modelcontextprotocol.io 2025-11-25 Tasks and Elicitation, docs.nats.io acknowledgment, redis.io XREADGROUP/XPENDING/XAUTOCLAIM, CloudEvents spec, RFC 9110 §7.6.2, A2A discussion #302). I did not re-fetch every source; claims marked in the subagent brief as unverified stay unverified here.

- **A2A 1.0** (Linux Foundation): card at `/.well-known/agent-card.json`; ops `SendMessage`, `GetTask`, `ListTasks`, `CancelTask`, `SubscribeToTask`; states submitted, working, input-required, auth-required, completed, failed, canceled, rejected. Send blocks by default; `returnImmediately` lets the client poll. `contextId` is the conversation, `taskId` is server-issued, and the client's `messageId` may be used for dedup. **Borrow:** the state names, the interrupted-vs-terminal split, context vs task ids, client message id as idempotency key, the block-or-return choice. **Reject:** HTTP/gRPC transport, well-known discovery, OAuth schemes, push webhooks.
- **MCP**: tool calling from a host to a server, not peer messaging. Tasks (`tasks/get`, `tasks/result`, `ttl`, `pollInterval`) are experimental and moving into an extension. **Borrow:** `pollInterval` hint on status replies. **Reject:** MCP as transport. A thin MCP wrapper over the CLI is possible later.
- **NATS JetStream / Redis Streams**: explicit ack, a max-delivery cap, a pending list, and cursor reads (`XREAD BLOCK` after `since`). **Borrow:** per-thread monotonic sequence and `since` cursor with a bounded blocking wait. **Reject:** consumer groups and partitions (one consumer).
- **CloudEvents**: `source` + `id` uniquely identify an event. **Borrow:** dedup on (origin, messageId).
- **Hop limits**: HTTP `Max-Forwards` decrements; A2A has no standard. **Borrow:** a server-enforced hop counter plus a `via` chain, with rate limits as a backstop.

## 8. Skill shape

**Ran:** read `context/skills/create-skill/SKILL.md`, `context/skills/worker-management/SKILL.md`, stark `~/.tars/skills/local-llm/SKILL.md` (563 lines).

- `create-skill`: frontmatter `name` and a third-person `description`, short ordered steps, safety before commands, no credentials.
- `local-llm`: "working setup, don't re-derive", owner decisions first, a facts table, copy-paste check commands, "never infer state from this file; run the commands".
- Crucible serves three 204,800-token sessions; a fourth request queues. A relay turn uses the chat model, so it shares those slots with Discord turns and workers.
