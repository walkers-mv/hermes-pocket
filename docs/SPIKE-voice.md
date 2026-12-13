# SPIKE: on-device voice for Wave 3c (and the 3d default assistant)

Lane v-spike, 28 Nov 2026. Research only: no app/ or bridge/ changes.
Inputs: D13 (approvals read aloud, answered by tap only), D14 (RECORD_AUDIO, requested on
first voice use only), D15 (default assistant in 3d, after 3c). Target: Expo SDK 58.1 /
RN 0.88.1, Android, the owner's phone SM-S936U (Galaxy S25+, US).

**Status words.** *Verified* = I read it in the published package source, AOSP source, or the
Android reference docs (cited). *Unverified* = inference, or behaviour that depends on
Samsung/Google service code I can't read. Nothing here was run on a device. The
diagnostics screen (section 6) is there to turn the main unknowns into facts.

## TL;DR

- **Library: `expo-speech-recognition` 58.0.1** (jamsch, MIT, published 2026-10-29, so 30
  days old; its `latest` tag targets SDK 58). Pin it exactly. Every call goes through one
  wrapper, `src/voice/stt.ts`, which always passes `requiresOnDeviceRecognition: true` and
  never passes `androidRecognitionServicePackage`, `audioSource` or `recordingOptions`.
- **Fail closed takes four checks, because no single API covers it.** AOSP
  `isOnDeviceRecognitionAvailable()` only checks that an OEM config string is non-empty. It
  does not check that the service is installed or that a language model exists. "Ready"
  means all of: API ≥ 33, `supportsOnDeviceRecognition()`, `getSupportedLocales()` returning
  the locale in `installedLocales`, and no `language-not-supported` error at start. Below
  API 33 the library quietly downgrades to `EXTRA_PREFER_OFFLINE`, a hint that "may have no
  effect", so the wrapper must refuse there.
- **Biggest unknown: does One UI ship an on-device recognizer, and does it have an en-US
  model installed?** Samsung may not ship Google's Android System Intelligence. The 1.8.0
  diagnostics screen answers this without recording anything.
- **Barge-in: ship tap-to-interrupt with a half-duplex loop.** Mic is closed while TTS
  plays and reopens on `onDone`. Speaking over TTS on the loudspeaker will hear the TTS:
  the capture path uses `VOICE_RECOGNITION`, which has no echo cancellation. Voice barge-in
  becomes a later, opt-in experiment (headset-only, or a custom AEC capture module).
- **Manifest: RECORD_AUDIO only.** The plugin also adds a `<queries>` block. It is not a
  permission, and the on-device path doesn't need it: AOSP binds the on-device recognizer
  in system_server. Keep it only if we want the diagnostics service list.
- **Default assistant (3d):** the cheap route is one exported `ACTION_ASSIST` activity,
  which qualifies for the role (AOSP verified). A full `VoiceInteractionService` also needs
  a session service and a `RecognitionService`. The role is `requestable="false"`, so the
  user must pick Hermes in Settings. No `showWhenLocked`.

---

## 1. Library options (on-device-only STT, Expo SDK 58 / RN 0.88, Android)

Publish dates come from `npm view <pkg> time` on 2026-11-28. The "≥ 2 weeks old" rule
holds for every version listed.

