package com.postcog.lodnarb

import android.app.Application
import com.facebook.react.ReactApplication
import com.facebook.react.ReactInstanceEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.ReactContext
import com.facebook.react.bridge.UiThreadUtil
import com.facebook.react.bridge.WritableMap
import com.facebook.react.jstasks.HeadlessJsTaskConfig
import com.facebook.react.jstasks.HeadlessJsTaskContext
import java.lang.ref.WeakReference
import java.util.concurrent.atomic.AtomicLong

/**
 * The lock-screen assistant's link between its surface (LodnarbVoiceActivity, the only LODNARB
 * window allowed over the keyguard) and the ordinary JS pipeline.
 *
 * The JS side is LODNARB's own turn (lib/lockscreen/locked-turn.ts): the same parser, router,
 * model and dispatcher as everywhere else, with the lock policy asked at dispatch. It runs as a
 * headless JS task in this process's React runtime — started here if it is not running yet —
 * so MainActivity, which is the whole app, never has to exist for it. No service, no manifest
 * entry and no permission: the surface itself keeps the process in the foreground.
 *
 * Nothing in here decides anything. It carries a transcript or a button press in, and a
 * lock-safe outcome (JSON chosen by JS) out to the ONE surface that belongs to that
 * invocation. An outcome for any other invocation is dropped.
 */
object LodnarbLockAssist {

    /** The headless task registered in index.ts. */
    const val TASK = "LodnarbLockedAssist"

    private val invocations = AtomicLong(0)

    @Volatile
    private var current: Long = 0

    @Volatile
    private var surface: WeakReference<LodnarbVoiceActivity>? = null

    /** A new lock-screen invocation, owned by `activity`. Any earlier one is superseded. */
    fun begin(activity: LodnarbVoiceActivity): Long {
        val id = invocations.incrementAndGet()
        current = id
        surface = WeakReference(activity)
        return id
    }

    /** The surface is going away; later outcomes for it are dropped. */
    fun end(activity: LodnarbVoiceActivity) {
        if (surface?.get() === activity) {
            surface = null
            current = 0
        }
    }

    // Exactly one of two things happens to an invocation: JS claims it and runs it, or the
    // surface gives up waiting and falls back to require_unlock (which later redelivers the
    // transcript to the app). Both under one lock, so a slow JS start can never run a turn the
    // surface has already handed to the unlock path — that would execute it twice.
    private val claimLock = Any()
    private var claimed = 0L
    private var abandoned = 0L

    /** From JS, before the turn does anything. False: the turn must not run. */
    fun claim(invocationId: Long): Boolean {
        synchronized(claimLock) {
            if (invocationId != current || invocationId == abandoned) return false
            claimed = invocationId
            return true
        }
    }

    /** From the surface's deadline. False: JS already claimed it, so the surface keeps waiting. */
    fun abandonUnclaimed(invocationId: Long): Boolean {
        synchronized(claimLock) {
            if (claimed == invocationId) return false
            abandoned = invocationId
            return true
        }
    }

    /** From JS (SystemActionsModule.presentLockedOutcome). */
    fun present(invocationId: Long, outcomeJson: String) {
        val activity = surface?.get() ?: return
        if (invocationId != current) return
        activity.runOnUiThread { activity.onLockedOutcome(invocationId, outcomeJson) }
    }

    /** Hands the transcript of invocation `id` to JS. */
    fun startTurn(app: Application, id: Long, text: String): Boolean =
        startTask(app) {
            Arguments.createMap().apply {
                putDouble("invocationId", id.toDouble())
                putString("text", text)
            }
        }

    /** A button on the surface: confirm, cancel, reveal or dismiss. */
    fun sendAction(app: Application, id: Long, action: String): Boolean =
        startTask(app) {
            Arguments.createMap().apply {
                putDouble("invocationId", id.toDouble())
                putString("action", action)
            }
        }

    /**
     * Runs the headless task in the app's React runtime, starting the runtime first when it is
     * not up (the same sequence RN's HeadlessJsTaskService uses for the bridgeless host).
     * `data` is a factory because a WritableMap can be consumed only once.
     */
    private fun startTask(app: Application, data: () -> WritableMap): Boolean {
        val host = (app as? ReactApplication)?.reactHost ?: return false
        fun run(context: ReactContext) {
            UiThreadUtil.runOnUiThread {
                try {
                    HeadlessJsTaskContext.getInstance(context)
                        .startTask(HeadlessJsTaskConfig(TASK, data(), 0, true))
                } catch (e: Exception) {
                    android.util.Log.w("LodnarbLockAssist", "could not start $TASK: ${e.message}")
                }
            }
        }
        val context = host.currentReactContext
        if (context != null) {
            run(context)
            return true
        }
        host.addReactInstanceEventListener(object : ReactInstanceEventListener {
            override fun onReactContextInitialized(context: ReactContext) {
                host.removeReactInstanceEventListener(this)
                run(context)
            }
        })
        host.start()
        return true
    }
}
