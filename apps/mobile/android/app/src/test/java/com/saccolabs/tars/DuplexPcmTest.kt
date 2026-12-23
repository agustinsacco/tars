package com.saccolabs.tars

import android.media.AudioDeviceInfo
import java.util.Base64
import org.junit.Assert.*
import org.junit.Test

class DuplexPcmTest {
    @Test fun microphoneReadsBecomeExact20msFramesWithoutReplay() {
        val frames = mutableListOf<ByteArray>()
        val pcm = PcmFrames()
        val read = ByteArray(DUPLEX_FRAME_BYTES) { it.toByte() }
        pcm.push(read, 700) { frames += it }
        assertTrue(frames.isEmpty())
        pcm.push(read, DUPLEX_FRAME_BYTES) { frames += it }
        pcm.push(read, 0) { frames += it }
        pcm.push(read, 260) { frames += it }
        assertEquals(2, frames.size)
        assertTrue(frames.all { it.size == DUPLEX_FRAME_BYTES })
        assertArrayEquals(read.copyOf(700) + read.copyOf(260), frames[0])
        assertArrayEquals(read.copyOfRange(260, DUPLEX_FRAME_BYTES) + read.copyOf(260), frames[1])
        assertEquals(480 * 2, DUPLEX_FRAME_BYTES)
    }

    @Test fun playbackAcceptsOnlyBoundedStrictPcm16() {
        fun encode(size: Int) = Base64.getEncoder().encodeToString(ByteArray(size) { 1 })
        assertEquals(6400, decodePlayback(encode(6400))?.size)
        assertEquals(MAX_PLAY_BYTES, decodePlayback(encode(MAX_PLAY_BYTES))?.size)
        for (bad in listOf("", encode(3), encode(MAX_PLAY_BYTES + 2), "AAA*", "AA AA", "data:AAAA")) {
            assertNull(bad, decodePlayback(bad))
        }
    }

    @Test fun playbackBacklogIsBoundedAndFlushFencesWrites() {
        val queue = PlaybackQueue(limit = 4)
        assertTrue(queue.offer(byteArrayOf(1, 2)))
        assertTrue(queue.offer(byteArrayOf(3, 4)))
        assertFalse(queue.offer(byteArrayOf(5, 6)))
        val (epoch, chunk) = checkNotNull(queue.take(0))
        assertArrayEquals(byteArrayOf(1, 2), chunk)
        assertTrue(queue.current(epoch))
        queue.flush()
        assertFalse(queue.current(epoch))
        assertNull(queue.writeIfCurrent(epoch) { error("stale write") })
        assertNull(queue.take(1))
        assertTrue(queue.offer(byteArrayOf(7, 8, 9, 10)))
        val (next, after) = checkNotNull(queue.take(0))
        assertTrue(queue.current(next))
        assertEquals(4, queue.writeIfCurrent(next) { after.size })
        assertArrayEquals(byteArrayOf(7, 8, 9, 10), after)
    }

    @Test fun drainTracksPlayedFramesAcrossTurnsNotDequeuesAndRejectsDrops() {
        val queue = PlaybackQueue(limit = 960)
        assertFalse(queue.target().reached(0))
        assertTrue(queue.offer(ByteArray(960)))
        queue.take(0)
        val first = queue.target()
        assertFalse(first.reached(479))
        assertTrue(first.reached(480))
        assertTrue(queue.offer(ByteArray(480)))
        assertFalse(queue.target().reached(480))
        assertTrue(queue.target().reached(720))
        assertFalse(queue.offer(ByteArray(960)))
        assertFalse(queue.target().reached(720))
        queue.flush()
        assertFalse(queue.current(first.epoch))
        assertTrue(queue.offer(ByteArray(96)))
        assertTrue(queue.target().reached(48))
        assertTrue(PlaybackTarget(1, 0x80000000L, false).reached(Int.MIN_VALUE))
    }

    @Test fun routesToAHeadsetThenTheLoudspeakerButNeverTheEarpiece() {
        val speaker = AudioDeviceInfo.TYPE_BUILTIN_SPEAKER
        val earpiece = AudioDeviceInfo.TYPE_BUILTIN_EARPIECE
        assertEquals(speaker, communicationRoute(listOf(earpiece, speaker)))
        assertEquals(AudioDeviceInfo.TYPE_BLUETOOTH_SCO,
            communicationRoute(listOf(earpiece, speaker, AudioDeviceInfo.TYPE_BLUETOOTH_SCO)))
        assertEquals(AudioDeviceInfo.TYPE_WIRED_HEADSET, communicationRoute(listOf(speaker,
            AudioDeviceInfo.TYPE_BLE_HEADSET, AudioDeviceInfo.TYPE_WIRED_HEADSET)))
        assertNull(communicationRoute(listOf(earpiece)))
        assertTrue(legacySpeakerphone(listOf(earpiece, speaker, AudioDeviceInfo.TYPE_BLUETOOTH_A2DP)))
        assertFalse(legacySpeakerphone(listOf(speaker, AudioDeviceInfo.TYPE_USB_HEADSET)))
    }
}
