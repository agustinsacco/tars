# TARS Companion operator guide

The companion is part of the existing supervisor. It is off until you configure a listener. One host owns the conversation, schedule and memory. Do not run a second production supervisor, even for a migration rehearsal.

## Install and pair

1. Install the host package. On a new machine, run `tars setup`. A local OpenAI-compatible endpoint works without Discord. On an existing host, keep the current configuration and model. Do not run setup again just to add the phone.
2. Choose a **dedicated, private HTTPS origin**. Use an unused port. Do not replace an existing Phosphor route. For example, on a tailnet with HTTPS enabled, use `https://your-host.your-tailnet.ts.net:7820`. Restrict access to the owner's devices.
3. Run `tars companion setup --url https://your-host.your-tailnet.ts.net:7820 --port 7820` with your own origin. The gateway listens on `127.0.0.1`, not a LAN interface. Forward the entire origin, preserving the original Host header. For Tailscale Serve, the corresponding command is `tailscale serve --bg --https=7820 http://127.0.0.1:7820`. Do not use Funnel. No separate web hosting or Vite server is required.
4. Run `tars start` and check `tars status`. A new home needs no memory step. If the home already has memories from before the companion, `tars companion setup` says so: follow the migration procedure below before you start. Visit the private address and check the fingerprint against `tars companion status` on the host.
5. Run `tars companion pair` in an interactive host terminal. Enter the single-use code in your browser or scan the QR using the [Android client](../apps/mobile/README.md). The QR appears only when the whole code fits in the window; enlarge the window or shrink its text if asked. Approve only the request you initiated. The code expires in two minutes. Generate a fresh one for each device. A paired client has owner access. Do not pair a shared machine.
6. From the paired phone, ask a question. Open the calendar. Type “Remind me in five minutes to check the oven.” Check the time and title. Close and reopen the app, then verify one calendar entry, one receipt and one inbox item when due. An external notification depends on the enabled delivery channel. Do not depend on an offline phone for critical alerts.
7. Revoke a lost device with `tars companion revoke <id>`. Run `tars companion status` for IDs. A renewed certificate does not need a new pairing: the host proves to the phone that it already knows it. If the host fingerprint changes, verify the host independently, revoke the old device and pair again. `tars companion disable` takes effect at restart and does not revoke devices. Remove only the dedicated proxy route when retiring this service.

The default web session lasts for one tab. On a personal HTTPS device you can opt into 30 days of access. This uses a host-only, Secure, HttpOnly cookie. Cookies span HTTPS ports: use a separate hostname if any service on the same hostname is untrusted. Closing a tab is not revocation. If you forget a browser while offline, also revoke it on the host. Android uses Keystore and a pinned network broker. The trusted host supplies the UI. Do not install untrusted scripts or extensions on this origin. Neither the loopback listener nor a device token protects the host from a hostile process running as the host user.

## Companion and Core diagnostics

Open **Settings → Activity → Diagnostics** in personal mode. Refresh to see this device’s last 300 events. Filter by stage, tool or ID. Select a trace to see up to 500 recent events for that session or turn. Select the linked Core ID on a delegation to see its queue, tool and generation events. Rate a completed reply or session from 1 to 5. Ratings are subjective reports, not automated judgments. **Create timing report** produces a copyable summary of the selected rows without device or trace IDs. Round trips include the network, host and device bridge. Jitter measures how much successive round trips vary. A drop means a bounded buffer discarded audio. An overrun means a sustained stall. Neither the first playback event nor a fast engine frame measures when the phone speaker actually makes sound.

The host operator can inspect all paired devices locally, newest first:

```sh
tars companion logs --limit 100
tars companion logs --trace <id> --limit 50000
```

Gateway and Core stage times are cumulative from admission. Subtract `waiting` from `acquired` for supervisor queue time. The `usage` row measures execution inside the supervisor. `firstTextMs` refers to the first text delta, not the final answer. Cache counts come from the provider, not an estimate. Engine `frame` rows time the local request and response, not the phone network or speaker. The displayed p95 covers the displayed sample, not the entire device lifetime. Device events are untrusted observations, never task receipts.

