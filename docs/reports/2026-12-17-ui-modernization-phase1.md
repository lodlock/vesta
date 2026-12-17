# UI modernization: Phase 1 report

**Status:** SOURCE CHECKPOINT authorized by the owner (2026-12-17). **Not final Phase 1 acceptance:**
Physical Android validation is outstanding. The Metro export passed (§4). Phase 2 and Phase 3 have not started.

**Worktree:** `.worktrees/ui`, branch `ui-modernization`, on `e6d8250`. Nothing is
pushed or built. Paths are relative to `apps/mobile/` unless they start with `docs/`.

## 1. Result

- The app has a bottom bar with two layouts over the same screens. Assistant-first is the factory
  default: Assistant, Create, Library, Settings. Workspace-first: Home, Assistant, Workspace,
  Manage.
- A **Start screen** card at the top of Settings switches layout. The choice is saved.
- Widget, voice, lock-screen continuation and assistant Open chat always land on the chat, in both
  layouts. `/` is still the chat and every old URL still opens.
- Automated checks pass. **Nothing has been run on an Android device**, and no Android build or
  bundle was made.

![Assistant-first](img/2026-12-17-phase1-assistant-first.png)
![Workspace-first](img/2026-12-17-phase1-workspace-first.png)

These images are a browser drawing of the app's real component tree with sample data. Spacing,
fonts and glyphs on a phone will differ. The Settings panels show only the new card, and the thread
model bar is left out. I have no "before" images.

## 2. Decisions made

| Topic | Decision | Reason |
|---|---|---|
| Preference | One `config` key, `ui_navigation_v1` = `{"layout":"assistant"}` or `"workspace"` | No migration. Absent, damaged or unknown values mean assistant-first |
| Failed save | The layout does not change and an alert appears | A failed save must not look successful |
| Start screen | Chosen before the navigator draws (`components/shell/StartGate.tsx`) | Chat is neither mounted nor left in Back history on the way to Home |
| Launched by any URL | The URL wins over the saved layout | Includes a bare `lodnarb:///` |
| Back | From a tab, returns to the layout's start screen, then leaves the app | So in workspace-first, Back from a widget-opened chat goes to Home |
| Widget links | Read once at the root, held for the chat, delivered once, prefilled and never sent | The chat may not be mounted when the link arrives |
| Bottom bar | Hidden while the keyboard is open | Keeps the existing keyboard arithmetic correct |
| Settings tab | Unsaved drafts survive a pushed screen and are dropped when changing tab | Matches the old behavior of leaving Settings |
| Hidden tabs | Stay attached | Fallback and stall dialogs belong to the chat and must still be able to appear |
| Status on Home | Derived from the thread's routing, the loaded model and MCP settings | No fixed "Local" badge. MCP is described as "enabled in settings", not as running |
| Model loading | Unchanged in both layouts (D6) | |
| Optional modules | Create, Workspace and Discover say there are none | No placeholder generators |

**Two bugs the new tests found in this work, both fixed:** the chat mounted briefly on the way to
Home, and Settings kept unsaved edits after a tab change.

**Theme (D5).** New components use semantic tokens (`lib/theme/`) with the approved light palette;
`lib/theme.ts` is now an alias over them, so existing screens take the approved colors too. Not done
(rest of G21): dark preset, runtime switching, native widget and Quick Chat colors, the splash, and
remaining inline colors.

**Muted text (corrected after review).** `text.muted` is now `#586970` instead of `#7A8B91`: 4.99:1 on
the page background (was 3.09:1), 5.72:1 on cards, 4.56:1 on muted surfaces. It stays lighter than
secondary text, and tests hold each of these. One token changed, so every screen follows. Not
changed: input **placeholder** text (`#A7B4B8`) is 1.86:1 on the page background. It is a separate
token, recorded under G21 in `docs/ROADMAP.md` with a 4.5:1 target.

## 3. Bugs

