# Tars for Android

The Expo app pairs with **your** Tars host. No account, public relay, Metro server or cloud scanner is required. The companion UI is served by the paired host, not packaged into the APK. This build supports **protocol 2 only**, Android 8+ on arm64 or x86_64, and a current Android System WebView with document-start scripts and origin-scoped web messages.

## Install and pair

1. Install `tars.apk` from a verified `android-<number>` GitHub release. See [install and update](../../site/src/guide/phone.md). The stable package (`com.saccolabs.tars`) coexists with historical previews (`.preview`). Pair once in the stable app. New production builds update in place. No CI preview is distributed.
2. Join your private network. The HTTPS origin must have a system-trusted certificate and resolve **only** to RFC 1918, Tailscale/CGNAT `100.64.0.0/10` or IPv6 ULA addresses. No path, query, credentials, public IP, redirect, cleartext fallback or trust override is supported.
3. Run `tars companion pair` on the host. Hold the phone upright and center the invite in the orange frame. Use **Light on** in low light or **Enter code** to switch to manual entry. Scan the invite (JSON `{url, code, fingerprint}`) or enter the private HTTPS origin and one-time code. Camera access is optional. Confirm the displayed origin and **exact fingerprint** against your terminal before sending the code. Approve the matching request ID locally. The app polls for approval for up to two minutes.
4. Use Android Back to return to the launcher. **Forget this phone** deletes the local pairing; revoke the device on the host too. An HTTP 401 blocks access but does not delete the saved pairing. The launcher makes one fresh verification attempt after an authorization failure. Network failures trigger up to five foreground retries. **Stop retrying** keeps the pairing. No failed command, recording or turn is resubmitted. If the host revoked access, confirm that on the host before forgetting and pairing again. A renewed TLS certificate does not need a new pairing (see below). If the host fingerprint changes or the host cannot prove that it knows this phone, the app refuses to reconnect and keeps the pairing. Verify the change locally, revoke the old device, forget, then pair again.

The native launcher pins the leaf public key observed during authenticated HTTPS `/v2/hello` and verifies the protocol fingerprint on reconnect. Certificate renewal replaces that key; Tailscale does this about every two months. On a new key the app sends nothing secret first. It still requires a system-trusted certificate for the same name on a private address, then calls `POST /v2/pair/proof` with a random nonce. The host answers with an HMAC keyed by the digest of this phone's bearer. Only a correct answer and the same fingerprint replace the saved key. The draft, reminders and settings stay. It calls `/v2/pair/start` and `/v2/pair/claim` itself. Pair secrets stay in native memory; the bearer and pinned identity are encrypted with an Android Keystore AES-GCM key in app-private storage. Android backup, WebView cookies, DOM storage and file/content access are disabled. Treat the paired host as trusted: its page can use authenticated APIs, although the bearer is never exposed to JavaScript.

## Screenshots and returning to Tars

Install updates over the existing signed app. Do not uninstall or clear app data. If the launcher shows **Your host**, retry the saved connection instead of creating a new invite. Android Back shows the last recorded connection issue, if any: NETWORK (host unreachable), IDENTITY (TLS or fingerprint), AUTH (device rejected), REMINDERS (background check rejected), LOCKED (key unavailable) or VERIFY (other verification error). This single local category contains no invite, message, address or token.

Use Android’s normal screenshot controls once the connected page is verified, loaded and in the foreground. No extra permission or setting is needed. Screen recording and sharing can also include whatever is visible. The launcher, pairing, QR scanner, loading screen and Recents preview stay protected.

On backgrounding, the app interrupts media and hides the page. It can keep an already rendered page in memory after interruption is confirmed. The screen stays on while the live socket is open (`FLAG_KEEP_SCREEN_ON`), so a long answer does not end the session. No microphone permission request carries over a stop. Returning from another app or an external picker rechecks the saved pairing, pinned HTTPS identity and authenticated device before showing the page. If Android closes the renderer, reopen Tars from the launcher. No turn is automatically resent.

