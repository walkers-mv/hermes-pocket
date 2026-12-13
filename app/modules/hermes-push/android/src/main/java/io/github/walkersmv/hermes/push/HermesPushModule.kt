package io.github.walkersmv.hermes.push

import android.content.Context
import expo.modules.kotlin.Promise
import expo.modules.kotlin.exception.CodedException
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import org.unifiedpush.android.connector.UnifiedPush

/** JS API: app/modules/hermes-push/index.ts. */
class HermesPushModule : Module() {
  private val ctx: Context
    get() = appContext.reactContext?.applicationContext ?: throw CodedException("ERR_NO_CONTEXT", "No Android context", null)

  override fun definition() = ModuleDefinition {
    Name("HermesPush")

    Events(EVENT)

    OnCreate {
      appContext.reactContext?.let { Notifier.ensureChannels(it) }
      PushCore.listener = { state -> sendEvent(EVENT, state) }
    }

    OnDestroy {
      PushCore.listener = null
    }

    Function("getDistributors") { UnifiedPush.getDistributors(ctx) }

    Function("getState") {
      PushCore.state(ctx) + ("distributor" to UnifiedPush.getAckDistributor(ctx))
    }

    /** Hand the push path its own copy of the pairing. Re-sends the endpoint if the pairing changed. */
    AsyncFunction("setCredentials") { baseUrl: String, token: String, deviceName: String ->
      val store = CredStore(ctx)
      val next = CredStore.Creds(baseUrl, token, deviceName)
      val changed = store.creds() != next
      if (changed) store.setCreds(next)
      if (changed && store.endpoint() != null) PushCore.work(ctx) { PushCore.sendEndpoint(it) }
      changed
    }

    /**
     * Unpair: forget the endpoint at the distributor and the bridge, then drop both
     * the endpoint and this module's copy of the token.
     */
    AsyncFunction("unpair") {
      val store = CredStore(ctx)
      val creds = store.creds()
      val hadEndpoint = store.endpoint() != null
      if (hadEndpoint) UnifiedPush.unregister(ctx, PushCore.INSTANCE)
      store.clearEndpoint()
      store.clearCreds()
      store.status = null
      if (hadEndpoint) PushCore.work(ctx) { PushCore.dropAtBridge(creds) }
    }

    /**
     * Pick the distributor (the only one, the user's default, or a picker) and
     * register. Resolves "requested" (the endpoint arrives as an event) or
     * "no_distributor".
     */
    AsyncFunction("register") { promise: Promise ->
      val activity = appContext.currentActivity
      if (activity == null) {
        promise.reject(CodedException("ERR_NO_ACTIVITY", "Open the app to turn on push", null))
        return@AsyncFunction
      }
      UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { ok ->
        if (ok) {
          UnifiedPush.register(ctx, PushCore.INSTANCE, "Hermes", null)
          promise.resolve("requested")
        } else {
          promise.resolve("no_distributor")
        }
      }
    }

    /** Turn push off on this phone but stay paired. */
    AsyncFunction("unregister") {
      val store = CredStore(ctx)
      UnifiedPush.unregister(ctx, PushCore.INSTANCE)
      store.clearEndpoint()
      val creds = store.creds()
      PushCore.setStatus(ctx, PushCore.S_UNREGISTERED)
      PushCore.work(ctx) { PushCore.dropAtBridge(creds) }
    }
  }

  private companion object {
    const val EVENT = "onPushStatus"
  }
}
