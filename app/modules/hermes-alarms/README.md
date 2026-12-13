# hermes-alarms (local Expo module, Android)

Local reminders and alarms for wiki todos (K16/K17) on `AlarmManager`. **No network code**: once
armed, an item fires with no bridge, no Tailscale and no ntfy. No expo-notifications, no Firebase.
Contract (binding): this README plus `index.ts`; design decisions D21, D22, D24 (D24 superseded below).

## JS API (`index.ts`; safe wrapper `src/lib/alarms.ts`)

```ts
type ArmItem = { key; title; body; at /* epoch ms */; kind: 'reminder' | 'alarm' | 'digest'; pageId? };
arm(items): Promise<{ armed; exact }>   // REPLACES the whole armed set
cancelAll(); armedKeys(); canScheduleExact(); openExactAlarmSettings();
```

`src/lib/alarms.ts` exports `alarms` (validates items, then calls native; a no-op with
`supported: false` on iOS, web and Jest), `isArmItem`, `ALARM_CAP` and `makeAlarms(native)` for tests.
`arm()` rejects with `ERR_INVALID_ITEM` if any item is malformed (key `[A-Za-z0-9_.:-]{1,128}`,
finite `at ≥ 0`, known kind). Titles are cut at 200 chars, bodies at 1000. A `pageId` that isn't
`p[gh]_…` is dropped, so the tap opens the wiki root.

## Rules (all in `Plan.kt`, JVM-tested)

| Kind | Exact allowed | Exact off (`canScheduleExact()` = false) |
| --- | --- | --- |
| reminder | `setExactAndAllowWhileIdle` | `setAndAllowWhileIdle` |
| alarm | `setAlarmClock` (status-bar alarm icon; tap → page) | `setAndAllowWhileIdle` |
| digest | `setAndAllowWhileIdle` (always: quiet, a few minutes late is fine, no exact budget) | same |

- **arm()** keeps the input's future items, last duplicate key wins, nearest **200** first. Past
  input items aren't armed (the reconcile sends `from=<yesterday>`). Old items not in the new set
  are cancelled.
- **Persisted set**: `noBackupFilesDir/hermes-alarms/armed.json` (app-private, excluded from
  backup so a restored phone can't ring stale alarms), text included, temp-file + rename. A
  fired item leaves the set. So anything still in the set and past due was **not delivered**.
- **Re-arm with no network** on `BOOT_COMPLETED`, `MY_PACKAGE_REPLACED`, `TIME_SET`,
  `TIMEZONE_CHANGED`, `SCHEDULE_EXACT_ALARM_PERMISSION_STATE_CHANGED`, **and at app start**
  (module `OnCreate`). App start matters because revoking exact access makes Android cancel our
  exact alarms *without* a broadcast (the grant is the only one that's broadcast).
- **Missed rule**: a past-due item still in the set whose PendingIntent is gone (reboot, update,
  force-stop) → if < 24 h late, it goes into **one quiet "missed" notification** (no alarm sound),
  else it's dropped. If its PendingIntent still exists the alarm is only deferred (Doze/inexact),
  so it stays armed and fires normally. In `arm()` an old past-due item is only reported missed
  if the new input still contains its key (a key that vanished was ticked or deleted). A fired
  item more than 24 h late is dropped instead of shown.
- **Floating wall clock**: the set remembers the zone it was armed in. On a zone change each `at`
  is moved so its local time is unchanged (09:00 London → 09:00 New York), matching the plan's
  "times are floating" rule even before the next reconcile.

## Notifications

- Channels `hermes.reminders` "Reminders" (default importance; reminders, digest, missed) and
  `hermes.alarms` "Alarms" (high importance, default alarm sound with `USAGE_ALARM` audio
  attributes, vibration). Every notification is `VISIBILITY_PRIVATE` with a content-free public
  version ("Hermes reminder" / "Hermes alarm"), as push does, so the lock screen never shows todo
  text (APP-07; replaces D24's `VISIBILITY_PUBLIC`). Channels already created by an older build
  keep their channel-level `VISIBILITY_PUBLIC` (apps can't change it); whether Android then still
  redacts is not verified on a device. Clearing app data recreates the channels.
- An alarm is `CATEGORY_ALARM`, `FLAG_INSISTENT` (it keeps sounding until tapped or dismissed).
  **No full-screen intent** (D21). The digest and the missed notice are silent.
- Tap → `hermes://wiki/{pageId}` (or `hermes://wiki`), handled by `src/app/+native-intent.tsx`.
- Notifications are tagged `hermes-alarms:<key>` so ids can't clash with hermes-push.
- Logs: counts, kinds and methods only. Never keys, titles or bodies.

## Manifest delta (D21)

`SCHEDULE_EXACT_ALARM`, `RECEIVE_BOOT_COMPLETED`, `AlarmReceiver` (not exported) and
`RearmReceiver` (exported, as system broadcasts need; every action it listens for is protected,
and it ignores any other). Not `USE_EXACT_ALARM`, not `USE_FULL_SCREEN_INTENT`.
`POST_NOTIFICATIONS` is already declared by hermes-push.

## Alarm check (Settings → Alarms → Alarm check)

`src/app/settings/alarm-check.tsx` → `src/components/AlarmCheck.tsx`. Arms `check_reminder` (+2 min)
and `check_alarm` (+3 min); each body says when it was due, so lateness is visible. Shows
`canScheduleExact`, the armed keys, the "Alarms may be late" banner when exact is off, and a button
to `openExactAlarmSettings`. **Arming the test replaces the armed set** until the next reconcile.

Phone test (Android 17), results to record before the module is finalised:
1. Exact on: arm, lock, leave the phone ≥ 10 min (Doze). Note the arrival times.
2. Arm, reboot within 2 min, unlock: expect both to fire on time (re-armed on boot).
   Arm, power off past 3 min, power on: expect one quiet "Missed 2 reminders".
3. Open settings, turn exact **off**, come back: "not allowed" + banner; arm: armed inexact.
   Turn it back **on**: re-armed exact (permission broadcast).
4. Set the zone/clock manually once: items re-armed (floating wall clock).

## Tests

- Kotlin (`android/src/test/.../PlanTest.kt`, 18 tests: methods, validation, cap, missed rule,
  deferred vs lost, arm-time missed, zone shift incl. DST, codec, store). Prebuild into a **temp
  copy** (never the worktree), then:
  `JAVA_HOME=~/toolchains/jdk17 ANDROID_HOME=~/toolchains/android-sdk ./gradlew :hermes-alarms:testDebugUnitTest`
  and stop the Gradle and Kotlin daemons afterwards.
- Jest: `src/lib/__tests__/alarms.test.ts`, `src/components/__tests__/alarm-check-screen.test.tsx`.

## Unproven (needs the phone)

Real Doze delays, `setAlarmClock` through Doze on Android 17, boot/update re-arm, whether the
revoke really cancels our alarms with no broadcast (then app start re-arms inexact), and whether
`FLAG_INSISTENT` is too loud or not loud enough without a full-screen intent.
