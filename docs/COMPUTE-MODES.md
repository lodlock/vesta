# Which processor a model uses

Every model has one choice with the same names on every engine, on its card on the Models screen.
The settings hold a default for models without a choice of their own.

**Status (2026-12-28): source and PC tests. No GPU mode has run on a phone in LODNARB yet, neither
through llama.rn nor through the Vulkan engine.**

## The modes

| Mode | llama.rn | NPU engine (Bestagon) | GenieX (private build) | Qualcomm bundle |
|---|---|---|---|---|
| CPU only | yes | yes | yes | no |
| GPU only | Adreno, or Vulkan, see below | no | yes | no |
| NPU only | no | ordinary models that the NPU can hold; expert models with a warning, never seen working | yes | yes |
| NPU + CPU | no | NPU reads, CPU writes; for large ordinary models a number of layers, see below | GenieX's own division | no |
| GPU + CPU | a number of layers on the GPU | no | no | no |
| NPU + GPU | no | no | no | no |

All six are always listed. One that cannot be used is grey and gives one reason: the phone, the
engine or the file. One that can work but is not recommended stays choosable: LODNARB asks once, then
"Use anyway" (`docs/LIMITS.md`). Automatic and the default for all models never take such a mode.

**Memory of the NPU.** "NPU only", and layers on the NPU, hold that part of the model in memory that
cannot be swapped out. The need is the model, its context and 0.3 GB for work (an estimate). More than
three quarters of the phone's memory (at least 2 GB stay for Android, the engine's own estimate) is grey, with
the figures, also in chats and the list of fallbacks. What fits only after Android has closed other apps has a
note and is loaded. The engine checks every request (`docs/BIGMOE-BACKEND.md`). The second look is a
native thread that ends the engine at a twentieth of the phone's memory, at least 512 MB: while it loads
after one second below that, so that the engine can first give up by itself and say why; once loaded after
three looks in 1.5 seconds; below half of it at once. "CPU only" uses Android's own limit where that is lower.

**Large ordinary models.** One that is too large for the NPU alone (over 2,650 MiB) gets a number of layers on
the NPU as "NPU + CPU", also in Automatic. "NPU reads, CPU writes" stays selectable with a warning: a 12B model
wrote 0.24 tokens a second that way and 5.47 with 15 layers on the NPU, and it holds the weights twice. The
number comes from the file (`lib/bigmoe/layer-sizes.ts`): the output layer first, then layers from the last
down, times 1.08 because the NPU's layout is larger, plus their part of the chat's memory and 0.3 GB for
work, as long as it stays under the 3,200 MiB that one NPU session can have mapped (the engine's own
assumption for this chip). The user can type another number. Automatic keeps the smallest context there.
llama.cpp counts the output layer as one of the layers. This was read in its source, not seen in a log.

**After a refusal.** If the engine refuses a number of layers, LODNARB works out a smaller one from what the
engine then says would fit, at most three more times in one load, and the card says "15 instead of 20 layers".
Automatic begins with the number that worked next time, unless it was low only because memory was short at that
moment. For every way of running, the card shows the load time and the speed of reading and writing on this
phone, from the last answers long enough to tell. All of it (`lib/bigmoe/fits.ts`) is valid for one
phone, Android build, app version and context, and "Forget what worked" deletes it.

**A load that did not end.** Every load of every engine is marked before and unmarked after it. A mark found
at the start of the app means that LODNARB or the phone stopped. Then nothing is loaded, and LODNARB offers
another mode or the same again. That model in that mode is refused until the user says yes.

"The first reads, the second writes" holds only for BigMoE. On llama.rn, "GPU + CPU" shares the
layers, and both processors take part in reading and writing. The screen says so.

## One entry, two engines

A GGUF has one entry, and its card has all modes. The NPU modes run on the app's NPU engine, the GPU
modes on llama.rn, and the CPU stays with llama.rn for an ordinary model and with the NPU engine for
an expert model that is there. Choosing a mode changes the entry's `backend` in place
(`lib/bigmoe/one-entry.ts`); the id, the file and the chats stay. The card names the engine. "BigMoE"
is only the reading of a large expert model from storage.

