package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class BackupPolicyCoreTest {
    @Test fun `cloud backup requires explicit opt-in and treats unreadable as off`() {
        val off = BackupPolicyCore.evaluateBackupDecision(cloudBackupOptIn = false, transportFlags = 0)
        assertFalse(off.allowed)
        assertEquals(BackupPolicyCore.BackupMode.CLOUD, off.mode)

        val unreadable = BackupPolicyCore.evaluateBackupDecision(cloudBackupOptIn = null, transportFlags = 0)
        assertFalse(unreadable.allowed)
        assertEquals(BackupPolicyCore.BackupMode.CLOUD, unreadable.mode)
        assertEquals("unreadable_setting", unreadable.reason)

        val on = BackupPolicyCore.evaluateBackupDecision(cloudBackupOptIn = true, transportFlags = 0)
        assertTrue(on.allowed)
        assertEquals(BackupPolicyCore.BackupMode.CLOUD, on.mode)
    }

    @Test fun `device-to-device transfer stays allowed when explicitly flagged`() {
        val transfer = BackupPolicyCore.evaluateBackupDecision(
            cloudBackupOptIn = false,
            transportFlags = BackupPolicyCore.FLAG_DEVICE_TO_DEVICE_TRANSFER,
        )
        assertTrue(transfer.allowed)
        assertEquals(BackupPolicyCore.BackupMode.DEVICE_TO_DEVICE, transfer.mode)

        // Unknown flags without D2D bit must be treated as cloud backup.
        val unknownFlag = BackupPolicyCore.evaluateBackupDecision(
            cloudBackupOptIn = false,
            transportFlags = 0x0001,
        )
        assertFalse(unknownFlag.allowed)
        assertEquals(BackupPolicyCore.BackupMode.CLOUD, unknownFlag.mode)
    }

    @Test fun `never-list rejects markers for models, engines, secrets, bug reports, song texts, suspended chats, and caches`() {
        assertTrue(BackupPolicyCore.isAllowedBackupPath("files/SQLite/lodnarb.db"))
        assertTrue(BackupPolicyCore.isAllowedBackupPath("databases/lodnarb.db"))
        assertTrue(BackupPolicyCore.isAllowedBackupPath("lodnarb.db"))

        val forbidden = listOf(
            "files/models/MARKER_MODEL.gguf",
            "lib/arm64-v8a/libbestagon-bigmoe-server.so",
            "no_backup/bigmoe/state/MARKER_CHAT.bckp",
            "no_backup/music-texts.db",
            "no_backup/bug-reports.db",
            "no_backup/music/models/YuE2-3B-Q5_K_M.gguf",
            "shared_prefs/lodnarb_secrets.xml",
            "files/MARKER_API_KEY_SECRET.json",
            "files/oauth_token.txt",
            "cache/backup-stage/lodnarb.db",
            "code_cache/anything.bin",
            "files/SQLite/lodnarb.db-wal",
            "files/SQLite/../no_backup/music-texts.db",
        )
        for (path in forbidden) {
            assertFalse("Expected forbidden: $path", BackupPolicyCore.isAllowedBackupPath(path))
        }
    }

    @Test fun `size limit applies only to cloud backups above 25 MB`() {
        val limit = BackupPolicyCore.CLOUD_BACKUP_LIMIT_BYTES
        assertFalse(BackupPolicyCore.exceedsSizeLimit(limit, BackupPolicyCore.BackupMode.CLOUD))
        assertTrue(BackupPolicyCore.exceedsSizeLimit(limit + 1L, BackupPolicyCore.BackupMode.CLOUD))
        assertFalse(BackupPolicyCore.exceedsSizeLimit(limit + 100_000_000L, BackupPolicyCore.BackupMode.DEVICE_TO_DEVICE))
    }

    @Test fun `restore allows older schemas and refuses newer schemas`() {
        assertTrue(BackupPolicyCore.isRestoreSchemaSafe(1))
        assertTrue(BackupPolicyCore.isRestoreSchemaSafe(BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION))
        assertFalse(BackupPolicyCore.isRestoreSchemaSafe(BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION + 1))
        assertFalse(BackupPolicyCore.isRestoreSchemaSafe(-1))
    }
}
