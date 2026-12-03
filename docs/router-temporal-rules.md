# LODNARB's temporal rules — what a router must mirror

**Status: CURRENT.** This is the authoritative statement of how LODNARB resolves a
time, a date and a duration, written for the `vesta-router` side to mirror in its
prompt, its training data and its evaluation corpus.

**Where it disagrees with the code, the code wins** and this file is the bug. The
code is `apps/mobile/lib/scheduling/parse.ts` (`resolveClockInstant`, `dateForHit`,
`scanClock`, `scanDay`, `scanDuration`, `prefersMorning`) and
`apps/mobile/lib/scheduling/intent-to-tool.ts`. The executable form of every rule
below is `apps/mobile/lib/router/__tests__/temporal.test.ts`, which asserts each one
against that code — so a change to LODNARB's semantics breaks a test rather than
silently changing what a router model is graded against.

---

## 0. The one-sentence governing principle

> **The router's job is to produce the tool call LODNARB's own deterministic
> scheduling path would have produced from the same words at the same reference
> instant.**

Everything in this document follows from that. It is not a style preference: the two
paths are reachable for near-identical sentences — "remind me Friday at three" goes
to the deterministic parser, "don't let me forget the vet Friday at three" has no
trigger word and goes to the router — and a user must not get two different alarms
depending on which phrasing they happened to use.

### What this means in code, and why a mismatch refuses

Protocol 3 gives a router `referenceTime` and `timeZone`, which is what makes an
absolute `set_reminder.datetime` producible at all. It does **not** move ownership of
the semantics. Before a routed scheduling call is dispatched,
`apps/mobile/lib/router/temporal.ts` re-derives its temporal arguments from the
user's own words at that same instant, **using LODNARB's own parser**, and:

| LODNARB's reading | What happens |
|---|---|
| the same value | admitted, and the agreement is recorded in `diagnostics.temporal` |
| a different value | **refused**, `RouterRefusalKind: "temporal"`, outcome `ask` |
| genuinely two-way (a bare hour, noon vs midnight), or already past | **refused**, with the parser's own clarification reason |
| no reading at all | **refused** (`unverifiable`) |

**LODNARB never silently substitutes its own value.** A routed call quietly rewritten
is one the eval corpus scores as correct and the device executes as something else,
and the divergence would never be visible. It refuses, records both readings, and the
turn escalates to the chat model — which costs a model call and nothing else. The lane
can only ever save a model call, never cost an answer.

**So a router that does not mirror these rules does not produce wrong alarms; it
produces refusals.** That is the safe failure, and it is measurable: every refusal is
one `wrong-parameters` in an eval run, with `proposedParameters` recording what the
model said and `diagnostics.temporal` recording what LODNARB made of it.

---

## 1. Same-weekday semantics — a bare weekday NEVER means today

`dateForHit`:

```ts
const delta = (hit.weekday - now.getDay() + 7) % 7 || 7;
return addDays(now, delta);
```

The `|| 7` is the rule. **A bare weekday name always means the coming occurrence of
that day, and on a matching weekday that is seven days out** — regardless of whether
the requested time is still ahead of us today.

| Reference | Utterance | LODNARB resolves |
|---|---|---|
| Thu 2026-09-24 10:00 | "…Thursday at 3pm" | **2026-10-01** 15:00 |
| Thu 2026-09-24 22:00 | "…Thursday at 3pm" | **2026-10-01** 15:00 |
| Thu 2026-09-24 10:00 | "…Friday at 3pm" | 2026-09-25 15:00 |
| Fri 2026-09-25 13:00 | "…Thursday at 3pm" | 2026-10-01 15:00 |

Why: a same-day intent says "today". Someone who says "Thursday" on a Thursday means
next week; the reading that would make them mean today is available to them in one
word and they did not use it.

**"today", "tonight", "stasera", "stanotte" are day hits meaning the reference day.**
`tonight` and `stasera`/`stanotte` are *also* PM hints (see §3 rule 2).
**"tomorrow" / "domani"** is the reference day plus one.

