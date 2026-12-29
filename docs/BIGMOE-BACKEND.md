# The BigMoE lane

Expert (MoE) models use only a few of their experts for each word. The BigMoE engine keeps the
experts it needs in memory and reads the others from storage, so a model can be larger than the
phone's memory. LODNARB runs it as a process of its own; the lane's id is `bigmoe`.

**Status (2026-12-25): source and PC tests. Nothing has run on a phone through LODNARB yet.**

## Parts

| Part | File |
|---|---|
| Process: start, stop, exit reason, log | `native/android-bigmoe/BigMoeEngineProcess.kt` (plain JVM), `LodnarbBigMoeModule.kt` |
| Packaging | `plugins/with-bigmoe-engine.js` |
| Bridge | `lib/native/bigmoe.ts` |
| Chat client in OpenAI's format, for any server | `lib/openai-chat/client.ts` |
| This engine's own requests: load, cancel, NPU check | `lib/bigmoe/engine.ts` |
| Backend | `lib/llm/backends/bigmoe-backend.ts` |
| Registration, compute choice, screen | `lib/bigmoe/`, `components/BigMoeModel.tsx` |

`lib/openai-chat` imports nothing from the engine. Another server needs a base URL and headers.

## Rules

1. **The CPU never takes over in silence.** When the NPU cannot be opened, the engine itself goes
   on with the CPU and says so only in its log. LODNARB therefore reads that log after a load that
   asked for the NPU, stops the engine if the NPU was refused, and asks. "CPU only" is a choice the
   user makes and LODNARB saves. It is never preselected, also not on a phone without the right
   chip: there the load is refused and the same question comes. After each answer the engine's own figures say who read the
   prompt; the label under the answer comes from them. Fewer than 32 new tokens are always read by
   the CPU, and that is not a fault.
2. **A step like every other.** A chat can name a model in an NPU mode, and the list of fallbacks
   goes to these modes and away from them (`model-execution-planner.md`, "The list of fallbacks").
   Inside an answer a refused NPU asks no question: it counts as a failure of that mode, and the list
   goes on. The next engine starts only after this process has ended.
3. **One engine at a time.** Every other model is released before it starts, and the other way
   round. A release is proven by the ended process.
4. **The process may be gone.** The backend holds the only record of what is loaded. If Android
   ended the engine while it was idle, the next message loads the same model with the same choice.
   If it ends in the middle of an answer, the text so far stays, with a stored "Cut off" caption
   that names the reason. Nothing is started again before the next message. Without any text the
   turn fails with the reason. The engine ends itself after 120 seconds without an answer
   from the NPU; that is the same case. The Models screen has a setting for it (0: no limit),
   read at each engine start. LODNARB's own question after 180 seconds without text comes later
   than the default, only asks, and ends nothing.
5. **Loopback only.** The engine listens on 127.0.0.1 with a key that is new for each start. The
   network rule of the build allows unencrypted traffic to that address and to no other.
6. **The two libraries are a pair.** Their hashes are pinned in
   `plugins/bigmoe-engine-hashes.json`, the one place for them, checked at prebuild and
   again after Gradle's last step on them. Never replace one alone. Their source is the commit in
   `plugins/bestagon-source.json`; both files change together.

## Memory before a start

The engine sizes its cache of experts once, from the memory that is free when it starts. So a load
first releases the chat model (engine, under its lock) and the embedding model, then reads Android's
free memory every 250 ms until four readings in a row show no growth, for at most 10 seconds
(`lib/bigmoe/memory.ts`). After the engine has ended, the next model waits in the same way.

Little free memory is no reason to refuse a load. With less than 4 GB free, or less than the model's own
size if that is smaller, an expert model starts with a small cache, and LODNARB says afterwards that it is
slower until it is loaded again. The 4 GB (`WANTED_FREE_BYTES`) are a choice and not measured.

**NPU memory is the engine's decision.** For a mode with layers on the NPU, LODNARB first asks
`GET /api/npu-memory?bytes=N` with its own estimate (`lib/bigmoe/npu-refusal.ts`). "no" ends the load before
it begins. Otherwise the model is loaded, and the engine may wait up to a minute per piece while Android
closes other apps; the screen says so, and "Cancel loading" ends it. A refusal during the load
(`last_refusal`) is told in a plain sentence for each of its seven reasons, another mode is offered, and
nothing is tried a second time with the careful options. An engine without the question is loaded as before.

