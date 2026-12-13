package io.github.walkersmv.hermes.push

import org.json.JSONObject
import java.nio.ByteBuffer
import java.nio.charset.CharacterCodingException
import java.nio.charset.CodingErrorAction

/**
 * Pure parsing and routing rules for the push path. No Android APIs here, so the
 * JVM unit tests (and the JS twin in app/src/lib/push.ts) check the same fixtures
 * in ../../fixtures/payloads.json.
 *
 * THE PAYLOAD RULE: a push is exactly `{"event_id": …, "kind": …}`. Anything with
 * any other field (title, body, message, data, …) is dropped, never shown.
 */
object Payload {
  const val MAX_PING_BYTES = 1024
  const val MAX_NOTIFICATION_BYTES = 64 * 1024
  const val TITLE_MAX = 200
  const val BODY_MAX = 4000

  /** Must match bridge notify.KINDS. */
  val KINDS = listOf("approval", "alert", "brief", "run_finished", "job_failed")

  private val EVENT_ID = Regex("^[A-Za-z0-9_-]{16,64}$")
  private val DATA_VALUE = Regex("^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$")

  // Strict: one flat object of two plain string members, no escapes, nothing else.
  // The closing brace MUST be escaped (\\}): Android's ICU regex rejects a bare '}' (JVM accepts it),
  // and since this is a static field the whole class failed to load → crash on every push (1.4.0–1.11.0).
  private val PING = Regex(
    "^\\s*\\{\\s*\"([a-z_]+)\"\\s*:\\s*\"([^\"\\\\]*)\"\\s*,\\s*\"([a-z_]+)\"\\s*:\\s*\"([^\"\\\\]*)\"\\s*\\}\\s*$",
  )

  data class Ping(val eventId: String, val kind: String)

  data class Shown(val title: String, val body: String, val link: String)

  fun isEventId(s: String): Boolean = EVENT_ID.matches(s)

  fun parsePing(bytes: ByteArray): Ping? {
    if (bytes.isEmpty() || bytes.size > MAX_PING_BYTES) return null
    val text = strictUtf8(bytes) ?: return null
    val m = PING.matchEntire(text) ?: return null
    val (k1, v1, k2, v2) = m.destructured
    if (setOf(k1, k2) != setOf("event_id", "kind")) return null
    val eventId = if (k1 == "event_id") v1 else v2
    val kind = if (k1 == "kind") v1 else v2
    if (!EVENT_ID.matches(eventId) || kind !in KINDS) return null
    return Ping(eventId, kind)
  }

  /**
   * hermes://session/<id> when the event names a chat, else hermes://kanban/<task id> for a
   * dispatcher gate alert, else hermes://inbox/<event_id>. Same rule as push.ts linkFor.
   */
  fun linkFor(eventId: String, sessionId: String?, taskId: String? = null): String =
    if (sessionId != null && DATA_VALUE.matches(sessionId)) {
      "hermes://session/${encodeId(sessionId)}"
    } else if (taskId != null && DATA_VALUE.matches(taskId)) {
      "hermes://kanban/${encodeId(taskId)}"
    } else {
      "hermes://inbox/$eventId"
    }

  /**
   * GET /notifications/{event_id} response → what to show. Null if it isn't the
   * event we asked for or doesn't fit the bridge's own limits.
   */
  fun parseNotification(ping: Ping, json: String): Shown? {
    if (json.length > MAX_NOTIFICATION_BYTES) return null
    val o = try { JSONObject(json) } catch (e: Exception) { return null }
    if (o.optString("event_id") != ping.eventId) return null
    val title = o.opt("title") as? String ?: return null
    val body = o.opt("body") as? String ?: ""
    if (title.isBlank() || title.length > TITLE_MAX || body.length > BODY_MAX) return null
    val data = o.opt("data") as? JSONObject
    val sessionId = data?.opt("session_id") as? String
    val taskId = data?.opt("task_id") as? String
    return Shown(title, body, linkFor(ping.eventId, sessionId, taskId))
  }

  /** Shown when the fetch fails (no Tailscale, revoked, timeout): no content needed. */
  fun fallback(ping: Ping): Shown {
    val title = when (ping.kind) {
      "approval" -> "Hermes needs your approval"
      "alert" -> "Hermes alert"
      "brief" -> "New brief from Hermes"
      "run_finished" -> "Hermes finished a task"
      "job_failed" -> "A scheduled job failed"
      else -> "Hermes"
    }
    return Shown(title, "Open Hermes to see it.", linkFor(ping.eventId, null))
  }

  // ids are already restricted to [A-Za-z0-9_.:-]; only ':' needs escaping (as encodeURIComponent does).
  private fun encodeId(s: String) = s.replace(":", "%3A")

  private fun strictUtf8(bytes: ByteArray): String? = try {
    Charsets.UTF_8.newDecoder()
      .onMalformedInput(CodingErrorAction.REPORT)
      .onUnmappableCharacter(CodingErrorAction.REPORT)
      .decode(ByteBuffer.wrap(bytes)).toString()
  } catch (e: CharacterCodingException) {
    null
  }
}
