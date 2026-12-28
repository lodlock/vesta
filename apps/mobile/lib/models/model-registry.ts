// The installed-model registry: typed CRUD over the `models` SQLite table.
// This table is the single source of truth for which models exist and which one
// is active, replacing the old bare `model_path` config key.

import * as FileSystem from "expo-file-system/legacy";
import { v4 as uuid } from "uuid";
import { getDatabase, getInitializedDatabase, getConfig, setConfig } from "../storage/database";
import {
  parseThinkingRecord,
  serializeThinkingRecord,
  type ThinkingStructuralRecord,
  parseThinkingPreference,
} from "./thinking-capability";
import type {
  BundleFile,
  DownloadStatus,
  InstalledModel,
  ModelArtifact,
  ModelBackendId,
  ModelRole,
  ModelTrust,
} from "./types";

interface ModelRow {
  id: string;
  display_name: string;
  hf_repo: string | null;
  hf_file: string | null;
  file_path: string;
  quant: string | null;
  size_bytes: number;
  min_ram_mb: number | null;
  chat_template: string | null;
  context_size: number;
  role: ModelRole;
  state: DownloadStatus;
  resume_token: string | null;
  sha256: string | null;
  trust: ModelTrust | null;
  backend: ModelBackendId | null;
  artifact: ModelArtifact | null;
  target_soc: string | null;
  runtime_version: string | null;
  runtime_model_name: string | null;
  tokenizer_path: string | null;
  bundle_files: string | null;
  chipset_override: number | null;
  thinking_capability: string | null;
  thinking_preference: string | null;
  shared_artifact_of: string | null;
  gguf_file_type: number | null;
  is_active: number;
  created_at: number;
}

function mapRow(r: ModelRow): InstalledModel {
  return {
    id: r.id,
    displayName: r.display_name,
    hfRepo: r.hf_repo,
    hfFile: r.hf_file,
    filePath: r.file_path,
    quant: r.quant,
    sizeBytes: r.size_bytes,
    minRamMb: r.min_ram_mb,
    chatTemplate: r.chat_template,
    contextSize: r.context_size,
    role: r.role,
    state: r.state,
    resumeToken: r.resume_token,
    sha256: r.sha256,
    // A row written before migration v4 has no trust value; "unverified" is the
    // honest reading of it, never an optimistic default.
    trust: r.trust ?? "unverified",
    // Likewise pre-v5: everything that existed then was a GGUF on llama.cpp.
    backend: r.backend ?? "llama_cpp",
    artifact: r.artifact ?? "gguf",
    targetSoc: r.target_soc,
    runtimeVersion: r.runtime_version,
    runtimeModelName: r.runtime_model_name,
    tokenizerPath: r.tokenizer_path,
    bundleFiles: parseBundleFiles(r.bundle_files),
    // Pre-v10 rows have no value, and absent means nothing was overridden.
    chipsetOverride: r.chipset_override === 1,
    // Pre-v12 rows, and rows nothing has probed, read as null. A malformed or
    // foreign-version value also reads as null — never as an answer.
    thinking: parseThinkingRecord(r.thinking_capability),
    // Pre-v13 rows, and every row nobody has chosen for, read as null — the
    // model's own default. An unrecognised value reads as null too: a
    // preference nothing can honour is not a preference.
    thinkingPreference: parseThinkingPreference(r.thinking_preference),
    // Pre-v21 rows have neither; absent means "not an alternate registration".
    sharedArtifactOf: r.shared_artifact_of ?? null,
    ggufFileType: r.gguf_file_type ?? null,
    isActive: r.is_active === 1,
    createdAt: r.created_at,
  };
}

const SELECT =
  `SELECT id, display_name, hf_repo, hf_file, file_path, quant, size_bytes,
          min_ram_mb, chat_template, context_size, role, state, resume_token,
          sha256, trust, backend, artifact, target_soc, runtime_version,
          runtime_model_name, tokenizer_path, bundle_files, chipset_override,
          thinking_capability, thinking_preference, shared_artifact_of, gguf_file_type,
          is_active, created_at FROM models`;

// Bundle manifests are stored as JSON. A corrupt value must not take the whole
// model list down with it — an unreadable manifest reads as "no bundle", which
// the integrity check then treats as nothing to verify rather than as a pass.
function parseBundleFiles(raw: string | null): BundleFile[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (f): f is BundleFile => !!f && typeof f.path === "string",
    );
  } catch {
    return [];
  }
}

