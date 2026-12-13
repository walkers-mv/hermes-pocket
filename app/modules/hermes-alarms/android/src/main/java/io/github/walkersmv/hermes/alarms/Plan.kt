package io.github.walkersmv.hermes.alarms

import org.json.JSONArray
import org.json.JSONObject
import java.util.TimeZone

/**
 * Pure rules (no Android types), so every scheduling decision has a JVM unit test.
 * Contract: modules/hermes-alarms/README.md and index.ts.
 */

enum class Kind(val wire: String) {
  REMINDER("reminder"),
  ALARM("alarm"),
  DIGEST("digest");

  companion object {
    fun parse(s: String?): Kind? = entries.firstOrNull { it.wire == s }
  }
}

/** One armed item. Text is content: kept on the device, never logged. */
data class AlarmItem(
  val key: String,
  val title: String,
  val body: String,
  val at: Long,
  val kind: Kind,
  val pageId: String? = null,
)

/** The persisted set: the items plus the time zone their epoch `at` values were resolved in. */
data class ArmedSet(val zone: String, val items: List<AlarmItem>) {
  companion object {
    val EMPTY = ArmedSet("UTC", emptyList())
  }
}

enum class Method { ALARM_CLOCK, EXACT_IDLE, INEXACT_IDLE }

/**
 * How one kind's notification is built (R6). Notifier applies it; PlanTest checks it.
 * [timeoutMs]: Android removes the notification after this long (setTimeoutAfter), which
 * also stops a FLAG_INSISTENT sound. [reportEnd]: a deleteIntent tells us when it ended,
 * so a timed-out alarm leaves a quiet "missed alarm" notice.
 */
data class Look(
  val channel: String,
  val insistent: Boolean,
  val timeoutMs: Long?,
  val silent: Boolean,
  val reportEnd: Boolean,
)

/** R3: items that fired but could not be shown (notifications off). No text, counts only. */
data class NotShown(val count: Int, val lastAt: Long?) {
  companion object {
    val NONE = NotShown(0, null)
  }
}

object Plan {
  const val CAP = 200
  const val MISSED_WINDOW_MS = 24L * 60 * 60 * 1000
  const val MAX_KEY = 128
  const val MAX_TITLE = 200
  const val MAX_BODY = 1000

  const val CH_REMINDERS = "hermes.reminders"
  const val CH_ALARMS = "hermes.alarms"

  /** R6: an alarm rings at most this long, then stops by itself. */
  const val ALARM_TIMEOUT_MS = 5L * 60 * 1000
  /** The system's timeout and our clock read differ a little; a swipe this close to it counts as a timeout. */
  const val TIMEOUT_SLACK_MS = 5_000L

  private val KEY_RE = Regex("^[A-Za-z0-9_.:-]{1,$MAX_KEY}$")
  /** Same as src/lib/wiki.ts PAGE_ID_RE. Anything else opens the wiki root. */
  private val PAGE_ID_RE = Regex("^p[gh]_[A-Za-z0-9_-]{1,64}$")

  /**
   * reminder: exact-while-idle if exact is allowed, else inexact-while-idle.
   * alarm: setAlarmClock if exact is allowed, else inexact (the "Alarms may be late" state).
   * digest: always inexact; it's one quiet notification a day, a few minutes late is fine,
   * and it shouldn't spend the exact-alarm budget.
   */
  fun method(kind: Kind, exactAllowed: Boolean): Method = when {
    kind == Kind.DIGEST || !exactAllowed -> Method.INEXACT_IDLE
    kind == Kind.ALARM -> Method.ALARM_CLOCK
    else -> Method.EXACT_IDLE
  }

  fun look(kind: Kind): Look = when (kind) {
    Kind.ALARM -> Look(CH_ALARMS, insistent = true, timeoutMs = ALARM_TIMEOUT_MS, silent = false, reportEnd = true)
    Kind.REMINDER -> Look(CH_REMINDERS, insistent = false, timeoutMs = null, silent = false, reportEnd = false)
    Kind.DIGEST -> Look(CH_REMINDERS, insistent = false, timeoutMs = null, silent = true, reportEnd = false)
  }

  /**
   * The alarm notification went away [postedAt]→[endedAt] (elapsedRealtime ms). A tap
   * doesn't send the deleteIntent; a swipe and the timeout do. Ended at (about) the timeout
   * → it timed out unanswered.
   */
  fun endedByTimeout(postedAt: Long, endedAt: Long): Boolean =
    endedAt - postedAt >= ALARM_TIMEOUT_MS - TIMEOUT_SLACK_MS

  /**
   * APP-07: the lock screen shows only this content-free title (notifications are
   * VISIBILITY_PRIVATE with a public version), never the todo text.
   */
  fun publicTitle(kind: Kind): String = if (kind == Kind.ALARM) "Hermes alarm" else "Hermes reminder"

  fun missedAlarmText(title: String): Pair<String, String> =
    "Missed alarm: $title" to "It rang for 5 minutes with no answer."

  fun link(pageId: String?): String =
    if (pageId != null && PAGE_ID_RE.matches(pageId)) "hermes://wiki/$pageId" else "hermes://wiki"

  /** Validate one item from JS; null = rejected (the caller throws). */
  fun item(key: Any?, title: Any?, body: Any?, at: Any?, kind: Any?, pageId: Any?): AlarmItem? {
    if (key !is String || !KEY_RE.matches(key)) return null
    if (title !is String || body !is String) return null
    val k = Kind.parse(kind as? String) ?: return null
    val ms = (at as? Number)?.toDouble() ?: return null
    if (ms.isNaN() || ms.isInfinite() || ms < 0 || ms > 1e15) return null
    val pid = (pageId as? String)?.takeIf { PAGE_ID_RE.matches(it) }
    return AlarmItem(key, title.take(MAX_TITLE), body.take(MAX_BODY), ms.toLong(), k, pid)
  }

