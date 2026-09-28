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

### Ending or transferring a session

When asked to prepare a handoff, or before intentionally transferring work
to another agent:

1. Update `AGENT_HANDOFF.md`.
2. Keep it concise and factual.
3. Record:
   - current objective
   - branch and relevant commit
   - work completed
   - decisions made and their rationale
   - important invariants/constraints
   - files changed or particularly relevant
   - tests run and their results
   - known failures or unresolved questions
   - exact next recommended steps
4. Remove stale information rather than accumulating history.
5. Do not use the handoff as a changelog. Git is the historical record.
