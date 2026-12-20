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
import android.os.Bundle
import android.view.HapticFeedbackConstants
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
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
import org.json.JSONObject

class CompanionActivity : Activity() {
    private val workers = Executors.newFixedThreadPool(4)
    private val store by lazy { SessionStore(this) }
    private val drafts = java.util.concurrent.ThreadPoolExecutor(1, 1, 0L,
        java.util.concurrent.TimeUnit.MILLISECONDS, java.util.concurrent.ArrayBlockingQueue<Runnable>(1),
        java.util.concurrent.ThreadPoolExecutor.DiscardOldestPolicy())
    private var cover: OpeningView? = null
    private lateinit var surface: FrameLayout

    private fun reveal(web: WebView) {
        if (browser !== web) return
        val overlay = cover ?: return
        cover = null
        web.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_AUTO
        overlay.animate().alpha(0f).setDuration(180).withEndAction {
            (overlay.parent as? ViewGroup)?.removeView(overlay)
        }.start()
    }
    private var transport: CompanionTransport? = null
    private var pairedSession: Session? = null
    private var browser: WebView? = null
    private var microphone: PermissionRequest? = null
    private var picker: CompanionPicker? = null
    @Volatile private var verified = false
    private var resumed = false
    private var generation = 0
    private val audio by lazy { checkNotNull(getSystemService(AudioManager::class.java)) }
    private var focused = false
    private val focus = AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN_TRANSIENT)
        .setAudioAttributes(AudioAttributes.Builder().setUsage(AudioAttributes.USAGE_MEDIA)
            .setContentType(AudioAttributes.CONTENT_TYPE_SPEECH).build())
        .setWillPauseWhenDucked(true)
        .setOnAudioFocusChangeListener { change -> if (change < 0) interrupt() }.build()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        privateWindow()
        volumeControlStream = AudioManager.STREAM_MUSIC
    }

    override fun onStart() {
        super.onStart()
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER) ||
            !WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) {
            exit("Update Android System WebView before opening Tars.")
            return
        }
        val attempt = ++generation
        val retained = transport
        val previousSession = pairedSession
        if (retained == null) {
            surface = FrameLayout(this)
            setContentView(surface)
        }
        cover = OpeningView(this).also { surface.addView(it) }
        workers.execute {
            try {
                val session = checkNotNull(store.load())
                if (retained != null) check(session.matches(previousSession))
                val channel = retained ?: CompanionTransport(session) { bytes ->
                    runCatching { DeviceReminders.onCalendar(this, session, bytes) }
                }
                try { check(channel.host.hello() == session.identity) } catch (error: Exception) {
                    if (retained == null) channel.close()
                    throw error
                }
                val resume = runCatching { store.workspace(session) }.getOrDefault("")
                runCatching { DeviceReminders.onOpen(this, session) }
                runOnUiThread {
                    if (generation == attempt && !isFinishing) {
                        verified = true
                        if (retained == null) {
                            transport = channel
                            pairedSession = session
                            showCompanion(channel, resume)
                        } else resumeVerifiedPage()
                    } else if (retained == null) channel.close()
                }
            } catch (_: Exception) {
                runOnUiThread {
                    if (generation == attempt) exit("Cannot verify the host. Check your network. If its key changed, verify it locally and pair again.")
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
            override fun onPageFinished(web: WebView, url: String) {
                // Older hosts have no ready event. Never leave a permanent overlay.
                web.postDelayed({ reveal(web) }, 1800L)
            }
            // The companion is a single document. No external intents or replacement pages.
            override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest) = true

            override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse {
                if (!verified) return channel.blocked()
                val response = try { channel.asset(request) } catch (_: Exception) { channel.blocked() }
                if (request.isForMainFrame && response.statusCode != 200) {
                    runOnUiThread { if (browser === web) exit("Could not load the companion on this host.") }
                }
                return response
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onShowFileChooser(web: WebView, callback: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean {
                if (!resumed || !verified || isFinishing || browser !== web || transport !== channel ||
                    microphone != null || picker?.pending == true || !host.sameOrigin(web.url.orEmpty())) return false
                val request = CompanionPicker.create(this@CompanionActivity, workers, params, callback) ?: return false
                picker?.cancel()
                picker = request
                // Do not retain a page during a picker until its capture tracks have been interrupted.
                interrupt { stopped ->
                    if (stopped == "true" && picker === request && resumed && verified && !isFinishing) request.start()
                    else request.cancel()
                }
                return true
            }

            override fun onPermissionRequest(request: PermissionRequest) {
                if (!resumed || !verified || picker?.pending == true || microphone != null ||
                    browser !== view || !host.sameOrigin(request.origin.toString()) ||
                    !request.resources.contentEquals(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))) {
                    request.deny()
                    return
                }
                microphone = request
                if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
                    answerMic()
                } else requestPermissions(arrayOf(Manifest.permission.RECORD_AUDIO), 1)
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
            (packageName == "com.saccolabs.tars") + ";", origins)
        view.importantForAccessibility = android.view.View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS
        surface.addView(view, 0)
        view.postDelayed({
            if (browser === view && cover != null) exit("Opening Tars timed out. Check your private connection and retry.")
        }, 30000L)
        view.loadUrl("${host.origin}/")
    }

    private fun receive(raw: String, channel: CompanionTransport, reply: JavaScriptReplyProxy) {
        if (isFinishing || raw.length > 12 * 1024 * 1024) return
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        val type = message.optString("type")
        if (!verified && type != "fetch") return
        when (type) {
            "fetch" -> {
                val id = message.optLong("id")
                val failure = JSONObject().put("id", id).put("error", true)
                if (!verified) return reply.postMessage(failure.toString())
                val session = pairedSession ?: return reply.postMessage(failure.toString())
                if (!channel.reserve(id)) return reply.postMessage(failure.toString())
                workers.execute {
                    val response = try { channel.request(message) } catch (_: Exception) {
                        failure
                    } finally {
                        channel.abort(id)
                    }
                    val revoked = response.optInt("status") == 401
                    val status = if (revoked) {
                        channel.close()
                        clearPairing(session, "Pairing expired or revoked. Pair again to continue.")
                    } else null
                    runOnUiThread {
                        if (transport !== channel || isFinishing) return@runOnUiThread
                        if (revoked) {
                            interrupt()
                            exit(status)
                        } else reply.postMessage((if (verified) response else failure).toString())
                    }
                }
            }
            "ready" -> if (transport === channel) browser?.let { web ->
                web.postVisualStateCallback(0, object : WebView.VisualStateCallback() {
                    override fun onComplete(requestId: Long) { reveal(web) }
                })
            }
            "workspace" -> if (transport === channel && raw.length <= 200000) {
                val session = pairedSession ?: return
                val state = message.optJSONObject("value") ?: return
                drafts.execute { runCatching { store.saveWorkspace(session, state) } }
            }
            "abort" -> channel.abort(message.optLong("id"))
            "updates" -> if (resumed && picker?.pending != true && channel === transport) AndroidUpdates.show(this)
            "oauth" -> if (resumed && picker?.pending != true && channel === transport) {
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
            "logout" -> forget(null)
            "haptic" -> if (resumed) browser?.performHapticFeedback(HapticFeedbackConstants.KEYBOARD_TAP)
            "audio" -> if (message.optBoolean("active") && resumed && picker?.pending != true) {
                if (!focused) focused = audio.requestAudioFocus(focus) == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
                if (focused) mutePlayback(false) else interrupt()
            } else releaseFocus()
        }
    }

    private fun releaseFocus() {
        if (focused) audio.abandonAudioFocusRequest(focus)
        focused = false
    }

    private fun mutePlayback(muted: Boolean) {
        if (WebViewFeature.isFeatureSupported(WebViewFeature.MUTE_AUDIO)) {
            browser?.let { WebViewCompat.setAudioMuted(it, muted) }
        }
    }

    private fun interrupt(after: ValueCallback<String>? = null) {
        mutePlayback(true)
        browser?.evaluateJavascript("window.dispatchEvent(new Event('tars:interrupt'))", after)
        releaseFocus()
    }

    private fun answerMic() {
        val request = microphone ?: return
        if (!resumed) return
        microphone = null
        if (checkSelfPermission(Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED) {
            request.grant(arrayOf(PermissionRequest.RESOURCE_AUDIO_CAPTURE))
        } else request.deny()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, results: IntArray) {
        super.onRequestPermissionsResult(requestCode, permissions, results)
        if (requestCode == 1) answerMic()
        if (requestCode == CompanionPicker.REQUEST) {
            picker?.permissionResult()
            if (resumed && verified && !isFinishing) picker?.resume()
        }
    }

    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode == CompanionPicker.REQUEST) {
            picker?.result(resultCode, data)
            if (resumed && verified && !isFinishing) picker?.resume()
        }
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        resumeVerifiedPage()
    }

    private fun resumeVerifiedPage() {
        if (!resumed || !verified || isFinishing) return
        browser?.visibility = View.VISIBLE
        browser?.onResume()
        answerMic()
        picker?.resume()
        if (picker != null) browser?.let { reveal(it) }
    }

    override fun onPause() {
        resumed = false
        if (picker?.pending == true && picker?.external != true) picker?.cancel()
        if (microphone == null) {
            interrupt()
            browser?.onPause()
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
        setResult(RESULT_OK, Intent().putExtra("status", status))
        finish()
    }

    override fun onStop() {
        generation++
        verified = false
        releaseFocus()
        microphone?.deny()
        microphone = null
        // Only a launched system picker may retain its paused, muted WebView and file callback.
        if (!isFinishing && picker?.external == true) browser?.visibility = View.INVISIBLE
        else destroyPage()
        super.onStop()
    }

    private fun destroyPage() {
        picker?.cancel()
        picker = null
        transport?.close()
        transport = null
        pairedSession = null
        browser?.let { view ->
            browser = null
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