- **#133 (blank thread on return): not reproduced, not closed.** I found no path that shows an
  empty thread when its stored messages were read. One ordering defect was visible and is fixed: a
  slow read finishing after a later selection could put the wrong thread on screen. It is **not
  proven** to be the cause of #133. Remaining candidates are in `docs/BUGS.md`. Only the device
  check in §7 can settle it, so the prompt's "before acceptance" condition is met for triage only.
- **#134 (truncated model bar):** unchanged, still its own item.
- **#135, #136:** new records for the `apiGrounding` default and parallel Jest instability. Neither
  was investigated further.

## 4. Automated checks

| Check | Phase 0 baseline | Now |
|---|---|---|
| `npx tsc --noEmit` | clean | clean |
| `npm run lint` | 25 errors, 16 warnings | 25 errors, 16 warnings |
| `npx jest --maxWorkers=4` | 374 suites, 7,144 tests | **376 suites, 7,222 tests, all passed** |

- `shell-launch.test.tsx` (40 tests) runs the app's real layouts on the real Expo Router, with
  stand-ins for the chat, Settings content and pushed screens. It covers both layouts, the four
  launch paths (cold and warm where both apply), prefill, keyboard, Back, recreation and old URLs.
  Library and Discover are opened from both layouts.
- `shell-rules.test.ts` covers the preference, launch rules, EN/IT names and palette contrast.
- I temporarily removed the launch-priority and thread-ordering fixes: exactly 6 related tests
  failed. The fixes were then restored.
- Three existing suites checked code by its old file location. They now check the new location; the
  widget suite also asserts there is only one link reader.
- **Metro export passed** (owner-authorized, 2026-12-17, at `c7739b0`), exit code 0, no warnings or
  errors. From `apps/mobile`:

  ```powershell
  npx expo export --platform android --output-dir dist-check
  ```

  1,601 modules and 30 assets in one 7.5 MB Hermes bundle. All 16 screens, the shell layout and the link hook are in
  it, and the new test files are not. Output stays in `apps/mobile/dist-check/` (8.6 MB, kept out of
  Git). Caches went to `node_modules/.export-tmp/`.

  No Gradle run, APK or build number: the shared counter and ledger are unchanged. Reading the app
  config did create this checkout's ignored `version.properties` at the seed value 1205, which is
  the allocator's normal first-use behavior. This proves bundling only, not behavior on a device.

## 5. Known limitations

- The bar icons are text glyphs (⌂ ✦ + ≡ ⚙), because no icon library is installed. Some Android
  fonts may draw them differently or as emoji. Theme-aware icons are recorded in `docs/ROADMAP.md`;
  no dependency was added.
- Chat keeps its own history and settings buttons, so there are two ways to reach Settings.
- `lodnarb://` links to a pushed screen open it without first choosing the saved layout.
- The chat screen remains mounted while another tab is in front. Memory and battery cost were not
  measured.
- Settings content is otherwise unchanged; reorganizing it is Phase 2.

## 6. `lodnarb.json`: review and recommendations

The direction fits the app. The closest existing pattern is `lib/frontier/`: shipped typed records,
a validated user overlay, and one resolver that everything asks. Reuse that shape.

### Conflicts with the current code

| Example | Conflict | Recommendation |
|---|---|---|
| `backend_preference` options `cpu, gpu, htp, hybrid` | The app's type is `cpu, gpu, npu, hybrid`, and compute choice applies only to GenieX models | Do not let a module declare backends. The host offers the choices the selected provider and model support |
| `music.separate`, `music.voice_conversion` | The experimental capability branch has `music.generate`, `image.generate`, `image.edit`, `code.author` and `dev.*` | The host owns core tasks. A module may refer to them and may add namespaced extension tasks, but cannot redefine a core one |
| Model `capabilities` | `models.role` holds one of `primary`, `router`, `embedding` | Keep roles and tasks separate. Task assignment needs its own table (Phase 4) |
| `exampleOnly: true` inside the manifest | A file cannot vouch for its own status | Whether a module is a fixture, built in or trusted comes from where the host loaded it |
| Plain-text labels | English and Italian are both required | Labels are keys into a per-language table, with a required default language |
| `org.lodnarb.music` | The app's namespace is `com.postcog.lodnarb` | Undecided by the owner, and it need not match the application ID. Settle it before anything is stored under it |

