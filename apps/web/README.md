# Tars companion

Build from this directory in a checkout (the mark comes from `site/public/logo.png`):

```sh
npm ci --ignore-scripts
npm test
npm run build
```

Serve **all** of `dist/` at `/` on the private HTTPS host alongside `/v2/*`. Serve `/capture.js` as JavaScript; the microphone requires same-origin AudioWorklet loading and microphone permission. Fonts, scripts and images are bundled locally. Do not cache API responses. No provider credentials or public gateway are required by the client.

Web pairing compares the host fingerprint and waits for terminal approval. The bearer and outstanding non-private turn ID are tab-scoped (`sessionStorage`); private conversation text and drafts are in memory. Only audio preferences use `localStorage`. On Android, set `window.__TARS_MOBILE__ = true` before the bundle runs. The wrapper handles pairing and attaches credentials to relative requests; the only outbound bridge messages are JSON `haptic` and `logout` events.

Tap the mark to talk, hold and release for push-to-talk, or use **+ → Dictate a message** for an editable draft. Ending voice stops local recording/playback, not host work; use **Cancel work** separately. **Settings → Voice & touch** includes local-only mic and clip tests. Use Ctrl/Cmd+K to navigate.

`npm run test:browser` builds, starts a loopback preview and exercises the UI with intercepted `/v2` responses and synthetic microphone input. Install Playwright Chromium separately or set `CHROMIUM_EXECUTABLE_PATH`. This is not a live-host or physical-device test.
