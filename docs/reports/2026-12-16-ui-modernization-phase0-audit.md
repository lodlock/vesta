# UI modernization: Phase 0 audit and implementation plan

**Status:** FOR OWNER REVIEW (2026-12-16). Phase 0 only. No source, dependency or configuration
file was changed, and nothing was committed. Phase 1 waits for approval.

**Worktree:** `.worktrees/ui`, branch `ui-modernization`, created from `geniex-gguf-lane` at
`765af85`. Paths below are relative to `apps/mobile/` unless they start with `docs/`.

**Labels:** *Implemented* = in this tree. *Experimental* = code on another branch, not connected
to the app. *Planned* = does not exist.

## 1. Findings that shape the plan

1. **The app is React Native 0.88 + Expo Router (SDK 58), not Kotlin/Compose.** "Existing native
   UI framework" therefore means React Native components and Expo Router. Kotlin owns only the
   bridges, the widget, Quick Chat and the assistant entry points.
2. **No module system exists.** There is no install/enable state, no module manifest and no
   creative workspace. Music, image and developer workers exist only as isolated native trials on
   the `integration/geode-*` branches. None of them adds an app screen or an app-facing provider.
3. **Executable modules cannot be downloaded today.** Expo Router routes are files compiled into
   the bundle, and native engines are compiled into the APK. "Install" can honestly mean *activate
   something already in this build*, *download its models*, or later *connect a companion app*.
   The UI must say which one it is.
4. **Four paths assume that chat is the first screen.** Workspace-first breaks them unless they
   are fixed in Phase 1 (§2.2).
5. **The router cannot route a song or an image.** It proposes Android tools from a fixed list
   whose digest is part of the router model contract. Adding `generate_song` to that list would
   invalidate existing router artifacts (§5.3).
6. **Settings have one store but no shared live state.** Screens read on mount into local state.
   Two entry points to one setting can disagree until this is fixed (§3.3).

## 2. Navigation

### 2.1 Current implementation

`app/_layout.tsx` (`RootLayout`) renders one `Stack` with 12 flat routes. There are no tabs, no
drawer, no navigation-state restoration and no launch preference. Expo Router 58 already ships
`Tabs` and `Drawer` layouts, so a tab shell needs no new dependency. No icon library is installed;
headers use text glyphs.

| Current route | File (lines) | Reached from | Proposed home |
|---|---|---|---|
| `/` chat | `app/index.tsx` (555) | launch, widget, Open chat | **Assistant** (keeps `/`) |
| `/history` | `history.tsx` (248) | chat header | Library → Conversations, and chat header |
| `/settings` | `settings.tsx` (1,536) | chat header | Settings hub (Manage in workspace-first) |
| `/models` | `models.tsx` (1,778) | chat banner, Settings, Documents | Settings → Models; module setup links |
| `/documents` | `documents.tsx` (275) | Settings | Library → Knowledge |
| `/memories` | `memories.tsx` (686) | Settings | Library → Knowledge; link from Privacy |
| `/fallback-profile` | `fallback-profile.tsx` (337) | Settings | Models → Advanced |
| `/frontier-providers` | `frontier-providers.tsx` (363) | Settings | Assistant & routing → External providers |
| `/chatgpt-plan` | `chatgpt-plan.tsx` (193) | Frontier, failed plan turn | External providers → Account |
| `/mcp` | `mcp.tsx` (203) | Settings | Actions & integrations |
| `/diagnostics` | `diagnostics.tsx` (2,303) | Settings | Diagnostics |
| `/router-spike` | `router-spike.tsx` (775) | Settings (router builds only) | Diagnostics → Developer |

Every existing URL stays valid. New routes: `/home`, `/create`, `/library`, `/discover`,
`/module/[id]`, `/module/[id]/settings`, and settings category routes under `/settings/…`.

### 2.2 Launch and deep-link paths that assume chat is first

These come from reading the code. Each needs a regression test in Phase 1.

| Path | Assumption | Effect if Home is first | Fix |
|---|---|---|---|
| Assistant **Open chat**: `_layout.tsx` `openChatForAssist` → `lib/assist/open-chat.ts` | The overlay replaces the navigator; once it goes, the navigator starts on chat | The right conversation is selected, but Home is shown | Set an explicit one-time chat target before the shell mounts |
| Lock-screen **continuation**, cold: `openContinuedConversation(false)` | "Starts on the chat" | Home is shown | Same one-time target |
| Continuation, warm: `openRequestedConversation` in `lib/lockscreen/continuation.ts` | `canDismiss()` then `dismissTo("/")` is enough | Nothing is dismissible from another tab, so chat is not shown | Navigate explicitly to `/` |
| **Widget and voice** links: listeners live in `app/index.tsx` | Chat is already mounted when the `url` event arrives | The prefill is lost. MainActivity does not replace its intent, so a later `getInitialURL()` cannot recover it | Move the listener to the root; chat consumes the pending link |