### Improvements

1. **Separate three version facts:** `schemaVersion`, the module's `version`, and a `host` range
   (minimum and maximum app version and required features). Refuse an unknown major schema. Ignore
   and report unknown optional fields. An unknown *required* component disables that page, not the
   module.
2. **Define a task's inputs once.** Both `music.generate` providers should receive the same typed
   inputs. Pages then list which inputs to show, and a provider adds extra controls under its own
   namespace. In the example, the fields belong to the page, so a second page or the router could
   not reuse them.
3. **Declare outputs too.** The gallery, sharing and "use as input" need types such as
   `audio/wav`. The example has none.
4. **State provider–model links once.** The example repeats capabilities on both sides, which can
   disagree. Let a model list compatible providers and derive the rest.
5. **Keep `null` meaning unknown.** The example does this well. Add per-file entries (path, size,
   hash), because most of these models are several files. Official curated downloads require a
   pinned revision and verified hash. User-supplied sources are allowed without them, with the
   missing provenance shown.
6. **Request permissions explicitly** (microphone, files, network hosts, background work). A
   request is shown to the user and grants nothing.
7. **Replace `transport: null` with a stated readiness.** Null cannot distinguish "unknown" from
   "nothing can run this". The host should derive readiness and never store it as one string.
8. **Conditional visibility as data only:** `equals`, `in`, `all`, `any`, `not`, with a fixed depth
   limit. No expressions and no strings to evaluate.
9. **Set limits:** file size, page and field counts, text length and nesting. Reject duplicate IDs
   and any path that leaves the module's folder.
10. **Routing policy belongs to the user's settings, not the manifest.** Store the three values
    `automatic`, `explicit_request` and `manual_only`. A new module starts without automatic
    access (D3, D4).

### Owner decisions on this review (2026-12-17)

The recommendations were accepted as the direction for Phase 3, with two additions. The full record
is `docs/ROADMAP.md` → "Optional modules".

- **Extension tasks.** Modules may define namespaced tasks with typed inputs and outputs, so new
  kinds of capability do not require rebuilding LODNARB. They start without router access.
- **Maximum customization.** Users may import unverified modules from any source, and edit, export,
  fork and reimport manifests. Official catalogs are not an allowlist. Provenance problems warn;
  only technical incompatibility blocks.

The owner's later recommendations on forks and permission review are in the same roadmap section.

### What a manifest does not solve

A JSON file can describe Music Studio, but it cannot make YuE2 run. Each provider still needs
native code in the app, a companion app, or a service the user approves. Discover should always say
which is missing.

## 7. Physical Android checklist (all outstanding)

Run on an owner-authorized build, in **both** layouts unless noted.

1. Fresh install opens the chat. Choose Workspace first, force-stop and reopen: Home opens with no
   flash of chat.
2. Upgrade over a build with existing data: assistant-first, with all settings, models and threads
   kept.
3. Widget text and voice, with the app closed, in the background on another tab, and on a pushed
   screen. Chat opens, text appears once, nothing is sent.
4. Assistant Open chat, by tap and by voice. The right conversation opens.
5. Lock-screen continuation, cold and warm.
6. Back by gesture and by button from every tab, from pushed screens, and from a widget-opened chat.
7. Keyboard open and close in chat: no gap, jump or hidden input, with gesture and three-button
   navigation.
8. "Don't keep activities" on, then leave and return.
9. **#133:** alternate GenieX GPU and CPU threads at least 20 times, including while a reply is
   generating. The messages must always appear, with the latest answer.