## Attachments

Choose **Camera** for a new JPEG, **Photos** for the system image picker, or **Files** for documents. The updated APK uses an explicit system picker, not a host path or a general file bridge. Select up to four items, 16 MiB per source and 32 MiB total. Providers must report the file size. The app reads a bounded snapshot in memory and checks the pinned host again after an external picker. Capture is interrupted while the picker is open.

The web companion resizes photos and extracts document text before sending. The prepared request can contain up to 4 MiB of file data, including at most 64 KiB of document text. The host sends the prepared content to your configured model. A shared reply may quote it. Do not rely on an external camera or document provider to forget its own copies.

## Reminder notifications on this phone

After pairing, press Android Back to reach the launcher and choose **Enable on this phone**. Both that opt-in and Android's notification permission/settings are required. Separate phones opt in separately. The app only alerts for host-confirmed **Notify** reminders in Inbox; it never alerts for agent tasks, approvals or other Inbox notices. The notification is generic, hidden on the lock screen, and carries no title, reminder text or host address from the host. Open Tars to read the reminder in Inbox.

This feature is **not an alarm or push service**. Android runs best-effort network jobs (periodic checks are at least 15 minutes apart, and may run much later during idle, battery restrictions, or force-stop). Opening Tars requests a check. The Calendar already loaded in Tars can also request a check shortly after an upcoming reminder; a Calendar entry alone is never enough to post. There is no new background call to connected calendar providers. The device must reach and verify the private host, and the host must settle the reminder and expose it in Inbox. Older hosts without the Inbox reminder marker cannot generate phone alerts. The host's quiet setting defers phone alerts between 22:00 and 07:00 in the host time zone. Unseen reminders may catch up within 24 hours if they occurred after the latest opt-in and are still in Inbox. Nothing is posted offline or from cached responses. Android permission or channel restrictions may prevent posting even when opted in.

Disabling phone reminders, logging out, **Forget this phone**, or receiving an authorization failure (HTTP 401) cancels pending checks and existing phone alerts. After a 401, enabled reminders stay paused until a fresh foreground check verifies the host and current device. A remote revocation cannot be observed until the device reaches the pinned host. Opting out does not change host reminders or delivery to other destinations. The phone stores opt-in and deduplication data with the pairing's Keystore protection; repeated reads and app/process restarts do not re-alert an occurrence. A crash between recording and posting can skip an alert rather than replay it. Inbox remains the source of truth.

## Web contract

