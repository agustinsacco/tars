# Tars for Android

The React Native launcher pairs with **your** Tars host. No account, public relay, Metro server or cloud scanner is required. The companion UI is served by the paired host, not packaged into the APK. This build supports **protocol 2 only**, Android 8+ on arm64 or x86_64, and a current Android System WebView with document-start scripts and origin-scoped web messages.

## Install and pair

1. Install `tars.apk` from a verified `android-<number>` GitHub release. See [install and update](../../site/src/pages/getting-started/android.md). The stable package (`com.saccolabs.tars`) coexists with historical previews (`.preview`). Pair once in the stable app. New production builds update in place. No CI preview is distributed.
2. Join your private network. The HTTPS origin must have a system-trusted certificate and resolve **only** to RFC 1918, Tailscale/CGNAT `100.64.0.0/10` or IPv6 ULA addresses. No path, query, credentials, public IP, redirect, cleartext fallback or trust override is supported.
3. Run `tars pair` on the host. Scan the invite (JSON `{url, code, fingerprint}`) or enter the private HTTPS origin and one-time code. Camera access is optional. Confirm the displayed origin and **exact fingerprint** against your terminal before sending the code. Approve the matching request ID locally. The app polls for approval for up to two minutes.
4. Use Android Back to return to the launcher. **Forget this phone** deletes the local pairing; revoke the device on the host too. An expired/revoked token (HTTP 401) clears pairing. If the host identity or TLS public key changes, the app refuses to reconnect. Verify the change locally, revoke the old device, forget, then pair again.

The native launcher pins the leaf public key observed during authenticated HTTPS `/v2/hello` and verifies the protocol fingerprint on reconnect. It calls `/v2/pair/start` and `/v2/pair/claim` itself. Pair secrets stay in native memory; the bearer and pinned identity are encrypted with an Android Keystore AES-GCM key in app-private storage. Android backup, WebView cookies, DOM storage and file/content access are disabled. Treat the paired host as trusted: its page can use authenticated APIs, although the bearer is never exposed to JavaScript.

## Screenshots and returning to Tars

Screenshots and screen recording are blocked by default. To share a picture, press Android Back to reach **Your host**, tap **Open with screenshots…** and review the warning. **Allow and open** enables capture only for the verified connected view until you leave it with Back. Pairing and QR scanning stay protected. Screen sharing, recordings and screenshots can reveal private messages, drafts and account details. Copies may be backed up outside Tars. Use **Open Tars** to return with protection on.

On backgrounding, the app interrupts media and hides the page. It can keep an already rendered page in memory after interruption is confirmed. No microphone permission request carries over a stop. Returning from another app or an external picker rechecks the saved pairing, pinned HTTPS identity and authenticated device before showing the page. If Android closes the renderer, reopen Tars from the launcher. No turn is automatically resent.

## Attachments

Choose **Camera** for a new JPEG, **Photos** for the system image picker, or **Files** for documents. The updated APK uses an explicit system picker, not a host path or a general file bridge. Select up to four items, 16 MiB per source and 32 MiB total. Providers must report the file size. The app reads a bounded snapshot in memory and checks the pinned host again after an external picker. Capture is interrupted while the picker is open.

The web companion resizes photos and extracts document text before sending. The prepared request can contain up to 4 MiB of file data, including at most 64 KiB of document text. The host sends the prepared content to your configured model. A shared reply may quote it. Do not rely on an external camera or document provider to forget its own copies.

## Reminder notifications on this phone

After pairing, press Android Back to reach the launcher and choose **Enable on this phone**. Both that opt-in and Android's notification permission/settings are required. Separate phones opt in separately. The app only alerts for host-confirmed **Notify** reminders in Inbox; it never alerts for agent tasks, approvals or other Inbox notices. The notification is generic, hidden on the lock screen, and carries no title, reminder text or host address from the host. Open Tars to read the reminder in Inbox.

This feature is **not an alarm or push service**. Android runs best-effort network jobs (periodic checks are at least 15 minutes apart, and may run much later during idle, battery restrictions, or force-stop). Opening Tars requests a check. The Calendar already loaded in Tars can also request a check shortly after an upcoming reminder; a Calendar entry alone is never enough to post. There is no new background call to connected calendar providers. The device must reach and verify the private host, and the host must settle the reminder and expose it in Inbox. Older hosts without the Inbox reminder marker cannot generate phone alerts. The host's quiet setting defers phone alerts between 22:00 and 07:00 in the host time zone. Unseen reminders may catch up within 24 hours if they occurred after the latest opt-in and are still in Inbox. Nothing is posted offline or from cached responses. Android permission or channel restrictions may prevent posting even when opted in.

Disabling phone reminders, logging out, **Forget this phone**, or receiving a revocation (HTTP 401) cancels pending checks and existing phone alerts. A remote revocation cannot be observed until the device reaches the pinned host. Opting out does not change host reminders or delivery to other destinations. The phone stores opt-in and deduplication data with the pairing's Keystore protection; repeated reads and app/process restarts do not re-alert an occurrence. A crash between recording and posting can skip an alert rather than replay it. Inbox remains the source of truth.

