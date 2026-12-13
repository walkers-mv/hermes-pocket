package io.github.walkersmv.hermes.push

import org.json.JSONObject
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Test
import java.io.File

class PayloadTest {
  private val fixtures: JSONObject by lazy {
    val dir = System.getProperty("hermesPush.fixtures") ?: "../fixtures"
    JSONObject(File(dir, "payloads.json").readText())
  }

  @Test fun pingFixtures() {
    val pings = fixtures.getJSONArray("pings")
    for (i in 0 until pings.length()) {
      val c = pings.getJSONObject(i)
      val got = Payload.parsePing(c.getString("raw").toByteArray(Charsets.UTF_8))
      val expect = c.optJSONObject("expect")
      if (expect == null) {
        assertNull(c.getString("name"), got)
      } else {
        assertEquals(c.getString("name"), Payload.Ping(expect.getString("event_id"), expect.getString("kind")), got)
      }
    }
  }

  @Test fun linkFixtures() {
    val links = fixtures.getJSONArray("links")
    for (i in 0 until links.length()) {
      val c = links.getJSONObject(i)
      val sid = if (c.isNull("session_id")) null else c.getString("session_id")
      val tid = if (!c.has("task_id") || c.isNull("task_id")) null else c.getString("task_id")
      assertEquals(c.getString("name"), c.getString("expect"), Payload.linkFor(c.getString("event_id"), sid, tid))
    }
  }

  @Test fun invalidUtf8IsDropped() {
    val bytes = "{\"event_id\":\"evt_AbCdEf0123456789\",\"kind\":\"alert\"}".toByteArray() + byteArrayOf(0xC3.toByte())
    assertNull(Payload.parsePing(bytes))
  }

  private val ping = Payload.Ping("evt_AbCdEf0123456789", "approval")

  @Test fun notificationWithSessionLinksToChat() {
    val json = """{"event_id":"evt_AbCdEf0123456789","kind":"approval","title":"Approve?","body":"rm x","data":{"session_id":"s_1"}}"""
    val shown = Payload.parseNotification(ping, json)
    assertNotNull(shown)
    assertEquals("Approve?", shown!!.title)
    assertEquals("hermes://session/s_1", shown.link)
  }

  @Test fun dispatcherGateAlertLinksToTheTask() {
    val alert = Payload.Ping("evt_AbCdEf0123456789", "alert")
    val json = """{"event_id":"evt_AbCdEf0123456789","kind":"alert","title":"Hermes alert","body":"","data":{"task_id":"t_837244be"}}"""
    assertEquals("hermes://kanban/t_837244be", Payload.parseNotification(alert, json)!!.link)
  }

  @Test fun notificationForAnotherEventIsRefused() {
    val json = """{"event_id":"evt_ZZZZZZZZZZZZZZZZ","kind":"approval","title":"x","body":"","data":{}}"""
    assertNull(Payload.parseNotification(ping, json))
  }

  @Test fun notificationWithoutTitleOrTooLongIsRefused() {
    assertNull(Payload.parseNotification(ping, """{"event_id":"evt_AbCdEf0123456789","body":"x"}"""))
    val long = "x".repeat(Payload.TITLE_MAX + 1)
    assertNull(Payload.parseNotification(ping, """{"event_id":"evt_AbCdEf0123456789","title":"$long"}"""))
    assertNull(Payload.parseNotification(ping, "not json"))
  }

  @Test fun fallbackHasNoContentAndOpensInbox() {
    val f = Payload.fallback(Payload.Ping("evt_AbCdEf0123456789", "job_failed"))
    assertEquals("A scheduled job failed", f.title)
    assertEquals("hermes://inbox/evt_AbCdEf0123456789", f.link)
  }
}
