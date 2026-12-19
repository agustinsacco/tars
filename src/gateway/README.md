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
  `Sec-Fetch-Site: cross-site` is refused. Clients send no cookies and no CORS headers.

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

### `run(text: string, signal: AbortSignal, isPrivate: boolean): Promise<string>`

Runs one owner turn and resolves with the final reply text.

- The gateway runs one turn at a time and does not start the next until this promise settles.
- `signal` fires on cancel, device revocation, timeout (`turnTimeoutMs`, default 15 min) or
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

| Endpoint                    | Auth | Result                                                              |
| --------------------------- | ---- | ------------------------------------------------------------------- |
| `GET /v2/hello`             | no   | `{version:2, host, fingerprint}`                                    |
| `POST /v2/pair/start`       | no   | `{code, name}` → `{id, secret}`; consumes the owner's invite        |
| `POST /v2/pair/claim`       | no   | `{id, secret}` → `{pending:true}` or `{token, deviceId}` (once)     |
| `POST /v2/turns`            | yes  | `{id, text, private?}` → `202 {id, state}`; identical retry → `200` |
| `GET /v2/turns/:id`         | yes  | `{id, state, text}`                                                 |
| `POST /v2/turns/:id/cancel` | yes  | `{id, state, text}`, the real state after a 2 s settle window       |
| `GET /v2/history`           | yes  | `{messages:[{id, role, text, at}]}`, the last 200 shared messages   |
| `GET /v2/devices`           | yes  | `{devices:[{id, name, createdAt, lastSeenAt, current}]}`            |
| `DELETE /v2/devices/:id`    | yes  | `{id, revoked:true}`                                                |

Errors are always `{error: string}`. Statuses: 400, 401, 403, 404, 405, 409, 410, 413, 415,
421, 429, 500 and 503.

### Turn semantics

- Turn ids are chosen by the client: 8–128 characters from `A–Z a–z 0–9 _ -`. They are durable
  idempotency keys. Retrying the same id with the same device, text and privacy returns the
  original receipt. Any change gets `409`.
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
returns the device token exactly once.

Safeguards:

- 10 starts and 120 claims per minute, across all clients.
- After 5 wrong codes in a row, the active invite is burned.
- At most 5 pending pairings at a time. Pairings expire 10 minutes after creation or approval.

Tokens (`tars_dev_` + 256 random bits) and pairing secrets are stored only as SHA-256 digests.
Tokens are accepted only in `Authorization: Bearer`, never in the URL.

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
- **Policy:** the CSP allows `connect-src 'self'` and blocks service workers (`worker-src 'none'`).
