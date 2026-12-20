package com.saccolabs.tars

import android.annotation.SuppressLint
import android.media.AudioAttributes
import android.media.AudioDeviceCallback
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioRecord
import android.media.AudioTrack
import android.media.MediaRecorder
import android.media.audiofx.AcousticEchoCanceler
import android.media.audiofx.AudioEffect
import android.media.audiofx.NoiseSuppressor
import android.os.Build
import android.os.Handler
import android.os.Process

/**
 * Echo-cancelled 24 kHz mono PCM16 capture and playback on the communication route. Start and stop
 * on the UI thread. Each worker thread releases its own recorder or track, so a blocked read or write
 * never races a release. Callbacks arrive on worker threads and must be fenced by the owner.
 */
internal class DuplexAudio(
    private val audio: AudioManager,
    private val main: Handler,
    private val frame: (ByteArray) -> Unit,
    private val failed: () -> Unit
) {
    private val playback = PlaybackQueue()
    @Volatile private var running = false
    private var record: AudioRecord? = null
    private var track: AudioTrack? = null
    private var previousMode = AudioManager.MODE_NORMAL
    private var previousSpeaker = false
    var echoCancelled = false
        private set
    private val devices = object : AudioDeviceCallback() {
        override fun onAudioDevicesAdded(added: Array<out AudioDeviceInfo>) { if (running) route() }
        override fun onAudioDevicesRemoved(removed: Array<out AudioDeviceInfo>) { if (running) route() }
    }

    // RECORD_AUDIO is checked by the Activity immediately before start().
    @SuppressLint("MissingPermission")
    @Suppress("DEPRECATION")
    fun start() {
        check(!running && record == null)
        val effects = mutableListOf<AudioEffect>()
        var recorder: AudioRecord? = null
        var speaker: AudioTrack? = null
        try {
            val input = AudioRecord.getMinBufferSize(DUPLEX_RATE, AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT)
            val output = AudioTrack.getMinBufferSize(DUPLEX_RATE, AudioFormat.CHANNEL_OUT_MONO, AudioFormat.ENCODING_PCM_16BIT)
            check(input > 0 && output > 0)
            // VOICE_COMMUNICATION applies the platform echo canceller against the communication output.
            val microphone = AudioRecord(MediaRecorder.AudioSource.VOICE_COMMUNICATION, DUPLEX_RATE,
                AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, maxOf(input, DUPLEX_FRAME_BYTES * 8))
            recorder = microphone
            check(microphone.state == AudioRecord.STATE_INITIALIZED)
            if (AcousticEchoCanceler.isAvailable()) AcousticEchoCanceler.create(microphone.audioSessionId)?.let {
                effects += it
                echoCancelled = it.setEnabled(true) == AudioEffect.SUCCESS && it.enabled
            }
            if (NoiseSuppressor.isAvailable()) NoiseSuppressor.create(microphone.audioSessionId)?.let {
                effects += it
                it.setEnabled(true)
            }
            val player = AudioTrack.Builder()
                .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_VOICE_COMMUNICATION)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
                .setAudioFormat(AudioFormat.Builder().setSampleRate(DUPLEX_RATE)
                    .setChannelMask(AudioFormat.CHANNEL_OUT_MONO).setEncoding(AudioFormat.ENCODING_PCM_16BIT).build())
                .setBufferSizeInBytes(maxOf(output, DUPLEX_FRAME_BYTES * 4))
                .setTransferMode(AudioTrack.MODE_STREAM)
                .setPerformanceMode(AudioTrack.PERFORMANCE_MODE_LOW_LATENCY)
                .build()
            speaker = player
            check(player.state == AudioTrack.STATE_INITIALIZED)
            previousMode = audio.mode
            previousSpeaker = audio.isSpeakerphoneOn
            audio.mode = AudioManager.MODE_IN_COMMUNICATION
            running = true
            route()
            audio.registerAudioDeviceCallback(devices, main)
            microphone.startRecording()
            check(microphone.recordingState == AudioRecord.RECORDSTATE_RECORDING)
            player.play()
            record = microphone
            track = player
            // From here each worker owns the release of its device.
            Thread({ capture(microphone, effects) }, "tars-duplex-capture").start()
            Thread({ write(player) }, "tars-duplex-playback").start()
        } catch (error: Exception) {
            if (running) restoreRoute()
            running = false
            record = null
            track = null
            effects.forEach { runCatching { it.release() } }
            runCatching { recorder?.release() }
            runCatching { speaker?.release() }
            throw error
        }
    }

    fun play(pcm: ByteArray): Boolean = running && playback.offer(pcm)

    fun flush() {
        if (!running) return
        playback.flush()
        track?.let {
            runCatching {
                it.pause()
                it.flush()
                it.play()
            }
        }
    }

    fun stop() {
        if (!running) return
        running = false
        playback.flush()
        runCatching { record?.stop() }
        track?.let { runCatching { it.pause(); it.flush() } }
        record = null
        track = null
        restoreRoute()
    }

    private fun capture(recorder: AudioRecord, effects: List<AudioEffect>) {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
        val buffer = ByteArray(DUPLEX_FRAME_BYTES)
        val frames = PcmFrames()
        try {
            while (running) {
                val count = recorder.read(buffer, 0, buffer.size)
                if (count < 0) {
                    if (running) failed()
                    break
                }
                if (running) frames.push(buffer, count, frame)
            }
        } catch (_: Exception) {
            if (running) failed()
        } finally {
            buffer.fill(0)
            runCatching { recorder.stop() }
            effects.forEach { runCatching { it.release() } }
            runCatching { recorder.release() }
        }
    }

    private fun write(speaker: AudioTrack) {
        runCatching { Process.setThreadPriority(Process.THREAD_PRIORITY_URGENT_AUDIO) }
        try {
            while (running) {
                val (epoch, chunk) = playback.take(100) ?: continue
                var offset = 0
                // Small writes bound how much stale speech can follow a flush.
                while (running && offset < chunk.size && playback.current(epoch)) {
                    val count = speaker.write(chunk, offset, minOf(DUPLEX_FRAME_BYTES, chunk.size - offset))
                    // A concurrent flush pauses AudioTrack and can interrupt a blocking write.
                    if (!playback.current(epoch)) break
                    if (count <= 0) {
                        if (running) failed()
                        return
                    }
                    offset += count
                }
            }
        } catch (_: Exception) {
            if (running) failed()
        } finally {
            runCatching { speaker.stop() }
            runCatching { speaker.release() }
        }
    }

    @Suppress("DEPRECATION")
    private fun route() {
        try {
            if (Build.VERSION.SDK_INT >= 31) {
                val available = audio.availableCommunicationDevices
                val type = communicationRoute(available.map { it.type })
                val device = available.firstOrNull { it.type == type }
                if (device == null || !audio.setCommunicationDevice(device)) audio.clearCommunicationDevice()
            } else {
                audio.isSpeakerphoneOn = legacySpeakerphone(audio.getDevices(AudioManager.GET_DEVICES_OUTPUTS).map { it.type })
            }
        } catch (_: Exception) {
            // Keep the platform default route rather than failing an active conversation.
        }
    }

    @Suppress("DEPRECATION")
    private fun restoreRoute() {
        runCatching { audio.unregisterAudioDeviceCallback(devices) }
        try {
            if (Build.VERSION.SDK_INT >= 31) audio.clearCommunicationDevice()
            else audio.isSpeakerphoneOn = previousSpeaker
        } catch (_: Exception) {
        }
        runCatching { audio.mode = previousMode }
    }
}
