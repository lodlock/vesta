package com.postcog.lodnarb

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
     * Older databases migrate forward cleanly. A database written by a newer version
     * of the app must never be overwritten or downgraded.
     */
    fun isRestoreSchemaSafe(restoredVersion: Int, currentMaxVersion: Int = MAX_KNOWN_SCHEMA_VERSION): Boolean =
        restoredVersion in 0..currentMaxVersion
}
