package com.postcog.lodnarb

import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test

/**
 * The host's half of protocol 3: what it refuses, and what it shows a model.
 *
 * Reachable from a JVM test for the same reason [RouterResultCodes] is — no Android
 * dependency, no native library, no clock. Which matters more here than anywhere
 * else in this lane: this object decides whether an alarm is resolved against the
 * right instant, and it renders the bytes the router model is actually shown.
 *
 * `docs/router-temporal-rules.md` §7 is the contract these assertions pin. The
 * training corpus on the `vesta-router` side has to produce the identical string, so
 * a change here that is not a change there is a model being asked a question it has
 * never seen.
 */
class RouterTemporalContextTest {

    private val VALID = "2026-09-25T13:42:07+02:00"
    private val ZONE = "Europe/Rome"

    @Test
    fun `accepts an offset-aware instant whose offset matches its zone`() {
        assertNull(RouterTemporalContext.problem(VALID, ZONE))
    }

    @Test
    fun `accepts Z as an offset`() {
        assertNull(RouterTemporalContext.problem("2026-09-25T11:42:07Z", "Etc/UTC"))
    }

    @Test
    fun `refuses a missing context`() {
        assertNotNull(RouterTemporalContext.problem(null, ZONE))
        assertNotNull(RouterTemporalContext.problem(VALID, null))
        assertNotNull(RouterTemporalContext.problem("", ZONE))
        assertNotNull(RouterTemporalContext.problem(VALID, "  "))
    }

    @Test
    fun `refuses a naive reference time`() {
        // The one that matters: a local time with no offset names two different
        // instants during a fall-back hour, and every other temporal decision in the
        // turn is measured from this value.
        val problem = RouterTemporalContext.problem("2026-09-25T13:42:07", ZONE)
        assertNotNull(problem)
        assertTrue(problem!!.contains("offset-aware"))
    }

    @Test
    fun `refuses a reference time with no seconds`() {
        // Minute precision leaves "is 07:00 still ahead of us" undecided for up to a
        // minute, and that comparison is what the next-occurrence rule turns on.
        assertNotNull(RouterTemporalContext.problem("2026-09-25T13:42+02:00", ZONE))
    }

    @Test
    fun `refuses a zone that is not an IANA name`() {
        assertNotNull(RouterTemporalContext.problem(VALID, "CEST"))
        assertNotNull(RouterTemporalContext.problem(VALID, "+02:00"))
        assertNotNull(RouterTemporalContext.problem(VALID, "Europe/Atlantis"))
    }

    @Test
    fun `refuses an offset that is not the one the zone was at that instant`() {
        // Rome is at +02:00 in September and +01:00 in January. Declaring the winter
        // offset on a summer instant is self-contradictory, and there is no reading of
        // it that is safe to pick.
        val problem = RouterTemporalContext.problem("2026-09-25T13:42:07+01:00", ZONE)
        assertNotNull(problem)
        assertTrue(problem!!.contains("declares offset"))
    }

    @Test
    fun `accepts the winter offset on a winter instant in the same zone`() {
        assertNull(RouterTemporalContext.problem("2026-01-15T13:42:07+01:00", ZONE))
    }

    @Test
    fun `renders one context line then the user's words`() {
        val rendered = RouterTemporalContext.render(VALID, ZONE, "Remind me Friday at three.")
        assertEquals(
            "[Time context: Friday 2026-09-25 13:42:07+02:00 Europe/Rome. " +
                "Today: 2026-09-25. Tomorrow: 2026-09-26]\n" +
                "Remind me Friday at three.",
            rendered,
        )
    }

    @Test
    fun `spells tomorrow across a month boundary rather than leaving arithmetic to the model`() {
        val rendered = RouterTemporalContext.render("2026-09-30T23:59:59+02:00", ZONE, "hi")
        assertTrue(rendered.contains("Today: 2026-09-30. Tomorrow: 2026-10-01"))
    }

    @Test
    fun `renders the same bytes whatever the default locale is`() {
        // A weekday spelled in the device's language would make the model's input a
        // property of the phone's settings, and two eval runs incomparable for a
        // reason neither report could show.
        val before = java.util.Locale.getDefault()
        try {
            java.util.Locale.setDefault(java.util.Locale.ITALIAN)
            val italian = RouterTemporalContext.render(VALID, ZONE, "x")
            java.util.Locale.setDefault(java.util.Locale.JAPAN)
            val japanese = RouterTemporalContext.render(VALID, ZONE, "x")
            assertEquals(italian, japanese)
            assertTrue(italian.contains("Friday"))
        } finally {
            java.util.Locale.setDefault(before)
        }
    }

    @Test
    fun `renders the same bytes whatever the default timezone is`() {
        // The context is the REQUEST's zone, never the host's.
        val before = java.util.TimeZone.getDefault()
        try {
            java.util.TimeZone.setDefault(java.util.TimeZone.getTimeZone("America/New_York"))
            val a = RouterTemporalContext.render(VALID, ZONE, "x")
            java.util.TimeZone.setDefault(java.util.TimeZone.getTimeZone("Asia/Tokyo"))
            val b = RouterTemporalContext.render(VALID, ZONE, "x")
            assertEquals(a, b)
            assertTrue(a.contains("13:42:07+02:00 Europe/Rome"))
        } finally {
            java.util.TimeZone.setDefault(before)
        }
    }

    @Test
    fun `does not fold the context into the words it was given`() {
        // The user's text survives verbatim, as its own line. LODNARB's grounding screen
        // searches the user's words for evidence that a model-produced number came
        // from them; a context block mixed into that text would put a four-digit year
        // and two clock readings into the haystack.
        val rendered = RouterTemporalContext.render(VALID, ZONE, "Set an alarm.")
        assertEquals("Set an alarm.", rendered.substringAfter("\n"))
    }
}
