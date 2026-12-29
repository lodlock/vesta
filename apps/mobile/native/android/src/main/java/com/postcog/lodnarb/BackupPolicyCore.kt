package com.postcog.lodnarb

/**
 * Pure JVM backup policy shared by [LodnarbBackupAgent], [LodnarbBackupModule], and JVM unit tests.
 *
 * Defaults are strictly private/offline:
 * - Cloud backup is OFF unless the user explicitly opted in (`cloudBackupOptIn == true`).
 * - An unreadable or missing preference is treated as OFF.
 * - Direct device-to-device transfer stays allowed ONLY when Android explicitly sets
 *   `FLAG_DEVICE_TO_DEVICE_TRANSFER`; otherwise the pass is treated as cloud backup.
 * - Only the main SQLite database (`lodnarb.db` — chats, memories, settings) is ever eligible.
 *   Models, engine files, API keys, tokens, secrets, bug reports, song texts, suspended chats,
 *   and caches are unconditionally excluded in both cloud and device-to-device modes.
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

    /** Android Auto Backup cloud quota per app user (25 MB). */
    const val CLOUD_BACKUP_LIMIT_BYTES: Long = 25L * 1024L * 1024L

    /** Matches `android.app.backup.BackupAgent.FLAG_DEVICE_TO_DEVICE_TRANSFER`. */
    const val FLAG_DEVICE_TO_DEVICE_TRANSFER: Int = 0x0002

    /** Highest `PRAGMA user_version` this build's migrations know how to open safely. */
    const val MAX_KNOWN_SCHEMA_VERSION: Int = 26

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
     * Only the staged or live `lodnarb.db` (chats, memories, settings) is allowed.
     */
    fun isAllowedBackupPath(relativePath: String): Boolean {
        val norm = relativePath.replace('\\', '/').trimStart('/').lowercase()
        if (norm.isEmpty() || norm.contains("..")) return false
        if (NEVER_SEGMENTS.any { norm.startsWith(it) || norm.contains("/$it") }) return false
        if (NEVER_SUBSTRINGS.any { norm.contains(it) }) return false
        return norm == "files/sqlite/lodnarb.db" ||
            norm == "databases/lodnarb.db" ||
            norm == "lodnarb.db"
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
