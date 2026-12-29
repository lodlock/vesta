package com.postcog.lodnarb

import android.app.Activity
import android.app.ActivityManager
import android.app.role.RoleManager
import android.content.ActivityNotFoundException
import android.content.BroadcastReceiver
import android.content.ClipData
import android.content.ComponentCallbacks2
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.provider.AlarmClock
import android.provider.Settings
import android.provider.CalendarContract
import androidx.core.content.FileProvider
import com.facebook.react.bridge.*
import java.io.File
import java.io.FileInputStream
import java.io.IOException
import java.net.URLDecoder
import java.security.MessageDigest
import java.time.LocalDateTime
import java.time.ZoneId
import java.time.ZonedDateTime
import java.time.format.DateTimeParseException

class SystemActionsModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext), ComponentCallbacks2, LifecycleEventListener {

    override fun getName(): String = "SystemActionsModule"

    // ── Memory-pressure bridge ───────────────────────────────────────────
    // Android signals low memory through ComponentCallbacks2.onTrimMemory, NOT
    // through React Native's AppState: its `memoryWarning` event is emitted only
    // on iOS (AppStateModule never fires it on Android). We register on the
    // application context and forward a device event to JS, which drops the
    // cheap-to-rebuild embedding context. The chat model stays resident by
    // design — if the OS still kills us, the foreground service is START_STICKY
    // and the prefix session cache makes the restart cheap (~3s). See ADR-016.

    override fun initialize() {
        super.initialize()
        reactApplicationContext.applicationContext.registerComponentCallbacks(this)
        // Wake JS when the assistant hands over a transcript while the app is
        // already running. The event carries no payload: JS reads it back with
        // consumeAssistRequest() either way, so warm and cold starts share one
        // path and the transcript can only be consumed once.
        LodnarbAssistBridge.onOffer = {
            if (reactApplicationContext.hasActiveReactInstance()) {
                reactApplicationContext.emitDeviceEvent("lodnarbAssist")
            }
        }
        // The user left the instance showing a live invocation (Home, Recents, launching
        // another app themselves). Carries that invocation's token; JS ends it only if it is
        // still the live one. LODNARB's own action intents carry FLAG_ACTIVITY_NO_USER_ACTION so
        // they raise no hint (setTimer/setAlarm/startAssistCapture below).
        LodnarbAssistInvocations.onUserLeave = { token ->
            if (reactApplicationContext.hasActiveReactInstance()) {
                reactApplicationContext.emitDeviceEvent("lodnarbAssistUserLeave", token)
            }
        }
        // Provider handoff: whether LODNARB's UI is resumed (runs onHostResume at once if it
        // already is), and a hint when the keyguard goes away or comes back.
        reactApplicationContext.addLifecycleEventListener(this)
        reactApplicationContext.addActivityEventListener(musicSaveListener)
        registerHandoffDeviceReceiver()
    }

    override fun invalidate() {
        reactApplicationContext.removeActivityEventListener(musicSaveListener)
        reactApplicationContext.removeLifecycleEventListener(this)
        try {
            reactApplicationContext.applicationContext.unregisterReceiver(handoffDeviceReceiver)
        } catch (e: IllegalArgumentException) {
            // Never registered (registration failed); nothing to undo.
        }
        LodnarbAssistBridge.onOffer = null
        LodnarbAssistInvocations.onUserLeave = null
        speaker?.shutdown()
        speaker = null
        reactApplicationContext.applicationContext.unregisterComponentCallbacks(this)
        super.invalidate()
    }

    // ── Speech ───────────────────────────────────────────────────────────
    // The assistant reads its answers back through the SYSTEM engine. Created
    // lazily: a device that never uses the assistant never starts a TTS engine,
    // and the chat screen only speaks when the user presses Play.

    private var speaker: LodnarbSpeaker? = null

    private fun speaker(): LodnarbSpeaker {
        val existing = speaker
        if (existing != null) return existing
        val created = LodnarbSpeaker(reactApplicationContext)
        speaker = created
        return created
    }

    /**
     * Speaks `text`, cutting off anything already playing. Resolves when the
     * utterance finishes — "done", "stopped", "error" or "unavailable" — so the
     * caller can wait for speech to end rather than guessing at a delay.
     */
    @ReactMethod
    fun speak(text: String, language: String, promise: Promise) {
        try {
            var settled = false
            // #141: the sleep/wake button may silence this answer, when the user chose
            // so and only while LODNARB's own window can keep the screen on (see
            // SpeechPowerButtonGuard). Armed on the main thread; the disarm below is
            // posted there too, so it always runs after the arm.
            val armed = java.util.concurrent.atomic.AtomicLong(0)
            val activity = reactApplicationContext.currentActivity
            android.os.Handler(android.os.Looper.getMainLooper()).post {
                armed.set(powerButtonGuard.arm(activity) { speaker?.stop() })
            }
            speaker().speak(text, language) { reason ->
                android.os.Handler(android.os.Looper.getMainLooper()).post {
                    powerButtonGuard.disarm(armed.get())
                }
                // The engine can, on some devices, deliver both a stop and a
                // done for the same utterance; a Promise may only settle once.
                if (!settled) {
                    settled = true
                    promise.resolve(reason)
                }
            }
        } catch (e: Exception) {
            promise.reject("TTS_ERROR", e.message, e)
        }
    }