| Package | Version / published | On-device control | Verdict |
| --- | --- | --- | --- |
| **expo-speech-recognition** (github.com/jamsch/expo-speech-recognition) | **58.0.1, 2026-10-29** (58.0.0 2026-10-16, "feat: upgrade to sdk-58" commit fbefdcb). MIT, ~700 stars, not archived, single maintainer. | `requiresOnDeviceRecognition`, `supportsOnDeviceRecognition()`, `getSupportedLocales()` (on-device installed list), `androidTriggerOfflineModelDownload()` | **Use.** Expo module with a config plugin; works with our CNG/EAS build (no `app/android` checked in). |
| @react-native-voice/voice | 3.2.4, **2022-05-11** | None. No `createOnDeviceSpeechRecognizer` or `PREFER_OFFLINE` anywhere in `android/` (grepped the 3.2.4 tarball) | Reject. Unmaintained and can't fail closed. |
| whisper.rn (mybigday) | 0.7.4, 2026-08-27. MIT | Bundled whisper.cpp, so on-device by construction and independent of the OEM | Fallback only, if Samsung has no on-device recognizer. Cost: model download (tens of MB or more), CPU/battery, no system partials. **Unverified** on SDK 58 / RN 0.88. |
| react-native-vosk | 2.2.0, 2026-11-09. MIT | Kaldi/Vosk offline models | Second fallback. Lower accuracy. **Unverified** on SDK 58. |
| Own local Expo module (like `app/modules/hermes-push`) | n/a | Full control: API 31+, `pendingOnDeviceLanguages`, AEC capture | Not for 3c. Possible later for AEC barge-in, and needed anyway for 3d. |
| expo-speech (TTS, already in) | 58.0.4, 2026-11-11 | n/a | Keep for read-aloud. |

What I verified in `expo-speech-recognition@58.0.1` (npm tarball, gitHead b563834):

- `android/.../ExpoSpeechService.kt` `createSpeechRecognizer()` uses
  `SpeechRecognizer.createOnDeviceSpeechRecognizer(ctx)` **only when
  `SDK_INT >= TIRAMISU (33)` and `requiresOnDeviceRecognition == true`**. Otherwise it falls
  to `createSpeechRecognizer(ctx[, component])`, which is the default and possibly
  network-backed service.
- `createSpeechIntent()` adds `EXTRA_PREFER_OFFLINE=true` when `requiresOnDeviceRecognition`
  is set.
- `getSupportedLocales()` (API 33+): when no package is given, it returns empty lists if
  `isOnDeviceRecognitionAvailable()` is false. Otherwise it calls
  `createOnDeviceSpeechRecognizer().checkRecognitionSupport()` and returns
  `installedLocales = installedOnDeviceLanguages` and
  `locales = supportedOnDevice ∪ installed ∪ online`. **Use `installedLocales` only.** The
  library does not expose `pendingOnDeviceLanguages`.
- Error mapping: `ERROR_LANGUAGE_UNAVAILABLE` (13) and `ERROR_LANGUAGE_NOT_SUPPORTED` (12)
  map to `"language-not-supported"`. `ERROR_NETWORK`, `ERROR_SERVER` and
  `ERROR_SERVER_DISCONNECTED` map to `"network"`.
- Audio: with `continuous: true` (API 33+) the library opens its own `AudioRecord`
  (`MediaRecorder.AudioSource.VOICE_RECOGNITION`, 16 kHz) and pipes it to the recognizer
  through `EXTRA_AUDIO_SOURCE`. Audio is written to disk only when
  `recordingOptions.persist == true`. Side effect: each such session creates an **empty**
  `cacheDir/temp_<uuid>.pcm`, which is deleted only on the persist path. Harmless, but it
  leaks empty files; note it for 3c. Without `continuous`, the system recognizer owns the
  mic and plays its start/stop beeps.
- The Android module manifest is empty. `app.plugin.js` adds `RECORD_AUDIO` (via
  `AndroidConfig.Permissions.withPermissions`) and a `<queries>` entry (package
  `com.google.android.googlequicksearchbox` plus intent `android.speech.RecognitionService`).
  The `androidSpeechServicePackages: []` option can't remove it: an empty list falls back to
  the default.
- The Android module contains no networking code (grep for `http`, `URL(`, `OkHttp` and
  `Socket` found nothing). Any network use would come from the system recognition service,
  not the library.

Known open bugs that matter here:
- **#158** (2026-07, Pixel 6a, Android 16) and **#165** (2026-08, Pixel 8, Android 16):
  with `continuous: true` and on-device recognition, calling `stop()` right after speech
  gives `ERROR_CLIENT` (5) instead of a final result, and the last utterance is lost. Still
  open. The maintainer acknowledged #158, and no fix appears in the commits up to 58.0.1.
  **3c mitigation:** for push-to-talk use `continuous: false` and let end-of-speech finish
  the result. If `client` arrives after partials, commit the last partial and mark it
  "(partial)".
