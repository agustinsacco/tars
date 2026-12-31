package com.saccolabs.tars

import java.io.IOException
import java.net.InetAddress
import java.net.Proxy
import java.net.URI
import java.net.UnknownHostException
import java.util.concurrent.TimeUnit
import okhttp3.CertificatePinner
import okhttp3.Dns
import okhttp3.HttpUrl
import okhttp3.HttpUrl.Companion.toHttpUrl
import okhttp3.OkHttpClient
import okhttp3.ResponseBody

/** Check resolved addresses in the transport itself, not a separate preflight DNS lookup. */
internal object PrivateDns : Dns {
    fun isPrivate(address: InetAddress): Boolean {
        val bytes = address.address
        val a = bytes[0].toInt() and 255
        val b = bytes[1].toInt() and 255
        return if (bytes.size == 16) (a and 254) == 252
        else a == 10 || (a == 172 && b in 16..31) || (a == 192 && b == 168) ||
            (a == 100 && b in 64..127)
    }

    override fun lookup(hostname: String): List<InetAddress> {
        val addresses = Dns.SYSTEM.lookup(hostname)
        if (addresses.isEmpty() || !addresses.all(::isPrivate)) throw UnknownHostException()
        return addresses
    }
}

internal class PrivateHost(input: String, pin: String? = null) {
    private val root: HttpUrl
    val origin: String get() = root.toString().removeSuffix("/")
    val client: OkHttpClient

    init {
        val uri = URI(input)
        require(uri.scheme == "https" && uri.host != null && uri.rawUserInfo == null &&
            uri.rawPath in listOf("", "/") && uri.rawQuery == null && uri.rawFragment == null &&
            !input.contains('%') && !input.contains('*'))
        root = input.toHttpUrl()
        // OkHttp can skip DNS for IP literals.
        if (':' in root.host || root.host.all { it.isDigit() || it == '.' }) {
            require(PrivateDns.isPrivate(InetAddress.getByName(root.host)))
        }
        client = OkHttpClient.Builder()
            .dns(PrivateDns)
            .proxy(Proxy.NO_PROXY)
            .followRedirects(false)
            .followSslRedirects(false)
            .retryOnConnectionFailure(false)
            .callTimeout(90, TimeUnit.SECONDS)
            .readTimeout(85, TimeUnit.SECONDS)
            .apply {
                if (pin != null) certificatePinner(CertificatePinner.Builder().add(root.host, pin).build())
            }.build()
    }

    fun sameOrigin(url: String): Boolean = runCatching {
        val other = url.toHttpUrl()
        other.scheme == root.scheme && other.host == root.host && other.port == root.port &&
            URI(url).rawUserInfo == null
    }.getOrDefault(false)

    fun api(path: String): HttpUrl {
        require(path.startsWith("/v2/") && '\\' !in path && '#' !in path)
        val url = (origin + path).toHttpUrl()
        require(url.encodedPath.startsWith("/v2/") && !url.encodedPath.startsWith("/v2/pair/"))
        return url
    }
}

internal fun ResponseBody.readLimited(limit: Long): ByteArray {
    if (contentLength() > limit || source().request(limit + 1)) throw IOException("Response too large")
    return bytes()
}
