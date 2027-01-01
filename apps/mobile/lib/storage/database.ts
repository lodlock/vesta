// SQLite storage layer using expo-sqlite.
// Manages messages, conversations, memories, and config for LODNARB.

import * as SQLite from "expo-sqlite";
import * as FileSystem from "expo-file-system/legacy";
import type { Message } from "../orchestrator/types";
import {
  parseGenerationMetadata,
  serializeGenerationMetadata,
} from "../llm/generation-metadata";
import { parseTurnOrigin, serializeTurnOrigin } from "../lockscreen/provenance";
import { parseMessageProducer, serializeMessageProducer } from "../orchestrator/message-producer";

export interface Conversation {
  id: string;
  title: string | null;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface Memory {
  id: string;
  category: "preference" | "fact" | "routine" | "contact_note" | "topic_interest";
  content: string;
  sourceMessageId: string | null;
  confidence: number;
  accessCount: number;
  createdAt: number;
  lastAccessed: number;
}

export interface KnowledgeFile {
  id: string;
  filename: string;
  fileSize: number;
  createdAt: number;
}

export interface DocumentRecord {
  id: string;
  filename: string;
  mime: string | null;
  sizeBytes: number;
  chunkCount: number;
  createdAt: number;
}

// A chunk with its embedding, as needed by the brute-force cosine retriever.
export interface StoredChunk {
  id: string;
  documentId: string;
  ordinal: number;
  text: string;
  embedding: Float32Array;
}

let db: SQLite.SQLiteDatabase | null = null;
let dbPromise: Promise<SQLite.SQLiteDatabase> | null = null;

// --- Schema migrations ---
// The baseline tables above use CREATE TABLE IF NOT EXISTS (safe for fresh and
// existing installs). Any change to an EXISTING table (e.g. ADD COLUMN) must go
// through a numbered migration here so upgraded installs converge deterministically
// instead of silently missing columns. Bump SCHEMA_VERSION and append to MIGRATIONS.
// Exported for the migration-chain regression test (migrations.test.ts).
export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE IF NOT EXISTS models (
        id TEXT PRIMARY KEY,
        display_name TEXT NOT NULL,
        hf_repo TEXT,
        hf_file TEXT,
        file_path TEXT NOT NULL,
        quant TEXT,
        size_bytes INTEGER DEFAULT 0,
        min_ram_mb INTEGER,
        chat_template TEXT,
        context_size INTEGER DEFAULT 4096,
        role TEXT NOT NULL DEFAULT 'primary' CHECK(role IN ('primary','router','embedding')),
        state TEXT NOT NULL DEFAULT 'ready'
          CHECK(state IN ('idle','checking','downloading','paused','verifying','ready','error','canceled')),
        resume_token TEXT,
        sha256 TEXT,
        is_active INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_models_active ON models(is_active DESC);
    `,
  },
  {
    // Fase 3 (RAG): imported documents and their embedded chunks. Embeddings are
    // stored as raw float32 bytes in a BLOB; retrieval is a brute-force cosine
    // scan in TypeScript (no sqlite-vec — Expo's SQLite can't load extensions).
    version: 2,
    sql: `
      CREATE TABLE IF NOT EXISTS documents (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        mime TEXT,
        size_bytes INTEGER DEFAULT 0,
        chunk_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS chunks (
        id TEXT PRIMARY KEY,
        document_id TEXT NOT NULL,
        ordinal INTEGER NOT NULL,
        text TEXT NOT NULL,
        token_count INTEGER DEFAULT 0,
        embedding BLOB,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_chunks_document ON chunks(document_id);
    `,
  },
  {
    // Fase 6 (MCP): per-client bearer tokens for the local MCP server. Owned
    // here in TS; the native HTTP server only ever sees an in-memory copy.
    version: 3,
    sql: `
      CREATE TABLE IF NOT EXISTS mcp_clients (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        token TEXT NOT NULL UNIQUE,
        created_at INTEGER NOT NULL,
        last_seen INTEGER
      );
    `,
  },
  {
    // What the `sha256` column actually MEANS for a given row. The column alone
    // is ambiguous: it holds the expected digest while a download runs and the
    // confirmed one afterwards, and a locally imported file has neither until
    // we compute one. `trust` says which:
    //   verified_upstream      matched the digest the source repo published
    //   verified_user_checksum matched a digest the user supplied at import
    //   user_supplied_baseline no external digest existed; this is the hash of
    //                          the file AS IMPORTED, so a later change is
    //                          detectable. Says nothing about provenance.
    //   unverified             no digest at all (hashing unavailable at import,
    //                          or a row predating this column)
    // Existing rows backfill to 'unverified' on purpose: their sha256, where
    // present, was an EXPECTED value that nothing ever checked.
    version: 4,
    sql: `
      ALTER TABLE models ADD COLUMN trust TEXT;
      UPDATE models SET trust = 'unverified' WHERE trust IS NULL;
    `,
  },
  {
    // Which RUNTIME a model is for, and what it would take to run it here.
    //
    // A GGUF is portable: if it loads, it runs, on any device. An NPU artifact
    // is the opposite — compiled for one SoC family, quantized for that
    // hardware, tied to a runtime version. Running one on the wrong chip is not
    // slower, it fails. None of that fits in a file path, so it is recorded:
    //   backend          which ModelBackend claims it ('llama_cpp'|'qualcomm_npu')
    //   artifact         the file format ('gguf'|'qairt_context'|'geniex_bundle')
    //   target_soc       the chipset it was compiled for ('SM8850'), null if portable
    //   runtime_version  the runtime it needs, when the artifact declares one
    //   bundle_files     JSON [{path, sha256}] when a model is several files that
    //                    must be verified as ONE unit
    // Existing rows are GGUF on llama.cpp, which is exactly what they are.
    version: 5,
    sql: `
      ALTER TABLE models ADD COLUMN backend TEXT;
      ALTER TABLE models ADD COLUMN artifact TEXT;
      ALTER TABLE models ADD COLUMN target_soc TEXT;
      ALTER TABLE models ADD COLUMN runtime_version TEXT;
      ALTER TABLE models ADD COLUMN bundle_files TEXT;
      UPDATE models SET backend = 'llama_cpp' WHERE backend IS NULL;
      UPDATE models SET artifact = 'gguf' WHERE artifact IS NULL;
    `,
  },
  {
    // How a runtime that owns its own files addresses a model.
    //
    // Every GGUF LODNARB has ever had is a path: LODNARB downloads it, LODNARB stores
    // it, LODNARB hands llama.cpp the path. A Qualcomm bundle inverts that — the
    // GenieX model manager downloads it, keeps it in its own cache, and is
    // asked for it by NAME ("ai-hub-models/Qwen3-4B-Instruct-2507"); the paths
    // come back from IT, together with the manifest's runtime id.
    //
    //   runtime_model_name  the name the runtime knows it by; NULL for a GGUF
    //   tokenizer_path      where the tokenizer is, when it isn't beside the
    //                       weights. NULL for a GGUF, which embeds its own.
    //
    // file_path still holds a path for these rows — the one the manager
    // resolved — because everything from disk-usage display to the missing-file
    // check reads it, and a row with no path at all would silently opt out of
    // all of it.
    version: 6,
    sql: `
      ALTER TABLE models ADD COLUMN runtime_model_name TEXT;
      ALTER TABLE models ADD COLUMN tokenizer_path TEXT;
    `,
  },
  {
    // Memory extraction, decoupled from the turn that produced it.
    //
    // Extraction used to run inline, right after the assistant replied, as a
    // second generation on the same engine. On llama.cpp that was free — it
    // shared the cached prefix. On QAIRT it is not: that backend keeps a real
    // KV cache with an append-only write offset, so the extraction prompt and
    // its "[]" reply were physically written INTO the conversation the model
    // then kept attending to, and the offset they added is what eventually
    // refused an ordinary "hello there" as too long.
    //
    // So the turn now records what it would have extracted and stops there.
    // The work runs later, at a point where the session is being discarded
    // anyway, and per-turn provenance survives in these rows rather than in the
    // KV: one row per user message, with the message id that produced it, so a
    // batched pass can still attribute each fact to its own turn.
    //
    //   message_id  UNIQUE — the same turn can only be queued once, which is
    //               what makes an enqueue safe to retry and a drain safe to
    //               repeat after a crash.
    //   attempts    bounded so one unparseable turn cannot block the queue
    //               forever; rows are deleted only once their results are
    //               durably stored.
    version: 7,
    sql: `
      CREATE TABLE IF NOT EXISTS pending_extractions (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        message_id TEXT NOT NULL UNIQUE,
        user_text TEXT NOT NULL,
        lang TEXT NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_pending_extractions_order
        ON pending_extractions(created_at);
    `,
  },
  {
    // Per-message generation provenance: which model, on which runtime, how
    // fast — frozen at the moment the answer was produced.
    //
    // ## Why one JSON column and not fifteen typed ones
    //
    // The record is ~20 fields, most of them absent on any given row: TTFT and
    // a prefill RATE come from the GenieX lanes, prompt-eval wall time and KV
    // reuse come from llama.cpp, a stop reason comes from whoever felt like
    // reporting one. Typed columns would mean twenty `ALTER TABLE ADD COLUMN`s
    // on the hottest table in the app now, and one more migration every time a
    // runtime starts reporting a metric it did not before — on a table whose
    // rows are never queried BY these values. Nothing filters, sorts, joins or
    // aggregates on a decode rate; the only access pattern is "give me the
    // record for this message", always whole, always alongside the message it
    // belongs to.
    //
    // A JSON blob serves that exactly, and serves the "absent stays absent"
    // rule better than NULL columns do: an absent key round-trips as an absent
    // key, whereas a NULL column is indistinguishable from a column a future
    // migration added and never backfilled. The envelope carries its own
    // version (`v`), so the shape can change without a schema migration and an
    // unrecognised version is declined rather than half-read — see
    // lib/llm/generation-metadata.
    //
    // The cost is real and accepted: these values cannot be indexed or queried
    // in SQL. If a future feature needs "show me every turn slower than 30s",
    // that feature promotes the two or three columns it actually needs and
    // leaves the rest here.
    //
    // Backward compatible by construction: the column is nullable with no
    // default, so every existing message keeps its content and reads back with
    // no metadata, which is the truth about it.
    version: 8,
    sql: `
      ALTER TABLE messages ADD COLUMN generation_meta TEXT;
    `,
  },
  {
    // Installed router models, one row each, with the slot they occupy.
    //
    // ## Why this is not part of the `models` table
    //
    // A router model and a chat model share almost nothing. Different artifact
    // formats, different runtimes, a separate process, their own version scheme
    // (`lib/router-model/version.ts`, not a HuggingFace repo id), their own
    // compatibility axes, and a rollback guarantee no chat model has. Folding
    // them together would mean every chat-model query learning to exclude
    // router rows, and every router column being nullable for the chat rows.
    //
    // ## Why the slot is a nullable column and not a separate pointer table
    //
    // A slot is a property OF a model, not a thing that owns one. With pointer
    // rows, a pointer could name a version with no record - a router configured
    // to load a file nothing knows anything about. Here "active" is a fact about
    // a model that demonstrably exists, and a model in NO slot is representable:
    // that is a failed candidate, kept precisely so `last_load_error` can say
    // what happened rather than vanishing with it.
    //
    // ## Why `(engine, slot)` is unique and `(engine, model_version)` is the key
    //
    // Slots are PER ENGINE. Needle and FunctionGemma each have their own active
    // model, their own rollback target and their own candidate; one global
    // pointer would make selecting a backend in Settings silently change which
    // model was active for the other. The partial unique index makes two active
    // models for one engine impossible below the application, which is the one
    // invariant that is not worth merely reporting - `checkSlotInvariants` can
    // describe a violation, but two rows both claiming `active` is a coin toss
    // about which one is read back.
    //
    // ## Why the manifest is stored as text
    //
    // It is stored as the document that VALIDATED, not re-serialized from the
    // parsed object, so a field a later build understands is not silently
    // dropped by this one. It is re-parsed through the same validator on read,
    // and a row this build cannot validate is refused rather than half-read.
    version: 9,
    sql: `
      CREATE TABLE IF NOT EXISTS router_models (
        engine TEXT NOT NULL,
        model_version TEXT NOT NULL,
        slot TEXT CHECK(slot IN ('active', 'previous', 'candidate')),
        source TEXT NOT NULL CHECK(source IN ('bundled', 'downloaded')),
        file_path TEXT NOT NULL,
        manifest_json TEXT NOT NULL,
        artifact_state TEXT NOT NULL
          CHECK(artifact_state IN ('incomplete', 'unverified', 'verified', 'quarantined')),
        proven_loadable INTEGER NOT NULL DEFAULT 0,
        last_activated_at TEXT,
        last_load_error TEXT,
        PRIMARY KEY (engine, model_version)
      );

      CREATE UNIQUE INDEX IF NOT EXISTS idx_router_models_slot
        ON router_models(engine, slot) WHERE slot IS NOT NULL;
    `,
  },
  {
    // A LOCAL Qualcomm bundle import the user chose to install although its
    // declared target is not this device's chipset ("Try anyway").
    //
    // Recorded on the row rather than derived, because the decision is made
    // once at import and has to survive every later load: the same guard runs
    // again in the backend, and without a persisted record of the override the
    // bundle would install and then be refused at activation.
    //
    // It is a record of what the user overrode, NOT a rewrite of the target.
    // `target_soc` keeps the bundle's own declared chipset exactly as the
    // archive named it, so a refusal, a diagnostics line and a later audit all
    // still say what the artifact was actually built for.
    //
    // Null/0 for every other row — downloads, hub pulls, curated imports and
    // every GGUF — so nothing outside this one path changes.
    version: 10,
    sql: `
      ALTER TABLE models ADD COLUMN chipset_override INTEGER;
    `,
  },
  {
    version: 11,
    sql: `
      CREATE TABLE IF NOT EXISTS compute_evidence (
        scope_key TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        installation_key TEXT NOT NULL,
        backend TEXT NOT NULL,
        compute_unit TEXT NOT NULL CHECK(compute_unit IN ('npu','gpu','hybrid','cpu')),
        device_key TEXT NOT NULL,
        device_name TEXT NOT NULL,
        soc TEXT NOT NULL,
        runtime TEXT NOT NULL,
        runtime_version TEXT NOT NULL,
        runtime_plugin_version TEXT NOT NULL,
        success_at INTEGER NOT NULL,
        source TEXT NOT NULL,
        binding TEXT NOT NULL,
        context_size INTEGER NOT NULL,
        generated_tokens INTEGER NOT NULL,
        device_lines TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_compute_evidence_model ON compute_evidence(model_id, success_at DESC);
    `,
  },
  {
    // Thinking/reasoning capability, in the two halves it actually has.
    //
    // `models.thinking_capability` holds the PRE-RUN structural record — what
    // the artifact's own chat template says, derived at install or on a later
    // refresh, re-derivable at any time. It carries the artifact scope it was
    // derived for, so a record left behind by different bytes is detected and
    // ignored rather than inherited.
    //
    // `thinking_evidence` holds the opposite kind: a reasoning block a real
    // generation produced on this device. That is not re-derivable, so it gets
    // its own table and cannot be overwritten by a re-derivation of the row —
    // the same separation `compute_evidence` has, and for the same reason.
    //
    // Only POSITIVE observations are ever written. Absence of a thinking block
    // proves nothing (the model may have been asked not to think, or simply
    // did not), so there is no row that means "did not think".
    version: 12,
    sql: `
      ALTER TABLE models ADD COLUMN thinking_capability TEXT;
      CREATE TABLE IF NOT EXISTS thinking_evidence (
        scope_key TEXT PRIMARY KEY,
        model_id TEXT NOT NULL,
        installation_key TEXT NOT NULL,
        backend TEXT NOT NULL,
        backend_label TEXT NOT NULL,
        compute_label TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        marker TEXT NOT NULL,
        thinking_chars INTEGER NOT NULL CHECK(thinking_chars > 0)
      );
      CREATE INDEX IF NOT EXISTS idx_thinking_evidence_model ON thinking_evidence(model_id, observed_at DESC);
    `,
  },
  {
    // The user's own choice for a model whose reasoning channel can be
    // switched: 'on', 'off', or NULL for "whatever the model's own template
    // does", which is what every row starts and stays at until someone picks.
    //
    // A preference, not a derived fact — which is why it is a column of its
    // own beside `thinking_capability` rather than part of it, and why
    // `finalizeModel` / `finalizeBundle` do NOT clear it. Those clear the
    // derived record because a re-download's bytes may say something
    // different; a user's choice about a model is not retracted by
    // re-downloading it. A stale value is harmless on its own: a preference is
    // only ever OFFERED where a switch was read from the artifact, and a
    // template with no such variable ignores it.
    version: 13,
    sql: `
      ALTER TABLE models ADD COLUMN thinking_preference TEXT;
    `,
  },
  {
    // The reasoning block of a turn whose visible answer is NOT the model's
    // own prose — a tool result, a confirm card, a guard's refusal.
    //
    // ## Why this is persisted when `Message.failure` is not
    //
    // `failure` describes a run by process-local ids (session serials, run
    // ids) that mean nothing after a restart, so persisting it would outlive
    // the only thing that gives it meaning. Reasoning is not that: it is the
    // text the user watched stream, it is already persisted verbatim for an
    // ordinary PROSE turn (inside `content`, markers and all), and the only
    // reason a tool turn lost it was that `content` on such a turn is the
    // tool's own sentence. So this column does not decide to store reasoning —
    // that decision was already taken for every prose turn. It stops the same
    // turn's reasoning from surviving a navigation and then vanishing on the
    // next load, which is what was physically observed: a QAIRT Qwen3 0.6B
    // `general_chat` turn showed its 986-character Thinking block, and leaving
    // the conversation and coming back lost it.
    //
    // ## It is display state, and cannot reach a model
    //
    // A sibling of `content`, exactly as `generation` is. Every path that turns
    // messages into a prompt reads `content`, so nothing here can widen the
    // reasoning-replay problem in `docs/BUGS.md` #54 — held by
    // `lib/orchestrator/__tests__/retained-reasoning.test.ts`.
    //
    // Nullable with no default and no backfill: a message written before this
    // column existed has no retained reasoning, and NULL says so. A prose turn
    // also stores NULL, because its reasoning is in `content` already and a
    // second copy would be shown twice.
    version: 14,
    sql: `
      ALTER TABLE messages ADD COLUMN reasoning TEXT;
    `,
  },
  {
    // A conversation's own model choice — the thread routing override — as
    // JSON (`lib/models/thread-routing.ts`): the exact installed provenance,
    // owning backend, pinned compute unit and profile lane, plus how it was
    // chosen. Durable routing INTENT for this conversation only; it is not the
    // global selection (`models.is_active`), not the fallback profile, and not
    // the process-local sticky-fallback claim, and writing it touches none of
    // those.
    //
    // Nullable with no default and no backfill: every existing conversation
    // keeps default routing, which NULL says.
    version: 15,
    sql: `
      ALTER TABLE conversations ADD COLUMN routing_override TEXT;
    `,
  },
  {
    // The USER layer of the frontier provider catalog (`lib/frontier/`,
    // `docs/frontier-provider-catalog.md`). The shipped catalog is typed source
    // data and is not stored here; these tables hold only what the user did:
    //
    //   frontier_provider_overrides  one validated JSON PATCH per shipped
    //                                provider — never a copy of the base
    //                                record, so a catalog update cannot erase a
    //                                user choice and a user choice cannot freeze
    //                                the catalog
    //   frontier_custom_providers    user-created provider records
    //   frontier_custom_models       user-created models, keyed by owner
    //
    // `scope` is 'global' today; a device-specific overlay is PLANNED and fits
    // the same key. Per-conversation routing is NOT a catalog scope — it lives
    // on `conversations.routing_override`.
    //
    // New tables only: no existing row is touched, and an existing install
    // starts with no overrides and no custom records.
    version: 16,
    sql: `
      CREATE TABLE IF NOT EXISTS frontier_provider_overrides (
        scope TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        patch TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (scope, provider_id)
      );
      CREATE TABLE IF NOT EXISTS frontier_custom_providers (
        id TEXT PRIMARY KEY,
        record TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS frontier_custom_models (
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        record TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, model_id)
      );
    `,
  },
  {
    // Where a message came from when it ran BEFORE its conversation existed: a lock-screen
    // turn continued with Open chat (`lib/lockscreen/provenance.ts`). The answer was already
    // generated, the timer already set; this column is how the conversation says so rather
    // than looking like a turn that ran when the chat was opened. Display/diagnostic state,
    // never read into a prompt.
    //
    // Nullable, no default, no backfill: every existing message ran where it is, which NULL
    // says.
    version: 17,
    sql: `
      ALTER TABLE messages ADD COLUMN turn_origin TEXT;
    `,
  },
  {
    // ChatGPT plan (Sign in with ChatGPT) account registrations and their account-scoped
    // model cache. NONSECRET metadata only: access/refresh/ID tokens live in the native
    // Keystore-backed store (`LodnarbSecretStore.kt`), referenced by `credential_ref`. See
    // `lib/chatgpt-plan/profiles.ts` and `docs/chatgpt-plan-oauth.md`.
    //
    // One row per issued client registration. `client_id` is the id OpenAI ISSUED; the
    // initial `dynamic_agent_client` is refused by the CHECK, so it can never be saved as a
    // registration's real id. Two rows may show the same email and are still two
    // registrations. `issuer`/`subject` stay NULL until an ID token has been validated.
    //
    // `last_authorized_host_id` is provenance only: an issued client id may be used from
    // several hosts, so a host change never invalidates a registration.
    //
    // The model cache is a separate account-scoped layer, never the shipped/global catalog.
    // `position` is the server's order. New tables only: no existing row is touched.
    version: 18,
    sql: `
      CREATE TABLE IF NOT EXISTS chatgpt_plan_profiles (
        id TEXT PRIMARY KEY,
        client_id TEXT NOT NULL UNIQUE CHECK (client_id <> 'dynamic_agent_client'),
        issuer TEXT,
        subject TEXT,
        email TEXT,
        display_name TEXT,
        granted_scopes TEXT,
        plan_state TEXT NOT NULL,
        credential_ref TEXT,
        credential_state TEXT NOT NULL,
        access_expires_at INTEGER,
        earliest_refresh_at INTEGER,
        earliest_refresh_at_raw TEXT,
        last_refresh_at INTEGER,
        last_refresh_outcome TEXT,
        last_oauth_outcome TEXT,
        last_oauth_at INTEGER,
        last_revocation_outcome TEXT,
        last_authorized_host_id TEXT,
        selected_model_slug TEXT,
        usage_limited INTEGER NOT NULL DEFAULT 0,
        last_usage_limit_at INTEGER,
        last_error_code TEXT,
        models_status TEXT,
        models_fetched_at INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS chatgpt_plan_models (
        profile_id TEXT NOT NULL,
        position INTEGER NOT NULL,
        slug TEXT NOT NULL,
        display_name TEXT NOT NULL,
        visibility TEXT NOT NULL,
        fetched_at INTEGER NOT NULL,
        PRIMARY KEY (profile_id, slug)
      );
    `,
  },
  {
    // What handled each assistant turn and wrote its text — the deterministic layer, the router,
    // a local or remote model — as JSON (`lib/orchestrator/message-producer.ts`). The sibling of
    // `generation_meta`, which only a model run can fill: a deterministic timer or a
    // router-admitted action had no debug record at all, and could not say whether the router ran.
    // Display/diagnostic state, never read into a prompt. Enumerations and LODNARB-measured timings
    // only; no router output, no tool parameters (those are in `tool_call` already).
    //
    // Nullable, no default, no backfill: a message written before this column existed has no
    // recorded producer, and NULL says so rather than a guess.
    version: 19,
    sql: `
      ALTER TABLE messages ADD COLUMN producer_meta TEXT;
    `,
  },
  {
    // The local diagnostic event log (G24, `lib/diagnostics/event-log.ts`). Operational
    // metadata only — codes, counts, lengths, enums, durations and correlation ids — as a
    // JSON map in `fields`. `content` holds interaction content (a transcript) ONLY while the
    // user's separate content opt-in was live, and is blanked once `content_expires_at` passes.
    // Bounded by age and row count on every write. Never read by anything that decides
    // behaviour, never transmitted. A new table: no existing row is touched.
    version: 20,
    sql: `
      CREATE TABLE IF NOT EXISTS diagnostic_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        at INTEGER NOT NULL,
        process_id TEXT NOT NULL,
        seq INTEGER NOT NULL,
        category TEXT NOT NULL,
        event TEXT NOT NULL,
        outcome TEXT,
        duration_ms INTEGER,
        invocation_id TEXT,
        chain_id TEXT,
        action_id TEXT,
        conversation_id TEXT,
        fields TEXT,
        content TEXT,
        content_expires_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_diagnostic_events_at ON diagnostic_events(at);
    `,
  },
  {
    // G22-M1: an installed GGUF registered a second time for the GenieX llama.cpp
    // lane, over the SAME bytes (`lib/models/geniex-gguf-lane.ts`).
    // `shared_artifact_of` names the llama.cpp row the bytes came from;
    // `gguf_file_type` is `general.file_type` as the file's own metadata declared
    // it. Nullable, no default, no backfill: every existing row is not an
    // alternate registration and nothing has read its metadata, and NULL says
    // exactly that.
    version: 21,
    sql: `
      ALTER TABLE models ADD COLUMN shared_artifact_of TEXT;
      ALTER TABLE models ADD COLUMN gguf_file_type INTEGER;
    `,
  },
  {
    // A conversation's writing mode as JSON (`lib/orchestrator/writing-prompt.ts`). NULL is the
    // normal assistant, which every existing conversation keeps.
    version: 22,
    sql: `
      ALTER TABLE conversations ADD COLUMN writing_mode TEXT;
    `,
  },
  {
    // A conversation's own sampling values as JSON (`lib/llm/chat-sampling.ts`). NULL: none, the
    // user's defaults apply.
    version: 23,
    sql: `
      ALTER TABLE conversations ADD COLUMN sampling TEXT;
    `,
  },
  {
    // A conversation's own instructions as JSON (`lib/orchestrator/prompt-edits.ts`). NULL: none,
    // the user's version for all chats applies, or the default.
    version: 24,
    sql: `
      ALTER TABLE conversations ADD COLUMN prompt TEXT;
    `,
  },
  {
    // The answer being written (`lib/chat/running-answer.ts`), and on a message why it was never
    // finished. NULL: it was.
    version: 25,
    sql: `
      CREATE TABLE IF NOT EXISTS running_answers (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        content TEXT NOT NULL,
        started_at INTEGER NOT NULL,
        saved_at INTEGER NOT NULL
      );
      ALTER TABLE messages ADD COLUMN unfinished TEXT;
    `,
  },
  {
    // Official Music add-on song library (`lib/music/songs.ts`).
    // Stores metadata and byte counts only; raw style, lyrics, and ABC are never logged or reported.
    version: 26,
    sql: `
      CREATE TABLE IF NOT EXISTS music_songs (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        file_path TEXT NOT NULL,
        format TEXT NOT NULL,
        duration_seconds REAL NOT NULL,
        size_bytes INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        device_used TEXT,
        model_id TEXT NOT NULL,
        seed INTEGER NOT NULL,
        steps INTEGER NOT NULL,
        score TEXT NOT NULL,
        guidance REAL,
        fault_count INTEGER NOT NULL DEFAULT 0,
        style_bytes INTEGER NOT NULL DEFAULT 0,
        lyrics_bytes INTEGER NOT NULL DEFAULT 0,
        abc_bytes INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_music_songs_created ON music_songs(created_at DESC);
    `,
  },
];

// Exported for testing. Applies every migration whose version exceeds the DB's
// current user_version, in ascending order, each in its own transaction.
export async function runMigrations(database: SQLite.SQLiteDatabase): Promise<void> {
  const row = await database.getFirstAsync<{ user_version: number }>(
    "PRAGMA user_version",
  );
  let current = row?.user_version ?? 0;
  const maxKnown = MIGRATIONS.reduce((max, m) => Math.max(max, m.version), 0);
  if (current > maxKnown) {
    // Restored or downgraded from a newer app version: never alter or damage the database.
    console.warn(`[db] Database schema v${current} is newer than this app supports (v${maxKnown}); leaving untouched.`);
    return;
  }
  for (const m of MIGRATIONS) {
    if (m.version <= current) continue;
    // Commit schema + version atomically so a crash can't leave a half-applied
    // migration that re-runs on next boot (safe only while migrations are
    // idempotent; future non-idempotent ones depend on this). PRAGMA cannot be
    // parameterized; m.version is a trusted integer literal.
    await database.withTransactionAsync(async () => {
      await database.execAsync(m.sql);
      await database.execAsync(`PRAGMA user_version = ${m.version}`);
    });
    current = m.version;
  }
}

/**
 * Up to 0.4.1.19678 every start of the app lowered the confidence of memories not extracted again for
 * 30 days, and deleted them at 0.1. Every memory is saved with 1, so what is left goes back to that, once.
 */
async function unfadeMemories(database: SQLite.SQLiteDatabase): Promise<void> {
  try {
    if (await database.getFirstAsync("SELECT value FROM config WHERE key = 'memories_unfaded'")) return;
    await database.runAsync("UPDATE memories SET confidence = 1.0 WHERE confidence < 1.0");
    await database.runAsync("INSERT OR REPLACE INTO config (key, value) VALUES ('memories_unfaded', 'true')");
  } catch (err) {
    // The app opens without it, and the next start tries again.
    console.warn("[db] Faded memories could not be restored:", err);
  }
}

/** Diagnostics may SELECT from an established handle, never initialise/migrate it. */
export function getInitializedDatabase(): Pick<SQLite.SQLiteDatabase, "getAllAsync"> | null {
  return db;
}

export async function getDatabase(): Promise<SQLite.SQLiteDatabase> {
  if (db) return db;
  if (dbPromise) return dbPromise;

  dbPromise = (async () => {
    const database = await SQLite.openDatabaseAsync("lodnarb.db");
    await database.execAsync(`
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        conversation_id TEXT NOT NULL,
        role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'tool_result')),
        content TEXT NOT NULL,
        tool_call TEXT,
        tool_result TEXT,
        model_used TEXT,
        latency_ms INTEGER,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_conversation
        ON messages(conversation_id, created_at);

      CREATE TABLE IF NOT EXISTS conversations (
        id TEXT PRIMARY KEY,
        title TEXT,
        message_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_conversations_updated
        ON conversations(updated_at DESC);

      CREATE TABLE IF NOT EXISTS memories (
        id TEXT PRIMARY KEY,
        category TEXT NOT NULL CHECK(category IN ('preference','fact','routine','contact_note','topic_interest')),
        content TEXT NOT NULL,
        source_message_id TEXT,
        confidence REAL DEFAULT 1.0,
        access_count INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        last_accessed INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_memories_confidence
        ON memories(confidence DESC);

      CREATE TABLE IF NOT EXISTS knowledge_files (
        id TEXT PRIMARY KEY,
        filename TEXT NOT NULL,
        file_size INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      INSERT OR IGNORE INTO config (key, value) VALUES ('language', 'it');
      INSERT OR IGNORE INTO config (key, value) VALUES ('confirm_destructive_actions', 'true');
    `);
    await runMigrations(database);
    await unfadeMemories(database);
    db = database;
    return database;
  })().catch((err) => {
    // Reset so future calls can retry instead of returning the rejected promise forever
    dbPromise = null;
    throw err;
  });

  return dbPromise;
}

// On-disk byte size of the database file, for the diagnostics screen.
// expo-sqlite stores databases under documentDirectory/SQLite/.
export async function getDatabaseSizeBytes(): Promise<number> {
  const path = `${FileSystem.documentDirectory}SQLite/lodnarb.db`;
  const info = await FileSystem.getInfoAsync(path);
  return info.exists ? info.size ?? 0 : 0;
}

// --- Messages ---

export async function saveMessage(message: Message): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `INSERT INTO messages (id, conversation_id, role, content, tool_call, tool_result, model_used, latency_ms, generation_meta, reasoning, created_at, turn_origin, producer_meta, unfinished)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    message.id,
    message.conversationId,
    message.role,
    message.content,
    message.toolCall ?? null,
    message.toolResult ?? null,
    message.modelUsed ?? null,
    message.latencyMs ?? null,
    // A turn with no generation behind it (a deterministic answer, a user
    // message) stores NULL — the same thing every message written before this
    // column existed stores, and read back the same way.
    message.generation ? serializeGenerationMetadata(message.generation) : null,
    // Display state for a turn whose `content` is not the model's own prose.
    // Empty is stored as NULL so "nothing to show" has one representation —
    // the same one every row written before this column existed holds.
    message.reasoning || null,
    message.createdAt,
    // NULL for every message that ran where it is (all but continued lock-screen turns).
    message.turnOrigin ? serializeTurnOrigin(message.turnOrigin) : null,
    // NULL for a user message and for every message written before migration 19.
    message.producer ? serializeMessageProducer(message.producer) : null,
    message.unfinished ?? null,
  );
}

// Update a message's tool result after a deferred (confirmed/declined) action.
export async function updateMessageToolResult(
  id: string,
  toolResult: string,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "UPDATE messages SET tool_result = ? WHERE id = ?",
    toolResult,
    id,
  );
}

/** All of a chat, oldest first, or its oldest `limit`. */
export async function getMessages(
  conversationId: string,
  limit = -1,
): Promise<Message[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<
    Message & {
      generationMeta: string | null;
      reasoning: string | null;
      turnOriginRaw?: string | null;
      unfinished?: string | null;
      producerRaw?: string | null;
    }
  >(
    `SELECT id, conversation_id AS conversationId, role, content, tool_call AS toolCall,
            tool_result AS toolResult, model_used AS modelUsed, latency_ms AS latencyMs,
            generation_meta AS generationMeta, reasoning, created_at AS createdAt,
            turn_origin AS turnOriginRaw, producer_meta AS producerRaw, unfinished
     FROM messages
     WHERE conversation_id = ?
     ORDER BY created_at ASC
     LIMIT ?`,
    conversationId,
    limit,
  );
  // The raw column never escapes this function: callers get a parsed object or
  // nothing. A row from before the column existed, a corrupt blob and an
  // envelope version this build predates all land on `undefined` — the message
  // is still whole, and provenance is the part allowed to be missing.
  return rows.map(({ generationMeta, reasoning, turnOriginRaw, producerRaw, unfinished, ...message }) => {
    const generation = parseGenerationMetadata(generationMeta);
    const turnOrigin = parseTurnOrigin(turnOriginRaw);
    const producer = parseMessageProducer(producerRaw);
    // Absent stays absent. A NULL column — an old row, a prose turn, a turn
    // that reasoned not at all — reads back as no `reasoning` key, never as an
    // empty string that a renderer would draw as an empty Thinking block.
    return {
      ...message,
      ...(generation ? { generation } : {}),
      ...(reasoning ? { reasoning } : {}),
      ...(turnOrigin ? { turnOrigin } : {}),
      ...(producer ? { producer } : {}),
      ...(unfinished ? { unfinished } : {}),
    };
  });
}

export interface RunningAnswer {
  id: string;
  conversationId: string;
  content: string;
  startedAt: number;
  savedAt: number;
}

export async function saveRunningAnswer(a: RunningAnswer): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "INSERT OR REPLACE INTO running_answers (id, conversation_id, content, started_at, saved_at) VALUES (?, ?, ?, ?, ?)",
    a.id, a.conversationId, a.content, a.startedAt, a.savedAt,
  );
}

export async function deleteRunningAnswer(id: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("DELETE FROM running_answers WHERE id = ?", id);
}

export async function getRunningAnswers(): Promise<RunningAnswer[]> {
  const d = await getDatabase();
  return d.getAllAsync<RunningAnswer>(
    `SELECT id, conversation_id AS conversationId, content, started_at AS startedAt, saved_at AS savedAt
     FROM running_answers ORDER BY started_at`,
  );
}

/**
 * Files what is left of an answer in its chat. False, and only forgotten, when the finished message
 * is already there (the app ended between the two writes) or the chat was deleted.
 */
export async function turnRunningIntoMessage(
  a: RunningAnswer, as: { content: string; reasoning: string | null; unfinished: string },
): Promise<boolean> {
  const d = await getDatabase();
  let filed = false;
  await d.withTransactionAsync(async () => {
    const { changes } = await d.runAsync(
      `INSERT OR IGNORE INTO messages (id, conversation_id, role, content, reasoning, created_at, unfinished)
       SELECT ?, id, 'assistant', ?, ?, ?, ? FROM conversations WHERE id = ?`,
      a.id, as.content, as.reasoning, a.savedAt, as.unfinished, a.conversationId,
    );
    filed = changes > 0;
    if (filed) await d.runAsync("UPDATE conversations SET message_count = message_count + 1 WHERE id = ?", a.conversationId);
    await d.runAsync("DELETE FROM running_answers WHERE id = ?", a.id);
  });
  return filed;
}

export async function deleteConversation(
  conversationId: string,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "DELETE FROM messages WHERE conversation_id = ?",
    conversationId,
  );
  await d.runAsync(
    "DELETE FROM conversations WHERE id = ?",
    conversationId,
  );
  await d.runAsync("DELETE FROM running_answers WHERE conversation_id = ?", conversationId);
}

// --- Config ---

export async function getConfig(key: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ value: string }>(
    "SELECT value FROM config WHERE key = ?",
    key,
  );
  return row?.value ?? null;
}

export async function setConfig(key: string, value: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "INSERT OR REPLACE INTO config (key, value) VALUES (?, ?)",
    key,
    value,
  );
}

export async function deleteConfig(key: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("DELETE FROM config WHERE key = ?", key);
}

// --- Conversations ---

export async function createConversation(id: string, title?: string): Promise<void> {
  const d = await getDatabase();
  const now = Date.now();
  await d.runAsync(
    // OR IGNORE: a thread model can be chosen for a conversation before its
    // first message, which creates the row early; the lazy first-message
    // creation must then find it rather than fail on the primary key.
    `INSERT OR IGNORE INTO conversations (id, title, message_count, created_at, updated_at)
     VALUES (?, ?, 0, ?, ?)`,
    id,
    title ?? null,
    now,
    now,
  );
}

// A conversation row exists to hold durable state, and only these count:
// messages, the user's own thread model choice, and their other choices for it. History lists the first;
// boot restore and delete-and-switch accept either, because a fresh chat
// pinned to a model before its first message is a draft worth reopening.
// A row with neither — an empty string override reads as none, exactly as
// `parseThreadRouting` reads it — is never restored (`docs/BUGS.md` #82).
// A malformed non-empty override still counts: it restores, hydrates as
// `unreadable`, and Return to default then removes the row.
const HAS_MESSAGES_SQL = "message_count > 0";
const HAS_THREAD_OVERRIDE_SQL = "(routing_override IS NOT NULL AND routing_override <> '')";
/** What the user chose for one conversation, each a JSON column. */
const CHOICE_COLUMNS = ["writing_mode", "sampling", "prompt"] as const;
type ChoiceColumn = (typeof CHOICE_COLUMNS)[number];
const hasChoiceSql = (except?: ChoiceColumn) =>
  `(${CHOICE_COLUMNS.filter((c) => c !== except).map((c) => `(${c} IS NOT NULL AND ${c} <> '')`).join(" OR ")})`;

/**
 * Persist a conversation's FIRST message, creating its row if needed.
 *
 * Safe against Return to default landing at any point in between, with no
 * transaction and no lock: clearing deletes a row only while it has no
 * messages, as ONE statement, so the race is about ordering alone. The row is
 * ensured before the message (so a crash leaves at most an empty row, which
 * nothing restores or lists) and ensured AGAIN after it — once the message
 * exists, no clear can delete the row, so the second ensure is the one that
 * counts if a clear removed the first (`docs/BUGS.md` #82). An override that
 * survived keeps its value: both ensures are OR IGNORE.
 *
 * Not a transaction on purpose: expo-sqlite's `withTransactionAsync` would
 * absorb a concurrent statement into it rather than exclude it, and would
 * collide with any other transaction already open on the connection.
 */
export async function saveFirstMessage(message: Message): Promise<void> {
  await createConversation(message.conversationId);
  await saveMessage(message);
  await createConversation(message.conversationId);
  await touchConversation(message.conversationId);
}

/** The newest one, or `preferred` while it is still there. */
export async function getLatestConversation(preferred: string | null = null): Promise<Conversation | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{
    id: string;
    title: string | null;
    message_count: number;
    created_at: number;
    updated_at: number;
  }>(
    `SELECT id, title, message_count, created_at, updated_at
     FROM conversations
     WHERE ${HAS_MESSAGES_SQL} OR ${HAS_THREAD_OVERRIDE_SQL} OR ${hasChoiceSql()}
     ORDER BY id IS ? DESC, updated_at DESC
     LIMIT 1`,
    preferred,
  );
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    messageCount: row.message_count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getAllConversations(): Promise<Conversation[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    title: string | null;
    message_count: number;
    created_at: number;
    updated_at: number;
  }>(
    `SELECT id, title, message_count, created_at, updated_at
     FROM conversations
     ORDER BY updated_at DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    messageCount: r.message_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
  }));
}

export interface ConversationWithPreview extends Conversation {
  preview: string | null;
}

export async function getAllConversationsWithPreview(): Promise<ConversationWithPreview[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    title: string | null;
    message_count: number;
    created_at: number;
    updated_at: number;
    preview: string | null;
  }>(
    `SELECT c.id, c.title, c.message_count, c.created_at, c.updated_at,
            (SELECT content FROM messages WHERE conversation_id = c.id AND role = 'user' ORDER BY created_at ASC LIMIT 1) as preview
     FROM conversations c
     WHERE c.${HAS_MESSAGES_SQL}
     ORDER BY c.updated_at DESC
     LIMIT 100`,
  );
  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    messageCount: r.message_count,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    preview: r.preview,
  }));
}

export async function updateConversationTitle(
  id: string,
  title: string,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "UPDATE conversations SET title = ?, updated_at = ? WHERE id = ?",
    title,
    Date.now(),
    id,
  );
}

/** A conversation's saved title, or null when it has none (or does not exist). */
export async function getConversationTitle(id: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ title: string | null }>(
    "SELECT title FROM conversations WHERE id = ?",
    id,
  );
  return row?.title ?? null;
}

/**
 * The conversation's stored routing override, raw — or null for default
 * routing (no row, or a NULL column). Parsing and validation belong to
 * `lib/models/thread-routing.parseThreadRouting`, which distinguishes an
 * unreadable value from an absent one.
 */
export async function getConversationRoutingOverride(id: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ routing_override: string | null }>(
    "SELECT routing_override FROM conversations WHERE id = ?",
    id,
  );
  return row?.routing_override ?? null;
}

/**
 * Store (JSON) or remove (null) a conversation's routing override.
 *
 * Storing one creates the conversation row when it does not exist yet — a
 * model can be chosen for a new chat before its first message — without
 * touching `updated_at` of an existing one: choosing a model is not a message.
 *
 * Removing one never creates a row: Return to default on a chat that exists
 * only on screen is a no-op here (`docs/BUGS.md` #82). And a row whose only
 * durable state WAS the override — a draft with no messages — is deleted
 * rather than left behind empty. A row with messages keeps everything but the
 * override; the delete checks the messages table itself as well as the
 * counter, so a drifted `message_count` can never cost a conversation.
 */
export async function setConversationRoutingOverride(
  id: string,
  json: string | null,
): Promise<void> {
  const d = await getDatabase();
  if (json === null) {
    await d.runAsync(
      `DELETE FROM conversations
       WHERE id = ? AND message_count = 0 AND NOT ${hasChoiceSql()}
         AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?)`,
      id,
      id,
    );
    await d.runAsync(
      "UPDATE conversations SET routing_override = NULL WHERE id = ?",
      id,
    );
    return;
  }
  const now = Date.now();
  await d.runAsync(
    `INSERT OR IGNORE INTO conversations (id, title, message_count, created_at, updated_at)
     VALUES (?, NULL, 0, ?, ?)`,
    id,
    now,
    now,
  );
  await d.runAsync(
    "UPDATE conversations SET routing_override = ? WHERE id = ?",
    json,
    id,
  );
}

/** The conversation's stored writing mode, raw, or null for the normal assistant. */
export async function getConversationWritingMode(id: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ writing_mode: string | null }>(
    "SELECT writing_mode FROM conversations WHERE id = ?",
    id,
  );
  return row?.writing_mode ?? null;
}

/** Store or remove one choice of a conversation, under the same row rules as the routing override above. */
async function setConversationChoice(
  column: ChoiceColumn, id: string, json: string | null,
): Promise<void> {
  const d = await getDatabase();
  if (json === null) {
    await d.runAsync(
      `DELETE FROM conversations
       WHERE id = ? AND message_count = 0 AND NOT ${HAS_THREAD_OVERRIDE_SQL} AND NOT ${hasChoiceSql(column)}
         AND NOT EXISTS (SELECT 1 FROM messages WHERE conversation_id = ?)`,
      id,
      id,
    );
  } else {
    const now = Date.now();
    await d.runAsync(
      `INSERT OR IGNORE INTO conversations (id, title, message_count, created_at, updated_at)
       VALUES (?, NULL, 0, ?, ?)`,
      id,
      now,
      now,
    );
  }
  await d.runAsync(`UPDATE conversations SET ${column} = ? WHERE id = ?`, json, id);
}

export const setConversationWritingMode = (id: string, json: string | null): Promise<void> =>
  setConversationChoice("writing_mode", id, json);

export const setConversationSampling = (id: string, json: string | null): Promise<void> =>
  setConversationChoice("sampling", id, json);

export const setConversationPrompt = (id: string, json: string | null): Promise<void> =>
  setConversationChoice("prompt", id, json);

/** The conversation's own instructions, raw, or null for none. */
export async function getConversationPrompt(id: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ prompt: string | null }>("SELECT prompt FROM conversations WHERE id = ?", id);
  return row?.prompt ?? null;
}

/** The conversation's own sampling values, raw, or null for none. */
export async function getConversationSampling(id: string): Promise<string | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ sampling: string | null }>("SELECT sampling FROM conversations WHERE id = ?", id);
  return row?.sampling ?? null;
}

export async function touchConversation(id: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "UPDATE conversations SET message_count = message_count + 1, updated_at = ? WHERE id = ?",
    Date.now(),
    id,
  );
}

// --- Memories ---

export async function saveMemory(memory: {
  id: string;
  category: Memory["category"];
  content: string;
  sourceMessageId?: string;
  confidence?: number;
}): Promise<void> {
  const d = await getDatabase();
  const now = Date.now();
  await d.runAsync(
    `INSERT OR REPLACE INTO memories (id, category, content, source_message_id, confidence, access_count, created_at, last_accessed)
     VALUES (?, ?, ?, ?, ?, 0, ?, ?)`,
    memory.id,
    memory.category,
    memory.content,
    memory.sourceMessageId ?? null,
    memory.confidence ?? 1.0,
    now,
    now,
  );
}

export async function getAllMemories(): Promise<Memory[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    category: Memory["category"];
    content: string;
    source_message_id: string | null;
    confidence: number;
    access_count: number;
    created_at: number;
    last_accessed: number;
  }>(
    `SELECT id, category, content, source_message_id, confidence, access_count, created_at, last_accessed
     FROM memories
     ORDER BY confidence DESC, last_accessed DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    content: r.content,
    sourceMessageId: r.source_message_id,
    confidence: r.confidence,
    accessCount: r.access_count,
    createdAt: r.created_at,
    lastAccessed: r.last_accessed,
  }));
}