**LODNARB's day vocabulary is exactly that**: `today`, `tonight`, `tomorrow`, `oggi`,
`stasera`, `stanotte`, `domani`, and the seven weekday names in both languages
(including the unaccented Italian spellings). It does **not** know "the day after
tomorrow", "dopodomani", "next week", "in three weeks", month names, or ordinals like
"the 14th". See §6 for what that means for a router.

---

## 2. A time that has already passed today — roll forward, do not ask

With **no day named**, the resolved instant is the **next occurrence** of the clock
reading: today's if it is still ahead, otherwise tomorrow's. No question, no refusal.

| Reference | Utterance | LODNARB resolves |
|---|---|---|
| Fri 2026-09-25 13:00 | "…at 3pm" | 2026-09-25 15:00 |
| Fri 2026-09-25 18:00 | "…at 3pm" | **2026-09-26** 15:00 |

With a **day named** and that time on it already gone, the reminder and event
families return **`time-in-past`** — a clarification, not a roll-forward:

| Reference | Utterance | LODNARB |
|---|---|---|
| Fri 2026-09-25 18:00 | "remind me today at 3pm" | asks *"That time has already passed — when should I set it for?"* |

**Alarms are the exception and it is deliberate.** `set_alarm` takes an `HH:MM`
wall-clock reading and Android's `ACTION_SET_ALARM` always arms the next occurrence of
it, so a past *instant* is not a past *alarm*. The alarm family has no
`time-in-past` branch, and the routed temporal screen excludes it from that check
too.

**A router should therefore roll a day-less time forward and emit the absolute date it
rolled to.** For a day the user named whose time has gone, any non-executable answer
is correct (§0: a refusal is the safe failure) — the corpus expectation for such a
case is `{"kind": "refuse"}`.

---

## 3. Meridiem — the six rules, in order

`resolveClockInstant` applies these in order; the first that applies decides.

1. **As spoken.** An explicit `am`/`pm`, or a 24-hour reading, is taken as it stands.
   A 24-hour reading means **hour 0, or hour 13–23**. `19:30` is explicit. **`7:30`
   is NOT** — see the warning below.
2. **A part-of-day word anywhere in the utterance.**
   EN am: `morning`, `am`, `a m`. EN pm: `afternoon`, `evening`, `tonight`, `night`,
   `pm`, `p m`.
   IT am: `mattina`, `mattino`. IT pm: `pomeriggio`, `sera`, `stasera`, `stanotte`,
   `notte`.
   With a part-of-day word, hour 12 becomes 00 (am) or 12 (pm).
3. **A bare 12 ASKS** — noon and midnight are genuinely two-way. Checked *before*
   rule 4, because "wake me at twelve" is no less ambiguous for being a wake-up.
4. **A wake-up phrasing means morning.**
   EN: `wake me`, `wake up`. **IT: `sveglia`, `svegliami`, `sveglie`.**
5. **A named future day ("tomorrow", a weekday) with a bare 1–12 hour ASKS.**
   Nothing in the sentence says which half of the day, and unlike rule 6 there is no
   clock to lean on. "Tomorrow at four" is a coin flip between breakfast and teatime,
   and an alarm wrong by twelve hours is worse than one more question.
6. **Otherwise: the next plausible occurrence.** Of the two readings (h and h+12),
   whichever comes sooner from the reference instant, rolling into tomorrow when both
   have passed.

### The consequence for a bare hour — there is NO implicit-AM rule in English

| Reference | Utterance | LODNARB |
|---|---|---|
| 13:00 | "I need an alarm for 7." | **19:00** (six hours away; 07:00 is eighteen) |
| 02:00 | "I need an alarm for 7." | **07:00** (five hours away; 19:00 is seventeen) |
| 13:00 | "Wake me at 7." | **07:00** (rule 4) |
| 13:00 | "metti la sveglia alle sette" | **07:00** (rule 4 — see below) |
| 13:00 | "I need an alarm for 7 tomorrow." | **asks** (rule 5) |
| 13:00 | "I need an alarm for twelve." | **asks** (rule 3) |

