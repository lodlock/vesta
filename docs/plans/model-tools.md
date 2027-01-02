# The chat model uses songs, pictures and modules as tools

**Needs first:** [module-actions.md](module-actions.md), the shared queue and the results in the chat.

## What exists
`lib/tools/tool-registry.ts` is a fixed list with parameters, `confirmRequired` and tools that return data to the model. Taking
the chat model off the NPU and bringing it back works for songs and pictures, also after a crash.

## Decided (owner)
- The whole list of tools is the user's: one page for built-in tools, those of modules and later other sources. Per tool: on or off, ask or
  always allow, where it comes from, how much context it takes. Defaults can be restored.
- Tools of a module are off until the user switches them on.
- Everything starts offline. Going online is always the user's choice.

## One call
1. The model finishes its call. The app checks the arguments against the description. What does not fit goes back as an error, and
   nothing starts.
2. Confirmation by the existing rules (`lib/guards/`, `lib/scheduling/authority.ts`). Long work asks by default and shows the text and a rough time.
3. The turn is stored as waiting for a job id **before** the model leaves the NPU. The job goes into the shared queue.
4. Small tools that need no model and little memory run without suspending.
5. The result appears in the chat as soon as it exists, before the model is back.
6. The model gets a short structured result: ok, kind, id, title, length or size; or failed, a code and a plain reason. Never a path or
   the file. It is told that it has not seen or heard the result.
7. It may answer or make another call. A limit per turn stops loops. A failure is not repeated by itself.

If the app or engine ends, the stored turn finds its job by the id, or says plainly that the work was not finished. Cancel stops the job
and the turn. If other work waits, the chat is not blocked.

## Safety
Names carry the module's id, so no module can replace a built-in tool. Descriptions and results of modules are foreign text: limited in length, shown
to the user when switched on, never instructions. If the chat uses an online model, say before the first call that the result line
goes there. Files never leave by themselves.

## Order
Picture and song with local models first. Then modules. Later, each optional and allowed one by one: other servers of the MCP kind, online
services, single tasks of an automation app on the phone. So an entry must already allow a source that is neither built in nor a module.

Also wanted: a setting that leaves the model off the NPU after a result until the next message. It saves one reload.