- #131: a `network` error on long input (network path). Not ours if we stay on-device.

Sources:
- npm `expo-speech-recognition` (dist-tags `latest: 58.0.1`, `sdk-56: 56.0.4`).
- https://github.com/jamsch/expo-speech-recognition: README sections
  "getSupportedLocales()", "androidTriggerOfflineModelDownload()", "Muting the beep sound
  on Android", and the feature table ("On-Device Recognition: Android 13+ ✅, requires
  language model download on Android"); issues #158 and #165.
- https://developer.android.com/reference/android/speech/SpeechRecognizer:
  `createOnDeviceSpeechRecognizer` was added in API 31, "returns a new on-device
  SpeechRecognizer", and throws `UnsupportedOperationException` iff
  `isOnDeviceRecognitionAvailable` is false. The class docs warn "The implementation of
  this API is likely to stream audio to remote servers" for the default recognizer.

## 2. Detecting the on-device model and failing closed

Platform facts (verified):
- AOSP `SpeechRecognizer.isOnDeviceRecognitionAvailable()` returns
  `ComponentName.unflattenFromString(getString(R.string.config_defaultOnDeviceSpeechRecognitionService)) != null`.
  **It is a config check only. It does not check that the package is installed or that a
  model is present.** (android.googlesource.com, `frameworks/base/core/java/android/speech/SpeechRecognizer.java`, main.)
- `RecognitionSupport` (API 33): `getInstalledOnDeviceLanguages()` returns languages that are
  "ready for use on this device". `getPendingOnDeviceLanguages()` returns languages
  "scheduled for download". `getSupportedOnDeviceLanguages()` returns languages that are
  "supported but need to be downloaded". `getOnlineLanguages()` returns languages handled by
  a remote implementation, and recognizers created via `createOnDeviceSpeechRecognizer` "are
  expected to return an empty list".
- `RecognizerIntent.EXTRA_PREFER_OFFLINE` indicates "whether to only use an offline speech
  recognition engine … Depending on the recognizer implementation, these values may have
  no effect". **That is not a guarantee.**
- `ERROR_LANGUAGE_UNAVAILABLE` (13) means "supported, but not available currently (e.g. not
  downloaded yet)". `ERROR_LANGUAGE_NOT_SUPPORTED` (12) means "not available to be used
  with the current recognizer".
- `createOnDeviceSpeechRecognizer` asks system_server (`SPEECH_RECOGNITION_SERVICE`,
  `createSession(componentName=null, onDevice=true)`) to bind the OEM's configured
  on-device service (`SpeechRecognizerImpl.connectToSystemService`). The app never chooses
  the component.

**Fail-closed contract for `src/voice/stt.ts` (3c):**

1. `Platform.OS === 'android' && Platform.Version >= 33`, else `unsupported_os`. This matches
   the library's on-device branch. On API 31–32 the library would use the default
   recognizer with a hint.
2. `supportsOnDeviceRecognition() === true`, else `no_on_device_service`.
3. `getSupportedLocales({})` (no package) and normalized `installedLocales` (`en_US` →
   `en-US`, case-insensitive) includes the target locale. Otherwise `model_missing`, or
   `query_failed:<code>` if the promise rejects.
4. `start({ lang, requiresOnDeviceRecognition: true, interimResults: true, continuous: false, maxAlternatives: 1 })`.
   The wrapper never sets `androidRecognitionServicePackage`, `audioSource`,
   `recordingOptions` or `androidIntentOptions`.
5. At runtime, `language-not-supported` sets `model_missing`. `network` from an on-device
   session is unexpected, so treat it as a hard stop: show "voice unavailable" and don't
   retry.
6. **There is no fallback code path.** No branch anywhere calls the library without
   `requiresOnDeviceRecognition: true`. Enforce it with ESLint `no-restricted-imports` so
   that only `src/voice/stt.ts` may import `expo-speech-recognition`, and with a jest test
   that asserts the exact `start()` options and that `start` is never called when
   steps 1–3 fail.
