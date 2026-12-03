package com.postcog.lodnarb

import android.content.Context
import android.security.keystore.KeyGenParameterSpec
import android.security.keystore.KeyPermanentlyInvalidatedException
import android.security.keystore.KeyProperties
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteBuffer
import java.nio.file.Files
import java.nio.file.StandardCopyOption
import java.security.GeneralSecurityException
import java.security.KeyStore
import javax.crypto.AEADBadTagException
import javax.crypto.Cipher
import javax.crypto.KeyGenerator
import javax.crypto.SecretKey
import javax.crypto.spec.GCMParameterSpec

/**
 * A small encrypted credential store: one AES-256-GCM blob per reference, under a
 * non-exportable AndroidKeyStore key, in `noBackupFilesDir` (never part of Auto Backup, so a
 * restore can never bring back ciphertext whose key did not travel with it).
 *
 * File layout: `VSS1` | generation (8 bytes, big-endian) | iv length (1) | iv | ciphertext+tag.
 * The generation is plaintext so compare-and-swap works even when a blob cannot be decrypted,
 * and it is bound into the GCM additional data together with the reference, so a blob cannot
 * be moved to another profile's reference or have its generation rewritten undetected.
 *
 * Writes are atomic (temp file, fsync, atomic rename) and serialized by one lock. A blob the
 * Keystore can no longer decrypt is reported as UNREADABLE with a reason — never thrown at the
 * caller, never deleted here. Secret contents never appear in an exception or a log.
 */
class LodnarbSecretStore(context: Context) {

    companion object {
        private const val KEYSTORE = "AndroidKeyStore"
        private const val KEY_ALIAS = "lodnarb.secret.v1"
        private const val DIR = "lodnarb-secrets"
        private val MAGIC = byteArrayOf(0x56, 0x53, 0x53, 0x31) // "VSS1"
        private val REF = Regex("^[a-z0-9][a-z0-9._-]{0,127}$")
        private const val TAG_BITS = 128
        /** Overwrite whatever is there (including an unreadable blob). */
        const val ANY_GENERATION = -1L
    }

    sealed class ReadResult {
        data class Ok(val json: String, val generation: Long) : ReadResult()
        object Missing : ReadResult()
        data class Unreadable(val reason: String, val generation: Long?) : ReadResult()
    }

    sealed class WriteResult {
        data class Ok(val generation: Long) : WriteResult()
        data class Conflict(val currentGeneration: Long?) : WriteResult()
        data class Failed(val reason: String) : WriteResult()
    }

    private val dir = File(context.noBackupFilesDir, DIR)
    private val lock = Any()

    fun isValidRef(ref: String): Boolean = REF.matches(ref)

    private fun fileFor(ref: String): File {
        require(isValidRef(ref)) { "invalid secret reference" }
        return File(dir, "$ref.bin")
    }

    private fun aad(ref: String, generation: Long): ByteArray = "$ref#$generation".toByteArray(Charsets.UTF_8)

    private fun keyStore(): KeyStore = KeyStore.getInstance(KEYSTORE).apply { load(null) }

    private fun existingKey(): SecretKey? = keyStore().getKey(KEY_ALIAS, null) as? SecretKey

    private fun newKey(): SecretKey {
        val generator = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, KEYSTORE)
        generator.init(
            KeyGenParameterSpec.Builder(KEY_ALIAS, KeyProperties.PURPOSE_ENCRYPT or KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .setRandomizedEncryptionRequired(true)
                .build(),
        )
        return generator.generateKey()
    }

    fun read(ref: String): ReadResult = synchronized(lock) { readLocked(ref) }

