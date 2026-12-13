package io.github.walkersmv.hermes.push

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyProperties
import android.util.Base64
import org.json.JSONObject
import java.security.KeyStore
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * The push path's own copy of the bridge URL + device token, and the current
 * UnifiedPush endpoint.
 *
 * Why a copy: a push can arrive while the app is killed, and starting React
 * Native just to read expo-secure-store (whose storage format is private to
 * that package) would not fit the distributor's ~5 s wake window. So JS hands
 * the credentials over once (setCredentials) and clears them on unpair.
 *
 * Protection is the same as expo-secure-store's: AES-256-GCM under a
 * non-exportable Android Keystore key, ciphertext in app-private prefs. The key
 * never leaves the Keystore, so a backup/restore of the prefs can't be
 * decrypted and reads as "no credentials". Nothing here is ever logged, and the
 * token is never handed back to JS.
 */
class CredStore(context: Context) {
  data class Creds(val baseUrl: String, val token: String, val deviceName: String)

  data class Endpoint(val url: String, val pubKey: String?, val auth: String?)

  private val prefs = context.applicationContext.getSharedPreferences(PREFS, Context.MODE_PRIVATE)

  fun creds(): Creds? {
    val o = read(K_CREDS) ?: return null
    val url = o.optString("u")
    val token = o.optString("t")
    if (url.isEmpty() || token.isEmpty()) return null
    return Creds(url, token, o.optString("n").ifEmpty { "phone" })
  }

  fun setCreds(c: Creds) = write(K_CREDS, JSONObject().put("u", c.baseUrl).put("t", c.token).put("n", c.deviceName))

  fun endpoint(): Endpoint? {
    val o = read(K_ENDPOINT) ?: return null
    val url = o.optString("e").ifEmpty { return null }
    return Endpoint(url, o.optString("p").ifEmpty { null }, o.optString("a").ifEmpty { null })
  }

  fun setEndpoint(e: Endpoint) {
    val o = JSONObject().put("e", e.url)
    e.pubKey?.let { o.put("p", it) }
    e.auth?.let { o.put("a", it) }
    write(K_ENDPOINT, o)
  }

  /** Non-secret status that JS reads on start (the event may have fired while JS was down). */
  var status: String?
    get() = prefs.getString(K_STATUS, null)
    set(v) { prefs.edit().apply { if (v == null) remove(K_STATUS) else putString(K_STATUS, v) }.apply() }

  fun clearCreds() = prefs.edit().remove(K_CREDS).apply()

  fun clearEndpoint() = prefs.edit().remove(K_ENDPOINT).apply()

  private fun read(k: String): JSONObject? {
    val blob = prefs.getString(k, null) ?: return null
    return try {
      val raw = Base64.decode(blob, Base64.NO_WRAP)
      val c = Cipher.getInstance(TRANSFORM)
      c.init(Cipher.DECRYPT_MODE, key(), GCMParameterSpec(128, raw, 0, IV_LEN))
      JSONObject(String(c.doFinal(raw, IV_LEN, raw.size - IV_LEN), Charsets.UTF_8))
    } catch (e: Exception) {
      // Key gone (restore, keystore reset) or tampered: forget it rather than crash.
      prefs.edit().remove(k).apply()
      null
    }
  }

  private fun write(k: String, o: JSONObject) {
    val c = Cipher.getInstance(TRANSFORM)
    c.init(Cipher.ENCRYPT_MODE, key())
    val ct = c.doFinal(o.toString().toByteArray(Charsets.UTF_8))
    prefs.edit().putString(k, Base64.encodeToString(c.iv + ct, Base64.NO_WRAP)).apply()
  }

  private fun key(): SecretKey {
    val ks = KeyStore.getInstance("AndroidKeyStore").apply { load(null) }
    (ks.getKey(ALIAS, null) as? SecretKey)?.let { return it }
    val gen = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore")
    gen.init(
      KeyGenParameterSpec.Builder(ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
        .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
        .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
        .setKeySize(256)
        .build(),
    )
    return gen.generateKey()
  }

  private companion object {
    const val PREFS = "hermes_push"
    const val ALIAS = "hermes.push.v1"
    const val TRANSFORM = "AES/GCM/NoPadding"
    const val IV_LEN = 12
    const val K_CREDS = "c"
    const val K_ENDPOINT = "e"
    const val K_STATUS = "s"
  }
}
