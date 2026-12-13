package io.github.walkersmv.hermes.push

import android.util.Log
import org.unifiedpush.android.connector.FailedReason
import org.unifiedpush.android.connector.PushService
import org.unifiedpush.android.connector.data.PushEndpoint
import org.unifiedpush.android.connector.data.PushMessage

/**
 * Receives UnifiedPush events from the connector, including while the app is
 * killed (the distributor sends an explicit broadcast). No JS runs here.
 * Callbacks arrive on the main thread, so network work goes to PushCore.work.
 */
class HermesPushService : PushService() {
  override fun onNewEndpoint(endpoint: PushEndpoint, instance: String) {
    CredStore(this).setEndpoint(
      CredStore.Endpoint(endpoint.url, endpoint.pubKeySet?.pubKey, endpoint.pubKeySet?.auth),
    )
    Log.i(TAG, "new endpoint temporary=${endpoint.temporary}")
    PushCore.work(this) { PushCore.sendEndpoint(it) }
  }

  override fun onMessage(message: PushMessage, instance: String) {
    // decrypted=false is expected today: the bridge sends plaintext {event_id, kind}.
    val content = message.content
    PushCore.work(this) { PushCore.handleMessage(it, content) }
  }

  override fun onRegistrationFailed(reason: FailedReason, instance: String) {
    Log.i(TAG, "registration failed reason=${reason.name}")
    PushCore.setStatus(this, "${PushCore.S_FAILED}:${reason.name}")
  }

  override fun onUnregistered(instance: String) {
    val store = CredStore(this)
    store.clearEndpoint()
    val creds = store.creds()
    PushCore.setStatus(this, PushCore.S_UNREGISTERED)
    PushCore.work(this) { PushCore.dropAtBridge(creds) }
  }

  private companion object {
    const val TAG = "HermesPush"
  }
}
