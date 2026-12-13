package io.github.walkersmv.hermes.push

import org.json.JSONObject
import java.io.IOException
import java.net.HttpURLConnection
import java.net.URL

/**
 * The three bridge calls the push path makes, over Tailscale with the device
 * token. Returns HTTP status (or -1 for no answer). Never logs URLs, bodies or
 * the token.
 */
object BridgeHttp {
  private const val TIMEOUT_MS = 4_000

  class Result(val status: Int, val body: String?)

  /** POST /devices/push-token, platform "unifiedpush" (bridge lane n1). */
  fun registerEndpoint(c: CredStore.Creds, e: CredStore.Endpoint): Int {
    val body = JSONObject()
      .put("platform", "unifiedpush")
      .put("token", e.url)
      .put("device_name", c.deviceName)
    // For RFC 8291 later; the bridge sends plaintext {event_id, kind} today.
    e.pubKey?.let { body.put("p256dh", it) }
    e.auth?.let { body.put("auth", it) }
    return call(c, "POST", "/devices/push-token", body.toString()).status
  }

  /**
   * DELETE /devices/push-token (decided with t4: authenticated, drops the calling
   * device's endpoints, idempotent 204). An older bridge answers 404/405: treated
   * as "unsupported", and that bridge drops the endpoint on ntfy's 404/410 instead.
   */
  fun dropEndpoint(c: CredStore.Creds): Int = call(c, "DELETE", "/devices/push-token", null).status

  fun fetchNotification(c: CredStore.Creds, eventId: String): Result {
    require(Payload.isEventId(eventId))
    return call(c, "GET", "/notifications/$eventId", null)
  }

  private fun call(c: CredStore.Creds, method: String, path: String, json: String?): Result {
    var conn: HttpURLConnection? = null
    return try {
      conn = (URL(c.baseUrl.trimEnd('/') + path).openConnection() as HttpURLConnection).apply {
        requestMethod = method
        connectTimeout = TIMEOUT_MS
        readTimeout = TIMEOUT_MS
        instanceFollowRedirects = false
        useCaches = false
        setRequestProperty("Authorization", "Bearer ${c.token}")
        setRequestProperty("Accept", "application/json")
        if (json != null) {
          doOutput = true
          setRequestProperty("Content-Type", "application/json")
        }
      }
      if (json != null) conn.outputStream.use { it.write(json.toByteArray(Charsets.UTF_8)) }
      val status = conn.responseCode
      val body = if (status in 200..299) {
        conn.inputStream.use { s ->
          val buf = s.readNBytesCompat(Payload.MAX_NOTIFICATION_BYTES + 1)
          if (buf.size > Payload.MAX_NOTIFICATION_BYTES) null else String(buf, Charsets.UTF_8)
        }
      } else {
        null
      }
      Result(status, body)
    } catch (e: IOException) {
      Result(-1, null)
    } catch (e: IllegalArgumentException) {
      Result(-1, null)
    } finally {
      conn?.disconnect()
    }
  }

  private fun java.io.InputStream.readNBytesCompat(max: Int): ByteArray {
    val out = java.io.ByteArrayOutputStream()
    val chunk = ByteArray(8192)
    while (out.size() < max) {
      val n = read(chunk, 0, minOf(chunk.size, max - out.size()))
      if (n < 0) break
      out.write(chunk, 0, n)
    }
    return out.toByteArray()
  }
}