- Entries "(BigMoE)" beside their original are from before this. They go on working and keep their
  engine; the original then points to them for the NPU.
- A chat's own model and the list of fallbacks name a model together with its mode, on either engine.
  Such a load leaves the entry and its saved choice as they are, so Automatic may move the entry too.
- Choices saved for GenieX move to the matching mode when the app has taken over that model
  (`lib/models/saved-targets.ts`). The others stay, and the screens say what is missing.
- One model is loaded at a time. The picker and the loading line say how long the last load of that
  model in that mode took here (`lib/llm/load-times.ts`).

**Automatic**, before a load:

| Model | Automatic |
|---|---|
| ordinary, on the list of tested models, fits the NPU | NPU only |
| ordinary, not tested | one question when the user loads it; "no" is kept, and it stays on the CPU |
| expert | NPU + CPU |
| no usable NPU, or the default in the settings is CPU or GPU | llama.rn, as before |

Nothing is asked at the start of the app or after a download in the background. The first load of an
ordinary model on the NPU compares it with the CPU. If that fails under Automatic, NPU + CPU is used.
GenieX and Qualcomm bundles keep their own default.

## Which choice applies

1. The model's own choice. It is never replaced, also when it cannot be used: the load says so.
2. The default from the settings, if this model can use it here. If not, the card says why.
3. Automatic.

A GenieX registration by path takes only a choice of its own. A fallback, or a model chosen for one
conversation, names its processor itself. "NPU + CPU" and "GPU + CPU" then use the entry's own number of
layers if it has one.

Saved forms: `compute_default`, `llama_compute:<id>` (`cpu`, `gpu`, `gpu_layers:N`),
`bigmoe_compute:<id>`, `geniex_compute_unit:<id>`. The last two are as before. Empty is Automatic.

A mode changed while the model is loaded applies from the next message: the turn asks the loader again
(`lib/llm/mode-change.ts`), which does nothing if the engine already runs that way. A chat with a model of
its own is not affected. "Load again now" does it at once.

## The GPU on llama.rn

Conditions, all from llama.rn 0.11.4:

- The phone: a Snapdragon that llama.rn has its library with OpenCL for (SM8450, SM8550, SM8635,
  SM8650, SM8750, SM8845, SM8850), and OpenCL finds its GPU.
- The CPU: that library needs the dotprod and i8mm instructions. A chip without i8mm, such as SM8350,
  gets a library for the CPU only. Nothing crashes; the GPU modes are grey and name the reason
  (`lib/compute/hardware.ts`): another maker's GPU, a CPU without i8mm, an unknown chip, or a driver
  that offers nothing usable.
- The file: F16, Q4_0, Q4_1, Q8_0, Q4_K or Q6_K; expert models only Q4_0 or Q8_0. For other
  quantizations there is no GPU code, and the CPU would do the work under a wrong name.

A start on the GPU (`lib/compute/start-llama.ts`):

1. A mark is saved. If the driver ends the app, the next start finds the mark, does not try again
   and says so. Choosing the mode again is the user's new try.
2. The first time, the CPU names the next word at 40 places of a fixed text. Then the model is
   loaded on the GPU and does the same. At least 34 must agree. The first place comes after 60 words
   read as one block, because known driver faults appear only there.
3. llama.cpp's own log must show weights on the GPU.

The check's result is valid for this phone, Android build (a new driver comes with one), app version,
llama.rn build, file and mode. The limit of 34 is an estimate, not a measurement.

If any of this fails, nothing stays loaded, no other mode starts, and a question offers the modes that
can be used. The conversation memory stays at 16 bit on the GPU, because it has no code for the
smaller forms. The saved prompt prefix is not used there: llama.rn does not fully support that with
OpenCL.

GenieX loads have neither this mark nor this check. BigMoE runs in its own process and has its own
check.

Diagnostics and bug reports name the processor that ran the last answer, the number of layers, and
the reading and writing speed.

## Other GPUs: the Vulkan engine

llama.rn has GPU code for some Adreno chips only. For every other chip (Mali, Xclipse, PowerVR, other
Adreno) an app built with `LODNARB_ENABLE_VULKAN=1` contains llama.cpp's own server with Vulkan
(`docs/RELEASING.md` "Vulkan engine"). It is not an engine to choose: it runs "GPU only" and "GPU + CPU"
of the same entry where llama.rn finds no GPU. The CPU mode stays with llama.rn.

