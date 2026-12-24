# UI modernization: device-check plan for build 1222 (2026-12-24)

Step 1 of the device check of `ui-modernization` build 1222: an adb test script and a fixed
pass condition for every checklist point. **Nothing ran on a phone.** No adb command, install,
build, app change or new dependency. Step 2 (preflight, baseline, `install -r`, run, the owner's
by-hand points) waits for the owner's yes.

## 1. The script

- Location: this worktree's ignored scratch folder, `.claude/scratch/device-check/`
  (`lodnarb_check.py`, `test_lodnarb_check.py`). It is not tracked. Its runs, dumps and
  screenshots go to `runs/` next to it and never into Git.
- Python standard library only; adb from the existing SDK.
- Commands: `plan`; `preflight` (read-only); `baseline` (before install); `install`
  (checks the APK SHA-256 and the preflight, then `install -r`; never uninstall or clear data);
  `run`; `restore`. Everything that touches the phone needs `--approved` and `--serial`.
- **Allowlist.** Every adb command is matched against a fixed list before it is sent:
  - taps, swipes and a few keys;
  - restricted `input text`;
  - `uiautomator dump`, `screencap`;
  - read-only `dumpsys`;
  - starting LODNARB's own activity or `lodnarb://` links;
  - `force-stop` of LODNARB;
  - reading, setting and deleting only `font_scale` and `always_finish_activities`.

  Anything else (`pm`, other apps' activities, other settings, shell operators) is refused before
  anything is sent.
- **Guards:**
  - Before each tap, key or text, the script checks that LODNARB has window focus and that the
    notification shade is hidden. Otherwise it stops (exit 94) and never brings LODNARB back over
    an unexpected app.
  - A screenshot is deleted if focus was lost while it was taken.
  - Each setting's old value is saved before the first change, restored in `finally`, and
    read back.
  - Before chatting, the conversation's model is read from the thread model picker. A remote
    (ChatGPT-plan or frontier) model stops the run.
  - Conversations the script creates start with a run marker (`ZZcheck…`). Cleanup deletes only
    those.
- **Finding elements.** React Native 0.88 sends `testID` to Android as the view's resource-id,
  so uiautomator sees the shell ids (`shell-tab-*`, `shell-bar`, `shell-back`, `chat-stop`,
  `start-screen-*`, `home-continue`, `thread-model-*`, `action-outcome-text`). The chat field and
  the history rows have no ids and are found by class, placeholder and position.
- **The baseline** is taken on the old build, which has no shell ids. It uses the
  `lodnarb://history` and `lodnarb://models` links: thread titles, Models texts, font scale.

### Tested on the PC

25 unit tests, all passing. A simulated phone answers the script's adb commands and renders
uiautomator screens of the new shell. The tests cover:

- allowlist refusals;
- the focus guard (another app, an ANR window, a visible shade);
- the preflight verdicts (certificate mismatch means stop; higher versionCode means report);
- every implemented check on the simulated phone;
- a full run that restores every setting and deletes only its own conversations;
- a full run where every input is preceded by its own focus check;
- a phone call stealing focus in the middle of a run: the script stops, sends no further input,
  and still restores the setting.

Disabling the focus check makes the tests fail, as it should. The simulated phone is not
LODNARB: wording, timings and real layouts can only be confirmed on the device.

## 2. Checklist: how each point is tested

Kinds: **auto** means the script decides. **Partial** means the script checks what it can and
the owner judges the rest. **By hand** means only the owner can test it.

| # | Point | Kind | Pass condition, fixed in advance |
|---|---|---|---|
| A1 | After the update: chat first; threads, settings, models kept | auto | A cold start after `install -r` shows the chat: Message field present, `shell-tab-index` selected, bar `index,create,library,settings`. The first 15 thread titles equal the baseline's. The Models screen shows every baseline text; a difference is a note for the owner. `font_scale` unchanged. versionCode 1222. |
| A2 | Workspace first: cold start opens Home without a chat flash; then back to assistant | partial | After choosing Workspace, force-stop and start: Home is shown within 10 s (`shell-tab-home` selected, bar `home,index,create,settings`). The owner watches one cold start by eye; it passes only if no chat frame appears. Then the layout is set back and a cold start shows chat. |
| A3 | A local model answers; Stop works; loading as before | partial | A new conversation's picker shows a local model, and a reply appears within 240 s (load included). For a long request: `chat-stop` appears and is tapped; within 15 s it is gone or `stop-acknowledgement` shows, and the reply does not grow over the next 5 s. "As before" is the owner's judgement. |
| A4 | Keyboard open and close | partial | **Open:** `mInputShown=true`, and the field's bottom is at or above the keyboard top with at most 64 px between them. **Closed (Back):** the field's bottom is within 64 px of the bar's top. Screenshots go to the owner. The other navigation mode (gesture or three-button) is checked by hand. |
| A5 | Back from every tab, a deeper screen and a widget-opened chat | auto | Back from each other tab selects the start tab; Back on the start tab leaves the app. Settings → Models → Back returns to Settings, and `shell-back` does the same. A chat opened by `lodnarb://chat?focus=true` goes back to the start screen, then out. Checked in both layouts. |
| A6 | Widget text, app closed and in the background: text once, nothing sent | partial | After the link the widget's Quick Chat sends (`voice_text=<probe>&req=<uuid>`), cold and warm: the probe is in the field exactly once, and after 5 s nothing was sent and no reply started. The field is then cleared. The widget tap and voice are by hand. |
| A7 | Change tab during an answer: the answer continues; fallback prompt visible | partial | During a long reply, 6 s in Library and back: the reply grew and no stopped notice appears. The fallback or stall prompt across a tab change is by hand (it needs a failing model or the synthetic stall), otherwise not tested. |
| A8 | Bar icons; largest font; Italian | partial | Screenshots at the current scale, at `font_scale` 2.0 and in Italian; the owner judges them. Font scale and language are restored and read back. |
| A9 | One alarm and one timer | partial | "set an alarm for 6:47 am" and "set a timer for 47 minutes" (tapping Confirm if asked) each show `action-outcome-text`, and LODNARB stays in front. **The owner deletes both in Clock.** |
| A10 | Impression and default layout | by hand | The owner's own answer. |
| B1 | Assistant "Open chat" | by hand | Needs the system assist gesture. |
| B2 | Lock screen | by hand | Locking ends the script's control. |
| B3 | Don't keep activities | auto | With `always_finish_activities=1`: after Home and a restart, the same tab is shown. The setting is restored and read back. |
| B4 | Home status lines | partial | Workspace Home shows the continue row. The script reads the visible lines for the owner. MCP and LAN states are not set (no MCP). |
| B5 | #133: 20 changes between GPU and CPU threads | partial | Only if the owner names two existing threads (`--gpu-thread`, `--cpu-thread`): 20 alternations, each showing messages within 10 s. A blank thread is a fail. Otherwise not tested. |
| B6 | TalkBack | by hand | TalkBack changes how taps work. |

**Not tried at all:** a real widget tap, voice input, lock screen, TalkBack, the fallback and stall
dialogs, MCP and LAN states, the other navigation mode, and Italian scheduling phrases.

## 3. Phone time and what the owner does

Estimates, not measurements:

- **Preflight, baseline and install:** about 5 minutes.
- **Script run:** about 20 to 30 minutes, mostly model load and generation in A3 and A7.
- **The owner's points:** about 10 to 15 minutes (B1, B2, B6, the widget tap and voice, A2 by
  eye, A10, the screenshot review, deleting the alarm and timer in Clock).

