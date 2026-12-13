package io.github.walkersmv.hermes.alarms

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition

/** JS API: app/modules/hermes-alarms/index.ts (contract: notion-wiki plan, Wave 2). */
class HermesAlarmsModule : Module() {
  private val ctx: Context
    get() = appContext.reactContext?.applicationContext ?: throw CodedException("ERR_NO_CONTEXT", "No Android context", null)

  override fun definition() = ModuleDefinition {
    Name("HermesAlarms")

    OnCreate {
      appContext.reactContext?.applicationContext?.let {
        // 1.11.1 hotfix: start-up must never crash the app. Each step is guarded separately and
        // a failure is recorded (type + message only, no todo text) for Settings → Alarm check.
        val errors = mutableListOf<String>()
        try {
          Notifier.ensureChannels(it)
        } catch (t: Throwable) {
          errors.add("ensureChannels: ${t.javaClass.name}: ${t.message?.take(300)}")
        }
        try {
          // Exact access revoked → Android cancels our exact alarms and sends no broadcast.
          // Re-arming at app start (no network) puts them back as inexact.
          Scheduler.rearm(it, "start")
        } catch (t: Throwable) {
          errors.add("rearm: ${t.javaClass.name}: ${t.message?.take(300)}")
        }
        try {
          val f = java.io.File(it.noBackupFilesDir, "hermes-alarms-startup-error.txt")
          if (errors.isEmpty()) f.delete() else f.writeText(errors.joinToString("\n"))
        } catch (_: Throwable) {
        }
      }
    }

    AsyncFunction("startupError") {
      val f = java.io.File(ctx.noBackupFilesDir, "hermes-alarms-startup-error.txt")
      if (f.exists()) f.readText() else null
    }

    AsyncFunction("arm") { items: List<Map<String, Any?>> ->
      val parsed = items.mapIndexed { i, m ->
        Plan.item(m["key"], m["title"], m["body"], m["at"], m["kind"], m["pageId"])
          ?: throw CodedException("ERR_INVALID_ITEM", "Item $i is not a valid ArmItem", null)
      }
      val r = Scheduler.arm(ctx, parsed)
      mapOf("armed" to r.armed, "exact" to r.exact)
    }

    AsyncFunction("cancelAll") { Scheduler.cancelAll(ctx) }

    AsyncFunction("armedKeys") { Scheduler.armedKeys(ctx) }

    AsyncFunction("canScheduleExact") { Scheduler.exactAllowed(ctx) }

    /** R3: every channel we post on can show (app notifications on, POST_NOTIFICATIONS, channels not blocked). */
    AsyncFunction("notificationsEnabled") { Notifier.allCanPost(ctx) }

    /** R3: items that fired while notifications were off (count + epoch ms of the last). */
    AsyncFunction("notShown") {
      val n = Scheduler.notShown(ctx)
      mapOf("count" to n.count, "lastAt" to n.lastAt)
    }

    AsyncFunction("clearNotShown") { Scheduler.clearNotShown(ctx) }

    /** R3: Settings › Apps › Hermes › Notifications (where a denied-twice permission is turned back on). */
    AsyncFunction("openNotificationSettings") {
      val i = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
        Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, ctx.packageName)
      } else {
        Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + ctx.packageName))
      }
      val activity = appContext.currentActivity
      if (activity != null) activity.startActivity(i) else ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      null
    }

    /** Settings › Apps › Hermes › Alarms & reminders. Below Android 12 exact is always allowed. */
    AsyncFunction("openExactAlarmSettings") {
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
        val i = Intent(Settings.ACTION_REQUEST_SCHEDULE_EXACT_ALARM, Uri.parse("package:" + ctx.packageName))
        val activity = appContext.currentActivity
        if (activity != null) activity.startActivity(i) else ctx.startActivity(i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
      }
      null
    }
  }
}
