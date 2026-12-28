# Context, thinking and prompt

Status: implemented in source (2026-12-28), not yet in an app and not tried on a phone. Paths are
under `apps/mobile`.

## Context size

`lib/context`. Each GGUF model has "automatic" or a size the user chose (`context_size:<model id>` in
`config`), on the model's card with the memory each size takes. The 4,096 that LODNARB wrote into
every row of the registry is no choice: such a model gets "automatic".

Automatic is the largest of 4,096, 8,192 and 16,384 tokens that the model was made for and whose
memory is at most a quarter of what is free after 1,536 MiB for the phone. A model that is loaded
whole also has its own size taken off first; an expert model on BigMoE reads its experts from
storage, so its size is not. GenieX stays at 4,096: the memory of the chat has to fit into the NPU's
own window. A Qualcomm bundle is built for one size and has no choice.

Any other size from 256 tokens on can be typed on the card, also one the model was not made for or the
memory is probably too small for. The card then warns and offers "Use anyway".

A change needs a new load. The card says so and loads the active model again. "Is this session still
right" compares the choice, not the size automatic stood for, because the free memory changes from
turn to turn.

Memory for Qwen3.6 35B-A3B (40 layers: 10 keep the chat, 30 keep one state; f16), calculated:

| Context | Chat | State | Together |
|---|---|---|---|
| 4,096 | 80 MiB | 63 MiB | 143 MiB |
| 16,384 | 320 MiB | 63 MiB | 383 MiB |
| 32,768 | 640 MiB | 63 MiB | 703 MiB |

One phone gave the cache of experts 6,627 MiB at 4,096 tokens and 4,194 MiB at 16,384. The context explains
240 of those 2,433 MiB, so most of the difference must come from what was free at the time or from other
buffers. 8,192 tokens would give back about 160 MiB. Automatic is therefore unchanged; a comparison on a phone needs
both sizes right after a restart of the app.

The engine also keeps up to 8 checkpoints of the state (about 63 MiB each, up to about 500 MiB), at
every context size.

## Thinking

`lib/llm/thinking-budget.ts`. Off, on, or a limit in tokens, for all chats and per chat, stored with
the sampling values. Order: the assistant surface (always off) > the chat > all chats > the model's
switch > the model's default. Without a choice the limit is 2,048 tokens. Any limit can
be typed. "No limit" means none: the thinking may fill the context and leave no answer, and the screen says so.

On BigMoE the thinking ends at the limit (see below). With a limit the answer
always keeps 2,048 tokens, or half of the room where there is less. The thinking is added on top of the longest
answer only after the model has been seen thinking since it was loaded; before that both share it.

llama.rn and GenieX cannot end the thinking early. The screen says so. Off works there where the
model's template knows the switch.

### The end at the limit

The engine's own limit (`reasoning_budget_tokens`) cuts at an exact token and cannot add a word. So
`BigMoeBackend.answer`:

1. asks the engine for the text its template makes of the chat (`/apply-template`);
2. counts the thinking as it comes. After the limit it waits for the end of the sentence or line, at
   most 48 tokens, then for a space, and cancels;
3. has the answer written on (`/v1/completions`) from the same text, the thoughts so far, one closing
   sentence in the model's voice and the end mark.

The engine's own limit stays, 64 tokens higher. It applies when the cancel comes too late, and it is the
only one for a template that is not written with `<think>`. Thinking that ends by itself is untouched.

After a cancel the engine forgets what it read for that request. A prompt over 1,024 tokens is therefore
read by a request for one token first. This follows from the engine's source and has not been timed
on a phone. The thoughts themselves may have to be read again.

Limits below 2,048 say in the answer style screen that they are little for tasks with many rules.
`lib/llm/answer-check.ts` finds talk to oneself in an answer, four times or more; the chat then says so
and offers "Write only the final version", and after an early end also another try with more thinking.

Measured on a PC (2026-12-28) with Qwen3 4B Thinking 2507, Q4_K_M, temperature 0.6 to 1.0, invented
prompts. Clean: finished, no end mark in the answer, at most one remark to itself. It does not say
that every rule was kept. The thinking never ended by itself before the limit in these runs.

