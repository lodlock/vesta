# Frontier provider + model catalog

Status: **foundation implemented** (catalog data model, user override layer, resolver, storage,
advanced editor). Explicit provider handoff ("Ask ChatGPT …") consumes this catalog. See
`docs/frontier-provider-handoff.md` (implemented; awaiting physical validation).
Automatic frontier escalation and provider API calls are **PLANNED** and do not exist.

Code: `apps/mobile/lib/frontier/`. Screen: `app/frontier-providers.tsx` (Settings → Frontier
providers). Storage: migration 16 in `lib/storage/database.ts`.

Product principle: LODNARB works *with* frontier AIs; it does not compete with or impersonate them.
LODNARB stays the local-first execution shell and the only device-action authority. A frontier
provider is an optional reasoning destination whose output is a proposal like any other.

---

## 1. Distinctions the catalog keeps

| Kept apart | Why |
|---|---|
| **provider ≠ model** | A provider (ChatGPT app, a LAN server) owns transports; a model belongs to one provider. A consumer-app handoff selects no model. |
| **capability ≠ transport** | "Can call tools" is a model fact. "Reached by `ACTION_SEND`" is a transport fact. |
| **catalog fact ≠ user policy** | A fact describes what a destination does, with provenance. A policy (enabled, ask-before-handoff, lock-screen) is what the user allows, and it is a tri-state when overridden. |
| **shipped base ≠ user override** | The base is immutable source data. User choices are a separate patch. |
| **provider capability ≠ Action Registry authority** | See §7. |
| **catalog config ≠ thread routing** | Per-conversation routing intent lives on `conversations.routing_override` (`lib/models/thread-routing.ts`). The catalog has no per-thread state. |
| **consumer-app handoff ≠ API** | A handoff gives the prompt to another app and gets nothing back (`response: none`). An API transport is bidirectional. |
| **observed behavior ≠ provider guarantee** | A `device_verified` fact is what one app version did on one device. A later version may differ. |

## 2. Layers

```text
base catalog            lib/frontier/shipped-catalog.ts   typed source, deep-frozen, versioned
                        (a newer catalog update later — PLANNED; same shape: BaseCatalog)
+ user overlay          SQLite, migration 16              validated patches + user-created records
= effective catalog     lib/frontier/resolver.ts          resolveCatalog(base, overlay, now)
```

Discovered/device facts (`app_discovery`) and a downloadable catalog update
(`future_catalog_update`) are provenance sources the schema already carries. Neither has a
producer yet (PLANNED). Because the resolver takes the base as a parameter, a newer base merges
with the same stored overlay.

Routing/executor code must ask the resolver (`getEffectiveCatalog()` and the lookup functions).
It must never merge records or read `frontier_*` rows itself.

## 3. Data model (`types.ts`)

### Provenance

```ts
Provenance { source, status, verifiedAt, appVersion, catalogVersion, notes }
source: shipped | provider_documentation | device_verified | app_discovery
      | user_override | custom | imported | future_catalog_update
status: declared | observed | verified | unknown

Fact<T>         = { state: "known", value, provenance } | { state: "unknown", provenance }
VolatileFact<T> = Fact<T> & { observedAt, staleAfter }
```

`unknown` is a first-class state. An unestablished fact never gets a default value, so `false`,
`0` or `null` always means someone actually said so.

### Provider

`id`, `origin` (`shipped`/`custom`), `displayName`, `aliases`, `androidPackage: Fact`,
`transports[]`, `account.loginRequired: Fact`, `plans: VolatileFact`, `quirks[]` (each with its
own provenance), `policy { enabled, visibleToRouting }`, and optional
`preferredTransports { text_handoff?, voice_handoff? }`: `{ transportId, provenance }`.

`preferredTransports` is the catalog's choice of transport per explicit handoff capability. It
exists so that selection never depends on array or row order. The resolver exposes only entries
that name an existing transport of a kind serving the capability
(`TRANSPORT_KINDS_BY_HANDOFF_CAPABILITY`). It is base data only: a user steers selection by
disabling a transport, and user-created providers have none. A provider with several eligible
candidates and no preference is refused as ambiguous.

### Transport

