package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.nio.file.Files
import java.security.MessageDigest

class CatalogHttpsTest {

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    @Test
    fun refusesPlainHttpByDefault() {
        var threw = false
        try {
            ModuleFileInstaller.fetchTextBounded("http://example.invalid/catalog.json", 1024)
        } catch (e: ModuleFileException) {
            threw = e.code == ModuleFileInstaller.ERR_INSECURE_URL
        }
        assertTrue("Plain HTTP URL must be refused in production mode", threw)
    }

    @Test
    fun sendsFixedLodnarbUserAgentAndNoCookies() {
        var seenUa: String? = null
        var seenCookie: String? = null
        val server = TestHttpServer { headers ->
            seenUa = headers["user-agent"]
            seenCookie = headers["cookie"]
            TestHttpServer.Answer(200, """{"schemaVersion":1}""".toByteArray(), mapOf("Content-Type" to "application/json"))
        }
        try {
            val body = ModuleFileInstaller.fetchTextBounded(
                rawUrl = server.url,
                maxBytes = 4096,
                allowLoopbackHttpForTests = true,
            )
            assertTrue(body.contains("schemaVersion"))
            assertEquals("LODNARB", seenUa)
            assertTrue("Must not send Cookie header", seenCookie == null)
        } finally {
            server.close()
        }
    }

    @Test
    fun refusesRedirectToHttp() {
        val server = TestHttpServer {
            TestHttpServer.Answer(
                302,
                ByteArray(0),
                mapOf("Location" to "http://evil.invalid/catalog.json"),
            )
        }
        try {
            var threw = false
            try {
                ModuleFileInstaller.fetchTextBounded(
                    rawUrl = server.url,
                    maxBytes = 4096,
                    allowLoopbackHttpForTests = true,
                )
            } catch (e: ModuleFileException) {
                threw = e.code == ModuleFileInstaller.ERR_INSECURE_URL
            }
            assertTrue("Redirect to http:// must be refused", threw)
        } finally {
            server.close()
        }
    }

    @Test
    fun handles404HtmlAndOversizedResponses() {
        val server404 = TestHttpServer { TestHttpServer.Answer(404, "missing".toByteArray()) }
        val serverHtml = TestHttpServer {
            TestHttpServer.Answer(200, "<!doctype html><html>no</html>".toByteArray(), mapOf("Content-Type" to "text/html"))
        }
        val serverBig = TestHttpServer {
            TestHttpServer.Answer(200, ByteArray(2048) { 'a'.code.toByte() }, mapOf("Content-Type" to "application/json"))
        }
        try {
            var got404 = false
            try {
                ModuleFileInstaller.fetchTextBounded(server404.url, 4096, allowLoopbackHttpForTests = true)
            } catch (e: ModuleFileException) {
                got404 = e.code == ModuleFileInstaller.ERR_NOT_FOUND
            }
            assertTrue("404 must throw ERR_NOT_FOUND", got404)

            var gotHtml = false
            try {
                ModuleFileInstaller.fetchTextBounded(serverHtml.url, 4096, allowLoopbackHttpForTests = true)
            } catch (e: ModuleFileException) {
                gotHtml = e.code == ModuleFileInstaller.ERR_DOWNLOAD_FAILED
            }
            assertTrue("HTML response must be refused", gotHtml)

            var gotBig = false
            try {
                ModuleFileInstaller.fetchTextBounded(serverBig.url, 512, allowLoopbackHttpForTests = true)
            } catch (e: ModuleFileException) {
                gotBig = e.code == ModuleFileInstaller.ERR_TOO_LARGE
            }
            assertTrue("Oversized response must throw ERR_TOO_LARGE", gotBig)
        } finally {
            server404.close()
            serverHtml.close()
            serverBig.close()
        }
    }

    @Test
    fun downloadModelRefusesPlainHttpByDefaultAndVerifiesUserAgentOnLoopback() {
        val dir = tempRoot("lodnarb_cat_dl_")
        try {
            val target = File(dir, "m.bin")
            var threwHttp = false
            try {
                ModuleFileInstaller.downloadModelResumable(
                    url = "http://example.invalid/m.bin",
                    expectedSize = 10,
                    expectedSha256 = "0".repeat(64),
                    target = target,
                    freeBytes = 10_000_000,
                )
            } catch (e: ModuleFileException) {
                threwHttp = e.code == ModuleFileInstaller.ERR_INSECURE_URL
            }
            assertTrue("downloadModelResumable must refuse http:// by default", threwHttp)

            var seenUa: String? = null
            val data = "hello-model".toByteArray()
            val server = TestHttpServer { headers ->
                seenUa = headers["user-agent"]
                TestHttpServer.Answer(200, data)
            }
            try {
                ModuleFileInstaller.downloadModelResumable(
                    url = server.url,
                    expectedSize = data.size.toLong(),
                    expectedSha256 = sha256(data),
                    target = target,
                    freeBytes = 10_000_000,
                    allowLoopbackHttpForTests = true,
                )
                assertEquals("LODNARB", seenUa)
            } finally {
                server.close()
            }
        } finally {
            dir.deleteRecursively()
        }
    }
}
