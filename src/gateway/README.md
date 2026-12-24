# Gateway (`src/gateway/`)

Owner gateway for the web app and the Android app (a React Native WebView that loads the same
web bundle). It owns enrollment, device tokens, revocation, turns, shared history and static
assets. Every other authenticated `/v2` endpoint is forwarded to an injected `handle` callback.

## Network model

- `GatewayServer` listens on **loopback only** (`127.0.0.1` or `::1`; other addresses throw).
  The default port is `DEFAULT_GATEWAY_PORT` (7820).
- A **private HTTPS reverse proxy** run by the host (for example `tailscale serve` on the tailnet,
  never Funnel) terminates TLS and forwards to the loopback port. The gateway does not handle TLS.
- The proxy must keep the original `Host` header, and that name must appear in `allowedHosts`.
  Requests with any other `Host` get `421` (DNS rebinding guard). Loopback names are always
  allowed for local use.
- `Strict-Transport-Security` is sent only when the proxy sets `X-Forwarded-Proto: https`.
- API requests that carry `Origin` must be same-origin (`https`, or `http` on loopback).
  `Sec-Fetch-Site: cross-site` is refused. The gateway grants no CORS access.
- Use a dedicated HTTPS hostname for trusted browser sessions. **Cookies span ports**: every
  other HTTPS service on the same hostname and the private proxy must be trusted, even though
  the gateway binds a session to the exact `Host` (including port). Do not log cookies or
  authorization headers. Preserve `Host`, `Origin`, `X-Tars-Trusted` and browser fetch metadata;
  if the proxy sends `X-Forwarded-Proto`, overwrite it with the actual external scheme.

## Wiring (parent integration)

```ts
import { GatewayServer } from './gateway/index.js';

const gateway = new GatewayServer({
    home: getTarsHome(),
    run, // GatewayRun
    handle, // GatewayHandle
    port: DEFAULT_GATEWAY_PORT,
    allowedHosts: ['stark.example-tailnet.ts.net'],
    log: (message) => logger.info(message)
});
await gateway.start();
// on shutdown
await gateway.stop();
```

### `run(text, signal, isPrivate, effect?, voice?, live?): Promise<string>`

Runs one owner turn and resolves with the final reply text.

- The gateway runs one turn at a time and does not start the next until this promise settles.
- `signal` fires on cancel, device revocation, timeout (`turnTimeoutMs`, default 60 min) or
  shutdown. Stop streaming, tools and subprocesses when it fires. A reply that arrives after
  abort is thrown away.
- `isPrivate === true`: do not read or write shared history, durable memory or other persistent
  state, and do not log the text.
- On rejection the turn becomes `failed` with a generic notice. The error goes to `log` only.
  For private turns, the log line has the turn id only.

### `handle(method, path, body, context): Promise<unknown>`

Serves every authenticated `/v2` request the gateway does not own.

| Argument  | Value                                                                                |
| --------- | ------------------------------------------------------------------------------------ |
| `method`  | Upper case, for example `GET`, `POST`, `PATCH` or `DELETE`                           |
| `path`    | Raw pathname, starting with `/v2`, query string removed                              |
| `body`    | `undefined`, parsed JSON (`application/json`), or `Buffer` (`audio/wav`, max 10 MiB) |
| `context` | `{ deviceId, signal }`; `signal` aborts on disconnect, revocation or shutdown        |

| Result                              | Response                                           |
| ----------------------------------- | -------------------------------------------------- |
| JSON-serializable value             | `200` JSON                                         |
| `Buffer`                            | `200` `audio/wav`                                  |
| `undefined`                         | `404 {error:"Not found"}`                          |
| `throw new GatewayError(status, m)` | `status {error:m}`                                 |
| `throw new Error(m)`                | `400 {error:m}` (message capped at 300 characters) |
| any other throw                     | `500 {error:"Internal error"}`, logged             |

If the device is revoked while `handle` runs, the result is dropped and the client gets `401`.
The fourth `context` argument is in addition to the three-argument contract. Handlers may ignore it.

## Endpoints owned by the gateway

