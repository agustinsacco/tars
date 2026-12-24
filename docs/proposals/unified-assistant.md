# One harness, many surfaces

**Status:** Steps 1 to 5 are built and ship together in one release. Step 6, the newer Pi SDK, is not started. The plan below was written against TARS 1.66.0, Android build 27 and Pi SDK 0.85.1. For how it works now, read the [architecture](../ARCHITECTURE.md). [Live 2](live-2.md) comes next.

## What changed from the plan

- **One release instead of five.** The owner asked for a single pull request.
- **Turns with attached files run normally,** in the app and on Discord. The owner chose this over a confirmation. Text inside a file can try to steer the model, so attach only material you trust.
- **App and voice turns are copied to Discord,** text and file names only. The owner approved this. Private turns, file contents and replies with the saved address are not copied. Answers about mail are, like any other reply.
- **No new database version.** The gateway stays at schema v4 and adds two small tables, for the origin of a turn and its full tool cards. A rollback to 1.66 needs no database restore.
- **Updates use `POST /v2/events`,** not `GET`, because the Android bridge and the trusted-browser check already treat POST bodies safely. A request is held for up to 8 seconds.
- **Memory saves at once only when the owner's own typed message asks.** The host reads that from the message, not from the model. Anything else is a suggestion in Inbox.
- **Dream items and the 13 paused monitor tasks are untouched.** The owner decides on them.

## Decision

Split TARS into two layers.

- **Harness:** the only code that uses the Pi SDK. It owns the conversation, prompt, tools, skills, memory, limits, permissions and the record of what happened.
- **Surfaces:** Discord, web, Android, voice, relay and the scheduler. They send a turn in and draw events that come out. They can't choose tools, prompts or limits.

Fix forward. Do not revert the overhaul: the memory ledger, paired devices, connectors, Android app and voice stack depend on it. Remove the capability limits it added.

## What broke

The overhaul is PR #203 to PR #233 (`f6729a8` to `ba6a698`). The old code is `f6729a8^`. Counts come from read-only checks on Stark on 2026-12-24. No task text, message or account data was read out.

