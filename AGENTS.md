## Project context
Vesta is a local-first Android/mobile assistant application. It uses pre-existing, pre-trained model artifacts from sources such as Hugging Face and Qualcomm; this project does not train, distill, reproduce, or create foundation models. This task is ordinary application engineering around model execution, routing, device backends, fallback behavior, tools, persistence, diagnostics, and UI.

## Agent handoff protocol

`AGENT_HANDOFF.md` is the authoritative transient handoff document for
continuing work across sessions or coding agents.

### Starting a session

If `AGENT_HANDOFF.md` exists:

1. Read it before beginning substantial work.
2. Treat it as a description of current project state, not as a substitute
   for verifying the repository.
3. Inspect the files, commits, tests, and artifacts referenced by it as
   necessary for the current task.

## Agent handoff maintenance

`AGENT_HANDOFF.md` is a living project-state file.

After any substantial task that changes or establishes project state, update
`AGENT_HANDOFF.md` before finishing, even if the task says "stop after
reporting" or otherwise limits follow-up work.

Updating `AGENT_HANDOFF.md` is considered part of completing the task, not an
unrequested additional change.

Examples that require an update:
- a commit is created
- an evaluation or benchmark completes
- a model/checkpoint/artifact is selected
- a compatibility or interface decision is established
- a deployment blocker is added or resolved
- a substantial implementation lands
- test counts or important provenance change
- the recommended next step changes

Do not update it for trivial exploration that establishes no new durable
project state.

Unless explicitly told otherwise, update the handoff but do not commit it
separately; include it with the logical commit for the work it describes.

`CLAUDE.md` and `AGENT_HANDOFF.md` are not cumulative changelogs. Update or
replace current-state material instead of prepending a new milestone while
retaining every superseded milestone. Durable subsystem details belong in
subsystem docs; completed chronology belongs in git history or an archive.
