package com.postcog.lodnarb

import android.app.ActivityManager
import android.content.BroadcastReceiver
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.Process
import android.os.StatFs
import android.provider.MediaStore
import android.util.Log
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import com.facebook.react.bridge.Arguments
import com.facebook.react.bridge.Promise
import com.facebook.react.bridge.ReactApplicationContext
import com.facebook.react.bridge.ReactContextBaseJavaModule
import com.facebook.react.bridge.ReactMethod
import com.facebook.react.bridge.ReadableArray
import com.facebook.react.bridge.ReadableMap
import com.facebook.react.modules.core.DeviceEventManagerModule
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * React Native bridge (`LodnarbModuleHost`) for LODNARB's bundled native engine module worker.
 *
 * Security & privacy invariants:
 *   - Worker binary lives strictly in `applicationInfo.nativeLibraryDir` (`liblodnarb_module_worker.so`).
 *   - Never executes any file from `filesDir` or `noBackupFilesDir`.
 *   - Separate roots for `modules`, `module-models`, and `module-gallery` (no ID collisions).
 *   - Large model copies, resumable downloads, SHA-256 checks, and large `.lodmod` installs run
 *     natively in streams on background threads — never buffering GBs in JS base64.
 *   - Cancel runs on its own thread (never blocked behind a hung worker).
 *   - Never logs prompts or image bytes.
 */
class LodnarbModuleHostModule(reactContext: ReactApplicationContext) : ReactContextBaseJavaModule(reactContext) {

    override fun getName(): String = "LodnarbModuleHost"

    private val worker = ModuleWorkerProcess()
    private val executor = Executors.newSingleThreadExecutor { Thread(it, "lodnarb-module-host") }
    private val cancelExecutor = Executors.newSingleThreadExecutor { Thread(it, "lodnarb-module-cancel") }
    private val transferExecutor = Executors.newCachedThreadPool { Thread(it, "lodnarb-module-io") }
    private val workerBusy = AtomicBoolean(false)
    private val staleCleanupDone = AtomicBoolean(false)
    private val installActive = AtomicBoolean(false)
    private val downloadCancels = ConcurrentHashMap<String, AtomicBoolean>()
    private var cancelReceiverRegistered = false

