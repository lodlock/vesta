# ChatGPT plan (Sign in with ChatGPT)

Status: **Checkpoint A implemented and physically accepted on build 1102** (§8). That covers account sign-in,
profiles, secure credentials, refresh and revocation, and account-scoped model discovery.
**Checkpoint B** (§10): chat on a plan model, meaning thread routing to a plan model, Responses
streaming, remote Stop and remote generation metadata. It is implemented and **physically
accepted on build 1103** (§10, "Physical validation"). It is text chat only.

Code: `apps/mobile/lib/chatgpt-plan/`, `lib/native/chatgpt-auth.ts`,
`lib/store/chatgpt-plan-store.ts`, and `app/chatgpt-plan.tsx`. Native code lives in
`native/android/.../LodnarbChatGptAuthModule.kt`, `LodnarbOAuthCallbackServer.kt`,
`LodnarbSecretStore.kt` and `LodnarbSecretRedaction.kt`.

## 1. What this mode is, and is not

ChatGPT has four separate modes in LODNARB. Each has its own transport, auth, billing and trust
model, and LODNARB never moves between them silently:

| Mode | Where |
|---|---|
| Consumer app text handoff | catalog transport `app_text_send` (`docs/frontier-provider-handoff.md`) |
| Consumer app Voice handoff | catalog transport `app_voice` |
| **ChatGPT plan OAuth** | catalog transport `plan_oauth`, kind `account_plan_api` (this document) |
| OpenAI API key / BYOK | kind `api`. PLANNED. |

- `account_plan_api` is **not a handoff**. No handoff capability lists this kind, so explicit
  handoff planning can never select it.
- It is **shipped-only**. A custom record cannot use the kind or the
  `oauth_pkce_dynamic_client` auth method. A patch cannot re-point its `baseUrl` (the write
  rule refuses it, and the resolver ignores any stored value).
- Its endpoints come from `contract.ts`, not from catalog data.
- Whether an account is signed in, plan-authorized or usage-limited is **runtime account
  state**. It never affects catalog eligibility.
- Provider output never gains device authority. Future tool proposals still go through the
  Action Registry, grounding, permissions, lock policy and confirmation.

**What it consumes.** Sign in with ChatGPT plan sharing for an external app draws on the
account's eligible **ChatGPT Work/Codex plan usage**, not the ordinary ChatGPT chat-message
allowance. LODNARB's wording must not describe it as generic Chat usage.

**Billing policy.**

```text
included Work/Codex allowance  → use it
limit reached                  → stop plan requests and explain
no automatic credits; no automatic BYOK/API fallback
```

## 2. Contract (`contract.ts`)

| | |
|---|---|
| Authorization | `https://auth.openai.com/api/accounts/authorize` |
| Token | `https://auth.openai.com/api/accounts/oauth/token` |
| Discovery | `https://auth.openai.com/.well-known/openid-configuration` (issuer, JWKS and revocation come from here) |
| Resource | `https://api.openai.com/v1`, sent on authorize, exchange and refresh |
| First-registration client | `dynamic_agent_client`, plus `agent_name_hint=LODNARB` |
| Callback | `http://127.0.0.1:<ephemeral>/auth/callback`. Never `localhost`. Only the port varies. |
| Scopes | `openid profile email offline_access resource.invoke chatgpt.tokens.use.direct` |
| Models | `GET https://api.openai.com/v1/models`, read as `.models[]` |

There is no client secret and no partner key.

**Manage usage** opens `MANAGE_USAGE_URL` = `https://chatgpt.com/settings/usage` in the system
browser, the ChatGPT usage-settings destination named by OpenAI's Sign in with ChatGPT UI/UX
documentation. On device it lands on the Work/Codex usage settings. LODNARB shows no usage-limit
reset time.

Officially documented response shapes:

- The token response's `scope` is a space-separated string. `parseScopes` normalizes it to a
  de-duplicated array.
- `GET /v1/models` returns `models[]`. The picker keeps `visibility == "list"` entries in server
  order, displays `display_name` and uses `slug`.