export async function getTopMemories(limit = 15): Promise<Memory[]> {
  const d = await getDatabase();
  const now = Date.now();
  const rows = await d.getAllAsync<{
    id: string;
    category: Memory["category"];
    content: string;
    source_message_id: string | null;
    confidence: number;
    access_count: number;
    created_at: number;
    last_accessed: number;
  }>(
    `SELECT id, category, content, source_message_id, confidence, access_count, created_at, last_accessed
     FROM memories
     ORDER BY (confidence * (1.0 + access_count * 0.1) * (1.0 / (1.0 + (? - last_accessed) / 2592000000.0))) DESC
     LIMIT ?`,
    now,
    limit,
  );
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    content: r.content,
    sourceMessageId: r.source_message_id,
    confidence: r.confidence,
    accessCount: r.access_count,
    createdAt: r.created_at,
    lastAccessed: r.last_accessed,
  }));
}

export async function bumpMemoryAccess(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const d = await getDatabase();
  const placeholders = ids.map(() => "?").join(",");
  await d.runAsync(
    `UPDATE memories SET access_count = access_count + 1, last_accessed = ? WHERE id IN (${placeholders})`,
    Date.now(),
    ...ids,
  );
}

export async function findMemoryByContent(content: string): Promise<Memory | null> {
  const d = await getDatabase();
  // Simple substring search — enough for dedup
  const row = await d.getFirstAsync<{
    id: string;
    category: Memory["category"];
    content: string;
    source_message_id: string | null;
    confidence: number;
    access_count: number;
    created_at: number;
    last_accessed: number;
  }>(
    `SELECT id, category, content, source_message_id, confidence, access_count, created_at, last_accessed
     FROM memories
     WHERE content = ?
     LIMIT 1`,
    content,
  );
  if (!row) return null;
  return {
    id: row.id,
    category: row.category,
    content: row.content,
    sourceMessageId: row.source_message_id,
    confidence: row.confidence,
    accessCount: row.access_count,
    createdAt: row.created_at,
    lastAccessed: row.last_accessed,
  };
}

