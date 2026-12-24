# UI modernization: device check of build 1222, results (2026-12-24)

Step 2 of the device check: the scripted run and the owner's points on the owner's test phone.
Plan and fixed pass conditions: `docs/reports/2026-12-24-ui-device-check-plan.md`. Evidence
(screens, screenshots with the status bar blanked, logs, corrections) stays in the ignored scratch
folder `.claude/scratch/device-check/` and is not in Git.

## Preflight and installation

- **Build 1222 was already installed** (last updated 2026-12-17). The installed APK was pulled
  (read-only) and is byte-identical to build 1222 (SHA-256 `c82b295b…`), so the certificate is the
  official one.
- **No `install -r` was done.** Reinstalling the same APK changes nothing and could not test an
  upgrade.
- **Before the run:**
  - Workspace layout, English, font scale 1.15, Don't keep activities off.
  - Local model `qwen3_4b_instruct_2507` (GenieX, NPU) loaded.
  - 23 conversations.

## Results

| # | Point | Result | One line |
|---|---|---|---|
| A1 | Chat first after the update; data kept | not tested | No upgrade happened in this session (1222 was installed on 2026-12-17). Threads, settings and the model were all present. |
| A2 | Workspace cold start opens Home, no chat flash | partial | Script part passed: Home in Workspace, chat in Assistant, layout restored. The no-flash part was not watched. |
| A3 | Local reply; Stop | passed | NPU reply in 1.5 s (14 s from send to screen). After Stop the reply stayed at 79 characters over 5 s. "Loading as before" not judged. |
| A4 | Keyboard open and close | passed (script part) | Gesture navigation: the field ends within 64 px above the keyboard, and back by the bar after closing. Three-button mode not tested; screenshots not reviewed. |
| A5 | Back everywhere | passed | Both layouts: every tab, Manage → Models (Back key and on-screen back), and the widget-opened chat. |
| A6 | Widget text once, nothing sent | passed | Link probe, cold and warm: text once, nothing sent. Owner: widget mic text prefilled once and not sent; the widget's chat bar opens the chat. |
| A7 | Answer continues across a tab change | passed (script part) | A 27.4 s answer kept running through a 6 s visit to Library; no stopped notice. Fallback prompt not tested. |
| A8 | Bar icons, largest font, Italian | partial | Italian bar works, settings restored. New #139 (label wraps at the largest font), #138 (title under the header buttons), #140 (placeholder in English). Icons not judged. |
| A9 | One alarm, one timer | passed | "Alarm set for 06:47 tomorrow" and "Timer set for 47 minutes", both deterministic. The owner deleted both. |
| A10 | Impression; default layout | owner | "Good"; keep Assistant first as the default. |
| B1 | Assistant "Open chat" | passed | Owner: works; the message appears once, with its answer. |
| B2 | Lock screen | partial | Continuation works, but the spoken answer stops when Open chat is tapped (#141). |
| B3 | Don't keep activities | passed | Same tab after Home and restart; setting restored. |
| B4 | Home status lines | passed (script part) | Continue row and two status lines (model on this device, local model loaded). MCP and LAN not set. |
| B5 | #133, 20 GPU/CPU changes | passed | 20 alternations; each visit showed that thread's own last message within 10 s. #133 not reproduced. |
| B6 | TalkBack | passed | Owner: each tab is announced, and the selected one says so. |

**Other measurements:**
- **Startup splash:** 8.5 to 10.2 s on each of 6 cold starts (#131).
- **Local model:** the NPU ran at 14 to 25 tokens per second.

## New defects

Recorded in `docs/BUGS.md` #137–#141:

- **#137:** the local NPU model declines creative and list requests.
- **#138:** the chat title runs under the header buttons.
- **#139:** the "Workspace" tab label wraps at the largest font.
- **#140:** the Message placeholder stays English in Italian.
- **#141:** Open chat from the lock screen stops the spoken answer.

## Script corrections

22 corrections, all recorded in the scratch folder's `corrections.log`. No pass condition was changed
after a result.

**Wrong selectors or waits:**
- the startup splash;
- the keyboard hiding the bar;
- the keyboard top on this Android;
- a row clipped under the bar;
- a scrolled Manage page;
- alarm and timer success badges;
- threads below the first screen.

**Script logic:**
- the starting layout was assumed rather than recorded;
- messages went into the open conversation instead of a new one;
- a leading marker stopped scheduling requests from reading as requests, so nothing was set.

**Change of method, decided before any result:** the screen cannot be read while a reply streams,
so A3's Stop is tapped at the Send button's place. A7 shows that the answer continued by its recorded
generation time.

**Results discarded:**
- an early B5 pass whose check also accepted an empty conversation;
- two A7 runs where the model refused the prompt.

**Captures:** status-bar icons were blanked on every capture.

## Phone state at the end

- Workspace layout and English.
- Font scale 1.15 and Don't keep activities off (both read back).
- 23 conversations, none created by the script.
- Build 1222 untouched.
- The test alarm and timer were deleted by the owner.
