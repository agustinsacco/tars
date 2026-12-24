# Tars companion

## Conversation-first interface

Open the private HTTPS origin at `/`. The Android app and existing `/dev/` bookmarks open the same Chat screen. Both paths use the real paired host, conversation, accounts, settings and personal draft. Do not edit the draft in two tabs. Use the original tab for a tab-only pairing.

Build from a repository checkout. The web app imports the release version from the root package and the shared command vocabulary from `src/companion/personality.ts`. Deploy the complete web bundle, not a separate development server.

`src/live.ts` follows every shared turn through `POST /v2/events`: messages from Discord, voice, the relay and other devices, their thinking, tool calls, partial text and reply. It stops while the page is hidden and continues from the same place. History is still the saved record. On a host without this endpoint the app falls back to reading history every 15 seconds. `src/Approvals.tsx` shows changes that wait for an OK.

Chat keeps microphone consent next to the composer. Selecting the mic starts streaming only in a ready personal session. Use **Type** to stop audio and return to the draft. **Mute mic** sends silence; **Mute replies** affects playback only. While a turn works, the page polls it and reads its `speech` parts in order (`src/replies.ts`). `src/hearing.ts` decides whether recognized words are an echo, a nod or a real interruption. `src/stretch.ts` changes the speed without changing the pitch: 1.0× plays the generated voice at 1.2×. `src/awake.ts` keeps the screen on in browsers. Private voice uses a separate tool-free path. When personal streaming is unavailable, check **Voice** or explicitly choose the fallback in **Advanced**. The **Updates** section links to release notes and signed Android downloads. The native update checker still requires the signed app.

Build from this directory in a checkout (the mark comes from `site/public/logo.png`):

```sh
npm ci --ignore-scripts
npm test
npm run build
```

Serve **all** of `dist/` at `/` on the private HTTPS host alongside `/v2/*`. Serve `/capture.js` as JavaScript; the microphone requires same-origin AudioWorklet loading and microphone permission. Fonts, scripts and images are bundled locally. Do not cache API responses. No provider credentials or public gateway are required by the client.

**Install on Android or desktop:** Open the private HTTPS address in Chrome or Edge. Use **Install Tars** on the pairing screen or in Settings when offered. Alternatively, use the browser’s Install app menu (Android: Add to Home screen → Install; desktop: install icon in the address bar). Pair in the installed window; a new window may require a fresh invite. Installation is not a permanent credential.

Serve `/manifest.webmanifest` as `application/manifest+json` and `/sw.js` as JavaScript with revalidation, allowing `worker-src 'self'`. The production worker handles only navigations to `/`: network-only with a generic offline retry page on network failure. It does not cache the shell, intercept API calls or queue writes. The gateway revalidates the HTML and serves content-hashed assets. Reopen or reload for the latest app; worker updates wait for existing windows to close.

Web pairing compares the host fingerprint and waits for terminal approval. The bearer and outstanding non-private turn ID are tab-scoped (`sessionStorage`); private conversation text and drafts are in memory. Only audio preferences use `localStorage`. In the native Android WebView, set `window.__TARS_MOBILE__ = true` before the bundle runs. The wrapper handles pairing and attaches credentials to same-origin `/v2/` requests. The page skips DOM storage and service worker registration, sends `haptic`, `logout` and `audio` (`active: true|false`) messages, and stops media on `tars:interrupt`.

Use **+ → Dictate a message** for an editable draft. In **Settings → Advanced → Classic fallback**, tap the mark to talk or hold and release for push-to-talk. Classic capture sends up to 30 seconds of mono 16 kHz PCM16 WAV. Spoken responses are split into sequential requests of up to 240 characters. Ending voice stops local recording/playback, not host work; use **Cancel work** separately. **Settings → Voice** includes local-only mic and clip tests. Use Ctrl/Cmd+K to navigate.

Calendar → Agenda shows local tasks alongside read-only connected events. Expand the calendar status for the host’s time window and source health. Missing or partial provider results are not proof that the day is free.

`npm run test:browser` builds, starts a loopback preview and exercises the UI with intercepted `/v2` responses and synthetic microphone input. Install Playwright Chromium separately or set `CHROMIUM_EXECUTABLE_PATH`. This is not a live-host or physical-device test.
