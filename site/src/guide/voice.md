---
title: Voice
heading: Talk to TARS
description: Set up local speech, start a live conversation, choose a voice and tune how TARS listens.
group: Set up
order: 3
---

Voice runs on your own machine. TARS hears you while you talk, answers in sentences, says what it's checking, and stops when you interrupt.

Pair your phone and try a typed message first.

## What it needs

- Linux on x86-64, with Python 3.12 as `/usr/bin/python3`, its `venv` package, `curl`, Bubblewrap and a systemd user session.
- 10 GB of free disk and 10 GiB of free memory.
- A normal processor works. An AMD graphics card with the Mesa Vulkan driver is faster.

On other machines, type or dictate with your phone's keyboard.

## Turn it on

1. In TARS, open **Settings → Advanced → Speech services**. Turn on **Allow verified downloads** and choose **Install and start speech**. This gives TARS a voice.
2. Open **Settings → Voice → Voice infrastructure**. Choose **CPU** if you aren't sure, accept the download and choose **Download & enable Live**. It's about 5 GB.
3. Open **Chat**, tap the microphone and talk.

The same steps from a terminal:

```sh
tars voice setup
```

```sh
tars voice realtime install --yes cpu
```

```sh
tars voice realtime status
```

<p class="result">The status says <code>"ready":true</code>.</p>

## Talk

![Live voice on a phone. The screen says Hearing you, and shows the words as they are spoken.](../assets/live.webp)

- **Start:** tap the microphone in **Chat**. There's no wake word, and TARS never listens in the background.
- **Interrupt:** just talk. A bark or a door doesn't stop TARS; words do.
- **Say “stop”:** TARS goes quiet and drops what you asked for out loud.
- **Keep going:** you can ask for something else while it works. You still get the first answer.
- **End:** tap **Stop audio**. The screen stays on until you do.

Your main model answers, with the same conversation, memory and tools as Chat. A small local model greets you and keeps you company while it works.

Voice can look things up by itself. If you ask for a change, a card shows exactly what will run, and you approve it on the screen or on Discord. Shell commands aren't available by voice, and a fact that you say waits in **Inbox**. Speech is easy to mishear.

## Choose a voice

Open **Settings → Voice → Voice Studio**. Pick a voice, listen to it and save it. It applies on all your devices.

On an AMD Strix Halo machine with rootless Podman, you can also describe a voice in your own words, such as “warm, understated, with short pauses”.

## Tune it

| If TARS…                | Change                                                           |
| ----------------------- | ---------------------------------------------------------------- |
| cuts you off            | A longer pause in **Settings → Voice → Listening & recognition** |
| mixes up languages      | Choose English or Spanish there                                  |
| speaks too fast or slow | Speaking speed in **Settings → Voice**                           |
| talks too much          | Reply length in **Settings → Assistant**                         |

## If it doesn't work

- **The microphone button says why it can't start.** Read that first.
- Run `tars voice realtime status`. If it isn't ready, run `tars voice realtime restart`.
- **Settings → Activity → Diagnostics** shows the timing of each step on this device.
- Without live voice, **Settings → Advanced → Classic fallback** offers a simpler tap-and-talk mode.

After you update TARS, live voice restarts with the new version the next time you restart it: `tars voice realtime restart`.
