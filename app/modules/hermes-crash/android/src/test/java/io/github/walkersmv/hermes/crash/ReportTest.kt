package io.github.walkersmv.hermes.crash

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class ReportTest {
  @get:Rule val tmp = TemporaryFolder()

  private val fixtures: JSONObject by lazy {
    val dir = System.getProperty("hermesCrash.fixtures") ?: "../fixtures"
    JSONObject(File(dir, "scrub.json").readText())
  }
  private val app = Report.App("1.11.3", 16)

  @Test fun scrubFixtures() {
    val cases = fixtures.getJSONArray("cases")
    assertTrue(cases.length() > 10)
    for (i in 0 until cases.length()) {
      val c = cases.getJSONObject(i)
      assertEquals(c.getString("name"), c.getString("expected"), Scrub.scrub(c.getString("input")))
    }
  }

  /** The JVM is laxer than Android's ICU; keep the sources free of literal braces. */
  @Test fun noLiteralBracesInScrubSource() {
    val src = File("src/main/java/io/github/walkersmv/hermes/crash/Scrub.kt").readText()
    val code = src.lines().filter { it.contains("Pattern.compile") || it.trimStart().startsWith("\"") }
    for (line in code) {
      val stripped = line.replace("{24,}", "").replace("listOf(", "")
      assertFalse("literal brace in regex: $line", stripped.contains('{') || stripped.contains('}'))
    }
  }

  private fun boom(): Throwable {
    val cause = IllegalStateException("cause says note text PURPLE")
    return RuntimeException("Bearer hm_SECRETTOKEN0123456789abcd failed", cause)
  }

  @Test fun framesOnlyWithCauseClassNames() {
    val s = Report.frames(boom())
    assertTrue(s.startsWith("at io.github.walkersmv.hermes.crash.ReportTest.boom("))
    assertTrue(s.contains("Caused by: java.lang.IllegalStateException\n"))
    assertFalse(s.contains("PURPLE"))
    assertFalse(s.contains("failed"))
    s.lines().forEach { assertTrue(it, it.startsWith("at ") || it.startsWith("Caused by: ")) }
  }

  @Test fun framesAreCapped() {
    val t = RuntimeException("x")
    t.stackTrace = Array(5000) { StackTraceElement("a.very.long.package.name.Cls$it", "method$it", "F.kt", it) }
    assertTrue(Report.frames(t).length <= Report.STACK_MAX)
  }

  @Test fun causeCycleTerminates() {
    val a = RuntimeException("a")
    val b = IllegalStateException("b", a)
    a.initCause(b)
    assertTrue(Report.frames(a).contains("Caused by: java.lang.IllegalStateException"))
  }

  @Test fun nativeReportShape() {
    val r = Report.native(boom(), "pool-6-thread-1", app, 1_764_000_000_123)
    assertEquals("native", r.getString("kind"))
    assertEquals("java.lang.RuntimeException", r.getString("exception"))
    assertEquals("1.11.3", r.getString("app_version"))
    assertEquals(16L, r.getLong("version_code"))
    assertEquals("pool-6-thread-1", r.getString("thread"))
    assertEquals(1_764_000_000.123, r.getDouble("occurred_at"), 0.0001)
    assertEquals("Bearer [redacted] failed", r.getString("message"))
    assertTrue(r.getString("id").matches(Regex("[A-Za-z0-9]{16}")))
    assertFalse(r.toString().contains("SECRETTOKEN"))
  }

  @Test fun messageIsTruncated() {
    val r = Report.build("js", app, "js", "TypeError", "m".repeat(5000), "at f (x:1:2)", 1)
    assertEquals(Report.MESSAGE_MAX, r.getString("message").length)
  }

  @Test fun writeListPruneDelete() {
    val dir = tmp.newFolder("crash-reports")
    val names = (1..25).map { i -> Report.write(dir, Report.native(boom(), "main", app, 1_000L * i), 1_000L * i) }
    val left = Report.list(dir).map { it.name }
    assertEquals(Report.KEEP, left.size)
    assertEquals(names.takeLast(Report.KEEP), left) // oldest dropped
    assertTrue(left.all { Report.isReportName(it) })
    File(dir, "x.json.tmp").writeText("half")
    Report.prune(dir)
    assertFalse(File(dir, "x.json.tmp").exists())
    assertTrue(Report.delete(dir, left[0]))
    assertFalse(Report.delete(dir, "../../shared_prefs/creds.xml")) // only report names
    assertEquals(Report.KEEP - 1, Report.list(dir).size)
    val back = JSONObject(Report.list(dir).last().readText())
    assertEquals("native", back.getString("kind"))
  }
}
