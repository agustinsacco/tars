package com.saccolabs.tars

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec
import org.json.JSONObject

internal data class Identity(val origin: String, val pin: String, val fingerprint: String) {
    init {
        require(fingerprint.isNotBlank() && fingerprint.length <= 256 && fingerprint.all { it in ' '..'~' })
    }

    fun checkInvite(expected: String) {
        require(expected.isEmpty() || expected == fingerprint)
    }
}
internal class Session(val identity: Identity, val token: String) {
    /** The same pairing. Its TLS key can change while a page or reminder check still uses the old one. */
    fun matches(other: Session?) = other != null && token == other.token &&
        identity.copy(pin = other.identity.pin) == other.identity
}

/** The bearer never crosses into the RN runtime, WebView storage, intents or URLs. */
internal class SessionStore(context: Context) {
    companion object { val lock = Any() }
    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)
    private val alias = "tars.mobile.session"
    private fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun key() = keys().getKey(alias, null) as? SecretKey

    private fun encode(session: Session) = JSONObject().put("origin", session.identity.origin)
        .put("pin", session.identity.pin).put("fingerprint", session.identity.fingerprint)
        .put("token", session.token)

    /** Replaces only the TLS key of the current pairing. Keeps its draft, reminders and settings. */
    fun renew(previous: Session, next: Session) = synchronized(lock) {
        val current = load()
        check(previous.matches(current) && next.matches(current))
        // The background reminder check may have renewed it first.
        if (next.identity == current?.identity) return@synchronized
        check(prefs.edit().putString("sealed", seal(encode(next), checkNotNull(key()))).remove("issue").commit())
    }

    fun save(session: Session) = synchronized(lock) {
        val data = encode(session)
        val secret = key() ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            }.generateKey()
        check(prefs.edit().putString("sealed", seal(data, secret)).remove("reminders").remove("workspace")
            .remove("suspended").remove("issue").commit())
    }

    fun load(): Session? = synchronized(lock) {
        val fields = read("sealed") ?: return@synchronized null
        Session(Identity(fields.getString("origin"), fields.getString("pin"),
            fields.getString("fingerprint")), fields.getString("token"))
    }

    // Only the pinned, currently paired document may resume this device's personal text draft.
    fun workspace(session: Session): String = synchronized(lock) {
        check(session.matches(load()))
        val state = read("workspace", "workspace") ?: return@synchronized ""
        val encoded = Base64.encodeToString(state.toString().toByteArray(Charsets.UTF_8), Base64.NO_WRAP)
        // Never interpolate draft text into JavaScript source.
        "if(window===window.top){window.__TARS_WORKSPACE__=JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('$encoded'), c=>c.charCodeAt(0))))};"
    }

    fun saveWorkspace(session: Session, value: JSONObject) = synchronized(lock) {
        if (!session.matches(load())) return@synchronized
        val draft = value.getString("draft")
        require(draft.length <= 32000)
        val data = JSONObject().put("draft", draft).put("chat", value.getBoolean("chat"))
        value.optJSONObject("audio")?.let { audio ->
            val speed = audio.optString("speed")
            val sensitivity = audio.optString("sensitivity", "Balanced")
            if (speed in listOf("0.75×", "0.9×", "1.0×", "1.15×", "1.25×", "1.5×") &&
                sensitivity in listOf("Gentle", "Balanced", "Quick")) {
                data.put("audio", JSONObject().put("speed", speed).put("sensitivity", sensitivity)
                    .put("haptic", audio.optBoolean("haptic", true)).put("barge", audio.optBoolean("barge", true)))
            }
        }
        if (value.has("pending")) {
            val id = value.getString("pending")
            require(id.matches(Regex("[0-9a-fA-F-]{36}")))
            data.put("pending", id)
        }
        check(prefs.edit().putString("workspace", seal(data, checkNotNull(key()), "workspace")).commit())
    }

    // Never discard a key, draft or reminder history on a network response.
    // One local reason, no logs, timestamps, host details, or user content.
    fun noteIssue(session: Session, issue: String) = synchronized(lock) {
        if (issue in setOf("AUTH", "NETWORK", "IDENTITY", "LOCKED", "VERIFY", "REMINDERS") &&
            session.matches(load())) prefs.edit().putString("issue", issue).apply()
    }

    fun lastIssue(): String? = prefs.getString("issue", null)

    fun suspended() = prefs.getBoolean("suspended", false)

    fun suspendReminders(value: Boolean) {
        if (suspended() != value) check(prefs.edit().putBoolean("suspended", value).commit())
    }

    fun reminders(): ReminderState = synchronized(lock) {
        read("reminders", "reminders")?.let(ReminderState::decode) ?: ReminderState()
    }

    fun saveReminders(state: ReminderState) = synchronized(lock) {
        check(prefs.edit().putString("reminders", seal(state.encode(), checkNotNull(key()), "reminders")).commit())
    }

    private fun seal(data: JSONObject, secret: SecretKey, purpose: String? = null): String {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secret)
        if (purpose != null) cipher.updateAAD(purpose.toByteArray(Charsets.UTF_8))
        val sealed = cipher.iv + cipher.doFinal(data.toString().toByteArray(Charsets.UTF_8))
        return Base64.encodeToString(sealed, Base64.NO_WRAP)
    }

    private fun read(field: String, purpose: String? = null): JSONObject? {
        val sealed = prefs.getString(field, null) ?: return null
        val data = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, checkNotNull(key()), GCMParameterSpec(128, data, 0, 12))
        if (purpose != null) cipher.updateAAD(purpose.toByteArray(Charsets.UTF_8))
        return JSONObject(String(cipher.doFinal(data, 12, data.size - 12), Charsets.UTF_8))
    }

    fun clear() = synchronized(lock) {
        try { check(prefs.edit().clear().commit()) } finally { keys().deleteEntry(alias) }
    }
}