- **Which phones**: the engine is asked for its devices once per app start, in a short run of its own
  (`lib/vulkan/device.ts`). It needs a driver with Vulkan 1.2 and a CPU with dotprod, but no i8mm. If it
  finds nothing, the GPU modes are grey with that reason.
- **Always with a warning** ("Experimental, not tested on this phone"), so it is only ever the user's own
  choice for a model and never comes from the default in the settings. On Adreno the warning is stronger.
- **The start** is the one above: compared with the CPU once, weights on the GPU shown by the engine's own
  log. The CPU's words come from llama.rn, so the check also compares two versions of llama.cpp.
- **A crash** of the graphics driver ends the engine's process and not the app. While starting, that is
  saved as the check's result, and the mode is not tried again until the user chooses it anew. During an
  answer the turn fails, and the next message starts the engine again.
- **A conversation larger than the context** loses its oldest messages, because this server refuses it.
  The answer's details say so.
- `lib/vulkan/context.ts` offers the calls LODNARB makes on a llama.rn context, over HTTP to 127.0.0.1
  with a key per process. The rest of the llama.cpp lane does not see a difference. Diagnostics name it
  "llama.cpp (Vulkan)".

On a PC (2026-12-28, the same source built for Windows, NVIDIA graphics, the app's own `context.ts` and
check): Gemma 3 1B Q4_0 agreed on 39 of 40 places with all layers on the GPU and on 40 with 8 layers;
Qwen3 1.7B Q6_K on 38 and 34. 34 is the least that passes. Stop, trimming, thinking and the restart after
a killed process worked. This says nothing about a phone's driver.

### The first message after a load

This llama.cpp prepares its GPU programs while it runs, in two steps: from source to a form every driver
understands, then the driver's own translation. It keeps neither. Some programs are prepared during the
load, the others during the first message. Measured on the PC (2026-12-28, idle, NVIDIA graphics, Gemma 3
1B Q4_0, all layers on the GPU, 13 tokens to read, 22 programs, 2 runs each):

| Programs | Load | First message | Second message |
|---|---|---|---|
| new to the driver | 4.2 s | 6.7 to 6.9 s | under 0.1 s |
| kept by the driver from an earlier start | 1.5 s | 0.14 s | under 0.1 s |
| kept in files by the engine (an experiment) | 1.0 s | 0.07 s | under 0.1 s |

Of 9.7 to 10 s of preparing, the driver took 9.1 to 9.4 s. The first step took 0.6 s, and it runs at every load.

**They can be kept.** In the experiment the engine wrote both forms into a folder, 1.5 MB for this model;
at the next start Vulkan reported all 22 as taken from it. It is **not in the engine**: it needs about 60
lines in two of llama.cpp's own files, which are unchanged so far. Such files belong to one driver and one
engine version, so both have to be part of the folder's name. Another file format needs other programs.

**Not known:** how long a phone needs, and whether its driver keeps programs for a process that Android did
not start as an app. If it does not, every load costs the whole time. Measure that on a phone before
deciding on the cache.

## Hardware report

The bug report screen shows a block that can be copied: chip, dotprod and i8mm, GPU name and driver,
Android version, memory, the last answer's engine, mode, model format and speeds, and every check
with its result (`lib/compute/hardware-report.ts`). It has no model names, serial numbers or chat
text. LODNARB does not send it. Bug reports also hold the GPU, its driver and i8mm.

## What was tested on which chip

Hardware that is not in this table is tested by users, with the report above.


| Chip | Tested |
|---|---|
| SM8850 | GenieX and Qualcomm bundles on the NPU; GenieX on GPU and CPU |
| any other, and every GPU mode on llama.rn or the Vulkan engine | nothing: experimental |

For BigMoE see `docs/BIGMOE-BACKEND.md`.

## Not there yet

- **NPU + GPU**: needs one engine with both parts that can give the reading to one and the writing to
  the other. llama.rn's library has both, but shares only layers, and the choice per step is missing.
