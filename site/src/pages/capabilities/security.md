---
layout: ../../layouts/DocLayout.astro
title: Security Model
description: Implemented controls, trust boundaries, and known limitations.
section: Capabilities
---

Tars keeps its workspace local and adds defensive checks around common ingress, process, web, log,
dashboard, and archive paths. These controls reduce risk; they do not make an AI agent a security
boundary.

## Companion trust boundary

- **Private route:** the gateway listens on loopback. You operate DNS, private network access and
  TLS termination. The proxy and host can see traffic, including audio and device credentials.
  Don't log bodies or authorization headers. Host and same-origin checks do not make a public route
  safe. Serve only the bundled app and API at this origin, never untrusted content.
- **Owner devices:** [pair locally](/getting-started/companion) with a two-minute, one-use invite,
  fingerprint comparison and explicit host approval. Each device gets a long-lived bearer token,
  not a guest role. It can read personal data, edit schedules and memories, and revoke other devices.
  The gateway stores token digests. Protect the browser tab, Android device and the host user account.
- **Storage:** browser credentials are in `sessionStorage`, accessible to scripts on that origin.
  Android keeps the credential encrypted with a Keystore key and adds it in native code; the trusted
  host page can still make authenticated calls. Revoke lost devices from the terminal. Closing a tab,
  forgetting a phone or disabling the listener doesn't revoke host access.
- **Personal conversation:** the gateway stores shared messages locally. Personal model turns can
  use the owner session, recalled facts and requested account data. Normal messages can also feed
  memory review. A paired phone is not an isolated identity from your other owner channels.
- **Private conversation:** turns skip shared history, recall, tools and memory writes. The gateway
  retains turn state and a keyed digest for duplicate detection. Private replies are held in memory
  for the originating device for up to 30 minutes after completion, or until revocation or restart.
  This does not change provider retention, hide traffic from the proxy or make other app screens private.
- **Speech:** the optional [voice process](/getting-started/voice) handles audio on the Linux host
  over a private socket. It is a same-user process, not a sandbox. Transcribed text can still go to
  a cloud language model. Microphone access is not authentication.

## Other host controls

- **Discord ownership:** every accepted message must match the preconfigured owner ID. With no owner
  ID, all Discord messages are ignored; inbound messages never establish or replace trust.
- **Lane relay:** on by default when Discord is configured. Agents on the owner's paired machines can send Tars messages that
  run with the owner's full authority. The only gate is the OS: the socket is mode 0600 in a 0700
  directory, so only the Tars user can connect. Remote lanes reach it through Phosphor
  `machine exec`. Origin fields are asserted by the caller and recorded, not verified. The relay attempts
  Discord mirrors when connected. Operations are audited without message text, and hop, loop, queue
  and rate limits apply. Turn it off with `channels.laneRelay.enabled: false` in
  `config.json`. See [Lane relay](/cli/lane-relay).
- **Attachments:** the Discord CDN source, filename, declared and streamed size, download time, and
  local destination are constrained.
- **Configuration:** external data is schema-validated; numeric values are bounded; exported
  environment variables are not overwritten by `.env`.
- **MCP:** missing or invalid enablement denies all extensions. Subprocess environment variables are
  minimized and explicitly allowlisted; working directories and timeouts are bounded.
- **Web fetch:** only public HTTP(S) destinations are allowed. Private, loopback, and non-HTTP targets
  are rejected across redirects, with time and response-size limits.
- **Logs and events:** common sensitive tool arguments and output are redacted.
- **Dashboard:** disabled by default, loopback-bound, requires a non-default password of at least 16
  characters, is rate-limited, and uses constant-time Basic authentication. File APIs enforce
  real-path containment and deny credential files.
- **Backups and maintenance:** exports exclude known credential files and redact recognized JSON
  keys on a best-effort basis. Import and refresh validate staged content and use atomic replacement
  with rollback. Update validates the package before installation and attempts to reinstall the prior
  version if a later step fails. Uninstall rejects broad or unmarked targets.
- **State writes:** session compression and task writes preserve valid prior data on failure; task
  storage coordinates across processes.

## Explicit limitations

- Tars and its extensions run with the OS user's authority. There is no filesystem, shell, network,
  or process sandbox.
- Model output and prompt instructions are not trusted authorization decisions.
- Redaction is not comprehensive DLP and cannot retract data already sent to a provider or external
  tool.
- Tars does not provide prompt-injection immunity, model rollback detection, signed extensions, or
  human confirmation for every destructive operation.
- A local workspace does not imply local inference. Cloud providers and Discord receive data sent to
  them.
- Basic authentication is not a substitute for TLS or a trusted network boundary.

## Deployment guidance

Run Tars as a dedicated least-privilege user. Keep `~/.tars/.env` owner-readable only. Review each
skill and extension, maintain strict enablement, and avoid granting administrator credentials.
Keep the dashboard and local inference on loopback and use authenticated tunnels for remote access.
Treat backup archives as sensitive, test restoration, and monitor logs for denied access and
repeated failures.

For high-risk commands, enforce authorization and confirmation outside the model—for example with
OS permissions, `sudoers` rules, a constrained wrapper, or a separate approval service.