Rule for Phase 1: **`/` stays the chat screen**, and the launch preference applies only to an
ordinary app launch. Assistant, widget and continuation launches always win.

Two more constraints:

- `app/index.tsx` pads manually by `useKeyboardHeight()`. A bottom bar changes that arithmetic, so
  the bar must hide or be subtracted while the keyboard is open.
- `init()` loads the selected model at boot on any ordinary launch. Workspace-first would not
  change that by itself. I recommend leaving it alone in Phase 1 (decision D6).

## 3. Settings and persistence

### 3.1 Storage

All app settings are string rows in the SQLite `config` table (`key`, `value`), through
`getConfig`/`setConfig` in `lib/storage/database.ts`. The schema is at migration **21**. No
`integration/*` or `codex/*` branch changes `lib/storage`, so 22 is free today. Absent keys mean
"default", so new preferences need no migration. Relational state (modules, role assignments,
routing policy) does.

### 3.2 Map of every current setting

No key is renamed and no value is rewritten. "Alias" is therefore *same key, new location* for
every row.

| Setting | Key | Default | Now | Proposed category |
|---|---|---|---|---|
| Language | `language` | `en` | Settings | Voice & accessibility |
| Confirm actions | `confirm_destructive_actions` | on | Privacy & Safety | Privacy & permissions; linked from Actions |
| Reply metadata | `chat_generation_metadata` | `compact` | Generation metadata | Appearance & navigation |
| CPU threads / mlock / KV quant | `perf_settings` (JSON) | 4 / off / off | Performance | Performance & runtime, Advanced |
| Download retry / cap | `download_retry` (JSON) | on / 3 | Downloads | Models → Downloads |
| GenieX compute, global | `geniex_compute_unit` | `hybrid` | Diagnostics | Performance & runtime, Advanced |
| GenieX compute, per model | `geniex_compute_unit:<modelId>` | inherits global | Settings, Models | Models → model detail |
| Global chat model | `models.is_active` | none | Models | Models → Chat role |
| Thinking on/off | `models.thinking_preference` | model default | Models | Models → model detail |
| Fallback profile | `fallback_profile_v1` (JSON) | unset | Fallback screen | Models, Advanced |
| Thread model | `conversations.routing_override` | default routing | chat header | Unchanged |
| Frontier providers | `frontier_*` tables | shipped catalog | Frontier screen | Assistant & routing |
| ChatGPT account | `chatgpt_plan_*`, `chatgpt_plan_active_profile`, Keystore | none | Plan screen | Assistant & routing |
| Router engine | `preferred_router` | `needle3` when unset | Settings (router builds) | Assistant & routing, Advanced |
| Default assistant role | Android role, not stored | system | Digital assistant | Assistant & routing |
| Answer anything | `assist_auto_model` | on | Digital assistant | Assistant & routing |
| Speak answers | `assist_speak` | on | Digital assistant | Voice & accessibility |
| Keep results on screen | `assist_result_dismiss_seconds` | 10 | Digital assistant | Voice & accessibility |
| Keep long answers | `assist_long_answer_dismiss_seconds` | 120 | Digital assistant | Voice & accessibility |
| Answer length limit | `assist_max_output_tokens` | 320 | Digital assistant | Assistant & routing, Advanced |
| Lock-screen policies | `lockscreen_policy_overrides` (JSON) | per capability | Lock screen | Privacy & permissions |
| MCP server / LAN bind | `mcp_enabled`, `mcp_bind_lan` | off / off | MCP | Actions & integrations |
| MCP clients | `mcp_clients` table | none | MCP | Actions & integrations |
| Event log / content opt-in | `diag_event_log_enabled`, `diag_event_log_content_until` | on / off | Diagnostics | Diagnostics; linked from Privacy |
| Knowledge files | `knowledge_files` table | none | Settings | Library → Knowledge |
| Documents, memories | `documents`, `chunks`, `memories` | none | own screens | Library → Knowledge |
| About / version | build provenance | n/a | Settings | Settings footer |

