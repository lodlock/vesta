package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.IOException
import java.nio.file.Files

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
        assertTrue(BackupPolicyCore.isAllowedBackupPath("files/backup-stage/lodnarb.db"))
        assertTrue(BackupPolicyCore.isAllowedBackupPath("lodnarb.db"))

        val forbidden = listOf(
            "files/SQLite/lodnarb.db",
            "databases/lodnarb.db",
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

    @Test fun `scrub policy covers tokens, account links, diagnostics, and device-specific config keys`() {
        assertTrue(BackupPolicyCore.SCRUB_TABLES_DELETE_ALL.contains("mcp_clients"))
        assertTrue(BackupPolicyCore.SCRUB_TABLES_DELETE_ALL.contains("chatgpt_plan_profiles"))
        assertTrue(BackupPolicyCore.SCRUB_COLUMN_NULLS.contains("models" to "resume_token"))
        assertTrue(BackupPolicyCore.SCRUB_CONFIG_EXACT_EXCEPTIONS.contains("assist_max_output_tokens"))
        val sql = BackupPolicyCore.buildConfigScrubSql()
        assertTrue(sql.contains("WHERE ("))
        assertTrue(sql.contains("model_address:"))
        assertTrue(sql.contains("%token%"))
        assertTrue(sql.contains("%secret%"))
        assertTrue(sql.contains("music_active_song"))
        assertTrue(sql.contains("AND key NOT IN ('assist_max_output_tokens')"))
        assertEquals("handed_to_android", BackupPolicyCore.STATUS_HANDED_TO_ANDROID)
        assertEquals(30, BackupPolicyCore.MIN_SUPPORTED_SNAPSHOT_API)
    }

    @Test fun `size limit applies only to cloud backups above 25 MB`() {
        val limit = BackupPolicyCore.CLOUD_BACKUP_LIMIT_BYTES
        assertFalse(BackupPolicyCore.exceedsSizeLimit(limit, BackupPolicyCore.BackupMode.CLOUD))
        assertTrue(BackupPolicyCore.exceedsSizeLimit(limit + 1L, BackupPolicyCore.BackupMode.CLOUD))
        assertFalse(BackupPolicyCore.exceedsSizeLimit(limit + 100_000_000L, BackupPolicyCore.BackupMode.DEVICE_TO_DEVICE))
    }

    @Test fun `restore allows older initialized schemas and refuses version 0 and newer schemas`() {
        assertFalse(BackupPolicyCore.isRestoreSchemaSafe(0))
        assertTrue(BackupPolicyCore.isRestoreSchemaSafe(1))
        assertTrue(BackupPolicyCore.isRestoreSchemaSafe(BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION))
        assertFalse(BackupPolicyCore.isRestoreSchemaSafe(BackupPolicyCore.MAX_KNOWN_SCHEMA_VERSION + 1))
        assertFalse(BackupPolicyCore.isRestoreSchemaSafe(-1))
    }

    @Test fun `C1 safe restore preserves old DB and WAL when candidate is empty, damaged, interrupted, or rename fails`() {
        val root = Files.createTempDirectory("lodnarb-c1-restore-").toFile()
        try {
            val targetDir = File(root, "SQLite").apply { mkdirs() }
            val oldDb = File(targetDir, "lodnarb.db").apply { writeText("OLD_CHATS_MAIN") }
            val oldWal = File(targetDir, "lodnarb.db-wal").apply { writeText("OLD_CHATS_WAL") }
            val oldShm = File(targetDir, "lodnarb.db-shm").apply { writeText("OLD_CHATS_SHM") }

            fun assertOldIntact() {
                assertEquals("OLD_CHATS_MAIN", oldDb.readText())
                assertEquals("OLD_CHATS_WAL", oldWal.readText())
                assertEquals("OLD_CHATS_SHM", oldShm.readText())
                assertFalse(File(targetDir, "lodnarb.db.restore-tmp").exists())
            }

            // 1. Empty candidate file.
            val emptyFile = File(root, "empty.db").apply { writeBytes(ByteArray(0)) }
            assertFalse(BackupPolicyCore.installRestoredDatabase(emptyFile, targetDir, validateCandidate = { true }))
            assertOldIntact()

            // 2. Damaged / failed quick_check candidate.
            val damagedFile = File(root, "damaged.db").apply { writeText("CORRUPT") }
            assertFalse(BackupPolicyCore.installRestoredDatabase(damagedFile, targetDir, validateCandidate = { false }))
            assertOldIntact()

            // 3. Copy interrupted mid-write (e.g. disk full).
            val validFile = File(root, "valid.db").apply { writeText("NEW_CHATS_BACKUP") }
            assertFalse(
                BackupPolicyCore.installRestoredDatabase(
                    validFile,
                    targetDir,
                    validateCandidate = { true },
                    copyAction = { _, dest ->
                        dest.writeText("PARTIAL")
                        throw IOException("ENOSPC")
                    },
                ),
            )
            assertOldIntact()

            // 4. Rename of staged file into place fails -> rolls back entire old DB + WAL + SHM set.
            assertFalse(
                BackupPolicyCore.installRestoredDatabase(
                    validFile,
                    targetDir,
                    validateCandidate = { true },
                    renameAction = { src, dst ->
                        if (src.name == "lodnarb.db.restore-tmp") false else src.renameTo(dst)
                    },
                ),
            )
            assertOldIntact()

            // 5. Valid swap succeeds, removes old sidecars and backups.
            assertTrue(BackupPolicyCore.installRestoredDatabase(validFile, targetDir, validateCandidate = { true }))
            assertEquals("NEW_CHATS_BACKUP", oldDb.readText())
            assertFalse(oldWal.exists())
            assertFalse(oldShm.exists())
            assertFalse(File(targetDir, "lodnarb.db.pre-restore").exists())
        } finally {
            root.deleteRecursively()
        }
    }
}
