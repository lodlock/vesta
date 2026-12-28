package com.postcog.lodnarb

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class MissedRemindersTest {
    private val now = 1_800_000_000_000L

    @Test
    fun aReminderInThePastIsMissedHoweverOld() {
        assertTrue(MissedReminders.isMissed("reminders", now - 1, now))
        assertTrue(MissedReminders.isMissed("reminders", now - 7 * 86_400_000L, now))
    }

    @Test
    fun aReminderAboutToFallDueIsNotLeftToTheLibrary() {
        assertTrue(MissedReminders.isMissed("reminders", now + MissedReminders.MARGIN_MS, now))
        assertFalse(MissedReminders.isMissed("reminders", now + MissedReminders.MARGIN_MS + 1, now))
    }

    @Test
    fun otherNotificationsAreNotReminders() {
        assertFalse(MissedReminders.isMissed("downloads", now - 1, now))
        assertFalse(MissedReminders.isMissed(null, now - 1, now))
    }
}
