## Project context
LODNARB is a local-first Android/mobile assistant application. It uses pre-existing, pre-trained model artifacts from sources such as Hugging Face and Qualcomm; this project does not train, distill, reproduce, or create foundation models. This task is ordinary application engineering around model execution, routing, device backends, fallback behavior, tools, persistence, diagnostics, and UI.

Working from the repository alone, without the maintainer's PC? Read
`docs/REMOTE-DEVELOPMENT.md` first: it has the rules on privacy and commit messages.

## Agent handoff protocol

`.local/AGENT_HANDOFF.md` is the authoritative transient handoff document for
continuing work across sessions or coding agents. It lives in the Git-ignored `.local/`
folder of each checkout and is **never committed**: the repository is public, and a handoff
collects local paths and machine notes (history clean-up, 2026-12-24).

### Starting a session

If `.local/AGENT_HANDOFF.md` exists:

1. Read it before beginning substantial work.
2. Treat it as a description of current project state, not as a substitute
   for verifying the repository.
3. Inspect the files, commits, tests, and artifacts referenced by it as
   necessary for the current task.

## Agent handoff maintenance

`.local/AGENT_HANDOFF.md` is a living project-state file.

After any substantial task that changes or establishes project state, update
`.local/AGENT_HANDOFF.md` before finishing, even if the task says "stop after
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

Update the handoff, but never stage or commit it.

`CLAUDE.md` and `AGENT_HANDOFF.md` are not cumulative changelogs. Update or
replace current-state material instead of prepending a new milestone while
retaining every superseded milestone. Durable subsystem details belong in
subsystem docs; completed chronology belongs in git history or an archive.

## Goal-scoped development

`DEVELOPMENT_INDEX.md` is the project development index: goal IDs, related BUGS/ROADMAP
entries, scope and non-goals, dependencies, status, outstanding decisions, acceptance
requirements, the recommended order and proposed branch names. Keep it current when a goal
starts, changes status or finishes. It indexes `docs/BUGS.md`, `docs/ROADMAP.md` and the
subsystem docs; it does not replace them.

- Each development branch must have a clearly defined primary objective, scope, non-goals,
  dependencies and acceptance criteria, taken from its `DEVELOPMENT_INDEX.md` goal (or
  milestone). A branch serves one goal.
- Start new development branches from the current accepted integration baseline (named at the
  top of `DEVELOPMENT_INDEX.md`).
- Create worktrees only when beginning an approved task, exclusively within the project's
  authorized `.worktrees/` directory. Do not create speculative branches or worktrees.
- Unrelated bugs or improvement opportunities discovered during development or testing must be
  recorded in `docs/BUGS.md` or `docs/ROADMAP.md` rather than automatically implemented.
- Expand the active task's scope only when a finding directly prevents its acceptance or the
  owner explicitly approves the expansion.
- Distinguish confirmed regressions, pre-existing defects, incomplete functionality and new
  feature requests.
- Acceptance testing is proportional to the change: test the changed functionality and the
  regressions it can plausibly cause. Do not require unrelated outstanding features to pass
  before accepting a scoped change.
- Preserve existing branches, worktrees, recovery records and build artifacts unless the owner
  explicitly authorizes their removal.
- Do not archive routine development or physical-acceptance APKs. Verify them in place and
  record lightweight provenance (build, commit, profile, signing, SHA-256, verifier results).
  Archive only actual distributed releases, specific recovery needs or on explicit owner
  request (`docs/RELEASING.md` → "Build artifact retention").
- Use the shared build-number allocator (`docs/build-numbers.md`). Do not run release builds
  concurrently until `docs/BUGS.md` #93 (Windows lock-file `EPERM`) is resolved.
- Where practical, new UI takes colors from the central theme module
  (`apps/mobile/lib/theme.ts`) instead of adding hardcoded colors, so the future theming goal
  (G21) stays small. This is a guideline for new code, not a mandate to migrate existing code
  inside an unrelated goal.
- The Project Filesystem Boundaries below are absolute and are not relaxed by any goal.

## Local commits

- A development agent is authorized to make ordinary local Git commits on its assigned goal
  branch without separate approval for each commit. The exceptions are a task that
  explicitly prohibits commits and a task that is read-only.
- This authorization covers committing only. It does not authorize merging, pushing,
  changing or committing to any other branch, deleting branches or worktrees, history
  rewrites or other destructive operations, or anything outside the Project Filesystem
  Boundaries below. Each of those still needs the owner's explicit approval.
- Commit the `DEVELOPMENT_INDEX.md` update with the work it describes, so that a release
  build starts from a clean tree. The handoff is local and never committed.

### Completion requires a committed, clean working tree (owner rule, 2026-12-06)

- Never return completed work with agent-authored changes left uncommitted. This includes
  Markdown documentation (`DEVELOPMENT_INDEX.md`, `docs/BUGS.md` and
  any other doc the task touched).
- At the start of a task, record the initial `git status`. Pre-existing owner changes are
  not yours: preserve them, and never stage, commit, revert or reformat them.
- Before reporting completion, commit your own completed goal-scoped changes locally on the
  goal branch, then run `git status` again and report the final state. Anything left
  uncommitted must be explained: either it was pre-existing owner work, or it is still
  in progress and named as such.
- If a permission restriction blocks the scoped commit, report the task as **blocked or
  incomplete** and ask for that specific permission to be resolved. Never bypass the
  permission system, and never describe uncommitted work as done.


## Project Filesystem Boundaries

- All project-specific source, worktrees, generated files, logs,
  backups, and build outputs must remain inside the authorized
  project directory.
- Additional Git worktrees are permitted ONLY under
  `<project-root>/.worktrees/`.
- Never create project directories, clones, or worktrees as
  siblings of the project or elsewhere on the filesystem.
- Never relocate project files outside the project root to
  work around build errors, path-length limits, or tooling issues.
  Report the problem instead.
- Never delete, relocate, or overwrite project copies, worktrees,
  or backups without explicit user authorization, even if they
  were created accidentally or previously identified as mistakes.
- Previously given cleanup instructions are not standing
  authorization for further cleanup.
- Existing shared development tooling (Android SDK, JDK, etc.)
  is not considered project-specific source storage.

These boundaries apply to all agents, subagents, and tasks.
If an operation would violate them, stop and explain why.