export interface NewModel {
  id?: string;
  displayName: string;
  hfRepo?: string | null;
  hfFile?: string | null;
  filePath: string;
  quant?: string | null;
  sizeBytes?: number;
  minRamMb?: number | null;
  chatTemplate?: string | null;
  contextSize?: number;
  role?: ModelRole;
  state?: DownloadStatus;
  resumeToken?: string | null;
  sha256?: string | null;
  trust?: ModelTrust;
  backend?: ModelBackendId;
  artifact?: ModelArtifact;
  targetSoc?: string | null;
  runtimeVersion?: string | null;
  runtimeModelName?: string | null;
  tokenizerPath?: string | null;
  bundleFiles?: BundleFile[];
  chipsetOverride?: boolean;
  thinking?: ThinkingStructuralRecord | null;
  sharedArtifactOf?: string | null;
  ggufFileType?: number | null;
}

export async function insertModel(m: NewModel): Promise<InstalledModel> {
  const d = await getDatabase();
  const id = m.id ?? uuid();
  const now = Date.now();
  await d.runAsync(
    `INSERT INTO models
       (id, display_name, hf_repo, hf_file, file_path, quant, size_bytes,
        min_ram_mb, chat_template, context_size, role, state, resume_token,
        sha256, trust, backend, artifact, target_soc, runtime_version,
        runtime_model_name, tokenizer_path, bundle_files, chipset_override,
        thinking_capability, shared_artifact_of, gguf_file_type, is_active, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
    id,
    m.displayName,
    m.hfRepo ?? null,
    m.hfFile ?? null,
    m.filePath,
    m.quant ?? null,
    m.sizeBytes ?? 0,
    m.minRamMb ?? null,
    m.chatTemplate ?? null,
    m.contextSize ?? 4096,
    m.role ?? "primary",
    m.state ?? "downloading",
    m.resumeToken ?? null,
    m.sha256 ?? null,
    m.trust ?? "unverified",
    m.backend ?? "llama_cpp",
    m.artifact ?? "gguf",
    m.targetSoc ?? null,
    m.runtimeVersion ?? null,
    m.runtimeModelName ?? null,
    m.tokenizerPath ?? null,
    m.bundleFiles && m.bundleFiles.length > 0
      ? JSON.stringify(m.bundleFiles)
      : null,
    m.chipsetOverride ? 1 : 0,
    m.thinking ? serializeThinkingRecord(m.thinking) : null,
    m.sharedArtifactOf ?? null,
    m.ggufFileType ?? null,
    now,
  );
  const row = await d.getFirstAsync<ModelRow>(`${SELECT} WHERE id = ?`, id);
  return mapRow(row!);
}

export async function listInstalled(): Promise<InstalledModel[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<ModelRow>(
    `${SELECT} ORDER BY is_active DESC, created_at DESC`,
  );
  return rows.map(mapRow);
}

/** No opening, migration, legacy backfill or writes. Null means not established. */
export async function listInstalledForDiagnostics(): Promise<InstalledModel[] | null> {
  const d = getInitializedDatabase();
  if (!d) return null;
  const rows = await d.getAllAsync<ModelRow>(`${SELECT} ORDER BY is_active DESC, created_at DESC`);
  return rows.map(mapRow);
}

export async function getModelById(id: string): Promise<InstalledModel | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<ModelRow>(`${SELECT} WHERE id = ?`, id);
  return row ? mapRow(row) : null;
}

export async function getActiveModel(): Promise<InstalledModel | null> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<ModelRow>(
    `${SELECT} WHERE is_active = 1 AND state = 'ready' LIMIT 1`,
  );
  return row ? mapRow(row) : null;
}

export async function setModelState(
  id: string,
  state: DownloadStatus,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("UPDATE models SET state = ? WHERE id = ?", state, id);
}

export async function setResumeToken(
  id: string,
  token: string | null,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("UPDATE models SET resume_token = ? WHERE id = ?", token, id);
}

// Called when a download verifies & commits: record final size/hash/path and
// mark it ready.
//
// `trust` is written unconditionally (not COALESCEd): it is a statement about
// the bytes now on disk, so leaving a previous value in place would let a
// re-download inherit a claim that no longer applies. `sha256` keeps its
// COALESCE so a commit that carries no digest doesn't erase the expected one
// the insert recorded — read it together with `trust`, never alone.
export async function finalizeModel(
  id: string,
  fields: {
    filePath?: string;
    sizeBytes?: number;
    sha256?: string | null;
    chatTemplate?: string | null;
    trust?: ModelTrust;
  },
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models
       SET state = 'ready', resume_token = NULL,
           file_path = COALESCE(?, file_path),
           size_bytes = COALESCE(?, size_bytes),
           sha256 = COALESCE(?, sha256),
           chat_template = COALESCE(?, chat_template),
           thinking_capability = NULL,
           trust = ?
     WHERE id = ?`,
    fields.filePath ?? null,
    fields.sizeBytes ?? null,
    fields.sha256 ?? null,
    fields.chatTemplate ?? null,
    fields.trust ?? "unverified",
    id,
  );
}

