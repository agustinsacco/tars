# Tars companion

## Development preview

Open `/dev/` on the same paired HTTPS origin. The orange DEV badge identifies the conversation-first interface. Use the same tab for a tab-only pairing. The preview is **not a sandbox**: it shares the host, authorized accounts, conversation, preferences and personal draft. Avoid editing a draft in two tabs. Return to `/` for the regular layout. There is no separate API, authentication bypass, server process or hot reload.

Build from a full repository checkout. The review UI imports the same pure command vocabulary as the host from `src/companion/personality.ts`. A standalone web-only source archive must include that file at the same relative path.

For a checkout with this change, the gateway's existing app-shell fallback serves `/dev/`. To stage it separately on a compatible older host, run `npm run build:dev --prefix apps/web` from the repository root. Optionally set `VITE_PREVIEW_VERSION` to the verified target version before building. This is a build label, not version discovery. Serve the generated `apps/web/dist/dev/index.html`, `assets/`, `capture.js` and `tars-192.png` under the installed web root's `dev/` directory. Keep the host index unchanged. Publish immutable assets before switching the preview index. Do not expose Vite, change allowed origins or point the preview at another server. Normal builds replace the output directory.

The preview keeps microphone consent next to the composer. Selecting the mic starts streaming only in a ready personal session. Use **Type** to stop audio and return to the draft. **Mute mic** sends silence; **Mute replies** affects playback only. Private voice uses a separate tool-free path. When personal streaming is unavailable, check **Voice** or explicitly choose the fallback in **Advanced**. The **Updates** section links to release notes and signed Android downloads. The native update checker still requires the signed app.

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

Tap the mark to talk, hold and release for push-to-talk, or use **+ → Dictate a message** for an editable draft. Capture sends up to 30 seconds of mono 16 kHz PCM16 WAV. Spoken responses are split into sequential requests of up to 240 characters. Ending voice stops local recording/playback, not host work; use **Cancel work** separately. **Settings → Voice & touch** includes local-only mic and clip tests. Use Ctrl/Cmd+K to navigate.

Calendar → Agenda shows local tasks alongside read-only connected events. Expand the calendar status for the host’s time window and source health. Missing or partial provider results are not proof that the day is free.

`npm run test:browser` builds, starts a loopback preview and exercises the UI with intercepted `/v2` responses and synthetic microphone input. Install Playwright Chromium separately or set `CHROMIUM_EXECUTABLE_PATH`. This is not a live-host or physical-device test.