    private val powerButtonGuard by lazy { SpeechPowerButtonGuard(reactApplicationContext.applicationContext) }

    /**
     * #141, the user's setting: may the sleep/wake button silence a spoken answer?
     * Read by the next speak(); off by default.
     */
    @ReactMethod
    fun setSpeechPowerButtonSilences(enabled: Boolean) {
        powerButtonGuard.enabled = enabled
    }

    /** Cuts off speech — assistant dismissed, or a new invocation arrived. */
    @ReactMethod
    fun stopSpeaking() {
        speaker?.stop()
    }

    /** Stops speech and resolves with the character it had reached, to continue from later. */
    @ReactMethod
    fun pauseSpeaking(promise: Promise) {
        promise.resolve(speaker?.pause() ?: 0)
    }

    override fun onTrimMemory(level: Int) {
        // Forward only real pressure. RUNNING_LOW/CRITICAL mean "free non-critical
        // memory now" while foregrounded; UI_HIDDEN and the background levels are
        // all >= this and also worth reclaiming the embed context for. Below
        // RUNNING_LOW (RUNNING_MODERATE) Android is merely informational.
        if (level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            emitMemoryWarning(level)
        }
    }

    // Legacy pre-API-34 path; some devices still call this on severe pressure.
    override fun onLowMemory() {
        emitMemoryWarning(ComponentCallbacks2.TRIM_MEMORY_COMPLETE)
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        // No config-driven behavior here; required by ComponentCallbacks.
    }

    private fun emitMemoryWarning(level: Int) {
        // A trim can arrive while the app is backgrounded and the instance is
        // being torn down — guard exactly as RN's own AppStateModule does.
        if (!reactApplicationContext.hasActiveReactInstance()) return
        reactApplicationContext.emitDeviceEvent("memoryWarning", level)
    }

    // Required so the JS-side NativeEventEmitter(SystemActionsModule) doesn't
    // warn about a missing listener interface. No bookkeeping needed — the
    // native trim callback fires regardless of JS subscriber count.
    @ReactMethod
    fun addListener(eventName: String) {}

    @ReactMethod
    fun removeListeners(count: Int) {}