7. Model download: `androidTriggerOfflineModelDownload({ locale })` downloads a language
   pack. That is network traffic, but no audio. Only an explicit user tap triggers it.
   On API 34+ it resolves `download_success`, `opened_dialog` or a scheduled status. Then
   re-run step 3.

**Unverified:**
- That Samsung's configured on-device service really keeps audio local. AOSP calls it
  "on-device" and expects no online languages, but the vendor implementation is a black box.
  3c acceptance test: push-to-talk works with airplane mode on.
- Which package backs `config_defaultOnDeviceSpeechRecognitionService` on One UI 8 /
  Android 16. A custom module could read it via
  `Resources.getSystem().getIdentifier("config_defaultOnDeviceSpeechRecognitionService","string","android")`.
  That is an internal resource, so it's optional and not in the 1.8.0 spec.
- Whether `checkRecognitionSupport` needs `RECORD_AUDIO` to answer. The class docs say the
  app "must have RECORD_AUDIO permission to use this class". If it does, the diagnostics
  screen will show `query_failed:error_9`, and that is a fact worth knowing.

## 3. Barge-in with expo-speech TTS

Facts:
- `expo-speech@58.0.4` Android (`SpeechModule.kt`) wraps `TextToSpeech` without custom
  `AudioAttributes` or audio-focus handling (grep found none). It exposes `speak`, `stop`,
  `isSpeakingAsync` and the `onStart`, `onDone`, `onStopped`, `onError` and `onBoundary`
  callbacks (events at lines 162–183).
- Android lets an app capture and play audio at the same time. Nothing stops the
  recognizer while TTS plays.
- The library's continuous capture uses `AudioSource.VOICE_RECOGNITION` ("tuned for voice
  recognition"). Echo cancellation is tied to `VOICE_COMMUNICATION` ("will take advantage
  of echo cancellation … if available"). `AcousticEchoCanceler` must be attached to a
  specific `AudioRecord` session, and "on some devices" is inserted by default per source.
  (developer.android.com `MediaRecorder.AudioSource`, `audiofx.AcousticEchoCanceler`.)

Consequence (**unverified on the device, but expected**): listening during loudspeaker TTS
will transcribe Hermes' own voice. That gives false barge-ins and a polluted transcript.
Samsung may apply its own processing, but we can't count on it.

| Option | How | Cost | Verdict |
| --- | --- | --- | --- |
| A. Tap to interrupt | Big Stop/Talk target during TTS. Tap calls `Speech.stop()`, then `stt.start()` | S | **Ship in 3c** |
| B. Half-duplex loop | Mic closed while speaking. `onDone`/`onStopped` reopens it after ~300 ms | S | **Ship in 3c** (the hands-free loop) |
| C. Voice barge-in only on headset/BT output | No acoustic echo path. Needs output-route detection (no lib in the app today) | M | Later, opt-in. **Unverified** |
| D. Full-duplex with AEC | Own module: `AudioRecord(VOICE_COMMUNICATION)` + `AcousticEchoCanceler`, piped through `EXTRA_AUDIO_SOURCE` (API 33+), TTS routed as voice-communication audio | L–XL | Research later. **Unverified** that Samsung's AEC references TTS output |
| E. Self-echo text filter | Drop results that are a substring of the utterance being spoken | S | Stopgap with C/D only. Brittle |

D13 rules for the loop: when an approval is pending, TTS reads it aloud (tool name and
preview only, the same text the card shows) and **the recognizer is stopped**. The loop
doesn't restart until the card is answered by tap. Transcripts are never routed to
`/approval`, and spoken "approve" is just text. Test: a mocked loop with a pending approval
never calls `stt.start()` and never calls the approval API from a transcript.

## 4. Permission flow and manifest impact

Manifest (CNG, from the config plugin):
- **Adds `android.permission.RECORD_AUDIO`.** That is the only permission
  (`app.plugin.js`). The module's own `AndroidManifest.xml` is empty, so it adds no
  services and no foreground-service permissions.