Nothing else holds a model here: speech is Android's, there is no image model, and nothing prepares
the router's process in ordinary use. A question about documents loads the embedding model again
beside the engine (about 0.3 GB) until the app goes to the background or a model is loaded.

## Test of the NPU's memory

How much one NPU session can have mapped (its window) is an assumption of the engine for this chip, 3,200 MiB.
The engine can measure it: `--measure-npu-window`, in a process of its own (`BigMoeWindow`, 45 seconds at
most, with the same guard). It is offered once on the Models screen, can be declined, and is always in Limits;
it is offered again after an update of Android or of the engine. A mark is saved before it starts, so a test that
takes the app or the phone down is shown as interrupted and does not start again by itself. It needs about
6.5 GB of free memory, and "not measured" is an ordinary result. With less, the engine may say "at least" a size
(`kind=at_least`): that is shown as incomplete.

**The measured value is stored and shown, and no model uses it.** It is not handed to the engine
(`GGML_HEXAGON_VMEM_RECORD`) until the test has been checked on a phone. The engine's record names the phone
and its system build. LODNARB takes only the size from it and does not keep the record, because the database can
be part of Android's backup. When models may use the value, the record needs a place outside the backup, and the
test runs once more.

## Test this model

On the card of an ordinary (dense) model (`lib/bigmoe/model-test.ts`, `BigMoeBackend.trial`), only by the user's
tap. Up to three runs, each a full load, a short fixed text and the end of the engine:

- The first run takes the number of layers that should fit. A refusal leads to fewer layers in the same run.
- After a clean run one more layer is tried, at most twice, and only while that is faster. A small model has one
  way to test, "NPU only".
- Each run ends after five minutes. "Stop the test" ends it within about a second.
- The figures go to the same place as those of ordinary use (`lib/bigmoe/fits.ts`). Automatic then starts with the
  fastest clean number, unless it was low only because memory was short at that moment. A number that the user
  typed stays.
- The mark of a load stands until the run is over, so a phone that dies during it is asked about at the next
  start (`lib/llm/load-mark.ts`). Nothing of the test begins again by itself.
- No other model loads while a test runs (`lib/bigmoe/exclusive.ts`). A loaded one is closed after a yes.

"Fastest" compares the time for 500 tokens read and 200 written. That mix is a choice and not a measurement.

## Options for speed

The options are in `BigMoeTuning` (`BigMoeEngineProcess.kt`) with their measurement; new ones belong
there. Their values are worked out for each phone in `lib/bigmoe/tuning.ts`, before every start:

| Value | Rule |
|---|---|
| Threads | the cores with at least 77 % of the fastest core's clock, at most 4 and never every core; 4 when Android does not give the clocks |
| Cache of experts | always a figure, never the engine's "auto": 2500 MB (the limit `npuCacheMib`, which the user can change), less when the free memory minus 1536 MB, and minus 820 MB with the wide batch, is smaller; at least 1500 MB and never more than the model. 1500 MB without the fast options |
| Tokens at once | 2048 when the NPU reads, the context is as large and at least 3000 MB of cache remain; else 512 |
| Fast options | experts streamed, read ahead and overlapped, other weights pinned, NPU memory shared with the cache. For expert models with room for the smallest cache; ordinary models get none of them |

On a phone with 16 GB that makes 2500 MB whenever about 4.8 GB are free before the start. With "auto" the engine took
5.0 GB there and only 0.6 GB stayed free while the model loaded; with 2500 MB the least was 1.16 GB (measured with this
engine). The speeds below come from an earlier engine with 7000 MB; with 2500 MB writing may be slower.

The cache is a limit: the engine makes it smaller when less is free once the model is open
("cache fit" in its log). The share of 77 %, the reserve and the 3000 MB are choices, not
measurements. The rest was measured on one phone (SM8850, Qwen3.6-35B-A3B): reading 61 to 130-190
tokens/s, writing about 4 to about 6; with 8 threads writing fell to 0.8.

When a load fails because of the fast options, mostly for memory, the same load runs once more with
the careful values (none of the fast options, 512 tokens at once) and the same choice of
processors, and LODNARB says so. Diagnostics and bug reports name the values in use.