- `earliest_refresh_at` is documented as returned, but its primitive representation is not
  specified. LODNARB keeps the raw value and parses an instant only when it can (epoch seconds,
  epoch milliseconds, or an ISO string). Build 1102 observed Unix epoch **seconds** from the
  production endpoint (raw `1793379038`, rendered `2026-10-30T16:50:38.000Z`). The parser stays
  tolerant; one observation does not narrow the contract.

## 3. Identity of things

- **Host id.** `ext_agent_host_id` is a `urn:uuid:<v4>` stored in
  `noBackupFilesDir/lodnarb-host/host-id`.
  - It is per installation, is not a secret, and is derived from nothing personal.
  - A reinstall or a restored device is a new host.
  - It is **not** a registration key. An issued client id may be used from several hosts, so
    a new host id never invalidates a registration. `last_authorized_host_id` is recorded for
    provenance only.
- **Registration (profile).** One row per *issued* client id (`chatgpt_plan_profiles`,
  migration 18). The profile id is LODNARB's own uuid.
  - `dynamic_agent_client` is refused by the repository and by a schema `CHECK`.
  - Two rows may show the same email and are still two registrations.
- **Identity.** The validated `(iss, sub)` from the ID token. Email and name are display
  metadata only.
- **Plan permission.** `plan_state = granted` only when the token response's granted `scope`
  includes `chatgpt.tokens.use.direct`.
  - When the response reports no `scope`, the state is `scope_unreported`, and plan usage is
    not enabled.
  - Identity and plan permission are separate columns and neither is inferred from the other.
- **Active profile.** Stored in `config.chatgpt_plan_active_profile`. A profile can become
  active only after it has been validated and stored. Switching accounts never deletes other
  profiles.

## 4. Sign-in (`signin.ts`)

1. One transaction at a time. A new attempt supersedes the current one, and Cancel invalidates
   it, even when the cancel lands during the code exchange.
2. Generate a fresh `state`, `nonce` and PKCE verifier/S256 challenge (`pkce.ts`; RFC 7636
   vectors are in tests).
3. **Start the loopback listener first**, then open the system browser (`Linking.openURL`).
4. The callback's state is compared in native code (constant time). A wrong state is answered
   `400` and **ignored**, so the attempt keeps waiting. TypeScript checks the state again.
5. Callback handling depends on the attempt:
   - **New registration:** the callback's `client_id` is the issued id. It is saved as a
     profile row **before** the code exchange.
   - **Reauthorization:** a missing `client_id` means the saved one is used. A different
     `client_id` is refused.
6. Code exchange: `authorization_code`, the issued client id, the original verifier, the exact
   redirect URI and `resource`.
   - On `invalid_grant` the code is discarded and the registration is kept.
7. ID-token validation (`oidc.ts`). The client refetches the JWKS once on an unknown `kid`. The
   token must pass all of these:
   - RS256 only;
   - `kid` present in the published JWKS;
   - signature verified natively with `SHA256withRSA`, keys of at least 2048 bits;
   - issuer equal to the discovered issuer (bound to the discovery URL);
   - `aud` equal to the issued client id (`azp` is checked when present or when there are
     several audiences);
   - `exp` within 120 s of skew;
   - `iat` not in the future;
   - `nonce` from this attempt;
   - a non-empty `sub`.
8. On reauthorization, the validated `(iss, sub)` must match the profile.
   - On a mismatch, nothing is replaced and the unused new refresh token is revoked (best
     effort).
9. Store the secret session (§5), then the nonsecret metadata. A new sign-in, or the first
   account, then becomes active.

Reauthorization sends `id_token_hint` and `login_hint` only from **that same profile**. After
sign-out the ID token is gone, so no hint is sent.

## 5. Secrets (`LodnarbSecretStore.kt`, `credentials.ts`)

**Storage**

- There is one encrypted blob per profile (`credential_ref = chatgpt-plan.<profileId>`).
- The blob holds the access token, refresh token, retained ID token, expiry, the raw and
  parsed `earliest_refresh_at`, the granted scopes and a version.
