# Limits

## The rule

All limits in LODNARB are soft. A user who thinks they know better can pass them at their own risk.

1. **Cannot work** (no engine for it, no such hardware, broken file): grey, with the reason.
2. **Not recommended, not tested, risky, slow:** offered. LODNARB says once what may happen, then "Use
   anyway".
3. A recommendation is a default with a way back to it, never a wall. A new limit needs a written
   reason of kind 1; otherwise it is kind 2.
4. After a crash the app may start with safe settings, but the user can switch the choice on again.
5. Kept as they are: Android's own permissions, checks of downloaded files, protection of keys and of
   private data in reports. Questions before actions stay a setting of the user.

In code: `reason` means kind 1, `warning` or `risk` kind 2 (`lib/compute/modes.ts`,
`lib/compute/risk.ts`). Numbers with an own value are in `lib/limits.ts` and on Settings → Limits.

## Changed to "Use anyway" or an own value

| Limit | Before | Now |
|---|---|---|
| GPU with a quantization or expert layers it has no code for, or an unknown one | grey | asks once, then uses it |
| NPU when Android does not name the chip | grey | asks once |
| Expert model on the NPU alone | grey | asks once. Nobody has seen it work |
| Failed comparison with the CPU (fewer than 34 of 40), NPU and GPU | refused | "Use anyway"; answers are marked "not checked". "Check again" compares once more |
| Too large model in a chat or the list of fallbacks | not listed | listed with the warning, never recommended |
| Untested engine and model pair as a fallback | could be saved, was then refused | asks once, then runs |
| Memories per chat: 8, and 900 characters | fixed | own numbers |
| One memory: 500 characters | refused | asks, then saves it |
| Knowledge files: 4,000 characters in a chat | fixed | own number |
| Knowledge file above 64 KB, or neither .md nor .txt | refused | asks, then imports it |
| Earlier messages: about 20 | fixed | own number |
| Passages from documents: 5, and a match of 28 % | fixed | own numbers |
| NPU engine: 4 threads, 7,000 MB cache | fixed | own numbers |
| Context: fixed sizes, up to what the model was made for | fixed | any size from 256 tokens, with a warning beyond what the model was made for or the free memory |
| Thinking: fixed limits | fixed | any limit, or none |
| A running answer is saved every 3 seconds | new | own number of seconds, 1 to 3600 |
| Watch on free memory: every 6 seconds, levels at 700 and 300 MB, unload after 10 minutes in the background | new | own numbers, 0 switches a level or the unload off; the user chooses what the second level does (`docs/LOW-MEMORY.md`) |
| Messages shown when a chat is opened: the oldest 50 | fixed | all |
| The chat follows an answer while it is written | always | the user's choice: until they scroll up (default), always, never |
| Colours of the live figures: heat, free memory, context, processor | only temperatures | own numbers, with restore |
| Record of live figures: 20,000 entries | fixed | own number |
| Automatic error reports: 50 | fixed | own number |
| Temperature 5, top-k 1,000, repetition penalty 0.5 to 3, looking back 8,192 tokens | highest values | 100, 1,000,000, 0.01 to 100, 1,048,576 |
| Longest answer: 131,072 tokens | highest value | 1,048,576; the model's context still ends it |
| Own styles and own prompt presets: 20 each | no more could be saved | no limit |

## Memory for a model

Limits has a slider for the most a model may use, "Automatic" by default, up to what the phone can spare. It
goes to the NPU engine as a lower total (`GGML_HEXAGON_MBUF`), to its cache of experts (not below 1,500 MiB,
which the engine needs) and to the number of layers. It is a limit for the NPU engine: llama.cpp maps a model
file, and Android takes that memory back by itself. "Keep other apps open" loads only what fits right now.

## Were soft already

| Limit | What the user can do |
|---|---|
| Too large model when loading | "Load anyway" |
| Little free memory for the NPU engine | nothing to answer: it is loaded, Android closes other apps, and "Cancel loading" ends the wait. The native guard stays |
| A load during which LODNARB or the phone stopped | "Try again" |
| Large model on the GenieX NPU; Qualcomm bundle for another chipset | "Use anyway"; its override |
| Message longer than the room in the chat | send it anyway, or enlarge the context |
| Mode that the app ended in | choose it again |
| Ordinary models on the NPU engine | a switch in the settings |
| Waiting time for the NPU, retries of a download, length of an answer on the assistant card | own values |
| Order and number of the fallbacks | own list |

## Kind 1: cannot work

| Limit | Reason |
|---|---|
| NPU + GPU; GPU on the NPU engine; a split between GPU and CPU with GenieX; other modes for a Qualcomm bundle | no engine does it |
| NPU engine on a chip known to be another one | its NPU library is made for the SM8850 only |
| GPU without a supported Adreno chip or without i8mm; nothing of the model on the GPU | the library does not start, or the CPU would do all the work |
| GPU + CPU when the file does not say its number of layers | nothing to divide |
| Broken or incomplete file, unknown type of model, missing part, engine not in the build | nothing can load it |
| "NPU only" or layers on the NPU that need more than the phone's memory less 3 GB | the memory cannot be swapped out, and the whole phone can freeze |
| Context of a Qualcomm bundle | built into it |
| Temperature, top-k and others at 0 | an engine reads 0 as "not set". Top-p and min-p end at 1 by definition |
| NPU engine's cache below 1,500 MB | the engine refuses the figure |
| Timer above 24 hours | Android's own limit |

## Rule 5: kept

Unencrypted addresses other than this phone, five redirects, SHA-256 checks and models without a
published SHA-256 in LODNARB's own list (an own address works without one), Android permissions, lock
screen rules, redaction in reports.

## Open

| Limit | Kind | Why it is not changed yet |
|---|---|---|
| Two actions per question | 2 | it stops a model that calls actions in circles. Raising it is a decision about safety |
| A model that a fallback opened gets no further fallback in the next question | 2 | the protection against endless chains counts per loaded model; the user can choose a model or try the first one again |
| After a failure for want of memory, the next fallback starts only when enough memory is free for certain | 2 | Android would close the app in the middle of an answer. The user can load that model by hand |
| Quantizations on the GenieX NPU and GPU | 2 | only in the private build, which the trip build does not use |
| The assistant card has no list of fallbacks | 2 | not built |
