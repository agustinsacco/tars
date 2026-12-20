---
layout: ../../layouts/DocLayout.astro
title: Android APK preview
description: Verify a test build, pair the native launcher and understand foreground-only behavior.
section: Get Started
---

The Android launcher handles pairing and loads the same private companion UI as a browser. It
requires a running [protocol 2 host](/getting-started/companion). For everyday access without a
test APK, open your private HTTPS address in a supported browser.

## Device requirements

- Android 8 or newer, arm64 or x86_64, with a current Android System WebView supporting
  document-start scripts and origin-scoped web messages.
- A system-trusted HTTPS certificate. The origin must resolve **only** to private RFC 1918,
  `100.64.0.0/10` or IPv6 ULA addresses. No public address, redirect, subpath, cleartext fallback or
  certificate override. Join the same private network as the host.

## Obtain and verify a preview

1. Open [Android APK workflow runs](https://github.com/agustinsacco/tars/actions/workflows/android.yml).
   Choose a successful **preview** build from a trusted revision. Check the repository, branch and
   commit, not just the artifact name. Avoid unreviewed pull request builds.
2. Download `tars-android-preview` under **Artifacts** and unzip it. GitHub may require sign-in;
   preview artifacts expire after seven days. If none is available, a maintainer can run **Android
   APK** with **release** unchecked. This is not a permanent download or a production release.
3. In the extracted directory, verify the checksum. Stop if verification fails. A checksum beside
   the APK checks file integrity, not the publisher's identity.

```bash
sha256sum -c tars-preview.apk.sha256
```

4. Install `tars-preview.apk` on a test device, or use `adb install tars-preview.apk` from a trusted
   development machine. The non-debuggable `.preview` app uses a disposable signing key. Revoke
   the previous pairing and uninstall the old preview before replacing it. Don't use preview builds
   with production data. See the [native build and signing notes](https://github.com/agustinsacco/tars/tree/main/apps/mobile).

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

Use Android Back to return to the launcher. **Forget this phone** clears local access; also revoke
it on the host. If the host identity or TLS key changes, verify the change independently, revoke
the old pairing, forget locally and pair again. Never bypass a certificate warning.
