package com.postcog.lodnarb

import com.sun.net.httpserver.HttpServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.net.InetSocketAddress
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ModuleFileInstallerTest {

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
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        var sawRange = false
        server.createContext("/model.bin") { ex ->
            val range = ex.requestHeaders.getFirst("Range")
            if (range != null && range.startsWith("bytes=")) {
                sawRange = true
                val start = range.removePrefix("bytes=").removeSuffix("-").toInt()
                val slice = data.copyOfRange(start, data.size)
                ex.responseHeaders.add("Content-Range", "bytes $start-${data.size - 1}/${data.size}")
                ex.sendResponseHeaders(206, slice.size.toLong())
                ex.responseBody.use { it.write(slice) }
            } else {
                ex.sendResponseHeaders(200, data.size.toLong())
                ex.responseBody.use { it.write(data) }
            }
        }
        server.start()
        val dir = createTempDir("lodnarb_dl_")
        try {
            val target = File(dir, "model.bin")
            val part = File("${target.path}.part")
            part.writeBytes(data.copyOfRange(0, 1024))
            val url = "http://127.0.0.1:${server.address.port}/model.bin"
            ModuleFileInstaller.downloadModelResumable(
                url = url,
                expectedSize = data.size.toLong(),
                expectedSha256 = expectedSha,
                target = target,
                freeBytes = 100L * 1024 * 1024,
            )
            assertTrue("Expected Range header for resume", sawRange)
            assertTrue(target.exists())
            assertFalse(part.exists())
            assertTrue(ModuleFileInstaller.isModelVerified(target, data.size.toLong(), expectedSha))
        } finally {
            server.stop(0)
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