/**
 * G22-M2: records what a GGUF's OWN metadata declared about its quantization
 * (`general.file_type`, and the label this build knows it by, or null).
 *
 * Written for a row a quantization-specific catalog entry depends on, once the
 * file has been read. `quant` is overwritten on purpose: until now it held the
 * catalog's label, which is a claim about the file, and the metadata is the
 * file's own answer.
 */
export async function setModelGgufMetadata(
  id: string,
  fileType: number | null,
  quant: string | null,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models SET gguf_file_type = ?, quant = ? WHERE id = ?`,
    fileType,
    quant,
    id,
  );
}

/**
 * Hands a GGUF row that GenieX ran to the BigMoE engine (lib/bigmoe/takeover.ts). The same row and
 * the same bytes: size, digest, trust, source and selection stay. What only GenieX used goes.
 */
export async function moveToBigMoe(
  id: string,
  to: { displayName: string; filePath: string; quant: string | null; fileType: number | null },
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models SET backend = 'bigmoe', display_name = ?, file_path = ?, quant = ?, gguf_file_type = ?,
            runtime_model_name = NULL, tokenizer_path = NULL, bundle_files = NULL, target_soc = NULL,
            runtime_version = NULL, chipset_override = 0
      WHERE id = ? AND backend = 'geniex_llama_cpp'`,
    to.displayName, to.filePath, to.quant, to.fileType, id,
  );
}

/** The engine that runs a GGUF entry of its own. An entry that shares another's file keeps its engine. */
export async function setGgufEngine(id: string, to: "llama_cpp" | "bigmoe"): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models SET backend = ? WHERE id = ? AND backend IN ('llama_cpp', 'bigmoe') AND artifact = 'gguf' AND shared_artifact_of IS NULL`,
    to, id,
  );
}

/** A chat, or the list of fallbacks, names this entry together with its engine. */
export async function isPinnedModel(id: string): Promise<boolean> {
  const d = await getDatabase();
  const row = await d.getFirstAsync<{ n: number }>(
    `SELECT (SELECT COUNT(*) FROM conversations WHERE instr(routing_override, ?) > 0) +
            (SELECT COUNT(*) FROM config WHERE key = 'fallback_profile_v1' AND instr(value, ?) > 0) AS n`,
    `"${id}"`, `"${id}"`,
  );
  return (row?.n ?? 0) > 0;
}

/**
 * Commits a downloaded NPU bundle: the paths the runtime resolved, the measured
 * total size, and the per-file manifest.
 *
 * Separate from finalizeModel() rather than another optional argument on it,
 * because the two record DIFFERENT things. finalizeModel writes one file's
 * digest and a trust level derived from an upstream or user-supplied checksum.
 * A bundle has neither: Qualcomm publishes no digest for these assets, so
 * `sha256` stays null (there is no single file to have one) and `trust` is
 * fixed at `user_supplied_baseline` — real sizes and digests for the small
 * files, recorded at install, proving integrity from here onwards and nothing
 * about provenance. Writing that constant here rather than accepting it as a
 * parameter is deliberate: no caller should be able to claim more.
 */
export async function finalizeBundle(
  id: string,
  fields: {
    filePath: string;
    tokenizerPath: string | null;
    sizeBytes: number;
    bundleFiles: BundleFile[];
  },
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models
       SET state = 'ready', resume_token = NULL,
           file_path = ?, tokenizer_path = ?, size_bytes = ?,
           bundle_files = ?, sha256 = NULL, trust = 'user_supplied_baseline',
           thinking_capability = NULL
     WHERE id = ?`,
    fields.filePath,
    fields.tokenizerPath,
    fields.sizeBytes,
    fields.bundleFiles.length > 0 ? JSON.stringify(fields.bundleFiles) : null,
    id,
  );
}

/**
 * Records what the artifact's own metadata says about a reasoning channel.
 *
 * Written UNCONDITIONALLY, like `trust` and for the same reason: it is a
 * statement about the bytes on disk right now, so a re-derivation that could
 * read nothing must replace a previous answer rather than leave it standing.
 * `null` therefore means "nothing is claimed", not "keep what was there".
 *
 * It does not touch `thinking_evidence`. A reasoning block a real generation
 * produced is not something a metadata read can confirm or retract, so the two
 * never write to each other's storage.
 */
