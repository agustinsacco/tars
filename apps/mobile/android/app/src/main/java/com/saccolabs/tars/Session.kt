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
internal class Session(val identity: Identity, val token: String)

/** The bearer never crosses into the RN runtime, WebView storage, intents or URLs. */
internal class SessionStore(context: Context) {
    private val prefs = context.getSharedPreferences("pairing", Context.MODE_PRIVATE)
    private val alias = "tars.mobile.session"
    private fun keys() = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    private fun key() = keys().getKey(alias, null) as? SecretKey

    fun save(session: Session) {
        val data = JSONObject().put("origin", session.identity.origin).put("pin", session.identity.pin)
            .put("fingerprint", session.identity.fingerprint).put("token", session.token)
        val secret = key() ?: KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
            .apply {
                init(KeyGenParameterSpec.Builder(alias, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                    .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                    .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE).build())
            }.generateKey()
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.ENCRYPT_MODE, secret)
        val sealed = cipher.iv + cipher.doFinal(data.toString().toByteArray())
        check(prefs.edit().putString("sealed", Base64.encodeToString(sealed, Base64.NO_WRAP)).commit())
    }

    fun load(): Session? {
        val sealed = prefs.getString("sealed", null) ?: return null
        val data = Base64.decode(sealed, Base64.NO_WRAP)
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        cipher.init(Cipher.DECRYPT_MODE, checkNotNull(key()), GCMParameterSpec(128, data, 0, 12))
        val fields = JSONObject(String(cipher.doFinal(data, 12, data.size - 12), Charsets.UTF_8))
        return Session(Identity(fields.getString("origin"), fields.getString("pin"),
            fields.getString("fingerprint")), fields.getString("token"))
    }

    fun clear() {
        check(prefs.edit().clear().commit())
        keys().deleteEntry(alias)
    }
}
