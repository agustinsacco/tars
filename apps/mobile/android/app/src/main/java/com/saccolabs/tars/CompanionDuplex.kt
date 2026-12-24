package com.saccolabs.tars

import android.media.AudioManager
import android.os.Handler
import android.os.Looper
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString
import org.json.JSONObject

/**
 * One realtime socket and one audio session for the companion page. Call from the UI thread. Every
 * event carries the page's socket or capture number, and nothing is emitted after the page closes,
 * stops or replaces that resource. Raw audio and socket text are relayed, never logged.
 * `live` reports every start and end of the audio session.
 */
internal class CompanionDuplex(
    private val audioManager: AudioManager,
    private val live: (Boolean) -> Unit,
    private val emit: (JSONObject) -> Unit
) {
    private val main = Handler(Looper.getMainLooper())
    private var socket: WebSocket? = null
    private var socketId = 0L
    private var audio: DuplexAudio? = null
    private var captureId = 0L
    val capturing get() = audio != null

    fun open(transport: CompanionTransport, id: Long) {
        closeSocket()
        socketId = id
        val listener = object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) = post(webSocket) { socketEvent("open", id) }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (text.length > MAX_SOCKET_TEXT) webSocket.cancel()
                else post(webSocket) { socketEvent("message", id, text) }
            }

            // The realtime protocol is text only.
            override fun onMessage(webSocket: WebSocket, bytes: ByteString) = webSocket.cancel()

            override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
                webSocket.close(1000, null)
                post(webSocket) { lost(id) }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) = post(webSocket) { lost(id) }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) =
                post(webSocket) { lost(id) }
        }
        socket = runCatching { transport.socket(listener) }.getOrElse {
            socketEvent("close", id)
            return
        }
    }

    fun refuseSocket(id: Long) = socketEvent("close", id)

    fun send(id: Long, text: String) {
        val current = socket ?: return
        if (id != socketId) return
        if (text.length > MAX_SOCKET_TEXT || current.queueSize() > MAX_SOCKET_QUEUE || !current.send(text)) {
            // Never let a stalled network build an unbounded backlog. The server stops the session.
            closeSocket(1008)
            socketEvent("close", id)
        }
    }

    fun close(id: Long) {
        if (id == socketId) closeSocket()
    }

    /** Throws if the device cannot start capture. The caller reports audioError. */
    fun startAudio(id: Long) {
        stopAudio()
        captureId = id
        lateinit var engine: DuplexAudio
        val encoder = java.util.Base64.getEncoder()
        val pending = java.util.concurrent.atomic.AtomicInteger()
        engine = DuplexAudio(audioManager, main, frame = { pcm ->
            // Bound native capture even when the UI thread stalls. Never replay old speech.
            if (pending.incrementAndGet() > 8) {
                pending.decrementAndGet()
            } else {
                val captured = android.os.SystemClock.elapsedRealtime()
                val text = encoder.encodeToString(pcm)
                main.post {
                    pending.decrementAndGet()
                    if (audio === engine && android.os.SystemClock.elapsedRealtime() - captured < 200)
                        audioEvent("pcm", id, text)
                }
            }
        }, failed = {
            main.post {
                if (audio === engine) {
                    stopAudio()
                    audioEvent("audioError", id, "unavailable")
                }
            }
        })
        engine.start()
        audio = engine
        live(true)
        audioEvent("audioReady", id, if (engine.echoCancelled) "aec" else "voice")
    }

    fun play(id: Long, pcm: String) {
        val engine = audio ?: return
        if (id != captureId) return
        val bytes = decodePlayback(pcm) ?: return
        engine.play(bytes)
    }

    fun drain(id: Long, token: Long) {
        val engine = audio ?: return
        if (id != captureId || token <= 0) return
        engine.drain { complete ->
            if (audio === engine) {
                emit(JSONObject().put("duplex", if (complete) "drained" else "drainFailed")
                    .put("capture", id).put("token", token))
            }
        }
    }

    fun flush(id: Long) {
        if (id == captureId) audio?.flush()
    }

    fun stopAudio(id: Long) {
        if (id == captureId) stopAudio()
    }

    fun refuseAudio(id: Long, reason: String) = audioEvent("audioError", id, reason)

    /** Lifecycle stop: no events. The page receives tars:interrupt separately. */
    fun stop() {
        stopAudio()
        closeSocket()
    }

    private fun stopAudio() {
        val engine = audio ?: return
        audio = null
        live(false)
        engine.stop()
    }

    private fun closeSocket(code: Int = 1000) {
        val current = socket ?: return
        socket = null
        // Asynchronous; OkHttp cancels the connection if the host never acknowledges.
        current.close(code, null)
    }

    private fun lost(id: Long) {
        socket = null
        socketEvent("close", id)
    }

    private fun post(webSocket: WebSocket, action: () -> Unit) {
        main.post { if (socket === webSocket) action() }
    }

    private fun socketEvent(type: String, id: Long, text: String? = null) =
        emit(JSONObject().put("duplex", type).put("socket", id).apply { if (text != null) put("text", text) })

    private fun audioEvent(type: String, id: Long, text: String? = null) =
        emit(JSONObject().put("duplex", type).put("capture", id).apply { if (text != null) put("text", text) })
}