/** Only for the owner's own "delete": nothing in the app removes a memory by itself. */
export async function deleteMemory(id: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("DELETE FROM memories WHERE id = ?", id);
}

/**
 * A stored memory plus whatever is known about the turn that produced it.
 *
 * Every provenance field is nullable, and each nullability is a different
 * fact rather than a shrug:
 *
 *   sourceMessageId === null   the memory was written without a source — a row
 *                              from before the extraction queue carried message
 *                              ids, or one whose turn the batch could not
 *                              attribute.
 *   sourceMessageId set, but   the message is gone. Deleting a conversation
 *   the joined fields null     deletes its messages; the memory it produced
 *                              outlives them on purpose, because the fact is
 *                              still true.
 *
 * The screen distinguishes the two and shows neither as a guess. Nothing is
 * backfilled: a memory with no source has none, and saying otherwise would put
 * an invented origin in front of the user.
 */
export interface MemoryWithSource extends Memory {
  sourceConversationId: string | null;
  sourceConversationTitle: string | null;
  /** The user's own words in the turn the fact came from. */
  sourceText: string | null;
  sourceCreatedAt: number | null;
}

/**
 * Every stored memory, newest first, for the Memory screen.
 *
 * Deliberately NOT `getAllMemories` with a join bolted on. That one exists to
 * feed dedup; this one is the user looking at their own data. Neither hides
 * anything that is on disk.
 *
 * Newest first because the reason to open this screen is almost always a
 * memory LODNARB has just got wrong.
 */
