---
layout: ../../layouts/DocLayout.astro
title: Private HTTPS and pairing
description: Connect a browser or Android device to your own host, then manage access locally.
section: Get Started
---

Run [setup](/getting-started/setup) first. Keep the same OS user and `TARS_HOME` for all host
commands. The companion listener is opt-in. It serves the app at `/` and protocol 2 at `/v2/`
on **loopback HTTP**. It does not provision DNS, TLS, firewall rules or private connectivity.

## Choose a private address

Give Tars its own HTTPS origin on your private network with a device-trusted certificate. Do not
include a path, credentials, query or fragment. Restrict access to your devices with private-network
policy. The CLI checks URL format, **not** whether the network is private. Never use a public proxy,
Tailscale Funnel or router port forwarding. Do not repurpose the dashboard or voice relay.

For example, on a host already joined to a tailnet with HTTPS enabled:

```bash
tailscale serve status
```

Check route ownership first. Use your actual tailnet DNS name instead of `studio.example.ts.net`.
If that port is in use, choose a free HTTPS port and include it in both the URL and Serve command.
Don't replace another application's route. Once you've confirmed the route is free:

```bash
tars companion setup --url https://studio.example.ts.net
tars companion migrate
# Review the preview. On existing homes, follow the migration guide first.
tars companion migrate --apply
tars start
tailscale serve --bg --https=443 http://127.0.0.1:7820
tailscale serve status
```

Run migration only while Tars is stopped. [Back up existing homes first](/getting-started/migration). Confirm the private URL in
[Serve](https://tailscale.com/kb/1312/serve) matches the configured origin. `--port` on
`tars companion setup` changes the **local** port; point the proxy to that port too.

For another private TLS proxy, forward the whole origin to `http://127.0.0.1:7820`, preserving
`Host` (including the external port) and `Origin`. Set `X-Forwarded-Proto: https` at the trusted
proxy. Pass authorization and request bodies unchanged, avoid redirects, disable API caching and
sensitive request logging, and allow more than 50 seconds for voice requests. Don't expose the
voice socket or other host services. Android has [additional network checks](/getting-started/android).

## Pair one device at a time

```bash
tars status
tars companion status
tars companion pair
```

1. Run `pair` in an interactive terminal on the host. Keep the single-use QR and code private.
   The invitation expires after two minutes; a new invite replaces the unused one. The QR appears
   only when the whole code fits in the window. Enlarge the window or shrink its text if asked.
2. Open your **private URL**, not this public site. On Android you can scan the QR in the Tars
   launcher instead. Check the URL and **entire fingerprint** against the terminal before submitting
   the code. For the browser, enter the eight characters without the dash.
3. Match the request ID and device name on both screens. Approve in the terminal only if they
   match. Decline unexpected requests. Keep the device open until Chat appears.
4. In a personal conversation, type “Remind me in ten minutes to pick up the prints.” Confirm the
   time in Calendar. To test your model too, ask a simple question. [Add speech](/getting-started/voice)
   only after text works.

By default, each tab has its own session. Optionally trust a personal browser for up to 30 days.
This uses a Secure, HttpOnly cookie shared by HTTPS ports on the same hostname. Do not opt in
on a shared computer or when another service on that host is untrusted. Closing the tab is
**not** revocation. If you sign out offline, revoke the browser on the host too.

## Continue a conversation

The app, voice and Discord are one conversation with the same tools. A turn you start on one appears on the others while it runs, with its thinking, tool calls and reply, and you can stop it from any of them. By voice, a change waits: a card shows exactly what will run, and you approve or decline it here or on Discord. Only the final answer is spoken. **Settings → Activity** shows tool counts, time to first text and reported cache reuse for your last personal Core response. Private turns cannot call tools. A turn with attached files can, so attach only material you trust.

Open **Chat** to see the same owner timeline on your paired devices. Search for a phrase,
load older messages or start voice with the microphone. Tars can summarize older model context without resetting
the transcript. During a turn, watch the reply appear or choose **Cancel work**. Reopening checks
the status of a pending personal turn instead of sending it again.

Text drafts stay on the device, not the host. A temporary browser session keeps them only in its
tab. Trusted browsers store them in local site storage. Private drafts and attachments do not resume.

Attach up to four items. The app prepares photos and document text locally, then sends the
prepared content to your configured reasoning model. Choose a local vision model for private
image analysis. Personal history retains the filenames and answer, not the original files.
The answer can quote sensitive content. Use private mode if you do not want a saved conversation.

## Recover or revoke access

Use `tars companion status` to find the device ID, then run `tars companion revoke DEVICE_ID`
with that value. Revoke lost devices even if they appear offline. Revocation blocks further access
and cancels that device's queued and running turns; it cannot undo completed work.

To close the listener, run `tars companion disable` then `tars restart`. Pairings survive disablement.
Remove only your own private proxy route separately. If an identity changes unexpectedly, stop and
verify the host before pairing again.

## Troubleshooting

- **No matching gateway:** check `tars status`, `tars logs`, home and port. Restart after setup.
  `tars companion status` reports saved configuration and devices, not reachability.
- **421 or 403:** verify the proxy preserves the original host and same-origin requests. Check that
  `/v2/hello` on the private origin reports version 2 and the same fingerprint as your terminal.
- **App not installed:** use a package with `dist/web` or [rebuild](/getting-started/installation).
- **Expired invite or revoked device:** start a fresh pairing; don't copy a token to another device.
