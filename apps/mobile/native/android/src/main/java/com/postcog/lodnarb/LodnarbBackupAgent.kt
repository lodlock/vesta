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
 * Opt-in `BackupAgent` for LODNARB (briefs 046 & 048).
 *
 * - Reads the user's cloud-backup switch directly from `SharedPreferences` without starting
 *   React Native or opening `lodnarb.db`. If unreadable, treats the switch as OFF.
 * - Cloud backup with the switch OFF backs up NOTHING.
 * - Direct phone-to-phone transfer (`FLAG_DEVICE_TO_DEVICE_TRANSFER`) remains allowed even
 *   with the switch OFF, using the same scrubbing and strict allow-list.
 * - Stages the snapshot under `filesDir/backup-stage/lodnarb.db` (NOT `cacheDir`, because
 *   Android's `BackupAgent.fullBackupFile()` silently skips `cache`, `code_cache`, `no_backup`,
 *   and `lib`!), removes it immediately after handoff, and cleans leftovers on startup.
 * - Uses `VACUUM INTO` on Android 11+ (API 30+); refuses to make an unsafe partial copy on
 *   older Android versions.
 * - Scrubs all access tokens, resume tokens, account links, diagnostic events, and ephemeral
 *   device state from the COPY (leaving the live DB untouched), then runs `VACUUM` so deleted
 *   bytes are removed from free pages.
 * - Records `"handed_to_android"` / `"transferred_handed_to_android"` honestly because
 *   `fullBackupFile()` returns void and cannot prove upload completion.
 * - Refuses to overwrite or damage a local database with a restore from a newer schema version.
 */
class LodnarbBackupAgent : BackupAgent() {

    override fun onCreate() {
        super.onCreate()
        recoverOrphanedPreRestore(this)
        cleanupStageDir(this)
    }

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

        if (Build.VERSION.SDK_INT < BackupPolicyCore.MIN_SUPPORTED_SNAPSHOT_API) {
            recordStatus(this, BackupPolicyCore.STATUS_UNSUPPORTED_ANDROID, 0L)
            return
        }

        val liveDb = locateDatabase(this)
        if (liveDb == null || !liveDb.isFile) {
            recordStatus(this, "no_database", 0L)
            return
        }

        val stageDir = File(filesDir, BackupPolicyCore.STAGE_DIR_NAME).apply { mkdirs() }
        val stagedDb = File(stageDir, BackupPolicyCore.BACKUP_DB_NAME)
        try {
            stagedDb.delete()
            if (!createConsistentSnapshot(liveDb, stagedDb)) {
                recordStatus(this, "snapshot_failed", 0L)
                return
            }
            if (!scrubAndVacuumSnapshot(stagedDb)) {
                recordStatus(this, "scrub_failed", 0L)
                return
            }
            val sizeBytes = stagedDb.length()
            if (sizeBytes <= 0L) {
                recordStatus(this, "snapshot_failed", 0L)
                return
            }
            if (BackupPolicyCore.exceedsSizeLimit(sizeBytes, decision.mode)) {
                recordStatus(this, "too_large", sizeBytes)
                return
            }
            fullBackupFile(stagedDb, data)
            val status = if (decision.mode == BackupPolicyCore.BackupMode.DEVICE_TO_DEVICE) {
                BackupPolicyCore.STATUS_TRANSFERRED_HANDED
            } else {
                BackupPolicyCore.STATUS_HANDED_TO_ANDROID
            }
            recordStatus(this, status, sizeBytes)
        } finally {
            cleanupStageDir(this)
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
        val isExpectedBackupFile = destination.name == BackupPolicyCore.BACKUP_DB_NAME &&
            (destination.parentFile?.name == BackupPolicyCore.STAGE_DIR_NAME ||
                destination.parentFile?.name == "SQLite")
        if (!isExpectedBackupFile) {
            // Never restore unexpected files, models, secrets, bug reports, or song texts.
            val discard = File(cacheDir, "backup-discarded")
            super.onRestoreFile(data, size, discard, type, mode, mtime)
            discard.delete()
            return
        }

        val stageDir = File(filesDir, BackupPolicyCore.STAGE_DIR_NAME).apply { mkdirs() }
        val tempRestored = File(stageDir, "restore-candidate.db")
        try {
            tempRestored.delete()
            super.onRestoreFile(data, size, tempRestored, type, mode, mtime)
            if (!tempRestored.isFile) return

            val targetDir = File(filesDir, "SQLite")
            val installed = BackupPolicyCore.installRestoredDatabase(
                candidate = tempRestored,
                targetDir = targetDir,
                validateCandidate = ::validateRestoreCandidate,
            )
            if (!installed) {
                recordStatus(this, "restore_rejected", tempRestored.length())
                return
            }
            recordStatus(this, "restored", File(targetDir, BackupPolicyCore.BACKUP_DB_NAME).length())
        } finally {
            tempRestored.delete()
            cleanupStageDir(this)
        }
    }

    /**
     * Takes a consistent WAL-safe snapshot using `VACUUM INTO` (API 30+).
     * Opens read-write so SQLite can coordinate WAL readers cleanly without modifying user data;
     * any error returns `false` so a failure can never look like success.
     */
    private fun createConsistentSnapshot(source: File, dest: File): Boolean {
        return try {
            val escaped = dest.absolutePath.replace("'", "''")
            SQLiteDatabase.openDatabase(
                source.absolutePath,
                null,
                SQLiteDatabase.OPEN_READWRITE,
            ).use { db ->
                db.execSQL("VACUUM INTO '$escaped'")
            }
            dest.isFile && dest.length() > 0L
        } catch (_: IOException) {
            false
        } catch (_: Throwable) {
            false
        }
    }

