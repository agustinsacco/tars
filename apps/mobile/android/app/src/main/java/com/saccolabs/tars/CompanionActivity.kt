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
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.PermissionRequest
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.ProgressBar
import androidx.webkit.JavaScriptReplyProxy
import androidx.webkit.WebMessageCompat
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import java.util.concurrent.Executors
import org.json.JSONObject

class CompanionActivity : Activity() {
    private val workers = Executors.newFixedThreadPool(4)
    private val store by lazy { SessionStore(this) }
    private var transport: CompanionTransport? = null
    private var pairedSession: Session? = null
    private var browser: WebView? = null
    private var microphone: PermissionRequest? = null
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
        setContentView(ProgressBar(this))
        workers.execute {
            try {
                val session = checkNotNull(store.load())
                val channel = CompanionTransport(session) { bytes ->
                    runCatching { DeviceReminders.onCalendar(this, session, bytes) }
                }
                try { check(channel.host.hello() == session.identity) } catch (error: Exception) {
                    channel.close()
                    throw error
                }
                runCatching { DeviceReminders.onOpen(this, session) }
                runOnUiThread {
                    if (generation == attempt && !isFinishing) {
                        transport = channel
                        pairedSession = session
                        showCompanion(channel)
                    } else channel.close()
                }
            } catch (_: Exception) {
                runOnUiThread {
                    if (generation == attempt) exit("Cannot verify the host. Check your network. If its key changed, verify it locally and pair again.")
                }
            }
        }
    }

    private fun showCompanion(channel: CompanionTransport) {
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
            // The companion is a single document. No external intents or replacement pages.
            override fun shouldOverrideUrlLoading(web: WebView, request: WebResourceRequest) = true

            override fun shouldInterceptRequest(web: WebView, request: WebResourceRequest): WebResourceResponse {
                val response = try { channel.asset(request) } catch (_: Exception) { channel.blocked() }
                if (request.isForMainFrame && response.statusCode != 200) {
                    runOnUiThread { if (browser === web) exit("Could not load the companion on this host.") }
                }
                return response
            }
        }
        view.webChromeClient = object : WebChromeClient() {
            override fun onPermissionRequest(request: PermissionRequest) {
                if (!resumed || microphone != null || browser !== view || !host.sameOrigin(request.origin.toString()) ||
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
        WebViewCompat.addDocumentStartJavaScript(view, script, origins)
        setContentView(view)
        view.loadUrl("${host.origin}/")
    }

    private fun receive(raw: String, channel: CompanionTransport, reply: JavaScriptReplyProxy) {
        if (isFinishing || raw.length > 12 * 1024 * 1024) return
        val message = runCatching { JSONObject(raw) }.getOrNull() ?: return
        when (message.optString("type")) {
            "fetch" -> {
                val id = message.optLong("id")
                val failure = JSONObject().put("id", id).put("error", true)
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
                        } else reply.postMessage(response.toString())
                    }
                }
            }
            "abort" -> channel.abort(message.optLong("id"))
            "oauth" -> if (resumed && channel === transport) {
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
            "audio" -> if (message.optBoolean("active") && resumed) {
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

    private fun interrupt() {
        mutePlayback(true)
        browser?.evaluateJavascript("window.dispatchEvent(new Event('tars:interrupt'))", null)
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
    }

    override fun onResume() {
        super.onResume()
        resumed = true
        browser?.onResume()
        answerMic()
    }

    override fun onPause() {
        resumed = false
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
        // Never keep an unattended microphone or page alive, even if its JS has stalled.
        generation++
        releaseFocus()
        microphone?.deny()
        microphone = null
        transport?.close()
        transport = null
        pairedSession = null
        browser?.let { view ->
            browser = null
            (view.parent as? ViewGroup)?.removeView(view)
            view.destroy()
        }
        super.onStop()
    }

    override fun onDestroy() {
        workers.shutdownNow()
        super.onDestroy()
    }
}
