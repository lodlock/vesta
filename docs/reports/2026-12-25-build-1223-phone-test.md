# Build 1223: phone test (25 December 2026)

Build `0.4.1.1223`, commit `708f213`, official signing, APK SHA-256
`1d075dd48fcb1afa36770ba51964eaf3acc3f9ecff8185a1833688486579e6ec`. Installed over 1222 as an update.

| Check | Result |
|---|---|
| Update keeps chats, memories, models and settings | passed |
| #137 on the NPU bundle: story, count, factual, 3 each | passed 9 of 9; replies identical per prompt, so not 9 independent samples |
| Story on a 12B model on the CPU | passed once: 606 tokens in 254 s |
| Lock-screen story | told, no refusal; cut off at the output limit (#144) |
| Time-only question, alarm, timer, reminder | passed |
| Second message reuses the session | passed: 2.33 s against 6.03 s |
| Exact-alarm screen opens only at the first reminder | passed |
| Reply says a reminder may be late when exact alarms are off | **failed** (#142) |
| Reminder, exact alarms off, screen on | arrived 83 s late |
| Reminder, exact alarms on, screen off | passed: shown 0.1 s after the set time |
| Reminder, exact alarms on, screen off, forced deep idle | passed: shown 0.1 s after the set time |
| Reminder that came due after a restart, before the first unlock | **FAIL**: deleted without a notification at the unlock (BUGS #146) |
| Reminder still in the future at the first unlock after a restart | not tested yet |
| First assistant question after a restart, NPU conversation | **FAIL**: "No model loaded"; the app itself loaded the model a minute later (BUGS #147) |
| #138 title and #139 tab labels, two layouts, two font sizes | passed |
| TalkBack reads the title, double tap opens it | passed; the title itself was the placeholder (#143) |
| #141 Open chat keeps speaking, lock screen | **failed**; the lock-screen path was never changed |
| #141 unlocked surface; the two speech settings | not tested |
| #131 cold start | 12.5, 12.9 and 10.5 s; measured only |
| Owner's look | nothing looked wrong |

Reminder times are whole minutes: "in 5 minutes" said at 12:03:47 is set for 12:08:00.
