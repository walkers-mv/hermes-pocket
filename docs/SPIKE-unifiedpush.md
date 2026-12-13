# Spike N0: UnifiedPush on Expo SDK 58 / RN 0.88 (decided D5)

Lane n0 (t18), branch `spike-unifiedpush`, 27 Nov 2026. Everything here comes from package
source (npm tarballs, Maven Central sources jars, GitHub) and the current docs (unifiedpush.org,
docs.ntfy.sh sources, docs.expo.dev). Nothing was built or run on a device.

## Recommendation: GO, with a small local Expo module. No third-party RN wrapper and no expo-notifications.

- **Build** `app/modules/hermes-push/`, a local Expo module (Kotlin, about 300 lines) on top of
  the official `org.unifiedpush.android:connector:3.3.5`. It is autolinked by expo prebuild.
  Its own `AndroidManifest.xml` is merged, so CNG never touches `android/` and no config plugin
  is needed.
- **The notification is posted natively** in the module's `PushService.onMessage`. Kotlin
  fetches `GET /notifications/{event_id}` with OkHttp (already in RN), then shows the
  notification with `NotificationManagerCompat`. If the fetch fails it falls back to a generic
  notification for the `kind`. A tap opens a `hermes://` deep link, which expo-router already
  handles (`"scheme": "hermes"`). No JS runs on the push path.
- **Don't add expo-notifications.** 58.1.10 hard-depends on `com.google.firebase:firebase-messaging:25.0.1`
  and registers `ExpoFirebaseMessagingService`, which goes against D5 ("no FCM, no Firebase").
  Also, its JS API can't run while the app is killed, which is exactly the case we need. The
  `POST_NOTIFICATIONS` permission comes from RN's `PermissionsAndroid`.
  **This changes the N0/N3 brief, which said "local notification (expo-notifications)". t4 has to accept it.**
- **Size: N3 is M, about 2–3 days.** That's the module (1 day), JS wiring and settings UI
  (0.5 day), and on-device testing on the owner's phone: killed app, doze, Tailscale off (1 day).
  N1 is not affected beyond the endpoint rules in §4.

## 1. Connector libraries

| Package | Latest | Published | Native connector | New arch | Config plugin | License | Last commit | Verdict |
|---|---|---|---|---|---|---|---|---|
| `expo-unified-push` (juandjara) | 0.6.0 | 2026-07-01 | `org.unifiedpush.android:connector:3.0.9` **+ `embedded-fcm-distributor:3.0.0`** | yes (Expo Modules API) | yes (only sets a renderer class name) | MIT | `3da7d86`, 2026-07-01; 2 stars, 0 issues | **reject** |
| `react-native-unifiedpush-connector` (balzack) | 0.4.0 | 2025-07-17 | `com.github.UnifiedPush:android-connector:2.1.1` from **JitPack** | legacy `ReactContextBaseJavaModule` (interop only) | none (README says to hand-edit AndroidManifest) | npm says Apache-2, repo says MIT | `518aca1`, 2025-07-17 | **reject** |
| `react-native-unified-push` | 0.0.11 | 2022-06-26 | — | — | — | ISC | 2022 | dead |
| `@unifiedpush/*`, `expo-unifiedpush`, `react-native-unifiedpush` | — | — | — | — | — | — | — | do not exist on npm (404) |

Why `expo-unified-push` 0.6.0 is rejected (from its source):
- **It ships an FCM distributor.** `embedded-fcm-distributor` adds a `com.google.android.c2dm.intent.RECEIVE`
  receiver and a `com.google.android.gms` query, and lists itself as "Internal FCM Distributor"
  in `getDistributors()`. That goes against D5.
- **It only notifies for decrypted payloads.** `ExpoUPService.onMessage` renders only when
  `message.decrypted`. A plaintext POST from the bridge is never shown.
- **It logs payloads and endpoints.** `Log.d(TAG, "sending … with data: $data")` writes the
  endpoint URL (a capability secret) and the message to logcat. That breaks our logging rule.
- **JS gets no events while the app is killed**, because events go out only through a service
  bound to `currentActivity`. A custom `PushPayloadRenderer` would need its own local module
  anyway, so we'd still be writing the Kotlin, plus carrying a dependency.
