---
layout: ../../layouts/DocLayout.astro
title: Local voice
description: Add speech recognition and spoken replies to the paired app on a Linux host.
section: Get Started
---

[Pair and test text](/getting-started/companion) first. Voice uses an optional local Python
service. The phone or browser sends recorded audio to your host over the same private HTTPS origin.
The service transcribes it, and can synthesize a short reply. The language model is separate: a
cloud model may receive the transcript and context. There is no automatic cloud speech fallback.

## Set up speech

Open **Settings → Advanced → Speech services**. Review the download and choose **Install and
start speech**. On Linux x86-64 with Python 3.10–3.12, venv and a systemd user manager, Tars installs
verified Whisper small and Piper Lessac files for this user. Allow 2 GB free. An existing external
service keeps its own auto-start policy. You can also run:

```bash
tars voice setup
tars voice status
tars voice test
```

## Choose a speaking voice

On supported AMD Strix Halo hosts with rootless Podman and crun, open **Voice Studio**.
Select **CustomVoice** for a preset or **VoiceDesign** for instructions such as “Speak slowly
with a warm, understated tone.” Review the download, install, load, preview, then save.
The profile applies across devices. The seed helps repeat a reading but does not guarantee a
fixed speaker across sentences. Changing voices does not change the reasoning model or permissions.

```bash
tars voice studio status
tars voice studio install design --yes
# Check status until the download finishes, then:
tars voice studio load design
# Wait until active, then:
tars voice studio use design "Warm, understated English with short pauses." 42
tars voice studio test
```

Review the [runtime and licenses](https://github.com/agustinsacco/tars/blob/main/services/voice/gufo.md)
before consenting. Only installation needs internet access. Tars streams synthesized speech locally.
The microphone still sends short clips, not continuous audio. To release GPU memory, load
`piper`. Save Piper as your voice to keep using it across devices.

## Manual setup for other profiles

Use the same unprivileged Linux user as Tars. You need Python 3.10–3.12 with `venv`, disk space for
model files and a supported runtime. In a checkout, work in `services/voice/`. For a global npm
install that includes voice, use:

```bash
cd "$(npm root -g)/@saccolabs/tars/services/voice"
```

Start with `cpu` for multilingual faster-whisper recognition and a stock Piper voice (English by
default). `qwen-cpu` is for evaluating Qwen3-ASR and Qwen3-TTS on CPU. `qwen-rocm` needs a qualified
AMD Linux stack, Python 3.12 and separately staged ROCm wheels. Measure performance on your own
hardware. Do not assume real-time responses.

```bash
VOICE_ROOT="$HOME/.local/share/tars-voice"
MODELS="$VOICE_ROOT/models"
bash bootstrap.sh cpu "$VOICE_ROOT/runtime"
```

**This installs libraries, not weights.** Review the model and voice licenses first. Use the
**Stage model files** section of the installed `README.md` or the matching
[voice service guide](https://github.com/agustinsacco/tars/tree/main/services/voice) for the pinned
snapshots and copy commands. For `cpu`, check for `faster-whisper-small/` and the matching
`piper/en_US-lessac-medium.onnx` and `.onnx.json` under `$MODELS`. The service never fetches missing
files. Use the profile-specific instructions instead of the CPU commands for Qwen.

## Start and test

Run in a separate terminal from `services/voice/` with the gateway's actual `TARS_HOME`:

```bash
python3 -B sidecar.py --profile cpu --socket "${TARS_HOME:-$HOME/.tars}/voice/sidecar.sock"
```

Wait for `Local voice sidecar ready`. In another shell, check readiness with:

```bash
curl --fail --unix-socket "${TARS_HOME:-$HOME/.tars}/voice/sidecar.sock" http://localhost/health
```

Both workers should be warm. Test a synthetic phrase using the service README's smoke check before
trying personal speech. The service is not started by `tars start`. Keep it running separately;
Ctrl+C stops it. Use a private socket directory (0700), never proxy the socket. The service keeps
speech payloads in memory, but normal personal turns are recorded by Tars.

## Speak, dictate or type

- **Live voice:** tap the microphone in Chat in personal mode. Start only when you want speech to enter your conversation. On Android, update the signed app in place for the native microphone, speaker and persistent connection. No new pairing is required.
- **Classic voice:** open **Settings → Advanced → Classic fallback**. Tap the silver mark, allow microphone access and speak. A pause or **Finish speaking**
  submits the recording. Tars listens again after each spoken reply while the app is open.
  For a single turn, hold the mark until listening, then release to finish.
  Classic voice sends a final transcript directly. A change waits for your OK on screen.
- **Dictate:** choose **+ → Dictate a message** for an editable draft. Review the words and time
  before pressing Send. **Settings → Voice** has local mic and clip tests, not a host
  inference test.
- **Interrupt:** just talk, or tap **Interrupt**. TARS lowers its voice when it hears a sound and
  stops when it recognizes words, so barking or typing doesn't cut it off. Say “stop” to silence it
  and cancel earlier spoken requests. **Stop audio** ends capture and playback, not pending work.
  Nothing undoes an action that already completed.
- **Keep talking:** TARS says what it is checking and reads the answer sentence by sentence. You can
  ask something else while it works. The first result still comes. The screen stays on while voice is
  live.

## Tune the response

In **Settings → Advanced → Speech services**, choose **Spoken language** to skip language detection on
Whisper. Use **Detect automatically** if you switch languages. This setting applies to all paired
devices. Restart the host speech service after an upgrade. Voice Studio lets you audition voices
and reuse a recipe. A seed controls variation, not voice identity. The same settings can sound
different with other text or a different runtime.

Open **Settings → Voice → Voice infrastructure** to download and enable recognition and local replies. Your main model answers live voice, with the same conversation, memory and tools as Chat. Nemotron recognizes speech. Gemma, a small local model, greets you and keeps you company while the main model works. Voice Studio controls the speaking voice. In **Listening & recognition**, set English, Spanish or automatic recognition. Increase the pause if TARS cuts you off.

In personal settings, open **Intelligence** to choose who answers by voice and which lookups voice may use. **Speaking speed** changes how fast TARS talks, not its pitch and not how long it waits for a pause. 1.0× is a normal conversation. Ask “What can you do?” to check availability.

Live saves finalized speech to the shared conversation and can look things up by itself. Ask “What’s on my calendar tomorrow?” or “List skills.” Expand a tool card to check the outcome. If you ask for a change, a card shows exactly what will run. Approve or decline it in the app or on Discord. Stop audio ends listening and playback, not pending work.

On a [supported host](https://github.com/agustinsacco/tars/tree/main/services/voice#live-voice), you can also install from the terminal:

```bash
tars voice realtime install --yes cpu
tars voice realtime configure auto 820
tars voice realtime status
```

The app never restarts your microphone after a disconnect. Check permissions and the private connection, then tap to start again.

Open **Settings → Activity → Diagnostics** for this device’s recent trace events. Select a session or turn to inspect timing and rate a reply. Use `tars companion logs` on the host for content-free traces across devices. Private turns are excluded.

Check **Settings → Activity** after a personal voice turn. Timings start at submission and end
when playback starts. They include the network but exclude the initial pause and speaker delay.

## Limits and fallback

Use a current browser with microphone permission and AudioWorklet support. Serve `/capture.js` as
same-origin JavaScript. Each recording is limited to 30 seconds; synthesis accepts up to 240
characters per request. Recognition processes one utterance at a time. Qwen synthesis can stream audio.
There is no wake phrase or background listening. If speech is busy, unavailable
or denied, return to Chat and type. Check the transcript and Calendar before repeating a request.