TARS stores numeric measurements, allowlisted labels, random trace IDs and a device hash in `data/gateway/diagnostics.sqlite`. Reads are limited to seven days. Startup and each hundred inserts prune old samples; the store targets 50,000 recent events. There is no remote reporting. The trace excludes private turns, prompt text, captions, tool inputs and outputs, credentials, audio and hidden reasoning. Ordinary conversation history and explicitly saved voice clips are separate. Use operator logs only on the host.

## One conversation

Discord, the app, voice, the terminal and the relay share one conversation, one set of tools and one personality. A turn that starts on one shows up on the others while it runs, with its thinking, every tool call, partial text and reply. You can stop it from any of them. If Discord is on, app and voice messages, replies and file names are copied to your Discord DM. That includes answers about your mail, calendar, health or money. Use a private turn to keep one off Discord. File contents, private turns and replies with your saved home address are not.

Chat opens by default on the web and Android. Existing `/dev/` bookmarks open the same app. Search the shared timeline or load older messages. Compaction shortens the model's working context, not the companion transcript. A typed question and a spoken follow-up use the same owner session. Open a tool call to see its input and the first line of its result. Personal results have no preview. **Settings → Activity** also shows reported worker states. It does not start jobs or grant permissions. The last personal Core response on this device shows elapsed time, first text, tool calls and token counts. These are model and supervisor measurements, not microphone or playback latency.

**Typed messages** use everything TARS has: shell, files, skills, extensions, tasks, workers, memory, calendar and mail headers. A turn with attached files does too, so attach only material you trust. The connected calendar and mail accounts are still read-only.

**Voice** can look things up with the same tools. Speech recognition makes mistakes, so a spoken change waits: a card shows the exact action, and you approve or decline it in the app or on Discord within ten minutes. The first answer wins. A restart drops waiting cards. Shell commands are not available by voice.

**Scheduled tasks and Pulse** run in the background with the same tools. They can't save memories or message you directly. They see the last three days of the shared conversation as data, so they know what you already dealt with. **Private turns** have no tools.

**Alerts** from Pulse, scheduled tasks, workers and host checks use one layout: the news in bold, up to three short lines and what to do next. The host applies it, in your saved tone and reply length. A longer report stays in Inbox. Each alert also joins the shared conversation, marked **Alert** in the app, so you can answer it on any surface. On Discord, use Reply to point at one message.

Run `tars doctor --capabilities` on the host to list what each surface can do. It starts your extensions, runs no tool and reports anything that is missing.

Compaction uses measured session usage, including cached input. Before replacing a session, TARS archives its original bytes under `~/.tars/compaction-archives/`. These files can contain sensitive history. They stay on this host, are excluded from portable exports and are not automatically pruned. Back them up securely and monitor disk space. Incomplete summaries leave the working session intact.

### Include earlier messages

This step is optional. It shares eligible pre-gateway messages with **every paired device**. Review the source for private information first. Redaction cannot catch everything. With Tars stopped, back up the home and run `tars companion import-history` to preview counts. Do this before the first new turn if you want the current pre-compaction history. The home, data and chats directories must be owner-controlled, not group or world writable. After review, run `tars companion import-history --apply --acknowledge-private-history`. It reads the active Pi session only, not old snapshots. It excludes tool blocks, hidden reasoning, attachments and gateway-era turns. It does not reset the session or run the memory migration. Gateway schema v4 requires restoring your pre-upgrade gateway backup for a rollback to v3.

A personal text draft stays on that device: in the tab for a temporary web session, in local browser storage for a trusted device, or encrypted with Android Keystore on the updated app. Sign out to clear the local draft. Attachments and private drafts do not resume. An unfinished personal turn is checked by ID, never automatically sent again.

