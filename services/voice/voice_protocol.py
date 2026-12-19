"""Bounded WAV and model worker framing shared by the local voice processes."""

import struct
import time

ASR_RATE = 16_000
MAX_SECONDS = 30
MAX_INPUT_WAV = MAX_SECONDS * ASR_RATE * 2 + 4_096
MAX_TEXT = 240
MAX_SPEAK_JSON = 4_096
MAX_TRANSCRIPT = 4_096
MAX_OUTPUT_WAV = MAX_SECONDS * 48_000 * 2 + 44


def asr_pcm(wav: bytes) -> bytes:
    """Read only RIFF PCM16 mono at 16 kHz; skip bounded ancillary chunks."""
    if (
        not 44 <= len(wav) <= MAX_INPUT_WAV
        or wav[:4] != b"RIFF"
        or struct.unpack_from("<I", wav, 4)[0] != len(wav) - 8
        or wav[8:12] != b"WAVE"
    ):
        raise ValueError("Invalid WAV header")
    offset = 12
    fmt = None
    audio = None
    while offset + 8 <= len(wav):
        chunk, size = struct.unpack_from("<4sI", wav, offset)
        start = offset + 8
        end = start + size
        offset = end + (size % 2)
        if offset > len(wav):
            raise ValueError("Invalid WAV chunk size")
        if chunk == b"fmt ":
            if fmt is not None or size < 16:
                raise ValueError("Invalid WAV format chunk")
            fmt = struct.unpack_from("<HHIIHH", wav, start)
        elif chunk == b"data":
            if fmt is None or audio is not None or size % 2 or not 0 < size <= ASR_RATE * 2 * MAX_SECONDS:
                raise ValueError("Invalid WAV audio chunk")
            audio = start, end
    if offset != len(wav) or fmt != (1, 1, ASR_RATE, ASR_RATE * 2, 2, 16) or audio is None:
        raise ValueError("Expected 16 kHz mono PCM16 WAV")
    return wav[audio[0]:audio[1]]


def output_wav(pcm: bytes, rate: int) -> bytes:
    size = len(pcm)
    if not 8_000 <= rate <= 48_000 or not 0 < size <= rate * 2 * MAX_SECONDS or size % 2:
        raise ValueError("Invalid synthesis length or rate")
    return struct.pack(
        "<4sI8sIHHIIHH4sI", b"RIFF", size + 36, b"WAVEfmt ", 16,
        1, 1, rate, rate * 2, 2, 16, b"data", size,
    ) + pcm


def remaining_time(deadline):
    if deadline is None:
        return None
    remaining = deadline - time.monotonic()
    if remaining <= 0:
        raise TimeoutError("Voice worker deadline exceeded")
    return remaining


def send_frame(channel, data, deadline=None):
    channel.settimeout(remaining_time(deadline))
    channel.sendall(struct.pack("!I", len(data)) + data)


def receive_frame(channel, limit, deadline=None):
    def read(size):
        data = bytearray(size)
        view = memoryview(data)
        while view:
            channel.settimeout(remaining_time(deadline))
            count = channel.recv_into(view)
            if not count:
                raise EOFError("Voice worker closed its channel")
            view = view[count:]
        return bytes(data)

    size = struct.unpack("!I", read(4))[0]
    if size > limit:
        raise ValueError("Voice worker message exceeds limit")
    return read(size)
