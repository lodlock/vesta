package com.postcog.lodnarb

import android.app.Activity
import android.content.Intent
import android.os.Bundle
import java.lang.ref.WeakReference
import java.security.SecureRandom
import java.util.WeakHashMap

/**
 * Android half of the assistant invocation ownership contract (the state machine is
 * AssistInvocationCore). MainActivity reports its lifecycle here through hooks the config
 * plugin injects (plugins/with-system-actions.js, `withAssistInvocationHooks`); the React
 * methods in SystemActionsModule finish or transfer an invocation by its token.
 *
 * The token is opaque (128 random bits) and travels in the MainActivity intent that
 * LodnarbVoiceActivity starts. It is NOT an authority for anything the turn does — the
 * transcript still only comes through LodnarbAssistBridge — it only identifies which instance
 * belongs to which invocation. A forged extra on the exported MainActivity names no issued
 * invocation, and such an instance is dismissed before it is shown.
 *
 * Every entry point runs on the main thread: Activity callbacks already do, and the React
 * methods post there, so a finish decided here cannot interleave with an onNewIntent that
 * rebinds the same instance to a newer invocation.
 */
object LodnarbAssistInvocations {

    const val EXTRA_TOKEN = "com.postcog.lodnarb.extra.ASSIST_INVOCATION"
    private const val STATE_MODE = "com.postcog.lodnarb.state.ASSIST_MODE"
    private const val STATE_TOKEN = "com.postcog.lodnarb.state.ASSIST_TOKEN"
    private const val STATE_HOSTED_APP = "com.postcog.lodnarb.state.ASSIST_HOSTED_APP"
    private const val STATE_FROM_HISTORY = "com.postcog.lodnarb.state.ASSIST_FROM_HISTORY"

    // Present but unreadable (a malformed extra): an unknown token, so it fails closed.
    private const val UNREADABLE = "unreadable"

    private val random = SecureRandom()

    val core = AssistInvocationCore({
        val bytes = ByteArray(16)
        random.nextBytes(bytes)
        bytes.joinToString("") { "%02x".format(it) }
    })

    private val keys = WeakHashMap<Activity, Int>()
    private val instances = HashMap<Int, WeakReference<Activity>>()
    private var nextKey = 0

    /** Set by SystemActionsModule while a React context is alive. Called with the token. */
    @Volatile
    var onUserLeave: ((String) -> Unit)? = null

    private fun keyOf(activity: Activity): Int =
        keys.getOrPut(activity) {
            val k = ++nextKey
            instances[k] = WeakReference(activity)
            k
        }

    private fun tokenOf(intent: Intent?): String? =
        try {
            if (intent?.hasExtra(EXTRA_TOKEN) == true) intent.getStringExtra(EXTRA_TOKEN) ?: UNREADABLE else null
        } catch (e: Exception) {
            UNREADABLE
        }

    private fun fromHistory(intent: Intent?): Boolean =
        intent != null && (intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY) != 0

    // ── MainActivity hooks ──────────────────────────────────────────────────────────────────

    /**
     * With saved state the instance restores what IT was showing (the intent only names the
     * launch that created the original, and RN never updates it on onNewIntent); the core
     * re-validates that against the registry. A bundle without our mode key is no saved state;
     * an older build's bundle (mode only) restores as before.
     */
    @JvmStatic
    fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {
        val intent = activity.intent
        val arrival = core.onCreate(
            keyOf(activity),
            tokenOf(intent),
            fromHistory(intent),
            restored(savedInstanceState),
        )
        apply(activity, arrival)
    }

    @JvmStatic
    fun onActivityNewIntent(activity: Activity, intent: Intent?) {
        val arrival = core.onNewIntent(keyOf(activity), tokenOf(intent), fromHistory(intent), activity.isFinishing)
        apply(activity, arrival)
    }

    @JvmStatic
    fun onActivityUserLeaveHint(activity: Activity) {
        val token = core.onUserLeaveHint(keyOf(activity)) ?: return
        onUserLeave?.invoke(token)
    }

    @JvmStatic
    fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {
        val saved = core.saved(keyOf(activity), fromHistory(activity.intent))
        outState.putString(STATE_MODE, saved.mode)
        if (saved.token != null) outState.putString(STATE_TOKEN, saved.token) else outState.remove(STATE_TOKEN)
        outState.putBoolean(STATE_HOSTED_APP, saved.hostedApp)
        outState.putBoolean(STATE_FROM_HISTORY, saved.fromHistory)
    }

    @JvmStatic
    fun onActivityDestroyed(activity: Activity) {
        val key = keys.remove(activity) ?: return
        instances.remove(key)
        core.onDestroy(key)
    }

    // ── From JS (main thread) ───────────────────────────────────────────────────────────────

    /** Ends `token`'s invocation; returns the outcome name JS sees. */
    fun finish(token: String): String {
        val d = core.finish(token)
        val activity = d.hostKey?.let { instances[it]?.get() }
        if (d.how != null) {
            if (activity == null) return AssistInvocationCore.FinishOutcome.DEFERRED.wire()
            dismiss(activity, d.how)
        }
        return d.outcome.wire()
    }

    fun transfer(token: String): String = core.transfer(token).name.lowercase()

    /** Main thread, like consumeAssistRequest, so "still unread in the bridge" is exact. */
    fun launch(): AssistInvocationCore.Launch = core.launch(LodnarbAssistBridge.pendingToken())

    // ── Internals ───────────────────────────────────────────────────────────────────────────

    private fun restored(state: Bundle?): AssistInvocationCore.Saved? {
        if (state == null || !state.containsKey(STATE_MODE)) return null
        return try {
            val mode = state.getString(STATE_MODE)
            AssistInvocationCore.Saved(
                mode = mode,
                token = state.getString(STATE_TOKEN),
                // An older build saved only the mode: "app" is the only one that hosted it.
                hostedApp = state.getBoolean(STATE_HOSTED_APP, mode == AssistInvocationCore.SAVED_APP),
                fromHistory = state.getBoolean(STATE_FROM_HISTORY, false),
            )
        } catch (e: Exception) {
            // Unreadable: an identity that cannot be established is not restored, and an
            // inherited history flag cannot vouch for it (fromHistory = true marks it inherited).
            AssistInvocationCore.Saved(AssistInvocationCore.SAVED_DISMISSED, null, hostedApp = false, fromHistory = true)
        }
    }

    private fun apply(activity: Activity, arrival: AssistInvocationCore.Arrival) {
        if (arrival is AssistInvocationCore.Arrival.Dismiss) dismiss(activity, arrival.how)
    }

    private fun dismiss(activity: Activity, how: AssistInvocationCore.Dismissal) {
        if (activity.isFinishing) return
        when (how) {
            AssistInvocationCore.Dismissal.FINISH -> activity.finish()
            // A root that cannot be moved back is finished rather than left in front: the
            // invocation is over, and showing the app here is the bug this contract closes.
            AssistInvocationCore.Dismissal.MOVE_TASK_BACK ->
                if (!activity.moveTaskToBack(true)) activity.finish()
        }
    }

    private fun AssistInvocationCore.FinishOutcome.wire(): String = name.lowercase()
}
