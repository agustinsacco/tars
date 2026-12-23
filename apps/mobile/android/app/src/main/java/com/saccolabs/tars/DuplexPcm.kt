package com.saccolabs.tars

import android.media.AudioDeviceInfo
import java.util.concurrent.TimeUnit
import java.util.concurrent.locks.ReentrantLock
import kotlin.concurrent.withLock

internal const val DUPLEX_RATE = 24000
internal const val DUPLEX_FRAME_BYTES = 960 // 480 mono PCM16 samples, 20 ms
internal const val MAX_PLAY_BYTES = 3200 * 2 // One engine frame
internal const val MAX_QUEUED_PLAY_BYTES = 4 * MAX_PLAY_BYTES
internal const val MAX_SOCKET_TEXT = 256 * 1024
internal const val MAX_SOCKET_QUEUE = 1024L * 1024

/** Cut microphone reads into exact 20 ms frames. Partial reads carry over; nothing is replayed. */
internal class PcmFrames {
    private val frame = ByteArray(DUPLEX_FRAME_BYTES)
    private var size = 0

    fun push(data: ByteArray, count: Int, emit: (ByteArray) -> Unit) {
        var offset = 0
        while (offset < count) {
            val take = minOf(count - offset, frame.size - size)
            System.arraycopy(data, offset, frame, size, take)
            size += take
            offset += take
            if (size == frame.size) {
                emit(frame.copyOf())
                size = 0
            }
        }
    }
}

/** Strict base64 mono PCM16. Rejects odd, empty or oversized playback without partial output. */
internal fun decodePlayback(pcm: String): ByteArray? {
    if (pcm.isEmpty() || pcm.length > 4 * ((MAX_PLAY_BYTES + 2) / 3)) return null
    val bytes = runCatching { java.util.Base64.getDecoder().decode(pcm) }.getOrNull() ?: return null
    return bytes.takeIf { it.isNotEmpty() && it.size % 2 == 0 && it.size <= MAX_PLAY_BYTES }
}

/** AudioTrack counts mono frames, not bytes. Its unsigned head resets on flush, not between turns. */
internal data class PlaybackTarget(val epoch: Int, val frames: Long, val dropped: Boolean) {
    fun reached(head: Int) = !dropped && frames > 0 && (head.toLong() and 0xffffffffL) >= frames
}

/** Bounded playback backlog. flush() discards queued speech and fences a chunk being written. */
internal class PlaybackQueue(private val limit: Int = MAX_QUEUED_PLAY_BYTES) {
    private val lock = ReentrantLock()
    private val ready = lock.newCondition()
    private val chunks = ArrayDeque<ByteArray>()
    private var queued = 0
    private var epoch = 0
    private var submitted = 0L
    private var dropped = false

    fun target() = lock.withLock { PlaybackTarget(epoch, submitted, dropped) }

    fun offer(chunk: ByteArray): Boolean {
        lock.withLock {
            if (queued + chunk.size > limit) {
                dropped = true
                return false
            }
            submitted += chunk.size / 2
            chunks.addLast(chunk)
            queued += chunk.size
            ready.signalAll()
            return true
        }
    }

    /** Returns the chunk and the flush epoch it belongs to, or null after the timeout. */
    fun take(timeoutMs: Long): Pair<Int, ByteArray>? {
        lock.withLock {
            if (chunks.isEmpty()) ready.await(timeoutMs, TimeUnit.MILLISECONDS)
            val chunk = chunks.removeFirstOrNull() ?: return null
            queued -= chunk.size
            return epoch to chunk
        }
    }

    fun current(epoch: Int): Boolean = lock.withLock { epoch == this.epoch }

    // Only nonblocking writes may run under this lock: flush must never wait for playback.
    fun writeIfCurrent(epoch: Int, write: () -> Int): Int? = lock.withLock {
        if (epoch == this.epoch) write() else null
    }

    fun flush() {
        lock.withLock {
            chunks.clear()
            queued = 0
            submitted = 0L
            dropped = false
            epoch++
            ready.signalAll()
        }
    }
}

// Prefer a connected headset, then the loudspeaker. Never the earpiece for a hands-free Talk screen.
private val ROUTES = intArrayOf(
    AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES, AudioDeviceInfo.TYPE_USB_HEADSET,
    AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_BLUETOOTH_SCO, AudioDeviceInfo.TYPE_HEARING_AID,
    AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
)
private val WIRED = setOf(AudioDeviceInfo.TYPE_WIRED_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADPHONES,
    AudioDeviceInfo.TYPE_USB_HEADSET)

internal fun communicationRoute(available: List<Int>): Int? = ROUTES.firstOrNull { it in available }

// Before Android 12 only wired routes are selected; Bluetooth SCO setup is not attempted.
internal fun legacySpeakerphone(outputs: List<Int>): Boolean = outputs.none { it in WIRED }