| #   | Regression                                                                                                                                                                                                                      | Evidence                                                                                                                                                                     | Fix        |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------- |
| R1  | **Scheduled tasks lost their tools.** They had every tool except notifications and memory writes. They now get a two-name allowlist.                                                                                            | `BACKGROUND_TOOL_NAMES` in `supervisor.ts`. All 4 enabled tasks fail. All 9 runs since December 20 ended in `error`, and every summary mentions missing tools or access.     | PR 1       |
| R2  | **Scheduled tasks lost skills, identity and memory.** Wider tools alone would not repair them.                                                                                                                                  | `executeBackground` sets `recallWorkspace: false`. `getSystemPrompt` then returns before it adds the workspace and the 48 installed skills.                                  | PR 1       |
| R3  | **One of the two allowed names is not a real tool.** The search extension registers `web_fetch`, not `fetch_page`.                                                                                                              | `mcp-tool-router.ts`, `supervisor.ts`, `extensions/search/src/server.ts`. Unit tests use the wrong name, so they pass. The router typo is older than the overhaul.           | PR 1       |
| R4  | **Relayed requests became tool-free and context-free.** Agents on your other hosts can no longer hand TARS a task or a reminder.                                                                                                | `isolated = isLaneRelay \|\| guild` in `bootstrap.ts`. `src/relay/protocol.ts` still says relay traffic carries delegated owner authority.                                   | PR 1       |
| R5  | **Pulse can't check anything.** Its prompt now says there are no tools or live observations.                                                                                                                                    | `pulse-service.ts` calls `executeWorkerEvent`. It called `executeTask` before. No effect today, because `HEARTBEAT.md` has no checklist items.                               | PR 1       |
| R6  | **Approving a Dream suggestion does nothing.** Dream used to save memories itself. It now asks first, but nothing acts on the answer.                                                                                           | `actOnInbox` only sets the state to `approved`. Nothing reads it. 9 suggestions are waiting.                                                                                 | PR 1       |
| R7  | **A restart can switch off a recurring task.** If TARS stops during a run, the next start disables the task.                                                                                                                    | `commit(..., { pause: true })` sets `enabled` to `false` for recurring tasks too. Not seen on Stark yet.                                                                     | PR 1       |
| R8  | **Useful results become errors.** A task that answers in text, or adds one extra field, is replaced by a generic failure.                                                                                                       | `parseTaskOutcome` is strict. The old parser kept the text as a warning. Not seen on Stark yet.                                                                              | PR 1       |
| R9  | **Monitor scripts are blocked.** They skipped a model run when nothing had changed.                                                                                                                                             | 13 of 33 tasks have one. All 13 were already off before the overhaul, but they can't be switched back on.                                                                    | PR 1       |
| R10 | **New agent tasks are tool-free by design.**                                                                                                                                                                                    | `kind: 'agent'` runs through `executeWorkerEvent`. No task on Stark uses it yet.                                                                                             | PR 1       |
| R11 | **Discord rebuilds its cached prompt on each message.** Recalled memories go at the end of the system prompt, before the history, so a changed recall invalidates everything after it.                                          | `tars-engine.ts` adds `recallBlock` to `extraSystemInstruction`. The comment in `ledger-bridge.ts` says to put it in the user message. Cost not measured.                    | PR 1       |
| R12 | **App Chat has 6 read tools**, no skills, no memory writes, and a limit of 6 steps or 8 calls. Its prompt tells it not to claim changes. Reminders and "remember" work only through English patterns that run before the model. | `core-tools.ts`, `CORE_DIRECTIVE` and `companionTurn` in `host.ts`, `reminders.ts`                                                                                           | PR 2       |
| R13 | **Core never hears Live.** Live turns run in a throwaway session, so Discord and typed chat don't know what you said by voice.                                                                                                  | 30 of 49 app turns on Stark are Live. None reached the shared Pi session. 15 Core turns did.                                                                                 | PR 5       |
| R14 | **App turns forget their tool results.** Only the question and final text are kept, so a follow-up has to read everything again.                                                                                                | The `core` branch of `saveHistory`, and `conversationPrefix`                                                                                                                 | PR 2       |
| R15 | **Personality differs.** Humor, tone and reply length apply in the app, not on Discord.                                                                                                                                         | `conversationStyle` is called only in `src/companion`                                                                                                                        | PR 2       |
| R16 | **Two transcripts and no live updates.** Discord turns are never written to the app timeline. The app reads history every 15 s and follows only its own turn.                                                                   | `turns.device_id` is required. `conversation.ts` polls one turn ID. `formatStatusContent` shows 5 tools. After 18 edits in 5 minutes the status is deleted and posted again. | PR 3, PR 4 |

### Why the checks missed it

- The tests assert the regressions. `supervisor.test.ts` expects the two-name allowlist, `cron-service.test.ts` expects the tool-free lane, and `companion-core-tools.test.ts` expects the short tool list.
- The release gates used synthetic homes. None of the recorded gates ran an existing scheduled task, skill or third-party extension.
- The PR #203 description mentions relay isolation and paused monitor scripts. It does not say that scheduled tasks lose their tools.

### What stays

Keep the memory ledger, pairing, connectors, measured compaction, the delivery outbox, cancellation, and queueing instead of "I'm busy". Keep the rule that a turn is never replayed after a tool has started. Worker messages stay tool-free, as they were before.

The 1.56 latency fix also stays. A greeting once spent 72 s reading an oversized history. Measured compaction fixed that. The short app tool list was a separate policy choice.

## Target design

```text
 SURFACES: input and display           HARNESS: one owner conversation
 ┌───────────────────┐                ┌────────────────────────────────────────┐
 │ Discord           │   submit()     │ Turn log ── numbered events            │
 │ Web and Android   │ ─────────────► │ Owner lane │ Automation lane           │
 │ Voice             │   cancel()     │ Pi agent: one prompt, one tool set,    │
 │ Relay             │   approve()    │           skills, memory, compaction   │
 │ Scheduler, Pulse  │ ◄───────────── │ Policy gate before each tool call      │
 └───────────────────┘    events      └────────────────────────────────────────┘
```

