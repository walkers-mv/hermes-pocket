package io.github.walkersmv.hermes.alarms

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.util.TimeZone

class PlanTest {
  private val now = 1_780_000_000_000L
  private val min = 60_000L
  private val hour = 60 * min
  private fun it(key: String, at: Long, kind: Kind = Kind.REMINDER, pageId: String? = null) =
    AlarmItem(key, "T $key", "B $key", at, kind, pageId)
  private val none: (String) -> Boolean = { false }
  private val all: (String) -> Boolean = { true }

  // ---- scheduling decisions ----

  @Test fun methodPerKindAndPermission() {
    assertEquals(Method.EXACT_IDLE, Plan.method(Kind.REMINDER, true))
    assertEquals(Method.INEXACT_IDLE, Plan.method(Kind.REMINDER, false))
    assertEquals(Method.ALARM_CLOCK, Plan.method(Kind.ALARM, true))
    assertEquals(Method.INEXACT_IDLE, Plan.method(Kind.ALARM, false))
    assertEquals(Method.INEXACT_IDLE, Plan.method(Kind.DIGEST, true))
    assertEquals(Method.INEXACT_IDLE, Plan.method(Kind.DIGEST, false))
  }

  @Test fun linkOnlyForValidPageIds() {
    assertEquals("hermes://wiki/ph_abc-1_Z", Plan.link("ph_abc-1_Z"))
    assertEquals("hermes://wiki/pg_x", Plan.link("pg_x"))
    assertEquals("hermes://wiki", Plan.link(null))
    assertEquals("hermes://wiki", Plan.link("../settings"))
    assertEquals("hermes://wiki", Plan.link("px_abc"))
  }

  // ---- validation ----

  @Test fun itemValidation() {
    val ok = Plan.item("tk_0123456789abcdef", "t", "b", 1.7e12, "alarm", "ph_a")
    assertEquals(AlarmItem("tk_0123456789abcdef", "t", "b", 1_700_000_000_000L, Kind.ALARM, "ph_a"), ok)
    assertNull(Plan.item("", "t", "b", 1.0, "alarm", null))
    assertNull(Plan.item("bad key", "t", "b", 1.0, "alarm", null))
    assertNull(Plan.item("k".repeat(129), "t", "b", 1.0, "alarm", null))
    assertNull(Plan.item("k", null, "b", 1.0, "alarm", null))
    assertNull(Plan.item("k", "t", 3, 1.0, "alarm", null))
    assertNull(Plan.item("k", "t", "b", Double.NaN, "alarm", null))
    assertNull(Plan.item("k", "t", "b", -1.0, "alarm", null))
    assertNull(Plan.item("k", "t", "b", "1", "alarm", null))
    assertNull(Plan.item("k", "t", "b", 1.0, "ring", null))
    // A bad page id isn't fatal: the tap opens the wiki root.
    assertNull(Plan.item("k", "t", "b", 1.0, "digest", "javascript:x")!!.pageId)
    assertEquals(Plan.MAX_TITLE, Plan.item("k", "x".repeat(999), "b", 1.0, "reminder", null)!!.title.length)
  }

  // ---- cap + selection ----

  @Test fun selectDropsPastDedupesAndSorts() {
    val got = Plan.select(listOf(it("b", now + 2 * min), it("past", now), it("a", now + min), it("b", now + 3 * min)), now)
    assertEquals(listOf("a", "b"), got.map { it.key })
    assertEquals(now + 3 * min, got[1].at) // last duplicate wins
  }

  @Test fun capKeepsTheNearest200() {
    val items = (0 until 250).map { i -> it("k$i", now + (250 - i) * min) }
    val got = Plan.select(items, now)
    assertEquals(200, got.size)
    assertEquals(now + min, got.first().at)
    assertEquals(now + 200 * min, got.last().at)
  }

  // ---- missed rule ----

  @Test fun rearmAfterRebootSplitsMissedDroppedAndFuture() {
    val set = listOf(
      it("future", now + hour),
      it("recent", now - hour, Kind.ALARM),
      it("edge", now - Plan.MISSED_WINDOW_MS + 1),
      it("old", now - Plan.MISSED_WINDOW_MS),
      it("ancient", now - 72 * hour),
    )
    val r = Plan.rearm(set, now, none)
    assertEquals(listOf("future"), r.keep.map { it.key })
    assertEquals(listOf("edge", "recent"), r.missed.map { it.key })
    assertEquals(2, r.dropped)
  }

  @Test fun rearmKeepsDeferredItemsWhosePendingIntentSurvived() {
    val r = Plan.rearm(listOf(it("late", now - 5 * min), it("future", now + min)), now, all)
    assertEquals(listOf("late", "future"), r.keep.map { it.key })
    assertTrue(r.missed.isEmpty())
  }