Use the composer to attach photos, documents or source text. The client prepares images and extracts document text locally. The host sends this material to the **configured reasoning model**. If that model is remote, so is the analysis. Choose a local model with vision for local image analysis. Files cannot authorize actions. Shared history retains file names, the question and the answer, which can quote file contents. Attach the file again if the model needs the original.

## Speech and accounts

Open **Settings → Advanced → Speech services** or run `tars voice setup` on the host. [Local speech](../services/voice/README.md) uses Whisper and Piper. [Voice Studio](../services/voice/gufo.md) adds optional streaming Qwen synthesis on supported AMD hosts. Test, preview and save a profile before using it for conversation. Tap the microphone in **Chat** to start Live. **Settings → Advanced → Classic fallback** offers standard voice when Live is offline or unsupported. In standard voice, tap the mark once for hands-free conversation. TARS listens again after replying. Hold and release for a single turn. Tap **End voice** to stop the mic and playback. Classic (standard) voice uses short clips. Neither mode listens in the background.

For a quicker response in one language, choose **Spoken language → English** or **Spanish**. This affects Whisper on all devices. Use **Detect automatically** to switch languages. Restart the local speech service after upgrading to apply recognition changes. Activity shows the last personal voice turn's device timings, not actual acoustic latency. A voice recipe captures settings, not a guaranteed identity or a recording.

Try “Keep your replies short”, “Set humor to 75%”, “Turn on quiet mode” or “Pause my reminder to check the mail”. When you type something lasting, such as “my sister moved to Lisbon”, TARS saves it and shows **Saved** with **Undo** under the reply, in the app and on Discord. It reads the message after it answers, so the note can take a few seconds. “Forget my old address” removes a fact. When a fact replaces an earlier one, the note shows both and **Undo** brings the old one back. The host checks that your own message has the words that would be saved. What you say by voice, what another agent sends, text in a mail or file, and TARS's own conclusions create an Inbox suggestion instead. Passwords and keys are never kept. Private turns skip these actions.

Your confirmed facts and the imported `USER.md` and `MEMORY.md` are part of every personal conversation. Older facts and notes are looked up when a message is about them. `tars doctor --capabilities` prints both counts.

The assistant uses the host's selected chat model. Change it locally with `tars model`. A subscription is not a guarantee that an account supports a model. Run `tars connect setup google` or `tars connect setup microsoft` on the host for the one-time OAuth registration instructions. Use **Tools & connections** on the paired device to [connect an account and manage grants](../src/connectors/README.md). The provider redirects to the configured private origin at `/oauth-return`. Do not log callback query strings at your proxy. Calendar access is read-only. To request recent mailbox headers, use “Show mail from sender@example.com”. Tars does not send mail from this view. The [isolated browser](../src/browser/README.md) requires a separate OS user. It is disabled by default.

Private turns have no tools or durable chat text. They still send the prompt to the configured model and leave a receipt for retry detection. Deleting a memory is **not** deletion of the original messages, the source files, the provider's records, or old backups. Review those separately.

### Live voice