10. Start a generation, switch tab, and trigger a fallback or stall prompt: it must be visible and
    usable.
11. Bar glyphs, largest font size, TalkBack names and selected state, Italian.
12. Status lines on Home with a local thread, a ChatGPT-plan thread, MCP off, MCP on, and LAN on.
13. Alarms, timers and model loading as before, plus the outstanding G22-M2 checks.

## 8. Rollback

Phase 1 is one local commit on top of `e6d8250`, on `ui-modernization` only. Reverting that commit
undoes it, including the documents.

Data is safe either way. The only new stored value is `ui_navigation_v1`, which older builds
ignore. There is no migration, dependency, native or router change.

## 9. Files

**New:** `app/(shell)/` (`_layout`, `home`, `create`, `library`, `settings`), `app/discover.tsx`,
`components/shell/` (`StartGate`, `ShellTabBar`, `ShellList`, `DestinationRow`),
`components/settings/StartScreenCard.tsx`, `lib/navigation/` (`destinations`, `shell-store`,
`launch`, `connectivity`, `strings`), `lib/theme/` (`tokens`, `presets`), and two test suites.

**Moved:** `app/index.tsx` → `app/(shell)/index.tsx`; `app/settings.tsx` →
`components/settings/SettingsScreen.tsx` (only the new card and import paths differ).

**Changed behavior:** `app/_layout.tsx`, `app/history.tsx`, `components/ChatInput.tsx`,
`components/ChatBubble.tsx` (1 dp border), `lib/theme.ts`, `lib/store/chat-store.ts` (newest
selection wins).

**Comments or paths only:** `app/+native-intent.tsx`, `components/StallRecoveryDialog.tsx`,
`components/StartupSplash.tsx`, `lib/llm/fallback-inject-command.ts`,
`lib/lockscreen/continuation.ts`, `lib/navigation/widget-link.ts`, `lib/store/model-store.ts`, and
existing tests that follow the moved files.

**Documents:** this report and its two images, the Phase 0 audit, `docs/BUGS.md`, `docs/ROADMAP.md`,
`docs/theme-architecture.md`, `DEVELOPMENT_INDEX.md` and `AGENT_HANDOFF.md`.

The temporary image generator was removed and is not in the commit. Its output and two logs remain
only in the ignored `node_modules` folder.

## 10. Proposed Phase 3 plan (not started)

Phase 2 (settings) still comes first, because generated settings need its shared preference layer.

1. **Agree on the contract.** Settle the namespace, the core task list, extension-task rules, and
   fork identity.
   Write it as `docs/module-manifest.md`.
2. **Types and validator** in `lib/modules/`: pure code, with limits and version rules. Tests cover
   malformed, oversized, duplicate, too-new and unknown-component manifests, and extension tasks that
   try to redefine a core task.
3. **Registry** merging built-in and user-imported manifests with host state, recording where each
   came from. Provenance warnings and incompatibility are separate results. The shell already has the connection
   point: `workspaceDestinations()` in `lib/navigation/destinations.ts` returns an empty list today.
4. **State migration** holding activation and enablement as separate facts. Migration 22 was free
   at the Phase 0 audit; recheck all branches before using it.
5. **Generated pages:** module page, settings page and model page from one definition, using a small
   allowlist of field types and one route family such as `/module/[id]/[page]`.
6. **Prove it with two test-only fixtures:** a one-page utility and a multi-page music module. They
   must appear with no shell edits, survive disable and removal without losing outputs, and be
   absent from the shipped bundle. One fixture also covers export, edit and reimport.

**Excluded:** running any provider, downloads from a manifest, automatic routing, and any change to
`MVP_TOOLS` or router artifacts. Whether to bring in the experimental capability offers and
coordinator should be decided at step 1, so their task and readiness types are reused and not
duplicated.
