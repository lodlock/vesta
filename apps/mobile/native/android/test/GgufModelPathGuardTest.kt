package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.nio.file.Files

/** Which GGUF a GenieX path load may open (G22-M1). Real files in a temporary directory. */
class GgufModelPathGuardTest {

    @get:Rule
    val temp = TemporaryFolder()

    private lateinit var models: File
    private lateinit var guard: GgufModelPathGuard
    private lateinit var model: File

    private fun gguf(file: File, size: Int = 4096): File {
        val bytes = ByteArray(size) { 1 }
        "GGUF".toByteArray().copyInto(bytes)
        file.writeBytes(bytes)
        return file
    }

    @Before
    fun setUp() {
        models = File(temp.root, "files/models").apply { mkdirs() }
        model = gguf(File(models, "Qwen3-4B-Instruct-2507-Q4_K_M.gguf"))
        guard = GgufModelPathGuard(models)
    }

    private fun codeFor(path: String): String? = (guard.check(path) as? GgufModelPathGuard.Verdict.Refused)?.code

    private fun link(at: File, target: File) {
        val made = runCatching { Files.createSymbolicLink(at.toPath(), target.toPath()) }.isSuccess
        assumeTrue("symbolic links are not available on this test host", made)
    }

    @Test
    fun acceptsAGgufDirectlyInTheModelStorage() {
        val verdict = guard.check(model.path)
        assertTrue(verdict is GgufModelPathGuard.Verdict.Accepted)
        assertEquals(model, (verdict as GgufModelPathGuard.Verdict.Accepted).file)
        assertEquals(4096L, verdict.sizeBytes)
    }

    @Test
    fun acceptsANameWithSpacesAndParentheses() {
        val named = gguf(File(models, "my model (2).gguf"))
        assertTrue(guard.check(named.path) is GgufModelPathGuard.Verdict.Accepted)
    }

    @Test
    fun refusesAUriEvenToTheSameFile() {
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor("file://" + model.path))
    }

    @Test
    fun refusesRelativeAndEmptyPaths() {
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor("files/models/x.gguf"))
        assertEquals(GgufModelPathGuard.ERR_MODEL_MISSING, codeFor(""))
    }

    @Test
    fun refusesAFileOutsideTheModelStorage() {
        val outside = gguf(File(temp.root, "elsewhere.gguf"))
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(outside.path))
        val external = File(temp.root, "sdcard/Android/data/com.postcog.lodnarb/files/geniex-spike").apply { mkdirs() }
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(gguf(File(external, "m-Q4_0.gguf")).path))
    }

    @Test
    fun refusesDotSegmentsAndNestedPaths() {
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(models.path + "/../elsewhere.gguf"))
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(models.path + "/./x.gguf"))
        val nested = File(models, "sub").apply { mkdirs() }
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(gguf(File(nested, "x.gguf")).path))
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(gguf(File(models, ".hidden.gguf")).path))
    }

    @Test
    fun refusesANonGgufName() {
        val bin = gguf(File(models, "weights.bin"))
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(bin.path))
    }

    @Test
    fun refusesBadMagicAndTinyFiles() {
        val zip = File(models, "renamed.gguf").apply { writeBytes(ByteArray(4096) { 'P'.code.toByte() }) }
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(zip.path))
        val tiny = gguf(File(models, "tiny.gguf"), size = 16)
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(tiny.path))
    }

    @Test
    fun reportsAMissingFileAsMissing() {
        assertEquals(GgufModelPathGuard.ERR_MODEL_MISSING, codeFor(File(models, "gone.gguf").path))
    }

    @Test
    fun refusesADirectoryNamedLikeAModel() {
        val dir = File(models, "dir.gguf").apply { mkdirs() }
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(dir.path))
    }

    @Test
    fun refusesASymbolicLinkToAGguf() {
        val outside = gguf(File(temp.root, "outside.gguf"))
        val linked = File(models, "linked.gguf")
        link(linked, outside)
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, codeFor(linked.path))
    }

    @Test
    fun refusesAModelStorageThatIsASymbolicLink() {
        val real = File(temp.root, "real-models").apply { mkdirs() }
        gguf(File(real, "x.gguf"))
        val linkedRoot = File(temp.root, "linked-models")
        link(linkedRoot, real)
        val linkedGuard = GgufModelPathGuard(linkedRoot)
        val verdict = linkedGuard.check(File(linkedRoot, "x.gguf").path)
        assertEquals(GgufModelPathGuard.ERR_PATH_REFUSED, (verdict as GgufModelPathGuard.Verdict.Refused).code)
    }
}
