package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/**
 * SHA-256 as `:router` computes it, against the vectors `lib/crypto/sha256.ts` is
 * pinned to.
 *
 * SHARED VECTORS. Each `VECTORS` row is also in
 * `lib/router/__tests__/fixtures/host-control-sha256-vectors.json`, and
 * `lib/router/__tests__/host-control-vectors.test.ts` asserts that every row of
 * that file appears here verbatim and that the TypeScript hasher agrees. A digest
 * the service observes is only comparable with one the app computed if both
 * sides encode the same string to the same bytes.
 */
class RouterSha256Test {

    @get:Rule
    val temp = TemporaryFolder()

    private val VECTORS = listOf(
        "" to "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855",
        "abc" to "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
        "The quick brown fox jumps over the lazy dog" to "d7a8fbb307d7809469ca9abcb0082e4f8d5651e46d3cdb762d02d0bf37c9e592",
        "Città · sveglia ⏰ alle 7 😀" to "068cfd15c18780ed6ef1b28768dc90bbc5e995c9794b3c8d09e7cd6fd77afca6",
        "line1\nline2\r\n" to "f5d17ba45bc3465c299c1de8a1666b82e5b66570952122565c4840377dd71f98",
    )

    @Test
    fun `strings hash to the shared vectors as UTF-8`() {
        for ((text, expected) in VECTORS) assertEquals(text, expected, RouterSha256.ofUtf8(text))
    }

    @Test
    fun `a block-sized input and a million bytes hash to the shared vectors`() {
        assertEquals(
            "7ce100971f64e7001e8fe5a51973ecdfe1ced42befe7ee8d5fd6219506b5393c",
            RouterSha256.ofUtf8("x".repeat(64)),
        )
        assertEquals(
            "cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0",
            RouterSha256.ofUtf8("a".repeat(1_000_000)),
        )
    }

    @Test
    fun `a file streams to the same digest as its bytes, across buffer boundaries`() {
        val file = File(temp.root, "a.bin")
        file.writeBytes("a".repeat(1_000_000).toByteArray())
        val digest = RouterSha256.ofFile(file)
        assertEquals(1_000_000L, digest.sizeBytes)
        assertEquals("cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0", digest.sha256)

        val big = File(temp.root, "b.bin")
        val bytes = ByteArray((1 shl 20) * 2 + 17) { (it * 31).toByte() }
        big.writeBytes(bytes)
        assertEquals(RouterSha256.ofBytes(bytes), RouterSha256.ofFile(big).sha256)
    }
}
