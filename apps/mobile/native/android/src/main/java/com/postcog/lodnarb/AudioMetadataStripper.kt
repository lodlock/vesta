package com.postcog.lodnarb

import java.io.File
import java.io.FileInputStream
import java.io.FileOutputStream
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.io.RandomAccessFile

/**
 * Strips embedded metadata tags (lyrics, style, ABC score, recipes, comments, cover art)
 * from copies of MP3, FLAC, and WAV files before sharing or saving.
 *
 * Pure JVM (no Android dependencies). Fails closed: throws [IOException] and removes the
 * target file if the format is unknown, corrupt, or cannot be stripped cleanly.
 */
internal object AudioMetadataStripper {
    private const val STREAM_BUFFER_BYTES = 64 * 1024

    fun stripTo(source: File, target: File) {
        if (!source.isFile) throw IOException("Audio source file not found.")
        val ext = source.extension.lowercase()
        target.parentFile?.mkdirs()
        try {
            when (ext) {
                "mp3" -> stripMp3(source, target)
                "flac" -> stripFlac(source, target)
                "wav" -> stripWav(source, target)
                else -> throw IOException("Unsupported audio format for tag stripping: $ext")
            }
        } catch (e: IOException) {
            target.delete()
            throw e
        } catch (e: Throwable) {
            target.delete()
            throw IOException("Failed to strip audio metadata: ${e.message}", e)
        }
    }

    private fun stripMp3(source: File, target: File) {
        val len = source.length()
        if (len < 4L) throw IOException("MP3 file is too small.")

        RandomAccessFile(source, "r").use { raf ->
            var start = 0L
            var end = len
            val hdr = ByteArray(10)

            // Skip one or more leading ID3v2 tags.
            while (end - start >= 10L) {
                raf.seek(start)
                if (readFullyCount(raf, hdr) != 10) break
                if (hdr[0] != 'I'.code.toByte() || hdr[1] != 'D'.code.toByte() || hdr[2] != '3'.code.toByte()) {
                    break
                }
                val flags = hdr[5].toInt() and 0xFF
                val b6 = hdr[6].toInt() and 0xFF
                val b7 = hdr[7].toInt() and 0xFF
                val b8 = hdr[8].toInt() and 0xFF
                val b9 = hdr[9].toInt() and 0xFF
                if ((b6 or b7 or b8 or b9) and 0x80 != 0) {
                    throw IOException("Invalid ID3v2 syncsafe size.")
                }
                val bodySize = (b6 shl 21) or (b7 shl 14) or (b8 shl 7) or b9
                val footerSize = if ((flags and 0x10) != 0) 10 else 0
                val tagTotal = 10L + bodySize.toLong() + footerSize.toLong()
                if (start + tagTotal > end) {
                    throw IOException("Truncated ID3v2 tag.")
                }
                start += tagTotal
            }

            // Trim trailing ID3v1 tag (128 bytes starting with "TAG").
            if (end - start >= 128L) {
                val id3v1 = ByteArray(3)
                raf.seek(end - 128L)
                if (readFullyCount(raf, id3v1) == 3 &&
                    id3v1[0] == 'T'.code.toByte() &&
                    id3v1[1] == 'A'.code.toByte() &&
                    id3v1[2] == 'G'.code.toByte()
                ) {
                    end -= 128L
                }
            }

            // Trim trailing APEv2 tag (footer at end - 32 starting with "APETAGEX").
            if (end - start >= 32L) {
                val ape = ByteArray(32)
                raf.seek(end - 32L)
                if (readFullyCount(raf, ape) == 32 && matchesAscii(ape, 0, "APETAGEX")) {
                    val tagSize = readLeUInt32(ape, 12)
                    val flags = readLeUInt32(ape, 20)
                    val hasHeader = (flags and 0x80000000L) != 0L
                    val totalApe = tagSize + if (hasHeader) 32L else 0L
                    if (totalApe < 32L || totalApe > end - start) {
                        throw IOException("Invalid APEv2 tag size.")
                    }
                    end -= totalApe
                }
            }

            if (end - start < 2L) throw IOException("MP3 file contains no audio data after stripping tags.")

            val sync = ByteArray(2)
            raf.seek(start)
            if (readFullyCount(raf, sync) != 2 ||
                (sync[0].toInt() and 0xFF) != 0xFF ||
                (sync[1].toInt() and 0xE0) != 0xE0
            ) {
                throw IOException("MP3 file does not start with a valid MPEG frame sync.")
            }

            // Stream remaining clean MPEG byte slice.
            raf.seek(start)
            FileOutputStream(target).use { out ->
                val buf = ByteArray(STREAM_BUFFER_BYTES)
                var left = end - start
                while (left > 0L) {
                    val want = minOf(buf.size.toLong(), left).toInt()
                    val n = raf.read(buf, 0, want)
                    if (n <= 0) throw IOException("Unexpected end of MP3 file.")
                    out.write(buf, 0, n)
                    left -= n
                }
                out.flush()
            }
        }
    }

