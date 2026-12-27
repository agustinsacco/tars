---
title: Phone
heading: TARS on your phone
description: Install and update the Android app, use TARS in any browser, and replace or lose a phone safely.
group: Set up
order: 2
---

The Android app gives you Chat, live voice and reminders, connected straight to your own machine. On an iPhone or a computer, open your private address in the browser: it's the same TARS.

![Chat on a phone. A question from Discord and one from the phone, each with its answer, in the same conversation.](../assets/phone-conversation.webp)

## Install the app

1. On your phone, open [tars.saccolabs.com/tars.apk](https://tars.saccolabs.com/tars.apk). This link always gives the newest signed build.
2. Open the file. Android may ask you to allow installs from your browser.
3. On your machine, run:

```sh
tars companion pair
```

4. In the app, choose **Scan invite QR**, or type the address and the code. Tap **Check host**.
5. Compare the fingerprint with the terminal, then tap **Matches · Request pairing**.
6. Approve the request in the terminal.

You need Android 8 or newer, and the same private network as your machine.

## Update it

Open **Settings → Updates** and choose **Check for Android updates**, then **Download update**. Open the downloaded file and choose Update. Don't uninstall the old app first: updating over it keeps you paired.

If **Settings → Updates** says that this is an old version of the app, install the newest one from the link above, pair it once and remove the old one.

The app and TARS on your machine update separately. See [Care](/care/#update) for the machine.

## Use a browser

Open your private address, type the code from `tars companion pair`, compare the fingerprint and choose **Fingerprint matches · Pair device**. A browser stays signed in for that tab only, or for up to 30 days if you choose to trust it. Trust only a device of your own.

Your browser can also install TARS as an app, from its own menu.

## Lost or replaced phone

List your devices, then end access for the one you lost:

```sh
tars companion status
```

```sh
tars companion revoke <id>
```

This works even when the phone is off. A paired device has your full access, so do this first.

To remove TARS from a phone you still have, choose **Forget this phone** in the app, then revoke it on your machine too.

## If the phone can't connect

- Check that the private network is on, on both sides.
- Run `tars status` and `tars companion status` on your machine.
- A renewed certificate doesn't need a new pairing. If the fingerprint itself changed and you didn't move or reset TARS, stop and find out why before you pair again.

## Check the file

You can compare the file with these values before you open it. `apksigner verify --print-certs tars.apk` prints the certificate.
