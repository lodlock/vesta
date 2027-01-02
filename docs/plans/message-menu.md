# Regenerate, edit, branch and go back

**Done:** copy, select text, copy code, the icons under a message and the menu (`components/ChatBubble.tsx`).

## Wanted
- Answers: "Regenerate", also with another model. Own messages: "Edit and send again". Both: "Branch from here" and "Go back to this point".
- While an answer is running the entries are there, but off.

## Decided
1. Nothing is ever lost. An earlier answer, or the messages after the point, stay as an earlier version that can be opened again
   (arrows 1/2, 2/2, or a chat of its own). Deleting stays a separate step that asks.
2. One truth for what is shown: `parent_id` on a message and `active_leaf_id` on a chat. Versions of a message are those with the same
   `parent_id`. No second marker beside it.
3. Old messages have no parent. An old chat gets its parents once, in one transaction, when the user first regenerates, edits
   or goes back. A chat that never does stays untouched.
4. The migration only adds. An older app shows all versions one after the other; that is accepted.
5. Every reader of a chat follows the shown course, through one function: prompt, summary, title, search, count, export, bug report, memories.
   List the readers before starting.
6. "Branch from here" copies rows under new ids and keeps the original id with them, or memories lose their source.
7. What a tool has done (a calendar entry, a sent message, a song) is not undone by going back. Regenerating asks before a tool runs again.
8. The prepared context of the model must match what is shown: keep the common beginning, drop the rest. Memories and summaries from
   a dropped part must not act as if it were still there.

## Tests that matter
An old chat before and after its first "regenerate", on a real database; the previous app's queries on the new data; a tool call in a
dropped part; the prompt after going back.
