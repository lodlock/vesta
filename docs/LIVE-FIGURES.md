# Live figures

A small panel over the app with the figures of the moment. Off by default; the switch is in the
settings and in Diagnostics, everything else under Settings → Live figures (`app/live-figures.tsx`).

Not seen on a phone yet: the native part (`liveState` in `LodnarbBugReportModule.kt`) compiles, but
no build was made.

## The panel

`components/LivePanel.tsx`, beside the navigator in `app/_layout.tsx`, so it lies over every screen
except the assistant's card. Only the handle on its left takes touches: dragging moves the panel, a
tap folds it to one line. It stays on the screen, moves up above the keyboard and the text field,
and is hidden from screen readers. Three text sizes. Warnings change the colour and add `!` or
`!!`.

Over other apps is not implemented: it needs its own Android permission.

## Where each figure comes from

What nobody tells is "not available" and an empty field in the record. Nothing is estimated.

| Figure | Source |
|---|---|
| Model, engine, processor | the engine's loaded session |
| Phase | `generation-progress`, the BigMoE engine's own phase, the chat's loading state. A model whose thinking begins without a mark shows "writing". Background work is only "working in the background" |
| Writing speed | tokens over the last 5 s; after the answer, the engine's own figure for it |
| Speeds of the last answer | only as long as the model that wrote it stays loaded, on the same engine and processor |
| Reading speed | while reading only with BigMoE; after the answer, the engine's own figure |
| First token | from sending to the first token, with the wait for the engine |
| Context used | the prompt as counted by the engine plus the written tokens. During an answer only with BigMoE |
| Memory of the app, free memory | Android. The llama.cpp and GenieX engines run inside the app and are part of its figure |
| Memory of the engine, expert cache, hits, storage reading, load of the engine, processor temperature | BigMoE's event stream (`GET /api/events`, one event per token) |
| Load of the app | its processor time between two looks, over all cores |
| GPU load | the Adreno driver's file; many phones do not let apps read it |
| NPU load | never: no app can read it |
| Battery temperature, level, current | Android. Makers differ in the sign and sometimes in the unit of the current |
| Heat state, headroom | `PowerManager`. 100 % is where Android slows the phone down strongly |

Every limit for the colours is a suggestion, not a measurement, and can be changed and restored on the
screen: battery 40 and 45 °C, processor 80 and 95 °C, Android's heat state from "light" and "severe", 85 and
100 % of its heat limit, less than 2,000 and 1,000 MB of free memory, 80 and 95 % of the context, 80 and 95 %
processor load. They stop nothing.

**Age of a value.** Android sends the battery's temperature only now and then and gives no time with it. When
it has not changed for a minute, the panel says for how long. The heat limit in percent is the quicker
figure; Android offers apps no other. The processor's temperature comes with the tokens of the NPU engine.
Afterwards the last one stays, with its age and without a colour; the record leaves it empty.

## Cost

One look per second by default, from 0.2 s up. The next look waits for the last one. With the panel
and the record off there is no timer, no native call and no event stream; the panel also stops when
the app leaves the screen. The screen shows how long a look takes on this phone.

What it costs in writing speed is **not measured yet**. On a phone: the same prompt with a fixed
seed, three times with the panel off and three times with it on, and compare the writing speed in
Diagnostics. The event stream is the part to watch, because it brings one message per token.

## The record

`lib/live/record.ts`; off by default and never while "Record diagnostic events" is off. It keeps
figures and the model's name, no text of a conversation, in the database of the bug reports, which
no backup takes. At most 20,000 entries, or the user's own number (Settings → Limits); the oldest make room. Entries are written five at a time, so a
crash loses the last few. It goes on with the panel hidden and, as long as Android lets the app
run, in the background.

It can be saved as CSV through Android's file picker. A bug report takes heat, free memory, storage
and temperature at the fault from it, and offers the figures from ten minutes before to one minute
after as an attachment ("Live figures around the fault"), off like every other category.
