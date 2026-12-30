package com.postcog.lodnarb

import android.app.Activity
import android.app.ActivityManager
import android.app.ApplicationExitInfo
import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.net.Uri
import android.os.BatteryManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PersistableBundle
import android.os.PowerManager
import android.os.Process
import android.os.StatFs
import android.os.SystemClock
import com.facebook.react.bridge.ActivityEventListener
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.BaseActivityEventListener
import com.facebook.react.bridge.LifecycleEventListener
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File

/** What a bug report needs from Android (lib/native/bug-reports.ts). It has no network code. */
class LodnarbBugReportModule(private val context: ReactApplicationContext) :
    ReactContextBaseJavaModule(context),
    LifecycleEventListener,
    SensorEventListener {
    private class Save(val text: String, val promise: Promise)

    private var saving: Save? = null
    private val clock = Handler(Looper.getMainLooper())
    private val shakeCore = ShakeReportCore()
    private var sensorManager: SensorManager? = null
    private var accelerometer: Sensor? = null
    private var shakeRegistered = false

    private val picked: ActivityEventListener = object : BaseActivityEventListener() {
        override fun onActivityResult(activity: Activity, requestCode: Int, resultCode: Int, data: Intent?) {
            if (requestCode != REQUEST_SAVE) return
            val save = saving ?: return
            saving = null
            val uri = data?.data
            if (resultCode != Activity.RESULT_OK || uri == null) save.promise.resolve(false)
            else Thread({ write(uri, save) }, "bug-report-save").start()
        }
    }

    init {
        context.addActivityEventListener(picked)
        context.addLifecycleEventListener(this)
    }

    override fun invalidate() {
        stopShakeSensor()
        context.removeLifecycleEventListener(this)
        context.removeActivityEventListener(picked)
        clock.removeCallbacksAndMessages(null)
        super.invalidate()
    }

    override fun onHostResume() {
        shakeCore.updateState(foreground = true, locked = isKeyguardLocked())
        syncShakeSensor()
    }

    override fun onHostPause() {
        shakeCore.updateState(foreground = false)
        syncShakeSensor()
    }

    override fun onHostDestroy() {
        shakeCore.updateState(foreground = false)
        syncShakeSensor()
    }

    private fun isKeyguardLocked(): Boolean =
        (context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked == true

    private fun syncShakeSensor() {
        if (shakeCore.shouldListen) startShakeSensor() else stopShakeSensor()
    }

    private fun startShakeSensor() {
        if (shakeRegistered) return
        val mgr = sensorManager ?: (context.getSystemService(Context.SENSOR_SERVICE) as? SensorManager)
            ?.also { sensorManager = it } ?: return
        val sensor = accelerometer ?: mgr.getDefaultSensor(Sensor.TYPE_ACCELEROMETER)
            ?.also { accelerometer = it } ?: return
        shakeRegistered = mgr.registerListener(this, sensor, SensorManager.SENSOR_DELAY_GAME)
    }

    private fun stopShakeSensor() {
        if (!shakeRegistered) return
        runCatching { sensorManager?.unregisterListener(this) }
        shakeRegistered = false
    }

    override fun onSensorChanged(event: SensorEvent) {
        if (event.sensor.type != Sensor.TYPE_ACCELEROMETER) return
        val locked = isKeyguardLocked()
        if (locked != shakeCore.locked) {
            shakeCore.updateState(locked = locked)
            if (locked) {
                syncShakeSensor()
                return
            }
        }
        val tsMs = event.timestamp / 1_000_000L
        if (shakeCore.onSample(event.values[0], event.values[1], event.values[2], tsMs)) {
            if (!isKeyguardLocked() && context.hasActiveReactInstance()) {
                context
                    .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                    .emit(EVENT_SHAKE_REPORT, null)
            }
        }
    }

    override fun onAccuracyChanged(sensor: Sensor?, accuracy: Int) = Unit

    @ReactMethod
    fun setShakeReport(enabled: Boolean, sensitivity: String) {
        clock.post {
            shakeCore.updateState(
                enabled = enabled,
                locked = isKeyguardLocked(),
                sensitivity = ShakeReportCore.Sensitivity.fromId(sensitivity),
            )
            syncShakeSensor()
        }
    }

    @ReactMethod
    fun setShakePromptOpen(open: Boolean) {
        clock.post {
            shakeCore.setPromptOpen(open, SystemClock.elapsedRealtimeNanos() / 1_000_000L)
        }
    }

    @ReactMethod
    fun addListener(eventName: String) = Unit

    @ReactMethod
    fun removeListeners(count: Int) = Unit

    override fun getName() = "LodnarbBugReport"

    override fun getConstants(): Map<String, Any> = mapOf("noBackupDir" to context.noBackupFilesDir.path)

    @ReactMethod
    fun phoneState(promise: Promise) {
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val battery = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        val storage = runCatching { StatFs(context.filesDir.path) }.getOrNull()
        promise.resolve(Arguments.createMap().apply {
            putString("androidVersion", Build.VERSION.RELEASE)
            putInt("sdk", Build.VERSION.SDK_INT)
            putString("abi", Build.SUPPORTED_ABIS.firstOrNull())
            if (storage == null) putNull("freeStorageMb") else putDouble("freeStorageMb", storage.availableBytes / MB)
            if (storage == null) putNull("totalStorageMb") else putDouble("totalStorageMb", storage.totalBytes / MB)
            val heat = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) power?.currentThermalStatus else null
            putString("heat", heat?.let { HEAT.getOrNull(it) ?: "status $it" })
            val percent = battery?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.takeIf { it in 0..100 }
            if (percent == null) putNull("batteryPercent") else putInt("batteryPercent", percent)
            if (battery == null) putNull("charging") else putBoolean("charging", battery.isCharging)
            if (power == null) putNull("powerSave") else putBoolean("powerSave", power.isPowerSaveMode)
        })
    }

    /** The figures of the overlay, about once per second. Runs on the module thread and only reads. */
    @ReactMethod
    fun liveState(promise: Promise) {
        val power = context.getSystemService(Context.POWER_SERVICE) as? PowerManager
        val manager = context.getSystemService(Context.BATTERY_SERVICE) as? BatteryManager
        // Android keeps the last battery message; no receiver stays registered.
        val battery = runCatching { context.registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) }.getOrNull()
        val memory = runCatching {
            ActivityManager.MemoryInfo().also { (context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(it) }
        }.getOrNull()
        val heat = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) power?.currentThermalStatus else null
        // NaN when asked too often or not supported.
        val headroom = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) power?.getThermalHeadroom(0) else null
        val tenths = battery?.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, Int.MIN_VALUE)?.takeIf { it != Int.MIN_VALUE }
        val microamps = manager?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CURRENT_NOW)?.takeIf { it != Int.MIN_VALUE }
        val percent = manager?.getIntProperty(BatteryManager.BATTERY_PROPERTY_CAPACITY)?.takeIf { it in 0..100 }
        promise.resolve(Arguments.createMap().apply {
            putString("heat", heat?.let { HEAT.getOrNull(it) ?: "status $it" })
            putNumber("headroom", headroom?.takeIf { it.isFinite() }?.toDouble())
            putNumber("batteryC", tenths?.let { it / 10.0 })
            putNumber("batteryPercent", percent?.toDouble())
            putNumber("batteryMa", microamps?.let { it / 1000.0 })
            putNumber("freeMemoryMb", memory?.let { it.availMem / MB })
            putNumber("appMemoryMb", ownMemoryMb())
            putDouble("appCpuMs", Process.getElapsedCpuTime().toDouble())
            putInt("cores", Runtime.getRuntime().availableProcessors())
            putNumber("gpuPct", gpuPercent())
            putNumber("freeStorageMb", runCatching { StatFs(context.filesDir.path).availableBytes / MB }.getOrNull())
        })
    }

    /** Free memory, after a wait. The wait is here because JavaScript timers stand still in the background. */
    @ReactMethod
    fun memoryState(delayMs: Double, promise: Promise) {
        clock.postDelayed({
            val memory = runCatching {
                ActivityManager.MemoryInfo().also { (context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager).getMemoryInfo(it) }
            }.getOrNull()
            promise.resolve(memory?.let {
                Arguments.createMap().apply {
                    putDouble("availableMb", it.availMem / MB)
                    putDouble("thresholdMb", it.threshold / MB)
                }
            })
        }, delayMs.toLong().coerceIn(0, 3_600_000))
    }

    private fun WritableMap.putNumber(key: String, value: Double?) {
        if (value == null) putNull(key) else putDouble(key, value)
    }

    private fun ownMemoryMb(): Double? = runCatching {
        File("/proc/self/status").useLines { lines -> lines.first { it.startsWith("VmRSS:") } }
            .filter(Char::isDigit).toDouble() / 1024
    }.getOrNull()

    /** Adreno only, and most phones do not let an app read it. */
    private fun gpuPercent(): Double? = runCatching {
        File("/sys/class/kgsl/kgsl-3d0/gpu_busy_percentage").readText().filter(Char::isDigit).toDouble()
    }.getOrNull()

    @ReactMethod
    fun appExits(max: Double, promise: Promise) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.R) return promise.resolve(null)
        try {
            val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
            val list = Arguments.createArray()
            for (exit in manager.getHistoricalProcessExitReasons(context.packageName, 0, max.toInt())) {
                // Only the app's own process; a helper process ending is not the app ending.
                if (exit.processName != context.packageName) continue
                list.pushMap(Arguments.createMap().apply {
                    putDouble("at", exit.timestamp.toDouble())
                    putString("reason", reasonName(exit.reason))
                    putInt("status", exit.status)
                    putInt("importance", exit.importance)
                    if (exit.pss > 0) putDouble("memoryMb", exit.pss / 1024.0) else putNull("memoryMb")
                    putString("description", exit.description)
                })
            }
            promise.resolve(list)
        } catch (e: Exception) {
            promise.reject("BUG_REPORT_EXITS", e.message, e)
        }
    }

    @ReactMethod
    fun copySensitive(label: String, text: String, promise: Promise) {
        try {
            val clip = ClipData.newPlainText(label, text)
            // Keeps the text out of Android's clipboard preview. The name is fixed, so it is also
            // set below Android 13, where some keyboards read it.
            clip.description.extras = PersistableBundle().apply { putBoolean(SENSITIVE, true) }
            (context.getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager).setPrimaryClip(clip)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("BUG_REPORT_COPY", e.message, e)
        }
    }

    @ReactMethod
    fun saveText(fileName: String, mimeType: String, text: String, promise: Promise) {
        val activity = context.currentActivity
            ?: return promise.reject("BUG_REPORT_SAVE", "LODNARB is not in the foreground.")
        // If Android dropped the result of an earlier picker, end it as "not saved" so a new save works.
        saving?.let { previous ->
            saving = null
            previous.promise.resolve(false)
        }
        saving = Save(text, promise)
        try {
            activity.startActivityForResult(
                Intent(Intent.ACTION_CREATE_DOCUMENT)
                    .addCategory(Intent.CATEGORY_OPENABLE)
                    .setType(mimeType)
                    .putExtra(Intent.EXTRA_TITLE, fileName),
                REQUEST_SAVE,
            )
        } catch (e: ActivityNotFoundException) {
            saving = null
            promise.reject("BUG_REPORT_SAVE", "This phone has no file picker.")
        } catch (e: Exception) {
            saving = null
            promise.reject("BUG_REPORT_SAVE", e.message ?: "Could not open the file picker.", e)
        }
    }

    private fun write(uri: Uri, save: Save) {
        try {
            val stream = context.contentResolver.openOutputStream(uri, "wt")
                ?: throw java.io.IOException("The chosen place cannot be written to.")
            stream.use { it.write(save.text.toByteArray(Charsets.UTF_8)) }
            save.promise.resolve(true)
        } catch (e: Exception) {
            save.promise.reject("BUG_REPORT_SAVE", e.message, e)
        }
    }

    companion object {
        private const val REQUEST_SAVE = 0x4C42
        private const val EVENT_SHAKE_REPORT = "lodnarbShakeReport"
        private const val MB = 1024.0 * 1024.0
        /** ClipDescription.EXTRA_IS_SENSITIVE, named only from Android 13 on. */
        private const val SENSITIVE = "android.content.extra.IS_SENSITIVE"
        private val HEAT = listOf("none", "light", "moderate", "severe", "critical", "emergency", "shutdown")

        internal fun reasonName(reason: Int): String = when (reason) {
            ApplicationExitInfo.REASON_CRASH -> "crash"
            ApplicationExitInfo.REASON_CRASH_NATIVE -> "native_crash"
            ApplicationExitInfo.REASON_ANR -> "not_responding"
            ApplicationExitInfo.REASON_LOW_MEMORY -> "low_memory"
            ApplicationExitInfo.REASON_SIGNALED -> "signal"
            ApplicationExitInfo.REASON_EXCESSIVE_RESOURCE_USAGE -> "too_many_resources"
            ApplicationExitInfo.REASON_INITIALIZATION_FAILURE -> "start_failed"
            ApplicationExitInfo.REASON_EXIT_SELF -> "ended_itself"
            ApplicationExitInfo.REASON_USER_REQUESTED -> "user_request"
            else -> "other_$reason"
        }
    }
}
