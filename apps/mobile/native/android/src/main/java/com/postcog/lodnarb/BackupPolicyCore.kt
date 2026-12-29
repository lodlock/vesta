package com.postcog.lodnarb

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException

/**
 * Pure JVM backup policy shared by [LodnarbBackupAgent], [LodnarbBackupModule], and JVM unit tests.
 *
 * Defaults are strictly private/offline:
 * - Cloud backup is OFF unless the user explicitly opted in (`cloudBackupOptIn == true`).
 * - An unreadable or missing preference is treated as OFF.
 * - Direct device-to-device transfer stays allowed ONLY when Android explicitly sets
 *   `FLAG_DEVICE_TO_DEVICE_TRANSFER`; otherwise the pass is treated as cloud backup.
 * - Only the scrubbed snapshot at `files/backup-stage/lodnarb.db` (chats, memories, settings)
 *   is ever handed to Android (`fullBackupFile()` silently skips `cache`, `code_cache`,
 *   `no_backup`, and `lib`!).
 * - All secrets, access tokens, resume tokens, account links, diagnostic logs, and ephemeral
 *   device state are removed from the backup copy (and `VACUUM`ed out of free pages) before
 *   handoff, for both cloud backup and device-to-device transfer.
 *
 * Designed around [BackupScope] so future tiered privacy sets (PRIVACY_LEVELS.md) can gate
 * individual parts without redesigning the agent.
 */
internal object BackupPolicyCore {
    const val PREFS_NAME = "lodnarb_backup_prefs"
    const val KEY_CLOUD_BACKUP_ENABLED = "cloud_backup_enabled"
    const val KEY_LAST_STATUS = "last_backup_status"
    const val KEY_LAST_BYTES = "last_backup_bytes"
    const val KEY_LAST_AT = "last_backup_at"

    const val STAGE_DIR_NAME = "backup-stage"
    const val BACKUP_DB_NAME = "lodnarb.db"
    const val BACKUP_STAGE_RELATIVE_PATH = "files/$STAGE_DIR_NAME/$BACKUP_DB_NAME"

    /** Android Auto Backup cloud quota per app user (25 MB). */
    const val CLOUD_BACKUP_LIMIT_BYTES: Long = 25L * 1024L * 1024L

    /** Matches `android.app.backup.BackupAgent.FLAG_DEVICE_TO_DEVICE_TRANSFER`. */
    const val FLAG_DEVICE_TO_DEVICE_TRANSFER: Int = 0x0002

    /** Highest `PRAGMA user_version` this build's migrations know how to open safely. */
    const val MAX_KNOWN_SCHEMA_VERSION: Int = 26

    /** Minimum Android API where SQLite `VACUUM INTO` is guaranteed for consistent WAL snapshots. */
    const val MIN_SUPPORTED_SNAPSHOT_API: Int = 30

    /** Truthful statuses: `fullBackupFile` returns void, so never claim cloud upload finished. */
    const val STATUS_HANDED_TO_ANDROID = "handed_to_android"
    const val STATUS_TRANSFERRED_HANDED = "transferred_handed_to_android"
    const val STATUS_UNSUPPORTED_ANDROID = "unsupported_android_version"

    /**
     * Exact list of tables/columns/config keys scrubbed from the backup COPY before `VACUUM`.
     * Verified against `database.ts` by `lib/native/__tests__/backup.test.ts`.
     */
    val SCRUB_TABLES_DELETE_ALL: List<String> = listOf(
        "mcp_clients",
        "chatgpt_plan_profiles",
        "chatgpt_plan_models",
        "diagnostic_events",
        "running_answers",
    )

    val SCRUB_COLUMN_NULLS: List<Pair<String, String>> = listOf(
        "models" to "resume_token",
    )