- Smaller issues: kotlinx-serialization plugin 1.6.0 (RN 0.88 uses Kotlin 2.2.0), `registerDevice`
  rejects on emulators, the package publishes `.gradle/` and `.idea/`, and the connector is
  six minor versions behind.

`react-native-unifiedpush-connector` is rejected because it uses connector 2.x over JitPack
with an AGP 7.2.1 buildscript and a legacy module. Its `onMessage` posts the raw message as
the notification **title** on a channel called `fcm_default_channel`, and it ignores messages
while the app is in the foreground.

### The official connector we'll use

`org.unifiedpush.android:connector` on Maven Central. Latest is 3.3.6 (2026-11-18, **9 days old,
so not allowed**). **Pin 3.3.5 (2026-08-22).** Runtime deps: `kotlin-stdlib 2.2.10` and
`com.google.crypto.tink:tink 1.23.0`. Nothing from Google Play Services or Firebase. RN 0.88's
Gradle uses Kotlin 2.2.0, minSdk 24, compileSdk 37 and AGP 9.2.1. A 2.2.10 stdlib against a
2.2.0 compiler is the same minor version and should be fine, but **it has to be confirmed with
a debug Gradle build**.

API (from `connector-3.3.6-sources.jar`; 3.3.x has the same surface):

```kotlin
// registration (needs an Activity context for the picker / link flow)
UnifiedPush.tryUseCurrentOrDefaultDistributor(activity) { ok -> if (ok) UnifiedPush.register(ctx, instance, messageForDistributor, vapid = null) }
UnifiedPush.getDistributors(ctx): List<String>    // package names, e.g. "io.heckel.ntfy"
UnifiedPush.saveDistributor(ctx, pkg); UnifiedPush.getAckDistributor(ctx); UnifiedPush.unregister(ctx, instance)

// events: subclass PushService (not exported, action org.unifiedpush.android.connector.PUSH_EVENT)
abstract class PushService : Service() {
  abstract fun onNewEndpoint(endpoint: PushEndpoint, instance: String)   // endpoint.url, endpoint.pubKeySet?.{pubKey,auth}, endpoint.temporary
  abstract fun onMessage(message: PushMessage, instance: String)         // message.content: ByteArray, message.decrypted: Boolean
  abstract fun onRegistrationFailed(reason: FailedReason, instance: String) // INTERNAL_ERROR | NETWORK | ACTION_REQUIRED | VAPID_REQUIRED
  abstract fun onUnregistered(instance: String)
  open fun onTempUnavailable(instance: String) {}
}
```

The connector's own manifest (merged automatically) declares `MessagingReceiverImpl` (exported,
priority −500), `RaiseToForegroundService` (exported, action `…RAISE_TO_FOREGROUND`),
`LinkActivity`, `WAKE_LOCK`, and `<queries>` for the distributor actions. The receiver takes a
10 s partial wakelock, calls `goAsync()`, and forwards the event to our `PushService` with
`bindService`.

**Decryption:** the connector generates RFC 8291 keys (Tink) and tries to decrypt. If that
fails it logs a warning and hands over the bytes with `decrypted=false`. A plaintext POST from
the bridge therefore still arrives (see §4).

### Module outline (`app/modules/hermes-push`, created with `npx create-expo-module@latest --local`)

```
modules/hermes-push/
  expo-module.config.json        { "platforms": ["android"], "android": { "modules": ["io.github.walkersmv.hermes.push.HermesPushModule"] } }
  android/build.gradle           implementation 'org.unifiedpush.android:connector:3.3.5'
  android/src/main/AndroidManifest.xml   <service .HermesPushService exported=false> + PUSH_EVENT filter; POST_NOTIFICATIONS
  android/src/main/java/.../HermesPushModule.kt   JS API (below)
  android/src/main/java/.../HermesPushService.kt  PushService subclass
  android/src/main/java/.../Creds.kt              bridge URL + device token, AES-GCM under an Android Keystore key
  index.ts
```

JS API:
- `getDistributors()`
- `register()`, which resolves once the endpoint is known
- `unregister()`
- `setCredentials(bridgeUrl, deviceToken)` / `clearCredentials()`
- `addListener('endpoint' | 'unregistered' | 'registrationFailed')`

The endpoint is also kept in native prefs, so JS can read it on the next start even if the event
fired while JS wasn't running. Every app start calls `register()` again, as the spec recommends.
That is idempotent for the same token: ntfy sends back the same endpoint.

