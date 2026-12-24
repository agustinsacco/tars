package com.saccolabs.tars

import android.app.Activity
import android.content.Intent
import android.os.SystemClock
import com.facebook.react.BaseReactPackage
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.module.model.ReactModuleInfo
import com.facebook.react.module.model.ReactModuleInfoProvider
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import java.util.concurrent.Executors
import okhttp3.CertificatePinner
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

private const val MODULE = "TarsPairing"

class PairingPackage : BaseReactPackage() {
    override fun getModule(name: String, reactContext: ReactApplicationContext) =
        if (name == MODULE) PairingModule(reactContext) else null

    override fun getReactModuleInfoProvider() = ReactModuleInfoProvider {
        mapOf(MODULE to ReactModuleInfo(MODULE, PairingModule::class.java.name, false, false, false, false))
    }
}

private fun JSONObject.field(name: String): String = (get(name) as String).also {
    require(it.isNotBlank() && it.length <= 4096)
}

internal fun PrivateHost.exchange(path: String, body: JSONObject? = null): Pair<JSONObject, String> {
    val request = Request.Builder().url(origin + path).apply {
        if (body != null) post(body.toString().toRequestBody("application/json".toMediaType()))
    }.build()
    val call = client.newCall(request)
    call.timeout().timeout(15, java.util.concurrent.TimeUnit.SECONDS)
    return call.execute().use { response ->
        check(response.isSuccessful)
        val pin = CertificatePinner.pin(checkNotNull(response.handshake).peerCertificates.first())
        val json = checkNotNull(response.body).readLimited(65536).toString(Charsets.UTF_8)
        JSONObject(json) to pin
    }
}

internal fun PrivateHost.hello(): Identity {
    val (hello, pin) = exchange("/v2/hello")
    check(hello.get("version") == 2)
    return Identity(origin, pin, hello.field("fingerprint"))
}

private class Pending(val id: String, val secret: String, val deadline: Long)

class PairingModule(private val context: ReactApplicationContext) : ReactContextBaseJavaModule(context) {
    override fun getName() = MODULE
    override fun getConstants(): MutableMap<String, Any> =
        mutableMapOf("supportsUpdates" to AndroidUpdates.supported(context))
    private val store = SessionStore(context)
    private val worker = Executors.newSingleThreadExecutor()
    private var identity: Identity? = null
    private var pending: Pending? = null
    private var result: Promise? = null
    private val openRequest = 842
    private val scanRequest = 843
    private val listener = object : BaseActivityEventListener() {
        override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
            val promise = result ?: return
            if (requestCode == openRequest) {
                result = null
                promise.resolve(data?.getStringExtra("status"))
            } else if (requestCode == scanRequest) {
                val scan = ScanIntentResult.parseActivityResult(resultCode, data)
                result = null
                val code = scan.contents?.takeIf { it.length <= 4096 }
                if (code != null) activity.window.decorView.performHapticFeedback(android.view.HapticFeedbackConstants.VIRTUAL_KEY)
                promise.resolve(if (resultCode == Activity.RESULT_FIRST_USER) "" else code)
            }
        }
    }

    init { context.addActivityEventListener(listener) }

    override fun invalidate() {
        context.removeActivityEventListener(listener)
        worker.shutdownNow()
        super.invalidate()
    }

    private fun run(promise: Promise, message: String, task: () -> Any?) {
        worker.execute {
            try {
                promise.resolve(task())
            } catch (_: Exception) {
                promise.reject("TARS", message)
            }
        }
    }

    private fun launch(promise: Promise, task: (Activity) -> Unit) {
        context.runOnUiQueueThread {
            val activity = context.currentActivity
            if (activity == null || activity.isFinishing || activity.isDestroyed || result != null) {
                promise.reject("TARS", "Return to Tars and try again.")
            } else {
                result = promise
                try {
                    task(activity)
                } catch (_: Exception) {
                    result = null
                    promise.reject("TARS", "Could not open this screen.")
                }
            }
        }
    }

    @ReactMethod fun updates() {
        context.runOnUiQueueThread { context.currentActivity?.let(AndroidUpdates::show) }
    }

    @ReactMethod fun scan(promise: Promise) = launch(promise) {
        val scan = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
            .setCaptureActivity(InviteScanner::class.java).setOrientationLocked(false)
            .setBeepEnabled(false).setBarcodeImageEnabled(false)
        it.startActivityForResult(scan.createScanIntent(it), scanRequest)
    }

    @ReactMethod fun open(promise: Promise) = launch(promise) {
        it.startActivityForResult(Intent(it, CompanionActivity::class.java), openRequest)
    }

    @ReactMethod fun saved(promise: Promise) = run(promise, "Cannot unlock the saved pairing. Unlock your phone and retry.") {
        store.load()?.identity?.origin
    }

    @ReactMethod fun forget(promise: Promise) = run(promise, "Could not remove this pairing.") {
        identity = null
        pending = null
        DeviceReminders.clearPairing(context)
        null
    }

    @ReactMethod fun lastIssue(promise: Promise) = run(promise, "Cannot check connection status.") {
        store.lastIssue()
    }

    @ReactMethod fun reminderStatus(promise: Promise) = run(promise, "Cannot read reminder settings.") {
        DeviceReminders.status(context)
    }

    @ReactMethod fun setReminders(enabled: Boolean, promise: Promise) = run(promise, "Could not change device reminders.") {
        DeviceReminders.setEnabled(context, enabled)
    }

    @ReactMethod fun inspect(url: String, expected: String, promise: Promise) =
        run(promise, "Check your private HTTPS address, connection, certificate and invite fingerprint.") {
            identity = null
            pending = null
            val host = PrivateHost(url).hello()
            host.checkInvite(expected)
            identity = host
            Arguments.createMap().apply {
                putString("origin", host.origin)
                putString("fingerprint", host.fingerprint)
            }
        }

    @ReactMethod fun start(code: String, name: String, promise: Promise) =
        run(promise, "Could not pair. Check the invite code, expiry and network.") {
            val host = checkNotNull(identity)
            val body = JSONObject().put("code", code).put("name", name)
            val (pair, _) = PrivateHost(host.origin, host.pin).exchange("/v2/pair/start", body)
            val invitation = Pending(pair.field("id"), pair.field("secret"), SystemClock.elapsedRealtime() + 120000)
            pending = invitation
            invitation.id
        }

    @ReactMethod fun claim(promise: Promise) =
        run(promise, "Approval unavailable. Check your host and start a new invite.") {
            val host = checkNotNull(identity)
            val invitation = checkNotNull(pending)
            check(SystemClock.elapsedRealtime() < invitation.deadline)
            val body = JSONObject().put("id", invitation.id).put("secret", invitation.secret)
            val (pair, _) = PrivateHost(host.origin, host.pin).exchange("/v2/pair/claim", body)
            if (pair.optBoolean("pending")) false else {
                pair.field("deviceId")
                store.save(Session(host, pair.field("token")))
                identity = null
                pending = null
                true
            }
        }
}