- Encryption is AES-256-GCM under a non-exportable AndroidKeyStore key, with no user-auth
  requirement so background refresh can run.
- Blobs live in `noBackupFilesDir`, which Auto Backup never copies.
- Writes are atomic: temp file, fsync, then `ATOMIC_MOVE`.
- The generation number is stored in plaintext and bound into the GCM AAD together with the
  reference. That makes compare-and-swap possible on an undecryptable blob, and stops a blob
  being moved to another profile undetected.

**Failure handling**

- A blob the Keystore cannot decrypt is reported `unreadable`. It is never thrown and never
  deleted on read.
- TypeScript records that as `needs_reauth`, without crashing, deleting anything or switching
  billing mode.
- SQLite holds no token. Tests dump the table to check this.

**Refresh**

- Refresh is single-flight per profile under a per-profile lock. LODNARB has one JS runtime; the
  native generation CAS is the backstop.
- The request is `refresh_token` + issued client id + current refresh token + `resource`, and
  **no `scope`**.
- On success, everything is replaced atomically: access token, rotated refresh token, expiry,
  `earliest_refresh_at` and scopes.
- A proactive refresh, within 5 minutes of expiry, waits for `earliest_refresh_at` while the
  token still works. An expired token is refreshed regardless.
- After a 401, a refresh is forced only if the stored token is still the rejected one.

**Refresh failures**

- **Terminal** (`invalid_grant`, client refused): the profile becomes `needs_reauth`. The blob
  and the registration are kept.
- **Transient** (network, 5xx, 429): bounded retry (1 s, then 3 s, so three attempts) with
  credentials untouched.
- **A stale CAS writer** never overwrites rotated credentials.

**Sign-out**

1. Block new requests for the profile.
2. Let any in-flight refresh settle, so the current token is the one revoked.
3. Revoke the refresh token at the discovered `revocation_endpoint`
   (`token`, `token_type_hint=refresh_token`, `client_id`).
4. Delete the blob.
5. Keep the registration, identity and host id.

An unconfirmed revocation (network, 5xx or failed discovery) still signs out locally, and the
outcome is reported as such.

## 6. Model discovery (`models.ts`)

- Discovery is account-scoped and is **never** written to the shipped catalog or its user
  overlay.
- `chatgpt_plan_models` caches every entry in server order.
- The picker shows `display_name` for `visibility == "list"` entries. The `slug` is the model
  value a later inference request will send.
- The cache is refreshed after sign-in with plan usage granted, on an active-profile switch,
  and on explicit refresh.
- A 401 triggers one forced refresh and one retry.
- On failure, the previous cache stays and is shown as stale.
- A selected slug that disappears is reported **unavailable** and is never substituted.
- Plan-sharing error codes are typed (`errors.ts`). A usage limit records only what was
  observed: `usage_limited`, `last_usage_limit_at` and `last_error_code`. No reset time is
  stored or implied.

## 7. Diagnostics and redaction

The Diagnostics "chatgpt plan" section reports:

- profile count and the active profile;
- a client-id fingerprint (prefix plus 8 hex digits of SHA-256; never the id itself);
- identity validated, plan scope, credential state;
- access expiry and remaining lifetime;
- raw and parsed `earliest_refresh_at`;
- last refresh, OAuth and revocation outcome classes;
- usage-limit observation, model status and counts, the selected slug;
- recent event classes.

The shared `redactSecrets` also blanks:

- OAuth flow parameters (`code`, `code_verifier`, `state`, `nonce`, `login_hint`), including a
  form body's first field;
- JSON credential fields;
- bare JWTs.

The Kotlin twin is `LodnarbSecretRedaction.kt`, with parity asserted against its source.

## 8. Physical validation (build 1102, OxygenOS)

PASS:

- Continue with ChatGPT → browser authorization; the browser in front did not break the
  callback flow; the `http://127.0.0.1` loopback callback worked.
- ID-token identity validation succeeded; `chatgpt.tokens.use.direct` was granted; plan usage
  became enabled.
