package io.github.walkersmv.hermes.alarms

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.media.RingtoneManager
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/**
 * Two channels: `reminders` (default importance; also the digest and the quiet "missed"
 * notice) and `alarms` (high importance, alarm audio attributes). On the lock screen only a
 * content-free public version shows ("Hermes reminder"/"Hermes alarm"); the todo text is
 * VISIBILITY_PRIVATE, as for push (APP-07, replaces D24's PUBLIC). No full-screen intent
 * (D21). An alarm stops by itself after [Plan.ALARM_TIMEOUT_MS] and leaves a quiet "missed
 * alarm" notice (R6).
 */
object Notifier {
  const val REMINDERS = Plan.CH_REMINDERS
  const val ALARMS = Plan.CH_ALARMS
  private const val TAG_PREFIX = "hermes-alarms:"
  private const val MISSED_TAG = "hermes-alarms:missed"
  private const val MISSED_ALARM_TAG = "hermes-alarms:missed-alarm:"
  const val EXTRA_POSTED = "posted"
  const val EXTRA_TITLE = "title"
  const val EXTRA_PAGE = "page"

  fun ensureChannels(ctx: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
    nm.createNotificationChannel(
      NotificationChannel(REMINDERS, "Reminders", NotificationManager.IMPORTANCE_DEFAULT),
    )
    nm.createNotificationChannel(
      NotificationChannel(ALARMS, "Alarms", NotificationManager.IMPORTANCE_HIGH).apply {
        val sound = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_ALARM)
          ?: RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION)
        setSound(
          sound,
          AudioAttributes.Builder()
            .setUsage(AudioAttributes.USAGE_ALARM)
            .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
            .build(),
        )
        enableVibration(true)
      },
    )
  }

  /**
   * R3: can a notification on [channel] show at all? False when notifications are off for
   * the app (POST_NOTIFICATIONS denied on Android 13+, or switched off) or that channel is
   * blocked. post() would no-op silently in both cases.
   */
  fun canPost(ctx: Context, channel: String): Boolean {
    val nm = NotificationManagerCompat.from(ctx)
    if (!nm.areNotificationsEnabled()) return false
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return true
    val ch = nm.getNotificationChannelCompat(channel) ?: return true // created on first post
    return ch.importance != NotificationManagerCompat.IMPORTANCE_NONE
  }

  /** Every channel this module posts on can show (the JS banner's state). */
  fun allCanPost(ctx: Context): Boolean {
    ensureChannels(ctx)
    return canPost(ctx, REMINDERS) && canPost(ctx, ALARMS)
  }

  fun tapIntent(ctx: Context, item: AlarmItem?): PendingIntent {
    val open = Intent(Intent.ACTION_VIEW, Uri.parse(Plan.link(item?.pageId)))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    return PendingIntent.getActivity(
      ctx, item?.key?.hashCode() ?: 0, open,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
  }

  /** R6: sent by the system when the alarm notification is swiped or times out (not on a tap). */
  private fun endedIntent(ctx: Context, item: AlarmItem, postedAt: Long): PendingIntent {
    val i = Intent(ctx, AlarmReceiver::class.java)
      .setAction(Scheduler.ACTION_ENDED)
      .setData(Uri.parse("hermes-alarms://ended/" + Uri.encode(item.key)))
      .putExtra(EXTRA_POSTED, postedAt)
      .putExtra(EXTRA_TITLE, item.title)
      .apply { if (item.pageId != null) putExtra(EXTRA_PAGE, item.pageId) }
    return PendingIntent.getBroadcast(ctx, 0, i, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
  }

  /** APP-07: what the lock screen shows instead of the todo text. */
  private fun publicVersion(ctx: Context, channel: String, kind: Kind): Notification =
    NotificationCompat.Builder(ctx, channel)
      .setSmallIcon(R.drawable.hermes_alarms_small)
      .setContentTitle(Plan.publicTitle(kind))
      .build()

  /** True if the notification was handed to Android. */
  private fun post(ctx: Context, channel: String, tag: String, n: Notification): Boolean {
    if (!canPost(ctx, channel)) return false
    return try {
      NotificationManagerCompat.from(ctx).notify(tag, 0, n)
      true
    } catch (e: SecurityException) {
      false // POST_NOTIFICATIONS revoked between the check and here.
    }
  }

  /** Returns false if it could not be shown (R3: the caller keeps the item and counts it). */
  fun show(ctx: Context, item: AlarmItem): Boolean {
    ensureChannels(ctx)
    val look = Plan.look(item.kind)
    val alarm = item.kind == Kind.ALARM
    val b = NotificationCompat.Builder(ctx, look.channel)
      .setSmallIcon(R.drawable.hermes_alarms_small)
      .setContentTitle(item.title)
      .setContentIntent(tapIntent(ctx, item))
      .setAutoCancel(true)
      .setWhen(item.at)
      .setShowWhen(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(publicVersion(ctx, look.channel, item.kind))
      .setCategory(if (alarm) NotificationCompat.CATEGORY_ALARM else NotificationCompat.CATEGORY_REMINDER)
      .setPriority(if (alarm) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
    if (item.body.isNotEmpty()) {
      b.setContentText(item.body).setStyle(NotificationCompat.BigTextStyle().bigText(item.body))
    }
    if (look.silent) b.setSilent(true)
    // R6: Android removes it after the timeout, which stops the insistent sound.
    look.timeoutMs?.let { b.setTimeoutAfter(it) }
    if (look.reportEnd) b.setDeleteIntent(endedIntent(ctx, item, SystemClock.elapsedRealtime()))
    val n = b.build()
    // An alarm repeats its sound until it's tapped, swiped, the shade is opened or it times out.
    if (look.insistent) n.flags = n.flags or Notification.FLAG_INSISTENT
    return post(ctx, look.channel, TAG_PREFIX + item.key, n)
  }

  /** One quiet notice for everything missed while the phone was off (< 24 h late). No alarm sound. */
  fun missed(ctx: Context, items: List<AlarmItem>): Boolean {
    ensureChannels(ctx)
    val (title, body) = Plan.missedText(items)
    return post(ctx, REMINDERS, MISSED_TAG, quiet(ctx, title, body, tapIntent(ctx, items.singleOrNull())))
  }

  /** R6: the alarm rang out its timeout unanswered. Quiet, stays until tapped or swiped. */
  fun missedAlarm(ctx: Context, key: String, title: String, pageId: String?): Boolean {
    ensureChannels(ctx)
    val (t, body) = Plan.missedAlarmText(title)
    val item = AlarmItem(key, title, "", 0, Kind.ALARM, pageId)
    return post(ctx, REMINDERS, MISSED_ALARM_TAG + key, quiet(ctx, t, body, tapIntent(ctx, item)))
  }

  private fun quiet(ctx: Context, title: String, body: String, tap: PendingIntent): Notification =
    NotificationCompat.Builder(ctx, REMINDERS)
      .setSmallIcon(R.drawable.hermes_alarms_small)
      .setContentTitle(title)
      .setContentText(body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(body))
      .setContentIntent(tap)
      .setAutoCancel(true)
      .setSilent(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(publicVersion(ctx, REMINDERS, Kind.REMINDER))
      .setCategory(NotificationCompat.CATEGORY_REMINDER)
      .setPriority(NotificationCompat.PRIORITY_LOW)
      .build()
}
