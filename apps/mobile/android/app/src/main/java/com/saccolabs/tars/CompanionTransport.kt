package com.saccolabs.tars

import android.util.Base64
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import java.io.ByteArrayInputStream
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.ForkJoinPool
import java.util.concurrent.TimeUnit
import okhttp3.Call
import okhttp3.HttpUrl
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject

internal class PairingRejected : Exception()
internal class HostChanged : Exception()

// Only fixed categories cross the activity boundary, never exception text, addresses or tokens.
internal fun connectionIssue(error: Exception): String = when (error) {
    is PairingRejected -> "AUTH"
    is HostChanged, is javax.net.ssl.SSLException -> "IDENTITY"
    is java.io.IOException -> "NETWORK"
    is java.security.GeneralSecurityException -> "LOCKED"
    else -> "VERIFY"
}
// Verification is read-only, even after a failed write. A stale attempt cannot unlock a page.
internal fun verifyDevice(expected: Identity, current: () -> Boolean, hello: () -> Identity,
                          devices: () -> JSONObject) {
    check(current())
    if (hello() != expected) throw HostChanged()
    check(current())
    val list = devices().getJSONArray("devices")
    check(current() && (0 until list.length()).any { list.getJSONObject(it).optBoolean("current") })
}

internal enum class ReminderRead(val path: String) { INBOX("/v2/inbox"), SETTINGS("/v2/settings") }

internal class CompanionTransport(
    private val session: Session,
    private val calendar: (ByteArray) -> Unit = {}
) {
    val host = PrivateHost(session.identity.origin, session.identity.pin)
    private val calls = ConcurrentHashMap<Long, Call>()
    private val active = ConcurrentHashMap.newKeySet<Long>()
    @Volatile private var closed = false
    // The upgrade keeps the pinned TLS identity and private DNS. Pings detect a silently dead route.
    private val sockets by lazy {
        host.client.newBuilder().callTimeout(0, TimeUnit.SECONDS).readTimeout(0, TimeUnit.SECONDS)
            .connectTimeout(10, TimeUnit.SECONDS).pingInterval(10, TimeUnit.SECONDS).build()
    }

    fun close() {
        if (closed) return
        closed = true
        cancelRequests()
        // Closing idle TLS sockets can perform network I/O, including during Activity teardown.
        val pool = host.client.connectionPool
        ForkJoinPool.commonPool().execute { pool.evictAll() }
    }

    fun cancelRequests() {
        active.clear()
        calls.values.forEach { it.cancel() }
        host.client.dispatcher.cancelAll()
    }

    // Reserve on the UI thread so abort also fences a request still waiting for a worker.
    fun reserve(id: Long): Boolean = !closed && active.size < 24 && active.add(id)

    fun abort(id: Long) {
        active.remove(id)
        calls.remove(id)?.cancel()
    }

    // Android's shouldInterceptRequest does not expose POST bodies. Only relay static GETs here.
    fun asset(request: WebResourceRequest): WebResourceResponse {
        val url = request.url.toString()
        if (closed || !host.sameOrigin(url) || request.method != "GET" || request.url.path.orEmpty().startsWith("/v2/")) {
            return blocked()
        }
        val call = host.client.newCall(Request.Builder().url(url).build())
        return call.execute().use { response ->
            if (response.code != 200) return blocked()
            val body = checkNotNull(response.body)
            val mime = response.header("Content-Type")?.substringBefore(';') ?: "application/octet-stream"
            if (request.isForMainFrame) check(mime == "text/html")
            val headers = mapOf(
                "Content-Security-Policy" to "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
                    "img-src 'self' data: blob:; font-src 'self'; media-src 'self' blob:; connect-src 'none'; " +
                    "base-uri 'none'; form-action 'none'; frame-ancestors 'none'; worker-src 'none'",
                "Cache-Control" to "no-store", "X-Content-Type-Options" to "nosniff",
                "Referrer-Policy" to "no-referrer", "Permissions-Policy" to "camera=(), geolocation=()"
            )
            WebResourceResponse(mime, "UTF-8", 200, "OK", headers,
                ByteArrayInputStream(body.readLimited(8L * 1024 * 1024)))
        }
    }

    fun blocked() = WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(),
        ByteArrayInputStream(byteArrayOf()))

    fun request(message: JSONObject): JSONObject {
        val id = message.getLong("id")
        val url = host.api(message.getString("path"))
        val method = message.getString("method")
        require(method in listOf("GET", "POST", "PATCH", "DELETE"))
        val data = Base64.decode(message.getString("body"), Base64.NO_WRAP)
        require(data.size <= 8 * 1024 * 1024)
        val mime = message.getString("contentType").substringBefore(';').ifEmpty { "application/json" }
        require(mime == "application/json" || (mime == "audio/wav" && url.encodedPath == "/v2/voice/transcribe"))
        val body = if (method == "GET" || (method == "DELETE" && data.isEmpty())) null
                   else data.toRequestBody(mime.toMediaType())
        val request = authenticated(url).method(method, body).build()
        val call = host.client.newCall(request)
        require(calls.putIfAbsent(id, call) == null)
        try {
            check(!closed && active.contains(id))
            return call.execute().use { response ->
                if (response.code == 401) throw PairingRejected()
                require(response.code !in 300..399)
                val bytes = checkNotNull(response.body).readLimited(8L * 1024 * 1024)
                if (response.code == 200 && method == "GET" && url.encodedPath == "/v2/calendar") calendar(bytes)
                JSONObject().put("id", id).put("status", response.code)
                    .put("contentType", response.header("Content-Type") ?: "application/json")
                    .put("body", Base64.encodeToString(bytes, Base64.NO_WRAP))
            }
        } finally {
            calls.remove(id, call)
        }
    }

    // A single-use ticket from POST /v2/realtime/ticket authenticates the first message, not the bearer.
    fun socket(listener: WebSocketListener): WebSocket {
        check(!closed)
        val request = Request.Builder().url(host.api("/v2/realtime/socket")).header("Origin", host.origin).build()
        return sockets.newWebSocket(request, listener)
    }

    fun verifyPairing(current: () -> Boolean) {
        // Do not reuse idle sockets from the previous network for the pin and identity checks.
        check(!closed && current())
        host.client.connectionPool.evictAll()
        verifyDevice(session.identity, { !closed && current() }, { host.hello() }) {
            readAuthenticated("/v2/devices")
        }
    }

    fun readReminder(resource: ReminderRead): JSONObject = readAuthenticated(resource.path)

    private fun readAuthenticated(path: String): JSONObject {
        val call = host.client.newCall(authenticated(host.api(path)).build())
        call.timeout().timeout(15, TimeUnit.SECONDS)
        check(!closed)
        return call.execute().use { response ->
            if (response.code == 401) throw PairingRejected()
            check(response.code == 200)
            JSONObject(checkNotNull(response.body).readLimited(8L * 1024 * 1024).toString(Charsets.UTF_8))
        }
    }

    private fun authenticated(url: HttpUrl) = Request.Builder().url(url)
        .header("Authorization", "Bearer ${session.token}")
}