  @Test fun rearmCapsFuture() {
    val r = Plan.rearm((0 until 230).map { i -> it("k$i", now + (i + 1) * min) }, now, none)
    assertEquals(200, r.keep.size)
    assertEquals(30, r.dropped)
  }

  @Test fun armReplacesAndOnlyReportsMissedForKeysStillWanted() {
    val old = listOf(it("gone", now - hour), it("lost", now - hour), it("moved", now - hour), it("old", now + hour))
    val input = listOf(it("lost", now - hour), it("moved", now + 2 * hour), it("new", now + min))
    val a = Plan.arm(old, input, now, none)
    assertEquals(listOf("new", "moved"), a.next.map { it.key })
    assertEquals(listOf("lost"), a.missed.map { it.key }) // "gone" was ticked: no notice
  }

  @Test fun armLeavesADeferredItemArmed() {
    val old = listOf(it("deferred", now - min))
    val a = Plan.arm(old, listOf(it("deferred", now - min)), now, all)
    assertEquals(listOf("deferred"), a.next.map { it.key })
    assertTrue(a.missed.isEmpty())
  }

  @Test fun armIgnoresPastInputItemsThatWereNeverArmed() {
    val a = Plan.arm(emptyList(), listOf(it("yesterday", now - 20 * hour)), now, none)
    assertTrue(a.next.isEmpty())
    assertTrue(a.missed.isEmpty())
  }

  @Test fun tooLate() {
    assertFalse(Plan.tooLate(it("a", now - hour), now))
    assertTrue(Plan.tooLate(it("a", now - Plan.MISSED_WINDOW_MS), now))
  }

  @Test fun missedText() {
    assertEquals("Missed: T a" to "T a", Plan.missedText(listOf(it("a", 0))))
    assertEquals("Missed 2 reminders" to "T a\nT b", Plan.missedText(listOf(it("a", 0), it("b", 0))))
  }

  // ---- floating wall clock ----

  @Test fun zoneChangeKeepsWallClock() {
    // 2026-12-10 09:00 in London (GMT, no DST in December) = 09:00Z.
    val london = 1_796_893_200_000L
    val shifted = Plan.shiftZone(listOf(it("a", london)), "Europe/London", "America/New_York")
    // 09:00 in New York (EST, UTC-5) = 14:00Z.
    assertEquals(london + 5 * hour, shifted[0].at)
    assertEquals(london, Plan.shiftZone(shifted, "America/New_York", "Europe/London")[0].at)
    assertEquals(london, Plan.shiftZone(listOf(it("a", london)), "UTC", "UTC")[0].at)
  }

  @Test fun reZoneAcrossDst() {
    // 2026-07-01 08:00 in Berlin (CEST, UTC+2) = 06:00Z → 08:00 in Tokyo (UTC+9) = 23:00Z the day before.
    val berlin = 1_782_885_600_000L
    val got = Plan.reZone(berlin, TimeZone.getTimeZone("Europe/Berlin"), TimeZone.getTimeZone("Asia/Tokyo"))
    assertEquals(berlin - 7 * hour, got)
  }

  // ---- persistence ----

  @Test fun codecRoundTrip() {
    val set = ArmedSet("Europe/London", listOf(it("a", now, Kind.ALARM, "ph_x"), it("b", now + 1, Kind.DIGEST)))
    assertEquals(set, Plan.decode(Plan.encode(set)))
  }

  @Test fun decodeGarbageIsEmpty() {
    assertEquals(ArmedSet.EMPTY, Plan.decode(null))
    assertEquals(ArmedSet.EMPTY, Plan.decode("{nope"))
    assertEquals(ArmedSet.EMPTY, Plan.decode("{\"v\":2,\"zone\":\"UTC\",\"items\":[]}"))
    // A bad row is skipped, the rest survive.
    val raw = "{\"v\":1,\"zone\":\"UTC\",\"items\":[{\"key\":\"a\",\"title\":\"t\",\"body\":\"b\",\"at\":5,\"kind\":\"alarm\"},{\"key\":\"\"}]}"
    assertEquals(listOf("a"), Plan.decode(raw).items.map { it.key })
  }

  @Test fun storeSaveLoadTakeClear() {
    val dir = Files.createTempDirectory("hermes-alarms").toFile()
    try {
      val f = File(File(dir, Store.DIR), Store.NAME)
      val s = Store(f)
      assertEquals(ArmedSet.EMPTY, s.load())
      val set = ArmedSet("UTC", listOf(it("a", now), it("b", now + 1)))
      s.save(set)
      assertTrue(f.exists())
      assertFalse(File(f.parentFile, f.name + ".tmp").exists())
      assertEquals(set, Store(f).load())
      assertNotNull(s.take("a"))
      assertNull(s.take("a"))
      assertEquals(listOf("b"), s.load().items.map { it.key })
      assertNotNull(s.take("b"))
      assertFalse(f.exists()) // empty set = no file
      s.save(set)
      s.clear()
      assertEquals(ArmedSet.EMPTY, s.load())
    } finally {
      dir.deleteRecursively()
    }
  }

