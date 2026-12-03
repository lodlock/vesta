package com.postcog.lodnarb

/**
 * Which assistant invocation owns which MainActivity instance. Pure Kotlin (no Android types)
 * so the whole state machine runs under a plain JVM test; LodnarbAssistInvocations is the
 * Android glue that feeds it lifecycle events and applies its decisions.
 *
 * WHY THIS EXISTS. MainActivity is `singleTask` and the assistant card renders inside it, so the
 * "assistant" and the full app are one Activity. Ownership used to be decided in JS alone, and
 * JS cannot own an instance that has not initialized React Native: when an invocation was
 * consumed by an old (finishing) root and Android then created a NEW instance, the new root saw
 * no pending invocation and fell through to the full app on whatever chat was selected. Here
 * every invocation carries an opaque token in its MainActivity intent, and every instance is
 * bound — or refused — by explicit transitions:
 *
 *   invocation: OFFERED → BOUND → ENDED | TRANSFERRED     (and SUPERSEDED by the next issue)
 *   instance:   ASSISTANT(token) | APP | DISMISSED
 *
 * No timing windows. A token is only ever honoured while its invocation is live; ENDED,
 * SUPERSEDED and TRANSFERRED are terminal, so a late callback for invocation N can never finish
 * or modify the instance invocation N+1 now owns.
 *
 * FAIL CLOSED. An arriving instance whose token cannot be established as live (process loss,
 * already ended, forged extra on the exported Activity) is dismissed before it is ever shown —
 * unless the user themselves opened it (Recents), or it was restoring a full-app session.
 *
 * RECREATION. An instance's identity is what it was showing, not its launch intent: RN's
 * `onNewIntent` never calls `setIntent`, so a card delivered by `onNewIntent` is invisible in
 * `activity.intent`. [saved] records the instance's own token and whether it ever hosted the
 * full app; a recreation with that state restores from it alone, re-validated against this
 * registry (a saved token is never authority by itself). Without saved state — a fresh
 * instance, or a destruction that never saved — the intent is all there is.
 *
 * LAUNCH STATE. A newly mounted React root reads [launch]. Only `APP` is a verified ordinary
 * entry; `ENDED`, `PENDING` and `UNKNOWN` are not, so nothing there may end a session another
 * instance or a newer invocation owns.
 *
 * Not thread-safe by design of its callers: every method is called on the main thread (Activity
 * callbacks, and the React methods post there). `@Synchronized` anyway, because the bridge's
 * offer() can be reached from LodnarbVoiceActivity and a lapse here would be a silent ownership
 * bug rather than a crash.
 */