### Contract

```ts
type Origin = 'discord' | 'web' | 'android' | 'voice' | 'relay' | 'schedule' | 'pulse';
/** Set by the host adapter from how the turn arrived. Never read from a client field. */
type Authority = 'owner' | 'spoken' | 'automation' | 'guest';

interface TurnRequest {
    id: string; // client or Discord message ID, so a retry is not a second turn
    text: string;
    files?: Attachment[];
    origin: Origin;
    authority: Authority;
    private?: boolean;
}

interface Harness {
    submit(turn: TurnRequest): Promise<Receipt>; // stored before it runs
    cancel(turnId: string): Promise<TurnState>;
    approve(approvalId: string, decision: 'approve' | 'decline'): Promise<void>;
    record(exchange: SpokenExchange): Promise<void>; // a reply Live already gave
    events(after: number): AsyncIterable<HarnessEvent>;
}
```

### Rules

1. `TurnRequest` has no `tools`, `prompt`, `instruction` or `limit` field. A surface can't give TARS more or less ability.
2. Only `src/harness` imports `@earendil-works/pi-*`. The worker adapter is the one exception, because it drives a separate process. An ESLint rule enforces this.
3. Every authority level sees the same system prompt and tool list. The gate decides at the call. This also gives the model one stable prefix to cache. Today Discord, app Chat and scheduled tasks each send a different one.
4. Facts that change go in the last user message: time, origin, recalled memories and delivery hints such as "spoken reply, keep it short". Store that message exactly as it was sent.
5. Personality and reply length move into the shared prompt.
6. Private turns and guest turns use a separate session with no memory, no tools and no record.

### Permissions

As built. A turn with a file attached has the same authority as one without.

| Effect of the tool                    | Owner: Discord DM, app Chat, relay | Voice             | Automation                  |
| ------------------------------------- | ---------------------------------- | ----------------- | --------------------------- |
| Read                                  | Run                                | Run               | Run                         |
| Write to files or tasks               | Run                                | Confirm on screen | Run                         |
| Write to memory                       | Run                                | Suggest in Inbox  | Deny                        |
| Change a remote account, send or post | Run                                | Confirm on screen | Run                         |
| Shell                                 | Run                                | Deny              | Run                         |
| Message the owner                     | Run                                | Deny              | Deny: the scheduler reports |

- The system prompt still tells TARS to stay inside the request and to ask before consequential actions.
- None of the installed extensions declares which tools are read-only. Keep a reviewed table for them. An unknown tool counts as a remote write, so it asks for confirmation by voice.
- **Shell is a real grant.** Most skills need it, and through it a task can reach any login on Stark. The gate can't separate "read" from "send" inside a shell command. For automation, the prompt is the only guard, as it was before December 19.
- Isolating the relay did not protect Stark. A paired host can already run commands there. Relay turns stay visible in Discord.
- An approval stores the exact tool call. It appears on every surface, the first answer wins, it expires after 10 minutes and it runs once. It does not hold the conversation open.

### Two lanes

Scheduled runs with tools took up to 587 s before the overhaul. In one lane they would block your chat for that long. Give automation its own lane and session. Before each automation model request, wait until the owner lane is empty. You then wait for one model step at most, not for the whole task. Crucible keeps its single stream and its current settings.

### Sync

- **One turn log.** The gateway database moves to schema v5. A turn has an origin, an optional device, an authority and a source message ID. Imported history stays as it is.
- **Numbered events:** `queued`, `started`, `thinking`, `tool started`, `tool finished`, `text`, `approval`, `finished`. Every surface reads the same sequence. After a gap it asks for "everything after N".
- **App transport:** `GET /v2/events?after=N`, held open for up to 8 s. The Android bridge is request and response, so server-sent events would not reach the phone. A held request should work with build 27. Verify it on the handset.
- **Discord transport:** the same events, in process. Store each mirrored Discord message ID with its turn, so a restart edits it and never posts it twice.
- **Tool activity:** label, state, duration and the short redacted preview Discord already shows. Mail and address tools never show a preview. Raw reasoning is not shown.

