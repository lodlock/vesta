package com.postcog.lodnarb

import android.app.backup.BackupAgent
import android.app.backup.BackupDataInput
import android.app.backup.BackupDataOutput
import android.app.backup.FullBackupDataOutput
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.os.Build
import android.os.ParcelFileDescriptor
import java.io.File
import java.io.IOException

/**
 * Opt-in `BackupAgent` for LODNARB (brief 046).
 *
 * - Reads the user's cloud-backup switch directly from `SharedPreferences` without starting
 *   React Native or opening `lodnarb.db`. If unreadable, treats the switch as OFF.
 * - Cloud backup with the switch OFF backs up NOTHING.
 * - Direct phone-to-phone transfer (`FLAG_DEVICE_TO_DEVICE_TRANSFER`) remains allowed even
 *   with the switch OFF, using the same strict allow-list (`lodnarb.db` only).
 * - Creates a consistent snapshot (WAL-safe via `VACUUM INTO` on API 30+, passive checkpoint +
 *   copy on older APIs) so the live database is never read mid-write.
 * - Enforces Android's 25 MB cloud backup limit and records status truthfully so the app can
 *   tell the user when there is no backup.
 * - Refuses to overwrite or damage a local database with a restore from a newer schema version.
 */
class LodnarbBackupAgent : BackupAgent() {

    override fun onBackup(
        oldState: ParcelFileDescriptor?,
        data: BackupDataOutput?,
        newState: ParcelFileDescriptor?,
    ) {
        // Full-backup only (`android:fullBackupOnly="true"`).
    }

    override fun onRestore(
        data: BackupDataInput?,
        appVersionCode: Int,
        newState: ParcelFileDescriptor?,
    ) {
        // Full-backup only (`android:fullBackupOnly="true"`).
    }

    override fun onFullBackup(data: FullBackupDataOutput) {
        val optIn = readCloudBackupOptIn(this)
        val decision = BackupPolicyCore.evaluateBackupDecision(optIn, data.transportFlags)
        if (!decision.allowed) {
            recordStatus(this, if (optIn == null) "skipped_unreadable" else "skipped_off", 0L)
            return
        }

        val liveDb = locateDatabase(this)
        if (liveDb == null || !liveDb.isFile) {
            recordStatus(this, "no_database", 0L)
            return
        }

        val stageDir = File(cacheDir, STAGE_DIR_NAME).apply { mkdirs() }
        val stagedDb = File(stageDir, BACKUP_DB_NAME)
        try {
            stagedDb.delete()
            val snapshotOk = createConsistentSnapshot(liveDb, stagedDb)
            if (!snapshotOk || !stagedDb.isFile) {
                recordStatus(this, "snapshot_failed", 0L)
                return
            }
            val sizeBytes = stagedDb.length()
            if (BackupPolicyCore.exceedsSizeLimit(sizeBytes, decision.mode)) {
                recordStatus(this, "too_large", sizeBytes)
                return
            }
            fullBackupFile(stagedDb, data)
            recordStatus(
                this,
                if (decision.mode == BackupPolicyCore.BackupMode.DEVICE_TO_DEVICE) "transferred" else "backed_up",
                sizeBytes,
            )
        } finally {
            stagedDb.delete()
            stageDir.delete()
        }
    }

