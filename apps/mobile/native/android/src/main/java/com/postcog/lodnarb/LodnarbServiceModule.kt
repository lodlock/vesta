package com.postcog.lodnarb

import android.content.Intent
import androidx.core.content.ContextCompat
import com.facebook.react.bridge.*

class LodnarbServiceModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbServiceModule"

    @ReactMethod
    fun startService(promise: Promise) {
        try {
            val intent = Intent(reactApplicationContext, LodnarbService::class.java)
            ContextCompat.startForegroundService(reactApplicationContext, intent)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("START_SERVICE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun stopService(promise: Promise) {
        try {
            val intent = Intent(reactApplicationContext, LodnarbService::class.java).apply {
                action = LodnarbService.ACTION_STOP_CHAT
            }
            reactApplicationContext.startService(intent)
            promise.resolve(null)
        } catch (e: IllegalStateException) {
            // Service not running or background start disallowed; fall back to plain stopService.
            try {
                reactApplicationContext.stopService(Intent(reactApplicationContext, LodnarbService::class.java))
                promise.resolve(null)
            } catch (inner: Exception) {
                promise.reject("STOP_SERVICE_ERROR", inner.message, inner)
            }
        } catch (e: Exception) {
            promise.reject("STOP_SERVICE_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun updateNotification(status: String, promise: Promise) {
        try {
            val intent = Intent(reactApplicationContext, LodnarbService::class.java).apply {
                action = LodnarbService.ACTION_UPDATE_STATUS
                putExtra(LodnarbService.EXTRA_STATUS, status)
            }
            // Use startForegroundService so that if the OS had killed the service,
            // this re-delivery still promotes it to foreground (the service calls
            // startForeground on its first onStartCommand). Plain startService here
            // would throw on Android 8+ when the app is backgrounded.
            ContextCompat.startForegroundService(reactApplicationContext, intent)
            promise.resolve(null)
        } catch (e: Exception) {
            promise.reject("UPDATE_NOTIFICATION_ERROR", e.message, e)
        }
    }
}
