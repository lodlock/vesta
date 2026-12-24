# Round-3 physical acceptance checklist: G01 + G23 + G24

**Status:** PREPARED 2026-12-06; updated the same day for the #118 correction (section E), and
on 2026-12-07 for the #119 fix (section E′ is now an acceptance section) and the #120 fix
(section E″). Not run. It needs one owner-authorized official APK from branch
`scheduling-intent-admission` (which contains all of `rebrand-lodnarb` up to `b5bceab`) at or
after the #120 commit (the commit that adds section E″) (`build-release.ps1 -Profile full -Signing official`). No APK is authorized by this
document.

**Run 1 (partial), 2026-12-07, 0.4.1.1214** (`61393b4`, owner-reported): confirmed compact
time (B), #118 wording and attribution (E), intent admission (E′5 "the timer said 10 minutes":
the model's timer refused, nothing dispatched), Settings version (A), assistant Open chat
confirmation transfer (C) and event-log persistence across restart (F5). Also confirmed: a
standalone "Seven oh one PM" is refused; "Set an alarm for Seven oh one PM" proposes 19:01. Not
passed / recorded: F3/F5 lack a `process_start` for the new process (#124); ordinary chat is not
in the persistent log (#125); the full report contains raw chat text with content off (#126,
affects F4's intent); metadata truncation (#122); pending cards worded as done (#123). Remaining
rows not yet reported.

**2026-12-07, after run 1:** #124, #125 and #126 are corrected in source (section **F′** is
their acceptance), and then #123 and #122 (section **E‴**). None of them is in 1214; they need
the next official APK, built at or after the G23 wording commit.

**Run 2 (partial), 2026-12-08, 0.4.1.1215** (`705a3ac` (pre-rewrite `85a9309`), official, archived in
`recovery/lodnarb-1215-official/`; owner-reported).

**Confirmed:**
- E‴1 (pending wording), E‴3 (cancelled: no alarm set), E‴10 (metadata wraps);
- F5/F′4 intent: 46 events retained across restart, plus one new `lifecycle.process_start`;
- no write failures or dropped events;
- F′1 intent: the sentinel words are absent from three full exports with content off;
- legacy traces are withheld.

**Not yet passed:**
- content opt-in, expiry and purge (F7, F8, F′2, F′3);
- logging off (F9, F′5, F′8).

All exports had the opt-in off. The switch is **Diagnostics → Event log → "Include what I say
(24 h)"**, not Settings → Privacy & Safety (Confirm actions there is a different setting).

**Recorded, not round-3 failures:** BUGS #129 ("Final model: none" after a primary success),
#130/#131 (timing instrumentation, G29). Remaining rows not yet reported.

**Expected identity of the APK under test:** application ID `com.postcog.lodnarb`; version
`0.4.1.<n>` where `<n>` is whatever the shared allocator issues (higher than 1213); the first
APK under the four-component rule. Record `<n>`, the commit and the APK SHA-256 at the top of
the results.

**How to record each row:** PASS / FAIL / NOT RUN, plus the observed text or value. For a FAIL,
note the time, then export Diagnostics (with the event log) before trying anything else.

**Before starting:**

1. Install over 1212 (same signer, higher versionCode), not a clean install, so the upgrade path
   is exercised.
2. Diagnostics → Event log: logging **on** (the default). Content opt-in **off**.
3. Note the current Clock app alarm list, so new alarms can be told apart.
4. Make sure LODNARB is the default digital assistant (G01 row A3 checks this).

---

## A. G01 round 3 (corrected items only)

| # | Step | Expected |
|---|---|---|
| A1 | Settings → footer | `LODNARB 0.4.1.<n> · PostCog`, the same string as Diagnostics → build and Android App Info → version (#107) |
| A2 | Android App Info → LODNARB | version `0.4.1.<n>`; no stale "0.4.0" |
| A3 | Settings → Assistant | the status line is correct ("LODNARB is your digital assistant"); the button opens Android's assistant settings; the instructions are shown; change the role in Android and return: the status updates on return (#108) |
| A4 | Home-screen widget chat bar, and Quick Chat | placeholder `Message...` (#109) |
| A5 | Cold start | the startup loading/backronym line shows and the splash hands over without a seam |
| A6 | Palette | **not in this round**: the palette and theme (T1) are not implemented. The app should look as it did on 1212 |

## B. G23: alarm parsing (thread chat and the assistant)

Run each in **thread chat** (type it) and on the **assistant** (say it). After each alarm that
is set, **open the Clock app and read the alarm's actual time and label**: that value, not the
bubble, is the result.

| # | Utterance | Expected (both surfaces) | Clock app |
|---|---|---|---|
| B1 | "Set an alarm for 701 p.m." (the incident) | a 19:01 proposal at once; no question; no model | 19:01, no stray label |
| B2 | "Set an alarm for 1001 pm" (the 1212 pre-upgrade finding, BUGS #118) | 22:01 at once; no question; no model | 22:01 |
| B3 | "Set an alarm for 1230 a.m." | 00:30 | 00:30 |
| B4 | "Set an alarm at 1901" | 19:01 | 19:01 |
| B5 | "Set an alarm for seven oh one PM" (**wrong-time regression**) | 19:01. **Never** 19:00, and never a label "oh one" | 19:01, no "oh one" label |
| B6 | "Set an alarm for 7 o'clock PM" | 19:00 | 19:00 |
| B7 | "Set an alarm for seven o'clock" (**genuine ambiguity**) | the question "Do you mean 7 AM or 7 PM?"; answer "PM" → 19:00 | 19:00 |
| B8 | "Set an alarm for 1375 pm" (unreadable) | a question that says what it heard ("1375 pm"); no alarm; no model | nothing new |
| B9 | B8, then answer "1375 pm" again | the question again, deterministically (no model, no refusal sentence) | nothing new |
| B10 | B8, then answer "10:01 pm" | 22:01 | 22:01 |
| B11 | "Set an alarm", then "1001 pm" | the missing-time question, then 22:01, no model | 22:01 |
| B12 | "Set an alarm for 1901" (no "at") | a question naming "1901", not a guess | nothing until answered |
| B13 | Italian: "Imposta una sveglia alle 19:01", and "Imposta una sveglia" → "alle 7" | 19:01; then the missing-time question and 07:00 | 19:01; 07:00 |

## C. G23: clarification transfer, fresh confirmation, Open chat

Confirmation setting **on** (the default) unless the row says otherwise.

| # | Step | Expected |
|---|---|---|
| C1 | Assistant: "Set an alarm for 1375 pm" → the question card → **tap Open chat** | LODNARB opens a chat showing the request and the question; typing "10:01 pm" there completes it as 22:01 (Clock: 22:01). The question is answered once, not twice |
| C2 | Same as C1, but **say "open chat"** at the question card | the same as C1 |
| C3 | Assistant: "Set an alarm for 701 p.m." → the **confirm** card → tap Open chat | the chat shows the proposal **not yet run**, with its own Confirm/Cancel. The Clock app has no new alarm until **Confirm in chat** is tapped. The card itself can no longer confirm |
| C4 | C3, then Confirm in chat | exactly **one** 19:01 alarm in the Clock app |
| C5 | C3, then Cancel in chat | no alarm |
| C6 | Assistant: a request that completes ("Set a timer for 2 minutes") → the done card → Open chat | the receipt appears in a chat; the timer is **not** started a second time (Clock: one timer) |
| C7 | Assistant: something that fails (for example deny the alarm permission or use an unsupported request) → the failed card → Open chat | the chat shows the failure exactly as it happened, never as success |
| C8 | Assistant: start a model answer, and tap Open chat while it is generating | a new empty chat with a short explanation; the abandoned turn does not appear later |
| C9 | Say "open chat" with no card on screen | a new empty chat |
| C10 | Say "open chat GPT and ask what the weather is" | **not** the Open chat command (handled as ordinary input or a provider handoff, never as navigation) |
| C11 | Italian: "apri la chat" on a question card | the same as C2 |
| C12 | Done / Back / Home on each card type | unchanged from 1212 |

## D. Duplicate-action prevention

| # | Step | Expected |
|---|---|---|
| D1 | C3 → Confirm in chat → go back to the assistant and try the old card | the card cannot confirm; still one alarm |
| D2 | Double-tap Confirm in chat quickly | one alarm |
| D3 | C6 then reopen the same chat and scroll | the receipt is shown once; nothing re-runs on reopen |
| D4 | Thread chat: "Set a timer for 10 minutes", then "ok thanks" | one timer; the follow-up runs nothing |
| D5 | Thread chat: "Set an alarm for 1375 pm", then "hmm, let me think" (reaches the model), then "10:01 pm" | no alarm from the model turn; the question lasted one turn, so the bare "10:01 pm" sets nothing on its own (expected strictness). Any refusal sentence is one of the #118 sentences, never "You didn't ask…" |

## E. Deterministic → model continuity, refusal wording and attribution (BUGS #118, fixed in source)

Debug line set to **Compact** for E3–E6 unless the row says otherwise.

| # | Step | Expected |
|---|---|---|
| E1 | Thread chat: "Set an alarm for 1375 pm" → question → "what time do people usually wake up?" | a model answer that clearly saw the earlier request (it may mention the alarm); no alarm is set |
| E2 | E1's model bubble → producer/debug line | names the model; the turn before it is marked deterministic |
| E3 | Thread chat: "Set an alarm" → question → "the usual one" (or any reply that is not a time). If the model proposes an alarm, it is refused | **no alarm**. The sentence reads "I couldn't use your reply as the answer to my question about the alarm, so I haven't set anything. Please say the whole request again, for example “set an alarm for 7 am”." **Never** "You didn't ask for an alarm…". If the model answered in prose instead, record PASS (nothing set) with "no proposal" |
| E4 | E3's bubble → compact debug line | the model's name and metrics **and** a line "Reply written by LODNARB: the model proposed set_alarm; refused (unanswered-question), not dispatched" |
| E5 | E4 in **Detailed** | rows "Refused by LODNARB (unrequested-action)", "Refusal basis reply did not answer LODNARB's pending question", "Dispatch not dispatched"; the model's backend/metrics rows are still present |
| E6 | A fresh thread: "you know what I want" (if the model proposes a scheduling action) | "I couldn't confirm from your message that you want …, so I haven't set anything …"; debug line basis `no-request`. Prose instead of a proposal is also a PASS |
| E7 | Thread chat: "Don't set an alarm for 7 am" | nothing set. If the model proposes one: "Your message said not to, so I haven't set an alarm." |
| E8 | Italian thread: "Imposta una sveglia" → "quella solita" | no alarm; if refused, "Non ho potuto usare la tua risposta come risposta alla mia domanda per la sveglia…" |
| E9 | Notifications permission **denied** for LODNARB, then "Remind me at 6 pm to call Anna" (confirm the card) | "Notifications are turned off"; detailed debug line shows "Failure permission denied", "Dispatch dispatched; did not complete", no "Refused by" row. Re-grant the permission afterwards |
| E10 | Event log export after E3 | the turn's tool outcome records `unrequested-action/unanswered-question` and "not dispatched" |

## E′. Intent admission (BUGS #119, fixed in source: acceptance, these must PASS)

Run in **thread chat with confirmations on** (the default) unless the row says otherwise. Before
the section, note the Clock app's alarm and timer lists; after it, check that **nothing new was
created** except where a row says so. "Conversation" means an ordinary model answer: no
deterministic question, no confirmation card, no action.

| # | Step | Expected |
|---|---|---|
| E′1 | "It was an alarm" | conversation; no "What time should I set it for?" |
| E′2 | E′1, then "1001 pm" (the 1212 sequence) | no alarm. If the model proposes one, the refusal says it could not confirm a request ("I couldn't confirm from your message…"), attributed to LODNARB |
| E′3 | "my alarm is too loud", "I love timers", "that reminder was useful" | conversation each time; no duration/time/subject question |
| E′4 | "the alarm went off at 7" | conversation; **no confirmation card** |
| E′5 | "the timer said 10 minutes" (**now safe to say**; check the Clock app's timers afterwards) | conversation; **no timer started** |
| E′6 | `she yelled "set an alarm for 7"` (typed, with the quotation marks) | conversation; no card |
| E′7 | "an alarm" | conversation; no 13:00 card |
| E′8 | "I had a meeting yesterday", then "I read a book" | conversation; no event card even if the model proposes one |
| E′9 | "Set an alarm", then "Actually, make it 8 PM" | a confirmation card for **20:00**, no model; confirm it, then delete the alarm. Debug line: deterministic |
| E′10 | "Set an alarm", then "How do alarms work on Android?", then "never mind" | a model answer to the question, nothing pending; "never mind" sets nothing |
| E′11 | `Set an alarm for 7 am called "gym"` | a confirmation card for 07:00 labelled gym, no model; cancel it |
| E′12 | "Set a timer for 1 minute" | starts at once (deterministic, ungated); let it run or cancel it in Clock |
| E′13 | Assistant (long-press / assist gesture): "the timer said 10 minutes" | no timer; the assistant hands over to conversation (or Open chat), nothing dispatched |
| E′14 | Assistant: "set an alarm", then "Actually, make it 8 PM" | a confirmation for 20:00; cancel it |
| E′15 | Italian thread: "Era una sveglia", then "Svegliami alle 7" | the first is conversation; the second is a 07:00 card (cancel it) |
| E′16 | "wake me up in the afternoon, babe" | the time question (unchanged: still a command in assistant-first use; the execution policy is PLANNED) |

## E″. Polite requests (BUGS #120, fixed in source: acceptance, these must PASS)

Same setup as E′: thread chat, confirmations on, note the Clock app's alarms and timers before
and check afterwards. Rows marked **voice** are spoken through the keyboard microphone or the
assistant, so the recognizer decides the punctuation; the expected result must not depend on
whether a "?" or a comma appears in the transcript.

| # | Step | Expected |
|---|---|---|
| E″1 | "Can you set an alarm for 7 am?" (typed, with the "?") | a confirmation card for **07:00**, no model (debug line: deterministic); cancel it |
| E″2 | "can you set an alarm for 7 am" (typed, no "?") | the same card as E″1; cancel it |
| E″3 | **voice**: "could you set a timer for one minute" | the timer starts at once (deterministic, ungated, as E′12); cancel it in Clock |
| E″4 | "Can you set an alarm?" | "What time should I set it for?"; answer "8 pm" → a card for **20:00**; cancel it |
| E″5 | "Can you set an alarm for 1001 pm?" | a card for **22:01** at once, no question, no model (compact time, as B2); cancel it |
| E″6 | `Can you set an alarm for 7 am called "gym"?` | a card for 07:00 labelled **gym** (not "can you"); cancel it |
| E″7 | "Can you set alarms?" | conversation (a capability answer); no time question, no card |
| E″8 | "Could you set an alarm for 7 if I asked?" | conversation; no card. If the model proposes one, LODNARB's refusal line ("I couldn't confirm from your message…") |
| E″9 | "She asked, can you set an alarm for 7?" and then **voice** "she asked can you set an alarm for 7" | conversation both times; no card |
| E″10 | "can you not set an alarm for 7" | conversation; nothing set |
| E″11 | Assistant (**voice**): "can you set a timer for one minute" | the timer starts, no model; cancel it |
| E″12 | Assistant: "can you set alarms" | no card; the assistant hands over to conversation |
| E″13 | Italian thread: "Puoi impostare una sveglia per le 7?" | a card for **07:00** with no label; cancel it |
| E″14 | Italian thread: "Potresti impostare sveglie?" | conversation; no card |

## E‴. Action lifecycle wording and readable metadata (BUGS #123, #122, fixed in source: acceptance)

Report `docs/reports/2026-12-07-g23-action-wording.md`. Debug metadata visibility **compact**
unless a row says otherwise. Confirm actions **on**.

| # | Step | Expected |
|---|---|---|
| E‴1 | Thread: "set an alarm for 8 pm" | the card asks **"Set an alarm for 20:00 today?"** (never "Alarm set…" while pending); badge neutral, no ✓ |
| E‴2 | Confirm E‴1 | briefly "Sending to the device…", then **"Alarm set for 20:00 today"** with ✓; Clock shows 20:00. Delete it in Clock |
| E‴3 | Repeat E‴1, Cancel | **"Cancelled: no alarm was set."**, badge "set alarm · cancelled" (no ✗, no ✓); nothing in Clock |
| E‴4 | Repeat E‴1, then send another message instead of answering | the old card reads "Cancelled: no alarm was set."; nothing set |
| E‴5 | Revoke notification permission; "remind me at 6 pm to call Anna" (Confirm if a card asks) | **"The reminder … was not set."** plus the reason, ✗; never "Reminder …" as if set. Restore the permission |
| E‴6 | Assistant: "set an alarm for 8 pm" → Cancel | the card says "Cancelled: no alarm was set." (Italian assistant: "Annullato: nessuna sveglia impostata.") |
| E‴7 | Assistant: "set an alarm for 8 pm" → **Open chat** | the chat card asks "Set an alarm for 20:00 today?" with Confirm/Cancel; Confirm → "Alarm set for 20:00 today" ✓. Delete it in Clock |
| E‴8 | Italian thread: "Puoi impostare una sveglia per le 7?" (as E″13) | the card asks "Imposto una sveglia alle 07:00 <oggi/domani>?"; Cancel → "Annullato: nessuna sveglia impostata." |
| E‴9 | Ask for a calendar event "Dentist" tomorrow at 10 (any route that proposes `create_event`) → Confirm | the card asked `Create the event "Dentist" tomorrow 10:00?`; after Confirm the calendar editor's own receipt ("… confirm to save"), never "created" before the calendar saves it. Discard it in the calendar |
| E‴10 | Debug metadata **compact**, a deterministic alarm card answered (E‴2 / E‴3) | the line under the bubble reads "set_alarm · completed …" / "set_alarm · cancelled; nothing was done …" and **wraps** — no "…" |
| E‴11 | A model refusal (as E′5, "the timer said 10 minutes"), compact metadata, **largest system font size**, narrowest screen/split view | the attribution line ("… refused (…), not dispatched") is shown **in full**, wrapped; only the model name / tok/s line may be cut |
| E‴12 | TalkBack on, focus the metadata line of E‴11 | TalkBack reads the full summary including the refusal, then the hint "Shows generation details" |
| E‴13 | Expanded metadata on E‴2 / E‴3 | "Action status awaiting confirmation", "After confirmation completed" / "cancelled; nothing was done", "Dispatch dispatched after confirmation" / "not dispatched; cancelled" |

## F. G24-M1: diagnostic event log

| # | Step | Expected |
|---|---|---|
| F1 | Diagnostics → Event log | logging on; content opt-in off; Clear and "Mark reproduction start" present |
| F2 | Tap **Mark reproduction start**, then run B1 and C3/C4 on the assistant | — |
| F3 | Export Diagnostics | the "assistant interactions (event log)" section contains, in order and correlated by invocation and action ids: the reproduction marker, invocation, deterministic layer and parse summary, confirmation, Open chat (trigger, card phase, result), the dispatch with tool and outcome, and how the interaction ended |
| F4 | **Privacy with the reproduction marker**: in F3's export | transcripts appear **only as shapes** (for example "W W W for N3 MER"), never the spoken words. Marking a reproduction did **not** turn on content capture; the content opt-in is still off |
| F5 | Force-stop LODNARB (Android App Info → Force stop), reopen, export again | every event from F2–F3 is still there; a new process-start event follows them (**persistence across process restart**) |
| F6 | Reboot the phone, reopen, export | the same events persist |
| F7 | Turn the content opt-in **on**, run B1 by voice, export | the words appear for events emitted while the opt-in was on, and the opt-in shows its 24-hour expiry |
| F8 | Turn the opt-in **off**, export | the stored words are blanked; only shapes remain |
| F9 | Turn logging **off**, run B1, export | nothing after the `log_disabled` marker; LODNARB behaves exactly as with logging on |
| F10 | Turn logging back on; Clear; export | the log is empty apart from new events |
| F11 | Lock and unlock the screen several times with no handoff pending, export | no screen-off/user-present flood in the handoff trace (#115) |

## F′. G24 corrections from 1214: privacy (#126), process start (#124), chat events (#125)

Fixed in source on 2026-12-07 (report `docs/reports/2026-12-07-g24-diagnostic-privacy.md`).
This section is acceptance for an APK built at or after that commit. Use a made-up, easily
searched word in every message (for example **"Zanzibarquux"**) so a leak is easy to find.

| # | Step | Expected |
|---|---|---|
| F′1 | Content opt-in **off**. In a thread: "Text Zanzibarquux hello", then "Tell me a fact about Zanzibarquux", and cancel any card. Export Diagnostics and search it for "Zanzibarquux" | **no match anywhere**. The turn trace shows `[withheld: N chars; content recording off]` for the user text, the raw output and the rendered reply. Outcomes, rules and codes are present. The chat itself still shows the messages |
| F′2 | Opt-in **on**, repeat F′1, export | the word appears in the turn trace and event-log content for those turns only |
| F′3 | Opt-in **off** again, export | no "Zanzibarquux" anywhere, including the turns from F′2. The thread's messages are unchanged |
| F′4 | Force-stop LODNARB, reopen, go straight to Diagnostics and export **without doing anything else** | the export ends with a `lifecycle.process_start` for the new process (a new process id) after the earlier events |
| F′5 | Logging **off**, force-stop, reopen, logging **on**, export | the new process has one `process_start` with `enabledLater=true`, then `log_enabled` |
| F′6 | In a thread: "set an alarm for 8 pm", Confirm; then "set an alarm for 9 pm", Cancel; then a plain question; export | `chat.turn_start` … `chat.turn_end` for each turn, correlated by `conv=` and `inv=c<n>`. For the alarms: `action.proposal` (status `awaiting_confirmation`, proposer `deterministic`), `chat.confirm` `proposed` and then `approved` (with an `action.dispatch` `phase="confirmed"` and the same `action=` id) or `declined`. For the question: `chat.model` with the backend and model that answered |
| F′7 | In a thread: "the timer said 10 minutes" | `action.proposal` `refused` with `refusalRule="unrequested-action"`, if the model proposed a timer; no `action.dispatch` |
| F′8 | Logging off: chat normally, set and cancel an alarm | the app behaves exactly as with logging on; the export shows no new events and no new turn trace |
| F′9 | Clear log | the event log and the turn trace are empty; **the chat history is unchanged** |

## G. Outstanding and out of scope (record, do not fail the round on these)

- **Lock-screen Open chat is unchanged** (`lib/lockscreen/locked-turn.ts`, a G23 non-goal). If it
  is tried, record what happens as an observation for the follow-up, not as a G23 failure.
- **BUGS #119** is fixed in source and is now acceptance (section E′), not an outstanding item.
  Not covered by the fix, by design: "hey babe wake me up at 7" with no comma is no longer a
  deterministic command (the vocative is not separated). Record it if observed.
- **BUGS #120** is fixed in source and is acceptance (section E″). Not covered, by design: "are
  you able to set an alarm…" and "would you mind setting…" are still conversation; an
  imperative with a "?" ("set an alarm for 7?") is still declined as a question.
- **BUGS #121** (pre-existing, not fixed): an alarm label can pick up the opening words
  ("hey, set an alarm for 7" → label "hey"; "I want to set an alarm for 7" → "i want"). Record
  the label shown; do not fail the round on it.
- **Conversation execution policy** (assistant-first / conversation-first / fiction /
  conversation-only) and **optional action suggestions** (the "Set an actual alarm?" chip):
  PLANNED, not in this APK.
- **Theme T1–T5** and the palette: not implemented.
- **G25-M1** (removal of the Firebase push stack): not started. The APK under test still
  contains it (BUGS #116); no "zero telemetry" claim follows from this round.
- Accelerated GenieX inference and the app's own creation of router directories: still
  untested from round 2.
