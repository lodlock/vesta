package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files

/** Which file a preparation may open. Real files in a temporary directory. */
class RouterArtifactGuardTest {

    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var root: File
    private lateinit var guard: RouterArtifactGuard
    private lateinit var artifact: File

    @Before
    fun setUp() {
        root = File(temp.root, "files/router")
        val dir = File(root, "functiongemma/models/0.1.0-exp.1").apply { mkdirs() }
        artifact = File(dir, "vesta-router-0.1.0-exp.1.litertlm").apply { writeBytes(ByteArray(64) { 7 }) }
        guard = RouterArtifactGuard(root)
    }

    private fun codeFor(path: String, engine: String = RouterEngines.FUNCTION_GEMMA): String? =
        (guard.check(engine, path) as? RouterArtifactGuard.Verdict.Refused)?.code

    /** Creates a link, or skips the test where this filesystem/user cannot. */
    private fun link(at: File, target: File) {
        val made = runCatching { Files.createSymbolicLink(at.toPath(), target.toPath()) }.isSuccess
        assumeTrue("symbolic links are not available on this test host", made)
    }

    @Test
    fun `the canonical layout is accepted with a fingerprint`() {
        val verdict = guard.check(RouterEngines.FUNCTION_GEMMA, artifact.path)
        assertTrue(verdict is RouterArtifactGuard.Verdict.Accepted)
        assertEquals(64L, (verdict as RouterArtifactGuard.Verdict.Accepted).fingerprint.sizeBytes)
    }

    @Test
    fun `relative, URI, traversal and external paths are refused`() {
        val sep = File.separator
        val cases = listOf(
            "router/functiongemma/models/0.1.0-exp.1/x.litertlm",
            "file://${artifact.path}",
            "${artifact.parentFile!!.path}$sep..$sep${artifact.name}",
            "${root.path}${sep}functiongemma${sep}models$sep..$sep..$sep..${sep}secret",
            File(temp.root, "sdcard/Android/data/com.postcog.lodnarb/files/functiongemma/x.litertlm").path,
        )
        for (path in cases) assertEquals(path, RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(path))
    }

    @Test
    fun `a file one level too shallow or too deep is refused`() {
        val sep = File.separator
        val shallow = File(root, "functiongemma/models/x.litertlm").apply { writeBytes(ByteArray(1)) }
        val deep = File(root, "functiongemma/models/1.0.0/sub/x.litertlm").apply {
            parentFile!!.mkdirs(); writeBytes(ByteArray(1))
        }
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(shallow.path))
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(deep.path))
        assertTrue(sep.isNotEmpty())
    }

    @Test
    fun `another engine's storage is not this engine's`() {
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(artifact.path, RouterEngines.NEEDLE))
    }

    @Test
    fun `an unsafe engine segment is refused`() {
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(artifact.path, "../functiongemma"))
    }

    @Test
    fun `a missing file is reported as missing, not as a path problem`() {
        val missing = File(artifact.parentFile, "absent.litertlm")
        assertEquals(RouterResultCodes.ERR_MODEL_MISSING, codeFor(missing.path))
    }

    @Test
    fun `a directory where the artifact should be is refused`() {
        val dir = File(artifact.parentFile, "folder.litertlm").apply { mkdirs() }
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(dir.path))
    }

    @Test
    fun `a symbolic link as the artifact is refused`() {
        val outside = File(temp.root, "outside.litertlm").apply { writeBytes(ByteArray(64) { 7 }) }
        val linked = File(artifact.parentFile, "linked.litertlm")
        link(linked, outside)
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(linked.path))
    }

    @Test
    fun `a symbolic link as the version directory is refused`() {
        val elsewhere = File(temp.root, "elsewhere").apply { mkdirs() }
        File(elsewhere, "x.litertlm").writeBytes(ByteArray(8))
        val linkedDir = File(root, "functiongemma/models/9.9.9")
        link(linkedDir, elsewhere)
        assertEquals(RouterResultCodes.ERR_ARTIFACT_PATH, codeFor(File(linkedDir, "x.litertlm").path))
    }

    @Test
    fun `the fingerprint changes when the file does`() {
        val before = guard.fingerprint(artifact)
        artifact.appendBytes(byteArrayOf(1))
        assertNotEquals(before, guard.fingerprint(artifact))
    }
}