Open **Settings → Voice → Voice infrastructure**. [Install the local runtime](../services/voice/README.md#live-voice), select English, Spanish or automatic recognition and set the pause. Use **Listening & recognition** to change language and pause. Start Live explicitly in personal Chat. Use Classic for incompatible clients, private turns or when Live is unavailable.

Final speech goes straight into the shared conversation, and your main model answers it with the same history, memory and tools as Chat. Nearby speech can trigger a read. Use a headset and a quiet location. TARS does not save microphone recordings.

**It talks while it works.** TARS reads each sentence aloud as soon as it is written. For a clear lookup it answers “Let me check your email.” at once. When a slow tool runs, it says what it is doing, only after that tool has really started. During a long wait it speaks up now and then. You can keep talking meanwhile: Gemma, the small local model, answers small talk and “how is it going?” at once, and passes anything else on. The result still comes. If you go on talking within a few seconds, TARS treats both parts as one request. Say “stop” or “never mind” to silence TARS and cancel earlier spoken requests.

**Interrupting.** Just talk. TARS lowers its voice when it hears a sound and stops when it recognizes words. Barking, claps, typing or dishes shouldn’t stop it, and neither does “yeah” or “okay”. A TV, a song with words or another person still can. If the words come to nothing, it goes on from the sentence you missed. What you say over a reply is a normal request. TARS retains up to 280 ms of recent input to preserve the opening words. A very short word such as “wait” can be missed: say two or three words, or tap **Interrupt**. Muting the mic discards buffered input. Muting replies affects playback only.

**The screen stays on** while voice is live. Voice still stops when you lock the phone or leave the app. On Android this needs the current app.

Try “Check my recent emails”, “What’s on my calendar tomorrow?”, “How do I get my dog to stop barking?” or “Revisa mis correos de ayer”. Mail and calendar need a connected account in **Tools & connections**. For Google, choose **Use Google Workspace CLI** to verify the dedicated TARS profile, or **Connect Google** for OAuth. Both support the same read grants. Mail reads use headers only: five by default, or 1–20, from the last seven days. No bodies are read. Ask “What can you do?” to hear what is available. Expand the tool card in voice or chat for its status and duration. A completed read can have partial results.

A change you ask for by voice waits on screen for your OK. A spoken “yes” never approves it. TARS can't send mail or change a connected calendar. It can draft the text for you to copy.

### Personality and voice

In **Settings → Assistant**, set humor, sarcasm, directness, warmth, formality, verbosity and initiative. These are style targets for every surface, Discord included, not guarantees or permissions. Gemma and Core use the same targets. Zero humor pauses sarcasm. Existing humor and length preferences still apply. Private turns stay separate.

Type “TARS, set humor to 75%” to apply a change. During streaming voice, say it and confirm the proposed value on screen. A transcript alone does not change settings. “Ajusta el sarcasmo al 40 por ciento” also works. The host accepts one supported setting per command. Honesty, access and safety are not adjustable traits.

Voice Studio changes how replies sound. Open **Settings → Voice**:

- **Voice Studio → VoiceDesign** shows **Voice directions** above Preview. Relay starts with six directions. Change tone, pitch, delivery, pace, accent or texture. Each choice edits one line of the 500-character description. These are suggestions, not precise audio filters. For a private design, select **Show description** first. Compare up to five drafts with the same phrase. Only **Save voice** changes the default for all devices. **Voice recipe** is for copying and pasting.
- **CustomVoice** uses a named speaker. [Reference voice](../services/voice/gufo.md#reference-voice) uses a private host recording. Neither supports the VoiceDesign directions. A seed varies the result. It does not guarantee identical audio.
- **Listening & recognition** sets the language and the pause before sending for the next session. Quick (590 ms) can interrupt corrections. Default (820 ms) leaves more time. Patient (1200 ms) suits longer pauses. You can also choose a value from 480 to 1500 ms.
- **Intelligence** sets who answers by voice, how Gemma answers and which reads voice may use. **Voice infrastructure** controls Gemma’s CPU or Vulkan runtime, downloads and host service. It does not change Nemotron recognition on CPU, Gufo speech on ROCm or the main model. The regular layout groups recognition and the service under **Live voice**.
- **Speaking speed** changes how fast TARS talks on this device, without changing its pitch. 1.0× is a normal conversation, about 20% faster than the voice was generated. **Interruption sensitivity** changes how easily you can interrupt: Gentle waits for two words, Quick reacts to quieter speech. Neither changes the pause before sending.

### Live intelligence

Open **Intelligence** in personal settings. **Who answers by voice** matters most. With the main model, voice is the same TARS as Chat. With Gemma only, a small model answers alone: it is private to the voice service and quick, but it misunderstands more and can’t change anything. The presets, sampling and context below apply to Gemma. Start with Balanced. Fast uses Gemma only. A preset preserves your instructions and tool choices, and never turns the main model back on. Saving applies to the next turn. Start a new Live session for endpoint changes. Restore a previous version to undo a change, including its previous tool choices.

- **Instructions** guide spoken conversation, not authorization. Avoid secrets. The host retains up to ten prior settings versions. Typed messages, Classic and the Voice Studio speaker are separate.
- The pause in Listening & recognition changes how long TARS waits for you. A shorter pause can lose corrections. Spoken questions skip the main model’s thinking step, so answers start sooner. Say “think it through”, “compare” or “step by step” to ask for it.
- **Context** is an upper bound. The host uses a short window of shared file-free turns. Summary uses excerpts from older messages. Hybrid keeps more recent messages intact. Neither changes durable memory.
- **Automatic tool use** limits reads by voice only, for both models. Turning it off does not revoke account grants. Use Tools & connections for account access.
- **Test** asks the local planner to classify a fixed example with the selected settings. It does not run the tool or change the conversation. A planner mismatch does not imply the host would execute the proposal. Host safety checks run separately.

**With Gemma only,** the host checks each proposed read against the words of the current request. “And yesterday?” or “¿Y hoy?” works only after a single completed inbox read on this device within two minutes, and “And Friday?” only after a completed calendar read. A bare yes never authorizes a read. A sender search needs an exact address. Its answers are added to the shared conversation, so you can continue by typing.

**Personal memory.** With automatic reads and Memory enabled, Live can answer direct questions about your name, city or home address without asking a model to choose a tool. “Where do I live?” requests the city only. “What’s my home address?” requests the street address and can speak it aloud. The reply appears in shared history. Live uses current personal facts, not guesses from past conversation. It leaves out extra notes, identifies imported information and won’t verify an address from incomplete or conflicting results. If a saved location differs from the city on an imported home address, Live flags the difference. Private turns do not use these reads.

**Reply details** reports observed processing steps, not proof that a model wrote the final answer. Host time includes queuing, not recording or playback. Details are available on the originating device for up to 200 recent eligible turns in memory. A restart clears details, not conversation history.

Stopping audio does not cancel work. Say “stop” or use **Cancel work**. Check history after a disconnect rather than repeating a request. Start the microphone again yourself.

## Existing installation: migration and rollback

1. Record the exact previous package version, model route, home, PM2 process name and service status. Inventory active schedules and mark any upcoming one-time deadlines. Stop the existing supervisor in a maintenance window.
2. Create an owner-only offline filesystem snapshot of the complete home and confirm it can be read back. Keep it off the web root. `tars export` is for portability, **not** a full identity backup. It deliberately omits gateway trust, the listener and local account profiles. Restore a copy to a different path for rehearsal. Never start its delivery loops.
3. Use the candidate CLI with `TARS_HOME` set to that copy. Configure the companion URL, then run `tars companion migrate`. This is a preview. Check counts, deferred records, balance and original file verification. Rehearse `tars companion migrate --apply` only on the copy. Repeat the preview to verify idempotency. Stop on unexplained differences.
4. Repeat on the stopped real home after checking the snapshot. Keep the original files. Start one supervisor. Confirm the same model responds and review Calendar, Inbox and Memory. Pair devices only after those checks pass.
5. On failure, stop the candidate, preserve its home separately and restore the offline snapshot to the original path. Install the recorded previous host version before starting it. Check any sends or reminders that could have completed during the trial. Reconcile uncertain outcomes by hand before resuming a schedule. Do not run a replay against both snapshots.

## Verify before release

Follow [the repository checks](../CONTRIBUTING.md). Inspect `npm pack --dry-run --ignore-scripts` for `dist/web/index.html`, `dist/web/capture.js`, the gateway, CLI and voice files. Verify the signed Android artifact and checksum for the same commit. A passing headless browser test does not verify Android audio focus, Bluetooth, phone sleep or haptics. Run those checks on a real phone before treating it as the only delivery channel.
