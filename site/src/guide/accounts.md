---
title: Accounts
heading: Connect your calendar and mail
description: Let TARS read your Google or Microsoft calendar and mail headers, and nothing more.
group: Set up
order: 4
---

TARS can read your calendar and the sender, subject and time of recent mail. It can't read message text, send mail or change your calendar.

You sign in with your own app registration, so no company stands between TARS and your account. It takes about ten minutes, once.

## Set it up

1. Print the steps for your provider. They include the exact redirect address you need.

```sh
tars connect setup google
```

2. Follow them at Google or Microsoft: create a **Web application** with that redirect address.
3. Give TARS the application ID and secret. The terminal asks for them and hides the secret.

```sh
tars connect register google
```

4. In TARS, open **Settings → Tools & connections**. Under Google, enter your primary email address and choose calendar, mail or both. Choose **Prepare secure sign-in**, then **Continue with Google**, and finish in your browser.

For Microsoft, use `microsoft` in place of `google`. It works with personal accounts, such as Outlook and Hotmail, not with work or school accounts.

<p class="result">The account shows as ready.</p>

> Never type a password, secret or sign-in link in a chat. TARS never asks for one there.

## Ask

```text
What's on my calendar tomorrow?
```

```text
Do I have new mail from sam@example.com?
```

TARS reads up to 20 calendar events, or the newest mail from the last seven days. If a provider doesn't answer, it says that the result is incomplete.

Your model sees what TARS reads. If Discord is on, the answer is copied there too.

## Pause, check or disconnect

In **Settings → Tools & connections** you can pause calendar or mail without signing out, or disconnect the account.

```sh
tars connect status
```

```sh
tars connect check google
```

```sh
tars connect disconnect google
```

Disconnecting deletes the sign-in from your machine. To withdraw the permission itself, also remove the app in your Google or Microsoft account settings.

## If it doesn't work

- **Google refuses the redirect address:** Google needs a real domain name. A Tailscale name works; a plain IP address doesn't.
- **It stops after seven days:** your Google app is still in test mode. Connect again, or publish the app.
- **Microsoft refuses the secret:** use the secret's value, not its ID.
