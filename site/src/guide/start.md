---
title: Start
heading: Set up TARS
description: Install TARS, choose a model, connect your phone and say something.
group: Set up
order: 1
steps: true
---

Six steps, on a machine that stays on. You need Node.js 22.19 or newer and a model: a provider account or your own local server.

## Install it

```sh
npm install -g @saccolabs/tars
```

```sh
tars --version
```

<p class="result">A version number.</p>

<details>
<summary>If that didn't work</summary>

- **An engine warning or a syntax error:** run `node --version`. It must be 22.19 or newer.
- **Permission denied:** npm's global folder belongs to another user. Install Node.js with a version manager such as fnm or nvm, then try again. Don't use `sudo`.
- **Command not found:** run `npm prefix -g` and add its `bin` folder to your `PATH`.

</details>

## Choose a model

```sh
tars setup
```

The wizard asks which provider to use and helps you sign in. For your own server, choose a local endpoint and enter its address. Keep the suggested answers for the rest. Answer No to Discord and the dashboard; you can add them later.

<p class="result">“Directories created”, then the next commands to run.</p>

<details>
<summary>If that didn't work</summary>

Check the sign-in with `tars auth status`. To choose again, run `tars model`. [Models](/models/) explains each kind of sign-in.

</details>

## Give it a private address

TARS listens only on its own machine, so your phone needs a private way in. The simplest is [Tailscale](https://tailscale.com/download), on this machine and on your phone, with the same account.

Use this machine's Tailscale name in place of `studio.example.ts.net`. `tailscale status` shows it.

```sh
tars companion setup --url https://studio.example.ts.net
```

```sh
tailscale serve --bg --https=443 http://127.0.0.1:7820
```

> Never give TARS a public address. Don't use Tailscale Funnel or router port forwarding.

<p class="result">“Available within your tailnet”, with your address.</p>

<details>
<summary>If that didn't work</summary>

- **Serve or HTTPS isn't enabled:** open the link that Tailscale prints, then run the command again.
- **Access denied:** run `sudo tailscale set --operator=$USER` once.
- **Something else already uses that address:** choose another port. Use it in both commands, for example `--url https://studio.example.ts.net:8443` and `--https=8443`.
- **You use another private proxy:** send the whole address to `http://127.0.0.1:7820` and keep the `Host` header.

</details>

## Start it and pair your phone

```sh
tars start
```

The first start prepares a few things and can take a minute. Then make a one-time code:

```sh
tars companion pair
```

- **On Android:** install the [TARS app](/phone/), scan the QR code and tap **Check host**. Compare the fingerprint with the terminal, then tap **Matches · Request pairing**.
- **On any other device:** open your private address in the browser and type the code. Compare the fingerprint with the terminal, then choose **Fingerprint matches · Pair device**.

Then approve the request in the terminal.

<p class="result">Chat opens on your phone.</p>

<details>
<summary>If that didn't work</summary>

- **No matching gateway:** TARS isn't ready yet, or it didn't start. Wait a minute and try again. Then check `tars status` and `tars logs`.
- **The phone can't open the address:** check that Tailscale is on, on both devices.
- **No QR code:** make the terminal window larger, or type the code.
- **The code expired:** it lasts two minutes. Run the command again.

</details>

## Say something

Type in Chat:

```text
Remind me in ten minutes to pick up the prints.
```

Open **Calendar** to see the time. Then tell it something about you:

```text
I prefer morning meetings.
```

<p class="result">A <strong>Saved</strong> note under the reply, with <strong>Undo</strong>.</p>

<details>
<summary>If that didn't work</summary>

- **No answer:** check your model with `tars auth status`, then read `tars logs`.
- **An answer, but no Saved note:** a small model can miss a fact. Try “Remember that I prefer morning meetings”.
- **Something else:** `tars doctor` checks this machine and says what to fix.

</details>

## Keep it running

TARS runs in the background until the machine restarts. To start it again by itself, add this line to your schedule once:

```sh
(crontab -l 2>/dev/null; echo "@reboot PATH=$PATH tars start") | crontab -
```

Now add your [voice](/voice/), your [calendar and mail](/accounts/), or [Discord](/discord/).
