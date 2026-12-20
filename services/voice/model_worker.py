"""One warm model in its own Python environment; only the controller invokes it."""

import argparse
import os
import socket
import sys
from pathlib import Path

from voice_protocol import (
    ASR_RATE, MAX_SECONDS, MAX_TEXT, MAX_TRANSCRIPT, output_wav, receive_frame, send_frame,
)


def load_engine(args):
    if args.profile.startswith("qwen-"):
        import torch

        on_rocm = args.profile == "qwen-rocm"
        if on_rocm and (not torch.version.hip or not torch.cuda.is_available()):
            raise RuntimeError("ROCm PyTorch cannot see a supported GPU; select a CPU profile instead")
        torch.set_num_threads(args.cpu_threads)
        options = dict(
            device_map="cuda:0" if on_rocm else "cpu",
            dtype=torch.bfloat16 if on_rocm else torch.float32,
            attn_implementation="sdpa",
            local_files_only=True,
            use_safetensors=True,
        )
        if args.operation == "transcribe":
            from qwen_asr import Qwen3ASRModel

            model = Qwen3ASRModel.from_pretrained(
                str(args.model), max_inference_batch_size=1, max_new_tokens=512, **options,
            )
            return lambda samples, language: model.transcribe(audio=(samples, ASR_RATE))[0].text

        from qwen_tts import Qwen3TTSModel
        import numpy as np

        model = Qwen3TTSModel.from_pretrained(str(args.model), **options)
        speakers = model.get_supported_speakers() or []
        languages = model.get_supported_languages() or []
        if args.speaker.lower() not in {str(s).lower() for s in speakers}:
            raise ValueError("Unsupported Qwen speaker")
        if args.language.lower() not in {str(lang).lower() for lang in languages}:
            raise ValueError("Unsupported Qwen TTS language")

        def synthesize(text):
            waves, rate = model.generate_custom_voice(
                text=text, speaker=args.speaker, language=args.language, max_new_tokens=400,
            )
            samples = np.asarray(waves[0])
            if samples.ndim != 1 or not np.isfinite(samples).all():
                raise ValueError("Invalid model output samples")
            pcm = (np.clip(samples, -1.0, 1.0) * 32767).astype("<i2").tobytes()
            return output_wav(pcm, int(rate))

        return synthesize

    if args.operation == "transcribe":
        from faster_whisper import WhisperModel

        model = WhisperModel(
            str(args.model), device="cpu", compute_type="int8", cpu_threads=args.cpu_threads,
            num_workers=1, local_files_only=True,
        )

        def transcribe(samples, language):
            segments, _ = model.transcribe(samples, language=language, beam_size=3, vad_filter=True)
            return "".join(segment.text for segment in segments)

        return transcribe

    from piper import PiperVoice

    voice = PiperVoice.load(args.model, use_cuda=False)

    def synthesize(text):
        pcm = bytearray()
        rate = voice.config.sample_rate
        for chunk in voice.synthesize(text):
            audio = chunk.audio_int16_bytes
            if len(pcm) + len(audio) > rate * 2 * MAX_SECONDS:
                raise ValueError("Synthesis exceeds 30 seconds")
            pcm.extend(audio)
        return output_wav(bytes(pcm), rate)

    return synthesize


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("fd", type=int)
    parser.add_argument("operation", choices=("transcribe", "speak"))
    parser.add_argument("profile", choices=("qwen-rocm", "qwen-cpu", "cpu"))
    parser.add_argument("model", type=Path)
    parser.add_argument("speaker")
    parser.add_argument("language")
    parser.add_argument("cpu_threads", type=int)
    args = parser.parse_args()

    with socket.socket(fileno=args.fd) as channel:
        # Do not pass the controller's channel to any subprocess a dependency might start.
        channel.set_inheritable(False)
        try:
            engine = load_engine(args)
        except Exception as exc:
            print(f"Cannot load local {args.operation} model: {exc}", file=sys.stderr, flush=True)
            return 1
        send_frame(channel, b"ready")

        if args.operation == "transcribe":
            import numpy as np

        while True:
            try:
                if args.operation == "transcribe":
                    frame = receive_frame(channel, MAX_SECONDS * ASR_RATE * 2 + 1)
                    language = {b"A": None, b"E": "en", b"S": "es"}[frame[:1]]
                    pcm = frame[1:]
                    samples = np.frombuffer(pcm, dtype="<i2").astype(np.float32) / 32768.0
                    text = engine(samples, language).strip() if samples.any() else ""
                    result = text.encode("utf-8")
                    if len(result) > MAX_TRANSCRIPT:
                        raise ValueError("Transcript exceeds limit")
                else:
                    text = receive_frame(channel, MAX_TEXT * 4).decode("utf-8")
                    result = engine(text)
                send_frame(channel, result)
            except EOFError:
                return 0
            except Exception as exc:
                # Dependency exceptions during inference may contain audio or text.
                print(f"Local {args.operation} inference failed ({type(exc).__name__})", file=sys.stderr, flush=True)
                return 1


if __name__ == "__main__":
    sys.exit(main())
