package com.saccolabs.tars

import java.security.MessageDigest
import java.security.SecureRandom
import javax.crypto.Mac
import javax.crypto.spec.SecretKeySpec
import org.json.JSONObject

private fun ByteArray.hex() = joinToString("") { "%02x".format(it) }

/** Asks a host to show that it already knows this pairing. The token itself is never sent. */
internal class HostProof(token: String, private val nonce: String) {
    private val key = MessageDigest.getInstance("SHA-256").digest(token.toByteArray(Charsets.UTF_8)).hex()

    val request: JSONObject
        get() = JSONObject().put("device", sign("tars-device-lookup:v1")).put("nonce", nonce)

    fun accepts(proof: String) = MessageDigest.isEqual(
        sign("tars-host-proof:v1:$nonce").toByteArray(Charsets.UTF_8), proof.toByteArray(Charsets.UTF_8))

    private fun sign(value: String) = Mac.getInstance("HmacSHA256").run {
        init(SecretKeySpec(key.toByteArray(Charsets.UTF_8), algorithm))
        doFinal(value.toByteArray(Charsets.UTF_8)).hex()
    }
}

/**
 * Certificate renewal replaces the TLS key, for Tailscale about every two months. Follow it only to a
 * host with a trusted certificate, the same origin and fingerprint, and proof that it knows this pairing.
 */
internal fun renewedSession(session: Session, nonce: String, prove: (JSONObject) -> Pair<JSONObject, String>,
                            hello: (String) -> Identity): Session {
    val proof = HostProof(session.token, nonce)
    // An older host, or one that does not know this phone, answers without a proof.
    val (answer, pin) = try { prove(proof.request) } catch (_: IllegalStateException) { throw HostChanged() }
    if (!proof.accepts(answer.optString("proof"))) throw HostChanged()
    val identity = session.identity.copy(pin = pin)
    if (hello(pin) != identity) throw HostChanged()
    return Session(identity, session.token)
}

internal fun renewedSession(session: Session): Session {
    val origin = session.identity.origin
    val nonce = ByteArray(32).also(SecureRandom()::nextBytes).hex()
    // Without a pin, Android still requires a trusted certificate for this name on a private address.
    return renewedSession(session, nonce, { PrivateHost(origin).exchange("/v2/pair/proof", it) }) { pin ->
        PrivateHost(origin, pin).hello()
    }
}
