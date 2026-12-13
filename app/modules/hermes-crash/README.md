# hermes-crash (A1)

Local Expo module: the app reports its own crashes.

- **Native** (`HermesCrashPackage` → `CrashHandler`): installed from `Application.onCreate`
  through an Expo `ApplicationLifecycleListener`, so it is in place before React Native,
  push or any executor thread starts. A `Thread.setDefaultUncaughtExceptionHandler` that
  writes ONE file per crash to `noBackupFilesDir/crash-reports/` and then always calls the
  previous handler (Android still kills the process and still logs to `logcat -b crash`).
  Covers background threads (the 1.4.0–1.11.0 push crash was on `pool-6-thread-1`).
- **JS** (`src/lib/crash/handler.ts`): an `ErrorUtils` global handler for *fatal* JS errors
  writes the same format with `kind: "js"` via the synchronous `writeJsReport`, then chains
  to the default handler. The native handler skips the `JavascriptException` echo of it.
- **Upload** (`src/lib/crash/upload.ts`, run by `CrashReportHost` on start and on
  foreground): `POST /diagnostics/crash`, delete on 2xx (and on a permanent 400/413);
  keep at most 20, drop ones older than 14 days.

Why its own module and not part of hermes-push: the handler must be installed at process
start for every launch, whether or not push is set up, and has no shared code with push.
It declares no permissions and no components.

## A report (one JSON file, `crash-<ms>-<id>.json`)

`{v, id, kind: native|js, occurred_at (epoch s), app_version, version_code, thread,
exception (class name), message (scrubbed, ≤ 500 chars), stack (frames only, ≤ 8 KB)}`.
Causes contribute their class name only, never their message. Never message text, note
text, tokens or URLs with tokens: `Scrub.kt` / `scrub.ts` / the bridge's `crash.py` share
`fixtures/scrub.json` (query strings, bearer tokens, `/a|c|u/<token>` signed paths,
`token=`-style pairs, long mixed alphanumerics). ICU-safe: no literal braces.

## Tests

- jest: `src/lib/crash/__tests__/`.
- Kotlin (JVM): `cd app && npx expo prebuild -p android --no-install && git checkout package.json && cd android && ./gradlew :hermes-crash:testDebugUnitTest`
  (JDK: `JAVA_HOME=~/toolchains/jdk17 ANDROID_HOME=~/toolchains/android-sdk`; then `./gradlew --stop`).