`HermesPushService`:
- **`onNewEndpoint`:** save the endpoint and emit it to JS if JS is alive. JS POSTs it to the
  bridge. Native also POSTs it with the stored credentials, so a rotation that happens while
  the app is killed still reaches the bridge.
- **`onMessage`:**
  1. Parse `{event_id, kind}`. Bound the input: 1 KB max, `event_id` must match `^[A-Za-z0-9_-]{16,64}$`,
     and `kind` must be in the known set. Otherwise drop it.
  2. Fetch `GET {bridge}/notifications/{event_id}` with `Authorization: Bearer <device token>`,
     with a 4 s timeout.
  3. On 200, show the title and body.
  4. On failure, timeout or no credentials, show a generic notification for the kind, for
     example "Hermes: approval needed".
  5. Use one channel per kind (approval = high importance), `notify(event_id.hashCode())`, and
     a `PendingIntent` to `hermes://inbox/{event_id}`, or to `hermes://chat/{session_id}` when
     `data.session_id` exists.
  6. Never log content, URLs or tokens.
- **`onUnregistered`:** clear the saved endpoint and tell the bridge with `DELETE`, or let N1
  drop the endpoint on its next 404/410.

## 2. Delivery while the app is killed or the phone is in doze

What wakes Hermes, from ntfy-android `up/Distributor.kt` and `up/RaiseAppToForeground.kt` on `main`, and the spec:

1. **ntfy holds the connection, not Hermes.** For any self-hosted server, ntfy keeps a
   foreground service with a WebSocket or JSON stream open ("instant delivery"). The F-Droid
   build always does this. The Play build does it for every non-ntfy.sh server, and
   UnifiedPush subscriptions are created with `instant = true`. Hermes needs no foreground
   service and no battery exemption of its own.
2. When a message arrives, ntfy checks that it holds foreground importance (it does, because
   of the foreground service). It then **binds to Hermes's exported `RaiseToForegroundService`**
   for 5 s, extended by each further message. That raises our process to foreground importance.
3. While bound, ntfy sends an **explicit broadcast** (`setPackage("io.github.walkersmv.hermes")`,
   action `org.unifiedpush.android.connector.MESSAGE`). An explicit broadcast starts a process
   that has been killed or swiped away. There's no "high priority" flag to set: the binding
   is the priority mechanism. ntfy sends **no message id**, so there's no ACK and no redelivery.
4. The connector receiver holds a 10 s wakelock and runs `onMessage` in our `PushService`.

**Can JS run first?** It could through RN `HeadlessJsTaskService`, but that would cold-start
the whole RN runtime and the expo-router entry inside a window of roughly 5–10 s. Expo has no
non-FCM headless hook. Running JS buys nothing, because the fetch is one authenticated GET.
**Decision: native fetch, no JS on the push path.** The credential problem is that JS keeps the
device token in expo-secure-store, whose on-disk format is private to that package. So the
module keeps its own Keystore-wrapped copy, set at pairing and cleared on unpair or revoke.
That's a second copy of a credential, and it needs a test that unpair clears both copies.

**Doze and Tailscale:**
- The fetch needs Tailscale up on the phone, the same limitation D5 already accepts. If it
  fails, the user gets the generic notification plus the Inbox. Nothing is lost:
  `GET /notifications` still holds every event.
- Doze affects ntfy's socket, not Hermes. ntfy's docs say instant delivery works in doze
  because of the foreground service, but the owner should still exempt **ntfy and Tailscale** from
  battery optimisation.
- While the socket is down, the ntfy server keeps messages (`cache-duration`, default 12 h).
  The app fetches them with `since=` when it reconnects. **N2:** keep the cache enabled.

**Not covered (stated honestly):**
- **Force-stop** (Settings → Force stop, and some OEM "swipe = force stop" ROMs such as Xiaomi
  or Huawei) puts the app in the stopped state. No broadcast reaches it until the user opens it.
- If the phone is offline longer than `cache-duration`, the push is lost and only the Inbox
  has it.
- None of this has been measured on the owner's phone yet. That is N3's on-device test.

## 3. ntfy Android as the distributor: the owner's phone steps

