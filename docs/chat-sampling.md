# Sampling settings for chats

Status: implemented in source (2026-12-27); not yet on a phone. Values and levels:
`lib/llm/chat-sampling.ts`. What each engine takes: `SAMPLER_SUPPORT` in `lib/llm/sampling.ts`, the
only such table. Screen: `app/sampling.tsx`, opened from Settings (all chats) and from the dialog
behind a chat's title (this chat). All paths are under `apps/mobile`.

## Levels

LODNARB's value or the engine's own < the advice of the model's maker, in chats without actions
(`docs/CONTEXT-AND-THINKING.md`) < the user's default for all chats < the chat. In a writing
chat its creativity is the chat's temperature: it wins over the user's default and loses to a
temperature set in the chat's answer style. Existing writing chats write as before. The screen
names the value in use and its source. A preset at the chat level leaves what it does not name to
the level below.

| | llama.cpp (llama.rn) | BigMoE | GenieX llama.cpp | GenieX NPU |
|---|---|---|---|---|
| Temperature, top-p, top-k | yes | yes | yes | yes |
| Min-p | yes | yes | yes | **no** |
| Repetition penalty | yes | yes | yes | yes, the runtime's own way |
| Its look-back length | yes | yes | **no** | **no** |
| Seed | yes | yes | yes | handed over; the effect is not known |
| Longest answer | yes | yes | yes | yes |

A value an engine does not take is shown as "Not available with this engine", kept, not sent and
not reported as sent. No range contains 0, because GenieX reads a 0 as "not set".

All values are arguments of one generation. A change applies from the next answer, loads nothing
again and leaves the prompt already read in place.

## Actions keep their own values

A chat answer and an action come out of the same generation, so LODNARB knows only afterwards that
it was an action. When the user has set values and the first pass is an action (complete or broken),
it is dropped before anything is read out of it, and the same question is asked again with
LODNARB's own values. Only the second answer counts. Without values of the user nothing changes.

The cost is a second pass. On GenieX the whole conversation is read again for it, on the other
engines the read prompt is reused. The screen says that it can take longer.

The limit: with extreme values the model may write prose where it should have proposed an action.
Alarms, timers and reminders that LODNARB recognises itself are not affected, because no model is
asked.

The assistant surface, the answer after a lookup tool, the correction of a broken action, memories
and the router never see the user's values (`chat-sampling-scope.test.ts`). A ChatGPT-plan chat
takes no sampling values, so its title dialog does not offer them.

## Storage

`config`: `chat_sampling` (defaults), `chat_sampling_presets` (own styles, at most 20).
`conversations.sampling` (migration 23): JSON or NULL, with the row rules of the other choices of a
conversation. Unusable stored values are left out one by one.

Diagnostics, the details of an answer and bug reports show the values that were sent. No engine
reports back what it applied.
