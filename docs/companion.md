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

The browser keeps its owner token in tab session storage. Closing a tab is not revocation. Android uses Keystore and a pinned network broker. The trusted host supplies the UI. Do not install untrusted scripts or extensions on this origin. Neither the loopback listener nor a device token protects the host from a hostile process running as the host user.

## Speech and accounts

[Install the voice service](../services/voice/README.md) on the same host. It uses a private Unix socket, not a network microphone. Start with a short synthetic phrase. If speech is unavailable, continue by typing. Playback can be interrupted locally. Inference uses complete clips, not a streaming duplex model. No always-on wake detection is enabled.

The assistant uses the host's selected chat model. Change it locally with `tars model`. A subscription is not a guarantee that an account supports a model. Connect [Google or Microsoft](../src/connectors/README.md) on the host. Calendar access is read-only. To request recent mailbox headers, use “Show mail from sender@example.com”. Tars does not send mail from this view. The [isolated browser](../src/browser/README.md) requires a separate OS user. It is disabled by default.

Private turns have no tools or durable chat text. They still send the prompt to the configured model and leave a receipt for retry detection. Deleting a memory is **not** deletion of the original messages, the source files, the provider's records, or old backups. Review those separately. A calendar item with a legacy monitor script needs manual review before it can run.

## Existing installation: migration and rollback

1. Record the exact previous package version, model route, home, PM2 process name and service status. Inventory active schedules and mark any upcoming one-time deadlines. Stop the existing supervisor in a maintenance window.
2. Create an owner-only offline filesystem snapshot of the complete home and confirm it can be read back. Keep it off the web root. `tars export` is for portability, **not** a full identity backup. It deliberately omits gateway trust, the listener and local account profiles. Restore a copy to a different path for rehearsal. Never start its delivery loops.
3. Use the candidate CLI with `TARS_HOME` set to that copy. Configure the companion URL, then run `tars companion migrate`. This is a preview. Check counts, deferred records, balance and original file verification. Rehearse `tars companion migrate --apply` only on the copy. Repeat the preview to verify idempotency. Stop on unexplained differences.
4. Repeat on the stopped real home after checking the snapshot. Keep the original files. Start one supervisor. Confirm the same model responds and review Calendar, Inbox and Memory. Pair devices only after those checks pass.
5. On failure, stop the candidate, preserve its home separately and restore the offline snapshot to the original path. Install the recorded previous host version before starting it. Check any sends or reminders that could have completed during the trial. Reconcile uncertain outcomes by hand before resuming a schedule. Do not run a replay against both snapshots.

## Verify before release

Follow [the repository checks](../CONTRIBUTING.md). Inspect `npm pack --dry-run --ignore-scripts` for `dist/web/index.html`, `dist/web/capture.js`, the gateway, CLI and voice files. Verify the signed Android artifact and checksum for the same commit. A passing headless browser test does not verify Android audio focus, Bluetooth, phone sleep or haptics. Run those checks on a real phone before treating it as the only delivery channel.
