package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ModuleContainmentTest {

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    @Test
    fun hostileIdsCannotEscapeDirectChildInRealFolders() {
        val base = tempRoot("lodnarb_contain_")
        val modules = File(base, "modules").apply { mkdirs() }
        val models = File(base, "module-models").apply { mkdirs() }
        val sentinelModule = File(modules, "good.module").apply { mkdirs() }
        val sentinelFile = File(sentinelModule, "keep.txt").apply { writeText("KEEP") }
        val hostileIds = listOf(
            "../modules",
            ".",
            "..",
            base.absolutePath,
            "/etc/passwd",
            "",
        )
        try {
            for (bad in hostileIds) {
                var threw = false
                try {
                    ModuleFileInstaller.resolveDirectChild(models, bad)
                } catch (_: ModuleFileException) {
                    threw = true
                }
                assertTrue("Expected hostile id to be rejected: '$bad'", threw)
                assertTrue("Sibling modules folder must remain untouched", sentinelFile.exists())
                assertEquals("KEEP", sentinelFile.readText())
            }
        } finally {
            base.deleteRecursively()
        }
    }

    @Test
    fun extractLodmodRejectsHostileModuleIdBeforeWritingAnything() {
        val base = tempRoot("lodnarb_hostile_pkg_")
        val staging = File(base, "staging")
        val soBytes = byteArrayOf(0x7f, 0x45, 0x4c, 0x46, 1)
        val licBytes = "MIT\n".toByteArray()
        val hostileIds = listOf("../modules", ".", "..", base.absolutePath, "")
        try {
            for ((idx, badId) in hostileIds.withIndex()) {
                val zipFile = File(base, "bad-$idx.lodmod")
                val escapedId = badId.replace("\\", "\\\\").replace("\"", "\\\"")
                val manifest = """
                    {
                      "schemaVersion": 1,
                      "id": "$escapedId",
                      "version": "1.0.0",
                      "abiMajor": 2,
                      "abiMinor": 1,
                      "entryLibrary": "lib/libtest.so",
                      "loadOrder": [],
                      "licenseSpdx": "MIT",
                      "licenseFile": "LICENSE",
                      "files": [
                        {"path":"lib/libtest.so","sha256":"${sha256(soBytes)}","sizeBytes":${soBytes.size},"isLibrary":true},
                        {"path":"LICENSE","sha256":"${sha256(licBytes)}","sizeBytes":${licBytes.size},"isLibrary":false}
                      ]
                    }
                """.trimIndent()
                ZipOutputStream(zipFile.outputStream()).use { z ->
                    z.putNextEntry(ZipEntry("manifest.json")); z.write(manifest.toByteArray()); z.closeEntry()
                    z.putNextEntry(ZipEntry("lib/libtest.so")); z.write(soBytes); z.closeEntry()
                    z.putNextEntry(ZipEntry("LICENSE")); z.write(licBytes); z.closeEntry()
                }
                var threw = false
                try {
                    ModuleFileInstaller.extractLodmodVerified(zipFile, staging, 50L * 1024 * 1024)
                } catch (_: ModuleFileException) {
                    threw = true
                }
                assertTrue("Expected hostile module id rejected: '$badId'", threw)
                assertFalse("Staging must not hold rejected files", File(staging, "manifest.json").exists())
            }
        } finally {
            base.deleteRecursively()
        }
    }

    @Test
    fun copyRejectsHostileModelIdAndDeletesNothingOutsideModelsRoot() {
        val base = tempRoot("lodnarb_copy_hostile_")
        val models = File(base, "module-models").apply { mkdirs() }
        val modules = File(base, "modules").apply { mkdirs() }
        val keep = File(modules, "keep.so").apply { writeText("SAFE") }
        val data = "hello".toByteArray()
        try {
            for (badId in listOf("../modules", ".", "..", base.absolutePath, "")) {
                var threw = false
                try {
                    val dir = ModuleFileInstaller.resolveDirectChild(models, badId)
                    ModuleFileInstaller.copyAndVerifyModel(
                        source = ByteArrayInputStream(data),
                        expectedSize = data.size.toLong(),
                        expectedSha256 = sha256(data),
                        target = File(dir, "model.bin"),
                        freeBytes = 10L * 1024 * 1024,
                    )
                } catch (_: ModuleFileException) {
                    threw = true
                }
                assertTrue("Hostile model id must fail: '$badId'", threw)
                assertTrue(keep.exists())
            }
        } finally {
            base.deleteRecursively()
        }
    }

    @Test
    fun removeDirectChildRefusesRootAndHostileNamesAndDeletesOnlyTarget() {
        val base = tempRoot("lodnarb_rm_")
        val models = File(base, "module-models").apply { mkdirs() }
        val modules = File(base, "modules").apply { mkdirs() }
        val modKeep = File(modules, "keep.mod").apply { mkdirs() }
        val modKeepFile = File(modKeep, "a.so").apply { writeText("OK") }
        val modelA = File(models, "model-a").apply { mkdirs(); File(this, "x.bin").writeText("A") }
        val modelB = File(models, "model-b").apply { mkdirs(); File(this, "y.bin").writeText("B") }
        try {
            for (bad in listOf("../modules", ".", "..", base.absolutePath, "")) {
                var threw = false
                try {
                    ModuleFileInstaller.removeDirectChild(models, bad)
                } catch (_: ModuleFileException) {
                    threw = true
                }
                assertTrue("Expected refusal for '$bad'", threw)
            }
            assertTrue(modKeepFile.exists())
            assertTrue(modelA.exists())
            assertTrue(modelB.exists())

            ModuleFileInstaller.removeDirectChild(models, "model-a")
            assertFalse(modelA.exists())
            assertTrue(modelB.exists())
            assertTrue(modKeepFile.exists())
        } finally {
            base.deleteRecursively()
        }
    }
}
