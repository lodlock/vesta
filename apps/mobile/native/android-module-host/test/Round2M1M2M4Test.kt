package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.io.PipedInputStream
import java.io.PipedOutputStream
import java.nio.file.Files
import java.security.MessageDigest
import java.util.zip.ZipEntry
import java.util.zip.ZipFile
import java.util.zip.ZipOutputStream
import java.util.concurrent.atomic.AtomicBoolean

class Round2M1M2M4Test {

    private fun tempRoot(prefix: String): File = Files.createTempDirectory(prefix).toFile()

    private fun sha256(bytes: ByteArray): String =
        MessageDigest.getInstance("SHA-256").digest(bytes).joinToString("") { "%02x".format(it) }

    private fun samplePng(width: Int = 2, height: Int = 2): ByteArray {
        val raw = ByteArray(16 + width * height * 3)
        raw[0] = 'L'.code.toByte()
        raw[1] = 'R'.code.toByte()
        raw[2] = 'G'.code.toByte()
        raw[3] = 'B'.code.toByte()
        raw[4] = 1
        raw[8] = (width and 0xFF).toByte()
        raw[12] = (height and 0xFF).toByte()
        return RawImagePngEncoder.encodeLrgbToPng(raw)
    }

    private fun fakeProcess(handler: (ModuleWorkerFrame, OutputStream) -> Unit): Process {
        val hostToWorkerIn = PipedInputStream(65536)
        val hostToWorkerOut = PipedOutputStream(hostToWorkerIn)
        val workerToHostIn = PipedInputStream(65536)
        val workerToHostOut = PipedOutputStream(workerToHostIn)
        val errIn = PipedInputStream(1024)
        val alive = AtomicBoolean(true)
        val t = Thread {
            try {
                while (true) {
                    val frame = ModuleWorkerProtocol.readFrame(hostToWorkerIn) ?: break
                    handler(frame, workerToHostOut)
                }
            } catch (_: Throwable) {
            } finally {
                alive.set(false)
                try { workerToHostOut.close() } catch (_: Throwable) {}
            }
        }
        t.isDaemon = true
        t.start()
        return object : Process() {
            override fun getOutputStream(): OutputStream = hostToWorkerOut
            override fun getInputStream(): InputStream = workerToHostIn
            override fun getErrorStream(): InputStream = errIn
            override fun waitFor(): Int = 0
            override fun exitValue(): Int = if (alive.get()) throw IllegalThreadStateException() else 0
            override fun destroy() { alive.set(false); try { hostToWorkerOut.close() } catch (_: Throwable) {} }
            override fun isAlive(): Boolean = alive.get()
        }
    }