- Keystore credentials survived an app restart.
- Account-scoped model discovery succeeded: 8 of 10 models listed (`visibility == "list"`). The
  selected model persisted across a restart.
- Manage usage opened ChatGPT's Work/Codex usage settings.
- Sign-out completed with remote revocation confirmed; the issued client registration and
  profile remained.
- Reconnect reused the same profile and issued client registration, restored credentials and
  plan authorization, and reran model discovery. No duplicate profile was created.

Diagnostics after reconnect (same active profile and registration): identity validated yes;
plan scope granted; plan usage enabled yes; credentials present; last revocation confirmed;
usage limited no; models ok, listed 8 of 10; selected model `gpt-6.1-terra`. Recent events:
`sign_out confirmed` → `sign_in_started reauth` → `sign_in_result signed_in:granted` →
`models ok:8/10`, all for the same profile.

Not physically exercised; automated coverage stands until they occur naturally or are tested
on purpose:

- refresh-token expiry and rotation;
- a second ChatGPT account (multi-profile add/switch);
- Keystore behavior across lock-screen credential changes;
- cancelling during browser sign-in (not reported in the build 1102 run).

## 9. Later UI items (not blockers)

Items 1–6 are implemented on `provider-settings-debug-polish` (physically validated on build
1106): the root card shows `Account: <state>` from `planAccountSummary` beside the catalog
policy line; the account screen says `Selected account · <email>` with a separate connection
line; a healthy profile offers an optional Reauthorize on the same `reauth` path (same profile,
same issued client id); the custom-provider form labels every field from the template schema;
settings forms share `components/KeyboardAwareForm.tsx`; messages carry `producer` provenance
(`lib/orchestrator/message-producer.ts`). The original notes:

1. The Frontier providers list does not distinguish ChatGPT with a stored plan session from an
   untouched provider. A possible status line is `Connected · ChatGPT plan`, with operational
   states `Connected`, `Signed out`, `Needs reconnect`, `Plan not authorized` and
   `Usage limited`. Keep this account state separate from `Allowed by catalog policy`.
2. In a signed-out profile card, "Active account" is confusing: the retained registration is
   active/selected but signed out. Clearer wording is needed.
3. A healthy connected profile has no manual Reconnect/Reauthorize control. Reconnect appears
   correctly when signed out or when reauthorization is needed.
4. The OpenAI-compatible custom-provider form has three unlabeled/ambiguous text fields. Fix with
   persistent labels and useful example placeholders; inspect the actual record schema before
   naming the fields.
5. The custom-provider/settings form does not avoid the Android keyboard. The fix should keep the
   focused field visible, preferably as a shared keyboard-aware form/layout fix.
6. Deterministic/router/tool-originated persisted messages do not expose their producer
   provenance through the normal in-chat debug system. A deterministic timer turn (build 1103)
   should conceptually show `Source: Deterministic · Action: set_timer · Router: not invoked`.
   A router-mediated turn should show the router model/artifact, backend/runtime, routing
   duration, parsed intent/action, the downstream tool/action receipt and the visible-response
   producer type.

Other non-ChatGPT later items (alarm label/time presentation, STT-aware provider-command repair,
speech-output/quiet-mode/stop-speaking controls, Open chat/TTS behavior preference) are tracked
in `docs/ROADMAP.md`.

## 10. Chat on a plan model (Checkpoint B)

Implemented and **physically accepted on build 1103** (see "Physical validation" below). Code: `plan-turn.ts`,
`responses-request.ts`, `responses-stream.ts`, `remote-turn.ts`, `plan-failure.ts`,
`plan-response.ts`; wiring in `lib/store/chat-store.ts` and `lib/orchestrator/orchestrator.ts`.

### Thread target

A conversation runs on a plan model only by an explicit choice in its model picker (group
"ChatGPT plan"; with several signed-in accounts each group names its account). The choice is a
thread routing override, persisted as **version 2** beside the unchanged version 1 (local):

```json
{ "version": 2, "kind": "chatgpt_plan",
  "target": { "profileId": "<LODNARB profile id>", "modelSlug": "gpt-…", "modelDisplayName": "…" },
  "setAt": 0, "origin": { "kind": "thread-picker" } }
```

