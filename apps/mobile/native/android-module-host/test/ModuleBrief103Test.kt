package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ModuleBrief103Test {

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun writeManifest(verDir: File, id: String, version: String) {
        val mf = File(verDir, "manifest.json")
        mf.parentFile?.mkdirs()
        mf.writeText(
            """{"schemaVersion":1,"id":"$id","version":"$version","abiMajor":2,"abiMinor":1,"entryLibrary":"lib/a.so","loadOrder":[],"licenseSpdx":"MIT","licenseFile":"LICENSE","files":[]}""",
        )
    }

    private fun cleanup(dir: File) {
        dir.walkBottomUp().forEach { it.setWritable(true) }
        dir.deleteRecursively()
    }

    @Test
    fun promoteStagingRestoresOldVersionWhenMovingNewFails() {
        val root = tempRoot("lodnarb_103_restore_")
        val id = "lodnarb.test.swap"
        try {
            val oldFile = File(root, "$id/versions/1.0.0/lib/a.so")
            oldFile.parentFile.mkdirs()
            oldFile.writeText("OLD_GOOD")
            val newFile = File(root, "$id/.staging/1.0.0/lib/a.so")
            newFile.parentFile.mkdirs()
            newFile.writeText("NEW_VERSION")

            var threw = false
            var moves = 0
            try {
                ModuleFileInstaller.promoteStagingWithMove(root, id, "1.0.0") { from, to ->
                    moves += 1
                    if (moves == 2) {
                        // Fail when moving the new staging folder into versions/.
                        throw java.io.IOException("simulated move failure")
                    }
                    Files.move(from.toPath(), to.toPath())
                }
            } catch (_: java.io.IOException) {
                threw = true
            }
            assertTrue("Expected simulated move failure to propagate", threw)
            assertTrue("Old version must be restored after failed move", oldFile.isFile)
            assertEquals("OLD_GOOD", oldFile.readText())
            assertTrue("New staging folder must still exist", newFile.isFile)
            assertFalse("Backup folder must be cleaned up on restore", File(root, "$id/.backup-1.0.0").exists())
        } finally {
            cleanup(root)
        }
    }

    @Test
    fun cleanupStaleStagingRestoresOrRemovesLeftoverBackupFolders() {
        val root = tempRoot("lodnarb_103_backup_")
        val id = "lodnarb.test.bak"
        try {
            // Case 1: kill after moving old aside, before moving new in -> restore backup.
            val bakOnly = File(root, "$id/.backup-1.0.0/lib/a.so")
            bakOnly.parentFile.mkdirs()
            bakOnly.writeText("OLD_SAVED")
            writeManifest(File(root, "$id/.backup-1.0.0"), id, "1.0.0")

            ModuleFileInstaller.cleanupStaleStaging(root)
            assertFalse("Backup should be restored and gone", File(root, "$id/.backup-1.0.0").exists())
            assertEquals("OLD_SAVED", File(root, "$id/versions/1.0.0/lib/a.so").readText())

            // Case 2: kill after moving new in, before deleting backup -> delete backup, keep new.
            val bakWithNew = File(root, "$id/.backup-1.0.0/lib/a.so")
            bakWithNew.parentFile.mkdirs()
            bakWithNew.writeText("OLDER_STALE")
            File(root, "$id/versions/1.0.0/lib/a.so").writeText("NEW_COMPLETE")

            ModuleFileInstaller.cleanupStaleStaging(root)
            assertFalse("Stale backup should be deleted", File(root, "$id/.backup-1.0.0").exists())
            assertEquals("NEW_COMPLETE", File(root, "$id/versions/1.0.0/lib/a.so").readText())
        } finally {
            cleanup(root)
        }
    }

    @Test
    fun unpointedVersionAfterKillBetweenPromoteAndPointerIsHiddenAndCleanedUp() {
        val root = tempRoot("lodnarb_103_activating_")
        val id = "lodnarb.test.kill"
        try {
            val v1Dir = File(root, "$id/versions/1.0.0")
            writeManifest(v1Dir, id, "1.0.0")
            ModuleFileInstaller.writePointer(root, id, "1.0.0", null)

            // Stage and promote 2.0.0, then simulate kill BEFORE writePointer.
            val v2Dir = File(root, "$id/.staging/2.0.0")
            writeManifest(v2Dir, id, "2.0.0")
            ModuleFileInstaller.promoteStaging(root, id, "2.0.0")

            val listed = ModuleFileInstaller.listInstalledModulesOnDisk(root)
            assertEquals(1, listed.size)
            @Suppress("UNCHECKED_CAST")
            val versions = listed[0]["versions"] as List<Map<String, Any?>>
            assertEquals("Unpointed 2.0.0 must not be listed after kill", listOf("1.0.0"), versions.map { it["version"] })

            ModuleFileInstaller.cleanupStaleStaging(root)
            assertFalse("Unpointed 2.0.0 must be removed at next start", File(root, "$id/versions/2.0.0").exists())
            assertTrue("Pointed 1.0.0 must remain", File(root, "$id/versions/1.0.0/manifest.json").isFile)
            assertFalse("Activating marker must be cleared", File(root, "$id/.activating").exists())
            // Case B: even when pointer.json is missing or unreadable, an interrupted .activating version stays hidden.
            val noPtrRoot = tempRoot("lodnarb_108_noptr_")
            try {
                writeManifest(File(noPtrRoot, "$id/versions/1.0.0"), id, "1.0.0")
                writeManifest(File(noPtrRoot, "$id/.staging/2.0.0"), id, "2.0.0")
                ModuleFileInstaller.promoteStaging(noPtrRoot, id, "2.0.0")
                val listedNoPtr = ModuleFileInstaller.listInstalledModulesOnDisk(noPtrRoot)
                assertEquals(1, listedNoPtr.size)
                @Suppress("UNCHECKED_CAST")
                val versNoPtr = listedNoPtr[0]["versions"] as List<Map<String, Any?>>
                assertEquals(listOf("1.0.0"), versNoPtr.map { it["version"] })
                ModuleFileInstaller.cleanupStaleStaging(noPtrRoot)
                assertFalse(File(noPtrRoot, "$id/versions/2.0.0").exists())
                assertTrue(File(noPtrRoot, "$id/versions/1.0.0/manifest.json").isFile)
            } finally {
                cleanup(noPtrRoot)
            }
        } finally {
            cleanup(root)
        }
    }

    @Test
    fun extractLodmodCanonicalTargetCheckBlocksEscapeOutsideStaging() {
        val base = tempRoot("lodnarb_103_canon_")
        val staging = File(base, "staging").apply { mkdirs() }
        val sibling = File(base, "staging2").apply { mkdirs() }
        try {
            for (bad in listOf("../escape.so", "lib/../../escape.so", "../staging2/evil.so", "/abs.so")) {
                var threw = false
                try {
                    ModuleFileInstaller.resolveStagingTarget(staging.canonicalFile, bad)
                } catch (e: ModuleFileException) {
                    threw = e.code == ModuleFileInstaller.ERR_UNSAFE_PATH
                }
                assertTrue("Expected canonical staging check to reject '$bad'", threw)
            }
            val ok = ModuleFileInstaller.resolveStagingTarget(staging.canonicalFile, "lib/libok.so")
            assertTrue(ok.path.startsWith(staging.canonicalPath + File.separator))
            assertTrue(sibling.isDirectory)
        } finally {
            cleanup(base)
        }
    }
}