- Serve `GET /` (`text/html`) and external scripts, styles, fonts and images from the **same origin**, without redirects. The single-page companion must not require inline scripts, `eval`, iframes, remote CDNs, cookies, web storage, service workers or extra navigations. Use correct MIME types. Native interception supplies CSP and no-store headers. Unhandled navigations are blocked, not opened in another app.
- `window.__TARS_MOBILE__ === true` is installed at document start. Skip browser pairing and storage. Use `fetch('/v2/...')` with `GET`, `POST`, `PATCH` or `DELETE`, request `Content-Type: application/json` for JSON, or `audio/wav` for `POST /v2/voice/transcribe`. The native transport inserts Authorization, does not forward arbitrary browser headers, and returns status, Content-Type and response bytes (including WAV). Body and response limits are 8 MiB each. Aborting fetch does not roll back an admitted operation. Pairing endpoints are native only.
- `window.ReactNativeWebView.postMessage(JSON.stringify({type: 'haptic'}))` requests system haptic feedback. Send `{type: 'audio', active: true}` on capture or playback start and `active: false` when finished. On `window` event `tars:interrupt` or document hidden, stop playback, discard stale audio and release the mic. `getUserMedia({audio: true})` requests the Android mic permission on use, never camera access. Android routes media to the active speaker/headset; the app does not force speakerphone. Leaving the foreground stops media. A retained page gets `tars:resume` after successful reverification; refresh stale connectivity state without resubmitting work. Native padding already excludes system bars, cutouts and the keyboard. The launcher and the web companion share a dark opening screen. The new APK stores the last personal text draft, open surface and unfinished turn ID in Keystore-encrypted app storage. It does not save private drafts or attachment bytes. A restored turn is checked by ID, never automatically resubmitted. `{type: 'logout'}` clears the local key and closes the page.
- New APKs install a frozen `window.__tarsDuplex` with `open()`, `send(text)`, `close()`, `startAudio()`, `play(pcm)`, `drain()`, `flush()` and `stopAudio()`, and dispatch `tars:duplex` window events with `detail: {type, text?}`. `open()` connects a pinned OkHttp WebSocket to `/v2/realtime/socket` on the paired origin with `Origin` set to that origin and no bearer; the page sends the realtime ticket as its first message. Socket events are `open`, `message` (raw text, at most 256 KiB) and `close`. `send` is dropped unless open; a stalled send backlog over 1 MiB closes the socket. `startAudio()` must follow a user action. It asks for the Android mic permission if needed, then captures echo-cancelled mono PCM16 at 24 kHz (`VOICE_COMMUNICATION`, communication audio mode, headset or loudspeaker route) and emits `audioReady` (text `aec` when the platform echo canceller is enabled, else `voice`), then `pcm` events of 480 samples (20 ms) in base64. `play(pcm)` queues base64 mono PCM16 24 kHz (one frame per call and four queued; extra audio is dropped) on the same route; `flush()` discards queued output. Feature-detect `drain()` on older APKs. It resolves when the Android playback head reaches all submitted frames, not when sound reaches the ear. A timeout, dropped chunk, flush or capture interruption rejects it. Never retry interrupted audio. Refusals and failures emit `audioError` with `busy`, `permission`, `unavailable` or `interrupted`. Nothing is emitted after `close()`, `stopAudio()` or a replacement `open()`. Interrupts and hidden documents close the socket and stop audio, emit `close` and `audioError` once, and never resume capture. Before Android 12 the app selects wired headsets or the loudspeaker; it does not start Bluetooth SCO.

## How it is built

An Expo app (SDK 58) with continuous native generation. There is no `android/` folder in git: `expo prebuild` writes it from the files below. Never edit it by hand.

| Where                            | What                                                                                                                                                                 |
| -------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `app/`, `src/`                   | The launcher screen: pairing, the saved host, reminders and updates (expo-router).                                                                                   |
| `modules/tars-companion/`        | A local Expo module in Kotlin: the pinned connection, Keystore, the verified conversation page, live audio, the QR scanner, pickers and reminder checks.             |
| `app.json`, `app.config.js`      | Name, icon, permissions and versions. `TARS_BUILD_NUMBER` sets the build number.                                                                                     |
| `plugins/with-android-shell.cjs` | Four changes to the generated project: an unsigned release, a checksum for the Gradle download, dark dialogs, and an app icon that returns to the open conversation. |

Expo installs a few libraries that the launcher never calls (`expo-file-system`, `react-native-reanimated`, `react-native-worklets`, `react-native-gesture-handler`). `expo.autolinking.exclude` in `package.json` keeps their native code out of the APK. Remove a name from that list before you use the library.

`app/+native-intent.ts` ignores addresses that other apps send to the launcher.

The Kotlin classes stay in the package `com.saccolabs.tars`. Android stores scheduled jobs and notifications by class name, so a rename breaks them for phones that update.

The app is Android only. The module has no Swift code, so do not add `ios` to `platforms` until it does.

## Build and test

From `apps/mobile`, with Node 22.22+, JDK 17, Android SDK platforms 36 and 37.0, build-tools 36.0.0 and 37.0.0, NDK 27.1.12297006 and CMake 3.22.1:

```sh
npm ci --ignore-scripts
npm run typecheck && npm test
npm run check:deps
npx expo prebuild --platform android --clean
cd android
./gradlew :tars-companion:testDebugUnitTest :app:assembleRelease
```