Not user settings, left alone: `backronym_bag`, `backronym_last`, and the legacy rows
`model_path` and `active_model_id`.

New, all absent by default: `ui_navigation_v1` (Phase 1: start screen and layout; absent =
assistant-first, so upgrades keep today's behavior). `theme_settings_v1` is already reserved by
G21 (`docs/theme-architecture.md`) and must not be duplicated.

### 3.3 What must change before contextual settings work

- `SettingsScreen`, `AssistantCard` and `LockScreenCard` copy values into `useState` on mount.
  Only language and reply metadata live in a shared store. Contextual links need one subscribable
  preference layer **over the existing accessors**, not a second store.
- Most writes end in `.catch(() => {})`: a failed save looks successful. The new layer should
  surface failures.
- Performance settings are deliberately a draft with an explicit Save, because saving can reload
  a model. Keep that behavior, not an instant toggle.

## 4. Registries

| Registry | File | State | Role in the redesign |
|---|---|---|---|
| Chat/embedding catalog | `lib/models/catalog.ts` `CATALOG` | Implemented | Recommendations for existing roles |
| NPU catalog and hub | `lib/models/npu-catalog.ts`, `npu-hub.ts` | Implemented | Same |
| Installed models | `lib/models/model-registry.ts`, `models` table | Implemented | Shared assets; reuse as is |
| Model roles | `lib/models/types.ts` `ModelRole` | Implemented: `primary`, `router`, `embedding` only | Needs extension (§6, Phase 4) |
| Execution backends | `lib/llm/backends/registry.ts` | Implemented | Unchanged |
| Tools | `lib/tools/tool-registry.ts` `MVP_TOOLS` | Implemented | Device actions. **Do not add generation tools** |
| Router engines | `lib/router/registry.ts` `ROUTER_BACKENDS` | Implemented | Router engine picker |
| Router artifacts | `lib/router-lifecycle/`, `router_models` table | Partly wired: no install UI (G12-P2) | Shown only as far as it works |
| Frontier providers | `lib/frontier/` (`resolveCatalog`) | Implemented | Best in-repo pattern for shipped records + user overlay |
| Lock capabilities | `lib/lockscreen/policy.ts` | Implemented | Unknown tools default to `require_unlock`; preserve |
| Capability offers | `lib/capabilities/offers.ts` on `integration/geode-capabilities` | **Experimental**: explicitly no dispatch | Readiness input; reuse its task ids (`music.generate`, `image.generate`, `image.edit`, `dev.*`) |
| Resource coordinator | `lib/capabilities/coordinator.ts`, same branch | **Experimental** | Future job queue |
| UI module registry | none | **Planned** | New `lib/modules/` |

A trial merge of `integration/geode-capabilities` into this base conflicts only in
`AGENT_HANDOFF.md` and `app/diagnostics.tsx`. I recommend taking it in at Phase 3, not before.

## 5. Routing and execution enforcement

### 5.1 Current flow

`lib/orchestrator/orchestrator.ts` `runTurn`:

1. `tryDeterministicAnswer`: provider handoff, scheduling, world time. No model needed.
2. `tryRoutedToolCall` → `routeRequest` (`lib/router/route.ts`). It is fail-closed behind the
   session gate. No ordinary chat path prepares a session; only the developer screen does. In
   normal use the turn continues to the chat model.
3. The chat model, then validated dispatch.

### 5.2 Where execution is actually enforced

`dispatchToolCall` in `lib/orchestrator/tool-dispatcher.ts` is the one gate before a device
action: lock policy → schema → temporal grounding → admission → execution. It is reached from:

- the orchestrator's deterministic, router and model lanes;
- the confirm buttons in `chat-store.ts` and `assist-store.ts` (through `executeToolCall`);
- lock-screen turns (`lib/lockscreen/locked-turn.ts`);
- MCP reads (`lib/mcp/mcp-tools.ts`), limited to tools with `returnsData`.

There is **no per-tool or per-capability on/off policy** today. Per-tool policy is G11-M1.

**Pre-existing observation, not fixed:** `executeToolCall` substitutes `apiGrounding` when a
caller passes none, although its comment says an unattributed dispatch is refused. `apiGrounding`
skips the temporal and utterance checks. I did not establish that a user can reach this. It
should be triaged in `docs/BUGS.md` before Phase 5 builds on the same function.

### 5.3 Where module routing belongs

- `MVP_TOOLS` feeds the router's canonical tool surface (`lib/router-lifecycle/tool-surface.ts`)
  and the MCP list. Module intents need their **own** registry and dispatcher.
- A new `dispatchModuleIntent` should be the only way to start a module job. It takes a mandatory
  `origin`: `workspace`, `auto` or `explicit_request`.
- It checks module enabled → routing allowed for that origin → provider present and compatible →
  permission, network and backend policy → confirmation. It re-reads state **at dispatch**, so a
  stale confirmation after a disable is refused.
- Chat, assistant, lock screen, MCP and confirmation all go through it. MCP and lock screen are
  denied by default.
- Deterministic alarms and timers run earlier and are not touched.
- Router engine (Needle / FunctionGemma) and intent target (YuE2 / ACE-Step) stay separate keys.

## 6. Phased plan

Each phase is one reviewed change set. File names for new code are proposals.

### Phase 1: shell and launch preference

- **New:** `lib/navigation/launch-preference.ts`, `lib/navigation/launch-target.ts`,
  `lib/navigation/destinations.ts`, `app/(shell)/_layout.tsx` (Expo Router `Tabs`),
  `app/(shell)/home.tsx`, `create.tsx`, `library.tsx`, `components/shell/*`.
- **Move:** `app/index.tsx` → `app/(shell)/index.tsx`. The group keeps its URL at `/`.
  `widget-link.test.ts` and `brand-artwork.test.ts` read the old path and must follow the move.
- **Change:** `app/_layout.tsx`, `lib/assist/open-chat.ts`, `lib/lockscreen/continuation.ts`; lift
  the widget listener out of chat; a minimal start-screen control in `settings.tsx`.
- **Bars:** assistant-first = Assistant, Create, Library, Settings. Workspace-first = Home,
  Assistant, Workspace, Manage. Same routes underneath.
- **Create and Workspace show no dead generators:** an honest empty state plus Discover.
- **Connectivity badge:** computed, not a fixed "Local". ChatGPT-plan threads and MCP LAN binding
  are not local-only.
- **Tests:** absent or invalid preference, cold launch in both layouts, the four paths in §2.2,
  Android back, recreation, keyboard, EN/IT labels.
- **Rollback:** revert the change set; the unused config key is harmless.

### Phase 2: settings

- Split `settings.tsx` into `app/settings/index.tsx` plus category screens and
  `components/settings/*`. Extract `AssistantCard` and `LockScreenCard` first, unchanged.
- Add `lib/settings/registry.ts` (id, key, label EN/IT, category, route, search terms) and a
  subscribable hook over the current accessors.
- **Guard test:** every key in §3.2 appears in exactly one canonical category.
- Update the seven `app/__tests__/settings-*.test.tsx` suites' imports, not their assertions.
- Add a real-SQLite test: a populated schema-21 database keeps every value.

### Phase 3: modules

- `lib/modules/manifest.ts`, `registry.ts`, `state.ts`: id, workspace component, settings
  component, task ids, model roles, permissions, catalog text.
- Migration 22: `module_state` (id, activated, enabled, timestamps).
- Lifecycle as derived facts: not installed / needs setup / ready / disabled / incompatible. Never
  stored as one string.
- `app/module/[id]/index.tsx`, `settings.tsx`, `app/discover.tsx`.
- Prove it with a **test-only fixture module**: its destination and settings appear with no shell
  edit, and it never ships.
- Disable removes navigation and routing and keeps outputs and models.

### Phase 4: models by role

- Break up `models.tsx` into row, catalog, import and NPU components **without** changing
  `model-store.ts` behavior.
- Migration 23: `model_role_assignments` (role → model), because one model can serve several
  roles and `models.role` holds one value.
- `models.is_active` stays canonical for chat. `canActivate` in `lib/models/activation.ts` must
  keep refusing non-chat models as the chat model.
- Contextual recommendations filter by role and proven compatibility; unknown size or fit is
  shown as unknown.

### Phase 5: routing policy

- Migration 24: `intent_routing_policy` (task id, automatic allowed, default provider/model).
- `lib/modules/dispatch.ts` as in §5.3, plus the routing screen.
- Because no generation provider is connected yet, this ships enforcement proven by fixtures.
  Real song or image routing waits for an accepted provider.

### Phase 6: polish and acceptance

Settings search, pins, accessibility, large text, compact screens (the app is portrait-locked),
process death, offline and no-network checks, then an owner-authorized APK and a physical
checklist. A job queue appears only if the coordinator has been integrated.

## 7. Reuse and overlap

**Reuse:** `CollapsibleSection`, `KeyboardAwareForm`, `GenieXComputeSelector`, `ComputeChooser`,
`ThreadModelPicker`, `ModelName`, `NoticeBanner`, `ThinkingSwitch`, and `lib/theme.ts` spacing,
radii and typography. **Extract from `settings.tsx`:** card, section title, toggle row, choice
chips, stepper. They are inline styles today, duplicated across screens.

| Goal | Overlap | Handling |
|---|---|---|
| G21 theming | Palette is static and light-only; light/dark needs G21 T1–T4 | Use the **approved** mist/dark palette, not the prototype's teal. New components use theme tokens |
| G12-P2 | Router model install UI | Not rebuilt here |
| G11-M1 | Per-tool policy | Phase 5 must share its vocabulary |
| G10 | MCP redesign | Link to the current screen only |
| G15 | Model management | Coordinate before Phase 4 |
| BUGS #133 | Returning to a thread can show an empty chat | Not investigated here. Tabs change chat mounting, so triage it **before** Phase 1 acceptance |
| BUGS #134 | Thread model bar truncation | Separate correction |

**Accessibility gaps today:** `history`, `documents`, `memories`, `mcp`, `models` and
`router-spike` declare no accessibility role or label on their screen files. Most Settings buttons
have none either. Most screen text is English-only; `documents` and `memories` are bilingual.

## 8. Baseline (this worktree, `765af85`, Node 22.16.0)

| Check | Result |
|---|---|
| `npm ci` | Passed; lockfile unchanged |
| `npx tsc --noEmit` | Passed, 0 errors |
| `npm run lint` | Exits non-zero: 41 problems (25 errors, 16 warnings). 25 errors matches the recorded baseline; warnings are one higher than the last recorded total of 40 |
| `npx jest` (default workers) | **Failed:** 372/374 suites, 10 of 7,144 tests failed, in `models-activation` and `fallback-profile` |
| Those two suites alone, twice | Passed, 33/33 both times |
| `npx jest --maxWorkers=4` | **Passed: 374/374 suites, 7,144/7,144 tests** |
| Android build | **Not run** |

The Jest failures appear only under full parallel load, which points to timing-sensitive tests
rather than a product defect. The cause was not investigated. Use `--maxWorkers=4` as the gate.

The Android build was left out because a prebuild and APK would allocate a shared build number,
and this phase is read-only. A `full` build here also needs the gitignored `native/needle/` files,
which a new worktree does not have (BUGS #96). The build-number counter and ledger were
byte-identical before and after. The newest source on this branch (G22-M2) has no APK yet, so its
device behavior is unverified.

Command for later, when authorized:
`.\scripts\build-release.ps1 -Profile full -Signing development`.

## 9. Reference-file discrepancies

- The request names design history **v004** (`…20261216-222902`). The zip contains **v003**
  (`…20261215-234827`), which is also the version the brief cites. Any decision recorded only in
  v004 is not reflected here.
- v003 records a prototype of 20,512 bytes; the one supplied is 20,722 bytes, so it is a later
  revision.
- The prototype shows backend choices, wake word, STT, network modes, thermal policy, Tasker, Home
  Assistant and more. None of those is implemented, and none will be drawn as a working control.
- The root checkout's `AGENT_HANDOFF.md` describes 2026-10-31. The current LODNARB state is in
  this branch's copy.

## 10. Decisions needed

| ID | Question | Recommendation |
|---|---|---|
| D1 | Is `geniex-gguf-lane` the right base? It is newer than the accepted baseline `0a31b6f` but not yet accepted | **Resolved 2026-12-16 (owner): yes, keep it** |
| D2 | What does "install a module" mean in the first release? | Activate a module built into the APK, then download its models separately |
| D3 | Does an explicit chat request run a module whose automatic access is off? | No: explain, and offer to open the workspace |
| D4 | Automatic access for a newly activated module | Off |
| D5 | Theme order | Do G21-T1 (approved palette tokens) before or with Phase 1; dark mode follows G21 |
| D6 | Should workspace-first delay loading the chat model? | Not in Phase 1; measure first |
| D7 | Does v004 of the design history change anything? | Please supply it, or confirm v003 is current |

D5 and D7 affect Phase 1. D2–D4 can wait until Phase 3 or 5.
