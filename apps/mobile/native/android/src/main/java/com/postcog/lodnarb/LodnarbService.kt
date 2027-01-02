package com.postcog.lodnarb

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log

/** Pure JVM handle so wake-lock lifecycle can be unit tested without Android. */
internal interface WakeLockHandle {
    val isHeld: Boolean
    fun acquire(timeoutMs: Long)
    fun release()
}

/**
 * Holds a bounded partial wake lock while music keep-alive is active.
 * Idempotent on repeated on/off calls and always safe to call on destroy.
 */
internal class MusicWakeLockController(
    private val handle: WakeLockHandle,
    val maxHoldMs: Long = DEFAULT_MAX_HOLD_MS,
) {
    companion object {
        /** Upper bound (45 min) so a stuck generation cannot hold the CPU awake indefinitely. */
        const val DEFAULT_MAX_HOLD_MS: Long = 45L * 60L * 1000L
    }

    fun setActive(active: Boolean) {
        if (active) {
            if (!handle.isHeld) {
                handle.acquire(maxHoldMs)
            }
        } else {
            release()
        }
    }

    fun release() {
        if (handle.isHeld) {
            handle.release()
        }
    }
}

/** Pure JVM foreground state shared by chat, music, and engine module jobs. */
internal class ModuleForegroundState {
    var chatActive: Boolean = false
        private set
    var musicActive: Boolean = false
        private set
    var moduleActive: Boolean = false
        private set
    var moduleStatus: String? = null
        private set
    var progressPercent: Int = -1
        private set
    var canCancel: Boolean = false
        private set

    fun setChat(active: Boolean) {
        chatActive = active
    }

    fun setMusic(active: Boolean, status: String?) {
        musicActive = active
        if (!active && status == null) return
    }

    fun setModule(active: Boolean, status: String?, progress: Int, canCancel: Boolean) {
        moduleActive = active
        moduleStatus = if (active) status else null
        progressPercent = if (!active || progress < 0) -1 else progress.coerceAtMost(100)
        this.canCancel = active && canCancel
    }

    fun shouldStayForeground(): Boolean = chatActive || musicActive || moduleActive

    /** Brief 089 (5): Module-only foreground jobs must not trigger START_STICKY restart after kill. */
    fun shouldRestartSticky(): Boolean = chatActive || musicActive

    fun displayStatus(chatStatus: String, musicStatus: String?): String = when {
        moduleActive && !moduleStatus.isNullOrBlank() -> moduleStatus!!
        musicActive && !musicStatus.isNullOrBlank() -> musicStatus
        else -> chatStatus
    }
}

class LodnarbService : Service() {

    companion object {
        const val NOTIFICATION_ID = 1
        const val CHANNEL_ID = "lodnarb_service"
        const val ACTION_UPDATE_STATUS = "com.postcog.lodnarb.UPDATE_STATUS"
        const val ACTION_STOP_CHAT = "com.postcog.lodnarb.STOP_CHAT"
        const val ACTION_MUSIC_KEEPALIVE = "com.postcog.lodnarb.MUSIC_KEEPALIVE"
        const val ACTION_MODULE_KEEPALIVE = "com.postcog.lodnarb.MODULE_KEEPALIVE"
        const val ACTION_MODULE_CANCEL = "com.postcog.lodnarb.MODULE_CANCEL"
        const val EXTRA_STATUS = "status"
        const val EXTRA_MUSIC_ACTIVE = "music_active"
        const val EXTRA_MODULE_ACTIVE = "module_active"
        const val EXTRA_MODULE_PROGRESS = "module_progress"
        const val EXTRA_MODULE_CAN_CANCEL = "module_can_cancel"
    }

    // Whether we've already promoted ourselves to a foreground service. The first
    // onStartCommand MUST call startForeground (within a few seconds) or Android
    // crashes the process. A status-only intent can be the very first one the OS
    // delivers (e.g. a START_STICKY restart, or updateNotification racing the
    // initial start), so we must startForeground there too before notify().
    private var isForeground = false
    private val fgState = ModuleForegroundState()
    private var chatActive = false
    private var musicActive = false
    private var chatStatus: String = "LODNARB is ready"
    private var musicStatus: String? = null
    private var musicWakeLock: MusicWakeLockController? = null