    val SCRUB_CONFIG_EXACT_KEYS: List<String> = listOf(
        "music_active_song",
        "bigmoe_model_hashes",
        "npu_window",
        "live_figures",
        "app_ends",
        "chatgpt_plan_active_profile",
        "mcp_enabled",
        "mcp_bind_lan",
        "download_retry",
    )

    val SCRUB_CONFIG_PREFIXES: List<String> = listOf(
        "model_address:",
    )

    val SCRUB_CONFIG_PATTERNS: List<String> = listOf(
        "%token%",
        "%secret%",
        "%apikey%",
        "%api_key%",
        "%password%",
        "%credential%",
        "%oauth%",
        "%cookie%",
        "%bearer%",
    )

    /**
     * Exact harmless config keys that match a broad scrub pattern (e.g. `%token%`)
     * and must be preserved across backup/restore.
     */
    val SCRUB_CONFIG_EXACT_EXCEPTIONS: List<String> = listOf(
        "assist_max_output_tokens",
    )

    /** Logical data scopes ready for future per-set privacy rules (PRIVACY_LEVELS.md). */
    enum class BackupScope {
        CHATS,
        MEMORIES,
        SETTINGS,
    }

    enum class BackupMode {
        CLOUD,
        DEVICE_TO_DEVICE,
    }

    data class BackupDecision(
        val allowed: Boolean,
        val mode: BackupMode,
        val reason: String,
    )

    fun isDeviceToDevice(transportFlags: Int): Boolean =
        (transportFlags and FLAG_DEVICE_TO_DEVICE_TRANSFER) != 0

    fun evaluateBackupDecision(
        cloudBackupOptIn: Boolean?,
        transportFlags: Int,
        scope: BackupScope = BackupScope.CHATS,
    ): BackupDecision {
        // Scope hook reserved for future privacy levels; today all three share the single switch.
        val _scope = scope
        if (isDeviceToDevice(transportFlags)) {
            return BackupDecision(allowed = true, mode = BackupMode.DEVICE_TO_DEVICE, reason = "device_to_device")
        }
        return when (cloudBackupOptIn) {
            true -> BackupDecision(allowed = true, mode = BackupMode.CLOUD, reason = "opt_in")
            false -> BackupDecision(allowed = false, mode = BackupMode.CLOUD, reason = "opt_out")
            null -> BackupDecision(allowed = false, mode = BackupMode.CLOUD, reason = "unreadable_setting")
        }
    }

    private val NEVER_SEGMENTS = listOf(
        "no_backup/",
        "cache/",
        "code_cache/",
        "files/models/",
        "files/bigmoe/",
        "files/music/",
        "files/vulkan/",
        "files/router/",
        "shared_prefs/",
    )

    private val NEVER_SUBSTRINGS = listOf(
        "secret",
        "token",
        "apikey",
        "api_key",
        "oauth",
        "credential",
        "bug-reports.db",
        "music-texts.db",
        "model-hashes",
        ".gguf",
        ".bckp",
        ".aar",
        ".so",
    )

    /**
     * Strict allow-list + deny-list for relative paths inside the app data directory.
     * Only the scrubbed snapshot `files/backup-stage/lodnarb.db` (or restored `lodnarb.db`)
     * is allowed. `cache/`, `code_cache/`, `no_backup/`, and raw un-scrubbed DB paths are rejected.
     */
    fun isAllowedBackupPath(relativePath: String): Boolean {
        val norm = relativePath.replace('\\', '/').trimStart('/').lowercase()
        if (norm.isEmpty() || norm.contains("..")) return false
        if (NEVER_SEGMENTS.any { norm.startsWith(it) || norm.contains("/$it") }) return false
        if (NEVER_SUBSTRINGS.any { norm.contains(it) }) return false
        return norm == BACKUP_STAGE_RELATIVE_PATH.lowercase() || norm == BACKUP_DB_NAME
    }