## Who does what

| Choice | Saved as | Prefill device / devices / layers | Offered for |
|---|---|---|---|
| NPU reads, CPU writes | `npu_reads` | HTP0 / auto / 0 | every model |
| NPU only | `npu_only` | cpu / HTP0 / 99 | ordinary models |
| N layers on the NPU | `npu_layers:N` | cpu / HTP0 / N | ordinary models above 3 GB |
| CPU only | `cpu_only` | cpu / cpu / 0 | every model |

All three arguments are always named. Layers without a named device run on the CPU, although the
engine then still prints "offloaded N/N layers". So LODNARB reads where the weights are from the
lines `… model buffer size`, shows that under the answer and in Diagnostics, and refuses a load
that shows nothing on the NPU. N is chosen so that about 2,650 MiB of weights go to the NPU.

The engine compares the NPU with the CPU itself only in the first choice. For layers on the NPU LODNARB
does it, once per model, phone, Android build and app version: it loads the model on the CPU, asks for
the next word at 40 places of a fixed text, loads it on the NPU and asks again; 34 must agree
(`lib/compute/check.ts`). The first load therefore takes longer.

Automatic is "NPU only" for an ordinary model that fits whole into the NPU's window (2,650 MiB of
weights), otherwise "NPU reads, CPU writes". If the comparison fails and nobody chose the mode, the model
runs with "NPU reads, CPU writes". A mode the user chose is refused with the reason instead. Measured
with Qwen3 4B Q4_K_M on SM8850: NPU only reads 1,240 and writes 14 tokens a second, NPU + CPU 130 and 11.

**Ordinary (dense) models** are behind a switch on the Models screen, off by default, in an app that
also has GenieX. In the app without GenieX there is no switch: every ordinary model can be used.
`TESTED_DENSE_MODELS` in `lib/bigmoe/engine-models.ts` is the one list of those that passed on a
phone; any other shows a note that it is untested. A model is matched by architecture, layers, width
and quantization from its file, so a fine-tune of the same shape counts as the same model.

## Models that ran through GenieX (app without GenieX)

- **GGUF:** "Use with the new NPU engine" on the entry (`lib/bigmoe/takeover.ts`). The entry keeps
  its id, digest and selection and changes its engine. A file in GenieX's own folder is renamed into
  LODNARB's model folder, because the engine reads only that one; nothing is copied. If the app is
  killed in between, the Models screen finishes the step. Refused, with the reason: a file that is
  missing or has another size than recorded, an architecture or quantization that is not known, a
  model in several files, a file outside the known folders. The recorded size is compared, not the
  digest; "Verify" does that.
- **An entry that shares its file with an ordinary one** changes engine in place. The ordinary
  entry stays, and the file goes with the last of the two.
- **QAIRT bundles** cannot run on this engine. The entry names the same model as a GGUF from the
  catalog, asks before the download, and offers to delete the bundle once the GGUF is there
  (`lib/bigmoe/replacement.ts`). Only the same whole name counts, never a similar model.
- A conversation that was tied to the GenieX model does not follow it to this lane (see limits).

## Registration

Choosing an NPU mode on the card of a GGUF, or Automatic (`COMPUTE-MODES.md`), reads `<architecture>.expert_count` from the
file; the name decides nothing. The entry itself changes its engine; until December 2026 the file got a second one, "(BigMoE)", and those go on working. For a model
in parts (`…-00001-of-0000N.gguf`) the row is that of part 1, and every part must be present.

The choice of processor uses the names that all engines share: `docs/COMPUTE-MODES.md`.

## Build

```
LODNARB_ENABLE_BIGMOE=1
```

A prebuild input. It needs nothing of the GenieX build and works with or without it. The engine
exists for arm64 only, and the build extracts its native libraries, which takes more space. The engine package goes to `apps/mobile/native/bigmoe-package/`, which
Git ignores. A default build contains neither the engine nor the network rule.

## Known limits

- The build profile and the build's provenance record do not name `LODNARB_ENABLE_BIGMOE` yet.
- Work in the background with another prompt, such as memory extraction, replaces the prompt the
  engine remembers, so the next message is read again from the start.
- A split file whose first part holds no tensors is refused by the general GGUF check.
- The engine gives no percentage while loading. The screen shows the seconds.
