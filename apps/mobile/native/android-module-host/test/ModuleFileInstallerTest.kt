package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ModuleFileInstallerTest {

    @Test
    fun promotesAStagedVersionIntoFoldersThatDoNotExistYet() {
        val root = createTempDir("lodnarb_promote_")
        try {
            val id = "lodnarb.test.pattern"
            fun stage(version: String, text: String) {
                val file = File(root, "$id/.staging/$version/lib/a.so")
                file.parentFile.mkdirs()
                file.writeText(text)
                file.setReadOnly()
            }
            assertFalse(ModuleFileInstaller.hasVersion(root, id, "1.0.0"))
            assertEquals(null to null, ModuleFileInstaller.readPointer(root, id))

            stage("1.0.0", "one")
            ModuleFileInstaller.promoteStaging(root, id, "1.0.0")
            ModuleFileInstaller.writePointer(root, id, "1.0.0", null)
            assertTrue(ModuleFileInstaller.hasVersion(root, id, "1.0.0"))
            assertFalse(File(root, "$id/.staging/1.0.0").exists())
            assertEquals("1.0.0" to null, ModuleFileInstaller.readPointer(root, id))

            stage("2.0.0", "two")
            ModuleFileInstaller.promoteStaging(root, id, "2.0.0")
            ModuleFileInstaller.writePointer(root, id, "2.0.0", "1.0.0")
            assertEquals("2.0.0" to "1.0.0", ModuleFileInstaller.readPointer(root, id))
            val listed = ModuleFileInstaller.listInstalledModulesOnDisk(root)
            assertTrue("no manifest, so not listed", listed.isEmpty())

            // A leftover of the same version is replaced.
            stage("2.0.0", "two again")
            ModuleFileInstaller.promoteStaging(root, id, "2.0.0")
            assertEquals("two again", File(root, "$id/versions/2.0.0/lib/a.so").readText())
            assertEquals("one", File(root, "$id/versions/1.0.0/lib/a.so").readText())
        } finally {
            root.walkBottomUp().forEach { it.setWritable(true) }
            root.deleteRecursively()
        }
    }

    @Test
    fun promoteAndPointerRefuseUnsafeNames() {
        val root = createTempDir("lodnarb_promote_bad_")
        try {
            fun refused(block: () -> Unit) {
                try { block() } catch (_: ModuleFileException) { return }
                throw AssertionError("not refused")
            }
            refused { ModuleFileInstaller.promoteStaging(root, "../evil", "1.0.0") }
            refused { ModuleFileInstaller.promoteStaging(root, "lodnarb.test.pattern", "../1.0.0") }
            refused { ModuleFileInstaller.promoteStaging(root, "lodnarb.test.pattern", "1.0.0") } // nothing staged
            refused { ModuleFileInstaller.hasVersion(root, "lodnarb.test.pattern", "..") }
            refused { ModuleFileInstaller.writePointer(root, "lodnarb.test.pattern", "1.0.0\",\"x\":\"", null) }
            assertEquals(0, root.listFiles()!!.size)
        } finally {
            root.deleteRecursively()
        }
    }

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun streamCopyWritesPartChecksHashAndMarksVerified() {
        val dir = createTempDir("lodnarb_copy_")
        try {
            val data = ByteArray(2048) { (it * 13 and 0xFF).toByte() }
            val expectedSha = sha256(data)
            val target = File(dir, "model.bin")
            val progressCalls = mutableListOf<Long>()

            val copied = ModuleFileInstaller.copyAndVerifyModel(
                source = ByteArrayInputStream(data),
                expectedSize = data.size.toLong(),
                expectedSha256 = expectedSha,
                target = target,
                freeBytes = 100L * 1024 * 1024,
                progress = { done, _ -> progressCalls.add(done) },
                cancelled = { false },
            )
            assertEquals(data.size.toLong(), copied.bytes)
            assertEquals(expectedSha, copied.sha256)
            assertTrue(target.exists())
            assertFalse(File("${target.path}.part").exists())
            assertTrue(progressCalls.isNotEmpty())
            assertTrue(ModuleFileInstaller.isModelVerified(target, data.size.toLong(), expectedSha))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun copyCleansUpPartOnBadHashAndRefusesWhenLowSpace() {
        val dir = createTempDir("lodnarb_copy_bad_")
        try {
            val data = "hello world".toByteArray()
            val target = File(dir, "model.bin")

            // Bad hash removes .part and never creates target
            var threwHash = false
            try {
                ModuleFileInstaller.copyAndVerifyModel(
                    source = ByteArrayInputStream(data),
                    expectedSize = data.size.toLong(),
                    expectedSha256 = "0".repeat(64),
                    target = target,
                    freeBytes = 100L * 1024 * 1024,
                )
            } catch (_: ModuleFileException) {
                threwHash = true
            }
            assertTrue(threwHash)
            assertFalse(target.exists())
            assertFalse(File("${target.path}.part").exists())

            // Low free space refused upfront
            var threwSpace = false
            try {
                ModuleFileInstaller.copyAndVerifyModel(
                    source = ByteArrayInputStream(data),
                    expectedSize = data.size.toLong(),
                    expectedSha256 = sha256(data),
                    target = target,
                    freeBytes = 4L,
                )
            } catch (e: ModuleFileException) {
                threwSpace = e.code == ModuleFileInstaller.ERR_NO_SPACE
            }
            assertTrue(threwSpace)
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun unverifiedFileOfRightSizeDoesNotCountAsInstalled() {
        val dir = createTempDir("lodnarb_unverified_")
        try {
            val data = "fake-model-bytes".toByteArray()
            val target = File(dir, "model.bin")
            target.writeBytes(data)
            assertFalse(ModuleFileInstaller.isModelVerified(target, data.size.toLong(), sha256(data)))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun resumableDownloadResumesFromPartFileAndVerifiesHash() {
        val data = ByteArray(4096) { (it * 31 and 0xFF).toByte() }
        val expectedSha = sha256(data)
        var sawRange = false
        val server = TestHttpServer { headers ->
            val range = headers["range"]
            if (range != null && range.startsWith("bytes=")) {
                sawRange = true
                val start = range.removePrefix("bytes=").removeSuffix("-").toInt()
                val slice = data.copyOfRange(start, data.size)
                TestHttpServer.Answer(206, slice, mapOf("Content-Range" to "bytes $start-${data.size - 1}/${data.size}"))
            } else {
                TestHttpServer.Answer(200, data)
            }
        }
        val dir = createTempDir("lodnarb_dl_")
        try {
            val target = File(dir, "model.bin")
            val part = File("${target.path}.part")
            part.writeBytes(data.copyOfRange(0, 1024))
            val url = server.url
            ModuleFileInstaller.downloadModelResumable(
                url = url,
                expectedSize = data.size.toLong(),
                expectedSha256 = expectedSha,
                target = target,
                freeBytes = 100L * 1024 * 1024,
                allowLoopbackHttpForTests = true,
            )
            assertTrue("Expected Range header for resume", sawRange)
            assertTrue(target.exists())
            assertFalse(part.exists())
            assertTrue(ModuleFileInstaller.isModelVerified(target, data.size.toLong(), expectedSha))
        } finally {
            server.close()
            dir.deleteRecursively()
        }
    }

    @Test
    fun streamLodmodInstallRejectsTraversalAndVerifiesHashes() {
        val dir = createTempDir("lodnarb_lodmod_")
        try {
            val soBytes = byteArrayOf(0x7f, 0x45, 0x4c, 0x46, 1, 2, 3, 4)
            val licBytes = "MIT\n".toByteArray()
            val goodZip = File(dir, "good.lodmod")
            val manifest = """
                {
                  "schemaVersion": 1,
                  "id": "lodnarb.test.stream",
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
            ZipOutputStream(goodZip.outputStream()).use { z ->
                z.putNextEntry(ZipEntry("manifest.json")); z.write(manifest.toByteArray()); z.closeEntry()
                z.putNextEntry(ZipEntry("lib/libtest.so")); z.write(soBytes); z.closeEntry()
                z.putNextEntry(ZipEntry("LICENSE")); z.write(licBytes); z.closeEntry()
            }
            val dest = File(dir, "staging")
            val parsed = ModuleFileInstaller.extractLodmodVerified(goodZip, dest, 100L * 1024 * 1024)
            assertEquals("lodnarb.test.stream", parsed.id)
            assertEquals("1.0.0", parsed.version)
            assertTrue(File(dest, "lib/libtest.so").exists())

            val badZip = File(dir, "evil.lodmod")
            ZipOutputStream(badZip.outputStream()).use { z ->
                z.putNextEntry(ZipEntry("../evil.so")); z.write(soBytes); z.closeEntry()
            }
            var threw = false
            try {
                ModuleFileInstaller.extractLodmodVerified(badZip, File(dir, "bad"), 100L * 1024 * 1024)
            } catch (_: ModuleFileException) {
                threw = true
            }
            assertTrue("Traversal entry must be rejected", threw)
        } finally {
            dir.deleteRecursively()
        }
    }
}