class AssistInvocationCore(
    private val newToken: () -> String,
    private val maxRecords: Int = 16,
) {

    enum class InvocationState { OFFERED, BOUND, ENDED, SUPERSEDED, TRANSFERRED }

    enum class HostMode { ASSISTANT, APP, DISMISSED }

    /** How an instance leaves when its invocation is over. */
    enum class Dismissal {
        /** Created for the assistant and never the full app: nothing of the user's is lost. */
        FINISH,

        /** Has hosted the full app: the user's session stays, the task just goes behind. */
        MOVE_TASK_BACK,
    }

    /** What an arriving (created or re-intented) instance must do before it is shown. */
    sealed class Arrival {
        object ShowAssistant : Arrival()
        object ShowApp : Arrival()

        /** Leave the instance as it is: it is showing another, live invocation. */
        object Ignore : Arrival()
        data class Dismiss(val how: Dismissal) : Arrival()
    }

    enum class FinishOutcome {
        /** The owning instance was told to finish. */
        FINISHED,

        /** The owning instance hosted the full app; its task was moved back. */
        MOVED_BACK,

        /** No instance yet: the invocation is ended, and its arrival will be dismissed. */
        DEFERRED,

        /** Already ended, superseded or handed to the full app: nothing is touched. */
        STALE,

        /** The user opened the app over this invocation: it is ended, the app is left alone. */
        NOT_OWNER,

        /** Never issued in this process. */
        UNKNOWN,
    }

    data class FinishDecision(val outcome: FinishOutcome, val hostKey: Int? = null, val how: Dismissal? = null)

    enum class TransferOutcome { TRANSFERRED, STALE, UNKNOWN }

    enum class LaunchState {
        /** Bound to the live invocation `token`, which JS has already been handed. */
        ASSISTANT,

        /** Bound to the live invocation `token`, still waiting in the bridge to be read. */
        PENDING,

        /** A verified ordinary entry: the full app, shown as the user's own. */
        APP,

        /** Dismissed, or its invocation is over: native is closing it. */
        ENDED,

        /** The instance this answer would describe is gone, and was not dismissed. */
        UNKNOWN,

        /** No MainActivity arrival recorded in this process: the hooks never ran. */
        NONE,
    }

    /**
     * `awaiting`: the live invocation bound to no instance — its arrival, or its recreation,
     * is still to come. Whoever mounts meanwhile must not end it.
     */
    data class Launch(val state: LaunchState, val token: String?, val awaiting: String? = null)

    data class Issued(val id: Long, val token: String)

    /**
     * What an instance saves for its own recreation. `fromHistory`: whether its intent already
     * carried FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY when saved — a flag the recreation inherits,
     * and which then says nothing about the user reopening it now.
     */
    data class Saved(val mode: String?, val token: String?, val hostedApp: Boolean, val fromHistory: Boolean)

    private class Record(val id: Long, var state: InvocationState, var hostKey: Int? = null)

    private class Host(
        var mode: HostMode,
        var token: String?,
        /** True once this instance has shown the full app; it is then never destroyed for us. */
        var hostedApp: Boolean,
        /** Its latest arrival was dismissed: never a verified app entry, whatever its mode. */
        var dismissed: Boolean = false,
    )

    // Insertion-ordered so trimming drops the oldest terminal records first.
    private val records = LinkedHashMap<String, Record>()
    private val hosts = HashMap<Int, Host>()
    private var lastId = 0L

    /** The instance that most recently arrived; the one a newly mounted React root belongs to. */
    private var latestKey: Int? = null

    /** Whether any instance has arrived in this process. */
    private var arrived = false

    /** What [launch] reports once the latest instance is destroyed: ENDED or UNKNOWN. */
    private var latestGone = LaunchState.UNKNOWN

    private fun Record.live() = state == InvocationState.OFFERED || state == InvocationState.BOUND

    // ── Invocations ─────────────────────────────────────────────────────────────────────────

    /** A new invocation. Every earlier live one is superseded: at most one is ever live. */
    @Synchronized
    fun issue(): Issued {
        for (r in records.values) if (r.live()) r.state = InvocationState.SUPERSEDED
        var token = newToken()
        while (records.containsKey(token)) token = newToken()
        val id = ++lastId
        records[token] = Record(id, InvocationState.OFFERED)
        trim()
        return Issued(id, token)
    }

    /** Done, timeout, Back, Cancel: end `token`'s invocation and say how its instance leaves. */
    @Synchronized
    fun finish(token: String): FinishDecision {
        val r = records[token] ?: return FinishDecision(FinishOutcome.UNKNOWN)
        if (!r.live()) return FinishDecision(FinishOutcome.STALE)
        r.state = InvocationState.ENDED
        val key = r.hostKey ?: return FinishDecision(FinishOutcome.DEFERRED)
        val host = hosts[key] ?: return FinishDecision(FinishOutcome.DEFERRED)
        if (host.mode != HostMode.ASSISTANT || host.token != token) {
            return FinishDecision(FinishOutcome.NOT_OWNER)
        }
        host.token = null
        return if (host.hostedApp) {
            host.mode = HostMode.APP
            FinishDecision(FinishOutcome.MOVED_BACK, key, Dismissal.MOVE_TASK_BACK)
        } else {
            host.mode = HostMode.DISMISSED
            FinishDecision(FinishOutcome.FINISHED, key, Dismissal.FINISH)
        }
    }

    /**
     * Open chat (or the user returning to an abandoned card): the full app owns the instance
     * from now on. Terminal, so a dismissal still pending for this invocation finds it STALE
     * and closes nothing.
     */
    @Synchronized
    fun transfer(token: String): TransferOutcome {
        val r = records[token] ?: return TransferOutcome.UNKNOWN
        if (r.state == InvocationState.TRANSFERRED) return TransferOutcome.TRANSFERRED
        if (!r.live()) return TransferOutcome.STALE
        r.state = InvocationState.TRANSFERRED
        r.hostKey?.let { hosts[it] }?.let { host ->
            if (host.token == token) {
                host.mode = HostMode.APP
                host.token = null
                host.hostedApp = true
                host.dismissed = false
            }
        }
        return TransferOutcome.TRANSFERRED
    }

    // ── Activity lifecycle ──────────────────────────────────────────────────────────────────

    /**
     * A new MainActivity instance. `saved` is what [saved] wrote for its predecessor before a
     * recreation, or null (a fresh instance, or a destruction that saved nothing). With saved
     * state the instance restores its OWN identity and the intent's token is ignored: the
     * intent names the launch that created the original instance, not what it showed last.
     */
    @Synchronized
    fun onCreate(key: Int, token: String?, fromHistory: Boolean, saved: Saved?): Arrival {
        arrive(key)
        val host = Host(HostMode.APP, null, hostedApp = true)
        hosts[key] = host
        if (saved != null) return restore(key, host, saved, fromHistory && !saved.fromHistory)
        if (token == null) return Arrival.ShowApp
        val r = records[token]
        if (r != null && r.live()) {
            unbindPredecessor(r, token)
            bind(r, key, host, token, hostedApp = false)
            return Arrival.ShowAssistant
        }
        if (r?.state == InvocationState.TRANSFERRED) return Arrival.ShowApp
        // Ended, superseded, or unknown to this process. Shown only as the user's own choice.
        if (fromHistory) return Arrival.ShowApp
        return dismissArrival(host, Dismissal.FINISH)
    }

    /** The singleTask instance re-delivered an intent. `finishing`: it is already on its way out. */
    @Synchronized
    fun onNewIntent(key: Int, token: String?, fromHistory: Boolean, finishing: Boolean): Arrival {
        arrive(key)
        // An instance this core never saw arrive: assume it may hold the user's app.
        val host = hosts.getOrPut(key) { Host(HostMode.APP, null, hostedApp = true) }
        if (finishing) return Arrival.Ignore
        if (token == null) {
            // The user opened LODNARB (launcher, deep link, a continuation). Any invocation this
            // instance was showing no longer owns it.
            showApp(host)
            return Arrival.ShowApp
        }
        val r = records[token]
        if (r != null && r.live()) {
            if (host.mode == HostMode.APP && !host.dismissed) host.hostedApp = true
            bind(r, key, host, token, hostedApp = host.hostedApp)
            return Arrival.ShowAssistant
        }
        if (r?.state == InvocationState.TRANSFERRED || fromHistory) {
            showApp(host)
            return Arrival.ShowApp
        }
        // A late intent for an invocation that is over. It must not bring the app forward.
        val showing = host.token?.let { records[it] }
        if (host.mode == HostMode.ASSISTANT && showing != null && showing.live()) return Arrival.Ignore
        return dismissArrival(host, if (host.hostedApp) Dismissal.MOVE_TASK_BACK else Dismissal.FINISH)
    }

    /** onUserLeaveHint: the live invocation this instance is showing, if any, for JS to end. */
    @Synchronized
    fun onUserLeaveHint(key: Int): String? {
        val host = hosts[key] ?: return null
        if (host.mode != HostMode.ASSISTANT) return null
        val token = host.token ?: return null
        return if (records[token]?.state == InvocationState.BOUND) token else null
    }

    /**
     * What a recreation of this instance may restore: its mode, the live invocation it is
     * showing (if any), and whether it ever hosted the full app. Never a grant: [onCreate]
     * re-validates all of it against this registry, which a new process does not have.
     */
    @Synchronized
    fun saved(key: Int, fromHistory: Boolean): Saved {
        // An instance this core never saw arrive: as in onNewIntent, assume it may hold the app.
        val host = hosts[key] ?: return Saved(SAVED_APP, null, hostedApp = true, fromHistory = fromHistory)
        val token = host.token?.takeIf { host.mode == HostMode.ASSISTANT && records[it]?.live() == true }
        val mode = when {
            host.mode == HostMode.APP && !host.dismissed -> SAVED_APP
            token != null -> SAVED_ASSISTANT
            else -> SAVED_DISMISSED
        }
        return Saved(mode, token, host.hostedApp, fromHistory)
    }

    @Synchronized
    fun onDestroy(key: Int) {
        val host = hosts.remove(key)
        // The invocation itself is unchanged: a recreation that restores its token rebinds it if
        // it is still live, and is dismissed if it is not.
        for (r in records.values) if (r.hostKey == key) r.hostKey = null
        if (latestKey == key) {
            latestKey = null
            // A root that asks after its instance is gone gets no verified entry: ENDED if the
            // instance was being closed, otherwise UNKNOWN — never the old NONE, which the
            // launch gate read as an ordinary launch and ended a newer invocation's card.
            latestGone = if (host != null && closing(host)) LaunchState.ENDED else LaunchState.UNKNOWN
        }
    }

    /**
     * What the most recently arrived instance is for — read by a newly mounted React root.
     * `pendingToken`: the invocation the bridge still holds unread (its transcript has not been
     * handed to JS), or null.
     */
    @Synchronized
    fun launch(pendingToken: String? = null): Launch {
        val awaiting = records.entries.firstOrNull { (_, r) -> r.live() && r.hostKey == null }?.key
        if (!arrived) return Launch(LaunchState.NONE, null, awaiting)
        val key = latestKey ?: return Launch(latestGone, null, awaiting)
        val host = hosts[key] ?: return Launch(LaunchState.UNKNOWN, null, awaiting)
        if (closing(host)) return Launch(LaunchState.ENDED, null, awaiting)
        return when (host.mode) {
            HostMode.APP -> Launch(LaunchState.APP, null, awaiting)
            HostMode.DISMISSED -> Launch(LaunchState.ENDED, null, awaiting)
            HostMode.ASSISTANT -> {
                val token = host.token!!
                val state = if (token == pendingToken) LaunchState.PENDING else LaunchState.ASSISTANT
                Launch(state, token, awaiting)
            }
        }
    }

    /** For tests and diagnostics only. */
    @Synchronized
    fun stateOf(token: String): InvocationState? = records[token]?.state

    // ── Internals ───────────────────────────────────────────────────────────────────────────

    private fun arrive(key: Int) {
        latestKey = key
        arrived = true
    }

    /** Dismissed, or showing an invocation that is no longer bound live to it. */
    private fun closing(host: Host): Boolean =
        host.dismissed || host.mode == HostMode.DISMISSED ||
            (host.mode == HostMode.ASSISTANT && host.token?.let { records[it]?.state } != InvocationState.BOUND)

    private fun restore(key: Int, host: Host, saved: Saved, freshHistory: Boolean): Arrival {
        val token = saved.token
        if (token == null) {
            if (saved.mode == SAVED_APP) return Arrival.ShowApp
        } else {
            val r = records[token]
            if (r != null && r.live()) {
                val other = r.hostKey?.let { hosts[it] }
                // Another live instance already holds it: this saved state is the stale copy.
                if (other != null && other.token == token) return dismissArrival(host, Dismissal.FINISH)
                bind(r, key, host, token, hostedApp = saved.hostedApp)
                return Arrival.ShowAssistant
            }
            if (r?.state == InvocationState.TRANSFERRED) return Arrival.ShowApp
        }
        // It was showing an invocation that is over, superseded, transferred elsewhere or unknown
        // to this process (process death): never restored as a card, and never revealed as the
        // app — unless the user is reopening it from Recents right now.
        if (freshHistory) return Arrival.ShowApp
        return dismissArrival(host, if (saved.hostedApp) Dismissal.MOVE_TASK_BACK else Dismissal.FINISH)
    }

    private fun dismissArrival(host: Host, how: Dismissal): Arrival {
        host.token = null
        host.dismissed = true
        if (how == Dismissal.FINISH) {
            host.mode = HostMode.DISMISSED
            host.hostedApp = false
        } else {
            host.mode = HostMode.APP
            host.hostedApp = true
        }
        return Arrival.Dismiss(how)
    }

    private fun showApp(host: Host) {
        host.mode = HostMode.APP
        host.token = null
        host.hostedApp = true
        host.dismissed = false
    }

    // A predecessor instance (finishing, or destroyed) loses the binding to the new one.
    private fun unbindPredecessor(r: Record, token: String) {
        r.hostKey?.let { hosts[it] }?.let { old -> if (old.token == token) old.token = null }
    }

    private fun bind(r: Record, key: Int, host: Host, token: String, hostedApp: Boolean) {
        // The invocation this instance was showing (if another) was superseded at issue().
        r.state = InvocationState.BOUND
        r.hostKey = key
        host.mode = HostMode.ASSISTANT
        host.token = token
        host.hostedApp = hostedApp
        host.dismissed = false
    }

    private fun trim() {
        if (records.size <= maxRecords) return
        val it = records.entries.iterator()
        while (records.size > maxRecords && it.hasNext()) {
            if (!it.next().value.live()) it.remove()
        }
    }

    companion object {
        const val SAVED_APP = "app"
        const val SAVED_ASSISTANT = "assistant"
        const val SAVED_DISMISSED = "dismissed"
    }
}