- The stored `profileId` is authoritative. Switching the active account never retargets an
  existing conversation, and writing the choice does not touch the profile's own selected model.
- Saving is refused when the profile is not signed in with plan usage enabled, or the account does
  not list the slug (`visibility == "list"`).
- At turn time a missing profile, a signed-out/unauthorized one, a recorded usage limit, or a
  slug no longer listed ends the turn with that failure. Nothing is substituted.
- A build without this reads version 2 as `unreadable` and refuses the turn (fail closed).
- Choosing a local model, or Return to default, puts the thread back on the local route.

### Where the turn branches

After LODNARB's deterministic layers (a timer is still answered with no model) and **before** the
router lane, memory/knowledge reads, the engine claim and `prepareEngine`
(`ProcessOptions.remotePlan`). A plan turn therefore never acquires the local engine, loads no
local model, walks no local fallback, and queues no memory extraction. Opening a plan
conversation loads no local model either. The lock-screen surface never takes this branch.

### Request

`POST https://api.openai.com/v1/responses`, `Authorization: Bearer <profile access token>`,
`Accept: text/event-stream`, streamed through `expo/fetch`:

```text
{ model, instructions, input, store: false, stream: true }
```

Nothing else is sent: no `previous_response_id`, `conversation`, `background`, `metadata`,
`user`, sampling or token-limit field, and no `tools`. `instructions` is a short plan-specific text
in the user's language. It is never the local tool-protocol prompt, and it says device actions
cannot be performed from here. System-role input items are rejected by the route, so none are
sent.

`input` is the visible conversation, oldest first, last 40 messages:

- user text as typed (no time-context block, memory, RAG or files);
- assistant prose with local reasoning markup and withheld protocol stripped; tool results are
  not annotated and `Message.reasoning` is never read;
- failure bubbles and empty messages skipped; a partial plan answer contributes its text.

### Stream

`responses-stream.ts` decodes SSE across fragmented chunks, several events per chunk, CRLF/LF/CR
and an unterminated final event. Visible text is `response.output_text.delta` (and
`response.refusal.delta`). The terminal events are `response.completed`, `response.failed`,
`response.incomplete` and a stream-level `error`. Exactly one terminal counts, and later events
are ignored. Malformed events are isolated. Other event types are counted and ignored. **Only
`response.completed` is success.** A stream that ends without a terminal event is
`transport_interrupted`.

### Ownership and Stop

A remote turn has its own owner (`remote-turn.ts`): turn id, conversation id, user-message id,
profile id and an AbortController. It is not the engine claim. Chat Stop aborts it once, and only
in its own conversation. After Stop no delta is applied, the terminal is `stopped`, and nothing is
retried. An answer that returns after the user left is persisted against its own conversation and
not drawn in the one on screen.

### Retries and errors

- Credentials come from the saved profile through the shared single-flight refresh (which already
  honours expiry and `earliest_refresh_at`).
- A 401 before any stream: one forced refresh for the rejected token, one resend. Then
  `needs_reconnect`.
- Network, 5xx, 429 rate limit, usage or user unavailable, before any stream: one resend after
  1.5 s.
- Nothing is resent after a stream has opened.

Failure kinds:

| Kind | From | Offered action |
|---|---|---|
| `usage_limit` | `subscription_sharing_usage_limit_exceeded` (HTTP or in-stream) | Manage usage, Try again |
| `usage_unavailable` | `subscription_sharing_usage_unavailable`, `subscription_sharing_user_unavailable` | Retry |
| `not_eligible` | `subscription_sharing_user_not_eligible`, `chatpass_v2_scope_not_authorized`, `chatpass_v2_invalid_authorization_context` | — |
| `unsupported` | `subscription_sharing_unsupported_capability`, `subscription_sharing_route_not_supported` | — |
| `forbidden` | 403 with no plan code (`{detail}` admission) | — |
| `needs_reconnect` | `subscription_sharing_invalid_user` / 401 after one refresh; terminal refresh error | Reconnect |
| `plan_not_authorized`, `profile_missing` | preflight | Reconnect |
| `model_unavailable` | preflight | Choose model |
| `network`, `server`, `rate_limited`, `interrupted`, `failed`, `incomplete` | transport / stream | Retry |
| `stopped` | user Stop | — |