export async function listMemoriesWithSource(): Promise<MemoryWithSource[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    category: Memory["category"];
    content: string;
    source_message_id: string | null;
    confidence: number;
    access_count: number;
    created_at: number;
    last_accessed: number;
    source_conversation_id: string | null;
    source_conversation_title: string | null;
    source_text: string | null;
    source_created_at: number | null;
  }>(
    `SELECT m.id, m.category, m.content, m.source_message_id, m.confidence,
            m.access_count, m.created_at, m.last_accessed,
            src.conversation_id AS source_conversation_id,
            src.content         AS source_text,
            src.created_at      AS source_created_at,
            conv.title          AS source_conversation_title
       FROM memories m
       LEFT JOIN messages src ON src.id = m.source_message_id
       LEFT JOIN conversations conv ON conv.id = src.conversation_id
      ORDER BY m.created_at DESC, m.id DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    category: r.category,
    content: r.content,
    sourceMessageId: r.source_message_id,
    confidence: r.confidence,
    accessCount: r.access_count,
    createdAt: r.created_at,
    lastAccessed: r.last_accessed,
    sourceConversationId: r.source_conversation_id ?? null,
    sourceConversationTitle: r.source_conversation_title ?? null,
    sourceText: r.source_text ?? null,
    sourceCreatedAt: r.source_created_at ?? null,
  }));
}

/**
 * Replace one memory's text, in place.
 *
 * `UPDATE ... WHERE id` rather than the `INSERT OR REPLACE` that `saveMemory`
 * uses, and the difference matters: REPLACE is a delete plus an insert, so it
 * would reset `created_at`, `access_count` and `source_message_id` to whatever
 * the caller happened to pass — silently discarding the provenance the screen
 * is showing right next to the field being edited. The identity, the category
 * and the source survive an edit untouched; only the words change.
 *
 * The ranking columns (`confidence`, `access_count`, `last_accessed`) are left
 * alone too. An edit is the user fixing the wording of a fact, not the fact
 * being used, and bumping them here would quietly re-rank which memories reach
 * the prompt.
 *
 * Content is validated by the caller (memory-manager.editMemory); this is the
 * write, not the policy.
 */
export async function updateMemoryContent(
  id: string,
  content: string,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "UPDATE memories SET content = ? WHERE id = ?",
    content,
    id,
  );
}

// --- Knowledge Files ---

export async function saveKnowledgeFile(file: {
  id: string;
  filename: string;
  fileSize: number;
}): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `INSERT INTO knowledge_files (id, filename, file_size, created_at)
     VALUES (?, ?, ?, ?)`,
    file.id,
    file.filename,
    file.fileSize,
    Date.now(),
  );
}

export async function getKnowledgeFiles(): Promise<KnowledgeFile[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    filename: string;
    file_size: number;
    created_at: number;
  }>(
    `SELECT id, filename, file_size, created_at
     FROM knowledge_files
     ORDER BY created_at ASC`,
  );
  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    fileSize: r.file_size,
    createdAt: r.created_at,
  }));
}

export async function deleteKnowledgeFile(id: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("DELETE FROM knowledge_files WHERE id = ?", id);
}

// --- Documents & chunks (RAG) ---

// Embeddings persist as raw little-endian float32 bytes in a BLOB column. These
// helpers copy through fresh buffers so a Float32Array view is always valid,
// regardless of the source array's byteOffset/alignment.
function f32ToBytes(vec: Float32Array): Uint8Array {
  return new Uint8Array(vec.buffer, vec.byteOffset, vec.byteLength).slice();
}

function bytesToF32(bytes: Uint8Array): Float32Array {
  const copy = bytes.slice(); // fresh, 0-offset buffer → safe Float32Array view
  return new Float32Array(copy.buffer, 0, Math.floor(copy.byteLength / 4));
}

export async function saveDocument(doc: {
  id: string;
  filename: string;
  mime?: string | null;
  sizeBytes: number;
  chunkCount: number;
}): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `INSERT OR REPLACE INTO documents (id, filename, mime, size_bytes, chunk_count, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
    doc.id,
    doc.filename,
    doc.mime ?? null,
    doc.sizeBytes,
    doc.chunkCount,
    Date.now(),
  );
}

