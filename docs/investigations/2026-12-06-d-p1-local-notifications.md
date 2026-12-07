# D-P1: strictly local notifications — dependency findings and removal mechanism

**Status:**
- Findings: complete, from source reading only.
- Removal: **not implemented**. It is the separately scoped milestone **G25-M1**, as the owner
  directed.
- No Gradle run, no APK, no dependency changed.

**Owner decision (2026-12-06, resolved):** local notifications only.

- LODNARB has, and must never have, a mechanism through which the developer can push a
  notification to users. That rules out push tokens, Firebase, Expo or other push delivery,
  developer announcements, silent pushes, payloads sent to external providers, and automatic
  diagnostic, crash or error reporting.
- User-authorized integrations (for example a remote MCP server) may return information.
  LODNARB evaluates it under the profile and permission policies, then builds and delivers any
  notification locally. An external service gets no notification authority.
- The guarantee holds in every profile and preset. It is architecture, not a setting.

## 1. What LODNARB actually uses

| Function | Implementation | Depends on Firebase? |
|---|---|---|
| Reminders | `lib/native/reminders.ts`: `expo-notifications` `scheduleNotificationAsync` with a DATE trigger, the `reminders` channel, `setNotificationHandler`, permission get/request | **No** (local scheduling through AlarmManager inside expo-notifications) |
| Reminder reboot recovery | expo-notifications' `NotificationsService` receiver (`BOOT_COMPLETED`, `REBOOT`, `QUICKBOOT_POWERON`, `MY_PACKAGE_REPLACED`) re-arms stored triggers | No |
| Alarms and timers | `native/.../SystemActionsModule.kt`: `AlarmClock.ACTION_SET_ALARM` / `ACTION_SET_TIMER` intents to the clock app | No (no expo-notifications involvement) |
| Foreground-service notification | `native/.../LodnarbService.kt`: its own `NotificationChannel` and `startForeground` | No |
| Push tokens, topics, remote messages | **unused**: nothing in `lib/`, `app/` or `components/` calls `getExpoPushTokenAsync`, `getDevicePushTokenAsync` or the topic APIs | — |

## 2. Where the push stack comes from

- **`expo-notifications` 58.1.10** (`node_modules/expo-notifications/android/build.gradle:43`)
  declares `implementation 'com.google.firebase:firebase-messaging:25.0.1'` unconditionally.
  That brings in, transitively:
  - Firebase Installations;
  - Firebase Common and its `ComponentDiscoveryService`;
  - `FirebaseInitProvider`;
  - Google DataTransport (`TransportRegistrar`, `CctBackendFactory`);
  - the `play-services-cloud-messaging`/`gms` base;
  - the `c2dm` RECEIVE permission and `FirebaseInstanceIdReceiver`.
- The existing release merged manifest
  (`apps/mobile/android/app/build/intermediates/merged_manifests/release/processReleaseManifest/AndroidManifest.xml`,
  from an earlier build and only read here) contains all of them:
  - `com.google.android.c2dm.permission.RECEIVE`;
  - `ExpoFirebaseMessagingService` and `FirebaseMessagingService` (`MESSAGING_EVENT`);
  - `FirebaseInstanceIdReceiver`;
  - the Messaging, Installations, Common and DataTransport component registrars;
  - `FirebaseInitProvider`;
  - `TransportBackendDiscovery` with the CCT backend;
  - `com.google.android.gms.version`.
- **Firebase classes are compiled into expo-notifications itself.** These ten files import
  `com.google.firebase.*`:
  - `ExpoFirebaseMessagingService.kt`;
  - `FirebaseMessagingDelegate.kt` (both the interface and the implementation);
  - `PushTokenModule.kt`;
  - `TopicSubscriptionModule.kt`;
  - `RemoteMessageSerializer.java`;
  - `NotificationSerializer.java`;
  - `RemoteNotificationContent.kt`;
  - `FirebaseNotificationTrigger.kt`;
  - `DebugLogging.kt`.
- **Other findings for the G25 audit (not push):**
  - `expo-application` declares the Play install-referrer library, which is where
    `BIND_GET_INSTALL_REFERRER_SERVICE` comes from. Its caller is still to be audited
    (G25-M1).
  - `expo-dev-launcher` adds `play-services-code-scanner` **debugOnly**. It is not in
    release APKs, but development builds carry it.
  - No crash reporter or analytics SDK (Crashlytics, Sentry, Bugsnag or Firebase Analytics)
    is declared by any Android module.

## 3. Why the cheap options are rejected