A usage limit is recorded as observed (`usage_limited`, no reset time). It **pauses the lane**:
later turns are refused locally until a completed response, a successful model refresh, or the
user's explicit Try again clears it. There are never credits, never BYOK/API, and never a local
model in its place.

### Persistence and metadata

- **Completed:** an ordinary assistant message with `generation.backend = "chatgpt_plan"` and a
  `generation.remote` record.
- **Partial** (text, then failed, incomplete, stopped or interrupted): the text is persisted with
  its `remote.terminal`. The bubble shows `Incomplete · …` at every metadata setting, and still
  does after a restart.
- **No text:** an in-memory failure bubble with the recovery action, never persisted and never
  replayed.

`generation.remote` records:

- provider, transport and execution (`remote`), and the LODNARB profile id;
- the requested slug and its display name, and `response.model` (both are shown when they
  differ);
- the response id, the `x-request-id` header and the terminal;
- the incomplete reason or error code;
- the reported token fields only (input, cached input, output, reasoning, total);
- LODNARB-observed request start, first delta and terminal times, and the attempt count.

Remote measurements are not written into the local fields, so there is no "KV cache reuse" row.
The compact line is `Cloud · <LODNARB-observed total> · <output tokens>`, with no tok/s. The
detailed rows label TTFT and total as LODNARB-observed, network included.

Diagnostics ("chatgpt plan"): the remote turn in flight, plus recent remote turns (process-local).
Each shows conversation, turn and message ids, the profile, the requested and server model, the
request and response ids, the outcome, HTTP status, code, attempts, TTFT, total, usage and
whether it was stopped. Tokens, headers, prompts and bodies are never shown.

### Not in Checkpoint B

Tools and hosted tools, action execution from remote output, memory injection or extraction,
RAG, lock-screen plan chat, automatic escalation, and any fallback between plan, handoff, BYOK
and local.

### Physical validation (build 1103)

PASS:

- Per-conversation ChatGPT-plan model selection.
- `gpt-6.1-terra` Responses streaming with normal progressive assistant rendering.
- Follow-up turns carry the LODNARB-owned conversation history; the remote model correctly
  recalled the first message of the thread.
- In-chat debug shows: ChatGPT plan provider; OpenAI Responses API; remote/cloud execution;
  requested model; server-returned model; response id; terminal state; reported
  input/output/total tokens; cached/reasoning tokens where reported; LODNARB-observed TTFT and
  total time.
- `response.completed` works as the success boundary.
- Stop aborts an in-progress remote response; no further deltas arrive; no automatic retry. The
  partial stopped answer stays durable and visibly marked incomplete.
- The deterministic timer layer still answers before the remote lane, and exactly one timer is
  created.
- Normal local routing stays separate from the remote thread target.
- No raw Responses protocol appears in chat.

Live refresh: build-1103 diagnostics show a real OAuth refresh succeeding before the remote
turns, so `live credential refresh → succeeded → fresh access state used for Responses
requests` is physically evidenced. This does not cover every refresh-token rotation edge case
(§8 "Not physically exercised" still applies to expiry/rotation edge cases).

Context separation (observed, expected):

```text
LODNARB conversation history          → intentionally sent
ChatGPT account conversations/memory → not available through plan sharing
LODNARB private memory/RAG/profile     → not sent in this milestone
```

The remote model knew the LODNARB thread history but did not know the user's identity from
ChatGPT memory/history. LODNARB injected no memory, RAG, private profile data, files or
device-state context. This is the intended privacy boundary, not a failure.

Deterministic provenance: the timer turn invoked no router model; diagnostics identify it as a
deterministic tool call answered before any model was consulted. Exposing that producer in
in-chat debug is a later item (§9 item 6).