    private fun stripFlac(source: File, target: File) {
        val len = source.length()
        if (len < 8L) throw IOException("FLAC file is too small.")

        FileInputStream(source).use { input ->
            val magic = ByteArray(4)
            readExact(input, magic)
            if (!matchesAscii(magic, 0, "fLaC")) {
                throw IOException("Invalid FLAC signature.")
            }

            val keptBlocks = mutableListOf<Pair<Int, ByteArray>>()
            var seenStreamInfo = false
            var isLast = false
            var pos = 4L
            val hdr = ByteArray(4)

            while (!isLast) {
                readExact(input, hdr)
                pos += 4L
                val b0 = hdr[0].toInt() and 0xFF
                isLast = (b0 and 0x80) != 0
                val blockType = b0 and 0x7F
                if (blockType == 127) throw IOException("Invalid FLAC metadata block type.")
                val blockLen = ((hdr[1].toInt() and 0xFF) shl 16) or
                    ((hdr[2].toInt() and 0xFF) shl 8) or
                    (hdr[3].toInt() and 0xFF)
                if (pos + blockLen.toLong() > len) throw IOException("Truncated FLAC metadata block.")

                // Allow-list only non-text technical blocks: STREAMINFO (0) and SEEKTABLE (3).
                // Drops PADDING (1), APPLICATION (2), VORBIS_COMMENT (4), CUESHEET (5), PICTURE (6), and others.
                if (blockType == 0 || blockType == 3) {
                    if (blockType == 0) seenStreamInfo = true
                    val data = ByteArray(blockLen)
                    if (blockLen > 0) readExact(input, data)
                    keptBlocks.add(blockType to data)
                } else {
                    skipExact(input, blockLen.toLong())
                }
                pos += blockLen.toLong()
            }

            if (!seenStreamInfo || keptBlocks.isEmpty()) {
                throw IOException("FLAC file is missing STREAMINFO block.")
            }

            FileOutputStream(target).use { out ->
                out.write(magic)
                for (idx in keptBlocks.indices) {
                    val (blockType, data) = keptBlocks[idx]
                    val lastBit = if (idx == keptBlocks.lastIndex) 0x80 else 0x00
                    val size = data.size
                    out.write(lastBit or blockType)
                    out.write((size ushr 16) and 0xFF)
                    out.write((size ushr 8) and 0xFF)
                    out.write(size and 0xFF)
                    if (size > 0) out.write(data)
                }
                copyStream(input, out)
                out.flush()
            }
        }
    }