export async function setModelThinkingCapability(
  id: string,
  record: ThinkingStructuralRecord | null,
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    "UPDATE models SET thinking_capability = ? WHERE id = ?",
    record ? serializeThinkingRecord(record) : null,
    id,
  );
}

// The user's ON/OFF reasoning choice is READ here (mapRow) and written in
// `lib/storage/thinking-preference-store.ts`, which the generation path can
// import without pulling in this module's installer dependencies. One parser
// serves both, so the UI and a turn cannot disagree about what is stored.

// Records the outcome of an on-demand integrity re-check (Models → Verify).
//
// `state` is part of it because verification is also the way BACK: a row marked
// errored by a failed load, or by a size that no longer matched, is provably
// fine once its bytes hash to the digest its repo publishes, and should become
// usable again without re-downloading gigabytes. `sizeBytes` likewise — a stale
// recorded size is exactly what sends a healthy model to 'error'.
export async function setModelIntegrity(
  id: string,
  fields: {
    sha256?: string | null;
    trust?: ModelTrust;
    state?: DownloadStatus;
    sizeBytes?: number;
  },
): Promise<void> {
  const d = await getDatabase();
  await d.runAsync(
    `UPDATE models
       SET sha256 = COALESCE(?, sha256),
           trust = COALESCE(?, trust),
           state = COALESCE(?, state),
           size_bytes = COALESCE(?, size_bytes)
     WHERE id = ?`,
    fields.sha256 ?? null,
    fields.trust ?? null,
    fields.state ?? null,
    fields.sizeBytes ?? null,
    id,
  );
}

export async function setActiveModel(id: string): Promise<void> {
  const d = await getDatabase();
  await d.withTransactionAsync(async () => {
    await d.runAsync("UPDATE models SET is_active = 0 WHERE is_active = 1");
    await d.runAsync("UPDATE models SET is_active = 1 WHERE id = ?", id);
  });
  // Write-only: nothing reads this key. `models.is_active` is the selection —
  // getActiveModel() asks for it and nothing else. Kept as a breadcrumb for
  // recovery by hand, and deliberately NOT mirrored by clearActiveModel(),
  // which would give it a meaning it does not have.
  await setConfig("active_model_id", id);
}

/**
 * Deselect whatever is active, without choosing a replacement.
 *
 * The persistent half of an explicit Unload: `is_active = 0` is what stops
 * chat-store's ensureModelLoaded() — which reads getActiveModel() and nothing
 * else — from loading the model straight back on the next focus or launch. So
 * an unload survives a restart, which is what makes the in-memory-only
 * runtimeFault safe: a fresh process has no native session AND nothing to
 * auto-load into one.
 */
export async function clearActiveModel(): Promise<void> {
  const d = await getDatabase();
  await d.withTransactionAsync(async () => {
    await d.runAsync("UPDATE models SET is_active = 0 WHERE is_active = 1");
  });
}

/**
 * The other rows that name the same file as `model`, by exact `file_path`.
 *
 * The deletion rule for shared bytes (G22-M1): a file is unlinked only when no
 * remaining row names it. Exact string equality on purpose — every row that
 * shares bytes was written by copying the path, and a looser match (basename,
 * case folding) is how an unrelated file would be protected or, worse, not.
 */
export async function otherRowsNamingFile(model: Pick<InstalledModel, "id" | "filePath">): Promise<InstalledModel[]> {
  const d = await getDatabase();
  const rows = await d.getAllAsync<ModelRow>(`${SELECT} WHERE file_path = ? AND id <> ?`, model.filePath, model.id);
  return rows.map(mapRow);
}

export async function removeModel(id: string): Promise<void> {
  const d = await getDatabase();
  await d.runAsync("DELETE FROM models WHERE id = ?", id);
}

// One-time backfill: if there are no model rows but a legacy `model_path` config
// points at an existing file, register it as a ready+active model so existing
// installs keep their model after the upgrade.
export async function ensureLegacyMigration(): Promise<void> {
  const existing = await listInstalled();
  if (existing.length > 0) return;

  const legacyPath = await getConfig("model_path");
  if (!legacyPath) return;

  const info = await FileSystem.getInfoAsync(legacyPath);
  if (!info.exists) return;

  const fileName = legacyPath.split("/").pop() || "model.gguf";
  const model = await insertModel({
    displayName: fileName.replace(/\.gguf$/i, ""),
    filePath: legacyPath,
    hfFile: fileName,
    sizeBytes: info.size ?? 0,
    contextSize: 4096,
    role: "primary",
    state: "ready",
    // Adopted from a legacy config key: nothing ever hashed it.
    trust: "unverified",
  });
  await setActiveModel(model.id);
}
