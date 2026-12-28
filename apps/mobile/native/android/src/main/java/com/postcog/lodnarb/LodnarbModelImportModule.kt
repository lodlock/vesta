package com.postcog.lodnarb

import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.ParcelFileDescriptor
import android.os.PowerManager
import android.os.Process
import android.os.SystemClock
import android.provider.DocumentsContract
import android.provider.OpenableColumns
import android.system.Os
import com.facebook.react.bridge.*
import java.io.File
import java.io.FileNotFoundException
import java.util.concurrent.CancellationException
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Imports a model file that the user picked in the system's file picker, from the phone or a USB
 * stick, straight into the models folder: one copy, with progress and cancel (see [ModelFileCopy]).
 */
class LodnarbModelImportModule(reactContext: ReactApplicationContext) :
    ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbModelImport"

    /** The last imported file, for the offer to delete it. Only that one can be deleted here. */
    private data class Original(val uri: Uri, val bytes: Long, val modified: Long?)

    private val running = AtomicBoolean(false)
    @Volatile private var cancelled = false
    @Volatile private var original: Original? = null

    override fun invalidate() {
        cancelled = true
        super.invalidate()
    }

    /** Resolves with the size, the SHA-256 and whether the original may be offered for deletion. */
    @ReactMethod
    fun importFile(uriText: String, targetPath: String, promise: Promise) {
        if (!running.compareAndSet(false, true)) {
            promise.reject("IMPORT_ERROR", "Another import is running.")
            return
        }
        cancelled = false
        original = null
        Thread({
            val awake = keepAwake()
            try {
                promise.resolve(copy(Uri.parse(uriText), insideModels(targetPath)))
            } catch (e: CancellationException) {
                promise.reject("CANCELLED", "Cancelled.")
            } catch (e: ModelFileCopy.NoSpace) {
                promise.reject("NO_SPACE", e.message, e, Arguments.createMap().apply {
                    putDouble("needed", e.needed.toDouble())
                    putDouble("free", e.free.toDouble())
                })
            } catch (e: ModelFileCopy.NotGguf) {
                promise.reject("NOT_GGUF", e.message, e)
            } catch (e: Exception) {
                promise.reject("IMPORT_ERROR", e.message ?: e.javaClass.simpleName, e)
            } finally {
                running.set(false)
                try { awake?.release() } catch (e: RuntimeException) { /* it ran out by itself */ }
            }
        }, "lodnarb-model-import").start()
    }

    @ReactMethod
    fun cancelImport() {
        cancelled = true
    }

    /**
     * Deletes the file that was imported last, once the user has agreed. Refused when it is another
     * file, when it has changed since, or when the copy at [keptPath] is not there in full.
     */
    @ReactMethod
    fun deleteOriginal(uriText: String, keptPath: String, promise: Promise) {
        Thread {
            try {
                val known = original
                val uri = Uri.parse(uriText)
                val now = describe(uri)
                if (known == null || known.uri != uri || insideModels(keptPath).length() != known.bytes ||
                    now.bytes != known.bytes || now.modified != known.modified) {
                    promise.reject("ORIGINAL_CHANGED", "The original is not the file that was imported.")
                    return@Thread
                }
                val gone = DocumentsContract.deleteDocument(reactApplicationContext.contentResolver, uri)
                original = null
                if (gone) promise.resolve(null) else promise.reject("DELETE_ERROR", "Android did not delete the file.")
            } catch (e: Exception) {
                promise.reject("DELETE_ERROR", e.message ?: e.javaClass.simpleName, e)
            }
        }.start()
    }

    private fun copy(uri: Uri, target: File): WritableMap {
        val resolver = reactApplicationContext.contentResolver
        val facts = describe(uri)
        val pipe: ParcelFileDescriptor = resolver.openFileDescriptor(uri, "r")
            ?: throw FileNotFoundException("The file could not be opened.")
        val onPhone = ModelFileCopy.onPhone(
            try { Os.readlink("/proc/self/fd/${pipe.fd}") } catch (e: Exception) { null })
        val size = if (pipe.statSize >= 0) pipe.statSize else facts.bytes
        var last = 0L
        val copied = ParcelFileDescriptor.AutoCloseInputStream(pipe).use { input ->
            ModelFileCopy({ cancelled }, { phase, done ->
                val now = SystemClock.elapsedRealtime()
                if (now - last >= 500) {
                    last = now
                    report(phase, done, size)
                }
            }).run(input, size, target, target.parentFile!!.usableSpace)
        }
        val deletable = onPhone && facts.deletable && facts.bytes == copied.bytes
        if (deletable) original = Original(uri, copied.bytes, facts.modified)
        return Arguments.createMap().apply {
            putDouble("sizeBytes", copied.bytes.toDouble())
            putString("sha256", copied.sha256)
            putBoolean("originalDeletable", deletable)
        }
    }

    private class Facts(val bytes: Long, val modified: Long?, val deletable: Boolean)

    private fun describe(uri: Uri): Facts {
        val context = reactApplicationContext
        var bytes = -1L
        var modified: Long? = null
        var flags = 0
        context.contentResolver.query(uri, null, null, null, null)?.use { row ->
            if (row.moveToFirst()) {
                fun number(name: String): Long? =
                    row.getColumnIndex(name).takeIf { it >= 0 && !row.isNull(it) }?.let(row::getLong)
                bytes = number(OpenableColumns.SIZE) ?: -1L
                modified = number(DocumentsContract.Document.COLUMN_LAST_MODIFIED)
                flags = (number(DocumentsContract.Document.COLUMN_FLAGS) ?: 0L).toInt()
            }
        }
        val mayWrite = context.checkUriPermission(uri, Process.myPid(), Process.myUid(),
            Intent.FLAG_GRANT_WRITE_URI_PERMISSION) == PackageManager.PERMISSION_GRANTED
        val deletable = mayWrite && DocumentsContract.isDocumentUri(context, uri) &&
            flags and DocumentsContract.Document.FLAG_SUPPORTS_DELETE != 0
        return Facts(bytes, modified, deletable)
    }

    /** JavaScript names the file; it may only be one directly in the models folder. */
    private fun insideModels(path: String): File {
        val models = File(reactApplicationContext.filesDir, "models").canonicalFile
        val file = File(Uri.parse(path).path ?: "").canonicalFile
        require(file.parentFile == models) { "Not a file in the models folder." }
        return file
    }

    private fun report(phase: String, done: Long, total: Long) {
        if (!reactApplicationContext.hasActiveReactInstance()) return
        reactApplicationContext.emitDeviceEvent("lodnarbModelImport", Arguments.createMap().apply {
            putString("phase", phase)
            putDouble("done", done.toDouble())
            putDouble("total", total.toDouble())
        })
    }

    /** The screen may go dark during a long copy. The permission is not in every build. */
    private fun keepAwake(): PowerManager.WakeLock? = try {
        (reactApplicationContext.getSystemService(Context.POWER_SERVICE) as PowerManager)
            .newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "lodnarb:model-import")
            .apply { setReferenceCounted(false); acquire(3 * 60 * 60 * 1000L) }
    } catch (e: SecurityException) {
        null
    }
}
