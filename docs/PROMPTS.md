# What the model is told, and how the user changes it

Code: `apps/mobile/lib/orchestrator/prompt-edits.ts` (rules), `prompt-builder.ts` and
`writing-prompt.ts` (default texts), `lib/store/prompt-store.ts` (storage), `app/prompt.tsx` (screen).

## Kinds of writing

A writing chat has a kind, and the model reads only the instruction of that kind:

| Kind | Parts | About tokens |
|---|---|---|
| Story | who, what to write, consistency | 82 |
| Roleplay | who, what to write, characters, consistency | 85 |
| Lyrics | who, what to write, parts of a song | 54 |
| Music planning | who, what to write, tempo, key and so on | 50 |
| Free | none | 0 |
| Older writing chats | all together, as before | 147 |

The token figures are the length divided by four, as on the screen; no engine counted them. A chat
from before there were kinds keeps the old instruction until the user picks a kind. With "Free" no system message
is sent at all, unless the user adds a part. No action runs in any kind.

## Changing the text

The screen opens from Settings ("What the model is told"), from a chat's title, and from the writing
mode. It lists every part with its text and size. A part can be changed, switched off and restored, and
own parts can be added. They are sent in this order: the default parts, the own parts as they were
added, then memories and files. In a chat it shows the text for the actions that this chat uses.

- **Which version applies:** the chat's own, otherwise the version for all chats, otherwise the default.
  A chat's own version replaces the one for all chats as a whole. The assistant that opens over other
  apps uses the version for all chats. The lock screen always uses the default, because a version may
  hold private words.
- **Saved versions** have a name and belong to one kind. Choosing one copies it.
- **Parts with actions** (format, rules, list, end) are changed only after a warning. A changed part is
  sent as it stands whenever a chat uses actions; only the default is shortened to the actions needed.
- **Actions stay safe.** The checks and the questions before an action do not read the prompt. A bad
  text can make the model propose nothing or something wrong, and that passes the same checks as before.
- **Memories and files** can be left out here, and are edited on their own screens.
- **A wording belongs to its language.** After a change of language the default of the other one applies.
- An engine that keeps the conversation reads everything again after a change (`promptChangedFor`).

## After an update of the app

The defaults are in the source. An edit stores the user's text and the default that it replaced. When
the default is a different one after an update, the screen shows the new text at that part and asks:
"Use the new text" or "Keep mine". Until then the user's wording stays in use. Unchanged parts follow the
new default by themselves.

## Where it is kept

- For all chats: config `prompt_edits`. Saved versions: config `prompt_presets`.
- One chat: column `conversations.prompt` (migration 24), deleted with the chat.
- The kind: in `conversations.writing_mode`.

It stays on the phone. Diagnostics shows only sizes. A bug report says whether there is a version for
all chats, and contains the text only when the user switches on "Your own instructions to the model".
