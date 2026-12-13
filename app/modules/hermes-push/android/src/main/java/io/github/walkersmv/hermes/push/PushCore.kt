package io.github.walkersmv.hermes.push

import android.content.Context
import android.os.PowerManager
import android.util.Log
import java.net.URL
import java.util.concurrent.Executors

/**
 * Everything the push path does, off the main thread. Shared by the service
 * (app may be killed) and the JS module (app open).
 *
 * Logs carry metadata only: kind, HTTP status, a status word. Never the event
 * id's content, the endpoint URL, the bridge URL or the token.
 */
object PushCore {
  private const val TAG = "HermesPush"
  const val INSTANCE = "default"

  // Status words, mirrored in app/src/lib/push.ts (NativeStatus).
  const val S_REGISTERED = "registered"
  const val S_BRIDGE_REJECTED = "bridge_rejected"
  const val S_BRIDGE_UNREACHABLE = "bridge_unreachable"
  const val S_NO_CREDENTIALS = "no_credentials"
  const val S_FAILED = "registration_failed"
  const val S_UNREGISTERED = "unregistered"

  private val worker = Executors.newSingleThreadExecutor()

  /** Set by HermesPushModule while JS is alive. */
  @Volatile var listener: ((Map<String, Any?>) -> Unit)? = null

  /** Run [block] on the worker, holding a short wakelock (the distributor's wake window is ~5–10 s). */
  fun work(ctx: Context, block: (Context) -> Unit) {
    val app = ctx.applicationContext
    val pm = app.getSystemService(Context.POWER_SERVICE) as PowerManager
    val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "hermes:push").apply { acquire(10_000L) }
    worker.execute {
      try {
        block(app)
      } catch (e: Exception) {
        Log.w(TAG, "push work failed type=${e.javaClass.simpleName}")
      } finally {
        if (wl.isHeld) wl.release()
      }
    }
  }

  fun state(ctx: Context): Map<String, Any?> {
    val store = CredStore(ctx)
    return mapOf(
      "status" to store.status,
      "endpointOrigin" to store.endpoint()?.let { origin(it.url) },
      "hasCredentials" to (store.creds() != null),
      "notificationsEnabled" to Notifier.canPost(ctx),
    )
  }

  fun setStatus(ctx: Context, status: String) {
    CredStore(ctx).status = status
    listener?.invoke(state(ctx))
  }

  /** POST the saved endpoint to the bridge. Called on a new endpoint and after (re)pairing. */
  fun sendEndpoint(ctx: Context) {
    val store = CredStore(ctx)
    val e = store.endpoint() ?: return
    val c = store.creds() ?: return setStatus(ctx, S_NO_CREDENTIALS)
    val status = BridgeHttp.registerEndpoint(c, e)
    Log.i(TAG, "endpoint sent status=$status")
    setStatus(ctx, when (status) {
      in 200..299 -> S_REGISTERED
      -1 -> S_BRIDGE_UNREACHABLE
      else -> "$S_BRIDGE_REJECTED:$status"
    })
  }

  fun handleMessage(ctx: Context, content: ByteArray) {
    val ping = Payload.parsePing(content)
    if (ping == null) {
      Log.w(TAG, "push dropped reason=invalid_payload bytes=${content.size}")
      return
    }
    val c = CredStore(ctx).creds()
    if (c == null) {
      Log.i(TAG, "push dropped kind=${ping.kind} reason=not_paired")
      return
    }
    val r = BridgeHttp.fetchNotification(c, ping.eventId)
    val shown = r.body?.let { Payload.parseNotification(ping, it) }
    Log.i(TAG, "push kind=${ping.kind} fetch=${r.status} shown=${if (shown != null) "content" else "generic"}")
    Notifier.post(ctx, ping, shown ?: Payload.fallback(ping))
  }

  /** Tell the bridge to forget this phone's endpoint (best effort; see BridgeHttp.dropEndpoint). */
  fun dropAtBridge(c: CredStore.Creds?) {
    if (c == null) return
    val status = BridgeHttp.dropEndpoint(c)
    val result = when (status) {
      in 200..299 -> "dropped"
      404, 405 -> "unsupported" // older bridge: it drops the endpoint on ntfy's 404/410
      -1 -> "unreachable"
      else -> "rejected"
    }
    Log.i(TAG, "endpoint drop status=$status result=$result")
  }

  fun origin(url: String): String? = try {
    val u = URL(url)
    if (u.port == -1) "${u.protocol}://${u.host}" else "${u.protocol}://${u.host}:${u.port}"
  } catch (e: Exception) {
    null
  }
}