Gradle emits an **unsigned** standalone Hermes release APK. The workflow signs and verifies it outside Gradle. The lockfile pins Expo, React Native and the project template. The plugin stops the build if Expo changes a part of the template that it relies on. No signing keys belong in this tree.

For work on the launcher, `npm run android` installs a development build and starts Metro. Release builds contain no development client.

`e2e/run.sh` updates a paired phone on an emulator. It installs the newest published build, pairs it with a private test host, turns reminders on, writes a draft, then installs the new build over it. It checks that the pairing, the draft and the reminder checks survive. Then it tries the conversation, the app icon, an address from another app, a renewed certificate, a revoked phone and a new pairing. It needs KVM. CI runs it for every change here, and a release waits for it.

Live voice comes last. The emulator's own sound device can crash the whole emulator there. The report then lists voice under "not checked" and the run still passes. A failure in Tars itself fails the run.

### One-time signing setup

The release owner must do these steps. Never share passwords or key material in chat, commits or workflow inputs.

1. On a trusted machine, use the existing production key if one exists. For the **first** production identity only, run `keytool -genkeypair -storetype PKCS12 -keystore tars-release.p12 -alias tars -keyalg RSA -keysize 4096 -validity 36500 -dname "CN=TARS Android"` outside the repository. Use a unique password at the prompt. Make and verify an encrypted offline backup of the keystore and password.
2. Run `keytool -list -v -keystore tars-release.p12 -alias tars`. Record the certificate SHA-256 independently and share this public fingerprint with installers.
3. Create the GitHub environment **android-release** with deployments restricted to the **branch** `main` only (no tags). Require PRs and passing validation on `main`, including for administrators. Keep the environment reviewer gate until branch protection is active. For automatic publication on this single-maintainer repository, use the protected branch as the release gate instead of a second manual approval. Set environment secrets `TARS_KEYSTORE_BASE64` (single-line Base64 of the keystore), `TARS_STORE_PASSWORD`, `TARS_KEY_ALIAS` (`tars`) and `TARS_KEY_PASSWORD` (same password for this PKCS12). Set environment variable `TARS_SIGNER_SHA256` to the lowercase certificate digest without separators.

### Publish updates

Merging changes to `apps/mobile/**` or `.github/workflows/android.yml` into protected `main` automatically builds, signs and publishes an APK. Pull requests and preview dispatches only build. To retry after a newer commit supersedes a build, dispatch **Android APK** on protected `main` with **release** checked and plain-text release notes. Only the signing job receives the key. It checks the package ID, version code and pinned signer. No release is signed before the emulator update test passes. A separate publish job checks the previous public signer and increasing build number, then attaches `tars.apk` and its checksum to a new `android-<number>` release. Server releases remain separate. Never change the workflow run counter, delete the signing identity or substitute a preview.

The native update prompt uses unauthenticated GitHub API requests only on confirmation. It checks the advertised signer against the installed app and constructs a fixed release URL. The system browser downloads the APK. Android verifies the actual package and signer before updating. No installer permission or silent installation is used.

Before release, check that launcher taps, reminder notifications, OAuth return and repeated rapid app switches do not stack launchers or expose unverified content. Test renderer loss, revocation while stopped, ordinary screenshots in the verified connected view after launch and return, blocked capture during pairing, QR scan and reverification, hidden previews in Recents, realtime Talk echo and barge-in on the loudspeaker, wired and Bluetooth headsets plugged in or removed mid-conversation, cutout and keyboard layout in both orientations, pairing mismatch/expiry, denied camera and mic, approval and revocation, changing networks, process death, screen lock during capture and playback, headset routing, large text and an upgrade retaining the existing key on real hardware. For reminders, check denied/regranted Android permissions, opt-in and opt-out, a recurring reminder across process restarts, private lock-screen behavior, quiet hours, offline catch-up, and cancellation on logout and a revoked pairing. The emulator test covers part of this list. It is not evidence for audio quality, headsets, cameras, vendor Android versions or a real network.