## Web contract

- Serve `GET /` (`text/html`) and external scripts, styles, fonts and images from the **same origin**, without redirects. The single-page companion must not require inline scripts, `eval`, iframes, remote CDNs, cookies, web storage, service workers or extra navigations. Use correct MIME types. Native interception supplies CSP and no-store headers. Unhandled navigations are blocked, not opened in another app.
- `window.__TARS_MOBILE__ === true` is installed at document start. Skip browser pairing and storage. Use `fetch('/v2/...')` with `GET`, `POST`, `PATCH` or `DELETE`, request `Content-Type: application/json` for JSON, or `audio/wav` for `POST /v2/voice/transcribe`. The native transport inserts Authorization, does not forward arbitrary browser headers, and returns status, Content-Type and response bytes (including WAV). Body and response limits are 8 MiB each. Aborting fetch does not roll back an admitted operation. Pairing endpoints are native only.
- `window.ReactNativeWebView.postMessage(JSON.stringify({type: 'haptic'}))` requests system haptic feedback. Send `{type: 'audio', active: true}` on capture or playback start and `active: false` when finished. On `window` event `tars:interrupt` or document hidden, stop playback, discard stale audio and release the mic. `getUserMedia({audio: true})` requests the Android mic permission on use, never camera access. Android routes media to the active speaker/headset; the app does not force speakerphone. Leaving the foreground stops media. A retained page gets `tars:resume` after successful reverification; refresh stale connectivity state without resubmitting work. Native padding already excludes system bars, cutouts and the keyboard. The launcher and the web companion share a dark opening screen. The new APK stores the last personal text draft, open surface and unfinished turn ID in Keystore-encrypted app storage. It does not save private drafts or attachment bytes. A restored turn is checked by ID, never automatically resubmitted. `{type: 'logout'}` clears the local key and closes the page.

## Build and sign

From `apps/mobile`, with Node 22.22+, JDK 17, Android SDK 36, build-tools 36.0.0, NDK 27.1.12297006 and CMake 3.22.1:

```sh
npm ci --ignore-scripts
npm run typecheck && npm test
cd android
./gradlew -Ppreview :app:testReleaseUnitTest :app:assembleRelease
```

Gradle emits an **unsigned** standalone Hermes release APK; the workflow signs and verifies it outside Gradle. The lockfile pins the RN toolchain; Gradle 9.3.1 uses a verified distribution checksum, and native library versions are fixed directly or by the locked React Native Gradle plugin. No signing keys belong in this tree.

### One-time signing setup

The release owner must do these steps. Never share passwords or key material in chat, commits or workflow inputs.

1. On a trusted machine, use the existing production key if one exists. For the **first** production identity only, run `keytool -genkeypair -storetype PKCS12 -keystore tars-release.p12 -alias tars -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=TARS Android"` outside the repository. Use a unique password at the prompt. Make and verify an encrypted offline backup of the keystore and password.
2. Run `keytool -list -v -keystore tars-release.p12 -alias tars`. Record the certificate SHA-256 independently and share this public fingerprint with installers.
3. Create the GitHub environment **android-release** with required reviewers and deployments restricted to `main`. Set environment secrets `TARS_KEYSTORE_BASE64` (single-line Base64 of the keystore), `TARS_STORE_PASSWORD`, `TARS_KEY_ALIAS` (`tars`) and `TARS_KEY_PASSWORD` (same password for this PKCS12). Set environment variable `TARS_SIGNER_SHA256` to the lowercase certificate digest without separators.

### Publish updates

Dispatch **Android APK** on `main` with **release** checked and plain-text release notes. Review the commit before approving the environment. Only the signing job receives the key. It checks the package ID, version code and pinned signer. A separate publish job checks the previous public signer and increasing build number, then attaches `tars.apk` and its checksum to a new `android-<number>` release. Server releases remain separate. Never change the workflow run counter, delete the signing identity or substitute a preview.

The native update prompt uses unauthenticated GitHub API requests only on confirmation. It checks the advertised signer against the installed app and constructs a fixed release URL. The system browser downloads the APK. Android verifies the actual package and signer before updating. No installer permission or silent installation is used.

Before release, check that launcher taps, reminder notifications, OAuth return and repeated rapid app switches do not stack launchers or expose unverified content. Test renderer loss, revocation while stopped, screenshot protection before and after opt-in (including QR scan and Recents), cutout and keyboard layout in both orientations, pairing mismatch/expiry, denied camera and mic, approval and revocation, changing networks, process death, screen lock during capture and playback, headset routing, large text and an upgrade retaining the existing key on real hardware. For reminders, check denied/regranted Android permissions, opt-in and opt-out, a recurring reminder across process restarts, private lock-screen behavior, quiet hours, offline catch-up, and cancellation on logout and a revoked pairing. A CI build alone is not evidence for these checks.