    private fun getMusicWakeLock(): MusicWakeLockController? {
        musicWakeLock?.let { return it }
        return try {
            val pm = getSystemService(PowerManager::class.java) ?: return null
            val wl = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lodnarb:music-keepalive").apply {
                setReferenceCounted(false)
            }
            val handle = object : WakeLockHandle {
                override val isHeld: Boolean
                    get() = wl.isHeld

                override fun acquire(timeoutMs: Long) {
                    wl.acquire(timeoutMs)
                }

                override fun release() {
                    if (wl.isHeld) wl.release()
                }
            }
            MusicWakeLockController(handle).also { musicWakeLock = it }
        } catch (e: Throwable) {
            Log.w("LodnarbService", "Could not create music wake lock: ${e.message}")
            null
        }
    }

    private fun setMusicWakeLockActive(active: Boolean) {
        try {
            if (active) {
                getMusicWakeLock()?.setActive(true)
            } else {
                musicWakeLock?.release()
            }
        } catch (e: SecurityException) {
            Log.w("LodnarbService", "WAKE_LOCK permission missing for music keep-alive")
        } catch (e: Throwable) {
            Log.w("LodnarbService", "Music wake lock update($active) failed: ${e.message}")
        }
    }

    override fun onCreate() {
        super.onCreate()
        createNotificationChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val action = intent?.action
        val status = intent?.getStringExtra(EXTRA_STATUS)

        when (action) {
            ACTION_MODULE_CANCEL -> {
                sendBroadcast(Intent(ACTION_MODULE_CANCEL).setPackage(packageName))
                return START_NOT_STICKY
            }
            ACTION_MODULE_KEEPALIVE -> {
                val active = intent.getBooleanExtra(EXTRA_MODULE_ACTIVE, false)
                val progress = intent.getIntExtra(EXTRA_MODULE_PROGRESS, -1)
                val canCancel = intent.getBooleanExtra(EXTRA_MODULE_CAN_CANCEL, false)
                fgState.setModule(active, status ?: if (active) "Running module..." else null, progress, canCancel)
                setMusicWakeLockActive(active || musicActive)
                if (!fgState.shouldStayForeground() && !musicActive && !chatActive) {
                    setMusicWakeLockActive(false)
                    if (isForeground) stopForeground(STOP_FOREGROUND_REMOVE)
                    isForeground = false
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            ACTION_MUSIC_KEEPALIVE -> {
                val active = intent.getBooleanExtra(EXTRA_MUSIC_ACTIVE, false)
                musicActive = active
                fgState.setMusic(active, status)
                musicStatus = if (active) (status ?: musicStatus ?: "Making music...") else null
                setMusicWakeLockActive(active || fgState.moduleActive)
                if (!musicActive && !chatActive && !fgState.moduleActive) {
                    setMusicWakeLockActive(false)
                    if (isForeground) stopForeground(STOP_FOREGROUND_REMOVE)
                    isForeground = false
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            ACTION_STOP_CHAT -> {
                chatActive = false
                fgState.setChat(false)
                if (!musicActive && !fgState.moduleActive) {
                    if (isForeground) stopForeground(STOP_FOREGROUND_REMOVE)
                    isForeground = false
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            else -> {
                chatActive = true
                fgState.setChat(true)
                if (status != null) chatStatus = status
            }
        }

        val display = fgState.displayStatus(chatStatus, musicStatus)

        if (!isForeground) {
            // Always go foreground on the first start, using the status as the
            // initial text if one was provided.
            // Android restarts a sticky service by itself, often while the app is in the
            // background, and then refuses this call (ForegroundServiceStartNotAllowedException,
            // an IllegalStateException). There is no model to keep then: end quietly instead of
            // taking the app down (BUGS #153). The next app start starts the service again.
            try {
                startForegroundCompat(display)
            } catch (e: IllegalStateException) {
                Log.w("LodnarbService", "not allowed to run in the foreground now")
                setMusicWakeLockActive(false)
                stopSelf()
                return START_NOT_STICKY
            }
        } else {
            // Already foreground — just refresh the notification text.
            updateNotification(display)
        }

        return if (action == ACTION_MODULE_KEEPALIVE && !fgState.shouldRestartSticky()) {
            START_NOT_STICKY
        } else {
            START_STICKY
        }
    }

    private fun startForegroundCompat(status: String) {
        val notification = buildNotification(status)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            startForeground(
                NOTIFICATION_ID,
                notification,
                ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
            )
        } else {
            startForeground(NOTIFICATION_ID, notification)
        }
        isForeground = true
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onTaskRemoved(rootIntent: Intent?) {
        // Brief 089 (5): Clear a module-only notification if the user swipes the app away.
        if (fgState.moduleActive && !fgState.shouldRestartSticky()) {
            fgState.setModule(false, null, -1, false)
            setMusicWakeLockActive(false)
            if (isForeground) stopForeground(STOP_FOREGROUND_REMOVE)
            isForeground = false
            stopSelf()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        setMusicWakeLockActive(false)
        if (isForeground) {
            stopForeground(STOP_FOREGROUND_REMOVE)
            isForeground = false
        }
        if (!chatActive && !musicActive) {
            try {
                getSystemService(NotificationManager::class.java)?.cancel(NOTIFICATION_ID)
            } catch (_: Throwable) {}
        }
        super.onDestroy()
    }

    private fun createNotificationChannel() {
        val channel = NotificationChannel(
            CHANNEL_ID,
            "LODNARB Service",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            description = "Keeps LODNARB's AI model loaded in memory"
            setShowBadge(false)
        }
        val manager = getSystemService(NotificationManager::class.java)
        manager.createNotificationChannel(channel)
    }

    private fun buildNotification(status: String): Notification {
        val builder = Notification.Builder(this, CHANNEL_ID)
            .setContentTitle("LODNARB")
            .setContentText(status)
            .setSmallIcon(R.drawable.ic_lodnarb_notification)
            .setOngoing(true)

        // Tapping the notification reopens the app. Guard against a null launch
        // intent (some restricted profiles) so notification building never crashes.
        val launchIntent = packageManager.getLaunchIntentForPackage(packageName)
        if (launchIntent != null) {
            val pendingIntent = PendingIntent.getActivity(
                this, 0, launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            builder.setContentIntent(pendingIntent)
        }

        if (fgState.moduleActive && fgState.progressPercent in 0..100) {
            builder.setProgress(100, fgState.progressPercent, false)
        } else if (fgState.moduleActive) {
            builder.setProgress(0, 0, true)
        }
        if (fgState.canCancel) {
            val cancelIntent = Intent(this, LodnarbService::class.java).apply {
                action = ACTION_MODULE_CANCEL
            }
            val cancelPending = PendingIntent.getService(
                this, 1, cancelIntent,
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
            )
            val actionObj = Notification.Action.Builder(null, "Cancel", cancelPending).build()
            builder.addAction(actionObj)
        }

        return builder.build()
    }

    private fun updateNotification(status: String) {
        val notification = buildNotification(status)
        val manager = getSystemService(NotificationManager::class.java)
        manager.notify(NOTIFICATION_ID, notification)
    }
}