| Endpoint                    | Auth   | Result                                                                                                                        |
| --------------------------- | ------ | ----------------------------------------------------------------------------------------------------------------------------- |
| `GET /v2/hello`             | no     | `{version:2, host, fingerprint, trustedSessions?}`                                                                            |
| `POST /v2/pair/start`       | no     | `{code, name}` → `{id, secret}`; consumes the owner's invite                                                                  |
| `POST /v2/pair/claim`       | no     | `{id, secret}` → pending or one-time issuance (see below)                                                                     |
| `POST /v2/pair/proof`       | no     | `{device, nonce}` → `{proof}`; shows a paired phone that this is still its host (see below)                                   |
| `GET /v2/session`           | cookie | `{deviceId}` for a valid trusted browser session                                                                              |
| `POST /v2/turns`            | yes    | `{id, text, private?, voice?, attachments?}` → `202 {id, state}`; identical retry → `200`                                     |
| `GET /v2/turns/:id`         | yes    | `{id, state, text, partial?, activity?, tools?, speech?, metrics?}`                                                           |
| `POST /v2/turns/:id/cancel` | yes    | `{id, state, text}`, the real state after a 2 s settle window. Any device can cancel any shared turn.                         |
| `POST /v2/events`           | yes    | `{epoch?, after, wait?}` → `{epoch, seq, reset, turns}` (see Live updates)                                                    |
| `POST /v2/approvals/:id`    | yes    | `{decision: 'approve'\|'decline'}` → `{ok:true}`, or `410` if it was answered or expired                                      |
| `GET /v2/history`           | yes    | `{messages:[{id, role, text, at, tools?, origin?, from?, outcome?}], more}`, the last 200 shared messages                     |
| `POST /v2/history`          | yes    | `{before?, query?}` → `{messages, more}`. Use the oldest returned message ID as the next cursor. Query limit: 200 characters. |
| `GET /v2/activity`          | yes    | Reported worker names and states only. No prompts, commands or worker results.                                                |
| `GET /v2/devices`           | yes    | `{devices:[{id, name, createdAt, lastSeenAt, current}]}`                                                                      |
| `DELETE /v2/devices/:id`    | yes    | `{id, revoked:true}`                                                                                                          |

Errors are always `{error: string}`. Statuses: 400, 401, 403, 404, 405, 409, 410, 413, 415,
421, 429, 500 and 503.

### Live updates

`POST /v2/events` returns every shared turn that changed after `after`, whichever surface sent it:
its text, origin, state, `thinking`, `activity`, `partial`, `steps`, `approvals` and `reply`. A turn is
always sent whole, so the newest copy replaces the older one.

- Read once without `epoch`. Then send the last `epoch` and `seq` with `wait: true`. The host answers at
  once when something changed, otherwise after 8 seconds.
- `reset: true` means the host restarted or the client fell too far behind. Replace the local turns and
  read history again.
- A device can hold six requests. More get `429`. Revocation ends a held request with `401`.
- It is a request, not a stream, because the Android network bridge returns complete responses only.
- `steps` has every tool call with a label, `detail` and `preview`. The harness redacts and shortens
  them. Personal results have no preview. Reasoning text is never sent.
- Private turns never appear here.

`outcome` in history is `failed` or `cancelled`, on the owner's message of a turn that ended without a
reply. `origin` is absent for turns typed in the app. Turns from other surfaces belong to an internal
`host` device that is revoked from the start and never listed.

### Turn semantics

- Turn ids are chosen by the client: 8–128 characters from `A–Z a–z 0–9 _ -`. They are durable
  idempotency keys. Retrying the same id with the same device, text and privacy returns the
  original receipt. Any change gets `409`.
- A turn can include up to four `{name, mime, data}` attachments. Data is base64 of JPEG, PNG
  or UTF-8 text. Limit: 4 MiB decoded total, 2 MiB per image, 64 KiB of text combined.
  Do not combine attachments and voice. The model sees the payload only for this turn.
  Shared history may have `files: [{name,mime}]`. The answer can quote the supplied material.
