---
layout: ../../layouts/DocLayout.astro
title: Android installation and updates
description: Verify a signed build, pair the native launcher and understand foreground-only behavior.
section: Get Started
---

The Android launcher handles pairing and loads the same private companion UI as a browser. It
requires a running [protocol 2 host](/getting-started/companion). For everyday access without an
APK, open your private HTTPS address in a supported browser.

## Device requirements

- Android 8 or newer, arm64 or x86_64, with a current Android System WebView supporting
  document-start scripts and origin-scoped web messages.
- A system-trusted HTTPS certificate. The origin must resolve **only** to private RFC 1918,
  `100.64.0.0/10` or IPv6 ULA addresses. No public address, redirect, subpath, cleartext fallback or
  certificate override. Join the same private network as the host.

## Install and update

1. On your phone, open [tars.saccolabs.com/tars.apk](https://tars.saccolabs.com/tars.apk). It always
   gives the newest signed build. Every build is also in
   [GitHub Releases](https://github.com/agustinsacco/tars/releases?q=android-&expanded=true) as
   `android-<number>`.
2. To check the file first, open it on a trusted computer instead. Compare it with the
   `tars.apk.sha256` file of the same release, then run `apksigner verify --print-certs tars.apk`.
   The certificate SHA-256 must be:

    ```text
    6abed106173b1cfd84ffef0c1e85aa1377b3b7488b9663a4dadd602bb9d657ac
    ```

3. Open the APK on your phone. Android may ask you to allow installs from your browser.
   The stable app installs alongside the old preview. Pair the stable app once and check your
   history before revoking the old preview device. Drafts and notification settings do not
   transfer between the two apps.
4. For future builds, choose **Settings → Updates → Check for Android updates** or press Back to the
   launcher. Confirm the GitHub check, review the notes, then tap **Download update**.
   Open the download and select **Update**. Android verifies the signature. If Android won't
   update, keep the installed app and confirm the build and signer with your administrator.

Only a confirmed update check contacts the public GitHub release API. It sends no private host
address, pairing token or messages. Your server and Android app update separately.

## Screenshots

After the connected app opens, use the normal Android screenshot controls. Screen recording and
sharing can also capture private conversations. Pairing, QR scanning and the Recents preview
remain protected.

## Pair and use

Run `tars companion pair` on the host. Scan with the launcher or enter the private URL and code
manually. Camera access is optional. [Compare the fingerprint and approve the matching request
locally](/getting-started/companion#pair-one-device-at-a-time). Microphone access is requested on
use; leave it denied to use text only.

The launcher pins the HTTPS leaf public key and stores the bearer and identity encrypted with an
Android Keystore key. The host supplies the page and can use authenticated APIs. Only pair a trusted
host. Leaving the foreground stops media and destroys the page; unsent drafts may be lost. Inbox
isn't an Android push notification service. A workflow build doesn't verify audio, headset routing
or background behavior on your handset.

## Replace or forget a phone

An early **preview** build installs next to the normal app instead of updating. It has no live voice
and cannot update itself. If **Settings → Updates** says that the app is old, install the current
`tars.apk`, pair it once, and remove the preview.

Use Android Back to return to the launcher. **Forget this phone** clears local access; also revoke
it on the host. A renewed certificate doesn't need a new pairing: the host proves that it already
knows your phone. If the host fingerprint changes, verify the change independently, revoke the old
pairing, forget locally and pair again. Never bypass a certificate warning.