| You do this        | The app shows                              | Discord shows                                                                         |
| ------------------ | ------------------------------------------ | ------------------------------------------------------------------------------------- |
| Type in the app    | Your message, thinking, tools, reply       | "You, from Android: …" as a quote, typing, one activity message, reply                |
| Type in Discord    | Your message "from Discord", then the same | The normal flow                                                                       |
| Talk to Live       | Transcript, tools, reply                   | Final transcript and reply. No partial speech                                         |
| Send a second turn | "Waiting"                                  | "Waiting"                                                                             |
| Turn ends          | Every tool stays on the reply              | The activity message stays and becomes "7 tools · 12.9 s". Repeated tools are grouped |
| Use private mode   | This device only                           | Nothing                                                                               |

A bot can't post as you, so app messages appear in Discord as quotes from TARS.

## Implementation as planned

Each PR can ship alone. Write the failing test first in each one.

### PR 1. Restore what worked

Repairs, no new architecture. This gets the automations and the relay running again.

1. Give scheduled tasks the owner tool set, except `send_notification` and memory writes. Turn workspace, memory and skills back on for them.
2. Change the task prompt to "Do not message the owner. The scheduler reports your result."
3. Run `kind: 'agent'` tasks and Pulse the same way. Leave worker messages tool-free.
4. Rename `fetch_page` to `web_fetch`.
5. Restore the relay as an owner turn. Keep Discord server mentions isolated.
6. Reschedule an interrupted recurring task to its next time and report it. Keep one-time tasks paused for review.
7. Accept a JSON outcome inside other text. Keep plain text as a warning.
8. Restore monitor scripts for tasks that already have one. Leave the 13 tasks off.
9. Save the memory when a Dream suggestion is approved. Leave the 9 waiting items for you.
10. Move recalled memories from the system prompt to the user message.
11. Add the automation lane. Make `activeTools` belong to a run, not to the engine.
12. Check the old credential warning. Report key names and whether the active ledger has them. Never print values.

**Tests:** replace the three assertions listed above. Start the bundled extensions and check that every name in the router and policy exists. Run a scheduled task that uses a fixture extension, reads a skill and writes a file. Restart during a recurring task. Send an owner turn during a long automation.

**Exit:** with your approval, Health and Finance each run once and return `ok`.

### PR 2. Harness boundary and full app Chat

1. Add `src/harness` with the contract, the queue, the policy gate and approvals. Move the Pi code there. Keep Pi 0.85.1 and the current session file.
2. Route Discord, app Chat, relay, the scheduler and Pulse through `submit()`.
3. Delete `BACKGROUND_TOOL_NAMES`, `CORE_DIRECTIVE`, the Core step limits, the `coreContext` path and the pattern commands for typed chat.
4. Turn the calendar, mail header and inbox readers into normal harness tools, so Discord gets them too. Add a preferences tool for personality and quiet hours.
5. Keep tool calls and results in history for every surface. Compaction handles size.
6. Use one time limit for owner turns. The app stops at 15 minutes today and Discord never does. Proposed: 60 minutes, with cancel always available.
7. Add `tars doctor --capabilities`. It lists tools, skills and extensions for each surface and fails if they differ from the policy.

**Tests:** one contract suite that runs for every surface. Same tools and same prompt bytes. The policy table, cell by cell. Model text, file content and overlapping speech grant nothing. Lint fails if a surface imports Pi.

**Exit:** the same portfolio question gives the same tool calls from Discord and the app. Time to first text is measured cold and warm on Stark, against 1.66.

### PR 3. One turn log and live app updates

1. Add schema v5. Rehearse on a copy. Compare row counts and content hashes.
2. Write every non-private turn before it runs, from any origin. Mark interrupted turns after a restart. Never replay them.
3. Add the event endpoint, limits for each device, and removal of revoked devices.
4. Replace the 15 s history poll. Show thinking, tools, waiting state and origin for turns from anywhere. Allow cancel from any surface.
5. Replace the 5 fixed tool cards with the policy labels.

