package io.github.walkersmv.hermes.push

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat

/** One Android channel per notification kind, so the owner can mute briefs but not approvals. */
object Notifier {
  private data class Channel(val name: String, val importance: Int)

  private val CHANNELS = mapOf(
    "approval" to Channel("Approvals", NotificationManager.IMPORTANCE_HIGH),
    "alert" to Channel("Alerts", NotificationManager.IMPORTANCE_HIGH),
    "brief" to Channel("Briefs", NotificationManager.IMPORTANCE_DEFAULT),
    "run_finished" to Channel("Finished tasks", NotificationManager.IMPORTANCE_DEFAULT),
    "job_failed" to Channel("Failed jobs", NotificationManager.IMPORTANCE_DEFAULT),
  )

  fun channelId(kind: String) = "hermes.$kind"

  fun ensureChannels(ctx: Context) {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    val nm = ctx.getSystemService(NotificationManager::class.java) ?: return
    for ((kind, ch) in CHANNELS) {
      nm.createNotificationChannel(NotificationChannel(channelId(kind), ch.name, ch.importance))
    }
  }

  fun canPost(ctx: Context): Boolean = NotificationManagerCompat.from(ctx).areNotificationsEnabled()

  fun post(ctx: Context, ping: Payload.Ping, shown: Payload.Shown) {
    ensureChannels(ctx)
    val nm = NotificationManagerCompat.from(ctx)
    if (!nm.areNotificationsEnabled()) return
    val open = Intent(Intent.ACTION_VIEW, Uri.parse(shown.link))
      .setPackage(ctx.packageName)
      .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP)
    val tap = PendingIntent.getActivity(
      ctx, ping.eventId.hashCode(), open,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT,
    )
    val high = CHANNELS[ping.kind]?.importance == NotificationManager.IMPORTANCE_HIGH
    // The lock screen only ever shows the content-free version.
    val generic = Payload.fallback(ping)
    val public = NotificationCompat.Builder(ctx, channelId(ping.kind))
      .setSmallIcon(R.drawable.hermes_push_small)
      .setContentTitle(generic.title)
      .build()
    val n = NotificationCompat.Builder(ctx, channelId(ping.kind))
      .setSmallIcon(R.drawable.hermes_push_small)
      .setContentTitle(shown.title)
      .setContentText(shown.body)
      .setStyle(NotificationCompat.BigTextStyle().bigText(shown.body))
      .setContentIntent(tap)
      .setAutoCancel(true)
      .setPriority(if (high) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_DEFAULT)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(public)
      .build()
    try {
      nm.notify(ping.eventId.hashCode(), n)
    } catch (e: SecurityException) {
      // POST_NOTIFICATIONS revoked between the check and here.
    }
  }
}
