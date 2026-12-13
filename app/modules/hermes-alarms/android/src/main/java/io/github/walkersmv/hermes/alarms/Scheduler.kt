package io.github.walkersmv.hermes.alarms

import android.app.AlarmManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import android.util.Log
import java.io.File
import java.util.TimeZone

/**
 * AlarmManager glue. Every entry point takes [Store.LOCK]. Logs counts and methods only,
 * never keys, titles or bodies. No network code anywhere in this module.
 */
object Scheduler {
  private const val TAG = "HermesAlarms"
  const val ACTION_FIRE = "io.github.walkersmv.hermes.alarms.FIRE"
  const val ACTION_ENDED = "io.github.walkersmv.hermes.alarms.ENDED"

  fun store(ctx: Context) = Store(File(File(ctx.noBackupFilesDir, Store.DIR), Store.NAME))

  fun notShownStore(ctx: Context) = NotShownStore(File(File(ctx.noBackupFilesDir, Store.DIR), Store.NOT_SHOWN))

  /**
   * R3: post the quiet "missed" notice; if it can't show (notifications off), the items are
   * HELD in the persisted set, unscheduled, so a later arm/re-arm reports them once
   * notifications are back (until they are 24 h late, then the usual drop).
   */
  private fun noticeOrHold(ctx: Context, missed: List<AlarmItem>): List<AlarmItem> =
    if (missed.isEmpty() || Notifier.missed(ctx, missed)) emptyList() else missed

  private fun am(ctx: Context) = ctx.getSystemService(AlarmManager::class.java)

  fun exactAllowed(ctx: Context): Boolean =
    Build.VERSION.SDK_INT < Build.VERSION_CODES.S || am(ctx)?.canScheduleExactAlarms() == true

  private fun zone(): String = TimeZone.getDefault().id

  /** One PendingIntent per key: the key is in the data URI, so identity never collides. */
  private fun firePending(ctx: Context, key: String, flags: Int): PendingIntent? {
    val i = Intent(ctx, AlarmReceiver::class.java)
      .setAction(ACTION_FIRE)
      .setData(Uri.parse("hermes-alarms://item/" + Uri.encode(key)))
    return PendingIntent.getBroadcast(ctx, 0, i, flags or PendingIntent.FLAG_IMMUTABLE)
  }

  fun keyOf(intent: Intent): String? =
    if (intent.action == ACTION_FIRE) intent.data?.lastPathSegment else null

  private fun isPending(ctx: Context, key: String) = firePending(ctx, key, PendingIntent.FLAG_NO_CREATE) != null

  private fun cancel(ctx: Context, key: String) {
    val pi = firePending(ctx, key, PendingIntent.FLAG_NO_CREATE) ?: return
    am(ctx)?.cancel(pi)
    pi.cancel()
  }

