package io.github.walkersmv.hermes.crash

import android.content.Context
import android.os.Build
import android.os.SystemClock
import java.io.File

/**
 * The process-wide uncaught-exception handler (A1). Installed from
 * Application.onCreate (HermesCrashPackage), so it covers every thread that
 * has no handler of its own: main, mqt_*, and executor threads like the
 * `pool-6-thread-1` that crashed every push since 1.4.0.
 *
 * It writes one report and then ALWAYS hands the throwable to the previous
 * handler, so Android still kills the process and logs to `logcat -b crash`.
 */
object CrashHandler {
  private const val JS_EXCEPTION = "com.facebook.react.common.JavascriptException"
  private const val JS_WINDOW_MS = 10_000L

  @Volatile private var installed: Handler? = null
  @Volatile private var jsReportedAt = 0L
  // If another library wrapped us and we re-wrapped it, one throwable reaches us twice.
  @Volatile private var lastHandled: Throwable? = null
  @Volatile var dir: File? = null
    private set
  @Volatile var app: Report.App = Report.App("unknown", 0)
    private set

  fun reportDir(ctx: Context): File = File(ctx.noBackupFilesDir, "crash-reports")

  /** Idempotent. Re-wraps if something else replaced the default handler since. */
  @Synchronized
  fun install(ctx: Context) {
    if (dir == null) {
      dir = reportDir(ctx)
      app = appInfo(ctx)
    }
    val current = Thread.getDefaultUncaughtExceptionHandler()
    if (current != null && current === installed) return
    val h = Handler(current)
    installed = h
    Thread.setDefaultUncaughtExceptionHandler(h)
  }

  /** The JS handler just wrote its own report for this fatal error; skip the native echo of it. */
  fun noteJsReport() {
    jsReportedAt = SystemClock.elapsedRealtime()
  }

  private fun appInfo(ctx: Context): Report.App = try {
    val pi = ctx.packageManager.getPackageInfo(ctx.packageName, 0)
    @Suppress("DEPRECATION")
    val code = if (Build.VERSION.SDK_INT >= 28) pi.longVersionCode else pi.versionCode.toLong()
    Report.App(pi.versionName ?: "unknown", code)
  } catch (_: Throwable) {
    Report.App("unknown", 0)
  }

  private class Handler(private val previous: Thread.UncaughtExceptionHandler?) : Thread.UncaughtExceptionHandler {
    override fun uncaughtException(t: Thread, e: Throwable) {
      try {
        val d = dir
        val echo = e.javaClass.name == JS_EXCEPTION &&
          SystemClock.elapsedRealtime() - jsReportedAt < JS_WINDOW_MS
        val again = lastHandled === e
        lastHandled = e
        if (d != null && !echo && !again) {
          val now = System.currentTimeMillis()
          Report.write(d, Report.native(e, t.name, app, now), now)
        }
      } catch (_: Throwable) {
        // Never let the reporter mask the real crash.
      } finally {
        previous?.uncaughtException(t, e)
      }
    }
  }
}