What the owner has to do:

- **Before:**
  - Connect the phone with USB debugging allowed.
  - Have a local model installed and selected.
  - Turn on Do Not Disturb, since a notification over LODNARB stops the run.
  - Set a screen timeout long enough, or Stay awake while charging; the script does not change
    either.
  - Optionally name the two #133 threads.
- **During:** leave the phone alone.
- **After:** the points listed above.

## 4. Known defects the check may meet

Sizes are rough proposals, not estimates of record: S is under half a day, M is one to two days,
L is more. ★ marks defects that would hurt daily use on a trip.

| Defect | Where the check meets it | Size |
|---|---|---|
| ★ #133 Returning to a thread sometimes shows it empty | B5, A1 | M (cause not established; investigation first) |
| ★ #20 Back/Done during generation is intermittent (parked) | A5, A7 | S–M to reproduce, size of the fix unknown |
| ★ #131 Cold start about 17 s; no split between usable UI and model ready | A1–A3 | S for instrumentation; the fix is unknown |
| ★ #3 Qwen3 1.7B on the NPU loops in reasoning or tool calls | A3, A7 (if that is the daily model) | M–L; avoid by choosing another model for the trip |
| ★ #127 A relative alarm ("in 20 minutes") asks for a clock time | A9-like use | M (G14) |
| ★ #18 The CPU/GGUF downloader cannot resume | Not in the check; matters on travel Wi-Fi | M |
| #15 A failed generation discards the partial output | A3 Stop path, if it fails | S–M |
| #128 A same-day alarm gets the "next occurrence" caveat | A9 | S |
| #134 The thread model bar truncates the name and hides compute | A3 picker read | S (scoped correction proposed) |
| #89 A general_chat tool call rendered only "Done!" | A3 | S to investigate |
| #85 Quick Chat has no entry point (product decision) | A6 | S once decided |
| Phase 1 limits: text-glyph icons; links to pushed screens skip the layout | A8, A5 | S each |
| #44–#75 Fallback, Stop and session fixes, JS only, device retest outstanding | A3, A7 | Retest only |

## 5. Conflicts with the brief and LODNARB's rules

1. **Alarm and timer cleanup.** The brief says the script deletes its own alarm and timer.
   Deleting needs the Clock app, and the script may not drive another app. The owner deletes them.
2. **Widget.** The widget tap and voice cannot be scripted. Only the link they send can, and
   Quick Chat is not exported (#85).
3. **Fallback and stall prompts** need a failing model or the synthetic stall. They are not in
   the script.
4. **testID count.** The brief's "about 156 testIDs" was not confirmed. About 90 static ids plus
   template ids were counted, and the chat field and history rows have none.
5. **Baseline.** The baseline runs on the old UI, which lacks the shell ids, so it uses deep
   links instead.
6. **Privacy (a hard rule).** Unpushed commits `9fa2e65`, `3b740ce`, `ff9d3eb` and `22acd4c` on
   this branch add absolute local paths (the project root and the SDK folder; no user name) to
   `AGENT_HANDOFF.md`. **Resolved 2026-12-24** by the history clean-up (brief 006): the
   handoff is no longer in the history and lives in the ignored `.local/` folder.
   - Do not push this branch until the owner decides.
   - A history rewrite needs the owner's approval and was not done.

## 6. Proposal: tracked regression test

After one real run confirms the selectors, the script could become a tracked tool (for example
`scripts/device-check/`) under its own goal. It holds no personal data: the serial is an argument
and evidence stays in an ignored folder. Proposal only.