    /** Builds the `DELETE FROM config WHERE ...` statement for scrubbing secret/device keys. */
    fun buildConfigScrubSql(): String {
        val clauses = mutableListOf<String>()
        if (SCRUB_CONFIG_EXACT_KEYS.isNotEmpty()) {
            val quoted = SCRUB_CONFIG_EXACT_KEYS.joinToString(", ") { "'$it'" }
            clauses.add("key IN ($quoted)")
        }
        for (prefix in SCRUB_CONFIG_PREFIXES) {
            clauses.add("key LIKE '$prefix%'")
        }
        for (pattern in SCRUB_CONFIG_PATTERNS) {
            clauses.add("lower(key) LIKE '$pattern'")
        }
        val where = "(${clauses.joinToString(" OR ")})"
        if (SCRUB_CONFIG_EXACT_EXCEPTIONS.isEmpty()) {
            return "DELETE FROM config WHERE $where"
        }
        val excluded = SCRUB_CONFIG_EXACT_EXCEPTIONS.joinToString(", ") { "'$it'" }
        return "DELETE FROM config WHERE $where AND key NOT IN ($excluded)"
    }

    /** Cloud backup fails above Android's 25 MB limit; device-to-device transfer does not. */
    fun exceedsSizeLimit(
        bytes: Long,
        mode: BackupMode,
        limitBytes: Long = CLOUD_BACKUP_LIMIT_BYTES,
    ): Boolean = mode == BackupMode.CLOUD && bytes > limitBytes

    /**
     * Older initialized databases migrate forward cleanly. Version 0 (empty/uninitialized file)
     * and databases written by a newer version of the app are always refused.
     */
    fun isRestoreSchemaSafe(restoredVersion: Int, currentMaxVersion: Int = MAX_KNOWN_SCHEMA_VERSION): Boolean =
        restoredVersion in 1..currentMaxVersion

    private fun copyAndSync(source: File, dest: File) {
        FileInputStream(source).use { input ->
            FileOutputStream(dest).use { output ->
                val buf = ByteArray(64 * 1024)
                while (true) {
                    val n = input.read(buf)
                    if (n <= 0) break
                    output.write(buf, 0, n)
                }
                output.flush()
                output.fd.sync()
            }
        }
    }

    enum class PreRestoreRecovery {
        NONE,
        RESTORED_OLD_SET,
        CLEANED_LEFTOVERS,
        FAILED_KEPT_BACKUPS,
    }

    private val DB_SIDECARS = listOf("", "-wal", "-shm", "-journal")

    /**
     * Recovers an interrupted `installRestoredDatabase` before the database is opened (or in
     * `BackupAgent.onCreate`).
     * - If the main DB is missing and any `.pre-restore` file exists: moves the whole `.pre-restore`
     *   set (`db`, `-wal`, `-shm`, `-journal`) back. Never deletes a `.pre-restore` file while the
     *   main DB is missing.
     * - If the main DB exists and passes `isMainDbSound`: deletes leftover `.pre-restore` and
     *   `.restore-tmp` files.
     * - Otherwise leaves all `.pre-restore` backups untouched.
     */
    fun recoverPreRestoreIfNeeded(
        targetDir: File,
        dbName: String = BACKUP_DB_NAME,
        isMainDbSound: (File) -> Boolean,
        renameAction: (File, File) -> Boolean = { src, dst -> src.renameTo(dst) },
    ): PreRestoreRecovery {
        if (!targetDir.isDirectory) return PreRestoreRecovery.NONE
        val targetDb = File(targetDir, dbName)
        val tempNext = File(targetDir, "$dbName.restore-tmp")
        val backups = DB_SIDECARS.mapNotNull { suffix ->
            val backup = File(targetDir, "$dbName$suffix.pre-restore")
            if (backup.exists()) File(targetDir, "$dbName$suffix") to backup else null
        }

        if (backups.isEmpty()) {
            // Even with no .pre-restore files, a stray .restore-tmp can be safely removed if the main DB is present.
            if (targetDb.exists() && tempNext.exists()) {
                tempNext.delete()
                return PreRestoreRecovery.CLEANED_LEFTOVERS
            }
            return PreRestoreRecovery.NONE
        }

        if (!targetDb.exists()) {
            var allRestored = true
            for ((orig, backup) in backups) {
                if (!orig.exists() && !renameAction(backup, orig)) {
                    allRestored = false
                }
            }
            return if (allRestored) {
                PreRestoreRecovery.RESTORED_OLD_SET
            } else {
                PreRestoreRecovery.FAILED_KEPT_BACKUPS
            }
        }

        // Main DB exists: clean leftovers ONLY if it is verified sound.
        if (isMainDbSound(targetDb)) {
            tempNext.delete()
            for ((_, backup) in backups) {
                backup.delete()
            }
            return PreRestoreRecovery.CLEANED_LEFTOVERS
        }
        return PreRestoreRecovery.FAILED_KEPT_BACKUPS
    }

