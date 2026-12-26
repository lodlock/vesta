# Working without a development PC

For anyone who changes LODNARB from a machine that has only this repository: no
Android tools, no phone, no signing key. GitHub builds the app.

## Start

```bash
cd apps/mobile
npm ci --legacy-peer-deps      # Node 22
npm run typecheck
npm test -- --testTimeout=60000
```

One area: `npx jest lib/scheduling`. Everything in `lib/`, the screens and the
config plugins has tests that run without Android. `npm run lint` already
reported 25 errors on 2026-12-25; do not add any.

These need more and run on GitHub or a phone only: Kotlin and C++ compilation,
Gradle, the finished APK, model output, speed, permissions, notifications,
voice, the lock screen. Say in your report which of these your change touches.

## Where things are

`CLAUDE.md` has the rules that hold everywhere, a map of the folders and which
document to read before changing what. `AGENTS.md` has the working rules.
`docs/BUGS.md` lists known bugs. `docs/ROADMAP.md` and `DEVELOPMENT_INDEX.md`
list planned work.

Some documents mention things that exist only on the maintainer's PC and are missing
here on purpose: the `.local/` folder with the handoff file, `.worktrees/`, the
shared build-number ledger, models, older APKs, and phone logs. Do not
recreate them. If a task needs one, ask for the facts.

## Rules for a change

1. Work on your own branch, whatever its name. One bug or feature per commit, with
   a test that fails without the fix.
2. The repository is public. No names, email addresses, device details, chat
   text, diagnostic reports, screenshots, local paths or keys in files, commit
   messages, branch names, issues or pull requests.
3. Commit messages say what changed and why, and nothing about the tool that
   wrote them: no co-author or "generated with" lines, no session links.
4. A change of stored data needs a new numbered migration
   (`lib/storage/database.ts`) that only adds. The previous app must still work
   with the data afterwards, because going back means running older code on it.
   Say clearly that the data version changed.
5. A change to `.github/`, `scripts/`, `plugins/` or the dependencies runs next to the
   signing key. Make it only when the task needs it, and point it out.

## Getting an app

Every push runs type check and tests (*Actions → Public APK*). An app is built only:

- when the message of the **last** commit of the push contains `[apk]`; or
- by hand: *Actions → Public APK → Run workflow*.

To build without another change:
`git commit --allow-empty -m "build: test app [apk]"`.

The maintainer must then approve the signature on the run's page. The app
appears under *Releases* as `apk-<number>`. Its notes give the commit, the size and the
data version. If only the publishing step failed, the app is in the run's
*Artifacts*, inside a zip. Artifacts are kept for 60 days, releases until deleted.

If a run fails, read its log first. `PUBLIC GATE: REFUSED` means a file from
Qualcomm or its SDK got into the app: remove it, never relax the gate.

## Going back to an earlier app

Android does not install a lower number over a higher one. So build the earlier
app again: *Run workflow*, and in the list of branches choose *Tags*, then
`apk-<number>`. It is the old code with a new, higher number. It replaces the bad app and
keeps chats, settings and models.

The exception is the data version in the release notes. If the bad app had a
higher one than the earlier app, the stored data was already changed, and the
earlier code has to be checked against it first.

## Bug reports

Reports written in the app's *Bug reports* screen are pasted into the conversation
in which the bug is worked on. They belong only there: never commit one, and never
copy it, whole or in part, into a test, an issue, a pull request or a commit message.
Write tests with invented words that show the same fault.

## How long it takes

Not yet measured on GitHub; replace these with real times after the first runs.

| Step | Expectation |
|---|---|
| Type check and tests | 5 to 15 minutes |
| App, after approval | 30 to 60 minutes; it has no cache and needs none |
| Bestagon engine, when switched on and not cached | about 90 minutes: Bestagon's own build of the same compiler took 82 and 92 |
| Bestagon engine from the cache | a few minutes |

The app is about 52 MB (measured on a PC build, without the engine).