> **Any existing corpus datum of the form "Set an alarm for 7" → `07:00` is wrong
> unless its reference instant falls between 19:00 and 07:00.** The same utterance has
> two correct answers at two different instants, which is precisely why a case must
> carry its own frozen reference context.

### The Italian asymmetry is real and must be preserved

`prefersMorning` treats the Italian noun `sveglia` as a wake-up cue, because it is
both the alarm-clock noun and the wake-up verb — "metti la sveglia alle sette" is
07:00 to any Italian speaker. **English has no equivalent**: "set an alarm for 7" is
rule 6, not rule 4. A router must not carry the Italian rule into English, or the
English rule into Italian.

### `7:30` is not explicit — the trap worth stating twice

`scanClock` sets `explicit` for an `HH:MM` token only when the hour is 0 or greater
than 12. So:

- "set an alarm for 7:30 **tomorrow**" → rules 5 → **asks** "7 AM or 7 PM?"
- "set an alarm for 19:30 tomorrow" → rule 1 → 19:30
- "set an alarm for 7:30 **in the morning** tomorrow" → rule 2 → 07:30
- "set an alarm for 7:30" (no day) → rule 6 → 07:30 or 19:30, whichever is sooner

A written `7:30` carries no more meridiem information than a spoken "seven thirty",
and LODNARB treats the two identically.

### `3pm` written as one token now parses

`normalizeUtterance` splits a digit from a following `am`/`pm` (`3pm` → `3 pm`,
`10am` → `10 am`), so "remind me at 3pm" resolves. Before this change `scanClock`
found no time at all in the most common way people write one, and every such routed
request would have been refused as `unverifiable`. `a.m.`/`p.m.` already worked, via
the punctuation pass.

---

## 4. `set_alarm.date` — alarms stay time-only

**Decision: the corpus must NOT expect `set_alarm.date`, and a router should not emit
one.**

Three reasons, and the third is the deciding one:

1. **Android ignores it.** `AlarmClock.ACTION_SET_ALARM` takes `EXTRA_HOUR` and
   `EXTRA_MINUTES` and always arms the next occurrence of that time. There is no way
   to pass a date.
2. **The schema already has it, as optional, and it is not required.** It is in
   `MVP_TOOLS.set_alarm.properties` with `format: "YYYY-MM-DD"` and is absent from
   `required`, and from `TEMPORAL_REQUIRED` in `lib/scheduling/grounding.ts`. Nothing
   about that changes.
3. **On the routed path it reaches nothing a user sees.** The deterministic path
   always emits a date, because `intent-to-tool.ts` uses it to write the confirmation
   ("Alarm set for 07:00 tomorrow") and to add Android's next-occurrence caveat when
   the date is one the intent cannot honour. The routed path's message is built from
   LODNARB's own tool registry (`toolDescription`), not from a day phrase, so a routed
   alarm's `date` contributes to no confirmation and to no caveat.

**"Tomorrow at 7am" as an alarm is therefore `{ "time": "07:00" }`** — and that is
not a loss: Android arms the next 07:00, which is tomorrow morning.

**If a router does send a `date`, it is screened for consistency** (it must equal the
day LODNARB read) and otherwise passes through harmlessly. A router that sends a date
LODNARB did not read is refused, which is the same rule as everything else here.

**Known gap, recorded rather than hidden:** a routed alarm for a day further out than
the next occurrence of its time ("an alarm for 7am on Friday", asked on Monday) arms
tomorrow's 07:00 with no caveat, because the routed path has no place to put one. The
deterministic path says so; the routed path does not. See `docs/BUGS.md`.

---

## 5. DST — do **not** fail closed

LODNARB does not refuse a nonexistent or a repeated local time, and a router must not
either. Refusing would make the routed lane reject sentences the deterministic lane
resolves, for one hour a year, in a way no user could understand.

What LODNARB actually does, measured (`America/New_York`, V8):

