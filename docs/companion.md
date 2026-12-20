# TARS Companion operator guide

The companion is part of the existing supervisor. It is off until you configure a listener. One host owns the conversation, schedule and memory. Do not run a second production supervisor, even for a migration rehearsal.

## Install and pair

1. Install the host package. On a new machine, run `tars setup`. A local OpenAI-compatible endpoint works without Discord. On an existing host, keep the current configuration and model. Do not run setup again just to add the phone.
2. Choose a **dedicated, private HTTPS origin**. Use an unused port. Do not replace an existing Phosphor route. For example, on a tailnet with HTTPS enabled, use `https://your-host.your-tailnet.ts.net:7820`. Restrict access to the owner's devices.
3. Run `tars companion setup --url https://your-host.your-tailnet.ts.net:7820 --port 7820` with your own origin. The gateway listens on `127.0.0.1`, not a LAN interface. Forward the entire origin, preserving the original Host header. For Tailscale Serve, the corresponding command is `tailscale serve --bg --https=7820 http://127.0.0.1:7820`. Do not use Funnel. No separate web hosting or Vite server is required.
4. With the supervisor stopped, run `tars companion migrate`. Review the preview. On an existing home, follow the migration procedure below. Run `tars companion migrate --apply` before `tars start`. Check `tars status`. Visit the private address and check the fingerprint against `tars companion status` on the host.
5. Run `tars companion pair` in an interactive host terminal. Enter the single-use code in your browser or scan the QR using the [Android client](../apps/mobile/README.md). Approve only the request you initiated. The code expires in two minutes. Generate a fresh one for each device. A paired client has owner access. Do not pair a shared machine.
6. From the paired phone, ask a question. Open the calendar. Type “Remind me in five minutes to check the oven.” Check the time and title. Close and reopen the app, then verify one calendar entry, one receipt and one inbox item when due. An external notification depends on the enabled delivery channel. Do not depend on an offline phone for critical alerts.
7. Revoke a lost device with `tars companion revoke <id>`. Run `tars companion status` for IDs. If the host's TLS key changes, verify the host independently, revoke the old device and pair again. `tars companion disable` takes effect at restart and does not revoke devices. Remove only the dedicated proxy route when retiring this service.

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

Open **Conversation** from Talk. Search the shared timeline or load older messages. Compaction shortens the model's working context, not the companion transcript. A typed question and a spoken follow-up use the same owner session. While an answer is in progress, the app displays available response text and activity. **Settings → Activity** also shows reported worker states. It does not start jobs or grant permissions. The last personal Core response on this device shows elapsed time, first text, tool calls and token counts. These are model and supervisor measurements, not microphone or playback latency.

Voice passes the transcript to the same Core session as typing. Hints are advisory, never permission. Personal requests can call scoped tools for memory, upcoming reminders, connected calendars, sender-specific mail headers, skill names and worker status. For mail, say “Show mail from sender@example.com”. These tools cannot launch workers, run skills, send mail or execute shell commands. Explicit reminder, memory and preference commands still use the host's direct action handlers. Private and attachment turns have no tools.

Compaction uses measured session usage, including cached input. Before replacing a session, TARS archives its original bytes under `~/.tars/compaction-archives/`. These files can contain sensitive history. They stay on this host, are excluded from portable exports and are not automatically pruned. Back them up securely and monitor disk space. Incomplete summaries leave the working session intact.

### Include earlier messages

This step is optional. It shares eligible pre-gateway messages with **every paired device**. Review the source for private information first. Redaction cannot catch everything. With Tars stopped, back up the home and run `tars companion import-history` to preview counts. Do this before the first new turn if you want the current pre-compaction history. The home, data and chats directories must be owner-controlled, not group or world writable. After review, run `tars companion import-history --apply --acknowledge-private-history`. It reads the active Pi session only, not old snapshots. It excludes tool blocks, hidden reasoning, attachments and gateway-era turns. It does not reset the session or run the memory migration. Gateway schema v4 requires restoring your pre-upgrade gateway backup for a rollback to v3.

A personal text draft stays on that device: in the tab for a temporary web session, in local browser storage for a trusted device, or encrypted with Android Keystore on the updated app. Sign out to clear the local draft. Attachments and private drafts do not resume. An unfinished personal turn is checked by ID, never automatically sent again.

Use the composer to attach photos, documents or source text. The client prepares images and extracts document text locally. The host sends this material to the **configured reasoning model**. If that model is remote, so is the analysis. Choose a local model with vision for local image analysis. Files cannot authorize actions. Shared history retains file names, the question and the answer, which can quote file contents. Attach the file again if the model needs the original.

## Speech and accounts

Open **Settings → Voice & touch** or run `tars voice setup` on the host. [Local speech](../services/voice/README.md) uses Whisper and Piper. [Voice Studio](../services/voice/gufo.md) adds optional streaming Qwen synthesis on supported AMD hosts. Test, preview and save a profile before using it for conversation. When live voice is available, Talk offers speech-to-speech. Standard voice remains available when the live model is offline or unsupported. In standard voice, tap the mark once for hands-free conversation. TARS listens again after replying. Hold and release for a single turn. Tap **End voice** to stop the mic and playback. Classic (standard) voice uses short clips. Neither mode listens in the background.