export async function saveChunks(
  chunks: {
    id: string;
    documentId: string;
    ordinal: number;
    text: string;
    tokenCount: number;
    embedding: Float32Array;
  }[],
): Promise<void> {
  if (chunks.length === 0) return;
  const d = await getDatabase();
  const now = Date.now();
  await d.withTransactionAsync(async () => {
    for (const c of chunks) {
      await d.runAsync(
        `INSERT OR REPLACE INTO chunks (id, document_id, ordinal, text, token_count, embedding, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        c.id,
        c.documentId,
        c.ordinal,
        c.text,
        c.tokenCount,
        f32ToBytes(c.embedding),
        now,
      );
    }
  });
}

export async function getDocuments(): Promise<DocumentRecord[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    filename: string;
    mime: string | null;
    size_bytes: number;
    chunk_count: number;
    created_at: number;
  }>(
    `SELECT id, filename, mime, size_bytes, chunk_count, created_at
     FROM documents ORDER BY created_at DESC`,
  );
  return rows.map((r) => ({
    id: r.id,
    filename: r.filename,
    mime: r.mime,
    sizeBytes: r.size_bytes,
    chunkCount: r.chunk_count,
    createdAt: r.created_at,
  }));
}

// Deletes a document and its chunks atomically.
export async function deleteDocument(id: string): Promise<void> {
  const d = await getDatabase();
  await d.withTransactionAsync(async () => {
    await d.runAsync("DELETE FROM chunks WHERE document_id = ?", id);
    await d.runAsync("DELETE FROM documents WHERE id = ?", id);
  });
}

// Loads every embedded chunk for the brute-force cosine retriever. Personal-scale
// corpora (dozens of docs, a few thousand chunks) fit comfortably in memory.
export async function getAllChunks(): Promise<StoredChunk[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    document_id: string;
    ordinal: number;
    text: string;
    embedding: Uint8Array | null;
  }>(`SELECT id, document_id, ordinal, text, embedding FROM chunks`);
  const out: StoredChunk[] = [];
  for (const r of rows) {
    if (!r.embedding) continue;
    out.push({
      id: r.id,
      documentId: r.document_id,
      ordinal: r.ordinal,
      text: r.text,
      embedding: bytesToF32(r.embedding),
    });
  }
  return out;
}

// --- MCP clients (Fase 6) ---

export interface McpClientRow {
  id: string;
  name: string;
  token: string;
  created_at: number;
  last_seen: number | null;
}

export async function insertMcpClient(row: McpClientRow): Promise<void> {
  const db = await getDatabase();
  await db.runAsync(
    "INSERT INTO mcp_clients (id, name, token, created_at, last_seen) VALUES (?, ?, ?, ?, ?)",
    [row.id, row.name, row.token, row.created_at, row.last_seen],
  );
}

export async function selectMcpClients(): Promise<McpClientRow[]> {
  const db = await getDatabase();
  return db.getAllAsync<McpClientRow>(
    "SELECT id, name, token, created_at, last_seen FROM mcp_clients ORDER BY created_at DESC",
  );
}

export async function deleteMcpClient(id: string): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("DELETE FROM mcp_clients WHERE id = ?", [id]);
}

export async function touchMcpClient(token: string, at: number): Promise<void> {
  const db = await getDatabase();
  await db.runAsync("UPDATE mcp_clients SET last_seen = ? WHERE token = ?", [at, token]);
}

// ── Pending memory extractions ───────────────────────────────────────────

/** One user turn awaiting memory extraction. */
export interface PendingExtraction {
  id: string;
  conversationId: string;
  messageId: string;
  userText: string;
  lang: string;
  attempts: number;
  createdAt: number;
}

/**
 * Record that a turn is owed an extraction pass.
 *
 * Idempotent on `message_id`: re-enqueueing the same turn is a no-op rather
 * than a second row, so a caller may retry without checking first. `DO NOTHING`
 * rather than `REPLACE` on purpose — a row that already exists may have a
 * non-zero `attempts`, and replacing it would reset the poison-row bound.
 */
export async function enqueuePendingExtraction(entry: {
  id: string;
  conversationId: string;
  messageId: string;
  userText: string;
  lang: string;
}): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `INSERT INTO pending_extractions
       (id, conversation_id, message_id, user_text, lang, attempts, created_at)
     VALUES (?, ?, ?, ?, ?, 0, ?)
     ON CONFLICT(message_id) DO NOTHING`,
    entry.id,
    entry.conversationId,
    entry.messageId,
    entry.userText,
    entry.lang,
    Date.now(),
  );
}

/**
 * Turns still owed an extraction, oldest first, excluding rows that have failed
 * too often to be worth another pass.
 */
export async function getPendingExtractions(
  maxAttempts: number,
  limit: number,
): Promise<PendingExtraction[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<{
    id: string;
    conversation_id: string;
    message_id: string;
    user_text: string;
    lang: string;
    attempts: number;
    created_at: number;
  }>(
    `SELECT id, conversation_id, message_id, user_text, lang, attempts, created_at
       FROM pending_extractions
      WHERE attempts < ?
      ORDER BY created_at ASC
      LIMIT ?`,
    maxAttempts,
    limit,
  );
  return rows.map((r) => ({
    id: r.id,
    conversationId: r.conversation_id,
    messageId: r.message_id,
    userText: r.user_text,
    lang: r.lang,
    attempts: r.attempts,
    createdAt: r.created_at,
  }));
}

/**
 * Drop rows whose results are durably stored.
 *
 * Called only AFTER the memories have been written, so a crash in between
 * leaves the rows in place and the pass runs again. That replay is safe because
 * saving deduplicates by content — a repeated fact bumps the existing memory
 * instead of adding a second one.
 */
export async function clearPendingExtractions(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const d = await getDatabase();
  const placeholders = ids.map(() => "?").join(",");
  await d.runAsync(
    `DELETE FROM pending_extractions WHERE id IN (${placeholders})`,
    ...ids,
  );
}

/** Count a failed pass against these rows, so a poison turn cannot loop. */
export async function bumpPendingExtractionAttempts(
  ids: string[],
): Promise<void> {
  if (ids.length === 0) return;
  const d = await getDatabase();
  const placeholders = ids.map(() => "?").join(",");
  await d.runAsync(
    `UPDATE pending_extractions SET attempts = attempts + 1 WHERE id IN (${placeholders})`,
    ...ids,
  );
}

/** How many turns are waiting. Used by diagnostics and the startup drain. */
export async function countPendingExtractions(): Promise<number> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ n: number }>(
    "SELECT COUNT(*) AS n FROM pending_extractions",
  );
  return row?.n ?? 0;
}