    /**
     * Atomically replaces `<targetDir>/<dbName>` with a verified backup candidate:
     * 1. Recovers any orphaned `.pre-restore` set first (never deletes backups if main DB is missing).
     * 2. Rejects empty or invalid candidates without touching existing files.
     * 3. Copies beside the target (`<dbName>.restore-tmp`) and fsyncs.
     * 4. Moves the existing file set (DB + `-wal`/`-shm`/`-journal`) to `.pre-restore`.
     * 5. Renames the staged file into place; rolls back the entire old set on any failure.
     */
    fun installRestoredDatabase(
        candidate: File,
        targetDir: File,
        dbName: String = BACKUP_DB_NAME,
        validateCandidate: (File) -> Boolean,
        copyAction: (File, File) -> Unit = ::copyAndSync,
        renameAction: (File, File) -> Boolean = { src, dst -> src.renameTo(dst) },
    ): Boolean {
        // Protect any interrupted earlier restore BEFORE checking/deleting any .pre-restore file.
        val pre = recoverPreRestoreIfNeeded(
            targetDir = targetDir,
            dbName = dbName,
            isMainDbSound = validateCandidate,
            renameAction = renameAction,
        )
        if (pre == PreRestoreRecovery.FAILED_KEPT_BACKUPS) return false

        if (!candidate.isFile || candidate.length() <= 0L) return false
        if (!validateCandidate(candidate)) return false

        targetDir.mkdirs()
        val tempNext = File(targetDir, "$dbName.restore-tmp")
        val targetDb = File(targetDir, dbName)

        // Stage beside target and fsync before touching any existing file.
        try {
            tempNext.delete()
            copyAction(candidate, tempNext)
            if (!tempNext.isFile || tempNext.length() <= 0L) {
                tempNext.delete()
                return false
            }
        } catch (_: Throwable) {
            tempNext.delete()
            return false
        }

        // Move the full existing set aside so rollback preserves WAL/SHM messages too.
        val movedOld = mutableListOf<Pair<File, File>>()
        try {
            for (suffix in DB_SIDECARS) {
                val orig = File(targetDir, "$dbName$suffix")
                if (!orig.exists()) continue
                val backup = File(targetDir, "$dbName$suffix.pre-restore")
                if (backup.exists()) {
                    throw IOException("Refusing to overwrite existing backup ${backup.name}.")
                }
                if (!renameAction(orig, backup)) {
                    throw IOException("Could not move existing ${orig.name} aside.")
                }
                movedOld.add(orig to backup)
            }
            if (!renameAction(tempNext, targetDb)) {
                throw IOException("Could not rename staged backup into place.")
            }
        } catch (_: Throwable) {
            tempNext.delete()
            for ((orig, backup) in movedOld.asReversed()) {
                if (backup.exists() && !orig.exists()) {
                    renameAction(backup, orig)
                }
            }
            return false
        }

        // Swap succeeded: clean up old backups.
        for ((_, backup) in movedOld) {
            backup.delete()
        }
        return true
    }
}
