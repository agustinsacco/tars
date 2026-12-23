package com.saccolabs.tars

import java.io.IOException
import javax.net.ssl.SSLPeerUnverifiedException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class PairingRecoveryTest {
    private val host = Identity("https://host.test", "test-pin", "test-fingerprint")
    private fun devices(current: Boolean) = JSONObject("""{"devices":[{"current":$current}]}""")

    @Test fun reopenAfterDenialNeedsTheSameIdentityAndFreshAuthorization() {
        var reads = 0
        val saved = Session(host, "fixture")
        assertThrows(PairingRejected::class.java) {
            verifyDevice(saved.identity, { true }, { host }) { reads++; throw PairingRejected() }
        }
        assertEquals(1, reads)
        assertThrows(IllegalStateException::class.java) {
            verifyDevice(saved.identity, { true }, { host }) { reads++; devices(false) }
        }
        verifyDevice(saved.identity, { true }, { host }) { reads++; devices(true) }
        assertEquals(3, reads)
        assertFalse(saved.matches(Session(host, "replacement")))
    }

    @Test fun changedHostsAndStaleAttemptsCannotReachTheAuthenticatedRead() {
        for (changed in listOf(host.copy(pin = "new"), host.copy(fingerprint = "new"), host.copy(origin = "https://other.test"))) {
            assertThrows(HostChanged::class.java) {
                verifyDevice(host, { true }, { changed }) { error("unexpected request") }
            }
        }
        var active = true
        assertThrows(IllegalStateException::class.java) {
            verifyDevice(host, { active }, { active = false; host }) { throw AssertionError() }
        }
        active = true
        assertThrows(IllegalStateException::class.java) {
            verifyDevice(host, { active }, { host }) { active = false; devices(true) }
        }
    }

    @Test fun connectionDiagnosticsAreFixedAndDoNotExposeExceptionText() {
        assertEquals("IDENTITY", connectionIssue(SSLPeerUnverifiedException("private")))
        assertEquals("IDENTITY", connectionIssue(HostChanged()))
        assertEquals("NETWORK", connectionIssue(IOException("private")))
        assertEquals("LOCKED", connectionIssue(java.security.InvalidKeyException("private")))
        assertEquals("AUTH", connectionIssue(PairingRejected()))
        assertEquals("VERIFY", connectionIssue(IllegalStateException("private")))
    }
}
