# When memory gets scarce

Android closes apps when memory is low, the largest first, and gives no usable notice. LODNARB therefore
saves early and frees memory by itself. Android's reason can only be read at the next start.

## Nothing is lost (step 1)

- A running answer is saved every few seconds in the table `running_answers`, with its thinking
  (`lib/chat/running-answer.ts`), and at once when the app leaves the screen. The time is checked at each
  word, because JavaScript timers stand still in the background.
- The finished message gets the same id. If the app ends between the two writes, one of them remains.
- At the next start what is left becomes a message with `unfinished` set: "Not finished", the reason, and
  "Continue" or "Answer again". Half a tool call is not shown and never runs.
- The app opens the chat and the place in it that were open (`lib/chat/place.ts`), with its draft.
- With a full storage the answer goes on. LODNARB says once that saving failed, and tries again.
- Not covered: a spoken answer on the assistant's card. It is saved when it is finished.

## Closed less often (step 2)

`lib/low-memory/watch.ts` compares free memory with Android's own threshold (`ActivityManager.MemoryInfo`),
every few seconds and three times as often during an answer. All numbers are under Settings → Limits.

| When | What happens |
|---|---|
| Less than 700 MB above the threshold | the search model is given back |
| Less than 300 MB above it, on screen | the answer so far is saved, and LODNARB warns. The model stays. By the user's choice instead: finish the answer and unload, or stop it and unload |
| Either level, in the background | a running answer is finished, then the model is unloaded at once |
| 10 minutes in the background without an answer | the model is unloaded; it loads again when the app is opened |

With 0 minutes the model also stays in the background. The NPU engine has a guard of its own that may end it
on screen too, before the phone stops answering (`docs/COMPUTE-MODES.md`, "Memory of the NPU").

- 700 and 300 are choices, not measurements. They lie below what the NPU engine leaves free (1536 MB), so
  that normal use does not reach them. To be checked on a phone.
- The model stays selected. After a shortage only the next message, or a tap, loads it again.
- While a model loads, nothing is judged. A level counts again after memory has recovered (a quarter
  above the higher level) or another load.
- The foreground service stays, during an answer and after an unload.
- **Not possible today:** making the NPU engine's cache of experts smaller while it runs. The engine has
  no command for it; it fits the cache to free memory at each load. LODNARB has no image cache to give back.

## Suspended state (step 3, PLANNED)

`appWentToBackground()` in `watch.ts` is its place. It is called once after 10 seconds in the background
(adjustable), only when no answer runs and the model has worked since the last call. The unload waits for it.
Today it does nothing.

## To test on a phone

End the app, and only the engine: idle, while loading, while reading, while writing. Full storage. Two chats.
