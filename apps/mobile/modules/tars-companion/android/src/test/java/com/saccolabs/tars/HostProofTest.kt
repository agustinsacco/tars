package com.saccolabs.tars

import java.io.IOException
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class HostProofTest {
    // The host checks the same values in src/tests/unit/gateway-server.test.ts.
    private val token = "tars_dev_" + "A".repeat(43)
    private val nonce = "0f".repeat(32)
    private val lookup = "a6654c737d8366a10093d6228e81ba2c263d314524762b971f37e5b898cf5e1a"
    private val answer = "4fde0871d8cdc6c59ff1ecc6a834780afc96983e3d42475062744c7d3415228b"
    private val saved = Session(Identity("https://host.test", "old-pin", "test-fingerprint"), token)
    private fun host(pin: String) = saved.identity.copy(pin = pin)

    @Test fun matchesTheHostWithoutSendingTheToken() {
        val proof = HostProof(token, nonce)
        assertEquals(lookup, proof.request.getString("device"))
        assertEquals(nonce, proof.request.getString("nonce"))
        assertFalse(proof.request.toString().contains(token))
        assertTrue(proof.accepts(answer))
        assertFalse(HostProof(token, "1f".repeat(32)).accepts(answer))
        assertFalse(HostProof(token.dropLast(1) + "B", nonce).accepts(answer))
    }

    @Test fun aRenewedCertificateKeepsThePairingAndChangesOnlyTheKey() {
        val next = renewedSession(saved, nonce, { JSONObject().put("proof", answer) to "new-pin" }, ::host)
        assertEquals(token, next.token)
        assertEquals(saved.identity.copy(pin = "new-pin"), next.identity)
    }

    @Test fun aPageOnTheOldKeyStillBelongsToTheSamePairing() {
        val next = Session(host("new-pin"), token)
        assertTrue(saved.matches(next) && next.matches(saved))
        assertNotEquals(saved.identity, next.identity)
        assertFalse(saved.matches(Session(host("new-pin"), "other")))
        assertFalse(saved.matches(Session(host("new-pin").copy(fingerprint = "other"), token)))
        assertFalse(saved.matches(Session(host("new-pin").copy(origin = "https://other.test"), token)))
        assertFalse(saved.matches(null))
    }

    @Test fun anotherHostIsRefusedBeforeTheSavedPairingChanges() {
        for (reply in listOf("", lookup, answer.reversed())) assertThrows(HostChanged::class.java) {
            renewedSession(saved, nonce, { JSONObject().put("proof", reply) to "new-pin" }) { throw AssertionError() }
        }
        // An older host has no proof to give, and a revoked phone is unknown.
        assertThrows(HostChanged::class.java) {
            renewedSession(saved, nonce, { throw IllegalStateException() }) { throw AssertionError() }
        }
        for (changed in listOf(saved.identity.copy(pin = "third"), host("new-pin").copy(fingerprint = "other"))) {
            assertThrows(HostChanged::class.java) {
                renewedSession(saved, nonce, { JSONObject().put("proof", answer) to "new-pin" }) { changed }
            }
        }
        // A network failure stays a network failure, so the launcher retries it.
        assertThrows(IOException::class.java) {
            renewedSession(saved, nonce, { throw IOException() }) { throw AssertionError() }
        }
    }
}