| Option | Why not |
|---|---|
| `tools:node="remove"` on the manifest entries | Leaves Messaging, Installations and DataTransport code in the APK. The owner explicitly rejected "removing manifest entries while retaining upload infrastructure". |
| Gradle `exclude group: 'com.google.firebase'` | expo-notifications' own classes (above) reference Firebase types. Kotlin compilation of the module fails, or with `-dontwarn` R8 ships classes with unresolved references. The owner requires that no unresolved native class reference remains. |
| `patch-package` stripping Firebase from expo-notifications | Removes ten files and the dependency, and must be re-derived on every Expo SDK upgrade. It keeps a push-capable library in the tree whose next version can silently re-add the dependency. |

## 4. Proposed removal mechanism (G25-M1)

**Replace `expo-notifications` with a small LODNARB-owned local-notification module.** The
module has no push code path at all.

1. **The native module `LocalNotificationsModule`** (Kotlin, in `native/android/`, about
   200–300 lines). It provides:
   - `schedule(id, title, body, atEpochMs, channelId)` through `AlarmManager.setExactAndAllowWhileIdle`
     (or `setAndAllowWhileIdle` when exact alarms are not permitted, reported truthfully);
   - `cancel(id)` and `cancelAll()`;
   - `createChannel(id, name, importance)`;
   - permission state and request (`POST_NOTIFICATIONS`, plus exact-alarm capability);
   - an `AlarmReceiver` that builds the notification with `NotificationCompat`, using the
     LODNARB small icon and accent;
   - a `BootReceiver` for `BOOT_COMPLETED` and `MY_PACKAGE_REPLACED` that re-arms pending
     reminders from a small persisted store (SharedPreferences JSON, or the existing SQLite
     through JS on next start, whichever T-tests prove reliable);
   - a tap that opens LODNARB through an explicit, non-exported `PendingIntent`.
2. **The JS wrapper `lib/native/local-notifications.ts`**, with the same API surface
   `reminders.ts` uses today. `reminders.ts` swaps its import, and its tests keep their
   contract.
3. **Remove** `expo-notifications` from `package.json` and from the `app.json` plugins. Move
   the notification icon into this module's own resources (the artwork file is unchanged).
4. **Regression guards (the G25-M1 acceptance):**
   - `verify-apk` gains a manifest **denylist/allowlist**. The build fails on any
     `com.google.firebase.*`, `com.google.android.datatransport.*`, `c2dm` permission,
     `MESSAGING_EVENT` action or `FirebaseInitProvider`, and on any `com.google.android.gms.*`
     entry not explicitly allowlisted.
   - A Jest guard over `package.json`/`app.json`, plus every `node_modules/*/android/build.gradle`
     in the release dependency set, fails on a Firebase/DataTransport/push declaration (a
     seeded violation must fail it).
   - A static check fails on any import of a push-token API.
   - Gradle `dependencies --configuration releaseRuntimeClasspath` is reviewed once, in the
     authorized build, with no `com.google.firebase` and no `datatransport` present.
   - APK class audit: `classes*.dex` contains no `com/google/firebase/` and no
     `com/google/android/datatransport/` (a check in `verify-apk`).
5. **Functional checks preserved (physical, after an authorized APK):**
   - a reminder fires at its time, app killed;
   - it fires after a reboot;
   - cancellation works;
   - the channel appears in system settings;
   - permission is denied, then granted;
   - the foreground-service notification is unchanged;
   - alarms and timers are unchanged (they never used this path).
6. **Network verification before any "zero telemetry" claim:**
   - per-UID `netstats`;
   - `dumpsys jobscheduler` (no Firebase/DataTransport jobs);
   - a DNS log;
   - an offline → online cycle showing no queued upload.

**Why a module and not a different library:** every maintained RN/Expo notification library
surveyed bundles a push path. The local part LODNARB needs is small, and Android-only code
fits CLAUDE.md §19 ("minimal native code") because there is no TypeScript alternative to
AlarmManager.

## 5. Requirements recorded elsewhere

- **G25:** M1 now names this mechanism, the guards above and the decision as resolved.
- **BUGS #116:** decision resolved; fix pending G25-M1.
- **ROADMAP "No automatic external reporting":** strictly local notifications as a standing
  architectural requirement.
- **MCP and profile requirements (G11, remote MCP):** an integration's returned data may
  *propose* a notification. LODNARB evaluates it under the active profile and permission
  policy, builds it locally and delivers it through the local module. A remote server gets no
  push channel and no direct notification authority, in every profile and preset.
