package com.saccolabs.tars

import java.net.InetAddress
import java.net.Proxy
import org.junit.Assert.*
import org.junit.Test

class PrivateHostTest {
    @Test fun requiresPrivateNetworkAddresses() {
        for (address in listOf("10.2.3.4", "172.16.0.1", "172.31.255.254", "192.168.0.1",
            "100.64.0.1", "100.127.255.254", "fd7a:115c:a1e0::1", "fc00::1")) {
            assertTrue(address, PrivateDns.isPrivate(InetAddress.getByName(address)))
        }
        for (address in listOf("0.0.0.0", "127.0.0.1", "172.32.0.1", "100.63.255.255",
            "100.128.0.1", "8.8.8.8", "169.254.169.254", "::1", "2001:4860::1", "fe80::1")) {
            assertFalse(address, PrivateDns.isPrivate(InetAddress.getByName(address)))
        }
    }

    @Test fun refusesMalformedAndNonPrivateOrigins() {
        for (url in listOf("http://stark", "https://name@stark", "https://@stark", "https://stark/a",
            "https://stark/?secret", "https://stark/#fragment", "https://stark\\@alt",
            "https://8.8.8.8", "https://[::1]", "https://127.0.0.1")) {
            assertTrue(url, runCatching { PrivateHost(url) }.isFailure)
        }
    }

    @Test fun restrictsToCanonicalOriginAndApi() {
        val host = PrivateHost("https://Stark.example:8443/")
        assertEquals("https://stark.example:8443", host.origin)
        assertTrue(host.sameOrigin("https://stark.example:8443/index.js"))
        assertFalse(host.sameOrigin("https://stark.example:8443@evil.example/"))
        assertFalse(host.sameOrigin("https://stark.example/"))
        assertFalse(host.sameOrigin("https://stark.example.evil:8443/"))
        assertFalse(host.sameOrigin("javascript:alert(1)"))
        assertEquals("https://stark.example:8443/v2/calendar?from=1", host.api("/v2/calendar?from=1").toString())
        for (path in listOf("//other/v2/", "https://other/v2/", "/v2/../", "/v2/%2e%2e/shell",
            "/v2/pair/claim", "/v2/turns#fragment")) {
            assertTrue(path, runCatching { host.api(path) }.isFailure)
        }
    }

    @Test fun requiresExactInviteFingerprintAndStableIdentity() {
        val identity = Identity("https://stark.example", "pin", "AbC:123")
        identity.checkInvite("AbC:123")
        assertThrows(IllegalArgumentException::class.java) { identity.checkInvite("abc:123") }
        assertThrows(IllegalArgumentException::class.java) { identity.copy(fingerprint = "a\nb") }
        assertNotEquals(identity, identity.copy(pin = "new"))
        assertNotEquals(identity, identity.copy(fingerprint = "different"))
    }

    @Test fun pinsTransportWithoutRedirectsProxiesOrReplay() {
        val pin = "sha256/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="
        val client = PrivateHost("https://stark.example", pin).client
        assertFalse(client.followRedirects)
        assertFalse(client.followSslRedirects)
        assertFalse(client.retryOnConnectionFailure)
        assertSame(Proxy.NO_PROXY, client.proxy)
        assertSame(PrivateDns, client.dns)
        assertEquals(pin, client.certificatePinner.pins.single().toString())
    }
}