- **Also adds `<queries>`** (package `com.google.android.googlequicksearchbox` + intent
  `android.speech.RecognitionService`). This is package visibility, not a permission, and
  Play's permission list is unaffected. The on-device path doesn't need it: system_server
  binds the service (section 2). It only makes `getSpeechRecognitionServices()` and the
  custom-package path see other recognizers. **Recommendation:** keep it for 1.8.0 so the
  diagnostics screen can list services. If "no other additions" is strict, add a 10-line
  `plugins/withoutSpeechQueries.js` that deletes that entry, and check it with
  `npx expo config --type introspect`. The ordering of our plugin against the library's is
  **unverified**, so check the introspected manifest.
- Keep `blockedPermissions` as is. Add a CI or `expo config` check that the final
  permission set equals today's set plus `RECORD_AUDIO`. In particular, no
  `FOREGROUND_SERVICE_MICROPHONE`.
- `expo-image-picker` keeps `microphonePermission: false`.

**V0 as built (lane v0-diag, 28 Nov 2026), corrections to the above:**
- `expo-image-picker`'s `microphonePermission: false` **blocks** RECORD_AUDIO: it emits
  `<uses-permission RECORD_AUDIO tools:node="remove"/>`, and the library's
  `withPermissions` then skips the existing entry. That would strip voice's permission
  from the APK. V0 drops the flag. image-picker's Android code never references
  RECORD_AUDIO (grepped), so it still never asks for it.
- `<queries>` is stripped by `app/plugins/withoutSpeechQueries.js`. Ordering is now
  verified: it must be listed **before** `expo-speech-recognition` in `app.json`
  (manifest mods run last-registered-first). A jest test pins that order.
- Prebuild manifest diff vs 1.7.0 + W3b (temp copy): exactly one line,
  `RECORD_AUDIO tools:node="remove"` → `RECORD_AUDIO`. No other file under `android/`
  differs. The library's module manifest is empty.
- Verdict names follow the V0 brief: `READY | NO_ON_DEVICE_SERVICE | MODEL_NOT_INSTALLED |
  ANDROID_TOO_OLD | UNKNOWN` (a failed/timed-out locale query is `UNKNOWN` with reason
  `query_failed:<code>`). Settings label: "Voice check". The model-download button is
  not in V0.

Runtime flow (D14):
1. On app start and screen mount: **no prompt**. Call `getMicrophonePermissionsAsync()`
   only to render state.
2. The first mic tap calls `requestMicrophonePermissionsAsync()` (Android: RECORD_AUDIO
   only, through Expo's permissions manager, verified in the module). Use this, not
   `requestPermissionsAsync`: on Android they are identical, but the name states intent.
3. If denied: show an inline message. If `canAskAgain === false`, offer "Open settings"
   (`Linking.openSettings()`).
4. Android 14+ restricts mic capture to the foreground unless a `microphone`-type
   foreground service runs. 3c scope: **voice mode stops when the app backgrounds or the
   screen locks.** Don't add a foreground service (that's a new permission and outside D14).
   Hold `expo-keep-awake` (already a dependency) during voice mode.

## 5. Default assistant (3d, D15)

Verified in AOSP (`packages/modules/Permission`):
- `roles.xml` `android.app.role.ASSISTANT`: `requestable="false"`, `exclusive="true"`,
  `showNone="true"`. **The app can't prompt for it.** The user picks it in Settings →
  Apps → Default apps → Digital assistant app. We can link there with
  `Settings.ACTION_VOICE_INPUT_SETTINGS` or `ACTION_MANAGE_DEFAULT_APPS_SETTINGS`, and check
  `RoleManager.isRoleHeld(ROLE_ASSISTANT)`.
- `AssistantRoleBehavior.getQualifyingPackagesInternal`: a package qualifies if **either**
  (a) it has a `VoiceInteractionService` that passes `isAssistantVoiceInteractionService`
  (requires `sessionService`, `recognitionService` and `supportsAssist=true` in its
  `android.voice_interaction` meta-data), **or** (b) it has an **exported activity with an
  `android.intent.action.ASSIST` intent filter** (MATCH_DEFAULT_ONLY, so it needs the
  `DEFAULT` category).