    private fun stripWav(source: File, target: File) {
        val len = source.length()
        if (len < 12L) throw IOException("WAV file is too small.")

        RandomAccessFile(source, "r").use { raf ->
            val riffHdr = ByteArray(12)
            if (readFullyCount(raf, riffHdr) != 12) throw IOException("Truncated WAV header.")
            if (!matchesAscii(riffHdr, 0, "RIFF") || !matchesAscii(riffHdr, 8, "WAVE")) {
                throw IOException("Invalid RIFF/WAVE signature.")
            }

            var seenFmt = false
            var seenData = false
            var totalWritten = 12L
            val chunkHdr = ByteArray(8)
            val buf = ByteArray(STREAM_BUFFER_BYTES)

            FileOutputStream(target).use { out ->
                // Placeholder RIFF header; chunkSize at offset 4 is patched below.
                out.write(riffHdr)

                var pos = 12L
                while (pos + 8L <= len) {
                    raf.seek(pos)
                    if (readFullyCount(raf, chunkHdr) != 8) break
                    val id = String(chunkHdr, 0, 4, Charsets.US_ASCII)
                    val chunkSize = readLeUInt32(chunkHdr, 4)
                    val paddedSize = chunkSize + (chunkSize and 1L)
                    if (pos + 8L + chunkSize > len) {
                        throw IOException("Truncated WAV chunk '$id'.")
                    }
                    // Allow-list only technical/audio chunks; strips LIST/INFO, id3, ID3, iXML, bext, JUNK, etc.
                    if (id == "fmt " || id == "fact" || id == "data") {
                        if (id == "fmt ") seenFmt = true
                        if (id == "data") seenData = true
                        out.write(chunkHdr)
                        var left = chunkSize
                        while (left > 0L) {
                            val want = minOf(buf.size.toLong(), left).toInt()
                            val n = raf.read(buf, 0, want)
                            if (n <= 0) throw IOException("Unexpected end of WAV chunk '$id'.")
                            out.write(buf, 0, n)
                            left -= n
                        }
                        if ((chunkSize and 1L) != 0L) {
                            out.write(0)
                        }
                        totalWritten += 8L + paddedSize
                    }
                    pos += 8L + paddedSize
                }
                out.flush()
            }

            if (!seenFmt || !seenData) {
                throw IOException("WAV file is missing fmt or data chunk.")
            }
            if (totalWritten - 8L > 0xFFFFFFFFL) {
                throw IOException("WAV output exceeds RIFF 4 GiB limit.")
            }

            // Patch RIFF size field (little-endian uint32 at byte offset 4).
            RandomAccessFile(target, "rw").use { outRaf ->
                val riffSize = totalWritten - 8L
                outRaf.seek(4L)
                outRaf.write((riffSize and 0xFFL).toInt())
                outRaf.write(((riffSize ushr 8) and 0xFFL).toInt())
                outRaf.write(((riffSize ushr 16) and 0xFFL).toInt())
                outRaf.write(((riffSize ushr 24) and 0xFFL).toInt())
            }
        }
    }

    private fun readFullyCount(raf: RandomAccessFile, dest: ByteArray): Int {
        var off = 0
        while (off < dest.size) {
            val n = raf.read(dest, off, dest.size - off)
            if (n <= 0) break
            off += n
        }
        return off
    }

    private fun readExact(input: InputStream, dest: ByteArray) {
        var off = 0
        while (off < dest.size) {
            val n = input.read(dest, off, dest.size - off)
            if (n <= 0) throw IOException("Unexpected end of audio stream.")
            off += n
        }
    }

    private fun skipExact(input: InputStream, count: Long) {
        var left = count
        val trash = ByteArray(minOf(STREAM_BUFFER_BYTES.toLong(), maxOf(1L, count)).toInt())
        while (left > 0L) {
            val skipped = input.skip(left)
            if (skipped > 0L) {
                left -= skipped
            } else {
                val want = minOf(trash.size.toLong(), left).toInt()
                val n = input.read(trash, 0, want)
                if (n <= 0) throw IOException("Unexpected end of audio stream while skipping metadata.")
                left -= n
            }
        }
    }

    private fun copyStream(input: InputStream, output: OutputStream) {
        val buf = ByteArray(STREAM_BUFFER_BYTES)
        while (true) {
            val n = input.read(buf)
            if (n <= 0) break
            output.write(buf, 0, n)
        }
    }

    private fun matchesAscii(bytes: ByteArray, offset: Int, text: String): Boolean {
        if (offset + text.length > bytes.size) return false
        for (i in text.indices) {
            if (bytes[offset + i] != text[i].code.toByte()) return false
        }
        return true
    }

    private fun readLeUInt32(bytes: ByteArray, offset: Int): Long =
        ((bytes[offset].toLong() and 0xFFL)) or
            ((bytes[offset + 1].toLong() and 0xFFL) shl 8) or
            ((bytes[offset + 2].toLong() and 0xFFL) shl 16) or
            ((bytes[offset + 3].toLong() and 0xFFL) shl 24)
}
