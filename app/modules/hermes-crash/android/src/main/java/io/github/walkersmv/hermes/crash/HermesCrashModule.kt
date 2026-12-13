package io.github.walkersmv.hermes.crash

import android.content.Context
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File

/** JS API: app/modules/hermes-crash/index.ts. */
class HermesCrashModule : Module() {
  private val ctx: Context
    get() = appContext.reactContext?.applicationContext ?: throw CodedException("ERR_NO_CONTEXT", "No Android context", null)

  private val dir: File
    get() = CrashHandler.dir ?: CrashHandler.reportDir(ctx)

  override fun definition() = ModuleDefinition {
    Name("HermesCrash")

    OnCreate {
      // Normally installed already (Application.onCreate); this also re-wraps if a
      // library replaced the default handler after us.
      appContext.reactContext?.applicationContext?.let { CrashHandler.install(it) }
    }

    /**
     * Synchronous on purpose: the JS fatal handler calls it, then the default handler
     * may kill the process. The fields are scrubbed and capped here too.
     */
    Function("writeJsReport") { exception: String, message: String, stack: String ->
      val now = System.currentTimeMillis()
      val name = Report.write(dir, Report.build("js", CrashHandler.app, "js", exception, message, stack, now), now)
      CrashHandler.noteJsReport()
      name
    }

    /** Pending reports, oldest first: [{name, json}]. */
    AsyncFunction("list") {
      Report.prune(dir)
      Report.list(dir).mapNotNull { f ->
        try {
          mapOf("name" to f.name, "json" to f.readText(Charsets.UTF_8))
        } catch (_: Exception) {
          null
        }
      }
    }

    AsyncFunction("remove") { name: String -> Report.delete(dir, name) }
  }
}
