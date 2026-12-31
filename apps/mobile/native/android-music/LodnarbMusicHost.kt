package com.postcog.lodnarb

import android.app.ActivityManager
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Build
import android.util.Log
import androidx.core.content.ContextCompat
import com.postcog.yue2.runtime.DiagnosticsStore
import com.postcog.yue2.runtime.studio.Yue2Api
import com.postcog.yue2.runtime.studio.Yue2Host
import com.postcog.yue2.runtime.studio.Yue2JobKind
import com.postcog.yue2.runtime.studio.Yue2Studio
import java.io.File

/**
 * Process-lifetime holder for YuE2's `Yue2Studio` inside LODNARB (main process only).
 *
 * Uses LODNARB's own foreground service ([LodnarbService]) for `keepAlive`, and stores
 * models/outputs under `noBackupFilesDir/music` (private, excluded from Android backups).
 */
object LodnarbMusicHost : Yue2Host {
    private const val TAG = "LodnarbMusicHost"

    @Volatile private var appContext: Context? = null
    @Volatile private var studioInstance: Yue2Studio? = null
    @Volatile private var diagnosticsStore: DiagnosticsStore? = null

    /**
     * One-shot named admission gate controlled by LODNARB.
     * Always closed by default and automatically closed as soon as a launched job starts or refuses.
     */
    private val admission = MusicBridgeCore.OneShotAdmission()

    /** Called when YuE2 asks `admit()` while the gate is closed (e.g., 30 s tick or post-finish check). */
    @Volatile var onAdmitAsked: ((String) -> Unit)? = null

    /** Suppresses `onAdmitAsked` while a JS-initiated `enqueue()`/`enqueueFix()` is synchronously returning. */
    @Volatile private var suppressAdmitDepth: Int = 0
    private val suppressLock = Any()

    fun closeAdmission(reason: String? = MusicBridgeCore.OneShotAdmission.DEFAULT_ADMIT_REASON) {
        admission.close(reason)
    }

    fun <T> withAdmission(jobId: String, maxChecks: Int = 2, block: () -> T): T {
        admission.openFor(jobId, maxChecks)
        return try {
            block()
        } finally {
            admission.close(MusicBridgeCore.OneShotAdmission.DEFAULT_ADMIT_REASON)
        }
    }

    fun <T> withSuppressedAdmitEvent(block: () -> T): T {
        synchronized(suppressLock) { suppressAdmitDepth += 1 }
        return try {
            block()
        } finally {
            synchronized(suppressLock) { suppressAdmitDepth = (suppressAdmitDepth - 1).coerceAtLeast(0) }
        }
    }

    override val storageDir: File
        get() {
            val ctx = checkNotNull(appContext) { "LodnarbMusicHost not initialized" }
            return File(ctx.noBackupFilesDir, "music").apply { mkdirs() }
        }

    /** Never embed lyrics, style, score, or seeds into audio files (LODNARB also strips as a second safeguard). */
    override val inputsInAudioFile: Boolean = false

    fun getOrCreate(context: Context): Yue2Studio {
        studioInstance?.let { return it }
        synchronized(this) {
            studioInstance?.let { return it }
            check(Yue2Api.VERSION == 2) { "Expected YuE2 API v2, got ${Yue2Api.VERSION}" }
            val app = context.applicationContext
            if (MusicBridgeCore.isYue2EngineProcess(currentProcessName(app), app.packageName)) {
                error("Yue2Studio must not be created inside :yue2engine")
            }
            appContext = app
            val store = DiagnosticsStore(app).also { diagnosticsStore = it }
            return Yue2Studio(app, store.diagnostics, this).also { studioInstance = it }
        }
    }

    override fun keepAlive(active: Boolean, status: String) {
        val ctx = appContext ?: return
        try {
            val intent = Intent(ctx, LodnarbService::class.java).apply {
                action = LodnarbService.ACTION_MUSIC_KEEPALIVE
                putExtra(LodnarbService.EXTRA_MUSIC_ACTIVE, active)
                putExtra(LodnarbService.EXTRA_STATUS, status)
            }
            if (active) {
                ContextCompat.startForegroundService(ctx, intent)
            } else {
                // Only update/stop if the service may already be running; never start a new foreground service to turn it off.
                ctx.startService(intent)
            }
        } catch (e: IllegalStateException) {
            // Android 12+ refuses foreground start from background (same guard as #153).
            Log.w(TAG, "keepAlive($active) refused by Android: ${e.message}")
        } catch (e: Throwable) {
            Log.w(TAG, "keepAlive($active) failed: ${e.message}")
        }
    }

    override fun admit(kind: Yue2JobKind): String? {
        val wait = admission.admit()
        if (wait != null) {
            val suppressed = synchronized(suppressLock) { suppressAdmitDepth > 0 }
            if (!suppressed) {
                onAdmitAsked?.invoke(wait)
            }
        }
        return wait
    }

    /** Safe on API 27+ (minSdk 27). */
    fun currentProcessName(context: Context): String? {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            return Application.getProcessName()
        }
        return try {
            File("/proc/self/cmdline").readText().trim('\u0000', ' ', '\n', '\r')
        } catch (_: Throwable) {
            val pid = android.os.Process.myPid()
            val am = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            am?.runningAppProcesses?.firstOrNull { it.pid == pid }?.processName
        }
    }
}