| Case | Example | LODNARB |
|---|---|---|
| **Nonexistent** (spring forward) | 02:30 on 2026-03-08 | shifted forward by the gap → the emitted wall-clock value is **03:30** |
| **Repeated** (fall back) | 01:30 on 2026-11-01 | the emitted wall-clock value is **01:30**; the instant used for comparisons is the **earlier** (pre-transition) occurrence |
| Calendar arithmetic across a transition | `addDays` over a fall-back night | keeps the wall clock: 01:30 → 01:30 |

That is ECMAScript's own local-time behaviour (`setHours`, `setDate`), not a policy
written anywhere — which is why the first row is flagged in `docs/BUGS.md` as an
undesigned consequence rather than presented as a designed one.

**What a router should do:** emit the **wall-clock value the user said**, and do no
offset conversion at all. `set_alarm.time` is `HH:MM`; `set_reminder.datetime` and
`create_event.start` are **naive local** ISO 8601 (`YYYY-MM-DDTHH:MM:SS`, no offset,
no `Z`). Because the emitted value is wall clock, the repeated-time case needs no
decision from the router: 01:30 is 01:30 either way, and which instant that becomes is
Android's to settle.

**Consequence, accepted:** on the nonexistent-time case the router's honest answer
(02:30) and LODNARB's reading (03:30) disagree, so such a request escalates to the chat
model. One hour per year per zone, bounded, and safe.

**An offset-bearing value is always refused**, DST or not: `…T18:00:00Z` names a
different instant than the same wall-clock time in the device's zone, and the two are
equal only on a device sitting at that offset.

---

## 6. What LODNARB constrains, and what it deliberately does not

A guard that constrains what it cannot read refuses correct answers. So the routed
temporal screen constrains **only** what LODNARB's own scanners find:

| Component | Constrained when | Otherwise |
|---|---|---|
| the clock (`HH:MM`) | `scanClock` finds a time | the call is `unverifiable` → refused |
| the date | `scanDay` finds a day (`today`/`tomorrow`/a weekday) | unconstrained, apart from a sanity window: not before the resolved day, and not more than **400 days** after it |
| the duration | `scanDuration` finds one | the call is `unverifiable` → refused |

This is what lets a router answer correctly for a day LODNARB cannot derive:

| Reference | Utterance | Router answer | LODNARB |
|---|---|---|---|
| Fri 2026-09-25 13:00 | "Book the dentist on the 14th at 10am." | `2026-10-14T10:00:00` | **agreed** — the clock matched, the date is LODNARB's to leave alone |
| Fri 2026-09-25 13:00 | same | `2026-10-14T22:00:00` | **disagreed** — 22:00 is not 10:00 |
| Fri 2026-09-25 13:00 | same | `2031-10-14T10:00:00` | **disagreed** — beyond the window |

### The one case where the clock is not date-independent

Rules 1–4 fix the hour from the words alone, so the same `HH:MM` holds whatever day
the event lands on. **Rule 6 does not:** it chooses between h and h+12 by which comes
sooner *from the reference instant*, which is a reading of the user's intent only
while the event is today or tomorrow.

So when a router places a bare hour further out than tomorrow, LODNARB **asks** rather
than agreeing or disagreeing — that is exactly rule 5's situation (a future day with a
bare hour), and rule 5's answer is a question.

