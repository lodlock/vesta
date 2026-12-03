package com.postcog.lodnarb

import java.time.DayOfWeek
import java.time.OffsetDateTime
import java.time.ZoneId
import java.time.format.DateTimeParseException

/**
 * Protocol 3's frozen temporal context: validating it, and rendering it for a model.
 *
 * WHY THE HOST VALIDATES A CONTEXT THE MAIN PROCESS ALREADY CHECKED
 *
 * Same reason it re-checks the engine name. This process is the authority on what it
 * will run, and a client that skipped a check must not get further than one that did
 * not. The two checks are also not the same check in practice: the main process
 * builds the context from `Intl` and ICU, this one reads it back through `java.time`
 * and tzdata, and a disagreement between those two is exactly the kind of thing that
 * is invisible until an alarm is an hour out.
 *
 * WHY THE HOST RENDERS IT
 *
 * Because `docs/router-backends.md` requires the SAME frozen context to reach every
 * engine this process hosts, and the only way to guarantee that is one renderer. An
 * engine-side or adapter-side rendering would be two strings that drift, and the
 * drift would show up as a difference between two models in an A/B that was supposed
 * to differ only in the model.
 *
 * It goes in the PER-TURN input rather than the system prompt for the same reason
 * LODNARB's own chat prompt carries `[Time context: ...]` on the message: the system
 * prompt is the cached static prefix, and a per-turn value interpolated into it
 * re-prefills everything below it on every turn.
 *
 * NO LOCALE, ANYWHERE
 *
 * Every field is formatted from the values themselves — English day names from a
 * fixed table, digits with explicit padding, the offset as it arrived. Nothing here
 * calls a locale-sensitive formatter and nothing reads `Locale.getDefault()`. A
 * context block whose weekday was spelled in the device's language would make the
 * model's input bytes a property of the phone's settings, which would make two eval
 * runs incomparable for a reason neither report could show.
 *
 * NO CLOCK, ANYWHERE
 *
 * This file reads no clock. `System.currentTimeMillis()`, `Instant.now()`,
 * `LocalDate.now()` and `ZoneId.systemDefault()` all appear nowhere in it, on
 * purpose: the turn's instant was captured once, in the main process, and a second
 * reading here would answer a question the turn has already answered.
 */
internal object RouterTemporalContext {

    /**
     * English day names, indexed by [DayOfWeek.value] - 1 (Monday is 1).
     *
     * A table rather than `DayOfWeek.getDisplayName(...)`, which takes a Locale.
     */
    private val DAY_NAMES = arrayOf(
        "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday", "Sunday",
    )

    /**
     * Why this context may not be used, or null when it may.
     *
     * The offset/zone agreement is checked rather than either side trusted. A naive
     * local time names two different instants across a fall-back hour, and a bare
     * offset cannot say which zone's rules apply to the days AFTER the reference
     * instant — which is what "next Friday" needs. Requiring both and requiring them
     * to agree makes an inconsistent context a refused request rather than a
     * resolution nobody can reproduce.
     */
    fun problem(referenceTime: String?, timeZone: String?): String? {
        if (referenceTime.isNullOrBlank()) return "referenceTime is missing"
        if (timeZone.isNullOrBlank()) return "timeZone is missing"

        // Seconds are required. A minute-precision reference leaves "is 07:00 still
        // ahead of us" undecided for up to a minute, and that comparison is what the
        // next-occurrence rule turns on.
        if (!Regex("""^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$""")
                .matches(referenceTime)
        ) {
            return "referenceTime \"$referenceTime\" is not an offset-aware ISO 8601 instant with seconds"
        }

        val moment = try {
            OffsetDateTime.parse(referenceTime)
        } catch (e: DateTimeParseException) {
            return "referenceTime \"$referenceTime\" could not be read: ${e.message}"
        }

        // Shape FIRST, then tzdata. `ZoneId.of("+02:00")` succeeds and returns a
        // ZoneOffset, so the parse alone would admit exactly the value this field exists
        // to rule out: an offset says what the clock reads at one instant and nothing
        // about the rules that apply to the days AFTER it, which is what "next Friday"
        // needs. An IANA name is `Region/City` — possibly with a third part, as in
        // America/Argentina/Buenos_Aires — or the bare `UTC`.
        if (!Regex("""^[A-Za-z][A-Za-z0-9+_-]*(/[A-Za-z0-9+_-]+)+$""").matches(timeZone) &&
            timeZone != "UTC"
        ) {
            return "timeZone \"$timeZone\" is not an IANA zone name; an abbreviation or a bare " +
                "offset cannot say which rules apply after the reference instant"
        }

        val zone = try {
            ZoneId.of(timeZone)
        } catch (e: Throwable) {
            return "timeZone \"$timeZone\" is not an IANA zone this device's tzdata knows"
        }

        val actual = zone.rules.getOffset(moment.toInstant())
        if (actual.totalSeconds != moment.offset.totalSeconds) {
            return "referenceTime declares offset ${moment.offset} and $timeZone was at $actual at that instant"
        }

        return null
    }

    /**
     * The per-turn input a hosted engine is given: one context line, then the words.
     *
     * The line is the CONTRACT. `docs/router-temporal-rules.md` §7 pins it byte for
     * byte, because the corpus and the training data have to carry the identical
     * string — a model trained on one spelling and served another is being asked a
     * question it has not seen.
     *
     * `Tomorrow` is spelled out rather than left as arithmetic. LODNARB's own chat
     * prompt does the same for a 4B model; for a 270M classifier, expecting it to add
     * one to a date across a month boundary is the sort of assumption that produces an
     * alarm on the 32nd.
     *
     * Caller has already run [problem]. An unvalidated context would throw here, which
     * is the right direction — it is a bug, not a request.
     */
    fun render(referenceTime: String, timeZone: String, input: String): String {
        val moment = OffsetDateTime.parse(referenceTime)
        val date = moment.toLocalDate()
        val weekday = DAY_NAMES[date.dayOfWeek.value - 1]
        val clock = "%02d:%02d:%02d".format(moment.hour, moment.minute, moment.second)
        val line = "[Time context: $weekday $date $clock${moment.offset} $timeZone. " +
            "Today: $date. Tomorrow: ${date.plusDays(1)}]"
        return "$line\n$input"
    }
}
