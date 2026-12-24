package com.postcog.lodnarb

import android.app.Activity
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import android.util.Log
import android.view.WindowManager
import java.lang.ref.WeakReference

/**
 * Lets the sleep/wake button silence a spoken answer (BUGS.md #141), without
 * letting an AUTOMATIC screen-off do the same.
 *
 * Android reports both as the one broadcast ACTION_SCREEN_OFF. They are told
 * apart by making the automatic one impossible: while an answer is spoken the
 * guard sets FLAG_KEEP_SCREEN_ON on LODNARB's own window, so the screen timeout
 * cannot fire, and a screen-off that still arrives was the button (or a cover
 * or proximity sensor closing over the screen, which reads as the same intent).
 *
 * It arms only when it can make that true: the user turned the setting on, a
 * LODNARB Activity is in front, and the screen is on. In every other case —
 * the headless lock-screen turn, an Activity that is finishing, a screen that
 * is already off — it does nothing, so nothing is silenced. A press on a dark
 * screen turns it ON, which is not a silence request either.
 *
 * One arming at a time, identified by a generation, so that the completion of
 * an earlier utterance (delivered after a newer one started) cannot disarm the
 * newer one.
 */
class SpeechPowerButtonGuard(private val context: Context) {

    private companion object {
        const val TAG = "LodnarbSpeechGuard"
    }

    private val main = Handler(Looper.getMainLooper())

    @Volatile
    var enabled: Boolean = false

    private var generation = 0L
    private var armedGeneration = 0L
    private var receiver: BroadcastReceiver? = null
    private var window: WeakReference<Activity>? = null

    /**
     * Arms for one utterance. Returns the generation to pass to [disarm], or 0
     * when it did not arm. Must be called on the main thread.
     */
    fun arm(activity: Activity?, onPress: () -> Unit): Long {
        disarmNow()
        if (!enabled || activity == null || activity.isFinishing || activity.isDestroyed) return 0
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager ?: return 0
        if (!power.isInteractive) return 0

        val id = ++generation
        try {
            activity.window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            window = WeakReference(activity)
            val r =
                object : BroadcastReceiver() {
                    override fun onReceive(c: Context?, intent: Intent?) {
                        if (intent?.action != Intent.ACTION_SCREEN_OFF) return
                        if (armedGeneration != id) return
                        disarmNow()
                        onPress()
                    }
                }
            val filter = IntentFilter(Intent.ACTION_SCREEN_OFF)
            // A protected system broadcast, which a not-exported receiver still gets.
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                context.registerReceiver(r, filter, Context.RECEIVER_NOT_EXPORTED)
            } else {
                context.registerReceiver(r, filter)
            }
            receiver = r
            armedGeneration = id
            return id
        } catch (e: Exception) {
            Log.w(TAG, "could not arm: ${e.message}")
            disarmNow()
            return 0
        }
    }

    /** Disarms if [id] is still the current arming. Safe from any thread. */
    fun disarm(id: Long) {
        if (id == 0L) return
        main.post { if (armedGeneration == id) disarmNow() }
    }

    private fun disarmNow() {
        armedGeneration = 0
        receiver?.let {
            try {
                context.unregisterReceiver(it)
            } catch (e: IllegalArgumentException) {
                // Already gone.
            }
        }
        receiver = null
        window?.get()?.let { activity ->
            try {
                activity.window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
            } catch (e: Exception) {
                // The window is gone with its Activity; nothing holds the screen on.
            }
        }
        window = null
    }
}