  /** Last one wins on a duplicate key; future only; nearest [CAP]. */
  fun select(items: List<AlarmItem>, now: Long): List<AlarmItem> =
    LinkedHashMap<String, AlarmItem>().apply { items.forEach { put(it.key, it) } }
      .values.filter { it.at > now }.sortedWith(compareBy({ it.at }, { it.key })).take(CAP)

  data class Rearm(val keep: List<AlarmItem>, val missed: List<AlarmItem>, val dropped: Int)

  /**
   * Re-arm from the persisted set (reboot, update, clock/zone/permission change, app start).
   * An item still in the set whose time has passed was not delivered (a fired item leaves
   * the set). If its PendingIntent still exists ([pending]) the alarm is merely deferred
   * (inexact, Doze), so it stays armed and fires as usual. Otherwise (reboot, update,
   * force-stop) it was lost: less than 24 h late → one quiet "missed" notice (an alarm
   * doesn't ring), older → dropped silently.
   */
  fun rearm(set: List<AlarmItem>, now: Long, pending: (String) -> Boolean): Rearm {
    val (past, future) = set.partition { it.at <= now }
    val recent = past.filter { now - it.at < MISSED_WINDOW_MS }
    val (late, missed) = recent.partition { pending(it.key) }
    val keep = late.sortedBy { it.at } + select(future, now).take(CAP - late.size.coerceAtMost(CAP))
    return Rearm(keep, missed.sortedBy { it.at }, set.size - keep.size - missed.size)
  }

  data class Arm(val next: List<AlarmItem>, val missed: List<AlarmItem>)

  /**
   * arm(): the new set is [input]'s future items (nearest [CAP]). Past-due items of the OLD
   * set are judged as in [rearm], but only if the new input still has their key: a key that
   * is gone was ticked or deleted, so it's cancelled and never reported missed.
   */
  fun arm(old: List<AlarmItem>, input: List<AlarmItem>, now: Long, pending: (String) -> Boolean): Arm {
    val fresh = select(input, now)
    val freshKeys = fresh.mapTo(HashSet()) { it.key }
    val inputKeys = input.mapTo(HashSet()) { it.key }
    val stale = old.filter { it.at <= now && it.key in inputKeys && it.key !in freshKeys }
    val r = rearm(stale, now, pending)
    val next = r.keep + fresh.take(CAP - r.keep.size.coerceAtMost(CAP))
    return Arm(next, r.missed)
  }

  /** A fired item more than 24 h late (inexact deferral, clock jump) is dropped, not shown. */
  fun tooLate(item: AlarmItem, now: Long): Boolean = now - item.at >= MISSED_WINDOW_MS

  /**
   * Times are floating wall-clock (09:00 fires at 09:00 wherever the phone is). If the zone
   * changed since arm(), move each `at` so its local wall-clock time is unchanged.
   */
  fun shiftZone(items: List<AlarmItem>, from: String, to: String): List<AlarmItem> {
    if (from == to) return items
    val a = TimeZone.getTimeZone(from)
    val b = TimeZone.getTimeZone(to)
    return items.map { it.copy(at = reZone(it.at, a, b)) }
  }

  fun reZone(at: Long, from: TimeZone, to: TimeZone): Long {
    val wall = at + from.getOffset(at)
    // Two passes settle the offset at the target instant (handles a DST boundary between).
    var guess = wall - to.getOffset(wall)
    guess = wall - to.getOffset(guess)
    return guess
  }

  fun missedText(missed: List<AlarmItem>): Pair<String, String> {
    val title = if (missed.size == 1) "Missed: ${missed[0].title}" else "Missed ${missed.size} reminders"
    val body = missed.joinToString("\n") { it.title }.take(MAX_BODY)
    return title to body
  }

  // ---- persistence codec ----

  fun encodeNotShown(n: NotShown): String =
    JSONObject().put("v", 1).put("count", n.count).apply { if (n.lastAt != null) put("lastAt", n.lastAt) }.toString()

  fun decodeNotShown(raw: String?): NotShown {
    if (raw.isNullOrBlank()) return NotShown.NONE
    return try {
      val o = JSONObject(raw)
      if (o.optInt("v") != 1) return NotShown.NONE
      val count = o.optInt("count", 0).coerceAtLeast(0)
      NotShown(count, if (o.has("lastAt")) o.getLong("lastAt") else null)
    } catch (e: Exception) {
      NotShown.NONE
    }
  }

  fun encode(set: ArmedSet): String {
    val arr = JSONArray()
    for (it in set.items) {
      arr.put(
        JSONObject()
          .put("key", it.key).put("title", it.title).put("body", it.body)
          .put("at", it.at).put("kind", it.kind.wire)
          .apply { if (it.pageId != null) put("pageId", it.pageId) },
      )
    }
    return JSONObject().put("v", 1).put("zone", set.zone).put("items", arr).toString()
  }

  /** Unreadable or unknown-version data reads as empty (re-armed at the next reconcile). */
  fun decode(raw: String?): ArmedSet {
    if (raw.isNullOrBlank()) return ArmedSet.EMPTY
    return try {
      val o = JSONObject(raw)
      if (o.optInt("v") != 1) return ArmedSet.EMPTY
      val arr = o.getJSONArray("items")
      val items = (0 until arr.length()).mapNotNull { i ->
        val j = arr.getJSONObject(i)
        item(j.opt("key"), j.opt("title"), j.opt("body"), j.opt("at"), j.opt("kind"), j.opt("pageId"))
      }
      ArmedSet(o.optString("zone", "UTC"), items)
    } catch (e: Exception) {
      ArmedSet.EMPTY
    }
  }
}