| Reference | Utterance | Router answer | LODNARB |
|---|---|---|---|
| Fri 13:00 | "…at four" | `2026-09-25T16:00:00` | agreed (rule 6) |
| Fri 13:00 | "…at four" | `2026-09-26T04:00:00` | disagreed (inside the window; 04:00 ≠ 16:00) |
| Fri 13:00 | "…at four" | `2026-09-28T16:00:00` | **asks** (outside the window; rule 6's premise does not hold) |

### Durations

`set_timer.minutes` is a **JSON number of minutes**, and the value LODNARB executes is
`Math.round(minutes * 60)` seconds. "Two hours" is `120`, not `2`; a string `"20"` is
refused by the dispatcher's own validator. LODNARB reads the duration with
`scanDuration` and compares integer seconds, so **"Give me two hours" answered with
`minutes: 2` is now refused on the production path**, not only marked wrong by the
eval corpus. "Remind me in ten minutes" (a duration with no clock) is an offset from
the reference instant.

### What LODNARB will not check, and therefore refuses

If `scanClock` finds no time and `scanDuration` finds no duration, the verdict is
`unverifiable` and the call is refused. "Don't let me forget the taxes next month"
passes the grounding screen — "next month" *is* temporal — and LODNARB still has no
reading of its own, so the router's absolute datetime is unchecked. Escalating costs a
model call; trusting a 270M classifier's unchecked appointment costs an appointment.

**The honest fix for those is to widen `lib/scheduling`**, which is LODNARB's work, not
the model's. Every one is recorded in `diagnostics.temporal` and measurable in an eval
run, so the gap is visible rather than hidden behind a trusted value.

### Which arguments the screen looks at, and which it does not

Only the **required** temporal argument of each scheduling tool, plus `set_alarm.date`
when a router sends one:

| Tool | Screened | Not screened |
|---|---|---|
| `set_alarm` | `time`, and `date` if present | — |
| `set_reminder` | `datetime` | — |
| `create_event` | `start` | **`end`** |
| `set_timer` | `minutes` | — |
| `get_calendar_events` | — (not a scheduling family) | `date` |

Two deliberate omissions, each with a reason and each a real limit:

- **`create_event.end`** is optional and LODNARB's own parser never produces one
  (`ScheduleIntent.calendarEvent.end` exists and nothing fills it), so there is no
  LODNARB reading to compare against. `validateParams` still requires it to be a parsable
  ISO 8601 datetime, so a malformed one is refused at dispatch — but an invented
  *plausible* one is not caught. A router should omit `end` unless the user stated a
  finish time.
- **`get_calendar_events.date`** is a read tool: the routed lane escalates every
  data-returning tool to the chat model (`toolReturnsData`), because turning data into
  a sentence needs a language model. It is also the one argument the dispatcher fills
  itself — an absent date means today, resolved from the device clock in
  `normalizeToolParams`. So a router should simply omit it rather than resolve it.

### Timezone

LODNARB resolves in **local date fields against the device's OS timezone** — the
accepted limitation in `docs/ARCHITECTURE.md` §4.3. A request anchored in a different
zone is well formed and **`unverifiable`**: LODNARB cannot re-derive the answer in
another zone's calendar, and says so rather than comparing against the wrong one.

For evaluation this is a hard requirement, not a caveat: **an on-device eval run's
corpus must declare the device's own zone.** `loadRouterEvalCorpus` takes the zone and
refuses a corpus declaring another, with a reason. You cannot load a corpus you cannot
run.

---

## 7. The request contract

### `RouterRequest` (TypeScript)

```ts
interface RouterTemporalContext {
  /** Offset-aware ISO 8601 with seconds: "2026-09-25T13:42:07+02:00". `Z` counts as +00:00. */
  referenceTime: string;
  /** An IANA zone name: "Europe/Rome". Not "CEST", not "+02:00". */
  timeZone: string;
}

interface RouterRequest {
  /** The user's own words, unmodified. */
  text: string;
  /** Required. Captured once per turn. */
  temporal: RouterTemporalContext;
  includeRawOutput?: boolean;
}
```

`temporal` is **required**, not optional. An optional reference clock is one a caller
can forget, and the failure mode of forgetting it is a host or an engine reading its
own.

### Validation — fail closed, both sides

`referenceTime` must match
`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$`, name a real
calendar day and a real clock reading. `timeZone` must be an IANA **name** —
`Region/City`, optionally three parts, or the bare `UTC` — and must be one tzdata
knows. **The declared offset must be the one that zone was at that instant.**

Two notes on why each half is required, because either alone looks sufficient:

- A **naive** local time names two different instants across a fall-back hour, and
  this is the value every other temporal decision in the turn is measured from.
- A **bare offset** says what the clock read at one instant and nothing about the
  rules that apply to the days *after* it — which is exactly what "next Friday" needs.
  Both `Intl.DateTimeFormat` and `ZoneId.of` accept `"+02:00"` as a time zone, so a
  tzdata lookup alone would admit the one value this field exists to rule out. Both
  sides check the **shape first**.

### AIDL (protocol 3)

```aidl
oneway void complete(String engine, String input, String referenceTime, String timeZone,
                     int maxNewTokens, int bufferCapacity, ILodnarbRouterCallback callback);
```

`ROUTER_PROTOCOL_VERSION` and `RouterEngines.PROTOCOL_VERSION` are both **3**.
`compat.ts` compares `requiredRouterProtocolVersion` with **equality**, so the first
real release manifest must declare `3` — a model trained without a temporal context in
its prompt has no idea what the extra block is.

### Capture once, per turn

`processMessage`'s `sentAt` — the same instant the message is persisted with and the
same one the deterministic scheduling layer already resolved against — is passed into
`tryRoutedToolCall`, which calls `captureRouterTemporalContext(sentAt)`. **Nothing
downstream reads a clock:**

- `apps/mobile/lib/router/__tests__/temporal-context.test.ts` scans every source file
  under `lib/router/` and fails on `Date.now()` or a bare `new Date()`.
- `RouterTemporalContext.kt` reads no clock, no locale and no system timezone.
- `RouterEvalRunner` takes the case's frozen context as a parameter.

A request that queued behind another is therefore still resolved against the instant of
the turn it belongs to, which is not true of anything a host reads for itself.

### The context block the host renders — pinned byte for byte

The host renders the block into the **per-turn input** (never the system prompt, which
is the cached static prefix) with **one renderer for every engine it hosts**, so
Needle and FunctionGemma are given the identical bytes.
`RouterTemporalContext.render`:

```
[Time context: <Weekday> <YYYY-MM-DD> <HH:MM:SS><offset> <IANA zone>. Today: <YYYY-MM-DD>. Tomorrow: <YYYY-MM-DD>]
<the user's words, verbatim, on the next line>
```

Worked example:

```
[Time context: Friday 2026-09-25 13:42:07+02:00 Europe/Rome. Today: 2026-09-25. Tomorrow: 2026-09-26]
Remind me Friday at three.
```

Fixed properties, each of which the training data must match:

- **English weekday names from a fixed table.** No locale-sensitive formatter is
  called anywhere, so the bytes do not move with the device's language.
- **`Tomorrow` is spelled out**, not left as arithmetic. LODNARB's own chat prompt does
  the same for a 4B model; expecting a 270M classifier to add one to a date across a
  month boundary is how you get an alarm on the 32nd.
- **The offset is `java.time.ZoneOffset`'s canonical form**, so UTC renders as `Z` and
  everything else as `±HH:MM`.
- **The user's words are the second line, verbatim.** Nothing is interpolated into
  them.

**The model's system prompt must describe this block, and the wording is settled
here rather than in the training repository.** `ROUTER_POLICY` in
`apps/mobile/lib/router/policy.ts` (version 1, 619 bytes, sha256
`66a474c330cb5321190b7825869065a8b76f9d526a4b26896ae096554f5a38d1`) is the block
every prompt must contain verbatim, for both engines:

```
Tool arguments come from the user's request.

Some turns begin with a [Time context: ...] line. It is a system note, not the user's words.

1. Use it only to turn a time or date the user already mentioned into an absolute value.
2. It is never evidence that the user asked for anything in it. A date, clock reading, offset, zone or number on that line is not a value the user requested.
3. Never copy a value from that line into an argument the user did not ask for, and never into a label, a title or a name.
4. If the request does not give you a required argument, report the request as incomplete. Do not invent one.
```

It is LODNARB's grounding contract stated in advance — `lib/router/grounding.ts`
refuses exactly what rules 2 and 3 forbid — so it belongs beside the screen and not
in a training config, and a model told something different would be trained to fail a
screen it was never shown. It deliberately restates **no** scheduling rule from this
document: those are re-derived by `lib/router/temporal.ts`, and a second statement of
them in the prompt would be a second authority that can disagree with the first. The
rest of the prompt — output format, outcome vocabulary — remains the model
contract's. Identity in evaluation provenance: `docs/router-evaluation.md` §6.

### Why `text` and `temporal` are separate fields all the way down

**This is the load-bearing one.** LODNARB's grounding screen decides whether a
model-produced argument could have come from the user by searching the user's own
words, and `significantTokens` keeps digits at any length, because "7" is content in
"flat 7".

The context block contains a four-digit year, two dates, a clock reading to the second
and an offset. If it were ever folded into the text the screen searches, an invented
`07:00`, an invented `2026-10-01` or an invented house number could be "grounded" by
the system's own note — and the guard would still pass every one of its tests while
having stopped guarding anything.

So: the main process sends two fields, `decide()` hands the screen only `text`, and the
**host** renders the block for the model.
`apps/mobile/lib/router/__tests__/protocol3.test.ts` pins this from both directions,
including a negative control that demonstrates the leak *would* ground an invented
value — which is why the separation is structural rather than a convention.

---

## 8. The invalid-request code

**`ERR_INVALID_REQUEST`. Adopted as proposed.** It is in
`apps/mobile/lib/router-spike/errors.ts` and `RouterResultCodes.kt`, emitted by both
sides, and it covers a missing temporal context, a naive `referenceTime`, one with no
seconds, a `timeZone` that is not an IANA name, an offset inconsistent with the zone,
and empty text.

It needed its own code because every existing alternative asserts something false:

| Not this | Because it asserts |
|---|---|
| `ERR_ENGINE_UNSUPPORTED` | a build fact — Settings, `probe()` and `hostedEngines` all read it that way, so it sends a reader to the build configuration |
| `ERR_ENGINE_FAILED` | the engine was loaded and the run failed — nothing ran, and there is no runtime log to read |
| `ERR_MALFORMED_OUTPUT` | inference completed and its output was unreadable — the model, the prompt and the corpus are all innocent |
| `OK` with empty `calls` | a successful classification of conversation — the one thing this must never look like |

Validated in **three** places, and the redundancy is deliberate:
`routeRequest` before any IPC (the answer needs no engine); `LodnarbRouterModule`
before the Binder call; `LodnarbRouterService` before the loaded/initialized gates,
because a request that cannot be answered as asked is not a question about the state
of the process. The main process builds the context out of ICU and the host reads it
back through `java.time` and tzdata, so a disagreement between those libraries is
caught rather than assumed away.

Downstream it is an `error` and the turn escalates. In practice it firing at all is a
**LODNARB bug**, not a user-visible condition — `captureRouterTemporalContext` cannot
produce a context that fails validation, and there is a test asserting that.

---

## 9. Evaluation

**Corpus schema version 2.** Every case carries its own frozen reference context:

```jsonc
{ "id": "pos.reminder.weekday", "locale": "en",
  "input": "Remind me to call the dentist Thursday at 6pm.",
  "reference": { "referenceTime": "2026-09-24T10:00:00+02:00", "timeZone": "Europe/Rome" },
  "expect": { "kind": "tool", "tool": "set_reminder", "parameters": {
    "text": "call the dentist",
    "datetime": "2026-10-01T18:00:00" } },
  "tags": [] }
```

- **Per case, not per run.** A run-level reference could not express a case that has
  to be asked on a Thursday (§1) beside one that has to be asked at 18:00 (§2) beside
  one that straddles a DST transition (§5) — and those are exactly the cases these
  rules most need to pin.
- **v1 is refused, by version, with a reason.** A v1 case has no reference context, so
  under protocol 3 it cannot be run at all; reading it would mean inventing a
  reference per case on whichever machine loaded the corpus.
- **Validated at load with the production predicate**
  (`routerTemporalContextProblem`), so a corpus cannot declare a context LODNARB would
  refuse to route with.
- **One zone per corpus, and it must be the device's** (§6).
- **An absolute literal is now available and is the stronger expectation.** The
  `$temporal` partial form is still supported and still right for a case whose
  reference context deliberately leaves the week open, but it is no longer forced: a
  partial naming only `weekday` and `timeOfDay` is satisfied by the right weekday in
  the wrong *week*, and under protocol 3 closing that is a choice per case.
- **`SCORER_VERSION` is 5.** LODNARB's temporal refusal is scored `wrong-parameters`,
  not `unexpected-refusal`: the classification was right and the value was not, and
  `unexpected-refusal` would send a reader to the tool choice.
  `proposedParameters` and `diagnostics.temporal` carry what each side said. Since 5
  that reclassification also **checks** the classification was right — a call refused
  over its temporal argument while naming the wrong tool is a `wrong-tool`, which is
  the condition 3 and 4 stated in a comment and never tested.

---

## 10. What the `vesta-router` side has to change

Against the provisional protocol-3 migration described on that side (211 cases, corpus
3.0.0, fingerprint `e7828453…`):

1. **Adopt these six rules as the resolution policy**, replacing any locally invented
   one. §1 (weekday never today), §2 (roll forward; alarms have no past check), §3
   (six meridiem rules, no implicit AM in English, Italian `sveglia` *is* a wake-up
   cue), §4 (no alarm date), §5 (no DST fail-closed, wall clock only), §6 (durations
   in minutes, converted).
2. **Re-examine the 13 "incomplete for missing AM/PM" cases.** Most are probably not
   incomplete: with no day named, rule 6 resolves them from the reference instant, and
   only a **named future day** with a bare 1–12 hour, or a bare **12**, is a genuine
   clarification. Italian `sveglia` cases resolve to the morning reading.
3. **Re-examine the "next Tuesday" case.** A bare weekday is not ambiguous in LODNARB —
   it is the coming Tuesday, never today (§1). What *is* ambiguous is a bare hour on
   it. (Note that `next Tuesday` as a two-word phrase is outside LODNARB's day
   vocabulary — `scanDay` reads the weekday token — so the date is unconstrained per
   §6 while the clock still is not.)
4. **Recheck every bare-hour datum against its own reference instant.** Any
   "alarm for 7" → `07:00` whose reference is between 07:00 and 19:00 is wrong.
5. **Drop `set_alarm.date` from every expectation** (§4). It is already absent, which
   is now the correct state rather than a workaround.
6. **Adopt the rendered context block verbatim** (§7) in the prompt builder and in the
   training data, and include `ROUTER_POLICY` (§7) verbatim in the model's system
   prompt. The wording is no longer this side's to choose — it is LODNARB's grounding
   contract, versioned and hashed beside the screen that enforces it.
6a. **Consume LODNARB's exported tool surface instead of `tools/tool-schema-v2.json`**
   (`docs/router-model/tool-surface/tool-surface-v2.en.json`, byte for byte, no
   re-serialization). Tool descriptions are model input and the two copies had already
   drifted; `docs/router-evaluation.md` §6 lists the four differences and the digests.
7. **Rename the corpus schema version to the integer `2`** in
   `corpus.manifest.json` (`corpusVersion`), independently of whatever semver the
   repository uses for the corpus release. Add `reference` to every case.
8. **Declare one `timeZone` for the whole corpus**, and note it in the run procedure
   as a device setting (§6).
9. **Emit `ERR_INVALID_REQUEST`** for malformed protocol-3 input, and never collapse
   it into the four codes in §8.
10. **Verify the Needle withholding gate against a protocol-3 prompt.** The gate
    searches the engine's own prompt, which now contains the context block's digits.
    LODNARB's screen is structurally immune (§7) and this is not: a gate that reads the
    whole prompt could see `07` in the offset or `2026` in the date and stop
    withholding an invented argument. This needs a device run once a router artifact
    exists — it cannot be established off-device, and nothing in this repository can
    assert it.
11. **Re-freeze once, after all of the above.** The fingerprint will change; that is
    the point of a fingerprint.

---

## 11. Related

| Doc | What it adds |
|---|---|
| `docs/router-backends.md` | the wire, the envelope, the `code` vocabulary, per-engine availability |
| `docs/router-evaluation.md` | the corpus, the case format, the scorer, run provenance |
| `docs/router-model-contract.md` | what a deployable router model is, and its gates |
| `docs/ARCHITECTURE.md` §4.3 | why LODNARB resolves in the device's own timezone |
| `docs/BUGS.md` | the routed-alarm caveat gap, and the DST shift-forward |