  private fun schedule(ctx: Context, item: AlarmItem, exact: Boolean): Method {
    val am = am(ctx) ?: return Method.INEXACT_IDLE
    val pi = firePending(ctx, item.key, PendingIntent.FLAG_UPDATE_CURRENT)!!
    val method = Plan.method(item.kind, exact)
    try {
      when (method) {
        Method.ALARM_CLOCK ->
          am.setAlarmClock(AlarmManager.AlarmClockInfo(item.at, Notifier.tapIntent(ctx, item)), pi)
        Method.EXACT_IDLE -> am.setExactAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, item.at, pi)
        Method.INEXACT_IDLE -> am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, item.at, pi)
      }
      return method
    } catch (e: SecurityException) {
      // Exact access revoked between the check and the call.
      am.setAndAllowWhileIdle(AlarmManager.RTC_WAKEUP, item.at, pi)
      return Method.INEXACT_IDLE
    }
  }

  private fun apply(ctx: Context, before: List<AlarmItem>, next: List<AlarmItem>): Map<Method, Int> {
    val keep = next.mapTo(HashSet()) { it.key }
    before.filter { it.key !in keep }.forEach { cancel(ctx, it.key) }
    val exact = exactAllowed(ctx)
    return next.groupingBy { schedule(ctx, it, exact) }.eachCount()
  }

  data class Result(val armed: Int, val exact: Boolean)

  /** JS arm(): REPLACES the whole set. Undelivered items of the old set follow the missed rule. */
  fun arm(ctx: Context, items: List<AlarmItem>, now: Long = System.currentTimeMillis()): Result =
    synchronized(Store.LOCK) {
      val store = store(ctx)
      val old = store.load()
      val z = zone()
      val a = Plan.arm(Plan.shiftZone(old.items, old.zone, z), items, now) { isPending(ctx, it) }
      val counts = apply(ctx, old.items, a.next)
      val held = noticeOrHold(ctx, a.missed)
      store.save(ArmedSet(z, a.next + held))
      Log.i(TAG, "arm n=${a.next.size} in=${items.size} methods=$counts missed=${a.missed.size} held=${held.size}")
      Result(a.next.size, exactAllowed(ctx))
    }

  /** Re-arm from the persisted copy, no network: boot, update, clock/zone/permission change, app start. */
  fun rearm(ctx: Context, reason: String, now: Long = System.currentTimeMillis()) =
    synchronized(Store.LOCK) {
      val store = store(ctx)
      val old = store.load()
      if (old.items.isEmpty()) return@synchronized
      val z = zone()
      // After an app update the alarms are gone even if a PendingIntent object survived.
      val r = Plan.rearm(Plan.shiftZone(old.items, old.zone, z), now) { reason != "update" && isPending(ctx, it) }
      val counts = apply(ctx, old.items, r.keep)
      val held = noticeOrHold(ctx, r.missed)
      store.save(ArmedSet(z, r.keep + held))
      Log.i(TAG, "rearm reason=$reason n=${r.keep.size} methods=$counts missed=${r.missed.size} held=${held.size} dropped=${r.dropped}")
    }

  fun cancelAll(ctx: Context) = synchronized(Store.LOCK) {
    val store = store(ctx)
    store.load().items.forEach { cancel(ctx, it.key) }
    store.clear()
  }

  fun armedKeys(ctx: Context): List<String> = synchronized(Store.LOCK) { store(ctx).load().items.map { it.key } }

  /**
   * An alarm fired: take it out of the set (so it's never "missed") and show it. R3: if it
   * can't be shown (notifications off), it is never dropped silently: it goes back into the
   * set (reported as missed once notifications are on) and the not-shown count goes up.
   */
  fun fire(ctx: Context, key: String, now: Long = System.currentTimeMillis()) = synchronized(Store.LOCK) {
    cancel(ctx, key) // drop the spent PendingIntent so isPending() stays truthful
    val store = store(ctx)
    val item = store.take(key) ?: return@synchronized // cancelled or replaced
    if (Plan.tooLate(item, now)) {
      Log.i(TAG, "fire kind=${item.kind.wire} dropped=late")
      return@synchronized
    }
    if (Notifier.show(ctx, item)) {
      Log.i(TAG, "fire kind=${item.kind.wire} lateMs=${now - item.at}")
      return@synchronized
    }
    store.put(item)
    notShownStore(ctx).add(1, now)
    Log.i(TAG, "fire kind=${item.kind.wire} notShown=1 held=1")
  }

  /** R6: the alarm notification ended. Timed out unanswered → a quiet "missed alarm" notice. */
  fun ended(ctx: Context, intent: Intent, nowElapsed: Long = SystemClock.elapsedRealtime()) {
    if (intent.action != ACTION_ENDED) return
    val key = intent.data?.lastPathSegment ?: return
    val posted = intent.getLongExtra(Notifier.EXTRA_POSTED, -1L)
    if (posted < 0) return
    if (!Plan.endedByTimeout(posted, nowElapsed)) {
      Log.i(TAG, "alarm ended=dismissed")
      return
    }
    val title = intent.getStringExtra(Notifier.EXTRA_TITLE)?.take(Plan.MAX_TITLE) ?: return
    val shown = Notifier.missedAlarm(ctx, key, title, intent.getStringExtra(Notifier.EXTRA_PAGE))
    if (!shown) synchronized(Store.LOCK) { notShownStore(ctx).add(1, System.currentTimeMillis()) }
    Log.i(TAG, "alarm ended=timeout missedShown=$shown")
  }

  fun notShown(ctx: Context): NotShown = synchronized(Store.LOCK) { notShownStore(ctx).load() }

  fun clearNotShown(ctx: Context) = synchronized(Store.LOCK) { notShownStore(ctx).clear() }
}
