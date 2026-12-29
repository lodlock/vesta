package com.postcog.lodnarb

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFocusRequest
import android.media.AudioManager
import android.media.MediaPlayer
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.WritableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File

/**
 * Small Android `MediaPlayer` bridge for playing LODNARB's generated songs.
 * Supports play, pause, seek, position, stop, and audio focus. No extra package needed.
 *
 * Scoped strictly to files inside `noBackupFilesDir/music/outputs/`.
 */
class LodnarbMusicPlayerModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbMusicPlayer"

    private val mainHandler = Handler(Looper.getMainLooper())
    private val audioManager: AudioManager?
        get() = reactApplicationContext.getSystemService(Context.AUDIO_SERVICE) as? AudioManager

    private var player: MediaPlayer? = null
    private var currentSongId: String? = null
    private var currentPath: String? = null
    private var prepared = false
    private var isPlayingState = false
    private var focusRequest: AudioFocusRequest? = null
    private var hasFocus = false
    private var tickScheduled = false
    private var listenerCount = 0

    private val focusListener = AudioManager.OnAudioFocusChangeListener { focusChange ->
        mainHandler.post {
            when (focusChange) {
                AudioManager.AUDIOFOCUS_LOSS -> stopInternal()
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT -> pauseInternal()
                AudioManager.AUDIOFOCUS_LOSS_TRANSIENT_CAN_DUCK -> {
                    player?.setVolume(DUCK_VOLUME, DUCK_VOLUME)
                }
                AudioManager.AUDIOFOCUS_GAIN -> {
                    player?.setVolume(1.0f, 1.0f)
                }
            }
        }
    }

    private val tickRunnable = object : Runnable {
        override fun run() {
            tickScheduled = false
            val p = player
            if (p != null && prepared && isPlayingState) {
                emitState()
                scheduleTick()
            }
        }
    }

    @ReactMethod
    fun addListener(eventName: String) {
        listenerCount++
    }

    @ReactMethod
    fun removeListeners(count: Int) {
        listenerCount = (listenerCount - count).coerceAtLeast(0)
    }

    @ReactMethod
    fun play(path: String, songId: String, promise: Promise) {
        mainHandler.post {
            try {
                val file = resolveMusicOutputFile(path)
                if (file == null) {
                    promise.reject("MUSIC_PLAYER_ERROR", "Song file not found or outside music outputs.")
                    return@post
                }

                // Resume the same prepared song if it is paused.
                val existing = player
                if (existing != null && prepared && currentSongId == songId && currentPath == file.path) {
                    if (!requestAudioFocus()) {
                        promise.reject("MUSIC_PLAYER_ERROR", "Could not acquire audio focus.")
                        return@post
                    }
                    existing.start()
                    isPlayingState = true
                    emitState()
                    scheduleTick()
                    promise.resolve(null)
                    return@post
                }

                releasePlayer()
                if (!requestAudioFocus()) {
                    promise.reject("MUSIC_PLAYER_ERROR", "Could not acquire audio focus.")
                    return@post
                }

                val next = MediaPlayer().apply {
                    setAudioAttributes(
                        AudioAttributes.Builder()
                            .setUsage(AudioAttributes.USAGE_MEDIA)
                            .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                            .build(),
                    )
                    setDataSource(file.path)
                    setOnPreparedListener { mp ->
                        if (player !== mp) return@setOnPreparedListener
                        prepared = true
                        mp.start()
                        isPlayingState = true
                        emitState()
                        scheduleTick()
                        promise.resolve(null)
                    }
                    setOnCompletionListener { mp ->
                        if (player !== mp) return@setOnCompletionListener
                        isPlayingState = false
                        cancelTick()
                        try {
                            mp.seekTo(0)
                        } catch (_: Throwable) {}
                        abandonAudioFocus()
                        emitState()
                    }
                    setOnErrorListener { mp, what, extra ->
                        if (player !== mp) return@setOnErrorListener true
                        releasePlayer()
                        abandonAudioFocus()
                        emitState()
                        try {
                            promise.reject("MUSIC_PLAYER_ERROR", "Playback error ($what/$extra).")
                        } catch (_: Throwable) {
                            // Promise may already have settled after prepare.
                        }
                        true
                    }
                }
                player = next
                currentSongId = songId
                currentPath = file.path
                prepared = false
                isPlayingState = false
                next.prepareAsync()
            } catch (e: Exception) {
                releasePlayer()
                abandonAudioFocus()
                emitState()
                promise.reject("MUSIC_PLAYER_ERROR", e.message ?: "Could not play song.", e)
            }
        }
    }

    @ReactMethod
    fun pause(promise: Promise) {
        mainHandler.post {
            pauseInternal()
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun seek(positionSeconds: Double, promise: Promise) {
        mainHandler.post {
            val p = player
            if (p != null && prepared) {
                val targetMs = (positionSeconds * 1000.0).toInt().coerceIn(0, p.duration.coerceAtLeast(0))
                try {
                    p.seekTo(targetMs)
                } catch (_: Throwable) {}
                emitState()
            }
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun position(promise: Promise) {
        mainHandler.post {
            promise.resolve(buildStateMap())
        }
    }

    @ReactMethod
    fun stop(promise: Promise) {
        mainHandler.post {
            stopInternal()
            promise.resolve(null)
        }
    }

    override fun invalidate() {
        mainHandler.post {
            stopInternal()
        }
        super.invalidate()
    }

    private fun pauseInternal() {
        val p = player
        if (p != null && prepared && isPlayingState) {
            try {
                p.pause()
            } catch (_: Throwable) {}
        }
        isPlayingState = false
        cancelTick()
        abandonAudioFocus()
        emitState()
    }

    private fun stopInternal() {
        releasePlayer()
        abandonAudioFocus()
        emitState()
    }

    private fun releasePlayer() {
        cancelTick()
        val p = player
        player = null
        prepared = false
        isPlayingState = false
        currentSongId = null
        currentPath = null
        if (p != null) {
            try {
                p.reset()
            } catch (_: Throwable) {}
            try {
                p.release()
            } catch (_: Throwable) {}
        }
    }

    private fun scheduleTick() {
        if (tickScheduled) return
        tickScheduled = true
        mainHandler.postDelayed(tickRunnable, TICK_INTERVAL_MS)
    }

    private fun cancelTick() {
        if (!tickScheduled) return
        mainHandler.removeCallbacks(tickRunnable)
        tickScheduled = false
    }

    private fun requestAudioFocus(): Boolean {
        val am = audioManager ?: return true
        val res = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val req = focusRequest ?: AudioFocusRequest.Builder(AudioManager.AUDIOFOCUS_GAIN)
                .setAudioAttributes(
                    AudioAttributes.Builder()
                        .setUsage(AudioAttributes.USAGE_MEDIA)
                        .setContentType(AudioAttributes.CONTENT_TYPE_MUSIC)
                        .build(),
                )
                .setOnAudioFocusChangeListener(focusListener)
                .build()
                .also { focusRequest = it }
            am.requestAudioFocus(req)
        } else {
            @Suppress("DEPRECATION")
            am.requestAudioFocus(focusListener, AudioManager.STREAM_MUSIC, AudioManager.AUDIOFOCUS_GAIN)
        }
        hasFocus = res == AudioManager.AUDIOFOCUS_REQUEST_GRANTED
        return hasFocus
    }

    private fun abandonAudioFocus() {
        if (!hasFocus) return
        val am = audioManager
        if (am != null) {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                focusRequest?.let { am.abandonAudioFocusRequest(it) }
            } else {
                @Suppress("DEPRECATION")
                am.abandonAudioFocus(focusListener)
            }
        }
        hasFocus = false
    }

    private fun resolveMusicOutputFile(rawPath: String): File? {
        val stripped = if (rawPath.startsWith("file://")) rawPath.removePrefix("file://") else rawPath
        val file = try {
            File(stripped).canonicalFile
        } catch (_: Throwable) {
            return null
        }
        if (!file.isFile) return null
        val allowedRoot = File(reactApplicationContext.noBackupFilesDir, "music/outputs").canonicalFile
        return if (file.path.startsWith(allowedRoot.path + File.separator)) file else null
    }

    private fun buildStateMap(): WritableMap = Arguments.createMap().apply {
        val p = player
        val songId = currentSongId
        if (songId != null) putString("songId", songId) else putNull("songId")
        putBoolean("playing", isPlayingState && p != null && prepared)
        if (p != null && prepared) {
            val pos = try { p.currentPosition.coerceAtLeast(0) / 1000.0 } catch (_: Throwable) { 0.0 }
            val dur = try { p.duration.coerceAtLeast(0) / 1000.0 } catch (_: Throwable) { 0.0 }
            putDouble("positionSeconds", pos)
            putDouble("durationSeconds", dur)
        } else {
            putDouble("positionSeconds", 0.0)
            putDouble("durationSeconds", 0.0)
        }
    }

    private fun emitState() {
        if (listenerCount <= 0 || !reactApplicationContext.hasActiveReactInstance()) return
        reactApplicationContext
            .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
            .emit(EVENT_PLAYBACK, buildStateMap())
    }

    companion object {
        const val EVENT_PLAYBACK = "LodnarbMusicPlayback"
        private const val TICK_INTERVAL_MS = 250L
        private const val DUCK_VOLUME = 0.25f
    }
}