For a quicker response in one language, choose **Spoken language → English** or **Spanish**. This affects Whisper on all devices. Use **Detect automatically** to switch languages. Restart the local speech service after upgrading to apply recognition changes. Activity shows the last personal voice turn's device timings, not actual acoustic latency. A voice recipe captures settings, not a guaranteed identity or a recording.

Speech and typed messages share one owner conversation. The conversational frontend passes the original transcript plus a separate suggestion for TARS Core. The transcript controls the request. Suggestions cannot authorize actions. Try “Keep your replies short”, “Set humor to dry”, “Turn on quiet mode” or “Pause my reminder to check the mail”. A preference such as “I prefer morning meetings” creates an Inbox suggestion, not an approved fact. Private turns skip these actions.

The assistant uses the host's selected chat model. Change it locally with `tars model`. A subscription is not a guarantee that an account supports a model. Run `tars connect setup google` or `tars connect setup microsoft` on the host for the one-time OAuth registration instructions. Use **Accounts & tools** on the paired device to [connect an account and manage grants](../src/connectors/README.md). The provider redirects to the configured private origin at `/oauth-return`. Do not log callback query strings at your proxy. Calendar access is read-only. To request recent mailbox headers, use “Show mail from sender@example.com”. Tars does not send mail from this view. The [isolated browser](../src/browser/README.md) requires a separate OS user. It is disabled by default.

Private turns have no tools or durable chat text. They still send the prompt to the configured model and leave a receipt for retry detection. Deleting a memory is **not** deletion of the original messages, the source files, the provider's records, or old backups. Review those separately. A calendar item with a legacy monitor script needs manual review before it can run.

### Live voice

Use **Talk** in personal mode and start voice explicitly. On a current browser or an Android build with native duplex support, the [host runtime](../services/voice/README.md#haru-realtime-voice) must be ready. Older Android clients use standard voice. No migration or re-pairing is needed when updating an APK from the same signer. Do not uninstall the existing app. Use headphones for the first test. Backgrounding, revocation or connection loss ends capture. Start again explicitly after returning.

The microphone and speaker run concurrently. Every 133 ms of audio forms one frame. A single-use ticket binds the socket to an authenticated session. Up to six frames can travel at once. The phone drops excess input instead of replaying stale audio. A prolonged stall stops capture. A connected session is limited to 65 minutes. Around every 22–24 minutes the host starts a fresh Haru context, preferably during a pause. There may be a brief interruption. This clears the model's temporary conversation, **not** your Core history. Haru cannot see that history, run tools or verify work. Its words and captions are not evidence.

Whisper transcribes eligible microphone segments separately after a pause. Speech overlapping playback is skipped for Core. Mute live output and repeat if necessary. Check the transcript before sending it to Core. Only confirmed requests enter the owner conversation. While Core works you can keep talking. A queued request is not a completed action. The separate Core answer can be read aloud using your saved speech voice, without sending the answer to Haru. Check **Read this reply aloud when ready** before confirming to hear it automatically during this live session only. Otherwise, start playback explicitly. Choose **Settings → Voice & touch → Realtime interruption** to adjust how quickly local playback cuts out when you speak. Stopping audio and cancelling Core work are separate actions.

Choose the live voice in voice settings. Or send Core “Set your voice style to calm and British.” The change takes effect next session. An accent is a hint, not a guarantee. You can supply a clear 3–30 second reference with permission and matching spoken text. The host saves the clip and transcript privately. There is space for eight clips. Changing or disabling a clip retains it. The standard reply voice stays available for verified responses.

## Existing installation: migration and rollback

1. Record the exact previous package version, model route, home, PM2 process name and service status. Inventory active schedules and mark any upcoming one-time deadlines. Stop the existing supervisor in a maintenance window.
2. Create an owner-only offline filesystem snapshot of the complete home and confirm it can be read back. Keep it off the web root. `tars export` is for portability, **not** a full identity backup. It deliberately omits gateway trust, the listener and local account profiles. Restore a copy to a different path for rehearsal. Never start its delivery loops.
3. Use the candidate CLI with `TARS_HOME` set to that copy. Configure the companion URL, then run `tars companion migrate`. This is a preview. Check counts, deferred records, balance and original file verification. Rehearse `tars companion migrate --apply` only on the copy. Repeat the preview to verify idempotency. Stop on unexplained differences.
4. Repeat on the stopped real home after checking the snapshot. Keep the original files. Start one supervisor. Confirm the same model responds and review Calendar, Inbox and Memory. Pair devices only after those checks pass.
5. On failure, stop the candidate, preserve its home separately and restore the offline snapshot to the original path. Install the recorded previous host version before starting it. Check any sends or reminders that could have completed during the trial. Reconcile uncertain outcomes by hand before resuming a schedule. Do not run a replay against both snapshots.

## Verify before release

Follow [the repository checks](../CONTRIBUTING.md). Inspect `npm pack --dry-run --ignore-scripts` for `dist/web/index.html`, `dist/web/capture.js`, the gateway, CLI and voice files. Verify the signed Android artifact and checksum for the same commit. A passing headless browser test does not verify Android audio focus, Bluetooth, phone sleep or haptics. Run those checks on a real phone before treating it as the only delivery channel.