    private val cancelReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == LodnarbService.ACTION_MODULE_CANCEL) {
                cancelExecutor.execute {
                    worker.cancelAndWaitOrKill(ModuleWorkerProcess.DEFAULT_CANCEL_GRACE_MS)
                }
                emitEvent("LodnarbModuleCancelRequested", Arguments.createMap())
            }
        }
    }

    init {
        registerCancelReceiver()
    }

    private fun registerCancelReceiver() {
        if (cancelReceiverRegistered) return
        try {
            val filter = IntentFilter(LodnarbService.ACTION_MODULE_CANCEL)
            ContextCompat.registerReceiver(
                reactApplicationContext,
                cancelReceiver,
                filter,
                ContextCompat.RECEIVER_NOT_EXPORTED,
            )
            cancelReceiverRegistered = true
        } catch (e: Throwable) {
            Log.w(TAG, "Could not register module cancel receiver: ${e.message}")
        }
    }

    override fun invalidate() {
        if (cancelReceiverRegistered) {
            try { reactApplicationContext.unregisterReceiver(cancelReceiver) } catch (_: Throwable) {}
            cancelReceiverRegistered = false
        }
        worker.forceKill()
        executor.shutdownNow()
        cancelExecutor.shutdownNow()
        transferExecutor.shutdownNow()
        super.invalidate()
    }

    @ReactMethod
    fun addListener(eventName: String) { /* required by NativeEventEmitter */ }

    @ReactMethod
    fun removeListeners(count: Int) { /* required by NativeEventEmitter */ }

    private fun modulesRootDir(): File =
        File(reactApplicationContext.noBackupFilesDir, "modules").apply { mkdirs() }

    private fun modelsRootDir(): File =
        File(reactApplicationContext.noBackupFilesDir, "module-models").apply { mkdirs() }

    private fun galleryRootDir(): File =
        File(reactApplicationContext.noBackupFilesDir, "module-gallery").apply { mkdirs() }

    private fun freeBytesFor(dir: File): Long = try {
        StatFs(dir.apply { mkdirs() }.absolutePath).availableBytes
    } catch (_: Throwable) {
        0L
    }

    private fun workerLaunch(dspDir: File? = null): ModuleWorkerLaunch {
        val nativeDir = File(reactApplicationContext.applicationInfo.nativeLibraryDir)
        val exe = File(nativeDir, WORKER_LIB_NAME)
        return ModuleWorkerLaunch(
            workerExecutable = exe,
            nativeLibraryDir = nativeDir,
            parentPid = Process.myPid(),
            dspLibraryDir = dspDir,
        )
    }

    @ReactMethod
    fun isWorkerAvailable(promise: Promise) {
        val exe = File(reactApplicationContext.applicationInfo.nativeLibraryDir, WORKER_LIB_NAME)
        promise.resolve(exe.isFile && exe.canExecute())
    }

    @ReactMethod
    fun isWorkerAlive(promise: Promise) {
        promise.resolve(worker.isRunning())
    }

    /** V5: True while a prior load/probe/job/unload still owns the single worker thread. */
    @ReactMethod
    fun isWorkerThreadBusy(promise: Promise) {
        promise.resolve(workerBusy.get())
    }

    /** S3: Reset cancel ONCE at Create (never inside runJob, so cancel during suspend is kept). */
    @ReactMethod
    fun resetCancel(promise: Promise) {
        worker.resetCancel()
        promise.resolve(null)
    }

    @ReactMethod
    fun getModulesRoot(promise: Promise) {
        promise.resolve(modulesRootDir().absolutePath)
    }

    @ReactMethod
    fun getModelsRoot(promise: Promise) {
        promise.resolve(modelsRootDir().absolutePath)
    }

    @ReactMethod
    fun getGalleryRoot(promise: Promise) {
        promise.resolve(galleryRootDir().absolutePath)
    }

    @ReactMethod
    fun getMemoryInfo(promise: Promise) {
        try {
            val am = reactApplicationContext.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            val mi = ActivityManager.MemoryInfo()
            am?.getMemoryInfo(mi)
            val total = if (mi.totalMem > 0L) mi.totalMem else readMeminfoBytes("MemTotal")
            val avail = if (mi.availMem > 0L) mi.availMem else readMeminfoBytes("MemAvailable")
            val map = Arguments.createMap().apply {
                putDouble("totalBytes", total.toDouble())
                putDouble("availableBytes", avail.toDouble())
                putDouble("reclaimableBytes", avail.toDouble())
            }
            promise.resolve(map)
        } catch (e: Throwable) {
            promise.reject("MODULE_MEM_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun setKeepAlive(active: Boolean, status: String, progress: Int, canCancel: Boolean, promise: Promise) {
        try {
            val intent = Intent(reactApplicationContext, LodnarbService::class.java).apply {
                action = LodnarbService.ACTION_MODULE_KEEPALIVE
                putExtra(LodnarbService.EXTRA_MODULE_ACTIVE, active)
                putExtra(LodnarbService.EXTRA_STATUS, status)
                putExtra(LodnarbService.EXTRA_MODULE_PROGRESS, progress)
                putExtra(LodnarbService.EXTRA_MODULE_CAN_CANCEL, canCancel)
            }
            if (active) {
                ContextCompat.startForegroundService(reactApplicationContext, intent)
            } else {
                reactApplicationContext.startService(intent)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "module keepAlive($active) refused: ${e.message}")
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun isModelVerified(modelId: String, fileName: String, expectedSize: Double, expectedSha256: String, promise: Promise) {
        transferExecutor.execute {
            try {
                // V9/V6: Check content-addressed folder (by SHA-256) and re-hash unmarked files of matching size.
                val targetDir = ModuleFileInstaller.resolveModelDir(modelsRootDir(), modelId)
                val target = ModuleFileInstaller.resolveDirectFile(targetDir, fileName)
                promise.resolve(ModuleFileInstaller.verifyOrRehashModel(target, expectedSize.toLong(), expectedSha256))
            } catch (_: Throwable) {
                promise.resolve(false)
            }
        }
    }

    /** V7: Lists actual installed module folders & manifests on disk so JS can rebuild registry. */
    @ReactMethod
    fun listInstalledOnDisk(promise: Promise) {
        transferExecutor.execute {
            try {
                val items = ModuleFileInstaller.listInstalledModulesOnDisk(modulesRootDir())
                val arr = Arguments.createArray()
                for (m in items) {
                    val map = Arguments.createMap()
                    map.putString("id", m["id"] as String)
                    map.putString("current", m["current"] as? String)
                    map.putString("previous", m["previous"] as? String)
                    val vArr = Arguments.createArray()
                    @Suppress("UNCHECKED_CAST")
                    for (v in (m["versions"] as List<Map<String, Any?>>)) {
                        val vm = Arguments.createMap()
                        vm.putString("version", v["version"] as String)
                        vm.putString("manifestJson", v["manifestJson"] as String)
                        vm.putDouble("sizeBytes", (v["sizeBytes"] as Long).toDouble())
                        vArr.pushMap(vm)
                    }
                    map.putArray("versions", vArr)
                    arr.pushMap(map)
                }
                promise.resolve(arr)
            } catch (e: Throwable) {
                promise.reject("MODULE_LIST_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun copyModelFile(
        modelId: String,
        fileName: String,
        sourceUri: String,
        expectedSize: Double,
        expectedSha256: String,
        promise: Promise,
    ) {
        transferExecutor.execute {
            val cancelFlag = AtomicBoolean(false)
            downloadCancels[modelId] = cancelFlag
            // S4: Keep foreground service alive during multi-GB model import.
            pushKeepAliveDirect(true, "Importing model…", 0, false)
            try {
                // V1/V9: Validate modelKey (SHA-256 or id) and fileName against canonical parent before ANY write.
                val targetDir = ModuleFileInstaller.resolveModelDir(modelsRootDir(), modelId).apply { mkdirs() }
                val target = ModuleFileInstaller.resolveDirectFile(targetDir, fileName)
                val uri = Uri.parse(sourceUri)
                val stream = reactApplicationContext.contentResolver.openInputStream(uri)
                    ?: error("Could not open selected file.")
                var lastEmit = 0L
                val result = stream.use { input ->
                    ModuleFileInstaller.copyAndVerifyModel(
                        source = input,
                        expectedSize = expectedSize.toLong(),
                        expectedSha256 = expectedSha256,
                        target = target,
                        freeBytes = freeBytesFor(targetDir),
                        progress = { done, total ->
                            val now = System.currentTimeMillis()
                            if (now - lastEmit >= 250L || done == total) {
                                lastEmit = now
                                val pct = if (total > 0L) ((done * 100L) / total).toInt().coerceIn(0, 100) else -1
                                pushKeepAliveDirect(true, "Importing model…", pct, false)
                                emitTransferProgress(modelId, done, total)
                            }
                        },
                        cancelled = { cancelFlag.get() },
                    )
                }
                promise.resolve(Arguments.createMap().apply {
                    putDouble("bytes", result.bytes.toDouble())
                    putString("sha256", result.sha256)
                    putString("path", target.absolutePath)
                })
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_MODEL_COPY_FAILED", e.message, e)
            } finally {
                pushKeepAliveDirect(false, "", -1, false)
                downloadCancels.remove(modelId)
            }
        }
    }

    @ReactMethod
    fun downloadModel(
        modelId: String,
        fileName: String,
        url: String,
        expectedSize: Double,
        expectedSha256: String,
        promise: Promise,
    ) {
        transferExecutor.execute {
            val cancelFlag = AtomicBoolean(false)
            downloadCancels[modelId] = cancelFlag
            // S4: Keep foreground service alive during multi-GB model download.
            pushKeepAliveDirect(true, "Downloading model…", 0, false)
            try {
                // V1/V9: Validate modelKey (SHA-256 or id) and fileName against canonical parent before ANY write.
                val targetDir = ModuleFileInstaller.resolveModelDir(modelsRootDir(), modelId).apply { mkdirs() }
                val target = ModuleFileInstaller.resolveDirectFile(targetDir, fileName)
                var lastEmit = 0L
                val result = ModuleFileInstaller.downloadModelResumable(
                    url = url,
                    expectedSize = expectedSize.toLong(),
                    expectedSha256 = expectedSha256,
                    target = target,
                    freeBytes = freeBytesFor(targetDir),
                    progress = { done, total ->
                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 250L || done == total) {
                            lastEmit = now
                            val pct = if (total > 0L) ((done * 100L) / total).toInt().coerceIn(0, 100) else -1
                            pushKeepAliveDirect(true, "Downloading model…", pct, false)
                            emitTransferProgress(modelId, done, total)
                        }
                    },
                    cancelled = { cancelFlag.get() },
                )
                promise.resolve(Arguments.createMap().apply {
                    putDouble("bytes", result.bytes.toDouble())
                    putString("sha256", result.sha256)
                    putString("path", target.absolutePath)
                })
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_MODEL_DOWNLOAD_FAILED", e.message, e)
            } finally {
                pushKeepAliveDirect(false, "", -1, false)
                downloadCancels.remove(modelId)
            }
        }
    }

    @ReactMethod
    fun cancelModelTransfer(modelId: String, promise: Promise) {
        downloadCancels[modelId]?.set(true)
        promise.resolve(null)
    }

    /** Brief 095 §8: Bounded HTTPS-only fetch with fixed User-Agent "LODNARB" and no cookies. */
    @ReactMethod
    fun fetchCatalogText(url: String, maxBytes: Double, expectedSha256: String?, promise: Promise) {
        transferExecutor.execute {
            try {
                val limit = maxBytes.toLong().coerceIn(1L, 2L * 1024L * 1024L)
                val body = ModuleFileInstaller.fetchTextBounded(
                    rawUrl = url,
                    maxBytes = limit,
                    expectedSha256 = expectedSha256,
                )
                promise.resolve(body)
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("CATALOG_FETCH_FAILED", e.message, e)
            }
        }
    }

    /** Brief 095 §7/§8: Streaming, resumable HTTPS-only package download checked by size and SHA-256. */
    @ReactMethod
    fun downloadPackage(
        packageKey: String,
        fileName: String,
        url: String,
        expectedSize: Double,
        expectedSha256: String,
        promise: Promise,
    ) {
        transferExecutor.execute {
            val cancelFlag = AtomicBoolean(false)
            downloadCancels[packageKey] = cancelFlag
            pushKeepAliveDirect(true, "Downloading module…", 0, false)
            try {
                val dlRoot = File(reactApplicationContext.cacheDir, "catalog-downloads").apply { mkdirs() }
                val target = ModuleFileInstaller.resolveDirectFile(dlRoot, fileName)
                var lastEmit = 0L
                val result = ModuleFileInstaller.downloadModelResumable(
                    url = url,
                    expectedSize = expectedSize.toLong(),
                    expectedSha256 = expectedSha256,
                    target = target,
                    freeBytes = freeBytesFor(dlRoot),
                    progress = { done, total ->
                        val now = System.currentTimeMillis()
                        if (now - lastEmit >= 250L || done == total) {
                            lastEmit = now
                            val pct = if (total > 0L) ((done * 100L) / total).toInt().coerceIn(0, 100) else -1
                            pushKeepAliveDirect(true, "Downloading module…", pct, false)
                            emitTransferProgress(packageKey, done, total)
                        }
                    },
                    cancelled = { cancelFlag.get() },
                )
                promise.resolve(Arguments.createMap().apply {
                    putDouble("bytes", result.bytes.toDouble())
                    putString("sha256", result.sha256)
                    putString("path", target.absolutePath)
                })
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_PACKAGE_DOWNLOAD_FAILED", e.message, e)
            } finally {
                pushKeepAliveDirect(false, "", -1, false)
                downloadCancels.remove(packageKey)
            }
        }
    }

    /** Brief 096 C7: Removes a finished/rejected/cancelled package archive from cache/catalog-downloads. */
    @ReactMethod
    fun removeDownloadedPackage(fileName: String, promise: Promise) {
        transferExecutor.execute {
            try {
                val dlRoot = File(reactApplicationContext.cacheDir, "catalog-downloads")
                if (dlRoot.isDirectory) {
                    val target = ModuleFileInstaller.resolveDirectFile(dlRoot, fileName)
                    if (target.isFile) target.delete()
                }
                promise.resolve(null)
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_REMOVE_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun installLodmodFromUri(sourceUri: String, promise: Promise) {
        // X1: Prevent startup cleanup from racing with an active install.
        staleCleanupDone.set(true)
        installActive.set(true)
        transferExecutor.execute {
            val tmpZip = File(reactApplicationContext.cacheDir, "lodmod-import-${System.currentTimeMillis()}.lodmod")
            try {
                val uri = Uri.parse(sourceUri)
                val input = reactApplicationContext.contentResolver.openInputStream(uri)
                    ?: error("Could not open package file.")
                input.use { src -> tmpZip.outputStream().use { dst -> src.copyTo(dst) } }
                val stagingRoot = File(modulesRootDir(), ".incoming-${System.currentTimeMillis()}")
                val info = ModuleFileInstaller.extractLodmodVerified(
                    zipFile = tmpZip,
                    stagingDir = stagingRoot,
                    freeBytes = freeBytesFor(modulesRootDir()),
                )
                // S2/V1: Validate id & version via strict direct-child resolution BEFORE moving.
                val modDir = ModuleFileInstaller.resolveDirectChild(modulesRootDir(), info.id)
                if (!ModuleFileInstaller.isValidVersion(info.version)) {
                    deleteRecursiveWritable(stagingRoot)
                    throw ModuleFileException(ModuleFileInstaller.ERR_UNSAFE_PATH, "Invalid version: ${info.version}")
                }
                val destStagingParent = File(modDir, ".staging").apply { mkdirs() }
                val destStaging = File(destStagingParent, info.version).canonicalFile
                if (destStaging.parentFile?.path != destStagingParent.canonicalPath) {
                    deleteRecursiveWritable(stagingRoot)
                    throw ModuleFileException(ModuleFileInstaller.ERR_UNSAFE_PATH, "Staging path escaped module directory.")
                }
                if (destStaging.exists()) deleteRecursiveWritable(destStaging)
                if (!stagingRoot.renameTo(destStaging)) {
                    deleteRecursiveWritable(stagingRoot)
                    error("Could not move staged package into place.")
                }
                promise.resolve(Arguments.createMap().apply {
                    putString("id", info.id)
                    putString("version", info.version)
                    putString("entryLibrary", info.entryLibrary)
                    putString("dspLibraryDir", info.dspLibraryDir)
                    putString("layoutFile", info.layoutFile)
                    putString("licenseSpdx", info.licenseSpdx)
                    putDouble("totalBytes", info.totalBytes.toDouble())
                    putString("packageSha256", info.packageSha256)
                    putString("manifestJson", info.manifestJson)
                    val arr = Arguments.createArray()
                    info.loadOrder.forEach { arr.pushString(it) }
                    putArray("loadOrder", arr)
                })
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_PACKAGE_FAILED", e.message, e)
            } finally {
                tmpZip.delete()
                installActive.set(false)
            }
        }
    }

    @ReactMethod
    fun chmodReadOnly(path: String, promise: Promise) {
        try {
            val f = File(path)
            if (f.exists()) f.setReadOnly()
            promise.resolve(null)
        } catch (e: Throwable) {
            promise.reject("MODULE_CHMOD_FAILED", e.message, e)
        }
    }

    /** V2: Separate checked direct-child removals — no general removePath exposed to JS. */
    @ReactMethod
    fun removeModuleVersion(moduleId: String, version: String, promise: Promise) {
        try {
            val modDir = ModuleFileInstaller.resolveDirectChild(modulesRootDir(), moduleId)
            if (!ModuleFileInstaller.isValidVersion(version)) {
                promise.reject(ModuleFileInstaller.ERR_UNSAFE_PATH, "Invalid version.")
                return
            }
            val versionsDir = File(modDir, "versions")
            if (versionsDir.isDirectory) {
                val target = File(versionsDir, version).canonicalFile
                if (target.parentFile?.path != versionsDir.canonicalPath) {
                    promise.reject(ModuleFileInstaller.ERR_UNSAFE_PATH, "Version path escaped root.")
                    return
                }
                deleteRecursiveWritable(target)
            }
            promise.resolve(null)
        } catch (e: ModuleFileException) {
            promise.reject(e.code, e.message, e)
        } catch (e: Throwable) {
            promise.reject("MODULE_REMOVE_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun removeModuleAll(moduleId: String, promise: Promise) {
        try {
            ModuleFileInstaller.removeModuleAll(modulesRootDir(), moduleId)
            promise.resolve(null)
        } catch (e: ModuleFileException) {
            promise.reject(e.code, e.message, e)
        } catch (e: Throwable) {
            promise.reject("MODULE_REMOVE_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun removeStaging(moduleId: String, version: String, promise: Promise) {
        try {
            val modDir = ModuleFileInstaller.resolveDirectChild(modulesRootDir(), moduleId)
            if (!ModuleFileInstaller.isValidVersion(version)) {
                promise.reject(ModuleFileInstaller.ERR_UNSAFE_PATH, "Invalid version.")
                return
            }
            val stagingDir = File(modDir, ".staging")
            val target = File(stagingDir, version).canonicalFile
            if (target.parentFile?.path == stagingDir.canonicalPath) {
                deleteRecursiveWritable(target)
            }
            promise.resolve(null)
        } catch (e: ModuleFileException) {
            promise.reject(e.code, e.message, e)
        } catch (e: Throwable) {
            promise.reject("MODULE_REMOVE_FAILED", e.message, e)
        }
    }

    private fun moduleFiles(promise: Promise, block: () -> Any?) {
        transferExecutor.execute {
            try {
                promise.resolve(block())
            } catch (e: ModuleFileException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_FILES_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun promoteStaging(moduleId: String, version: String, promise: Promise) = moduleFiles(promise) {
        ModuleFileInstaller.promoteStaging(modulesRootDir(), moduleId, version)
        null
    }

    @ReactMethod
    fun hasModuleVersion(moduleId: String, version: String, promise: Promise) = moduleFiles(promise) {
        ModuleFileInstaller.hasVersion(modulesRootDir(), moduleId, version)
    }

    @ReactMethod
    fun writeModulePointer(moduleId: String, current: String?, previous: String?, promise: Promise) = moduleFiles(promise) {
        ModuleFileInstaller.writePointer(modulesRootDir(), moduleId, current, previous)
        null
    }

    @ReactMethod
    fun readModulePointer(moduleId: String, promise: Promise) = moduleFiles(promise) {
        val (current, previous) = ModuleFileInstaller.readPointer(modulesRootDir(), moduleId)
        Arguments.createMap().apply {
            putString("current", current)
            putString("previous", previous)
        }
    }

    @ReactMethod
    fun removeModel(modelKey: String, promise: Promise) {
        try {
            val target = ModuleFileInstaller.resolveModelDir(modelsRootDir(), modelKey)
            deleteRecursiveWritable(target)
            promise.resolve(null)
        } catch (e: ModuleFileException) {
            promise.reject(e.code, e.message, e)
        } catch (e: Throwable) {
            promise.reject("MODULE_REMOVE_FAILED", e.message, e)
        }
    }

    @ReactMethod
    fun removeGalleryImage(fileName: String, promise: Promise) {
        try {
            val target = ModuleFileInstaller.resolveDirectFile(galleryRootDir(), fileName)
            deleteRecursiveWritable(target)
            promise.resolve(null)
        } catch (e: ModuleFileException) {
            promise.reject(e.code, e.message, e)
        } catch (e: Throwable) {
            promise.reject("MODULE_REMOVE_FAILED", e.message, e)
        }
    }

    /** Brief 089 (3): Removes stale temp files and lists complete PNG files in the gallery folder. */
    @ReactMethod
    fun listGalleryFiles(promise: Promise) {
        transferExecutor.execute {
            try {
                val files = ModuleFileInstaller.reconcileGalleryDir(galleryRootDir())
                val arr = Arguments.createArray()
                for (entry in files) {
                    val map = Arguments.createMap().apply {
                        putString("fileName", entry["fileName"] as String)
                        putString("path", entry["path"] as String)
                        putDouble("sizeBytes", ((entry["sizeBytes"] as? Long) ?: 0L).toDouble())
                        putDouble("createdAt", ((entry["createdAt"] as? Long) ?: 0L).toDouble())
                        putInt("width", (entry["width"] as? Int) ?: 0)
                        putInt("height", (entry["height"] as? Int) ?: 0)
                    }
                    arr.pushMap(map)
                }
                promise.resolve(arr)
            } catch (e: Throwable) {
                promise.reject("GALLERY_LIST_FAILED", e.message, e)
            }
        }
    }

    @ReactMethod
    fun cleanupStaleStaging(promise: Promise) {
        // X1: Run at most once per app start, never while an install is running.
        if (installActive.get() || !staleCleanupDone.compareAndSet(false, true)) {
            promise.resolve(null)
            return
        }
        transferExecutor.execute {
            try {
                if (!installActive.get()) {
                    ModuleFileInstaller.cleanupStaleStaging(modulesRootDir())
                }
            } catch (_: Throwable) {}
            promise.resolve(null)
        }
    }

    @ReactMethod
    fun probeHealth(
        moduleId: String,
        version: String,
        entryLibrary: String,
        loadOrder: ReadableArray,
        dspLibraryDir: String?,
        promise: Promise,
    ) {
        executor.execute {
            workerBusy.set(true)
            val result = Arguments.createMap()
            try {
                worker.resetCancel()
                val modDir = File(File(ModuleFileInstaller.resolveDirectChild(modulesRootDir(), moduleId), "versions"), version)
                val dspDir = dspLibraryDir?.takeIf { it.isNotBlank() }?.let { File(modDir, it) }
                val deps = (0 until loadOrder.size()).mapNotNull { loadOrder.getString(it) }
                worker.load(workerLaunch(dspDir), modDir, entryLibrary, deps, timeoutMs = 15_000L)
                worker.unload(timeoutMs = 5_000L)
                worker.stop()
                result.putBoolean("ok", true)
            } catch (e: Throwable) {
                worker.forceKill()
                worker.stop()
                result.putBoolean("ok", false)
                result.putString("error", e.message ?: "health probe failed")
            } finally {
                workerBusy.set(false)
            }
            promise.resolve(result)
        }
    }

    @ReactMethod
    fun runJob(req: ReadableMap, promise: Promise) {
        // S3: Do NOT call worker.resetCancel() here — reset once at Create so a cancel
        // during chat suspend is never lost.
        executor.execute {
            workerBusy.set(true)
            try {
                val moduleId = req.getString("moduleId") ?: error("missing moduleId")
                val version = req.getString("version") ?: error("missing version")
                val entryLibrary = req.getString("entryLibrary") ?: error("missing entryLibrary")
                val requestJson = req.getString("requestJson") ?: "{}"
                val outputPath = req.getString("outputPath") ?: error("missing outputPath")
                val modelDir = if (req.hasKey("modelDir") && !req.isNull("modelDir")) {
                    req.getString("modelDir")
                } else {
                    modelsRootDir().absolutePath
                }
                val dspRel = if (req.hasKey("dspLibraryDir") && !req.isNull("dspLibraryDir")) req.getString("dspLibraryDir") else null
                val loadArr = req.getArray("loadOrder")
                val deps = if (loadArr != null) (0 until loadArr.size()).mapNotNull { loadArr.getString(it) } else emptyList()

                val modDir = File(File(File(modulesRootDir(), moduleId), "versions"), version)
                val dspDir = dspRel?.takeIf { it.isNotBlank() }?.let { File(modDir, it) }
                worker.load(workerLaunch(dspDir), modDir, entryLibrary, deps)

                val jobId = System.currentTimeMillis()
                var lastNotifMs = 0L
                val res = worker.generate(jobId, requestJson, modelDir = modelDir) { p ->
                    val pct = (p.fraction * 100.0).toInt().coerceIn(0, 100)
                    val nowMs = System.currentTimeMillis()
                    if (nowMs - lastNotifMs >= 250L || (p.totalSteps > 0 && p.step >= p.totalSteps)) {
                        lastNotifMs = nowMs
                        val statusLine = if (p.totalSteps > 0) {
                            "${p.stage.ifBlank { "Working" }} (${p.step}/${p.totalSteps})"
                        } else {
                            p.stage.ifBlank { "Working..." }
                        }
                        pushKeepAliveDirect(true, statusLine, pct, true)
                    }
                    val ev = Arguments.createMap().apply {
                        putDouble("jobId", p.jobId.toDouble())
                        putInt("stageCode", p.stageCode)
                        putInt("step", p.step)
                        putInt("totalSteps", p.totalSteps)
                        putDouble("fraction", p.fraction)
                        putDouble("elapsedUs", p.elapsedUs.toDouble())
                        putString("stage", p.stage)
                        putString("message", p.message)
                    }
                    emitEvent("LodnarbModuleProgress", ev)
                }

                if (res.status == 0) {
                    // M4: Refuse status=0 with no data or FD-only output; success means a complete PNG is on disk.
                    val outFile = File(outputPath)
                    outFile.parentFile?.mkdirs()
                    ModuleFileInstaller.writeValidatedImageOutput(res.status, res.mimeType, res.blob, outFile)
                }

                val out = Arguments.createMap().apply {
                    putInt("status", res.status)
                    putDouble("durationUs", res.durationUs.toDouble())
                    putDouble("peakRamBytes", res.peakRamBytes.toDouble())
                    putString("mimeType", res.mimeType)
                    putString("metaJson", res.metaJson)
                    putString("outputPath", outputPath)
                    putString("error", res.error)
                }
                promise.resolve(out)
            } catch (e: ModuleWorkerException) {
                promise.reject(e.code, e.message, e)
            } catch (e: Throwable) {
                promise.reject("MODULE_RUN_FAILED", e.message, e)
            } finally {
                try { worker.unload(timeoutMs = 5_000L) } catch (_: Throwable) {}
                try { worker.stop() } catch (_: Throwable) {}
                workerBusy.set(false)
            }
        }
    }

    @ReactMethod
    fun cancelJob(graceMs: Double, promise: Promise) {
        val grace = if (graceMs > 0) graceMs.toLong() else ModuleWorkerProcess.DEFAULT_CANCEL_GRACE_MS
        worker.requestCancel()
        cancelExecutor.execute {
            worker.cancelAndWaitOrKill(grace)
        }
        promise.resolve(null)
    }

    @ReactMethod
    fun stopWorker(promise: Promise) {
        // R4: Run on cancelExecutor so a hung worker on `executor` never blocks stopWorker().
        cancelExecutor.execute {
            worker.cancelAndWaitOrKill(1500L)
            promise.resolve(null)
        }
    }

    /** R7: Real host check before granting an HTP lease again after a worker ends. */
    @ReactMethod
    fun probeHtpAvailable(promise: Promise) {
        val out = Arguments.createMap()
        if (worker.isRunning()) {
            out.putBoolean("available", false)
            out.putString("reason", "Module worker process is still alive.")
        } else {
            out.putBoolean("available", true)
        }
        promise.resolve(out)
    }

    /** R6: Saves a generated PNG file to the phone's gallery via MediaStore. */
    @ReactMethod
    fun saveImageToGallery(pngPath: String, displayName: String, promise: Promise) {
        transferExecutor.execute {
            try {
                val src = File(pngPath.removePrefix("file://"))
                if (!src.isFile) {
                    promise.reject("IMAGE_NOT_FOUND", "Image file does not exist.")
                    return@execute
                }
                val safeName = displayName.replace(Regex("[^A-Za-z0-9._-]"), "_").ifBlank { "lodnarb-${System.currentTimeMillis()}.png" }
                val values = ContentValues().apply {
                    put(MediaStore.Images.Media.DISPLAY_NAME, safeName)
                    put(MediaStore.Images.Media.MIME_TYPE, "image/png")
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        put(MediaStore.Images.Media.RELATIVE_PATH, "${Environment.DIRECTORY_PICTURES}/LODNARB")
                        put(MediaStore.Images.Media.IS_PENDING, 1)
                    }
                }
                val resolver = reactApplicationContext.contentResolver
                val uri = resolver.insert(MediaStore.Images.Media.EXTERNAL_CONTENT_URI, values)
                    ?: error("Could not create MediaStore entry.")
                resolver.openOutputStream(uri)?.use { out ->
                    src.inputStream().use { input -> input.copyTo(out) }
                } ?: error("Could not open MediaStore output stream.")
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    values.clear()
                    values.put(MediaStore.Images.Media.IS_PENDING, 0)
                    resolver.update(uri, values, null, null)
                }
                promise.resolve(uri.toString())
            } catch (e: Throwable) {
                promise.reject("IMAGE_SAVE_FAILED", e.message, e)
            }
        }
    }

    /** R6: Shares a generated PNG file through LODNARB's FileProvider (image-share/). */
    @ReactMethod
    fun shareImage(pngPath: String, promise: Promise) {
        try {
            val src = File(pngPath.removePrefix("file://"))
            if (!src.isFile) {
                promise.reject("IMAGE_NOT_FOUND", "Image file does not exist.")
                return
            }
            val shareDir = File(reactApplicationContext.cacheDir, "image-share").apply { mkdirs() }
            shareDir.listFiles()?.forEach { it.delete() }
            val staged = File(shareDir, "lodnarb-image-${System.currentTimeMillis()}.png")
            src.copyTo(staged, overwrite = true)
            val authority = "${reactApplicationContext.packageName}.fileprovider"
            val contentUri = FileProvider.getUriForFile(reactApplicationContext, authority, staged)
            val send = Intent(Intent.ACTION_SEND).apply {
                type = "image/png"
                putExtra(Intent.EXTRA_STREAM, contentUri)
                addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
            }
            val chooser = Intent.createChooser(send, "Share image").apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            reactApplicationContext.startActivity(chooser)
            promise.resolve(null)
        } catch (e: Throwable) {
            promise.reject("IMAGE_SHARE_FAILED", e.message, e)
        }
    }

    private fun pushKeepAliveDirect(active: Boolean, status: String, progress: Int, canCancel: Boolean) {
        try {
            val intent = Intent(reactApplicationContext, LodnarbService::class.java).apply {
                action = LodnarbService.ACTION_MODULE_KEEPALIVE
                putExtra(LodnarbService.EXTRA_MODULE_ACTIVE, active)
                putExtra(LodnarbService.EXTRA_STATUS, status)
                putExtra(LodnarbService.EXTRA_MODULE_PROGRESS, progress)
                putExtra(LodnarbService.EXTRA_MODULE_CAN_CANCEL, canCancel)
            }
            if (active) {
                ContextCompat.startForegroundService(reactApplicationContext, intent)
            } else {
                reactApplicationContext.startService(intent)
            }
        } catch (e: Throwable) {
            Log.w(TAG, "module keepAlive($active) refused: ${e.message}")
        }
    }

    private fun emitTransferProgress(modelId: String, done: Long, total: Long) {
        val ev = Arguments.createMap().apply {
            putString("modelId", modelId)
            putDouble("bytesWritten", done.toDouble())
            putDouble("totalBytes", total.toDouble())
        }
        emitEvent("LodnarbModuleModelProgress", ev)
    }

    private fun deleteRecursiveWritable(file: File) {
        if (!file.exists()) return
        if (file.isDirectory) {
            file.listFiles()?.forEach { deleteRecursiveWritable(it) }
        }
        file.setWritable(true)
        file.delete()
    }

    private fun readMeminfoBytes(key: String): Long = try {
        File("/proc/meminfo").useLines { lines ->
            lines.firstOrNull { it.startsWith("$key:") }
                ?.filter(Char::isDigit)?.toLongOrNull()?.times(1024L) ?: 0L
        }
    } catch (_: Throwable) {
        0L
    }

    private fun emitEvent(name: String, params: ReadableMap) {
        try {
            reactApplicationContext
                .getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter::class.java)
                .emit(name, params)
        } catch (_: Throwable) {
            // JS listener may not be attached.
        }
    }

    private companion object {
        const val TAG = "LodnarbModuleHost"
        const val WORKER_LIB_NAME = "liblodnarb_module_worker.so"
    }
}