1. Install **ntfy** from F-Droid or Play. Version 1.25.2 is current (2026-07-21). F-Droid has
   no Firebase at all. Play is fine too: it never uses FCM for self-hosted servers.
2. ntfy → Settings → **Default server** → the N2 URL, e.g. `https://<box>.<tailnet>.ts.net:<N2 port>`.
   **Do this before Hermes registers.** ntfy builds the endpoint from the default server at
   registration time and otherwise falls back to `https://ntfy.sh` (public). An existing
   subscription keeps its old server, so after changing the server, re-register from Hermes
   settings (unregister, then register).
3. If N2 sets `auth-default-access: deny-all`: ntfy → Settings → Manage users → add the user
   for that server. That user needs read access on `up*`. The bridge publishes anonymously, so
   `up*` needs `write-only` for everyone (per the unifiedpush.org ntfy page). That's N2's
   decision.
4. Allow ntfy notifications, set ntfy to **Unrestricted / not optimised** for battery, and do
   the same for **Tailscale**. You may then hide ntfy's persistent "subscription service"
   notification by long-pressing it.
5. Leave ntfy → Settings → UnifiedPush **enabled** (the default). If it's disabled, ntfy
   answers `REGISTRATION_FAILED(ACTION_REQUIRED)`.
6. In Hermes: Settings → Push → choose ntfy. With one distributor installed, it's picked
   automatically. Hermes shows the endpoint origin and warns if it isn't the box.
7. Test: Hermes sends a test push through the bridge, then run the same test with the app
   swiped away and with the screen locked for at least 30 minutes.

## 4. Endpoint format (for n1)

From ntfy-android `up/BroadcastReceiver.kt` + `util/Util.kt`:

```
endpoint = "${baseUrl}/${topic}?up=1"
topic    = "up" + 12 chars from [A-Za-z0-9] (SecureRandom)      // ~71 bits of entropy
baseUrl  = ntfy's Default server setting, no trailing slash (fallback https://ntfy.sh)
example  = https://box.tailnet.ts.net:8446/upAbC123xYz789?up=1
```

Rules for n1's validator:
- **scheme+host+port must equal the configured ntfy origin exactly**
- path matches `^/up[A-Za-z0-9]{12}$`
- query is exactly `up=1`
- length ≤ 1000 (the spec maximum)
- no userinfo or fragment

The regex should accept `up[A-Za-z0-9]{8,64}` so a future ntfy change to the length doesn't
lock us out. Reject `ntfy.sh` with a clear error, because that is the step-2 mistake from §3.

Request the app will send (proposed; `platform` needs a new value in `notify.PLATFORMS`):

```json
POST /devices/push-token
{ "platform": "unifiedpush", "token": "<endpoint url>", "device_name": "...",
  "p256dh": "<endpoint.pubKeySet.pubKey, base64url>", "auth": "<endpoint.pubKeySet.auth, base64url>" }
```

Sending: `POST <endpoint>`, body = the content-free JSON `{"event_id":…,"kind":…}`.
- ntfy accepts plaintext. The connector falls back to plaintext when decryption fails and still
  calls `onMessage`, but it **logs a warning** on every push. The spec says payloads MUST be
  RFC 8291 encrypted.
- **Recommendation for N1:** store `p256dh` and `auth` now. Encrypt with RFC 8291 (aes128gcm)
  when a pinned library is available (`http_ece`/`pywebpush`, checked for age). Plaintext is an
  acceptable v1 fallback, because the payload is content-free and ntfy is reached only over
  the tailnet.
- VAPID is not required: ntfy doesn't check it, and we register with `vapid = null`.
- ntfy responses: `507` means no subscriber yet (subscriber-based rate limiting) and `410 Gone`
  (code 41002) means the topic was abandoned for 4 days. Treat `404`/`410` as "drop this
  endpoint".

## Not proven by this spike

- That the module compiles in an Expo 58 prebuild (Kotlin 2.2.0 against stdlib 2.2.10, AGP 9.2.1).
- Real latency and reliability on the owner's phone in doze, after a swipe, and with Tailscale reconnecting.
- That the raise-to-foreground binding fires on his Android version. The source requires ntfy
  to be foreground-importance; without it, the broadcast is still sent, just without the boost.
- No prototype was built. Without a device build it wouldn't change the conclusion, and an
  APK is out of scope for this lane.