- While running, `live.update` projects cumulative answer text and current activity for polling, and to
  the shared turn log.
  These temporary updates are not final receipts. Reconnect with the same turn ID. Never resubmit
  after an unknown outcome. Cancellation and revocation discard the preview. A tool call
  clears speculative text. The submitting device can retrieve its last completed personal
  Core turn's timings, tool count and provider token totals. Metrics stay in memory only.
- A conversational frontend supplies `voice: {transcript, instructions}`. The transcript must
  equal `text`. Instructions are untrusted suggestions (up to 1,000 characters), not part of
  the saved conversation or a grant. Speech gets the `spoken` authority: it can look
  things up, and a change waits for approval.
- Authenticated `GET /v2/realtime/intelligence` returns settings, presets and version metadata. POST accepts only a revision-checked save, restore or fixed synthetic planner test. Custom instructions are private. Do not log request or response bodies. The personal settings screen does not appear in private mode.
- Live Talk checks `GET /v2/realtime/status` for `stream: 2` and `available: true`. After explicit microphone consent, authenticated POSTs to `/v2/realtime/start` with `{consent:true,stream:2}` then `/v2/realtime/ticket` create the lane and issue a single-use ticket valid for ten seconds. A client connects to `/v2/realtime/socket` on the same origin without a query or subprotocol. The gateway checks the Host and exact Origin. The first message must be `{id,ticket}` within five seconds. Wait for `{ready:true}`. The stream does not authenticate via ambient cookies. Never put credentials, tickets or audio in a URL or log.
- Stream `{seq,pcm,muted}` in sequence from zero, at most six outstanding. Each message carries 3,200 mono 24 kHz PCM16 samples encoded in base64. Replies are ordered `{seq,pcm:"",ms,speaking,partial?,final?,skipped?}`. Zero muted frames. Submit only final speech as a shared turn with `voice:{live:true,transcript:text,instructions:""}`. Set `voice.overlap:true` when the owner spoke over a reply or did not hear all of it. The model is told; it changes no permission and is part of the retry digest. Up to three Live turns run beside one typed turn. While a Live turn works, `GET /v2/turns/:id` adds `speech: [{text, progress?}]` for the device that spoke: what to read aloud so far, in order. The list only grows. `progress` lines say what TARS is doing and are stale once an answer part follows. The client may hold six additional unsent frames. It stops on overflow, 800 ms of local queue age or 1,600 ms of outstanding frame age. Never resend a frame. Only the active lane may stream. The gateway processes one engine step at a time. The phone can continue sending while waiting for replies. End with `POST /v2/realtime/stop {id}` or close the socket. Device expiry, revocation, malformed packets, sustained backpressure and disconnects end the lane. Use Classic when the stream version differs. `GET /v2/realtime/setup` shows service status. POST only closed setup actions.
- Authenticated `GET /v2/studio/status` lists runtimes, voices and saved settings. POST
  `install` (explicit consent), `load`, `profile` or `test` under the same prefix.
  POST `stream` with `{text, preview?}` (up to 240 characters, optional unsaved profile).
  Pull with POST `next` or interrupt with POST `cancel`, passing `{id}`. Each response
  is `{id, pcm, done}`: base64 24 kHz mono signed 16-bit little-endian samples. IDs are
  device-bound. Never retry a consumed packet or replay partially audible speech.
- A turn is admitted (`202`) only after it is committed to SQLite. Shared turns write the user
  message to history in the same transaction. The assistant reply is added only when the turn
  reaches `done`.
- On startup, any `queued` or `running` turn left by the previous process is marked `failed`
  ("Interrupted by a host restart. It was not retried."). It is never run again.
- **Private turns**: the text and reply are kept only in memory. They are visible only to the
  device that sent them (other devices get `404`) and are dropped 30 minutes after the turn ends,
  on revocation and on restart (then `410`). SQLite stores only an HMAC idempotency digest and
  the state.

## Enrollment and owner-local control

Owner authority comes from the filesystem. `gateway-owner.ts` opens the same owner-only database
(`<home>/data/gateway/gateway.sqlite`, file mode 0600 in a 0700 directory owned by the user)
from the TUI/CLI process:

- `createPairingInvite(home)` → `{code: 'XXXX-XXXX', expiresAt, fingerprint}`. The code is
  single use, lasts two minutes, has 40 random bits, and replaces any older code.
