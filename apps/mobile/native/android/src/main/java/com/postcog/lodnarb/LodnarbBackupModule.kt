package com.postcog.lodnarb

import android.app.backup.BackupManager
import android.content.Context
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import java.io.File

/**
 * React Native bridge (`LodnarbBackup`) for the opt-in Android cloud backup setting.
 * Writes directly to `SharedPreferences` (`commit()`) so [LodnarbBackupAgent] reads the
 * value without starting React Native or opening `lodnarb.db`.
 */
class LodnarbBackupModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbBackup"

    override fun initialize() {
        super.initialize()
        // Recover any interrupted restore before SQLite is opened, then delete leftover staged copies.
        LodnarbBackupAgent.recoverOrphanedPreRestore(reactApplicationContext)
        LodnarbBackupAgent.cleanupStageDir(reactApplicationContext)
    }

    @ReactMethod
    fun getStatus(promise: Promise) {
        try {
            val prefs = reactApplicationContext.getSharedPreferences(
                BackupPolicyCore.PREFS_NAME,
                Context.MODE_PRIVATE,
            )
            val enabled = prefs.getBoolean(BackupPolicyCore.KEY_CLOUD_BACKUP_ENABLED, false)
            val lastStatus = prefs.getString(BackupPolicyCore.KEY_LAST_STATUS, null)
            val lastBytes = prefs.getLong(BackupPolicyCore.KEY_LAST_BYTES, 0L)
            val lastAt = prefs.getLong(BackupPolicyCore.KEY_LAST_AT, 0L)
            val dbBytes = databaseTotalBytes()

            promise.resolve(Arguments.createMap().apply {
                putBoolean("cloudBackupEnabled", enabled)
                if (lastStatus != null) putString("lastStatus", lastStatus) else putNull("lastStatus")
                putDouble("lastBytes", lastBytes.toDouble())
                putDouble("lastAt", lastAt.toDouble())
                putDouble("limitBytes", BackupPolicyCore.CLOUD_BACKUP_LIMIT_BYTES.toDouble())
                putDouble("databaseBytes", dbBytes.toDouble())
            })
        } catch (e: Exception) {
            promise.reject("BACKUP_STATUS_ERROR", e.message, e)
        }
    }

    @ReactMethod
    fun setCloudBackupEnabled(enabled: Boolean, promise: Promise) {
        try {
            val ok = reactApplicationContext
                .getSharedPreferences(BackupPolicyCore.PREFS_NAME, Context.MODE_PRIVATE)
                .edit()
                .putBoolean(BackupPolicyCore.KEY_CLOUD_BACKUP_ENABLED, enabled)
                .commit()
            if (!ok) {
                promise.reject("BACKUP_SAVE_ERROR", "Could not save backup preference.")
                return
            }
            if (enabled) {
                try {
                    BackupManager.dataChanged(reactApplicationContext.packageName)
                } catch (_: Throwable) {
                    // Best-effort notification to Android BackupManager.
                }
            }
            promise.resolve(enabled)
        } catch (e: Exception) {
            promise.reject("BACKUP_SAVE_ERROR", e.message, e)
        }
    }

    private fun databaseTotalBytes(): Long {
        val db = LodnarbBackupAgent.locateDatabase(reactApplicationContext) ?: return 0L
        val wal = File(db.parentFile, "${db.name}-wal")
        val dbLen = if (db.isFile) db.length() else 0L
        val walLen = if (wal.isFile) wal.length() else 0L
        return dbLen + walLen
    }
}
