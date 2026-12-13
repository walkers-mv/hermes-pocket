package io.github.walkersmv.hermes.alarms

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent

/** Our own PendingIntents (not exported): AlarmManager fires, and the alarm notification's deleteIntent (R6). */
class AlarmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    if (intent.action == Scheduler.ACTION_ENDED) {
      Scheduler.ended(context.applicationContext, intent)
      return
    }
    val key = Scheduler.keyOf(intent) ?: return
    Scheduler.fire(context.applicationContext, key)
  }
}

/** Re-arm from the persisted set with no network. Only these actions do anything. */
class RearmReceiver : BroadcastReceiver() {
  override fun onReceive(context: Context, intent: Intent) {
    val reason = REASONS[intent.action] ?: return
    Scheduler.rearm(context.applicationContext, reason)
  }

  companion object {
    val REASONS = mapOf(
      Intent.ACTION_BOOT_COMPLETED to "boot",
      Intent.ACTION_MY_PACKAGE_REPLACED to "update",
      Intent.ACTION_TIME_CHANGED to "time", // "android.intent.action.TIME_SET"
      Intent.ACTION_TIMEZONE_CHANGED to "zone",
      "android.app.action.SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED" to "exact",
    )
  }
}