- `listPendingPairings(home)`, `approvePairing(home, id)`, `declinePairing(home, id)`. The app
  shows its pairing `id` so the owner can match it.
- `listGatewayDevices(home)`, `revokeGatewayDevice(home, id)`, `getGatewayFingerprint(home)`.

Flow: owner runs the invite command → app `GET /v2/hello` (compare fingerprint) →
`POST /v2/pair/start` → poll `POST /v2/pair/claim` → owner approves on the TUI → the next claim
returns `{token, deviceId}` exactly once by default; earlier polls return `{pending:true}`.

Safeguards:

- 10 starts and 120 claims per minute, across all clients.
- After 5 wrong codes in a row, the active invite is burned.
- `/v2/pair/proof` answers only for an active bearer device, found by a keyed lookup, never by its
  token. It issues nothing. 60 requests per minute. Unknown and revoked devices get the same 404.
- At most 5 pending pairings at a time. Pairings expire 10 minutes after creation or approval.

Bearer tokens (`tars_dev_` + 256 random bits), cookie credentials and pairing secrets are stored
only as SHA-256 digests. Credentials are never accepted in URLs.

### Optional trusted browser or installed web app

By default web pairing still returns a tab-scoped bearer; Android still uses its native broker.
`GET /v2/hello` advertises `trustedSessions: true` only on configured non-loopback hosts where
`X-Forwarded-Proto` is absent or `https`. Only offer trust on a secure HTTPS page.

- With explicit opt-in, `POST /v2/pair/claim` adds `X-Tars-Trusted: enroll`. After owner approval
  it returns `{trusted:true, deviceId}` instead of a bearer. The separate random credential is set
  as a host-only `__Host-tars` cookie (`Path=/; HttpOnly; Secure; SameSite=Strict`). It expires
  after 30 days from issue on both browser and host, without sliding renewal.
- Cookie-authenticated requests must supply `X-Tars-Trusted: <deviceId>`. Require same-origin
  fetch metadata when present, and an exact matching HTTPS `Origin` for every non-GET request,
  including enrollment. An explicit `Authorization` header never falls back to a cookie.
- The browser stores only the device ID and host fingerprint as a restore marker. Relaunch checks
  the fingerprint, then `GET /v2/session` → `{deviceId}` before showing the app. API traffic is
  never cached or queued by the service worker. A missing marker disables automatic restore.
- Signing out forgets the marker across tabs and, when connected, revokes the current device via
  `DELETE /v2/devices/:id`, which expires its cookie. If revocation cannot be confirmed, **clear
  site data and revoke the device on the host**. Offline logout cannot invalidate a server-side
  credential; the app does not replay the deletion on reconnect.

Revocation, whether through the API or `revokeGatewayDevice`:

- New requests from the device fail immediately.
- In-flight `handle` calls are aborted and their results replaced with `401`.
- The device's queued and running turns are cancelled.
- Its private replies are dropped.

A running gateway notices CLI revocations through SQLite `data_version` polling within about one
second.

## Static web bundle

The app is served from `dist/web` in packaged builds, otherwise from `apps/web/dist` in a source
checkout (`resolveWebRoot`). The build must copy the web bundle into `dist/web`. If neither
exists, the gateway serves an explicit `503` "not installed" page.

- **Paths:** encoded separators, dot segments, hidden files and symlinks that resolve outside
  the root are refused.
- **Routing:** unknown extensionless paths fall back to `index.html`.
- **Caching:** `/assets/*` is immutable; everything else is `no-cache`.
- **Policy:** the browser CSP allows same-origin connections, the exact WebSocket origin when configured, and same-origin workers (`worker-src 'self'`).

## Live playback and follow-ups

Playback events link to a turn ID. Pending, preparation, waiting for speech, fallback, web or native start, drain, failure and cancellation are distinct. The Android bridge can confirm the AudioTrack playback head. Older builds estimate the drain. Neither a start nor a drain proves audible sound. No PCM, subject or transcript is part of these events.

A date follow-up needs the immediately preceding successful single read on the same device within 120 seconds. A mail result is withheld from later inference. The host checks the new request and enabled operations again.