    private fun readLocked(ref: String): ReadResult {
        val file = fileFor(ref)
        if (!file.exists()) return ReadResult.Missing
        val bytes = try {
            file.readBytes()
        } catch (e: Exception) {
            return ReadResult.Unreadable("io_${e.javaClass.simpleName}", null)
        }
        if (bytes.size < MAGIC.size + 8 + 1 || !bytes.copyOfRange(0, MAGIC.size).contentEquals(MAGIC)) {
            return ReadResult.Unreadable("corrupt", null)
        }
        val buf = ByteBuffer.wrap(bytes)
        buf.position(MAGIC.size)
        val generation = buf.long
        val ivLen = buf.get().toInt() and 0xff
        if (ivLen == 0 || buf.remaining() <= ivLen) return ReadResult.Unreadable("corrupt", generation)
        val iv = ByteArray(ivLen).also { buf.get(it) }
        val ciphertext = ByteArray(buf.remaining()).also { buf.get(it) }
        val key = try {
            existingKey()
        } catch (e: Exception) {
            return ReadResult.Unreadable("key_unavailable", generation)
        } ?: return ReadResult.Unreadable("key_missing", generation)
        return try {
            val cipher = Cipher.getInstance("AES/GCM/NoPadding")
            cipher.init(Cipher.DECRYPT_MODE, key, GCMParameterSpec(TAG_BITS, iv))
            cipher.updateAAD(aad(ref, generation))
            ReadResult.Ok(String(cipher.doFinal(ciphertext), Charsets.UTF_8), generation)
        } catch (e: KeyPermanentlyInvalidatedException) {
            ReadResult.Unreadable("key_invalidated", generation)
        } catch (e: AEADBadTagException) {
            ReadResult.Unreadable("decrypt_failed", generation)
        } catch (e: GeneralSecurityException) {
            ReadResult.Unreadable("decrypt_failed_${e.javaClass.simpleName}", generation)
        }
    }

    /**
     * Writes `json` under `ref`. `expectedGeneration`: [ANY_GENERATION] overwrites, `0` requires
     * that nothing exists, any other value must equal the stored generation — a stale writer
     * (one holding a refresh token that has since rotated) gets [WriteResult.Conflict].
     */
    fun write(ref: String, json: String, expectedGeneration: Long): WriteResult = synchronized(lock) { writeLocked(ref, json, expectedGeneration) }

    private fun writeLocked(ref: String, json: String, expectedGeneration: Long): WriteResult {
        val current = readLocked(ref)
        val currentGeneration: Long? = when (current) {
            is ReadResult.Ok -> current.generation
            is ReadResult.Missing -> 0L
            is ReadResult.Unreadable -> current.generation
        }
        if (expectedGeneration != ANY_GENERATION && currentGeneration != expectedGeneration) {
            return WriteResult.Conflict(currentGeneration)
        }
        val next = (currentGeneration ?: 0L) + 1L
        return try {
            val cipher = encryptingCipher()
            cipher.updateAAD(aad(ref, next))
            val ciphertext = cipher.doFinal(json.toByteArray(Charsets.UTF_8))
            val iv = cipher.iv
            val out = ByteBuffer.allocate(MAGIC.size + 8 + 1 + iv.size + ciphertext.size)
                .put(MAGIC).putLong(next).put(iv.size.toByte()).put(iv).put(ciphertext).array()
            writeAtomically(fileFor(ref), out)
            WriteResult.Ok(next)
        } catch (e: Exception) {
            WriteResult.Failed("write_${e.javaClass.simpleName}")
        }
    }

    /** A cipher under the store key; a permanently invalidated key is replaced (its blobs were already unreadable). */
    private fun encryptingCipher(): Cipher {
        val cipher = Cipher.getInstance("AES/GCM/NoPadding")
        try {
            cipher.init(Cipher.ENCRYPT_MODE, existingKey() ?: newKey())
        } catch (e: KeyPermanentlyInvalidatedException) {
            keyStore().deleteEntry(KEY_ALIAS)
            cipher.init(Cipher.ENCRYPT_MODE, newKey())
        }
        return cipher
    }

    private fun writeAtomically(target: File, bytes: ByteArray) {
        if (!dir.exists() && !dir.mkdirs()) throw java.io.IOException("cannot create store directory")
        val tmp = File(dir, "${target.name}.tmp")
        FileOutputStream(tmp).use { out ->
            out.write(bytes)
            out.fd.sync()
        }
        Files.move(tmp.toPath(), target.toPath(), StandardCopyOption.ATOMIC_MOVE, StandardCopyOption.REPLACE_EXISTING)
    }

    fun delete(ref: String) = synchronized(lock) {
        val file = fileFor(ref)
        File(dir, "${file.name}.tmp").delete()
        file.delete()
        Unit
    }
}
