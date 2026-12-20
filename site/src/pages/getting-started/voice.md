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

## Install one speech profile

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

- **Talk:** tap the silver mark, allow microphone access and speak. A pause or **Finish speaking**
  submits the recording. For push-to-talk, hold the mark until listening, then release to finish.
  Talk sends a final transcript directly; a recognized reminder can schedule work.
- **Dictate:** choose **+ → Dictate a message** for an editable draft. Review the words and time
  before pressing Send. **Settings → Voice & touch** has local mic and clip tests, not a host
  inference test.
- **Interrupt:** stop playback with **Interrupt**. If speech interruption is enabled, the mic can
  open during playback to detect a new turn. Watch the mic indicator. **End voice** stops local
  capture and playback. Use **Cancel work** separately for an active host turn. Neither undoes
  an action that already completed.

## Limits and fallback

Use a current browser with microphone permission and AudioWorklet support. Serve `/capture.js` as
same-origin JavaScript. Each recording is limited to 30 seconds; synthesis accepts up to 240
characters per request. The service processes one request at a time, in batches, not a continuous
stream. No wake phrase, background listening or hands-free activation. If speech is busy, unavailable
or denied, return to Talk and type. Check the transcript and Calendar before repeating a request.