| Prompt | Limit | Before | Sentence end only | Sentence end and closing sentence |
|---|---|---|---|---|
| 16 rules, 12 runs each | 256 | 8 of 12 | 11 of 12 | 12 of 12 |
| | 512 | 9 of 12 | 12 of 12 | 12 of 12 |
| | 2,048 | 8 of 12 | 11 of 12 | 12 of 12 |
| 5 to 7 rules, 15 runs each | 256 | 14 of 15 | 15 of 15 | 15 of 15 |
| | 512 | 15 of 15 | 15 of 15 | 15 of 15 |
| | 2,048 | 15 of 15 | 15 of 15 | 15 of 15 |

This tests the method, not LODNARB's code on BigMoE and not the owner's model. The check in
`answer-check.ts` found all 11 unfinished answers among them, and none of the 229 clean ones.

### Instructions of the user

They are the first message with the role `system`. Chats with own instructions show them under the
title, with "Show what is sent". On a PC the instruction "Answer only with the
word OK." in that place was followed in 15 of 15 answers by Qwen3 4B Thinking, Qwen3 4B and Llama 3.2 3B, and in 10 of 15
by Gemma 3 1B; without it in none. The template of Qwen3.5 keeps the message. Qwen3.6 35B-A3B was not
tested.

## When an answer is cut off

`lib/llm/length-stop.ts` names the cause and offers what helps:

| Cause | Buttons |
|---|---|
| Thinking used all the room | Without thinking; Larger context if the context was full |
| The context is full | Continue, Larger context |
| The answer limit | Continue |

"Without thinking" answers the same message again. "Larger context" names the size and the memory
and asks before it loads the model again.

## Prompt

`lib/orchestrator/prompt-builder.ts`, `prompt-actions.ts`, `memory-selection.ts`. Tokens of the English
prompt, counted with the tokenizer of Qwen3.6 (Italian in brackets):

| Part | Tokens |
|---|---|
| Who the assistant is | 22 |
| How to ask for an action | 117 |
| Rules for actions | 731 |
| List of actions | 701 |
| End | 18 |
| **All actions, no memories** | **1,594** (1,723) |
| 15 sample memories, as before | about 280 |

| Now | Tokens |
|---|---|
| No action asked for | 107 (125) |
| Alarms, reminders, calendar | 1,080 (1,169) |
| Time in the world | 448 (485) |
| Contacts, calls, messages | 442 (474) |
| Navigation | 345 (372) |
| Documents | 360 (390) |
| Writing mode | 132 |

A group of actions is added when a message of the chat first points to it, and stays for the rest of the
chat. So the system prompt depends only on the chat's user messages. It is the same from turn to turn
except when a new group comes, and that turn reads the chat again. An engine that keeps the
conversation is then told to read everything (`promptChangedFor`).

The word lists err on the side of too much. If a request is still missed, the model has no action to
propose, and the prompt tells it not to claim that it did something.

Memories: at most 8 or 900 characters, those on the topic of the first message first, then the
highest ranked. They are chosen once per chat and process.

Earlier thinking is not sent again. An answer that was only thinking is left out.

Diagnostics shows the parts of the last prompt. The total is the engine's; the parts are estimated from
their length. No text is kept.

## Reuse on BigMoE

Models of this family keep a state that cannot be cut back, so the engine can only go on from a
checkpoint. It makes one at the end of the system prompt, so a new chat with the same first part starts
there. Another prompt in between, such as the search for memories, can push the checkpoints out.
That is the probable reason for 0 reused tokens in the fourth measured turn; it is not proven.

## Sampling of the maker

`lib/llm/maker-sampling.ts`, for `qwen35moe` on BigMoE only:

| | LODNARB | Maker, thinking | Maker, not thinking |
|---|---|---|---|
| Temperature | 0.3 | 1.0 | 0.7 |
| Top-p | not set | 0.95 | 0.8 |
| Top-k | not set | 20 | 20 |
| Repetition penalty | 1.1 | 1.0 (off) | 1.0 (off) |

It applies to chats without actions. Actions need strict JSON and keep LODNARB's values. A value of the
user always wins, and a writing chat keeps its temperature. The maker's presence penalty of 1.5 is
left out, because the engine counts penalties over the prompt too.

## Background work

`lib/orchestrator/background-work.ts`. Only memories are made by a model; titles are the first words of
the chat. The search starts 20 seconds after a chat was left or opened, ends when the user types or
sends, and is then tried again without counting as a failure. While a chat is going on it does not run,
because it would push the chat out of the engine. A model over 4 GB does not do it when a smaller chat
model is installed; the messages wait until that one is loaded. The switch is under Settings → Memory.