  // ---- R6: alarms stop by themselves ----

  @Test fun alarmLookTimesOutAndReportsEnd() {
    val a = Plan.look(Kind.ALARM)
    assertEquals(Plan.CH_ALARMS, a.channel)
    assertTrue(a.insistent)
    assertEquals(5L * 60 * 1000, a.timeoutMs)
    assertTrue(a.reportEnd)
    assertFalse(a.silent)
  }

  @Test fun publicTitleCarriesNoContent() {
    assertEquals("Hermes alarm", Plan.publicTitle(Kind.ALARM))
    assertEquals("Hermes reminder", Plan.publicTitle(Kind.REMINDER))
    assertEquals("Hermes reminder", Plan.publicTitle(Kind.DIGEST))
  }

  @Test fun remindersAndDigestNeverInsistentOrTimedOut() {
    for (k in listOf(Kind.REMINDER, Kind.DIGEST)) {
      val l = Plan.look(k)
      assertEquals(Plan.CH_REMINDERS, l.channel)
      assertFalse(l.insistent)
      assertNull(l.timeoutMs)
      assertFalse(l.reportEnd)
    }
    assertTrue(Plan.look(Kind.DIGEST).silent)
    assertFalse(Plan.look(Kind.REMINDER).silent)
  }

  @Test fun endedByTimeoutOnlyAtTheTimeout() {
    val t = Plan.ALARM_TIMEOUT_MS
    assertFalse(Plan.endedByTimeout(1000, 1000 + 30_000)) // swiped after 30 s
    assertFalse(Plan.endedByTimeout(1000, 1000 + t - Plan.TIMEOUT_SLACK_MS - 1))
    assertTrue(Plan.endedByTimeout(1000, 1000 + t - Plan.TIMEOUT_SLACK_MS))
    assertTrue(Plan.endedByTimeout(1000, 1000 + t + 60_000)) // delivered late
    assertFalse(Plan.endedByTimeout(1000, 500)) // clock went backwards (reboot): not a timeout
  }

  @Test fun missedAlarmText() {
    assertEquals("Missed alarm: Call dentist", Plan.missedAlarmText("Call dentist").first)
  }

  // ---- R3: not shown is counted, never silent ----

  @Test fun notShownCodec() {
    assertEquals(NotShown.NONE, Plan.decodeNotShown(null))
    assertEquals(NotShown.NONE, Plan.decodeNotShown("junk"))
    assertEquals(NotShown.NONE, Plan.decodeNotShown("{\"v\":2,\"count\":3}"))
    val n = NotShown(3, now)
    assertEquals(n, Plan.decodeNotShown(Plan.encodeNotShown(n)))
    assertEquals(NotShown(0, null), Plan.decodeNotShown("{\"v\":1,\"count\":-4}"))
    assertFalse(Plan.encodeNotShown(n).contains("title"))
  }

  @Test fun notShownStoreAddsAndClears() {
    val dir = Files.createTempDirectory("hermes-alarms").toFile()
    try {
      val s = NotShownStore(File(File(dir, Store.DIR), Store.NOT_SHOWN))
      assertEquals(NotShown.NONE, s.load())
      s.add(1, now)
      s.add(0, now + 5) // no-op
      s.add(2, now + 10)
      assertEquals(NotShown(3, now + 10), s.load())
      s.clear()
      assertEquals(NotShown.NONE, s.load())
    } finally {
      dir.deleteRecursively()
    }
  }

  @Test fun storePutKeepsAFiredItemForTheMissedRule() {
    val dir = Files.createTempDirectory("hermes-alarms").toFile()
    try {
      val s = Store(File(File(dir, Store.DIR), Store.NAME))
      s.save(ArmedSet("UTC", listOf(it("a", now - min), it("b", now + hour))))
      val a = s.take("a")!!
      s.put(a) // fired but could not be shown
      s.put(a) // idempotent per key
      assertEquals(listOf("b", "a"), s.load().items.map { it.key })
      // The next re-arm (no PendingIntent left) reports it missed instead of dropping it.
      val r = Plan.rearm(s.load().items, now, none)
      assertEquals(listOf("a"), r.missed.map { it.key })
      assertEquals(listOf("b"), r.keep.map { it.key })
    } finally {
      dir.deleteRecursively()
    }
  }
}