- `VoiceInteractionServiceInfo`: the service must require
  `android.permission.BIND_VOICE_INTERACTION`, have `android.voice_interaction` meta-data
  with a `<voice-interaction-service>` root, and set both `sessionService` and
  `recognitionService`. Otherwise it fails with "No sessionService specified" or
  "No recognitionService specified".
- The role's `<permissions>` list (sms set, READ_CALL_LOG, …, SYSTEM_ALERT_WINDOW app-op)
  is granted to the holder. **Unverified, my understanding of role grants:** they apply only
  to permissions the app declares, and we declare none of them. SYSTEM_ALERT_WINDOW is
  already in `blockedPermissions`.
- VoiceInteractionService docs: the selected service "is kept always running by the
  system … should be kept as lightweight as possible", with UI in the session service "in a
  separate process".

Two routes:

| | (a) ASSIST activity (recommended first) | (b) Full VoiceInteractionService |
| --- | --- | --- |
| Native code | One trampoline `Activity` (exported, `ASSIST`+`DEFAULT`) that starts `MainActivity` with `hermes://voice` | `VoiceInteractionService` + `VoiceInteractionSessionService` + `VoiceInteractionSession` (`onShow` → `startAssistantActivity`) + a `RecognitionService` + `res/xml/voice_interaction_service.xml` |
| Packaging | Local Expo module (`app/modules/hermes-assist`, same pattern as `hermes-push`) with its own `AndroidManifest.xml` and `res/` merged by Gradle. No config plugin needed (**unverified** that Expo autolinking merges module res/manifest as with any Android library; it should) | Same, but bigger. The service runs all the time |
| Gets | Long-press home / assist gesture opens Hermes voice | Also hotword (we won't), assist context/screenshot, overlay session UI |
| Risks | Exported activity: any app can launch it, so on launch it opens voice mode with the **mic off until tapped** (or accept auto-listen, the owner's call). Samsung's side-key "press and hold" may stay on Bixby unless set to "Digital assistant" (**unverified** on One UI 8) | Always-on process (battery/RAM). Our `RecognitionService` is exported to the system and other apps can bind it, so it must refuse or delegate on-device only. RN can't render inside a session window, so the session just launches the activity. Much more native code to keep across SDK bumps |

Both routes: **no `showWhenLocked`/`turnScreenOn`.** If invoked while locked, call
`requestDismissKeyguard`. Otherwise anyone holding the locked phone can talk to Hermes with
The owner's device token. No new permissions.

## 6. Diagnostics screen spec (1.8.0)

Purpose: report on-device STT availability on SM-S936U **without recording, without
prompting for the mic, and without sending anything anywhere**, so 3c starts from facts.

- Dependency: add `expo-speech-recognition@58.0.1` (exact) and its plugin to `app.json`.
  This puts RECORD_AUDIO in the 1.8.0 manifest, declared but never requested by this screen
  (consistent with D14). It exercises the exact code path 3c will use. (Alternative: a
  tiny local module calling the same two platform APIs, with no manifest change. Rejected
  because it tests code 3c won't ship.)
- Route: `src/app/settings/voice-diagnostics.tsx`, linked from Settings as "Voice
  diagnostics". No tab, no badge.
- On mount (and on "Re-check"), call only these functions. None records or prompts:
  | Row | Call | Shows |
  | --- | --- | --- |
  | Device | `Platform.constants.Manufacturer/Model/Release`, `Platform.Version` | e.g. samsung SM-S936U, Android 16, API 36 |
  | Mic permission | `getMicrophonePermissionsAsync()` | granted / denied / undetermined (no prompt) |
  | On-device service configured | `supportsOnDeviceRecognition()` | yes/no + note "config only" |
  | Any recognizer | `isRecognitionAvailable()` | yes/no |
  | Default recognizer | `getDefaultRecognitionService().packageName` | package or "none" |
  | Current assistant (3d) | `getAssistantService().packageName` | package or "none" |
  | Recognition services | `getSpeechRecognitionServices()` | package list (depends on `<queries>`) |
  | On-device languages | `getSupportedLocales({})` | installed list; counts of supported / online; target locale (from `Intl.DateTimeFormat().resolvedOptions().locale`, default `en-US`) installed yes/no; or `query_failed:<code>` |
- Verdict line, computed by a pure function `voiceVerdict(facts)` in `src/voice/diagnostics.ts`:
  `READY` | `MODEL_MISSING` | `NO_ON_DEVICE_SERVICE` | `UNSUPPORTED_OS` | `QUERY_FAILED(code)`.
  It reuses the same steps 1–3 as the 3c fail-closed gate, so the gate and the screen
  can't disagree.
- Actions: **Copy report** (`expo-clipboard`, JSON of the rows; contains no tokens and no
  speech) and **Re-check**. A "Download <locale> model" button
  (`androidTriggerOfflineModelDownload`) only when the verdict is `MODEL_MISSING`, behind a
  confirm ("downloads a language pack from your phone's speech provider; no audio is
  sent").
- Must not: call `start()`, request any permission, log results (no `console.log` and no
  bridge calls), or persist anything.
- Tests (jest, module mocked): one per verdict; `start` and `request*PermissionsAsync`
  never called; locale normalization (`en_US`, `en-us`); a rejected `getSupportedLocales`
  gives `QUERY_FAILED`.
- What the owner does: install 1.8.0, open Settings → Voice diagnostics, tap Copy report, and
  paste it to t4. If it says `MODEL_MISSING`: tap Download, then Re-check, and paste again.
  If it says `QUERY_FAILED:error_9`, then checking needs the mic permission. That's a 3c
  input, so don't grant it just for this.

## 7. Recommendation and 3c work packages

**Recommendation:** go with `expo-speech-recognition` 58.0.1, pinned, on-device only behind
the four-step gate. Interrupt by tap, run a half-duplex hands-free loop, and keep approvals
tap-only. Ship the diagnostics screen in 1.8.0 first. If it reports
`NO_ON_DEVICE_SERVICE` on SM-S936U, stop and choose between installing/enabling Google's
on-device speech service on the phone (the owner), or whisper.rn (adds a model download and
battery cost; needs its own spike). For 3d, start with the ASSIST-activity route.

| WP | Scope | Size | Depends |
| --- | --- | --- | --- |
| **V0** (1.8.0) | Add dependency + plugin; `src/voice/diagnostics.ts` (`voiceVerdict`, locale normalize); `settings/voice-diagnostics.tsx`; tests; manifest check (permissions = today + RECORD_AUDIO) | S | — |
| **V1** gate + wrapper | `src/voice/stt.ts`: the four-step gate, fixed `start()` options, error to state mapping, ESLint import restriction, option-assertion tests, the #158/#165 partial-commit fallback | S–M | V0 facts |
| **V2** push-to-talk | Composer mic button: D14 first-use permission flow, hold or tap to talk, interim text into the composer, never auto-send; failure states (model missing → link to diagnostics) | M | V1 |
| **V3** voice mode | Full-screen hands-free loop: listen → send → stream → `Speech.speak` reply (chunked to `maxSpeechInputLength`) → `onDone` → listen. Tap to interrupt. Stops on background/lock. Keep-awake | M–L | V2 |
| **V4** approvals in voice | Read the approval card aloud (tool + preview), suspend the recognizer, tap-only answer (D13), resume after. Tests: no `stt.start()` while pending, no approval from a transcript | S | V3 |
| **V5** acceptance on device | Airplane-mode push-to-talk test; no audio files in app storage after a session (check `cacheDir` for non-empty `temp_*.pcm`); echo check with TTS on loudspeaker (expect false triggers, confirming option A/B) | S | V3 |
| later | Voice barge-in (option C or D), own AEC module | L | after 3c |
| 3d | `hermes-assist` local module (ASSIST trampoline), role status + "set as assistant" settings link, no lock-screen | M | 3c shipped |

Unproven, in one place: on-device service presence and model state on SM-S936U; whether
`checkRecognitionSupport` needs RECORD_AUDIO; that Samsung's on-device recognizer really
keeps audio local; echo behaviour on One UI; plugin ordering for stripping `<queries>`;
Samsung side-key routing to a third-party assistant; whisper.rn/vosk on SDK 58.
