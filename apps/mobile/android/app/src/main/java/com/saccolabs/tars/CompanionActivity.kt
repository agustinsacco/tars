package com.saccolabs.tars

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.Executors
import javax.net.ssl.SSLPeerUnverifiedException
import org.json.JSONObject

class CompanionActivity : Activity() {
    companion object {
        private const val MIC_REQUEST = 1
        private const val DUPLEX_MIC_REQUEST = 3
    }

    private val page = CompanionLifecycle()
    private val workers = Executors.newFixedThreadPool(4)
    private val store by lazy { SessionStore(this) }
    private val drafts = java.util.concurrent.ThreadPoolExecutor(1, 1, 0L,
        java.util.concurrent.TimeUnit.MILLISECONDS, java.util.concurrent.ArrayBlockingQueue<Runnable>(1),
        java.util.concurrent.ThreadPoolExecutor.DiscardOldestPolicy())
    private var cover: OpeningView? = null
    private lateinit var surface: FrameLayout

    private fun rendered(web: WebView) {
        if (browser !== web || isFinishing) return
        page.rendered()
        reveal(web)
    }

    private fun reveal(web: WebView) {
        if (page.secure || isFinishing) return
        window.clearFlags(WindowManager.LayoutParams.FLAG_SECURE)
        val overlay = cover ?: return
        cover = null
        web.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        overlay.animate().alpha(0f).setDuration(180).withEndAction {
            (overlay.parent as? ViewGroup)?.removeView(overlay)
        }.start()
    }
    private var transport: CompanionTransport? = null
    private var pairedSession: Session? = null
    private var browser: WebView? = null
    private var microphone: PermissionRequest? = null
    private var micPermissionPending = false
    private var picker: CompanionPicker? = null
    private val audio by lazy { checkNotNull(getSystemService(AudioManager::class.java)) }
    private val duplex by lazy { CompanionDuplex(audio, ::keepAwake, ::duplexEvent) }
    private var duplexReply: JavaScriptReplyProxy? = null
    private var duplexMic: Long? = null
    private var duplexMicPending = false
    private var focused = false
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener { change -> if (change < 0) interrupt() }.build()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        applyContentInsets()
        if (Build.VERSION.SDK_INT >= 33) setRecentsScreenshotEnabled(false)
        surface = FrameLayout(this)
        setContentView(surface)
        volumeControlStream = AudioManager.STREAM_MUSIC
    }

    override fun onStart() {
        super.onStart()
        if (isFinishing) return
        val supported = runCatching {
            WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) &&
                WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)
        }.getOrDefault(false)
        if (!supported) return exit("Update Android System WebView before opening Tars.")
        connect()
    }

    /** The saved pairing has a new TLS key. A page opened with the old one cannot continue. */
    private fun reopen(attempt: Int, renewed: Boolean = false) = runOnUiThread {
        if (isFinishing || attempt != page.generation) return@runOnUiThread
        val resumed = page.resumed
        destroyPage()
        if (resumed) page.resume()
        connect(renewed)
    }

    private fun connect(renewed: Boolean = false) {
        val attempt = page.generation
        val retained = transport
        val previousSession = pairedSession
        if (cover == null) cover = OpeningView(this).also { surface.addView(it) }
        workers.execute {
            var checking: Session? = null
            try {
                val session = checkNotNull(store.load())
                checking = session
                if (retained != null) {
                    check(session.matches(previousSession))
                    // The background reminder check can follow a renewal first.
                    if (session.identity != previousSession?.identity) return@execute reopen(attempt)
                }
                val channel = retained ?: CompanionTransport(session) { bytes ->
                    runCatching { DeviceReminders.onCalendar(this, session, bytes) }
                }
                try {
                    channel.verifyPairing { attempt == page.generation }
                    check(session.matches(store.load()))
                } catch (_: PairingRejected) {
                    if (retained == null || attempt == page.generation) channel.close()
                    if (attempt == page.generation) {
                        runCatching { DeviceReminders.pauseChecks(this, session) }
                        runCatching { store.noteIssue(session, "AUTH") }
                        runOnUiThread { if (attempt == page.generation) exit("AUTH") }
                    }
                    return@execute
                } catch (error: Exception) {
                    if (retained == null) channel.close()
                    if (error !is SSLPeerUnverifiedException || renewed || attempt != page.generation) throw error
                    store.renew(session, renewedSession(session))
                    return@execute reopen(attempt, renewed = true)
                }
                val resume = if (retained == null) runCatching { store.workspace(session) }.getOrDefault("") else ""
                if (attempt == page.generation) runCatching { DeviceReminders.onOpen(this, session) }
                runOnUiThread {
                    if (isFinishing || !page.verify(attempt)) {
                        if (retained == null) channel.close()
                    } else if (retained == null) {
                        transport = channel
                        pairedSession = session
                        runCatching { showCompanion(channel, resume) }.onFailure {
                            destroyPage()
                            exit("Could not start Android System WebView. Update it and try again.")
                        }
                    } else resumeVerifiedPage()
                }
            } catch (error: Exception) {
                val issue = connectionIssue(error)
                if (attempt == page.generation) checking?.let { runCatching { store.noteIssue(it, issue) } }
                runOnUiThread {
                    if (attempt == page.generation) exit(issue)
                }
            }
        }
    }

    private fun showCompanion(channel: CompanionTransport, resume: String) {
        val view = WebView(this)
        browser = view
        val host = channel.host
        view.setBackgroundColor(Color.rgb(5, 5, 5))
        view.settings.apply {
            javaScriptEnabled = true
            allowFileAccess = false
            allowContentAccess = false
            domStorageEnabled = false
            cacheMode = WebSettings.LOAD_NO_CACHE
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
            setGeolocationEnabled(false)
            setSupportMultipleWindows(false)
            mediaPlaybackRequiresUserGesture = false
        }
        CookieManager.getInstance().setAcceptCookie(false)
        view.webViewClient = object : WebViewClient() {
            override fun onRenderProcessGone(web: WebView, detail: RenderProcessGoneDetail): Boolean {
                if (browser === web) {
                    destroyPage(rendererGone = true)
                    exit("Android closed the Tars page. Open Tars to reconnect.")
                }
                return true
            }

            override fun onPageFinished(web: WebView, url: String) {
                // Older hosts have no ready event. Never leave a permanent overlay.
                if (browser === web) web.postDelayed({ rendered(web) }, 1800L)
            }
            // The companion is a single document. No external intents or replacement pages.
            override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest) = true

            override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse {
                if (!page.verified) return channel.blocked()
                val response = try { channel.asset(request) } catch (_: Exception) { channel.blocked() }
                if (request.isForMainFrame && response.statusCode != 200) {
                    runOnUiThread { if (browser === web) exit("NETWORK") }
                }
                return response
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(web: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (!page.visible || isFinishing || browser !== web || transport !== channel || micPermissionPending ||
                    duplexMicPending || microphone != null || picker?.pending == true || !host.sameOrigin(web.url.orEmpty())) return false
                val request = CompanionPicker.create(this@CompanionActivity, workers, params, callback) ?: return false
                picker?.cancel()
                picker = request
                // Do not retain a page during a picker until its capture tracks have been interrupted.
                interrupt { stopped ->
                    if (picker === request) {
                        if (stopped == "true" && page.visible && !isFinishing) request.start()
                        else request.cancel()
                    }
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                if (browser !== view) return
                // Native realtime capture and WebView capture never share the microphone.
                if (!page.visible || isFinishing || picker?.pending == true || microphone != null ||
                    micPermissionPending || duplexMicPending || duplexMic != null || duplex.capturing ||
                    !host.sameOrigin(request.origin.toString()) ||
                    !request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))) {
                    runCatching { request.deny() }
                    return
                }
                microphone = request
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    answerMic()
                } else {
                    micPermissionPending = true
                    runCatching { requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), MIC_REQUEST) }
                        .onFailure {
                            micPermissionPending = false
                            denyMic()
                        }
                }
            }

            override fun onPermissionRequestCanceled(request: PermissionRequest) {
                if (request === microphone) microphone = null
            }
        }
        val origins = setOf(host.origin)
        WebViewCompat.addWebMessageListener(view, "ReactNativeWebView", origins) { web, message, origin, main, reply ->
            if (browser === web && main && message.type == WebMessageCompat.TYPE_STRING && host.sameOrigin(origin.toString())) {
                message.data?.let { receive(it, channel, reply) }
            }
        }
        val script = assets.open("transport.js").bufferedReader().use { it.readText() }
        WebViewCompat.addDocumentStartJavaScript(view, resume + script + "\nwindow.__TARS_UPDATES__ = " +
            AndroidUpdates.supported(this) + ";", origins)
        view.importantForAccessibility = View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        surface.addView(view, 0)
        val attempt = page.generation
        view.postDelayed({
            if (browser === view && page.generation == attempt && !page.ready) exit("NETWORK")
        }, 30000L)
        view.loadUrl("${host.origin}/")
    }

    private fun receive(raw: String, channel: CompanionTransport, reply: JavaScriptReplyProxy) {
        if (isFinishing || raw.length > 12 * 1024 * 1024) return
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val type = message.optString("type")
        if (!page.verified && type != "fetch") return
        when (type) {
            "fetch" -> {
                val id = message.optLong("id")
                val failure = JSONObject().put("id", id).put("error", true)
                val session = pairedSession
                val attempt = page.generation
                if (!page.verified || session == null || !channel.reserve(id)) {
                    runCatching { reply.postMessage(failure.toString()) }
                    return
                }
                workers.execute {
                    val response = try {
                        channel.request(message)
                    } catch (_: PairingRejected) {
                        if (attempt == page.generation) {
                            runOnUiThread {
                                if (transport === channel && attempt == page.generation) {
                                    channel.close()
                                    exit("AUTH")
                                }
                            }
                            runCatching { DeviceReminders.pauseChecks(this, session) }
                            runCatching { store.noteIssue(session, "AUTH") }
                        }
                        return@execute
                    } catch (error: Exception) {
                        // Renewed while the page is open. Open it again unless the microphone is in use.
                        if (error is SSLPeerUnverifiedException) runOnUiThread {
                            if (transport === channel && !duplex.capturing) reopen(attempt)
                        }
                        failure
                    } finally {
                        channel.abort(id)
                    }
                    runOnUiThread {
                        if (transport !== channel || isFinishing) return@runOnUiThread
                        val current = page.verified && page.generation == attempt
                        runCatching { reply.postMessage((if (current) response else failure).toString()) }
                    }
                }
            }
            "ready" -> if (transport === channel) browser?.let { web ->
                web.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) { rendered(web) }
                })
            }
            "workspace" -> if (transport === channel && raw.length <= 200000) {
                val session = pairedSession ?: return
                val state = message.optJSONObject("value") ?: return
                drafts.execute { runCatching { store.saveWorkspace(session, state) } }
            }
            "abort" -> channel.abort(message.optLong("id"))
            "updates" -> if (page.visible && picker?.pending != true && channel === transport) AndroidUpdates.show(this)
            "oauth" -> if (page.visible && picker?.pending != true && channel === transport) {
                val origin = pairedSession?.identity?.origin ?: return
                val url = message.optString("url")
                if (!isProviderAuthorization(url, origin)) return
                runCatching {
                    startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)).apply {
                        addCategory(Intent.CATEGORY_BROWSABLE)
                    })
                }.onFailure {
                    android.widget.Toast.makeText(this, "Open a browser to connect your account.", android.widget.Toast.LENGTH_LONG).show()
                }
            }
            "duplex" -> if (transport === channel) duplexCommand(message, channel, reply)
            "logout" -> forget(null)
            "haptic" -> if (page.visible) browser?.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            "audio" -> if (message.optBoolean("active") && page.visible && picker?.pending != true) {
                if (!focused) focused = runCatching {
                    audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                }.getOrDefault(false)
                if (focused) mutePlayback(false) else interrupt()
            } else if (!duplex.capturing) releaseFocus()
        }
    }

    private fun duplexCommand(message: JSONObject, channel: CompanionTransport, reply: JavaScriptReplyProxy) {
        duplexReply = reply
        val socket = message.optLong("socket")
        val capture = message.optLong("capture")
        when (message.optString("op")) {
            "open" -> if (page.visible && picker?.pending != true) duplex.open(channel, socket) else duplex.refuseSocket(socket)
            "send" -> (message.opt("text") as? String)?.let { duplex.send(socket, it) }
            "close" -> duplex.close(socket)
            "startAudio" -> startDuplexAudio(capture)
            "play" -> (message.opt("pcm") as? String)?.let { duplex.play(capture, it) }
            "drain" -> duplex.drain(capture, message.optLong("token"))
            "flush" -> duplex.flush(capture)
            "stopAudio" -> {
                if (duplexMic == capture) duplexMic = null
                if (duplex.capturing) {
                    duplex.stopAudio(capture)
                    if (!duplex.capturing) releaseFocus()
                }
            }
        }
    }

    // Voice stops when the screen turns off, so a hands-free conversation must keep it on.
    private fun keepAwake(live: Boolean) {
        if (live) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
    }

    private fun duplexEvent(event: JSONObject) {
        if (event.optString("duplex") == "audioError" && !duplex.capturing && event.optString("text") == "unavailable") {
            releaseFocus()
        }
        val reply = duplexReply ?: return
        if (browser == null || !page.verified || isFinishing) return
        runCatching { reply.postMessage(event.toString()) }
    }

    // Called from the page's Talk action. Android shows its own prompt when RECORD_AUDIO is missing.
    private fun startDuplexAudio(id: Long) {
        if (!page.visible || isFinishing || picker?.pending == true || microphone != null || micPermissionPending ||
            duplexMicPending) return duplex.refuseAudio(id, "busy")
        duplexMic = id
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) return beginDuplexAudio()
        duplexMicPending = true
        runCatching { requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), DUPLEX_MIC_REQUEST) }.onFailure {
            duplexMicPending = false
            duplexMic = null
            duplex.refuseAudio(id, "permission")
        }
    }

    // Starts only the capture requested by the page before a permission prompt; never on a later resume.
    private fun beginDuplexAudio() {
        val id = duplexMic ?: return
        if (!page.visible || duplexMicPending || isFinishing) return
        duplexMic = null
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) {
            return duplex.refuseAudio(id, "permission")
        }
        if (picker?.pending == true || microphone != null || browser == null) return duplex.refuseAudio(id, "busy")
        if (!focused) focused = runCatching {
            audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        }.getOrDefault(false)
        if (!focused) return duplex.refuseAudio(id, "busy")
        try {
            duplex.startAudio(id)
            // Verified Core readback uses Web Audio, which is muted on pause or focus loss.
            mutePlayback(false)
            volumeControlStream = AudioManager.STREAM_VOICE_CALL
        } catch (_: Exception) {
            releaseFocus()
            duplex.refuseAudio(id, "unavailable")
        }
    }

    private fun releaseFocus() {
        volumeControlStream = AudioManager.STREAM_MUSIC
        if (focused) runCatching { audio.abandonAudioFocusRequest(focus) }
        focused = false
    }

    private fun mutePlayback(muted: Boolean) {
        val web = browser ?: return
        runCatching {
            if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) WebViewCompat.setAudioMuted(web, muted)
        }
    }

    private fun interrupt(after: ValueCallback<String>? = null) {
        duplexMic = null
        duplex.stop()
        mutePlayback(true)
        releaseFocus()
        val web = browser ?: return
        runCatching { web.evaluateJavascript("window.dispatchEvent(new Event('tars:interrupt'))", after) }
            .onFailure { after?.onReceiveValue("false") }
    }

    private fun denyMic() {
        val request = microphone ?: return
        microphone = null
        runCatching { request.deny() }
    }

    private fun answerMic() {
        val request = microphone ?: return
        if (!page.visible || micPermissionPending) return
        if (isFinishing || picker?.pending == true || browser == null ||
            checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED) return denyMic()
        microphone = null
        runCatching { request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE)) }
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results)
        if (requestCode == MIC_REQUEST && micPermissionPending) {
            micPermissionPending = false
            if (permissions.singleOrNull() == Manifest.permission.RECORD_AUDIO &&
                results.singleOrNull() == PackageManager.PERMISSION_GRANTED) answerMic() else denyMic()
        }
        if (requestCode == DUPLEX_MIC_REQUEST && duplexMicPending) {
            duplexMicPending = false
            val id = duplexMic
            if (permissions.singleOrNull() == Manifest.permission.RECORD_AUDIO &&
                results.singleOrNull() == PackageManager.PERMISSION_GRANTED) beginDuplexAudio()
            else if (id != null) {
                duplexMic = null
                duplex.refuseAudio(id, "permission")
            }
        }
        if (requestCode == CompanionPicker.REQUEST) {
            picker?.permissionResult(permissions.singleOrNull() == Manifest.permission.CAMERA &&
                results.singleOrNull() == PackageManager.PERMISSION_GRANTED)
            if (page.visible && !isFinishing) picker?.resume()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == CompanionPicker.REQUEST) {
            picker?.result(resultCode, data)
            if (page.visible && !isFinishing) picker?.resume()
        }
    }

    override fun onResume() {
        super.onResume()
        page.resume()
        resumeVerifiedPage()
    }

    private fun resumeVerifiedPage() {
        if (!page.resumed || !page.verified || isFinishing) return
        val web = browser ?: return
        val retained = web.visibility == View.INVISIBLE
        web.visibility = View.VISIBLE
        web.onResume()
        if (retained) web.evaluateJavascript("window.dispatchEvent(new Event('tars:resume'))", null)
        reveal(web)
        answerMic()
        beginDuplexAudio()
        picker?.resume()
    }

    override fun onPause() {
        val id = page.pause()
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        if (picker?.pending == true && picker?.external != true) picker?.cancel()
        if (microphone == null && !duplexMicPending) {
            interrupt { stopped -> if (stopped == "true") page.confirmInterrupt(id) }
            browser?.onPause()
        } else {
            // A runtime permission prompt pauses the activity. Keep only the pending request alive.
            mutePlayback(true)
            releaseFocus()
        }
        super.onPause()
    }

    private fun forget(reason: String?) {
        transport?.close()
        interrupt()
        exit(clearPairing(pairedSession, reason))
    }

    private fun clearPairing(session: Session?, reason: String?): String? =
        runCatching { DeviceReminders.clearPairing(this, session); reason }
            .getOrElse { "Could not clear pairing. Forget this phone before reconnecting." }

    private fun exit(status: String?) {
        if (isFinishing || isDestroyed) return
        window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        setResult(RESULT_OK, Intent().putExtra("status", status))
        finish()
    }

    override fun onStop() {
        val retain = page.stop(picker?.external == true, microphone != null || micPermissionPending || duplexMicPending)
        releaseFocus()
        if (!isFinishing && retain) {
            browser?.visibility = View.INVISIBLE
            transport?.cancelRequests()
        } else destroyPage()
        super.onStop()
    }

    private fun destroyPage(rendererGone: Boolean = false) {
        page.discard()
        val view = browser
        browser = null
        if (rendererGone) microphone = null else denyMic()
        duplex.stop()
        duplexMic = null
        duplexReply = null
        picker?.cancel(rendererGone)
        picker = null
        releaseFocus()
        transport?.close()
        transport = null
        pairedSession = null
        if (view != null) {
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
        }
    }

    override fun onDestroy() {
        destroyPage()
        drafts.shutdown()
        workers.shutdownNow()
        super.onDestroy()
    }
}
