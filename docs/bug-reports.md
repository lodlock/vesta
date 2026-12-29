# Offline bug reports and wishes

Status: implemented in source (2026-12-27). Code:
`apps/mobile/lib/bug-reports/`, screens `apps/mobile/app/bug-report*.tsx`, native part
`LodnarbBugReportModule.kt`.

A report is collected, edited and read on the phone. The user copies it or saves it as a file.
**LODNARB sends nothing**, and no state of a report claims otherwise (`captured`, `draft`,
`ready`; besides that only when it was copied or saved).

## Ways in

- Settings → Reports and wishes → New report.
- "Report a problem" on the error banner, on a failed answer and under every answer of a local model. An answer
  that ended normally makes a report of the kind "The answer is not what I asked for", with the parts
  of its prompt as sizes, the thinking limit asked for, the tokens used and why the thinking ended.
- "Report a problem with this chat" in the menu behind the chat's title (marked with an arrow).
- After a crash, an offer at the next ordinary start (not over the assistant).

Failed answers and crashes are also recorded without being asked. That needs the setting "Record
failed answers and crashes" **and** "Record diagnostic events" in Diagnostics. A stop by the user, a
busy engine, a missing model and failures of a ChatGPT-plan chat are not recorded by themselves; the
button is there for them where they show an error. The same fault
within ten minutes counts up in one report. With 50 untouched automatic reports no new ones are
made and the list says so; nothing is ever deleted by the app.

## Wishes

The same screen, storage, preview, copy and file for something LODNARB should do ("New wish", also in the
menu behind the chat's title). It is a report of the kind `wish` with the fields title, what I want, why or
when I need it, and how it could look. In JSON they are `title`, `description`, `stepsToReproduce` and
`expected`. Of the technical part only the app's version goes out, unless the user adds the rest. No
pictures, because bug reports have none.

## What is fixed at the fault

Version and build, commit, optional parts, loaded model and engine, the last finished answer's
figures, settings, Android, chip and graphics driver, memory, storage, heat, battery, and the last 40 lines of the
event log. The incident is written once; no function changes it. Every value is marked as measured
at the fault or later, when the report was made. A missing one is `not available` (asked for, not
given), `not collected` (never asked for; memory, heat and storage are noted at the end of each of the
last 30 local answers, in memory only, so this is an answer from before the app was started) or `excluded by the user`.

An automatic report does not keep the *words* of an error, because they can quote the user
(`lib/diagnostics/privacy-policy.ts`): it has the code, the error's type, the places in the code
and the length of the words. The words are added when the user presses "Report a problem". For a
crash they are lost.

## The diagnostic report

"The current diagnostic report" adds the full report of the Diagnostics screen (`collectForBugReport` in
`lib/diagnostics/collect.ts`, the same sections as "Share full report" without the hub probe, which would use the
network). Off by default; Settings of the reports has a switch that adds it to every report the user asks for.

- It is made when the switch is turned on and kept with its time; "Make it again" replaces it. It describes that
  moment and not the fault, and says so when LODNARB was started again in between.
- What was said or written is never in it, also while "Include what I say" is on, because a kept copy would
  outlive that choice. The name and the identity of the phone are taken out before it is stored; the switch for the phone's
  maker and model adds them as facts.
- It names the installed models. File names and paths go only with their own switch.
- If the setting is on and it cannot be made, the report is made without it, and its switch is off.
- In JSON it is `diagnosticReport` (`utc`, `afterRestart`, `lines`), null when left out. The format stays version 1.

## Privacy

- Every category of private information is off for every new report: chat text, memories, own instructions,
  file names and paths, phone maker and model, more of the event log, live figures, the diagnostic report. Only
  the last one has a setting that changes this. What is switched on is copied into the report, and removed from
  it when switched off.
- Credentials are removed always, before storing what the app recorded and again before showing,
  also from chosen chat text and from what the user typed. Email addresses and phone numbers are
  removed from what the app recorded.
- **Limit:** these are patterns. An unusual secret, a name or a private sentence is not
  recognised. The preview says so and shows the exact text.
- `approve()` and `serialize()` in `render.ts` are the only way out. Preview, clipboard and file
  take the same string.
- The clipboard entry is marked as sensitive. Above 64 KB the screen offers a file or numbered
  parts. The file goes through Android's file picker, so no permission is needed.

## Storage

Own database `bug-reports.db` in Android's no-backup folder, with its own migrations
(`REPORT_MIGRATIONS`, append only). A table in `lodnarb.db` could not be kept out of a backup, and
reports should still open when that database does not. Removing the app removes the reports.

## Format

JSON `postcog.bug-report`, version 1; several reports are `postcog.bug-report.batch` with
`reports`. Fields: `ApprovedReport` in `render.ts`. `source` names app, component and module, so
that other apps, engines and modules can write the same format. Such content is untrusted: it must
go through `approve()` like everything else. Reading foreign reports is not implemented.

## What a crash report cannot show

- Android 10 and older keep no record of why an app ended. A native crash leaves nothing there.
- Android's record gives a reason and a signal, not a native stack trace, and drops old entries.
- An end for lack of memory is reported only when the app was on screen; in the background it is
  normal. The importance Android recorded decides that.
- Heat, free memory and storage at the crash are known only when the user records the live figures
  (`docs/LIVE-FIGURES.md`). Otherwise they are marked `not collected`.
- A crash before the JavaScript part starts is seen only through Android's record.

## Not in this version

Attachments, screenshots, ZIP, removing single entries, delivery states, reports from modules. If
sending is ever added, it takes the string from `serialize()` after the preview and is a part of
its own; the test "has no way to send anything" guards these files.