    override fun onRestoreFile(
        data: ParcelFileDescriptor,
        size: Long,
        destination: File,
        type: Int,
        mode: Long,
        mtime: Long,
    ) {
        val name = destination.name
        if (name != BACKUP_DB_NAME) {
            // Never restore unexpected files, models, secrets, bug reports, or song texts.
            super.onRestoreFile(data, size, File(cacheDir, "backup-discarded"), type, mode, mtime)
            File(cacheDir, "backup-discarded").delete()
            return
        }

        val stageDir = File(cacheDir, STAGE_DIR_NAME).apply { mkdirs() }
        val tempRestored = File(stageDir, "restore-candidate.db")
        try {
            tempRestored.delete()
            super.onRestoreFile(data, size, tempRestored, type, mode, mtime)
            if (!tempRestored.isFile) return

            val restoredVersion = readSchemaVersion(tempRestored)
            if (restoredVersion == null || !BackupPolicyCore.isRestoreSchemaSafe(restoredVersion)) {
                // Newer (or unreadable) schema: keep any existing local DB intact.
                recordStatus(this, "restore_newer_version", tempRestored.length())
                return
            }

            val targetDir = File(filesDir, "SQLite").apply { mkdirs() }
            val targetDb = File(targetDir, BACKUP_DB_NAME)
            // Remove stale WAL/SHM sidecars before replacing the main DB file.
            File(targetDir, "$BACKUP_DB_NAME-wal").delete()
            File(targetDir, "$BACKUP_DB_NAME-shm").delete()
            tempRestored.copyTo(targetDb, overwrite = true)
            recordStatus(this, "restored", targetDb.length())
        } finally {
            tempRestored.delete()
            stageDir.delete()
        }
    }

    private fun createConsistentSnapshot(source: File, dest: File): Boolean {
        return try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                val escaped = dest.absolutePath.replace("'", "''")
                SQLiteDatabase.openDatabase(
                    source.absolutePath,
                    null,
                    SQLiteDatabase.OPEN_READONLY,
                ).use { db ->
                    db.execSQL("VACUUM INTO '$escaped'")
                }
                dest.isFile && dest.length() > 0L
            } else {
                // API 24-29: best-effort passive WAL checkpoint, then copy main file.
                try {
                    SQLiteDatabase.openDatabase(
                        source.absolutePath,
                        null,
                        SQLiteDatabase.OPEN_READWRITE,
                    ).use { db ->
                        db.rawQuery("PRAGMA wal_checkpoint(PASSIVE)", null).close()
                    }
                } catch (_: Throwable) {
                    // Proceed with read-only copy if checkpointing is unavailable.
                }
                source.copyTo(dest, overwrite = true)
                dest.isFile && dest.length() > 0L
            }
        } catch (_: IOException) {
            false
        } catch (_: Throwable) {
            false
        }
    }

    private fun readSchemaVersion(dbFile: File): Int? {
        return try {
            SQLiteDatabase.openDatabase(
                dbFile.absolutePath,
                null,
                SQLiteDatabase.OPEN_READONLY,
            ).use { db ->
                db.version
            }
        } catch (_: Throwable) {
            null
        }
    }

    companion object {
        const val BACKUP_DB_NAME = "lodnarb.db"
        private const val STAGE_DIR_NAME = "backup-stage"

        fun readCloudBackupOptIn(context: Context): Boolean? {
            return try {
                val prefs = context.getSharedPreferences(BackupPolicyCore.PREFS_NAME, Context.MODE_PRIVATE)
                if (!prefs.contains(BackupPolicyCore.KEY_CLOUD_BACKUP_ENABLED)) {
                    false
                } else {
                    prefs.getBoolean(BackupPolicyCore.KEY_CLOUD_BACKUP_ENABLED, false)
                }
            } catch (_: Throwable) {
                null
            }
        }

        fun recordStatus(context: Context, status: String, bytes: Long) {
            try {
                context.getSharedPreferences(BackupPolicyCore.PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putString(BackupPolicyCore.KEY_LAST_STATUS, status)
                    .putLong(BackupPolicyCore.KEY_LAST_BYTES, bytes.coerceAtLeast(0L))
                    .putLong(BackupPolicyCore.KEY_LAST_AT, System.currentTimeMillis())
                    .commit()
            } catch (_: Throwable) {
                // Best-effort status record.
            }
        }

        fun locateDatabase(context: Context): File? {
            val expoPath = File(context.filesDir, "SQLite/$BACKUP_DB_NAME")
            if (expoPath.isFile) return expoPath
            val defaultPath = context.getDatabasePath(BACKUP_DB_NAME)
            if (defaultPath.isFile) return defaultPath
            return null
        }
    }
}
