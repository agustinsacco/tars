# Tars local voice sidecar

This optional Linux service handles push-to-talk transcription and spoken replies without a cloud speech provider. The Tars gateway remains the authenticated public API; the sidecar listens **only** on `<Tars home>/voice/sidecar.sock` (an owner-only Unix socket). Start both as the same unprivileged user. Do not publish the socket or proxy it separately. Keep text available when voice is not installed, not ready, busy, or times out.

## Live voice

After a reset, the recognizer fills missing left context with zeros. This does not extend the endpoint pause. See [turn-taking trials](../../scripts/live-eval/turn-taking.md) for measurements and device checks.

Live adds streaming [Nemotron 3.5 recognition](https://huggingface.co/nvidia/nemotron-3.5-asr-streaming-0.6b) and [Gemma 4 E4B](https://huggingface.co/ggml-org/gemma-4-E4B-it-GGUF) to [Companion](../../docs/companion.md#live-voice). Set up standard speech first for reply audio and Classic. Gemma greets and keeps the owner company while the main model answers, or answers alone if the owner turns the main model off for voice. Live does not replace the owner’s saved Voice Studio recipe.

Use a Linux x86-64 host with Python 3.12, venv, curl, Bubblewrap, user namespaces and a systemd user manager. Allow 8 GiB of free disk and 10 GiB of available memory at startup. AMD Vulkan requires Mesa RADV and access to renderD128. Test under normal load. Do not bypass memory checks or publish an inference port.

1. Review the model licenses and third-party native runtime before installing. In Companion voice settings, choose Live voice, the compute device and the download consent option. Or run `tars voice realtime install --yes cpu` (substitute `vulkan` for AMD). **Install enables and starts the service**. It downloads about 5 GiB from Hugging Face, GitHub and PyPI. The installer checks pinned SHA-256 digests before extraction. For offline setup, stage the exact files pinned in `live_models.py` (weights), `live_llama.py` (selected server archive) and `live_install.py` (ASR and wheels) in the owner-only `$TARS_HOME/voice/live-cache/`.
2. Run `tars voice realtime status`. Wait for `ready`. The service uses `voice/live-v1` and an owner-only socket in `data/gateway/live`. The model server runs on loopback inside a separate network namespace. Do not proxy it. Allow same-origin WebSocket upgrades at `/v2/realtime/socket` on the private HTTPS gateway.
3. Run `tars voice realtime configure en 820` to choose English and an 820 ms pause for the next session. Options: `auto`, `en`, `es`; 480–1500 ms. A shorter pause can cut off a correction.
4. Use `tars voice realtime stop`, `start` or `restart` when nobody is speaking. Use `disable` to stop automatic startup and `enable --yes cpu` or `enable --yes vulkan` for an installed backend. Disabling keeps models and history.

After a package upgrade, restart the managed Live service while idle so it loads the matching Python protocol. Verify `tars voice intelligence test capabilities` after readiness. Live uses a bounded private `infer` operation. The local server renders the model's native tool template. The host validates calls independently and uses fixed summaries from verified results. Context is limited by the configured request budget and the startup memory ceiling. Settings changes do not provision weights or change Core resources.

For upgrades, verify Classic and preserve a rollback copy of the previous package and service. Stop and disable the previous managed realtime unit before enabling Live on a constrained host. The installer does not take over other units, delete old models, or use reference clips from a previous runtime. Verify recognition, tool results, readback, interruption and echo on each device before removing a rollback path.

### Live language model profiles (developers)

`live_models.py` pins the only shipped profile, `gemma-4-e4b-it-q4_0`. CPU and Vulkan are two builds of the same llama.cpp runtime, not two models. Both use `voice/live-v1/gemma-4-E4B-it-Q4_0.gguf`. Installation checks the exact length and SHA-256, including cache and resume copies. Startup checks the installed file's path, owner, mode and size; it does not rehash the weights. Neither the socket nor settings accept model names, URLs, paths or commands.

To qualify another local GGUF, define a trusted `ModelProfile` in package code with its own artifact name, immutable source, digest, size, family, quantization, template, capabilities and measured memory thresholds. Test it in a separate temporary root with `install(..., profile=...)`, `installed_backends(..., profile=...)` and `LlamaCpp(profile, backend, context)`. Use `profile.context_ceiling(available_mib)` before launch. A smaller ceiling limits requests; unsupported thinking, tool or schema requests fail rather than silently changing format. A release would have to explicitly change `DEFAULT_MODEL`; there is no discovery, hot swap or automatic migration of existing installations.

`live_agent.py` owns ASR, the socket, queue and child lifetime. `live_inference.py` defines `InferenceRuntime` and enforces shared prompt budgets and output checks. `live_llama.py` handles local process arguments, template/tokenizer calls and translation into `Completion`. Keep sandbox code mounts explicit in `live_service.py`. See `tests/live_fixture.py` for a synthetic profile and a non-HTTP adapter exercised through the same agent, without loading weights.

## Managed CPU setup (recommended)

In the paired app, open **Voice & touch → Local speech**. Review the terms, allow the downloads, then choose **Install and start speech**. Or run as the same unprivileged Linux user that runs Tars:

```sh
tars voice status
tars voice setup   # interactive consent; use setup --yes only after reviewing the downloads
tars voice test    # synthetic phrase, no microphone or saved audio
tars voice stop
tars voice start
tars voice restart
```

- Fresh setup requires Linux x86-64 with glibc 2.28+, `/usr/bin/python3` (3.10–3.12 with `venv`), GNU `timeout`, a working `systemctl --user` session and about **2 GB free**. No root, system package changes, cloud speech account, or model hub login. Use the operator steps below for other profiles.
- Setup downloads hash-locked Python wheels from PyPI, [Whisper small](https://huggingface.co/Systran/faster-whisper-small/tree/536b0662742c02347bc0e980a01041f333bce120) for multilingual transcription and [Piper Lessac medium](https://huggingface.co/rhasspy/piper-voices/blob/c6f97394e50f7b497d4c739188a49a0f1b532767/en/en_US/lessac/medium/MODEL_CARD) for US English speech. Review the linked model and voice terms before consenting. Piper's runtime is GPL-3.0. The models alone are about 550 MB. Model files, including tokenizer and metadata, are size- and SHA-256-checked before use.
- The environment and models stay under `<Tars home>/voice/managed-cpu-v1/`. A single job runs at a time. You can leave the screen and check progress later. If setup is interrupted, retry setup: it reuses complete verified assets and never replaces a conflicting model or unit. If verification keeps failing, check the files on the host instead of bypassing verification.
- Setup, start and restart enable the managed `tars-voice.service` at user login; stop disables it. This does not enable system-wide boot or user lingering. A pre-existing user unit is **external**: start, stop, restart and test work without replacing its contents or changing its auto-start policy. A foreground socket without a user unit supports status and test only. Only one user unit is supported per Linux account. If the Tars installation path changes, review the unit on the host.
- The authenticated gateway accepts `GET /v2/speech/status` and `POST /v2/speech/{setup,start,stop,restart,test}`. Setup requires exactly `{"consent":true}`; other operations take no options. Poll status while `busy` is true. `ready` requires both models to report warm. `test` checks synthesis and a nonempty transcription, not word accuracy. The response contains service state and a fixed progress or error message, not logs, model output, paths or credentials.

## Pick and install a profile manually

| Profile               | ASR                                       | TTS                             | When to choose it                                                                                                                                  |
| --------------------- | ----------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `qwen-rocm` (default) | Qwen3-ASR 0.6B                            | Qwen3-TTS 12Hz 0.6B CustomVoice | Ryzen AI Max+ 395 / Radeon 8060S (`gfx1151`) on an AMD-supported ROCm Linux stack. BF16 and PyTorch SDPA, no CUDA-specific FlashAttention install. |
| `cpu`                 | faster-whisper `small`, multilingual INT8 | Piper ONNX                      | Practical CPU fallback when ROCm is unavailable or fails qualification. The default voice is English.                                              |
| `qwen-cpu`            | Qwen3-ASR 0.6B                            | Qwen3-TTS 12Hz 0.6B CustomVoice | CPU-only Qwen evaluation (float32). Not a latency fallback; benchmark it first.                                                                    |

Run these steps from the `services/voice/` directory in a checkout or unpacked Tars distribution. Use Python 3.10–3.12 with `venv` (3.12 for the pinned ROCm wheels). `bootstrap.sh` installs libraries into the voice runtime only, not system packages or model weights. No provider credentials are needed. `--runtime` and `--models` on `sidecar.py` override the respective default paths below.

```sh
VOICE_ROOT="$HOME/.local/share/tars-voice"
MODELS="$VOICE_ROOT/models"
# Choose one:
bash bootstrap.sh cpu "$VOICE_ROOT/runtime"
bash bootstrap.sh qwen-cpu "$VOICE_ROOT/runtime"
```

For ROCm, first check AMD's [native Linux Ryzen compatibility matrix](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/compatibility/compatibilityryz/native_linux/native_linux_compatibility.html) and its [matching PyTorch install guide](https://rocm.docs.amd.com/projects/radeon-ryzen/en/latest/docs/install/installryz/native_linux/install-pytorch.html). The script expects the following AMD ROCm 7.2.1 `cp312` wheels from [AMD's official directory](https://repo.radeon.com/rocm/manylinux/rocm-rel-7.2.1/), staged together under `ROCM_WHEEL_DIR` (filenames contain a literal `+`):

- `torch-2.9.1+rocm7.2.1.lw.gitff65f5bc-cp312-cp312-linux_x86_64.whl`
- `torchvision-0.24.0+rocm7.2.1.gitb919bd0c-cp312-cp312-linux_x86_64.whl`
- `torchaudio-2.9.0+rocm7.2.1.gite3c6ee2b-cp312-cp312-linux_x86_64.whl`
- `triton-3.5.1+rocm7.2.1.gita272dfa8-cp312-cp312-linux_x86_64.whl`

```sh
# Existing, qualified host drivers and device permissions are prerequisites.
ROCM_WHEEL_DIR=/absolute/path/to/amd-wheels PYTHON=python3.12 \
  bash bootstrap.sh qwen-rocm "$VOICE_ROOT/runtime"
"$VOICE_ROOT/runtime/qwen-rocm/transcribe/bin/python" -c \
  'import torch; assert torch.version.hip and torch.cuda.is_available(); print(torch.cuda.get_device_name(0))'
```

ASR and TTS use separate Qwen virtual environments because the published packages pin different versions of Transformers. Models stay warm in subprocesses. There's no automatic profile or cloud fallback. This host's shared GPU memory budget and response time are not established by its system RAM figure; qualify under the load you expect. There are no measured AMD, model quality, or latency claims here.

## Stage model files (separate operator step)

Review model, voice and dependency terms before downloading or redistributing. Use trusted local copies or explicitly download the public snapshots below. The service itself never fetches model files. The `hf` executable is already in the selected profile's ASR environment (`bin/hf` under `qwen-rocm/transcribe`, `qwen-cpu/transcribe`, or `cpu/voice`). Select the command for the installed profile. The suite does not run any of these download commands.

Qwen profiles (use the corresponding installed profile and **download the entire TTS snapshot**, including `speech_tokenizer/`):

```sh
PROFILE=qwen-rocm # or qwen-cpu
HF="$VOICE_ROOT/runtime/$PROFILE/transcribe/bin/hf"
HF_HUB_DISABLE_IMPLICIT_TOKEN=1 "$HF" download Qwen/Qwen3-ASR-0.6B \
  --revision 5eb144179a02acc5e5ba31e748d22b0cf3e303b0 --local-dir "$MODELS/qwen3-asr-0.6b"
HF_HUB_DISABLE_IMPLICIT_TOKEN=1 "$HF" download Qwen/Qwen3-TTS-12Hz-0.6B-CustomVoice \
  --revision 85e237c12c027371202489a0ec509ded67b5e4b5 --local-dir "$MODELS/qwen3-tts-0.6b"
```

CPU fallback (Piper's runtime is GPL-3.0; a voice model has its own terms, see the accompanying `MODEL_CARD`):

```sh
PROFILE=cpu
HF="$VOICE_ROOT/runtime/cpu/voice/bin/hf"
HF_HUB_DISABLE_IMPLICIT_TOKEN=1 "$HF" download Systran/faster-whisper-small \
  --revision 536b0662742c02347bc0e980a01041f333bce120 --local-dir "$MODELS/faster-whisper-small"
VOICE_PATH=en/en_US/lessac/medium
HF_HUB_DISABLE_IMPLICIT_TOKEN=1 "$HF" download rhasspy/piper-voices \
  --revision c6f97394e50f7b497d4c739188a49a0f1b532767 \
  "$VOICE_PATH/en_US-lessac-medium.onnx" "$VOICE_PATH/en_US-lessac-medium.onnx.json" "$VOICE_PATH/MODEL_CARD" \
  --local-dir "$MODELS/piper-source"
mkdir -p "$MODELS/piper"
cp "$MODELS/piper-source/$VOICE_PATH/"en_US-lessac-medium.onnx* "$MODELS/piper/"
```

## Run and choose a voice

```sh
TARS_HOME="$HOME/.tars" # Set this to the gateway's actual home for non-default installs.
python3 -B sidecar.py --profile "$PROFILE" --socket "$TARS_HOME/voice/sidecar.sock"
```

- The Qwen profile defaults to `--speaker Ryan --language Auto`. Other stock speakers: `Aiden` (also English), `Vivian`, `Serena`, `Uncle_Fu` (Chinese), `Dylan` (Beijing dialect), `Eric` (Sichuan dialect), `Ono_Anna` (Japanese), `Sohee` (Korean). Use a speaker suited to the chosen language, listen to a sample, then set `--language English` (or e.g. `Spanish`, `French`, `Japanese`) to make output more predictable. Recognition auto-detects language. The compact CustomVoice model uses stock speakers, not voice cloning or style instructions.
- For Piper, put a compatible `.onnx` and its matching `.onnx.json` in `$MODELS/piper/` and restart with `--piper-voice MODEL.onnx`. The checkpoint determines language. Use a stock voice you have permission to use.
- `--cpu-threads` controls the PyTorch and Whisper thread budgets and defaults to 8. Manual foreground runs do not enable auto-start. Once acceptance passes, an operator can run the same foreground command under their user service manager with restart on failure. On stop, the socket and both model workers are cleaned up.
- The directory holding the socket must be private (`0700`) and the complete path no more than 107 bytes on Linux. Worker startup uses operator-supplied model paths, offline model loaders, and a limited environment. It does not receive a Tars home or provider tokens. This is process isolation, not a same-user OS sandbox. The sidecar itself keeps audio and text in memory only and does not log payloads.

## Smoke validation (local, real models)

After both models load and the service logs `Local voice sidecar ready`, use a synthetic phrase before using any private recording. This uses curl and FFmpeg already installed on the machine; it does not exercise pairing or the gateway.

```sh
SOCK="$TARS_HOME/voice/sidecar.sock"
TMP_VOICE=$(mktemp -d)
trap 'rm -rf "$TMP_VOICE"' EXIT
curl --fail --silent --show-error --unix-socket "$SOCK" http://localhost/health
curl --fail --silent --show-error --max-time 50 --unix-socket "$SOCK" \
  -H 'Content-Type: application/json' --data-binary '{"text":"Testing local voice on Tars."}' \
  -w 'Speak: %{time_total}s\n' -o "$TMP_VOICE/reply.wav" http://localhost/v2/voice/speak
ffmpeg -v error -i "$TMP_VOICE/reply.wav" -ac 1 -ar 16000 -c:a pcm_s16le "$TMP_VOICE/input.wav"
curl --fail --silent --show-error --max-time 50 --unix-socket "$SOCK" \
  -H 'Content-Type: audio/wav' --data-binary "@$TMP_VOICE/input.wav" \
  -w '\nTranscribe: %{time_total}s\n' http://localhost/v2/voice/transcribe
```

Expect `/health` to report both models `warm`, a playable WAV, and transcript text close to the phrase. Listen for clipping/changes to the phrase, repeat warm runs, and test a locally recorded, consented sample for speech accuracy. Then check the same flow through a paired gateway client and confirm text fallback with the sidecar stopped. Automated boundary tests do **not** run model inference; an isolated functional check, target-host inference and mobile/browser quality qualification are separate.

## API and limits

- `POST /v2/voice/transcribe`: `audio/wav` with mono 16-bit little-endian PCM at **16,000 Hz**, up to **30 s / 964,096 bytes** including WAV overhead. Returns `{ "text": "…" }`; silence may return an empty string. No compressed containers.
- `POST /v2/voice/speak`: JSON `{ "text": "…" }` with nonempty text, at most **240 Unicode characters / 4,096 request bytes**. Returns mono PCM16 `audio/wav` at the model sample rate (up to 30 s). Do not request long passages as a single reply.
- Gateway adapter: `handleVoice(home, method, path, body)` in `src/voice/voice-service.ts`. Pass the raw request bytes in a `Buffer` for transcription and parsed JSON for synthesis. Return a `Buffer` verbatim as `audio/wav` with `Cache-Control: no-store`, or JSON for transcript/errors. The authenticated gateway must enforce body limits as it reads, not after allocating the complete request. Keep any upstream proxy deadline above the adapter's **50 seconds**. A single gateway request is admitted per sidecar; parallel requests are rejected instead of queued.
- The sidecar serializes requests and kills the model worker if inference exceeds **45 seconds** (or if worker IPC fails). The next request to that model reloads it within the same deadline; restart the service to prewarm if cold starts cannot fit. First startup allows up to **120 seconds per model**, and only then opens its socket. Playback interruption is client-side; this batch contract does not provide streaming, server-side client cancellation, a wake detector or duplex media.

## Linux user service

Qualify a profile in the foreground first. Stop that foreground process. Run the following from a stable installation directory, not a temporary checkout. The first command only prints the unit. The second creates a **new** user unit and starts it. It refuses to overwrite an existing unit.

```sh
python3 install-user-service.py --profile cpu
python3 install-user-service.py --profile cpu --apply
systemctl --user status tars-voice
curl --fail --unix-socket "$HOME/.tars/voice/sidecar.sock" http://localhost/health
```

Use the same `--profile`, `--runtime`, `--models`, `--home`, `--piper-voice` and `--cpu-threads` options as the tested setup. The unit only permits Unix sockets. Check user-manager lifetime on a headless host. To stop the service and disable automatic startup, run `systemctl --user disable --now tars-voice`. If the package's absolute path changes during an upgrade, update the unit and verify the socket again.

## Tests without model weights

From the repository root, run `python3 -B -m unittest discover -s services/voice/tests` and `npm test -- src/tests/voice-service.test.ts src/tests/voice-management.test.ts`. These use synthetic WAV frames, temporary private sockets, and bounded test workers; no model weights, credentials, or external network are required.