    /**
     * Removes secrets, access tokens, resume tokens, account links, diagnostic logs, and
     * device-specific state from the COPY, then runs `VACUUM` so deleted data cannot linger
     * in SQLite free pages. The live database is never touched.
     */
    private fun scrubAndVacuumSnapshot(copy: File): Boolean {
        return try {
            SQLiteDatabase.openDatabase(
                copy.absolutePath,
                null,
                SQLiteDatabase.OPEN_READWRITE,
            ).use { db ->
                db.beginTransaction()
                try {
                    for (table in BackupPolicyCore.SCRUB_TABLES_DELETE_ALL) {
                        if (tableExists(db, table)) {
                            db.execSQL("DELETE FROM \"$table\"")
                        }
                    }
                    for ((table, col) in BackupPolicyCore.SCRUB_COLUMN_NULLS) {
                        if (tableExists(db, table) && columnExists(db, table, col)) {
                            db.execSQL("UPDATE \"$table\" SET \"$col\" = NULL")
                        }
                    }
                    if (tableExists(db, "config")) {
                        db.execSQL(BackupPolicyCore.buildConfigScrubSql())
                    }
                    db.setTransactionSuccessful()
                } finally {
                    db.endTransaction()
                }
                // VACUUM must run outside a transaction to reclaim free pages completely.
                db.execSQL("VACUUM")
            }
            // Remove any sidecars created while scrubbing so only the single DB file is backed up.
            File(copy.parentFile, "${copy.name}-wal").delete()
            File(copy.parentFile, "${copy.name}-shm").delete()
            File(copy.parentFile, "${copy.name}-journal").delete()
            copy.isFile && copy.length() > 0L
        } catch (_: Throwable) {
            false
        }
    }

    private fun tableExists(db: SQLiteDatabase, table: String): Boolean =
        db.rawQuery(
            "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1",
            arrayOf(table),
        ).use { it.moveToFirst() }

    private fun columnExists(db: SQLiteDatabase, table: String, column: String): Boolean =
        db.rawQuery("PRAGMA table_info(\"$table\")", null).use { c ->
            val nameIdx = c.getColumnIndex("name")
            if (nameIdx < 0) return false
            while (c.moveToNext()) {
                if (c.getString(nameIdx) == column) return true
            }
            false
        }

    /**
     * Verifies a restored backup DB before replacing any local file:
     * - SQLite `PRAGMA quick_check` returns `"ok"`
     * - schema version is strictly `1..MAX_KNOWN_SCHEMA_VERSION` (rejects empty version-0 files)
     * - core `messages` table exists
     */
    private fun validateRestoreCandidate(dbFile: File): Boolean {
        return try {
            SQLiteDatabase.openDatabase(
                dbFile.absolutePath,
                null,
                SQLiteDatabase.OPEN_READONLY,
            ).use { db ->
                if (!BackupPolicyCore.isRestoreSchemaSafe(db.version)) return false
                if (!tableExists(db, "messages")) return false
                val checkOk = db.rawQuery("PRAGMA quick_check", null).use { c ->
                    c.moveToFirst() && c.count == 1 && "ok".equals(c.getString(0), ignoreCase = true)
                }
                checkOk
            }
        } catch (_: Throwable) {
            false
        }
    }

    companion object {
        /** Shared DB integrity check used by both restore validation and `.pre-restore` recovery. */
        fun isDatabaseSound(dbFile: File): Boolean {
            return try {
                SQLiteDatabase.openDatabase(
                    dbFile.absolutePath,
                    null,
                    SQLiteDatabase.OPEN_READONLY,
                ).use { db ->
                    if (!BackupPolicyCore.isRestoreSchemaSafe(db.version)) return false
                    val hasMessages = db.rawQuery(
                        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'messages' LIMIT 1",
                        null,
                    ).use { it.moveToFirst() }
                    if (!hasMessages) return false
                    db.rawQuery("PRAGMA quick_check", null).use { c ->
                        c.moveToFirst() && c.count == 1 && "ok".equals(c.getString(0), ignoreCase = true)
                    }
                }
            } catch (_: Throwable) {
                false
            }
        }

        /** Recovers any `.pre-restore` set left behind if Android killed the app mid-swap. */
        internal fun recoverOrphanedPreRestore(context: Context): BackupPolicyCore.PreRestoreRecovery {
            return try {
                val targetDir = File(context.filesDir, "SQLite")
                BackupPolicyCore.recoverPreRestoreIfNeeded(
                    targetDir = targetDir,
                    isMainDbSound = ::isDatabaseSound,
                )
            } catch (_: Throwable) {
                BackupPolicyCore.PreRestoreRecovery.FAILED_KEPT_BACKUPS
            }
        }

        fun cleanupStageDir(context: Context) {
            try {
                val stageDir = File(context.filesDir, BackupPolicyCore.STAGE_DIR_NAME)
                if (stageDir.exists()) stageDir.deleteRecursively()
            } catch (_: Throwable) {
                // Best-effort cleanup.
            }
        }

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
            val expoPath = File(context.filesDir, "SQLite/${BackupPolicyCore.BACKUP_DB_NAME}")
            if (expoPath.isFile) return expoPath
            val defaultPath = context.getDatabasePath(BackupPolicyCore.BACKUP_DB_NAME)
            if (defaultPath.isFile) return defaultPath
            return null
        }
    }
}
