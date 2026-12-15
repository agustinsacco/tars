# Mission: owner-initiated agent-to-agent (ATA) messaging for Tars

> **Corrections (2026-12-06, verified on bee1 and stark; the brief below is otherwise verbatim):**
>
> - `src/swarm/*` was deleted by `0fd90f0` (#131), and `context/skills/swarm-ops` by `abff91f` (#136), not by `7bd51b0`. Recover the source with `git show 0fd90f0^:src/swarm/<file>.ts`; `7bd51b0^` has no `src/swarm`.
> - The owner conversation is `Supervisor.run()` (`dist/supervisor/supervisor.js:51`). `executeTask` (`:184`) is the ephemeral background path.
> - `local-profile.json` now also has `"lifetimeSeconds": 120`.
> - `git fetch` brought in a new remote branch, `origin/fix/local-worker-crucible-key`.
> - `machine exec` limits: argv ≤ 1536 bytes total, env 16 × 512 bytes, output 2 KiB head + 4 KiB tail, inline only up to a 25 s timeout. See `docs/ata-research.md` §6.

You are on **bee1** in the `tars` workspace (`/home/bee1/src/tars`). You have two jobs, in this order:

1. **Plan.** Write an implementation plan. Do not write feature code until the plan is saved and reviewed.
2. **Research.** Study the agent-to-agent design space, including what this repo already built and later removed.

Deliver a shared Phosphor skill at the end so any lane on any host can message Tars.

## Why this exists

Tars runs on `stark` and holds the user's Google Workspace access: Drive, Docs, Sheets, Gmail, Calendar. Phosphor lanes run on six other machines and cannot reach that. The user wants any lane to hand Tars a task or a note, as if the user sent it, and then read Tars' reply. Agustin approved this. Quote him: "tars has more access to my gsuite and can send me reminders and have my back."

The message is **sent by the user through an agent**, not forged as the user. Keep that distinction in the design, in the wire format, and in what Tars shows back.

## Start here, in this order

1. Run `phosphor swarm on` for your own lane. The user asked for swarm enabled.
2. Save this brief verbatim to `docs/ata-brief.md` in your worktree. It survives compaction; your context will not.
3. `git fetch origin`, confirm `origin/main`, then create branch `feat/ata-messaging` from the fetched commit. bee1's `main` sits at `b88d253 chore(main): release 1.52.0 (#196)` and matches `origin/main`. Only `main` is checked out; no other worktrees exist.
4. Confirm the three load-bearing claims below yourself. They come from another machine. Section "Verify before you build" lists how.
5. Write the plan. Deliverable and format are at the end.

## What the user asked for

Three operations, plus the skill that carries them:

- **Send** a message to Tars on the owner's behalf, attributed to the agent and lane that sent it.
- **Fetch context**: read the current state a lane needs to act, meaning the conversation, recent replies, or task state.
- **List replies**: retrieve Tars' answers programmatically, in order, with ids.

## Verified facts about the running system

All of this was measured on `stark` against the **installed** Tars 1.52.0, not read from docs.

### No supported way to send a message today

| Path                               | Result                                                                                                                                                         |
| ---------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tars chat`                        | Interactive only. No `--message` or stdin mode. Refuses to start a second engine against a live Tars home                                                      |
| Dashboard `POST /api/tars/command` | Accepts only `restart` and `secret set`. Every other action returns 400. Basic-auth gated on port 3000                                                         |
| Discord                            | Dead end for automation. `handleIncomingMessage` returns early when `message.author.bot` is true, so no bot can drive Tars. Only authorized human senders pass |
| Supervisor HTTP                    | None. The supervisor opens no inbound port. Only the dashboard listens                                                                                         |
| CLI                                | No `tars send`, `tars task`, or `tars message`. Tasks come only from the agent's own `manage_tasks` tool                                                       |

### Three unsafe workarounds exist

Documented so the plan can reject them on the record, with reasons.

1. **One-shot cron task.** `~/.tars/data/tasks.json` is re-read by `cron-service.tick()` every 60 s. A task with `enabled: true` and `nextRun` in the past runs `supervisor.executeTask(prompt)` through the chat model. Limits: `runTask` wraps the prompt in a directive that forces the reply to be one JSON object `{"status","changed","requiresAttention","summary"}`, so it is a batch job, not a conversation. Nothing returns to the caller. `TaskFileStore` guards writes with a `tasks.json.lock` file plus temp-and-rename; a naive edit can lose a concurrent write.
2. **`workspace/HEARTBEAT.md` directives.** `pulse-service` parses them and runs a wake with notifications enabled. Limits: 3-hour cadence, idle-only, quiet hours 22:00-08:00. Trigger only, no reply channel.
3. **`TARS_HOME` clone.** `getTarsHome()` honors `TARS_HOME`, so an isolated instance can run against a copy of the brain. Useful for tests, useless as a channel into the real Tars.

### The real find: a live message bus nobody external can reach

The worker system, merged in `c18c433 feat: durable event-driven workers and verified local lifecycle (#195)`, already runs a broker on a **Unix socket**: `~/.tars/run/workers/broker.sock`, mode `srw-------`, owner-only. It was live during inspection.

Read `dist/workers/protocol.d.ts`. The `Operation` discriminated union already carries:

- `send` with `mode: task | steer | follow_up | stop` and free-text `text`
- `messages`, `trace`, `commands` for reading a worker's history
- `publish` for events typed `result | failed | question | blocked | timed_out | exited`
- `next`, `begin_inference`, `defer_inference`, `decide` for the supervisor's inference loop
- `decide` outcomes `finish | continue | ask_owner | hold`
- `deliveries` and `delivered`, an outbound delivery queue with acknowledgement
- idempotent command ids and reconciliation states `pending | accepted | sending | delivery_unknown | rejected`, so redelivery is already reasoned about

`Operation` is a zod **discriminated union on `op`**, and the members are `.strict()`, so a new op is additive. That is the natural extension point, not a bolt-on.

Only `manage_workers` and the worker internals import the broker client today. No external process has a supported path in. **The gap is not a missing protocol. It is a missing entry point to the main agent.** A worker is not the main Tars conversation.

### Tars once had A2A, and deleted it

Do not trust the `swarm-ops` skill. It is stale and dangerous:

- `63fda4c feat: Tars Swarm — A2A Remote Agent Support (#65)` added `src/swarm/{agent-card,rpc-handler,swarm-service,types}.ts`, `src/cli/commands/swarm.ts`, and `context/skills/swarm-ops/SKILL.md`.
- `0fd90f0 feat: migrate to pi agent sdk (#131)` moved Tars off Gemini Core onto the pi agent SDK.
- `7bd51b0 feat: session metrics, compaction alerts, and swarm cleanup (#138)` deleted all of it, including the skill.
- Installed 1.52.0 has **zero** references to `swarm`, `a2a`, or `agent.json` anywhere in `dist/`. No `tars swarm` command. Nothing in the config schema.
- The stale skill still sits on disk at `~/.tars/skills/swarm-ops/SKILL.md`, dated the day it was removed. It tells you to run `tars swarm status`, `tars swarm add`, and to enable `config.swarm`. None of that exists. An agent that follows it will thrash.

The old design is still useful as a prior: agent card discovery, per-instance API key, and an `X-Swarm-Depth` header that capped delegation at 3 levels to stop loops. Read it with `git show 63fda4c`. Recover the source with `git show 7bd51b0^:src/swarm/swarm-service.ts`.

**Two different things are called swarm.** Phosphor swarm connects Phosphor lanes to each other. Tars swarm was the removed Tars A2A server. Never let them blur in a document or a decision.

### Where Tars actually runs

- **stark** runs the live supervisor `tars-supervisor` under PM2, home `~/.tars`. This is the only instance worth messaging.
- **bee1**, your machine, has the repo at current `main` but its supervisor is **not running** and its installed CLI is **1.44.0**, eight versions behind the repo. Treat bee1 as build and unit-test only.
- stark's chat model is now the **local** Crucible Qwen3.8-Flash-Next at `http://127.0.0.1:8086/v1`, model id `crucible`, 204,800 token window, key in `~/.config/crucible/api-key`. `~/.tars/data/workers/local-profile.json` already reads `{"modelId":"crucible"}`. bee1 has no Crucible and no cloud quota to spare, so **ask before any bee1 test that spends cloud tokens**. Prefer a stub model in tests.

## Verify before you build

Cheap, on stark, read-only:

- `phosphor machine exec --host stark --cwd tars -- tars --version` and `tars status`
- `ls -l ~/.tars/run/workers/broker.sock` for the socket
- `grep -rc "well-known/agent.json" -r dist/` in the installed package for the removal claim. Path: `/home/stark/.local/share/fnm/node-versions/v22.22.0/installation/lib/node_modules/@saccolabs/tars`
- The supervisor log: `~/.pm2/logs/tars-supervisor-out.log`
- `git show 63fda4c` and `git show 7bd51b0 --stat` in your repo for the old A2A

## Design questions the plan must answer

1. **Entry point.** Extend the broker `Operation` union with an owner-channel op, add a supervisor-side inbound API, or something else? State the trade-off against durable replay. The broker already persists journals, so the socket path buys you durability and idempotency for free.
2. **Transport across machines.** The socket is a local Unix socket on stark, owner-only. A lane on bee1 cannot open it. The user's own framing covers this: use `phosphor machine exec --host stark` as the transport, so Phosphor's private network and pairing do the auth. Say plainly whether the skill should shell out to `tars` on stark through `machine exec`, or speak to a TCP listener that Tars binds to the Tailscale address. Give one recommendation.
3. **Provenance.** How does a message record that an agent sent it for the owner? Carry origin host, lane id, and requesting principal. Show it in what Tars reads and in what Tars replies, so the owner can always tell. The existing cron path fakes this by prefixing `[SYSTEM: ...]`. A first-class field beats a string hack.
4. **Reply retrieval.** Where does a reply land, and how does a caller wait? Options: the `deliveries` queue, a new outbox, or a per-thread journal with `since` cursors. Cover blocking versus polling, and what a caller does when Tars takes 15 minutes.
5. **Fetch context.** Scope and size. A full conversation dump is the wrong default for a lane with a small window. Propose a bounded shape and a token or byte ceiling.
6. **Auth and secrets.** Six hosts, one Tars. Decide how a host authenticates without a key in a chat log or a committed file. Precedent that matters: `~/.tars/.env` held `STARK_API_KEY="dummy-key"`, which seeded a fake key that outranked the real one and produced silent 401s. Precedence bugs are real here. Keep one source of truth.
7. **Trust and blast radius.** An inbound lane can make Tars send email or Drive edits with the owner's credentials. Specify who may send, an allowlist, a rate limit, an audit log, and whether high-impact actions need the owner's confirmation through Discord.
8. **Loop control.** Copy the old `X-Swarm-Depth` idea, capped and enforced server-side. Define the guard when one lane's message makes Tars message a lane.
9. **Backward compatibility.** Tars ships to many installs through npm. Existing behavior and config must keep working. Additive schema only. State migration and minimum version.
10. **The skill.** One skill, copied to every host. It needs the exact commands, the host that runs Tars, how to read the secret, what to do when the socket is gone or the supervisor is down, and the safety rules. It must degrade with a clear error rather than hang.

## Research tasks

Treat these as research, not code, and cite what you read:

- The removed implementation: `git show 63fda4c`, then `git show 7bd51b0^:src/swarm/rpc-handler.ts`. What was good, and what blocked it under the pi SDK?
- Current worker bus: `src/workers/` on `main`. Read `protocol.ts`, `broker-server.ts`, `broker-client.ts`, `event-dispatcher.ts`, `worker-journal.ts`, `worker-store.ts`, plus `src/tools/manage-workers.ts`. Map every op and every state transition.
- The supervisor turn path: `executeTask` in `src/supervisor/supervisor.js`, `dist/supervisor/supervisor.js:184` in the build. This is the function any inbound message must reach.
- `phosphor help machine.exec` and `phosphor help lane` for the exec transport and the real limits on prompt and output size.
- How Phosphor's own swarm moves messages between lanes, if discoverable from the local install under `/home/bee1/.local/lib/phosphor-host/`. Worth borrowing, not reinventing.
- External A2A designs worth borrowing from, briefly: Google A2A agent cards, MCP, and one or two message-bus conventions. Do not adopt a framework without arguing for it against the broker you already have.
- Existing skills for shape and style, especially `create-skill` and `local-llm`.

## Deliverables

Save them in the worktree as plain markdown:

1. `docs/ata-brief.md` — this brief, verbatim, first.
2. `docs/ata-research.md` — findings with file paths and commit shas. Separate what you ran from what you infer.
3. `docs/ata-plan.md` — the implementation plan. For each of the ten questions, one recommendation, why, and what you rejected. Add a staged build order with a check per stage, a test strategy that does not spend cloud quota, and a rollout path that ends with the skill copied to every host.
4. Only after the plan: implement on `feat/ata-messaging`, small commits, tests with the change.

## Boundaries

- Do not deploy to stark, do not touch `~/.tars` on stark, and never run `tars restart`. A lane must never restart Tars.
- Draft only. Do not open or comment on a PR, and do not push, until the user asks. Before any push: fetch the base again, rebase, read the final diff, run the repo's checks on that exact commit, and report anything that cannot run.
- Do not delete anything, and do not rewrite history.
- Never put a key, token, or `.env` contents in chat, a commit, or a document. Mask to first 12 and last 4 characters.
- Do not act as the user on Discord, Gmail, Drive, or Slack.
- Ask the user before you spend cloud model quota, add a dependency, or open any network port.
- If a claim in this brief turns out wrong on bee1 or stark, say so out loud and fix the brief. A stale fact here is likely, because it came from a different machine and a different session.

## Report back

Send the user a short update at three points: swarm enabled and branch created, plan saved, research saved. Lead with the recommendation, then the main trade-off, then the open questions. Skip recaps of your process.

## Open questions to put to the user

1. Which lanes may message Tars? Every lane on every host, or an allowlist by host or lane name?
2. May an inbound lane message trigger consequential actions, like sending email or editing Drive, or must those wait for the owner's yes on Discord?
3. Should Tars reply on the same Discord thread the user reads, so the exchange is visible to him, or reply only to the calling lane?
4. Reply semantics: hold the caller until Tars answers, or return an id and let the lane poll?
5. Does the user want the removed A2A HTTP server and agent card revived for outside agents too, or only the internal lane-to-Tars channel for now?
