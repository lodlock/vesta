package com.postcog.lodnarb

/** Which stored notifications are reminders that came due unseen. Pure, for the JVM test. */
internal object MissedReminders {
    /** The channel `lib/native/reminders.ts` uses. */
    const val CHANNEL_ID = "reminders"

    /**
     * The library reads the clock again a moment later and drops what has passed by then. A
     * reminder due within this time is therefore shown now, a little early, rather than lost.
     */
    const val MARGIN_MS = 5_000L

    fun isMissed(channelId: String?, dueAt: Long, now: Long): Boolean =
        channelId == CHANNEL_ID && dueAt <= now + MARGIN_MS
}
