package com.postcog.lodnarb

import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.nio.charset.StandardCharsets

internal data class ModuleWorkerFrame(
    val type: Int,
    val flags: Int,
    val payload: ByteArray,
)

/**
 * Pure JVM codec for the LMIP binary framed IPC protocol (shared with `lodnarb_module_worker.c`).
 *
 * Header (12 bytes, little-endian):
 *   0..3 : "LMIP"
 *   4..5 : uint16 type
 *   6..7 : uint16 flags
 *   8..11: uint32 payload_len
 */
internal object ModuleWorkerProtocol {
    val MAGIC = byteArrayOf('L'.code.toByte(), 'M'.code.toByte(), 'I'.code.toByte(), 'P'.code.toByte())
    const val HEADER_BYTES = 12
    const val MAX_CONTROL_BYTES = 1 * 1024 * 1024
    const val MAX_FRAME_BYTES = 128 * 1024 * 1024

    // Host -> Worker
    const val TYPE_LOAD = 0x0001
    const val TYPE_GENERATE = 0x0002
    const val TYPE_CANCEL = 0x0003
    const val TYPE_MEMORY_INFO = 0x0004
    const val TYPE_UNLOAD = 0x0005
    const val TYPE_SHUTDOWN = 0x0006

    // Worker -> Host
    const val TYPE_LOADED = 0x0081
    const val TYPE_PROGRESS = 0x0082
    const val TYPE_RESULT_HEADER = 0x0083
    const val TYPE_RESULT_BLOB = 0x0084
    const val TYPE_MEMORY_INFO_RESP = 0x0085
    const val TYPE_UNLOADED = 0x0086
    const val TYPE_LOG = 0x0087
    const val TYPE_ERROR = 0x0088

    fun writeFrame(out: OutputStream, type: Int, flags: Int, payload: ByteArray) {
        if (payload.size > MAX_FRAME_BYTES) {
            throw ModuleWorkerException(ModuleWorkerProcess.ERR_PROTOCOL, "Outgoing frame exceeds maximum size.")
        }
        val hdr = ByteArray(HEADER_BYTES)
        System.arraycopy(MAGIC, 0, hdr, 0, 4)
        hdr[4] = (type and 0xFF).toByte()
        hdr[5] = ((type ushr 8) and 0xFF).toByte()
        hdr[6] = (flags and 0xFF).toByte()
        hdr[7] = ((flags ushr 8) and 0xFF).toByte()
        val len = payload.size
        hdr[8] = (len and 0xFF).toByte()
        hdr[9] = ((len ushr 8) and 0xFF).toByte()
        hdr[10] = ((len ushr 16) and 0xFF).toByte()
        hdr[11] = ((len ushr 24) and 0xFF).toByte()
        synchronized(out) {
            out.write(hdr)
            if (payload.isNotEmpty()) {
                out.write(payload)
            }
            out.flush()
        }
    }

    fun writeJson(out: OutputStream, type: Int, json: String) {
        val bytes = json.toByteArray(StandardCharsets.UTF_8)
        if (bytes.size > MAX_CONTROL_BYTES) {
            throw ModuleWorkerException(ModuleWorkerProcess.ERR_PROTOCOL, "Control JSON exceeds maximum size.")
        }
        writeFrame(out, type, 0, bytes)
    }

    /** Returns null on clean EOF at a frame boundary; throws on truncated or invalid frame. */
    fun readFrame(input: InputStream): ModuleWorkerFrame? {
        val hdr = ByteArray(HEADER_BYTES)
        val first = input.read()
        if (first < 0) return null
        hdr[0] = first.toByte()
        readFully(input, hdr, 1, HEADER_BYTES - 1)
        for (i in 0..3) {
            if (hdr[i] != MAGIC[i]) {
                throw ModuleWorkerException(ModuleWorkerProcess.ERR_PROTOCOL, "Invalid LMIP frame magic.")
            }
        }
        val type = (hdr[4].toInt() and 0xFF) or ((hdr[5].toInt() and 0xFF) shl 8)
        val flags = (hdr[6].toInt() and 0xFF) or ((hdr[7].toInt() and 0xFF) shl 8)
        val lenLong = (hdr[8].toLong() and 0xFFL) or
            ((hdr[9].toLong() and 0xFFL) shl 8) or
            ((hdr[10].toLong() and 0xFFL) shl 16) or
            ((hdr[11].toLong() and 0xFFL) shl 24)
        if (lenLong < 0L || lenLong > MAX_FRAME_BYTES.toLong()) {
            throw ModuleWorkerException(ModuleWorkerProcess.ERR_PROTOCOL, "Incoming frame exceeds maximum size.")
        }
        val payload = ByteArray(lenLong.toInt())
        if (payload.isNotEmpty()) {
            readFully(input, payload, 0, payload.size)
        }
        return ModuleWorkerFrame(type, flags, payload)
    }

    private fun readFully(input: InputStream, buf: ByteArray, offset: Int, length: Int) {
        var read = 0
        while (read < length) {
            val n = input.read(buf, offset + read, length - read)
            if (n < 0) throw EOFException("Unexpected EOF inside LMIP frame.")
            read += n
        }
    }
}