    // Device capabilities — used by the model manager to recommend models that
    // actually fit this phone's RAM (e.g. a 16 GB Pixel runs every catalog model;
    // a 4 GB device should be steered away from 8B).
    @ReactMethod
    fun getDeviceInfo(promise: Promise) {
        try {
            val am = reactApplicationContext
                .getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val mem = ActivityManager.MemoryInfo()
            am.getMemoryInfo(mem)
            val map = Arguments.createMap()
            map.putDouble("totalMemMb", mem.totalMem / (1024.0 * 1024.0))
            map.putDouble("availMemMb", mem.availMem / (1024.0 * 1024.0))
            map.putBoolean("lowRam", am.isLowRamDevice)
            map.putString("model", Build.MODEL)
            map.putString("manufacturer", Build.MANUFACTURER)
            map.putString("systemBuild", Build.VERSION.INCREMENTAL)
            // App/signing-key/user-scoped ID, used only to scope local compute evidence.
            map.putString("evidenceDeviceId", try {
                Settings.Secure.getString(reactApplicationContext.contentResolver, Settings.Secure.ANDROID_ID)
            } catch (_: Exception) { null })
            // The chipset, e.g. "SM8850" for Snapdragon 8 Elite Gen 5. An NPU
            // artifact is compiled for one of these and is unusable on another,
            // so this is what a compatibility check compares against. API 31+;
            // older devices report null, which reads as "unknown" — and an
            // unknown chip is never assumed to match.
            map.putString(
                "soc",
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) Build.SOC_MODEL else null,
            )
            promise.resolve(map)
        } catch (e: Exception) {
            promise.reject("DEVICE_INFO_ERROR", e.message, e)
        }
    }

    /** GPU, driver and CPU features; each null when the phone does not say. */
    @ReactMethod
    fun getComputeHardware(promise: Promise) {
        try {
            val graphics = ComputeHardware.graphics()
            val features = ComputeHardware.cpuFeatures()
            promise.resolve(Arguments.createMap().apply {
                putString("gpu", graphics?.first)
                putString("driver", graphics?.second)
                if (features == null) {
                    putNull("dotprod")
                    putNull("i8mm")
                } else {
                    putBoolean("dotprod", "asimddp" in features)
                    putBoolean("i8mm", "i8mm" in features)
                }
            })
        } catch (e: RuntimeException) {
            promise.reject("COMPUTE_HARDWARE_ERROR", e.message, e)
        }
    }

    /**
     * When this process started, as a wall-clock millisecond, or null below
     * API 24. Lets JS measure the part of launch that happened before any of
     * its code ran — Zygote, native libraries, the JS bundle — which is the
     * half it cannot fix and should not be blamed for.
     */
    @ReactMethod
    fun getProcessStartMillis(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N) {
                promise.resolve(null)
                return
            }
            val elapsedSinceStart =
                android.os.SystemClock.elapsedRealtime() - android.os.Process.getStartElapsedRealtime()
            promise.resolve((System.currentTimeMillis() - elapsedSinceStart).toDouble())
        } catch (e: Exception) {
            promise.resolve(null)
        }
    }

    /**
     * Finishes LODNARB's activity, returning to whatever the user was in.
     *
     * The assistant is a visitor: once a timer is set there is nothing to look
     * at, and leaving the app in the foreground makes the user dismiss it
     * themselves. Only finishes the current activity — it does not clear the
     * task or kill the process, so re-invoking is still warm.
     */
    @ReactMethod
    fun finishAssistantActivity() {
        reactApplicationContext.currentActivity?.finish()
    }

    // ── Assistant role ───────────────────────────────────────────────────
    // LODNARB qualifies for ROLE_ASSISTANT by handling ACTION_ASSIST (see
    // LodnarbVoiceActivity and the manifest). These methods only report and
    // REQUEST — the default assistant is the user's choice to make, and
    // nothing here changes it silently.

    /**
     * The pending assistant invocation, consumed. Null when there isn't one.
     *
     * Resolves `{ text, invocationId }`. The id is what the JS side uses as the
     * assistant session identity, so "this is a newer invocation than the one
     * that is still talking" is a fact from the native bridge rather than a
     * guess made after the fact.
     *
     * On the main thread, like getAssistLaunch: the read and its resolution are one step there,
     * so a launch reported `pending` was not yet handed to JS, and a launch reported `assistant`
     * was — its resolution reaches JS first.
     */
    @ReactMethod
    fun consumeAssistRequest(promise: Promise) {
        UiThreadUtil.runOnUiThread {
            val invocation = LodnarbAssistBridge.consume()
            if (invocation == null) {
                promise.resolve(null)
                return@runOnUiThread
            }
            val map = Arguments.createMap()
            map.putString("text", invocation.text)
            map.putDouble("invocationId", invocation.id.toDouble())
            map.putString("token", invocation.token)
            promise.resolve(map)
        }
    }

    // ── Invocation ownership (LodnarbAssistInvocations) ───────────────────
    // On the main thread, like the Activity callbacks that bind instances, so a finish cannot
    // interleave with an onNewIntent rebinding the same instance to a newer invocation.

    /**
     * Done, timeout, Back, Cancel: ends `token`'s invocation and finishes (or moves back) only
     * the instance it owns. Resolves finished | moved_back | deferred | stale | not_owner |
     * unknown. Never touches an instance a newer invocation or the user's own launch owns.
     */
    @ReactMethod
    fun finishAssistInvocation(token: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            try {
                promise.resolve(LodnarbAssistInvocations.finish(token))
            } catch (e: Exception) {
                promise.reject("ASSIST_INVOCATION_ERROR", e.message, e)
            }
        }
    }

    /**
     * Open chat: the full app owns `token`'s instance from now on, and no dismissal pending
     * for this invocation can close it. Resolves transferred | stale | unknown.
     */
    @ReactMethod
    fun transferAssistInvocation(token: String, promise: Promise) {
        UiThreadUtil.runOnUiThread {
            try {
                promise.resolve(LodnarbAssistInvocations.transfer(token))
            } catch (e: Exception) {
                promise.reject("ASSIST_INVOCATION_ERROR", e.message, e)
            }
        }
    }

    /**
     * What the most recently arrived MainActivity instance is for: `{ state, token, awaiting }`,
     * state assistant | pending | app | ended | unknown | none (AssistInvocationCore.LaunchState).
     * `awaiting`: the live invocation bound to no instance yet. Read by a newly mounted React
     * root's launch gate.
     */
    @ReactMethod
    fun getAssistLaunch(promise: Promise) {
        UiThreadUtil.runOnUiThread {
            val launch = LodnarbAssistInvocations.launch()
            val map = Arguments.createMap()
            map.putString("state", launch.state.name.lowercase())
            if (launch.token != null) map.putString("token", launch.token) else map.putNull("token")
            if (launch.awaiting != null) map.putString("awaiting", launch.awaiting) else map.putNull("awaiting")
            promise.resolve(map)
        }
    }

    /**
     * Lock-screen turn (lib/lockscreen/locked-turn.ts): claims invocation `id` before the
     * turn does anything. False means the surface has already given up on it (or is gone),
     * and the turn must not run. See LodnarbLockAssist.claim.
     */
    @ReactMethod
    fun claimLockedTurn(invocationId: Double, promise: Promise) {
        promise.resolve(LodnarbLockAssist.claim(invocationId.toLong()))
    }

    /** Lock-screen turn: what the surface may show now. Dropped unless `id` is its invocation. */
    @ReactMethod
    fun presentLockedOutcome(invocationId: Double, outcomeJson: String) {
        LodnarbLockAssist.present(invocationId.toLong(), outcomeJson)
    }

    /**
     * Re-opens the system recognizer for a follow-up turn (answering a
     * clarification). ACTION_ASSIST so the transcript comes back through the
     * assistant bridge and is handled exactly like the first turn.
     */
    @ReactMethod
    fun startAssistCapture(promise: Promise) {
        // Called from the assist screen, so LODNARB is on screen and the
        // recognizer belongs in the same task — no NEW_TASK, and back returns
        // to the question that prompted it.
        // NO_USER_ACTION: LODNARB opening the recognizer is not the user leaving the card.
        val intent = Intent(reactApplicationContext, LodnarbVoiceActivity::class.java)
            .setAction(Intent.ACTION_ASSIST)
            .addFlags(Intent.FLAG_ACTIVITY_NO_USER_ACTION)
        when (startFromForeground(intent)) {
            Launch.STARTED -> promise.resolve(null)
            Launch.NO_ACTIVITY ->
                promise.reject("ASSIST_CAPTURE_ERROR", "LODNARB is not in the foreground")
            Launch.NO_HANDLER ->
                promise.reject("ASSIST_CAPTURE_ERROR", "Voice capture activity not found")
        }
    }

    /** Whether LODNARB currently holds the assistant role. */
    @ReactMethod
    fun isDefaultAssistant(promise: Promise) {
        try {
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.Q) {
                promise.resolve(false)
                return
            }
            val roles = reactApplicationContext.getSystemService(RoleManager::class.java)
            promise.resolve(roles?.isRoleHeld(RoleManager.ROLE_ASSISTANT) == true)
        } catch (e: Exception) {
            promise.resolve(false)
        }
    }

    /**
     * Opens the system screen where the user chooses the digital assistant.
     *
     * A SETTINGS ACTION, NOTHING ELSE (G01 round 2). It opens the screen whether
     * or not LODNARB already holds the role; whether it does is a separate status
     * the UI reads from [isDefaultAssistant]. The earlier version answered "held"
     * without opening anything once LODNARB was selected, so a button labelled
     * "Assistant settings" only reported a status.
     *
     * NO ROLE REQUEST (docs/BUGS.md #100). ROLE_ASSISTANT is declared
     * `requestable="false"` by the platform's role definitions, so
     * `RoleManager.createRequestRoleIntent(ROLE_ASSISTANT)` returns an intent whose
     * activity finishes at once with RESULT_CANCELED and shows nothing. The user
     * goes to the system settings instead: the voice-input/assistant settings
     * screen ("Digital assistant app" on Pixel/AOSP; OEMs differ), or the Default
     * apps screen where that does not exist. The choice is always the user's, in a
     * system screen; nothing here sets the role. The UI re-checks
     * [isDefaultAssistant] whenever LODNARB returns to the foreground.
     *
     * Resolves "settings", "no-activity" or "unavailable".
     */
    @ReactMethod
    fun openAssistantSettings(promise: Promise) {
        try {
            for (action in listOf(
                Settings.ACTION_VOICE_INPUT_SETTINGS,
                Settings.ACTION_MANAGE_DEFAULT_APPS_SETTINGS,
            )) {
                when (startFromForeground(Intent(action))) {
                    Launch.STARTED -> {
                        promise.resolve("settings")
                        return
                    }
                    Launch.NO_ACTIVITY -> {
                        promise.resolve("no-activity")
                        return
                    }
                    Launch.NO_HANDLER -> Unit // try the next screen
                }
            }
            promise.resolve("unavailable")
        } catch (e: Exception) {
            promise.reject("ASSISTANT_SETTINGS_ERROR", e.message, e)
        }
    }

    private enum class Launch { STARTED, NO_ACTIVITY, NO_HANDLER }

    /**
     * Starts an activity from LODNARB's own foreground Activity.
     *
     * The Activity context is deliberate, not incidental. Every caller here is a
     * user-initiated navigation from a LODNARB screen — a chooser, a settings
     * page — and it should open on top of LODNARB and come back to it. That also
     * means NO FLAG_ACTIVITY_NEW_TASK: the flag is only required for an
     * application-context launch, and using it to cover a missing Activity
     * would be papering over the problem — Android 10+ blocks background
     * activity starts anyway, so that path fails silently rather than helping.
     *
     * The Activity is fetched fresh on every call and never stored: ReactContext
     * holds it in a WeakReference and it is null whenever the UI is not in the
     * foreground, which is a state to report, not to work around.
     *
     * `reactApplicationContext.currentActivity` is the API this React Native
     * (0.83) exposes. The inherited `getCurrentActivity()` is deprecated as of
     * 0.80 and, because ReactContextBaseJavaModule is itself Kotlin now, is a
     * method rather than a property — there is no bare `currentActivity` to
     * reference from a subclass. ReactContext is still Java, so its
     * `getCurrentActivity()` does synthesize the property used here.
     */
    private fun startFromForeground(intent: Intent): Launch {
        val activity = reactApplicationContext.currentActivity ?: return Launch.NO_ACTIVITY
        return try {
            activity.startActivity(intent)
            Launch.STARTED
        } catch (e: ActivityNotFoundException) {
            Launch.NO_HANDLER
        } catch (e: SecurityException) {
            // An OEM settings screen that is not exported to apps: try the next one.
            Launch.NO_HANDLER
        }
    }

    // ── Explicit provider handoff ───────────────────────────────────────
    // See LodnarbProviderHandoff.kt. Every decision about WHICH provider/transport was taken in
    // TypeScript from the catalog; this half enforces the closed intent shape and the device
    // policy: keyguard showing → no dispatch; LODNARB not resumed → no dispatch (never a forced
    // background launch).

    @Volatile private var hostResumed = false

    override fun onHostResume() { hostResumed = true }
    override fun onHostPause() { hostResumed = false }
    override fun onHostDestroy() { hostResumed = false }

    /**
     * Context-registered while this process lives: no manifest receiver, so nothing wakes a dead
     * process, which matches the in-memory pending requests a restart cancels. It ONLY tells JS.
     * It never starts an activity: JS re-reads the request, the catalog and the keyguard, and
     * decides.
     */
    private val handoffDeviceReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context, intent: Intent) {
            val event = when (intent.action) {
                Intent.ACTION_USER_PRESENT -> "user_present"
                Intent.ACTION_SCREEN_OFF -> "screen_off"
                else -> return
            }
            if (reactApplicationContext.hasActiveReactInstance()) {
                reactApplicationContext.emitDeviceEvent("lodnarbHandoffDevice", event)
            }
        }
    }

    private fun registerHandoffDeviceReceiver() {
        val filter = IntentFilter().apply {
            addAction(Intent.ACTION_USER_PRESENT)
            addAction(Intent.ACTION_SCREEN_OFF)
        }
        val app = reactApplicationContext.applicationContext
        try {
            // Both are protected system broadcasts, which a not-exported receiver still gets.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                app.registerReceiver(handoffDeviceReceiver, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                app.registerReceiver(handoffDeviceReceiver, filter)
            }
        } catch (e: Exception) {
            // No unlock hint: held requests are still re-evaluated on the next foreground.
        }
    }

    /** `{ keyguard: "locked" | "unlocked" | "unknown", foreground: boolean }` */
    @ReactMethod
    fun getHandoffDeviceState(promise: Promise) {
        val locked = try {
            LodnarbProviderHandoff.keyguardLocked(reactApplicationContext)
        } catch (e: Exception) {
            null
        }
        val map = Arguments.createMap()
        map.putString("keyguard", when (locked) { true -> "locked"; false -> "unlocked"; null -> "unknown" })
        map.putBoolean("foreground", hostResumed && reactApplicationContext.currentActivity != null)
        promise.resolve(map)
    }

    /**
     * Launches one explicit provider handoff. Always resolves `{ status, preflight?, errorClass?,
     * message? }`; status ∈ started | activity_not_found | security_exception | invalid_request
     * | keyguard_locked | keyguard_unknown | not_foreground | launch_failed.
     */
    @ReactMethod
    fun launchProviderHandoff(request: ReadableMap, promise: Promise) {
        fun done(o: LodnarbProviderHandoff.Outcome) {
            val map = Arguments.createMap()
            map.putString("status", o.status)
            if (o.preflight != null) map.putString("preflight", o.preflight)
            if (o.errorClass != null) map.putString("errorClass", o.errorClass)
            if (o.message != null) map.putString("message", o.message)
            promise.resolve(map)
        }
        fun str(key: String): String? =
            if (request.hasKey(key) && request.getType(key) == ReadableType.String) request.getString(key) else null

        val keys = request.toHashMap().keys
        val badKey = keys.firstOrNull { it !in LodnarbProviderHandoff.REQUEST_KEYS }
        val badType = keys.firstOrNull { request.getType(it) != ReadableType.String && request.getType(it) != ReadableType.Null }
        if (badKey != null || badType != null) {
            done(LodnarbProviderHandoff.Outcome("invalid_request", message = "unexpected field ${badKey ?: badType}"))
            return
        }
        val built = LodnarbProviderHandoff.build(str("kind"), str("packageName"), str("mimeType"), str("text"), str("uri"))
        if (built is LodnarbProviderHandoff.Built.Invalid) {
            done(LodnarbProviderHandoff.Outcome("invalid_request", message = built.reason))
            return
        }
        val intent = (built as LodnarbProviderHandoff.Built.Ok).intent

        val locked = try {
            LodnarbProviderHandoff.keyguardLocked(reactApplicationContext)
        } catch (e: Exception) {
            null
        }
        if (locked == null) { done(LodnarbProviderHandoff.Outcome("keyguard_unknown")); return }
        if (locked) { done(LodnarbProviderHandoff.Outcome("keyguard_locked")); return }

        val activity = reactApplicationContext.currentActivity
        if (!hostResumed || activity == null) { done(LodnarbProviderHandoff.Outcome("not_foreground")); return }

        done(LodnarbProviderHandoff.launch(activity, intent))
    }

    // ── File integrity ───────────────────────────────────────────────────
    // Streaming SHA-256 of a local file. Used by the model downloader to verify
    // a finished .gguf against HuggingFace's LFS oid BEFORE it is promoted to
    // the usable model path. A model file is multi-GB, so this must never
    // materialize the bytes in JS: we digest in 1 MB chunks on a worker thread
    // (the native-modules thread must stay free — a 4 GB file takes seconds).
    @ReactMethod
    fun sha256File(path: String, promise: Promise) {
        Thread {
            try {
                val file = File(toFilePath(path))
                if (!file.isFile) {
                    promise.reject("SHA256_ERROR", "No such file: $path")
                    return@Thread
                }
                val digest = MessageDigest.getInstance("SHA-256")
                file.inputStream().use { input ->
                    val buffer = ByteArray(1 shl 20)
                    while (true) {
                        val read = input.read(buffer)
                        if (read <= 0) break
                        digest.update(buffer, 0, read)
                    }
                }
                promise.resolve(digest.digest().joinToString("") { "%02x".format(it) })
            } catch (e: Exception) {
                promise.reject("SHA256_ERROR", e.message, e)
            }
        }.start()
    }

    // expo-file-system hands JS `file:///...` URIs with percent-encoded
    // segments; java.io.File wants a decoded filesystem path.
    private fun toFilePath(path: String): String {
        val raw = if (path.startsWith("file://")) path.removePrefix("file://") else path
        return URLDecoder.decode(raw, "UTF-8")
    }

    private fun parseToMillis(dateStr: String): Long {
        return try {
            // Try timezone-aware format first (e.g., 2026-03-10T15:00:00+01:00)
            ZonedDateTime.parse(dateStr).toInstant().toEpochMilli()
        } catch (e: DateTimeParseException) {
            // Fall back to local datetime (e.g., 2026-03-10T15:00:00)
            LocalDateTime.parse(dateStr)
                .atZone(ZoneId.systemDefault())
                .toInstant()
                .toEpochMilli()
        }
    }

    @ReactMethod
    fun setAlarm(hours: Int, minutes: Int, label: String, date: String, promise: Promise) {
        try {
            // NOTE: Android's AlarmClock.ACTION_SET_ALARM does NOT support scheduling on
            // specific future dates. The `date` parameter is accepted but ignored in MVP.
            // Alarms are always set for the next occurrence of the given time.
            // For future-dated alarms, AlarmManager would be needed (Fase 2 scope).
            val intent = Intent(AlarmClock.ACTION_SET_ALARM).apply {
                putExtra(AlarmClock.EXTRA_HOUR, hours)
                putExtra(AlarmClock.EXTRA_MINUTES, minutes)
                putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                if (label.isNotEmpty()) {
                    putExtra(AlarmClock.EXTRA_MESSAGE, label)
                }
                // LODNARB's own action, not the user leaving: the clock app pausing an assistant
                // card on its way through must raise no onUserLeaveHint (LodnarbAssistInvocations).
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
            }
            reactApplicationContext.startActivity(intent)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("SET_ALARM_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setTimer(seconds: Int, label: String, promise: Promise) {
        try {
            val intent = Intent(AlarmClock.ACTION_SET_TIMER).apply {
                putExtra(AlarmClock.EXTRA_LENGTH, seconds)
                putExtra(AlarmClock.EXTRA_SKIP_UI, true)
                if (label.isNotEmpty()) {
                    putExtra(AlarmClock.EXTRA_MESSAGE, label)
                }
                // As setAlarm: LODNARB's own action raises no user-leave hint.
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_USER_ACTION)
            }
            reactApplicationContext.startActivity(intent)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("SET_TIMER_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun createCalendarEvent(title: String, start: String, end: String, location: String, promise: Promise) {
        try {
            val startMillis = parseToMillis(start)
            val endMillis = if (end.isNotEmpty()) {
                parseToMillis(end)
            } else {
                startMillis + 3600000 // default 1 hour duration
            }

            val intent = Intent(Intent.ACTION_INSERT).apply {
                data = CalendarContract.Events.CONTENT_URI
                putExtra(CalendarContract.Events.TITLE, title)
                putExtra(CalendarContract.EXTRA_EVENT_BEGIN_TIME, startMillis)
                putExtra(CalendarContract.EXTRA_EVENT_END_TIME, endMillis)
                if (location.isNotEmpty()) {
                    putExtra(CalendarContract.Events.EVENT_LOCATION, location)
                }
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            reactApplicationContext.startActivity(intent)
            promise.resolve(null)
        } catch (e: DateTimeParseException) {
            promise.reject("CREATE_EVENT_ERROR", "Invalid date format: ${e.message}", e)
        } catch (e: Exception) {
            promise.reject("CREATE_EVENT_ERROR", e.message, e)
        }
    }

    // ── Sharing a diagnostics file ───────────────────────────────────────
    // The full diagnostics report leaves the device as a FILE, never as a
    // clipboard string. `ClipboardManager.setPrimaryClip` is a Binder call and
    // the report has already been 3.38 MB; the kernel refuses a parcel that
    // size and the exception is fatal. A content:// URI is a handle, not a
    // payload — the recipient streams the bytes through ContentResolver, so
    // the size of the report stops being a transport concern.
    //
    // Scoped deliberately: this shares files out of the app's own cache
    // directory and refuses anything else. It is not a general "share any
    // path" bridge — one of those would let any future caller hand a share
    // target the model files or the database.

    /** The authority declared for us in AndroidManifest.xml by the config plugin. */
    private fun fileProviderAuthority(): String =
        "${reactApplicationContext.packageName}.fileprovider"

    /**
     * Hands `path` to the Android share sheet as a content:// URI.
     *
     * Resolves with what happened and what was sent, rather than with nothing:
     * "the chooser opened" and "no app can receive this" are different answers
     * and the screen says so. Rejects only on a real failure — a missing file,
     * a path outside the cache, a provider that is not registered.
     *
     * No storage permission is involved at any point. FileProvider grants the
     * recipient read access to this one URI for the life of the activity; the
     * app itself only ever writes inside its own cache.
     */
    @ReactMethod
    fun shareFile(path: String, mimeType: String, title: String, promise: Promise) {
        try {
            val file = File(toFilePath(path)).canonicalFile
            if (!file.isFile) {
                // The NAME, not the path: a private app filesystem path is not
                // something to put in front of a user or into a bug report.
                promise.reject("SHARE_FILE_ERROR", "No such file: ${file.name}")
                return
            }
            val cacheRoot = reactApplicationContext.cacheDir.canonicalFile
            if (!file.path.startsWith(cacheRoot.path + File.separator)) {
                promise.reject(
                    "SHARE_FILE_ERROR",
                    "Refusing to share ${file.name}: it is not in the app cache",
                )
                return
            }

            val uri = FileProvider.getUriForFile(
                reactApplicationContext,
                fileProviderAuthority(),
                file,
            )

            val send = Intent(Intent.ACTION_SEND).apply {
                type = mimeType
                putExtra(Intent.EXTRA_STREAM, uri)
                putExtra(Intent.EXTRA_TITLE, title)
                putExtra(Intent.EXTRA_SUBJECT, title)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                // The read grant is computed from getData() and getClipData(),
                // NOT from EXTRA_STREAM. The platform does migrate the extra
                // into ClipData on its way out (Instrumentation.execStartActivity
                // calls migrateExtraStreamToClipData), so EXTRA_STREAM alone
                // usually works — but "usually, via a migration step in the
                // framework" is a poor thing to rest a permission on, and OEM
                // share sheets have been the exception before. Setting it here
                // makes the grant explicit and the migration a no-op.
                clipData = ClipData.newUri(reactApplicationContext.contentResolver, title, uri)
            }

            // The chooser carries the flag too: it is the Intent actually being
            // started, and it forwards the grant to whichever target is picked.
            val chooser = Intent.createChooser(send, title).apply {
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }

            val result = Arguments.createMap().apply {
                putString("uri", uri.toString())
                putString("mimeType", mimeType)
                putString("fileName", file.name)
                putBoolean("readPermissionGranted", true)
            }
            when (startFromForeground(chooser)) {
                Launch.STARTED -> result.putString("status", "shared")
                Launch.NO_ACTIVITY -> result.putString("status", "no-activity")
                Launch.NO_HANDLER -> result.putString("status", "no-handler")
            }
            promise.resolve(result)
        } catch (e: Exception) {
            // Includes the IllegalArgumentException FileProvider throws when a
            // file is outside every declared <cache-path>, which is a
            // configuration bug worth seeing rather than swallowing.
            promise.reject("SHARE_FILE_ERROR", e.message, e)
        }
    }

    // ── Sharing & saving generated music (audio only) ───────────────────
    // Strictly scoped to files inside `noBackupFilesDir/music/outputs/`.
    // Streams bytes with a fixed buffer so large FLAC/WAV files never sit in RAM,
    // and never reads or attaches style, lyrics, or ABC.

    private data class PendingMusicSave(val file: File, val promise: Promise)
    @Volatile private var pendingMusicSave: PendingMusicSave? = null

    private val musicSaveListener = object : BaseActivityEventListener() {
        override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
            if (requestCode != REQUEST_SAVE_MUSIC) return
            val save = pendingMusicSave ?: return
            pendingMusicSave = null
            if (resultCode != Activity.RESULT_OK) {
                save.promise.resolve(false)
                return
            }
            val uri = data?.data
            if (uri == null) {
                save.promise.resolve(false)
                return
            }
            Thread({
                var tempStaged: File? = null
                try {
                    val shareDir = File(reactApplicationContext.cacheDir, "music-share").apply { mkdirs() }
                    tempStaged = File(shareDir, "save-${System.nanoTime()}-${sanitizeShareFileName(save.file.name)}")
                    // Fail closed: strip lyrics/style/score/recipe tags BEFORE opening or writing the user destination.
                    AudioMetadataStripper.stripTo(save.file, tempStaged)
                    val out = reactApplicationContext.contentResolver.openOutputStream(uri, "w")
                        ?: throw IOException("The chosen place cannot be written to.")
                    FileInputStream(tempStaged).use { input ->
                        out.use { output ->
                            val buf = ByteArray(STREAM_BUFFER_BYTES)
                            while (true) {
                                val read = input.read(buf)
                                if (read <= 0) break
                                output.write(buf, 0, read)
                            }
                            output.flush()
                        }
                    }
                    save.promise.resolve(true)
                } catch (e: Exception) {
                    save.promise.reject("SAVE_MUSIC_ERROR", e.message ?: "Could not save audio file.", e)
                } finally {
                    tempStaged?.delete()
                }
            }, "lodnarb-music-save").start()
        }
    }

    private fun resolveMusicOutputFile(rawPath: String): File? {
        val file = File(toFilePath(rawPath)).canonicalFile
        if (!file.isFile) return null
        val allowedRoot = File(reactApplicationContext.noBackupFilesDir, "music/outputs").canonicalFile
        return if (file.path.startsWith(allowedRoot.path + File.separator)) file else null
    }

    private fun safeAudioMimeType(raw: String): String {
        val norm = raw.trim().lowercase()
        return if (norm.startsWith("audio/")) norm else "audio/mpeg"
    }

    private fun sanitizeShareFileName(name: String): String {
        val cleaned = name.replace(Regex("[^A-Za-z0-9._-]"), "_").trim('_', '.')
        return if (cleaned.isNotEmpty()) cleaned.take(120) else "song.mp3"
    }

    /**
     * Stages the single chosen song inside `cacheDir/music-share/` (clearing any prior staged file)
     * and opens Android's share sheet with a one-file `FileProvider` read grant.
     * Shares audio only — never style, lyrics, or ABC.
     */
    @ReactMethod
    fun shareMusicFile(path: String, mimeType: String, title: String, promise: Promise) {
        Thread({
            try {
                val source = resolveMusicOutputFile(path)
                if (source == null) {
                    promise.reject("SHARE_MUSIC_ERROR", "Refusing to share file: not found in music outputs")
                    return@Thread
                }
                val shareDir = File(reactApplicationContext.cacheDir, "music-share").apply { mkdirs() }
                // Keep only the currently shared file so old copies never accumulate.
                shareDir.listFiles()?.forEach { child ->
                    if (child.isFile) child.delete()
                }
                val stagedName = sanitizeShareFileName(source.name)
                val staged = File(shareDir, stagedName)
                // Fail closed: strip lyrics/style/score/recipe tags from the shared copy; never share on error.
                try {
                    AudioMetadataStripper.stripTo(source, staged)
                } catch (e: Exception) {
                    staged.delete()
                    promise.reject("SHARE_MUSIC_ERROR", e.message ?: "Could not strip metadata before sharing.", e)
                    return@Thread
                }
                val uri = FileProvider.getUriForFile(
                    reactApplicationContext,
                    fileProviderAuthority(),
                    staged,
                )
                val safeMime = safeAudioMimeType(mimeType)
                val send = Intent(Intent.ACTION_SEND).apply {
                    type = safeMime
                    putExtra(Intent.EXTRA_STREAM, uri)
                    putExtra(Intent.EXTRA_TITLE, title)
                    putExtra(Intent.EXTRA_SUBJECT, title)
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                    clipData = ClipData.newUri(reactApplicationContext.contentResolver, title, uri)
                }
                val chooser = Intent.createChooser(send, title).apply {
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
                }
                val result = Arguments.createMap().apply {
                    putString("uri", uri.toString())
                    putString("mimeType", safeMime)
                    putString("fileName", stagedName)
                    putBoolean("readPermissionGranted", true)
                }
                when (startFromForeground(chooser)) {
                    Launch.STARTED -> result.putString("status", "shared")
                    Launch.NO_ACTIVITY -> result.putString("status", "no-activity")
                    Launch.NO_HANDLER -> result.putString("status", "no-handler")
                }
                promise.resolve(result)
            } catch (e: Exception) {
                promise.reject("SHARE_MUSIC_ERROR", e.message ?: "Could not share audio file.", e)
            }
        }, "lodnarb-music-share").start()
    }

    /**
     * Opens Android's Save dialog (`ACTION_CREATE_DOCUMENT`) and streams the chosen song's audio
     * bytes to the selected destination. Resolves `true` if saved, `false` if cancelled.
     */
    @ReactMethod
    fun saveMusicFile(path: String, fileName: String, mimeType: String, promise: Promise) {
        val source = try {
            resolveMusicOutputFile(path)
        } catch (e: Exception) {
            null
        }
        if (source == null) {
            promise.reject("SAVE_MUSIC_ERROR", "Refusing to save file: not found in music outputs")
            return
        }
        val activity = reactApplicationContext.currentActivity
            ?: return promise.reject("SAVE_MUSIC_ERROR", "LODNARB is not in the foreground.")
        if (pendingMusicSave != null) {
            promise.reject("SAVE_MUSIC_ERROR", "Another song is already being saved.")
            return
        }
        pendingMusicSave = PendingMusicSave(source, promise)
        try {
            val intent = Intent(Intent.ACTION_CREATE_DOCUMENT).apply {
                addCategory(Intent.CATEGORY_OPENABLE)
                type = safeAudioMimeType(mimeType)
                putExtra(Intent.EXTRA_TITLE, sanitizeShareFileName(fileName))
            }
            activity.startActivityForResult(intent, REQUEST_SAVE_MUSIC)
        } catch (e: ActivityNotFoundException) {
            pendingMusicSave = null
            promise.reject("SAVE_MUSIC_ERROR", "This phone has no file picker.")
        } catch (e: Exception) {
            pendingMusicSave = null
            promise.reject("SAVE_MUSIC_ERROR", e.message ?: "Could not open save dialog.", e)
        }
    }

    companion object {
        private const val REQUEST_SAVE_MUSIC = 0x4C4D
        private const val STREAM_BUFFER_BYTES = 64 * 1024
    }
}
