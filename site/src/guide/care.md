---
title: Care
heading: Look after TARS
description: Check, update, back up, move, repair and remove TARS.
group: Know
order: 12
---

## Check it

```sh
tars status
```

```sh
tars doctor
```

`status` says whether TARS runs. `doctor` checks the files, extensions, schedule and logs on this machine, and says what to fix. It changes nothing. `tars auth status` shows your model sign-ins.

```sh
tars logs
```

## Update

```sh
tars update
```

It downloads the new version, checks it, installs it and restarts TARS if it was running. You don't need to stop TARS first. If the installation fails, TARS tries to put the old version back. Read the last line to see what happened.

If you use live voice, restart it afterwards:

```sh
tars voice realtime restart
```

After an update, `tars doctor --capabilities` lists every tool, skill and extension that loads. The Android app has [its own update](/phone/#update-it).

## Repair

```sh
tars repair plan
```

```sh
tars repair apply --yes
```

`plan` lists safe repairs that TARS knows, such as file permissions or a broken index. `apply` makes them and checks the result.

## Back up everything

Stop TARS, then put its whole folder in one file. This is the only complete backup: it has your conversations, memory, sign-ins and paired devices. If you set `TARS_HOME`, use that folder.

```sh
tars stop
```

```sh
(umask 077; tar -czf ~/tars-full-backup.tar.gz -C ~ .tars)
```

```sh
tars start
```

To go back, stop TARS and put the folder back with the version of TARS that made it.

> This file isn't encrypted, and it contains your sign-ins and your private life. Move it to an encrypted disk.

## Move to another machine

An export has your memory, schedule, skills, extensions and the model's working chat. It leaves out known sign-ins and keys, paired devices, voice models and the chat history that the app shows. If you want that history too, move the full backup instead.

An export can still contain a secret that you once typed in a chat. Keep it private.

On the old machine:

```sh
tars stop
```

```sh
tars export --output tars-move.tar.gz
```

On the new machine, install the same version or a newer one, then:

```sh
tars import tars-move.tar.gz
```

Now sign in with `tars model`, set your [private address](/start/#give-it-a-private-address), start TARS and pair your devices again. Connect calendar and mail again too. Don't start the old one again: both would run your schedule.

## Run a second TARS

Give each one its own folder and name, and never point two at the same folder:

```sh
TARS_HOME=~/.tars-work tars setup
```

To reach it from your phone, give it its own address and local port:

```sh
TARS_HOME=~/.tars-work tars companion setup --url https://studio.example.ts.net:8443 --port 7821
```

```sh
tailscale serve --bg --https=8443 http://127.0.0.1:7821
```

Then start it:

```sh
TARS_HOME=~/.tars-work tars start --name tars-work
```

Use the same `TARS_HOME` in front of every command for that one. For real separation, use another system user.

## Remove it

```sh
tars uninstall
```

It asks twice, then deletes TARS's folder with your memory and conversations. Afterwards:

```sh
npm uninstall -g @saccolabs/tars
```

Also remove the private address. This turns off everything that this machine serves with Tailscale:

```sh
tailscale serve reset
```
