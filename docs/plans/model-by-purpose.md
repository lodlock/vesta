# A model for each purpose

**Goal (owner):** the user gives each purpose a model: general chat, code, role play and so on. One model for everything is a normal choice.
Part of [request-flow.md](request-flow.md). Nothing of it is built.

## Decided
- In a **new** chat the choice by purpose applies at once.
- In an **existing** chat the app asks before anything is loaded: switch, continue with the current model, or continue and do not ask again
  in this chat. The last answer is kept with the chat and can be undone in the chat's model menu.
- A model set by hand for a chat wins.
- Changing models costs time and the prepared context. So the app stays with the loaded model unless the purpose clearly changes, and the chat
  shows which model answers and why.
- No online model by itself, also not when the local one fails.

## To start
Read `docs/model-execution-planner.md` first. Selected, chosen for a chat, fallback and loaded are four different facts; the purpose is a fifth and
must not overwrite any of them. Begin with purposes that the user sets by hand and no automatic recognition; that is already useful. Recognition by
rules or the router comes second, with a test for each language.
A model that was removed leaves its purpose empty, with a plain message. It is not replaced by a similar one.
