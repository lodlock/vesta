package com.postcog.lodnarb

import com.sun.net.httpserver.HttpServer
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.ByteArrayInputStream
import java.io.File
import java.net.InetSocketAddress
import java.nio.file.Files
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipOutputStream

class ModuleS4S7V6V8Test {

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    @Test
    fun s4RejectsHtmlResponseAndDeletesBadPartFile() {
        val html = "<!DOCTYPE html><html><body>Login required</body></html>".toByteArray()
        val server = HttpServer.create(InetSocketAddress("127.0.0.1", 0), 0)
        server.createContext("/model.bin") { ex ->
            ex.responseHeaders.add("Content-Type", "text/html; charset=utf-8")
            ex.sendResponseHeaders(200, html.size.toLong())
            ex.responseBody.use { it.write(html) }
        }
        server.start()
        val dir = tempRoot("lodnarb_s4_")
        try {
            val target = File(dir, "model.bin")
            val part = ModuleFileInstaller.partFile(target)
            part.writeBytes("old-part".toByteArray())
            var threw = false
            try {
                ModuleFileInstaller.downloadModelResumable(
                    url = "http://127.0.0.1:${server.address.port}/model.bin",
                    expectedSize = 4096L,
                    expectedSha256 = "a".repeat(64),
                    target = target,
                    freeBytes = 10L * 1024 * 1024,
                )
            } catch (_: ModuleFileException) {
                threw = true
            }
            assertTrue("HTML response must fail download", threw)
            assertFalse("Bad .part must be deleted, not kept", part.exists())
            assertFalse(target.exists())
        } finally {
            server.stop(0)
            dir.deleteRecursively()
        }
    }

    @Test
    fun s7InstallsPackageLargerThan20MiBThroughNativePath() {
        val dir = tempRoot("lodnarb_s7_")
        try {
            val soBytes = byteArrayOf(0x7f, 0x45, 0x4c, 0x46, 2, 1, 1, 0)
            val filler = ByteArray(23 * 1024 * 1024) { (it * 7 and 0xFF).toByte() } // 23 MiB > 22.5 MiB
            val lic = "MIT\n".toByteArray()
            val pkg = File(dir, "large-test.lodmod")
            val manifest = """
                {
                  "schemaVersion": 1,
                  "id": "lodnarb.test.large",
                  "version": "1.0.0",
                  "abiMajor": 2,
                  "abiMinor": 1,
                  "entryLibrary": "lib/libtest.so",
                  "loadOrder": [],
                  "licenseSpdx": "MIT",
                  "licenseFile": "LICENSE",
                  "files": [
                    {"path":"lib/libtest.so","sha256":"${sha256(soBytes)}","sizeBytes":${soBytes.size},"isLibrary":true},
                    {"path":"data/filler.bin","sha256":"${sha256(filler)}","sizeBytes":${filler.size},"isLibrary":false},
                    {"path":"LICENSE","sha256":"${sha256(lic)}","sizeBytes":${lic.size},"isLibrary":false}
                  ]
                }
            """.trimIndent()
            ZipOutputStream(pkg.outputStream()).use { z ->
                z.setLevel(0) // stored uncompressed so zip itself is > 22.5 MiB
                z.putNextEntry(ZipEntry("manifest.json")); z.write(manifest.toByteArray()); z.closeEntry()
                z.putNextEntry(ZipEntry("lib/libtest.so")); z.write(soBytes); z.closeEntry()
                z.putNextEntry(ZipEntry("data/filler.bin")); z.write(filler); z.closeEntry()
                z.putNextEntry(ZipEntry("LICENSE")); z.write(lic); z.closeEntry()
            }
            assertTrue("Test package must exceed 20 MiB", pkg.length() > 20L * 1024 * 1024)

            val staging = File(dir, "staging")
            val info = ModuleFileInstaller.extractLodmodVerified(pkg, staging, 100L * 1024 * 1024)
            assertEquals("lodnarb.test.large", info.id)
            assertTrue(File(staging, "manifest.json").exists())
            assertTrue(File(staging, "data/filler.bin").length() == filler.size.toLong())
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun v6UnmarkedExistingFileIsRehashedInsteadOfDiscardedAndReplacesSafely() {
        val dir = tempRoot("lodnarb_v6_")
        try {
            val data = "verified-by-rehash".toByteArray()
            val sha = sha256(data)
            val target = File(dir, "model.bin")
            target.writeBytes(data) // no .verified marker yet
            assertTrue(ModuleFileInstaller.verifyOrRehashModel(target, data.size.toLong(), sha))
            assertTrue(ModuleFileInstaller.verifiedMarkerFile(target).exists())

            // Replace with new version atomically
            val newData = "updated-model-bytes".toByteArray()
            val newSha = sha256(newData)
            ModuleFileInstaller.copyAndVerifyModel(
                source = ByteArrayInputStream(newData),
                expectedSize = newData.size.toLong(),
                expectedSha256 = newSha,
                target = target,
                freeBytes = 10L * 1024 * 1024,
            )
            assertEquals(newSha, sha256(target.readBytes()))
            assertTrue(ModuleFileInstaller.isModelVerified(target, newData.size.toLong(), newSha))
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun v8RemoveModuleAllDeletesVersionsOlderThanPreviousToo() {
        val base = tempRoot("lodnarb_v8_")
        val modules = File(base, "modules").apply { mkdirs() }
        val mod = File(modules, "lodnarb.test.old").apply { mkdirs() }
        listOf("1.0.0", "2.0.0", "3.0.0").forEach { v ->
            val d = File(mod, "versions/$v").apply { mkdirs() }
            File(d, "manifest.json").writeText("{}")
        }
        try {
            ModuleFileInstaller.removeModuleAll(modules, "lodnarb.test.old")
            assertFalse("Entire module folder including v1, v2, v3 must be gone", mod.exists())
        } finally {
            base.deleteRecursively()
        }
    }
}
