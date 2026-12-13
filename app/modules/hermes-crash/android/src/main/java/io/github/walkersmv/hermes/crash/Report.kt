package io.github.walkersmv.hermes.crash

import org.json.JSONObject
import java.io.File
import java.security.SecureRandom

/**
 * One crash = one JSON file in `dir` (noBackupFilesDir/crash-reports). Plain JVM
 * code (no Android imports) so it runs in unit tests.
 *
 * What a report holds: kind, time, app version, thread name, exception class,
 * a short scrubbed message and the stack FRAMES (each cause contributes its
 * class name only, never its message). Never message text, note text or tokens.
 */
object Report {
  const val MESSAGE_MAX = 500
  const val STACK_MAX = 8 * 1024
  const val KEEP = 20
  const val PREFIX = "crash-"
  private val NAME = Regex("^crash-[0-9]{13}-[A-Za-z0-9]{16}\\.json$")
  private val ID_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"
  private val rng = SecureRandom()

  data class App(val version: String, val versionCode: Long)

  fun isReportName(name: String) = NAME.matches(name)

  /** `at cls.method(File:line)` lines for t and its causes, capped at STACK_MAX chars. */
  fun frames(t: Throwable): String {
    val sb = StringBuilder()
    var cur: Throwable? = t
    val seen = HashSet<Throwable>()
    while (cur != null && seen.add(cur) && sb.length < STACK_MAX) {
      if (cur !== t) sb.append("Caused by: ").append(cur.javaClass.name).append('\n')
      for (f in cur.stackTrace) {
        if (sb.length >= STACK_MAX) break
        sb.append("at ").append(f.className).append('.').append(f.methodName)
          .append('(').append(f.fileName ?: "Unknown Source")
        if (f.lineNumber >= 0) sb.append(':').append(f.lineNumber)
        sb.append(")\n")
      }
      cur = cur.cause
    }
    return Scrub.scrub(sb.toString().trimEnd()).take(STACK_MAX)
  }

  fun newId(): String = buildString { repeat(16) { append(ID_CHARS[rng.nextInt(ID_CHARS.length)]) } }

  fun build(
    kind: String, app: App, thread: String, exception: String, message: String?, stack: String,
    nowMs: Long, id: String = newId(),
  ): JSONObject = JSONObject().apply {
    put("v", 1)
    put("id", id)
    put("kind", kind)
    put("occurred_at", nowMs / 1000.0)
    put("app_version", app.version)
    put("version_code", app.versionCode)
    put("thread", Scrub.scrub(thread).take(64))
    put("exception", exception.take(200))
    put("message", Scrub.scrub(message.orEmpty()).take(MESSAGE_MAX))
    put("stack", Scrub.scrub(stack).take(STACK_MAX))
  }

  fun native(t: Throwable, thread: String, app: App, nowMs: Long): JSONObject =
    build("native", app, thread, t.javaClass.name, t.message, frames(t), nowMs)

  /** Write atomically (tmp + rename), then keep only the newest KEEP files. Returns the file name. */
  fun write(dir: File, report: JSONObject, nowMs: Long): String {
    dir.mkdirs()
    val name = "$PREFIX${nowMs.toString().padStart(13, '0')}-${report.getString("id")}.json"
    val tmp = File(dir, "$name.tmp")
    tmp.writeText(report.toString(), Charsets.UTF_8)
    if (!tmp.renameTo(File(dir, name))) tmp.delete()
    prune(dir, dropTmp = false) // another thread may be mid-write of its own .tmp
    return name
  }

  fun list(dir: File): List<File> =
    (dir.listFiles() ?: emptyArray()).filter { isReportName(it.name) }.sortedBy { it.name }

  /** Oldest first; anything beyond KEEP goes (and stray .tmp files from a died write). */
  fun prune(dir: File, keep: Int = KEEP, dropTmp: Boolean = true) {
    if (dropTmp) (dir.listFiles() ?: emptyArray()).filter { it.name.endsWith(".tmp") }.forEach { it.delete() }
    val all = list(dir)
    if (all.size > keep) all.take(all.size - keep).forEach { it.delete() }
  }

  fun delete(dir: File, name: String): Boolean = isReportName(name) && File(dir, name).delete()
}
