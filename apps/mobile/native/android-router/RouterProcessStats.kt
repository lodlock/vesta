package com.postcog.lodnarb

import android.app.ActivityManager
import android.content.Context
import android.os.Debug
import android.os.IBinder
import android.os.Process
import java.io.File

/**
 * Process-footprint numbers, read by a process about ITSELF.
 *
 * Self-inspection on purpose. ActivityManager.getProcessMemoryInfo can be asked
 * about another pid, but Android has progressively restricted it and it returns
 * zeroed structs rather than an error when it declines — which on a memory
 * screen reads as "this process uses no memory". A process reading its own
 * /proc entry and its own Debug.MemoryInfo is never restricted and never has to
 * be believed conditionally. So :router reports :router, main reports main, and
 * the two are put side by side in TypeScript.
 *
 * Every field is nullable and absent when it could not be read. LODNARB's rule
 * that absent is a value and 0 is a claim applies to a memory reading exactly
 * as it does to a tokens/second figure.
 */
internal object RouterProcessStats {

    /**
     * Returns a JSON-ready map of this process's own footprint.
     *
     * pssKb comes from Debug.MemoryInfo (the number `adb shell dumpsys meminfo`
     * reports, so an external cross-check is possible). rssKb and vmSizeKb come
     * from /proc/self/status, which costs a file read rather than the full
     * page-walk Debug.MemoryInfo does.
     */
    fun snapshot(): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        out["pid"] = Process.myPid()
        out["pssKb"] = pssKb()
        out["rssKb"] = procStatusKb("VmRSS")
        out["vmSizeKb"] = procStatusKb("VmSize")
        out["heapUsedKb"] = runCatching {
            (Runtime.getRuntime().totalMemory() - Runtime.getRuntime().freeMemory()) / 1024
        }.getOrNull()
        out["nativeHeapKb"] = runCatching { Debug.getNativeHeapAllocatedSize() / 1024 }.getOrNull()
        return out
    }

    private fun pssKb(): Long? = runCatching {
        val info = Debug.MemoryInfo()
        Debug.getMemoryInfo(info)
        info.totalPss.toLong()
    }.getOrNull()

    /** One `Key:  <n> kB` line out of /proc/self/status. Null if absent or unparseable. */
    private fun procStatusKb(key: String): Long? = runCatching {
        File("/proc/self/status").useLines { lines ->
            lines.firstOrNull { it.startsWith("$key:") }
                ?.substringAfter(':')
                ?.trim()
                ?.removeSuffix(" kB")
                ?.trim()
                ?.toLongOrNull()
        }
    }.getOrNull()

    /**
     * EVIDENCE about whether a pid is alive. Not a verdict.
     *
     * The verdict lives in TypeScript (lib/router-spike/liveness.ts), because
     * the first version of it lived here, said "no" about a process that was
     * answering IPC at the time, and could not be tested without a device.
     *
     * What changed, and why it matters:
     *
     *   `File("/proc/<pid>").exists()` was the whole check. On Android 10 and
     *   later /proc is mounted hidepid=2, so an app cannot stat the /proc entry
     *   of a process it is not — including its own app's other process. The
     *   call returns false, and `exists()` has no way to say "I was not allowed
     *   to look". A live router therefore read as dead.
     *
     * So each source reports separately, nullable where it can decline, and
     * NOTHING here decides. `procEntryVisible = false` in particular is not a
     * death: it is the absence of a reading.
     */
    fun livenessEvidence(context: Context, pid: Int, binder: IBinder?): Map<String, Any?> {
        val out = LinkedHashMap<String, Any?>()
        out["pid"] = if (pid > 0) pid else null

        // A live binder proxy cannot outlive its hosting process, and consulting
        // it needs no permission. The strongest positive available.
        out["binderAlive"] = binder?.let { runCatching { it.isBinderAlive }.getOrNull() }

        val listed = runningAppPids(context)
        out["processListAvailable"] = listed != null
        out["processListed"] = if (listed == null || pid <= 0) null else listed.contains(pid)

        out["procEntryVisible"] = if (pid > 0) File("/proc/$pid").exists() else null
        return out
    }

    /**
     * The pids of this app's own running processes, or null if the list declined.
     *
     * `getRunningAppProcesses()` has been narrowed repeatedly, but the narrowing
     * left exactly this case intact: a normal app still sees ITS OWN processes.
     * That is all we are asking about, and unlike /proc it is not gated on
     * ptrace-shaped permissions.
     *
     * Null when the manager is absent or returns nothing at all. An empty list
     * is not "no processes are running" — the caller is one — so it is reported
     * as no answer rather than as an answer of none.
     */
    private fun runningAppPids(context: Context): Set<Int>? = runCatching {
        val manager = context.getSystemService(Context.ACTIVITY_SERVICE) as? ActivityManager
            ?: return@runCatching null
        val processes = manager.runningAppProcesses ?: return@runCatching null
        if (processes.isEmpty()) return@runCatching null
        processes.map { it.pid }.toSet()
    }.getOrNull()

    /**
     * The same precedence as resolveLiveness() in TypeScript, for the ONE place
     * Kotlin has to decide for itself: waiting for a killed pid to actually go.
     *
     * Returns "alive", "dead" or "unknown", and "unknown" is a real answer that
     * the caller must not spend as "dead".
     */
    fun livenessVerdict(context: Context, pid: Int, binder: IBinder?): String {
        val evidence = livenessEvidence(context, pid, binder)
        if (pid > 0) {
            if (evidence["binderAlive"] == true) return "alive"
            if (evidence["processListed"] == true) return "alive"
            if (evidence["procEntryVisible"] == true) return "alive"
        }
        if (pid <= 0) return "unknown"
        if (evidence["processListAvailable"] == true && evidence["processListed"] == false) {
            return "dead"
        }
        return "unknown"
    }
}