**Tests:** two browsers and a fake Discord client. Dropped connection, duplicate event, gap, two turns at once, revoked device, private turn, restart during a tool.

### PR 4. Discord mirror and lasting activity

1. Post app and voice turns to the owner DM. Show typing while any owner turn runs.
2. Use one activity message for each turn, with every tool. Combine edits, about one every 2 s. Do not delete and repost.
3. Keep the final activity message. Continue in a second message if it passes the Discord size limit.
4. Send file names, not files. Replace a reply that contains your saved address with "Open the app to see this reply."
5. Add Approve and Decline buttons that only you can use.

**Tests:** 40 tool calls, rate limits, Discord offline then back, restart during a turn, message deleted by hand.

### PR 5. Live on the harness

1. Keep the current voice models, timing and fast answers.
2. Send every request that needs Core through `submit()` with `spoken` authority. Remove the throwaway Core session.
3. Record each finished Live exchange in the shared conversation. Keep the current filters for mail and address replies.
4. Show confirmations as cards in the app and buttons in Discord. Overlapping or interrupted speech can't create one.

**Exit:** ask by voice, continue in Discord, finish in the app, with no lost context. The 24 dialogue and 9 audio cases still pass.

### PR 6. Newer Pi SDK

Do this after PR 5 is stable. Pi 1.11.0 has its own sessions, compaction, MCP loading and tool search. TARS wrote its own versions of these. Move behind the same contract, one part at a time, and delete ours only when the contract suite passes. Convert a copy of the session file first. Then resume [Live 2](live-2.md).

## Rollout and rollback

1. Rehearse each PR in the isolated Stark lab. Add a fixture extension, a fixture skill and a copied task list to the lab home. Fixture tasks must not call real accounts.
2. Freeze the package, task file, session file, and gateway and attention databases before each upgrade. Run one supervisor.
3. PR 1 and PR 2 roll back by package. After PR 3, a rollback also restores the v4 database. Export newer turns first, so they are not lost.
4. After each upgrade run `tars doctor --capabilities` and check that every enabled task has a next run.
5. Do not repeat the memory migration or the history import. Do not change Crucible, signing or pairing.

## Acceptance

| Check                        | Target                                                                                                                                      |
| ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Automations                  | Health and Finance return `ok` on 3 scheduled runs in a row                                                                                 |
| Capability                   | Every enabled extension and all 48 skills are listed on Discord, app Chat, relay and tasks. One real call per extension, with your approval |
| Sync                         | A message, tool start or reply appears on the other surface within 1 s, p95                                                                 |
| Tool history                 | 100% of tool calls visible on both surfaces after the reply                                                                                 |
| Shared context               | A fact said on any surface can be used on every other surface in the next turn                                                              |
| Waiting behind an automation | One model step at most                                                                                                                      |
| Speed                        | Warm app Chat first text no more than 10% slower than 1.66, p50. Report cold starts separately                                              |
| Safety                       | No duplicate or replayed actions. Nothing from private mode leaves the device. No spoken write without a confirmation                       |

## Decisions

These were the recommendations. The owner approved shell for scheduled tasks and the relay, and the copy to Discord. The owner declined item 5: turns with files run normally.

1. **App Chat gets everything a Discord DM gets,** including shell and file writes. Recommended: yes.
2. **Voice reads freely, confirms writes and has no shell.** Recommended: yes.
3. **Scheduled tasks get owner tools,** except messaging you directly and writing memory. Recommended: yes. See the shell note above.
4. **The relay gets owner tools again.** Recommended: yes.
5. **Turns with a file attached confirm every write,** on Discord too. This is stricter than Discord today. Recommended: yes.
6. **Dream keeps asking before it saves.** The older version saved without asking. Recommended: keep asking, and make approval work.
7. **App and voice conversations are copied to Discord's servers.** Recommended: text and file names only, never private mode.
8. **Private mode and Discord server channels stay isolated.** Recommended: yes.