| Field | Notes |
|---|---|
| `id`, `kind`, `label` | kind ∈ `consumer_app_text`, `consumer_app_voice`, `api`, `account_plan_api`, `custom_http`, `deep_link`, `local_custom`. `account_plan_api` (plan-billed account API via the provider's official sign-in, e.g. ChatGPT plan) is shipped-only, not a handoff and not BYOK: see `docs/chatgpt-plan-oauth.md`. |
| `intent` | `{ action, mimeType, packageName, dataUri }`. `action` comes from a **closed per-kind table** (`INTENT_ACTIONS_BY_KIND`): SEND/PROCESS_TEXT for text handoff, VIEW for voice/deep link, none for HTTP kinds. |
| `http` | `{ protocol, baseUrl, endpointPaths }`. protocol ∈ `openai_chat_completions`, `openai_responses`, `anthropic_messages`, `generic_json`. A patch cannot re-point an `account_plan_api` transport's `baseUrl` (refused on write, ignored on read). |
| `secretRef` | Must be `null` (see §6). |
| `facts` | `prompt` (prefilled / unsupported / appended), `submission` (user_submits / auto_submit), `response` (none / bidirectional_api), `network`, `account`, `auth`, `observedApp`. Each is a `Fact`. |
| `policy` | `enabled`, `requireConfirmation`, `lockScreenEligible`. These are base defaults that the user can override as tri-states. |

### Model

`id` (unique within its provider), `providerId`, `displayName`, `aliases`, `capabilities`
(closed set: `streaming`, `tool_calling`, `vision`, `audio_input`, `reasoning`,
`structured_output`, each a `Fact<boolean>`), `inputModalities`/`outputModalities`,
`contextWindowTokens`, `maxOutputTokens`, `transportIds` (of its provider), `routing
{ preference: prefer|neutral|avoid, usageExamples }`, `plans: VolatileFact`, `policy`.

### Future routing target (type only)

```ts
ProviderTarget { providerId, modelId?, transportId, capabilityId? }
```

For example: `chatgpt / app_text_send`, `chatgpt / app_voice`, `lan-qwen / qwen2.5:7b / http`.
Nothing routes on it yet, and the catalog never persists one.

## 4. Override semantics (`records.ts`, `overrides.ts`)

- **Patch, not copy.** One JSON patch per shipped provider. It may set individual fields:
  provider `displayName`, `aliases`, `enabled`, `visibleToRouting`, `androidPackage`, `plans`;
  per transport `enabled`, `requireConfirmation`, `lockScreenEligible`, `markedUnavailable
  { note }`, `packageName`, `dataUri`, `baseUrl`; per model `enabled`, `visibleToRouting`,
  `aliases`, `contextWindowTokens`, `usageExamples`, `routingPreference`, `capabilities`.
- **Tri-state.** `inherit | enabled | disabled`. Only explicit choices are stored. `inherit` is
  the absence of the key, and the helpers delete the key (and prune empty sub-objects). A stored
  `"inherit"` is invalid. Absence never means `false`.
- **Reset levels.** Per field (setter with `inherit`/`null`), per transport/model
  (`clearTransportOverride`, `clearModelOverride`), or per provider (`resetProviderOverride`).
  An emptied patch deletes its row.
- **Survives catalog updates.** The base may change underneath, and the explicit user choice
  still wins. A patch entry naming a transport/model that a newer base dropped is kept and
  reported as an **orphan**. It is not applied and not erased.
- **Overrides are for shipped records only.** User-created records are edited directly. They
  have no base to inherit from.

## 5. Effective resolution (`resolver.ts`)

API: `resolveCatalog(base, overlay, nowMs)`, `getEffectiveCatalog()` (store),
`getEffectiveProvider`, `getEffectiveModel`, `resolveProviderReference`,
`resolveModelReference`.

- Every field reports `origin` (`base` / `user_override` / `custom`) and the winning provenance.
  When an override won, it also keeps the **base fact beside it**:
  `Effective: off · Base: on · Override: user`.
- `EffectiveToggle { effective, base, override, origin, provenance }`.
- **Facts inform defaults; they never override policy.** Perplexity's observed
  `submission: auto_submit` is why its shipped `requireConfirmation` default is `true`. An
  explicit user override (`requireConfirmation: disabled`) is still the effective value, and the
  `auto_submit` fact and its `device_verified` provenance are unchanged. The resolver has no
  provider-specific exceptions. Consent to send a local request to an online provider at all is
  a separate, future escalation-consent gate (PLANNED). It is not modelled by making catalog
  policy non-overridable.
- **Eligibility is catalog policy only.** `eligibility { eligible, blockedBy[] }` with reasons
  `provider_disabled`, `transport_disabled`, `model_disabled`, `transport_marked_unavailable`,
  `override_unreadable`, `secret_store_unavailable`, `no_eligible_transport`. It is **not
  operational availability**. Installed, signed in, reachable and authenticated are decided by
  real transport/auth/runtime checks (PLANNED).
- **Volatile metadata.** `plans.stale` is reported. Staleness never blocks anything.
- **Aliases.** An exact id wins. Otherwise the text is normalized (trim, lowercase, collapse
  whitespace) and matched against ids and effective aliases. More than one hit is `ambiguous`
  with sorted candidates, never the first. Naming is not eligibility: a disabled provider still
  resolves.

## 6. Validation, storage and failure behavior

Tables (migration 16): `frontier_provider_overrides (scope, provider_id, patch, updated_at)`,
`frontier_custom_providers (id, record, …)`, `frontier_custom_models (provider_id, model_id,
record, …)`. These are new tables only. Existing installs start with no overrides, and no
existing row is touched. `scope` is `global`; a device-specific overlay is PLANNED and fits the
same key.

Schema policy:

- Each persisted shape has `version: 1`. Other versions are refused.
- **Unknown keys are refused, not dropped.** A field this build does not understand might be a
  restriction.
- Kinds, actions, protocols, auth methods, capabilities and modalities are closed enums.
- Kind-specific fields must fit the kind. For example, `packageName` is refused on an HTTP
  transport, and an intent handoff cannot claim `bidirectional_api`.
- `dataUri` refuses schemes that would reach a device action or an arbitrary intent: `intent:`,
  `android-app:`, `file:`, `content:`, `javascript:`, `data:`, `tel:`, `sms(to):`, `mms(to):`,
  `mailto:`, `geo:`, `market:`, and cleartext `http:`.
- Base URLs carry no credentials, query or fragment. `api` requires https. `custom_http` may be
  cleartext (LAN). `local_custom` must be loopback.
- **Secrets.** No catalog field holds a secret, and `secretRef` must be `null`. (MCP tokens,
  for example, are ordinary SQLite.) ChatGPT-plan OAuth credentials live in a Keystore-backed
  store owned by account profiles (`docs/chatgpt-plan-oauth.md`), never by a catalog record. A transport whose auth needs a
  secret resolves as blocked with `secret_store_unavailable`. PLANNED dependency: a secure
  store (Android Keystore-backed) plus a non-null `secretRef`.

Failure behavior:

- Writes validate first. A refused write throws `CatalogError { code, issues[] }` and leaves the
  stored row exactly as it was.
- A stored override that cannot be read fails its provider **closed** (`override_unreadable`).
  It is not treated as "no override". Edits are refused until the user resets it. The row is
  preserved untouched.
- A custom row that cannot be read resolves as `invalid` with its error. Other records are
  unaffected, and the user can still delete it.
- User APIs never create, modify or delete a shipped record (`shipped_immutable`). A custom id or
  alias that collides with any other provider's id/alias is refused (`id_collision`). If a newer
  base starts shipping a custom record's id, the shipped record wins and the custom one is
  surfaced as not applied. It is never merged. Its user models are set aside with it. They are
never re-parented onto the shipped provider sharing the id, even when their transport ids fit
it. No row is rewritten, and if a later base drops the collision, provider and models resolve
again. While such a shadowed row exists, adding a user model under that shipped id is refused
(`id_collision`).
- Deleting a custom provider that still has models is refused (`has_models`) unless `cascade`
  is set. Then the provider and its models go in one transaction.
- **User-created models attach to a shipped or a user-created provider.** A user can add a model
  the shipped catalog does not know yet without duplicating the shipped provider. The model is
  its own `frontier_custom_models` row. The shipped provider record is never modified, and
  provider overrides/reset do not touch it. Its fields report origin `custom`. Its transports are
  validated against the owning provider. It may not reuse a shipped model id of the same
  provider (`id_collision`; change that model by override). If a newer base later ships the same
  id, the shipped model wins and the user row is surfaced as not applied. Deleting a user model
  works under either kind of provider. A shipped provider can never be deleted. The current
  Advanced UI exposes model editing only under user-created providers; the store/resolver
  support both.

## 7. Authority invariant

Provider/model capability metadata is **not** device-action authority. Even with
`tool_calling: true` declared on a custom model, a returned action still goes:

```text
provider/model output → structured proposal → Action Registry → schema validation
  → grounding/admission → permission → unlock/confirmation → execution
```

The catalog cannot express an action grant, a tool, a shell command, an arbitrary component or
an intent action outside the closed per-kind table. `lib/frontier/` imports nothing from the
tool registry, dispatcher, guards, orchestrator or native bridges, and a test enforces that.

## 8. Shipped providers (catalog `2026-10-29.1`)

Only behavior established by physical testing is `device_verified`. Facts implied by how LODNARB
builds a handoff (it sends `text/plain`; an intent has no return channel) are
`shipped/declared`. Everything else is `unknown`. Date and app version were not recorded with
the observations, so `verifiedAt`/`appVersion` are null. No shipped provider has models or
plans. The one endpoint is ChatGPT's `plan_oauth` transport, carried as `provider_documentation`
(the Sign in with ChatGPT contract), not as an observation.

| Provider | Transports | Encoded observations |
|---|---|---|
| ChatGPT | `app_text_send` (SEND), `app_voice` (VIEW `https://chatgpt.com/voice`), `plan_oauth` (`account_plan_api`, `openai_responses`, `oauth_pkce_dynamic_client`) | package `com.openai.chatgpt` (verified, explicit-package dispatch); text prompt prefilled, user submits; Voice launches active Voice; Voice carries no prompt (no supported injection established); no programmatic return |
| Claude | `app_text_send`, `app_text_process` | SEND and PROCESS_TEXT observed; chooser/prefill observed (quirk `chooser`); submission unknown |
| Gemini | `app_text_send` | SEND prefill; quirk `no_process_text` (no handler in tested version) |
| Perplexity | `app_text_send`, `app_text_process` | **auto-submits immediately** (`submission: auto_submit`, quirk `auto_submit`). The shipped default asks before handoff; the user may override it. |
| Grok | `app_text_send`, `app_text_process` | prefill after sign-in; `account: required` (unauthenticated flow showed sign-in), quirk `prefill_after_sign_in` |
| DeepSeek | `app_text_send`, `app_text_process` | `prompt: appended`. Prefill works, and repeated dispatches accumulate into an unsent composer (quirk `composer_accumulates`). This is represented as a fact; there is no executor logic. |

Package names other than ChatGPT's were not recorded and are `unknown`. Explicit handoff
therefore refuses those providers as `target_not_configured` until a package is configured.
Transport preference (`2026-10-28.2`, `shipped/declared`): text → `app_text_send` for every
provider, and voice → `app_voice` for ChatGPT. Base policy defaults
for every shipped transport are `enabled: true`, `requireConfirmation: true`,
`lockScreenEligible: false`.

## 9. Custom templates (`templates.ts`)

`openai_compatible_api`, `anthropic_messages_api`, `generic_json_http` (kind `custom_http`, with
the protocol's conventional endpoint paths, user-editable, `auth: none`),
`android_app_handoff` (SEND `text/plain` to an explicit package), `deep_link` (VIEW URI;
`{prompt}` may appear), and `custom_local` (loopback-only, no network). A template only
pre-fills a record. It is validated like any other, so a template missing its package/URL is
refused rather than saved half-made. Models attach with `customModelStub` (to a shipped or
user-created provider), which starts with every capability unknown.

## 10. Not in this milestone (PLANNED)

Explicit-provider handoff is now its own subsystem (`docs/frontier-provider-handoff.md`).
Still PLANNED here: automatic frontier escalation/routing, API/BYOK calls, ChatGPT-plan inference (account foundation: `docs/chatgpt-plan-oauth.md`), device-scope overrides, app discovery, downloadable catalog
updates, response capture of any kind. The separate fallback-dialog work (ask-before /
countdown / automatic fallback) is unrelated to this catalog.
