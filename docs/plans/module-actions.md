# Modules of every kind: pages, actions and switches

**Goal:** a new module arrives without a new app. **State:** built on a branch of its own (not in `trip-build` on 2 January 2027).

## What was missing
The manifest accepts text, image, audio, video, embedding and custom, but only image modules have a page, and
`selectActiveImageModule` (`lib/engine-modules/registry.ts`) takes the first image module it finds.

## Decided (owner)
- Every module can be switched off without removing it.
- The user decides what a module offers to the chat model and to the app. The module only suggests.
- Installing or updating a module never switches anything on for the chat model.

## As built
1. Several image modules side by side: a default, and another one for a single picture. Waiting work keeps its module.
2. The manifest has an optional list `actions`; older apps ignore it. An action has an id, a name, a description, inputs
   (`string`, `multiline`, `integer`, `number`, `boolean`, `option`, with limits and defaults), the kind of result (`image`, `text`,
   `audio`, `file`), whether it needs the NPU alone, and suggested uses (`page`, `chat`).
   The kind of result comes from the manifest, never from the module's answer, and the type of the file is checked against it.
3. A module with a layout gets its page. Without one, or with one that cannot be read, the app makes a plain page from the inputs.
   A layout runs no code and brings no colours; its buttons can only do things from a fixed list.
4. Switch per module. Off: no page, no work, nothing for the model; files, models, settings and results stay.
5. Switches per action: shown in the app, offered to the chat model (off until the user says yes), ask each time or always allow.
   If an update adds an action or changes what one takes or returns, the app asks again.
6. One function decides what is shown or chosen anywhere, and it knows the switches.
7. Proof in the tests: a small module of kind `custom` with two actions, installed, used, updated and removed without a change to the app.

## Left
Merge it, try it on a phone, describe `actions` in [../BUILD_A_MODULE.md](../BUILD_A_MODULE.md). The switch for the chat model says that it is not
in use yet; [model-tools.md](model-tools.md) connects it. Modules made for interface version 2.1 must keep working.
