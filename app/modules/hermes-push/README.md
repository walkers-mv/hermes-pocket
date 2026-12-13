# hermes-push (local Expo module, Android)

Push over UnifiedPush with a self-hosted ntfy server (D5). No FCM, no Firebase, no
expo-notifications. Spike: `docs/SPIKE-unifiedpush.md` (branch `spike-unifiedpush` @ 48d3fe1).

## Flow

1. **Register.** The app is paired and a distributor (ntfy) is installed, so JS calls
   `register()`. The connector (`org.unifiedpush.android:connector:3.3.5`) gets an endpoint
   `<ntfy base-url>/up<12 alnum>?up=1`. `HermesPushService.onNewEndpoint` stores it and POSTs it
   natively to `POST /devices/push-token`
   (`{platform:"unifiedpush", token:<endpoint>, device_name, p256dh, auth}`). It runs natively so
   that a rotation while the app is killed still reaches the bridge.
2. **Push.** The bridge POSTs plaintext `{event_id, kind}` to the endpoint, and ntfy wakes the app
   with an explicit broadcast. `onMessage` drops anything that isn't exactly those two fields
   (`Payload.parsePing`, ≤1 KB). It then fetches `GET /notifications/{event_id}` over Tailscale
   (4 s timeout) and posts a notification on the channel for the `kind`. If the fetch fails, it
   posts a generic, content-free notification instead. The lock screen only ever shows the
   generic version. No JS runs on this path.
3. **Tap.** The notification opens `hermes://session/<id>` (if the event names a chat) or
   `hermes://inbox/<event_id>`. `src/app/+native-intent.tsx` validates both shapes.
4. **Unregister / unpair.** On `onUnregistered`, `unregister()` or unpair, the app calls
   `DELETE /devices/push-token`. On an older bridge, a 404 or 405 is logged as `unsupported`,
   and that bridge drops the endpoint when ntfy returns 404/410. Unpair also deletes this
   module's copy of the token.

## Device token on the native side (design)

The push path runs while the app is killed. Starting React Native there to read
`expo-secure-store` wouldn't fit ntfy's roughly 5 s wake window, and that package's storage
format is private. So JS hands the module **its own copy** with `setCredentials(baseUrl, token,
deviceName)` on every start and pairing change, and `unpair()` deletes it.

- Storage: AES-256-GCM under a non-exportable Android Keystore key (`hermes.push.v1`), with the
  ciphertext in app-private SharedPreferences. That is the same protection expo-secure-store
  uses. A restored backup can't be decrypted, so it reads as "not paired".
- The token goes into the module and never comes back out: there's no getter. JS only sees a
  status word and the endpoint's **origin**. The full endpoint URL is a capability and stays
  native.
- Logs: kind, HTTP status and a status word only. No event content, no URLs, no token.
- Alternative for later: a push-only bridge token scoped to `GET /notifications/*` would shrink
  the second copy's blast radius. That needs a bridge route, so it isn't done here.

## JS API (`index.ts`, wrapped by `src/lib/push.ts`)

`getDistributors()`, `getState()`, `setCredentials()`, `register()`, `unregister()`, `unpair()`,
and the event `onPushStatus`. When the module is missing (iOS, web, Jest), `HermesPush` is null
and `PushController` is a no-op whose state is `unsupported`.

## Tests

- `fixtures/payloads.json` is shared by `src/lib/__tests__/push.test.ts` (jest) and
  `android/src/test/.../PayloadTest.kt` (JVM).
- Kotlin: `cd app && npx expo prebuild -p android --no-install && git checkout package.json && cd android && ./gradlew :hermes-push:testDebugUnitTest`
  (with JAVA_HOME and ANDROID_HOME set).

## Phone setup

Install ntfy, set its **Default server** to the box's ntfy URL *before* turning push on, and
exempt ntfy and Tailscale from battery optimisation. Spike §3 has the details.
