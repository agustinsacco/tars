package com.saccolabs.tars

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.os.SystemClock
import android.view.HapticFeedbackConstants
import com.journeyapps.barcodescanner.ScanIntentResult
import com.journeyapps.barcodescanner.ScanOptions
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.Exceptions
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.util.concurrent.Executors
import okhttp3.CertificatePinner
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject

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

private const val OPEN_REQUEST = 842
private const val SCAN_REQUEST = 843

/** Pairing and the verified companion page. The bearer never crosses into JavaScript. */
class TarsCompanionModule : Module() {
    private val context: Context get() = appContext.reactContext ?: throw Exceptions.ReactContextLost()
    private val store by lazy { SessionStore(context) }
    private val worker = Executors.newSingleThreadExecutor()
    private var identity: Identity? = null
    private var pending: Pending? = null
    private var result: Promise? = null

    override fun definition() = ModuleDefinition {
        Name("TarsCompanion")

        Constant("supportsUpdates") { AndroidUpdates.supported(context) }
        Constant("supportsReminders") { true }

        OnActivityResult { activity, (requestCode, resultCode, data) ->
            val promise = result ?: return@OnActivityResult
            if (requestCode == OPEN_REQUEST) {
                result = null
                promise.resolve(data?.getStringExtra("status"))
            } else if (requestCode == SCAN_REQUEST) {
                val scan = ScanIntentResult.parseActivityResult(resultCode, data)
                result = null
                val code = scan.contents?.takeIf { it.length <= 4096 }
                if (code != null) activity.window.decorView.performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                promise.resolve(if (resultCode == Activity.RESULT_FIRST_USER) "" else code)
            }
        }

        OnDestroy { worker.shutdownNow() }

        Function("updates") {
            appContext.currentActivity?.let { it.runOnUiThread { AndroidUpdates.show(it) } }
            Unit
        }

        AsyncFunction("scan") { promise: Promise ->
            launch(promise) {
                val scan = ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE)
                    .setCaptureActivity(InviteScanner::class.java).setOrientationLocked(false)
                    .setBeepEnabled(false).setBarcodeImageEnabled(false)
                it.startActivityForResult(scan.createScanIntent(it), SCAN_REQUEST)
            }
        }

        AsyncFunction("open") { promise: Promise ->
            launch(promise) { it.startActivityForResult(Intent(it, CompanionActivity::class.java), OPEN_REQUEST) }
        }

        AsyncFunction("saved") { promise: Promise ->
            run(promise, "Cannot unlock the saved pairing. Unlock your phone and retry.") {
                store.load()?.identity?.origin
            }
        }

        AsyncFunction("forget") { promise: Promise ->
            run(promise, "Could not remove this pairing.") {
                identity = null
                pending = null
                DeviceReminders.clearPairing(context)
                null
            }
        }

        AsyncFunction("lastIssue") { promise: Promise ->
            run(promise, "Cannot check connection status.") { store.lastIssue() }
        }

        AsyncFunction("reminderStatus") { promise: Promise ->
            run(promise, "Cannot read reminder settings.") { DeviceReminders.status(context) }
        }

        AsyncFunction("setReminders") { enabled: Boolean, promise: Promise ->
            run(promise, "Could not change device reminders.") { DeviceReminders.setEnabled(context, enabled) }
        }

        AsyncFunction("inspect") { url: String, expected: String, promise: Promise ->
            run(promise, "Check your private HTTPS address, connection, certificate and invite fingerprint.") {
                identity = null
                pending = null
                val host = PrivateHost(url).hello()
                host.checkInvite(expected)
                identity = host
                mapOf("origin" to host.origin, "fingerprint" to host.fingerprint)
            }
        }

        AsyncFunction("start") { code: String, name: String, promise: Promise ->
            run(promise, "Could not pair. Check the invite code, expiry and network.") {
                val host = checkNotNull(identity)
                val body = JSONObject().put("code", code).put("name", name)
                val (pair, _) = PrivateHost(host.origin, host.pin).exchange("/v2/pair/start", body)
                val invitation = Pending(pair.field("id"), pair.field("secret"), SystemClock.elapsedRealtime() + 120000)
                pending = invitation
                invitation.id
            }
        }

        AsyncFunction("claim") { promise: Promise ->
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
    }

    private fun run(promise: Promise, message: String, task: () -> Any?) {
        worker.execute {
            try {
                promise.resolve(task())
            } catch (_: Exception) {
                promise.reject("TARS", message, null)
            }
        }
    }

    private fun launch(promise: Promise, task: (Activity) -> Unit) {
        val activity = appContext.currentActivity
            ?: return promise.reject("TARS", "Return to Tars and try again.", null)
        activity.runOnUiThread {
            if (activity.isFinishing || activity.isDestroyed || result != null) {
                promise.reject("TARS", "Return to Tars and try again.", null)
            } else {
                result = promise
                try {
                    task(activity)
                } catch (_: Exception) {
                    result = null
                    promise.reject("TARS", "Could not open this screen.", null)
                }
            }
        }
    }
}
