package io.github.walkersmv.smoke;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;
import android.util.Log;
import java.nio.charset.StandardCharsets;

/**
 * Acts as a UnifiedPush distributor for one message: `am` cannot put a byte[] extra, and the
 * connector's MessagingReceiver reads the payload with getByteArrayExtra("bytesMessage").
 * Extras in: target (package), token (connector token planted by smoke-apk.sh), payload (string).
 */
public class PushPoke extends BroadcastReceiver {
  @Override
  public void onReceive(Context ctx, Intent in) {
    String target = in.getStringExtra("target");
    String token = in.getStringExtra("token");
    String payload = in.getStringExtra("payload");
    if (target == null || token == null || payload == null) {
      Log.w("PushPoke", "missing extras");
      return;
    }
    Intent out = new Intent("org.unifiedpush.android.connector.MESSAGE");
    out.setPackage(target);
    out.putExtra("token", token);
    out.putExtra("bytesMessage", payload.getBytes(StandardCharsets.UTF_8));
    out.putExtra("id", "smoke-" + System.currentTimeMillis());
    ctx.sendBroadcast(out);
    Log.i("PushPoke", "sent MESSAGE to " + target + " bytes=" + payload.length());
  }
}