    @Test
    fun m1RefusesOversizedDeclaredBlobBytes() {
        val oversized = ModuleWorkerProcess.MAX_BLOB_BYTES + 1L
        val worker = ModuleWorkerProcess(spawn = { _, _ ->
            fakeProcess { req, respOut ->
                when (req.type) {
                    ModuleWorkerProtocol.TYPE_LOAD -> ModuleWorkerProtocol.writeJson(
                        respOut, ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"m","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":1}""",
                    )
                    ModuleWorkerProtocol.TYPE_GENERATE -> ModuleWorkerProtocol.writeJson(
                        respOut, ModuleWorkerProtocol.TYPE_RESULT_HEADER,
                        """{"jobId":1,"status":0,"durationUs":10,"peakRamBytes":0,"peakDeviceBytes":0,"mimeType":"image/png","metaJson":"{}","blobBytes":$oversized}""",
                    )
                }
            }
        })
        val launch = ModuleWorkerLaunch(
            workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
            nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
            parentPid = 123,
        )
        worker.load(launch, File("/data/user/0/app/modules/m/1.0.0"), "lib/m.so", emptyList())
        var caught: ModuleWorkerException? = null
        try {
            worker.generate(1L, "{}", onProgress = {})
        } catch (e: ModuleWorkerException) {
            caught = e
        } finally {
            worker.forceKill()
        }
        assertNotNull("Oversized blobBytes must be refused", caught)
        assertEquals(ModuleWorkerProcess.ERR_PROTOCOL, caught!!.code)
    }

    @Test
    fun m1RefusesBlobFramesBeyondDeclaredSize() {
        val worker = ModuleWorkerProcess(spawn = { _, _ ->
            fakeProcess { req, respOut ->
                when (req.type) {
                    ModuleWorkerProtocol.TYPE_LOAD -> ModuleWorkerProtocol.writeJson(
                        respOut, ModuleWorkerProtocol.TYPE_LOADED,
                        """{"ok":true,"status":0,"id":"m","version":"1.0.0","abiMajor":2,"abiMinor":1,"modalities":2,"backends":1,"flags":1}""",
                    )
                    ModuleWorkerProtocol.TYPE_GENERATE -> {
                        ModuleWorkerProtocol.writeJson(
                            respOut, ModuleWorkerProtocol.TYPE_RESULT_HEADER,
                            """{"jobId":2,"status":0,"durationUs":10,"peakRamBytes":0,"peakDeviceBytes":0,"mimeType":"image/png","metaJson":"{}","blobBytes":10}""",
                        )
                        // Send 12 bytes > declared 10 bytes.
                        ModuleWorkerProtocol.writeFrame(respOut, ModuleWorkerProtocol.TYPE_RESULT_BLOB, 0, ByteArray(12) { 7 })
                    }
                }
            }
        })
        val launch = ModuleWorkerLaunch(
            workerExecutable = File("/data/app/lodnarb/lib/arm64/liblodnarb_module_worker.so"),
            nativeLibraryDir = File("/data/app/lodnarb/lib/arm64"),
            parentPid = 123,
        )
        worker.load(launch, File("/data/user/0/app/modules/m/1.0.0"), "lib/m.so", emptyList())
        var caught: ModuleWorkerException? = null
        try {
            worker.generate(2L, "{}", onProgress = {})
        } catch (e: ModuleWorkerException) {
            caught = e
        } finally {
            worker.forceKill()
        }
        assertNotNull("Blob frame exceeding declared blobBytes must be refused", caught)
        assertEquals(ModuleWorkerProcess.ERR_PROTOCOL, caught!!.code)
    }

    @Test
    fun m2RefusesOversizedManifestInLodmodZipBeforeExtracting() {
        val dir = tempRoot("lodnarb_m2_")
        try {
            val hugeManifest = ("{\"schemaVersion\":1,\"pad\":\"" + "x".repeat(1_200_000) + "\"}").toByteArray()
            val pkg = File(dir, "huge-manifest.lodmod")
            ZipOutputStream(pkg.outputStream()).use { z ->
                z.putNextEntry(ZipEntry("manifest.json"))
                z.write(hugeManifest)
                z.closeEntry()
            }
            val staging = File(dir, "staging")
            var threw = false
            try {
                ModuleFileInstaller.extractLodmodVerified(pkg, staging, 50L * 1024 * 1024)
            } catch (e: ModuleFileException) {
                threw = e.code == ModuleFileInstaller.ERR_INVALID_PACKAGE
            }
            assertTrue("Oversized manifest.json must be refused", threw)
            assertFalse(File(staging, "manifest.json").exists())

            // Also verify bounded reader catches oversized layout/license files directly.
            ZipFile(pkg).use { zip ->
                val entry = zip.getEntry("manifest.json")
                var boundedThrew = false
                try {
                    ModuleFileInstaller.readZipEntryTextBounded(zip, entry, ModuleFileInstaller.MAX_METADATA_BYTES)
                } catch (e: ModuleFileException) {
                    boundedThrew = e.code == ModuleFileInstaller.ERR_INVALID_PACKAGE
                }
                assertTrue("readZipEntryTextBounded must enforce maxBytes", boundedThrew)
            }
        } finally {
            dir.deleteRecursively()
        }
    }

    @Test
    fun m4RefusesEmptyOrIncompleteImageOutputAndAcceptsCompletePng() {
        val dir = tempRoot("lodnarb_m4_")
        try {
            val outFile = File(dir, "img-m4.png")

            // status 0 with empty blob (covers FD-only and missing data)
            var threwEmpty = false
            try {
                ModuleFileInstaller.writeValidatedImageOutput(0, "image/png", ByteArray(0), outFile)
            } catch (e: ModuleFileException) {
                threwEmpty = e.code == ModuleFileInstaller.ERR_INVALID_OUTPUT
            }
            assertTrue("status=0 with empty blob must fail", threwEmpty)
            assertFalse(outFile.exists())

            // status 0 with truncated/non-PNG bytes
            var threwBadPng = false
            try {
                ModuleFileInstaller.writeValidatedImageOutput(0, "image/png", byteArrayOf(1, 2, 3, 4), outFile)
            } catch (e: ModuleFileException) {
                threwBadPng = e.code == ModuleFileInstaller.ERR_INVALID_OUTPUT
            }
            assertTrue("status=0 with invalid PNG must fail", threwBadPng)
            assertFalse(outFile.exists())

            // status 0 with valid PNG succeeds and leaves complete PNG on disk
            val png = samplePng(4, 3)
            val dims = ModuleFileInstaller.writeValidatedImageOutput(0, "image/png", png, outFile)
            assertEquals(4, dims.first)
            assertEquals(3, dims.second)
            assertTrue(outFile.isFile)
            assertNotNull(ModuleFileInstaller.inspectCompletePng(outFile))

            // status 0 with application/x-lodnarb-rgb8 also works cleanly (MIME conversion kept!)
            val raw = ByteArray(16 + 2 * 2 * 3)
            raw[0] = 'L'.code.toByte(); raw[1] = 'R'.code.toByte(); raw[2] = 'G'.code.toByte(); raw[3] = 'B'.code.toByte()
            raw[4] = 1; raw[8] = 2; raw[12] = 2
            val outRgb = File(dir, "img-m4-rgb.png")
            val dimsRgb = ModuleFileInstaller.writeValidatedImageOutput(0, "application/x-lodnarb-rgb8", raw, outRgb)
            assertEquals(2, dimsRgb.first)
            assertEquals(2, dimsRgb.second)
            assertNotNull(ModuleFileInstaller.inspectCompletePng(outRgb))
        } finally {
            dir.deleteRecursively()
        }
    }
}
