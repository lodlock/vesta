// Zustand store for the model manager. Coordinates the catalog, HuggingFace
// download, the SQLite registry, and llama.rn (load/unload), and exposes live
// download progress to the Models screen.

import { create } from "zustand";
import * as FileSystem from "expo-file-system/legacy";
import type {
  CatalogModel,
  DownloadProgress,
  InstalledModel,
  ModelArtifact,
  ModelRole,
  ModelTrust,
} from "../models/types";
import {
  listInstalled,
  getModelById,
  getActiveModel,
  insertModel,
  setModelState,
  setResumeToken,
  finalizeModel,
  finalizeBundle,
  setModelIntegrity,
  setActiveModel,
  clearActiveModel,
  removeModel,
  setModelThinkingCapability,
  otherRowsNamingFile,
  setModelGgufMetadata,
} from "../models/model-registry";
import { deriveThinkingRecord, thinkingRecordFromGgufInfo } from "../models/thinking-probe";
import {
  thinkingScopeKey,
  type ThinkingObservation,
  type ThinkingPreference,
} from "../models/thinking-capability";
import { byScope, listThinkingObservations } from "../storage/thinking-evidence-store";
import { writeThinkingPreference } from "../storage/thinking-preference-store";
import {
  downloadModel,
  cancelDownload as cancelTask,
  deleteModelFile,
  ensureModelsDir,
  modelPathFor,
  MODELS_DIR,
} from "../models/download-manager";
import {
  listGgufFiles,
  resolveUrl,
  fetchExpectedSha256,
  type HfFile,
} from "../models/hf-client";
import { canActivateHere, missingEngine, missingEngineText } from "../models/engine-in-build";
import { deleteGenieXFiles, genieXFolder } from "../models/geniex-files";
import { backendModelRef, npuRefusalFor } from "../llm/backends/registry";
import {
  npuCatalogFor,
  pullIdentifier,
  type NpuCatalogModel,
} from "../models/npu-catalog";
import { prepareNpuBackend, type NpuReadiness } from "../models/npu-ready";
import {
  checkBundle,
  toBundleFiles,
  verifyAgainstBaseline,
  type MeasuredBundle,
} from "../models/npu-bundle";
import { isNpuModel } from "../models/npu-compat";
import {
  genieXImportRequest,
  genieXImportedRow,
  genieXModelUri,
} from "../models/geniex-gguf-import";
import {
  pullabilityIndex,
  pullabilityOf,
  NOT_DISTRIBUTED_EXPLANATION,
  type PullabilityReport,
} from "../models/npu-pullability";
import {
  npuPull,
  npuPullRequest,
  npuHubPullability,
  npuLogDiagnostic,
  npuImportBundle,
  npuHubModels,
  npuResolveAlias,
  npuCancelPull,
  npuBundleInfo,
  npuRemoveBundle,
  onNpuPullProgress,
  isNpuBuild,
  type GenieXComputeUnit,
} from "../native/npu";
import {
  hubAvailability,
  hubModelLabel,
  parseSnapshot,
  serializeSnapshot,
  wireModelType,
  EMPTY_HUB,
  type HubState,
  type CompatibleHubModel,
} from "../models/npu-hub";
import {
  describeGenieXFailure,
  isTransientPullFailure,
} from "../models/npu-errors";
import {
  getDownloadRetrySettings,
  retryAllowed,
  retryDelayMs,
  waitForRetry,
} from "../models/download-retry";
import {
  recordPullAttempt,
  recordPullOutcome,
  formatPullTrace,
} from "../models/npu-pull-trace";
import { checkGgufFile, readGgufFileMetadata } from "../models/gguf-header";
import {
  alternateEligibility,
  alternateRow,
  genieXUnitRefusal,
  genieXOffersForQuant,
  ggufFileTypeLabel,
  type AlternateEligibility,
  type DownloadLane,
} from "../models/geniex-gguf-lane";
import { needsQuantCheck, pickStrictCatalogFile } from "../models/catalog-identity";
import { CATALOG } from "../models/catalog";
import { saveGenieXModelComputeUnit } from "../models/geniex-compute";
import { genieXLlamaCppBackend } from "../llm/backends/geniex-llamacpp-instance";
import { parseSha256File, readAdjacentChecksum } from "../models/integrity";
import { sha256File, normalizeSha256 } from "../native/file-hash";
import { isUnfinishedDownload } from "../models/unfinished-download";
import { computeRate, etaSeconds, formatBytes } from "../models/format";
import { mayStartByItself } from "../models/memory-fit";
import {
  PLAIN, forgetAddress, hideAddress, locate, mayContinue, sameFile, saveAddress, savedAddress, type AddressFile,
} from "../models/direct-address";
import { settleEngine } from "../bigmoe/one-entry";
import { timedLoad } from "../llm/load-times";
import { startLodnarbService } from "../native/lodnarb-service";
import { cancelModelImport, deleteImportedOriginal, importModelFile, removeUnfinishedImports, unfinishedImportPath,
  type ImportPhase } from "../native/model-import";
import { getDeviceCaps, type DeviceCaps } from "../models/device-caps";
import {
  loadModel,
  unloadModel,
  lastCleanupReceipts,
  validateGguf,
  getModelInfo,
  isLoaded,
  loadedSession,
  sessionMatches,
} from "../llm/llm-engine";
import type { BackendCleanupReceipt } from "../llm/cleanup-receipt";
import { warmSessionCache } from "../orchestrator/session-warmer";
import { getPerfSettings, perfToLlmOptions } from "../llm/perf-config";
import { claimIsLive, currentEngineOwner, type EngineClaim } from "../llm/engine-owner";
import { isResting, noteResting, restSettled, type RestReason } from "../low-memory/state";
import { useChatStore } from "./chat-store";
import { t } from "../strings";

// Serializes the "first model auto-activates" decision so two near-simultaneous
// downloads can't both fire a (multi-GB) load (H1 TOCTOU).
let autoActivateInFlight = false;
// What a killed app left of an import is removed once per process.
let leftovers: Promise<void> | null = null;
// G22-M2: rows whose GGUF metadata quantization this process already tried to
// read for catalog ownership (`checkCatalogQuant`). One attempt per row: an
// unreadable file must not be re-read on every render.
const quantChecked = new Set<string>();
export function resetCatalogQuantChecksForTests(): void {
  quantChecked.clear();
}

/**
 * The activation that is running, and the promise every later caller joins.
 *
 * Module-level rather than store state because a promise is not renderable and
 * must not be: `activating` is what the screen reads, this is what the code
 * awaits. The two are set and cleared together.
 *
 * Why it exists at all. The engine's own lock (llm-engine.withLock) already
 * stopped two native sessions from being created at once, so repeated taps
 * never built two LlmWrappers. What it did NOT stop is everything activate()
 * does AROUND the load — the registry read, the bundle probe, warmSessionCache,
 * setActiveModel, refresh — none of which is under that lock. Two activations
 * of different models therefore race to write `is_active`, and the one that
 * loses the load can win the write, leaving the registry naming a model the
 * engine is not running. Single-flight here removes the window instead of
 * papering over it downstream.
 */
let inFlightActivation: { id: string; promise: Promise<void> } | null = null;

/** Exposed for tests: the activation currently running, by model id. */
export function activationInFlight(): string | null {
  return inFlightActivation?.id ?? null;
}

/**
 * Tracks an in-flight unload operation to single-flight concurrent calls and
 * prevent destructive operations (e.g. model delete) from racing it.
 */
let inFlightUnload: Promise<void> | null = null;

/** Exposed for tests: whether an unload operation is currently in flight. */
export function unloadInFlight(): boolean {
  return inFlightUnload !== null;
}

/**
 * The runtime fault, when there is one — read from the single place it lives.
 *
 * It used to live twice: a module-level `let` AND store state, read as
 * `get().runtimeFault || runtimeFault`. The two had identical lifetimes (the
 * store is a module singleton too), so the copy bought nothing and could only
 * ever diverge — a test helper that reset one of them left the guards still
 * reading the other. Store state is the one source now.
 */
export function getRuntimeFault(): string | null {
  return useModelStore.getState().runtimeFault;
}

/**
 * Release the native session, and answer honestly about what is left behind.
 *
 * The single definition of "the runtime is in a state nobody can describe",
 * shared by unload() and reloadActive(). Two things make it a FAULT, and
 * neither of them is a database write:
 *
 *   - `unloadModel()` threw AND the engine still reports a session, or
 *   - it returned cleanly and the engine STILL reports a session.
 *
 * A release that threw on its way out but did let go is not a fault. The next
 * load has a clean slot, and refusing it would strand the user behind a banner
 * about memory that is already free — so the engine is asked (`isLoaded()`)
 * rather than assumed from the throw.
 */
async function releaseNativeSession(): Promise<
  | { ok: true; receipts: readonly BackendCleanupReceipt[] }
  | { ok: false; message: string; stillLoaded: boolean; receipts: readonly BackendCleanupReceipt[] }
> {
  try {
    const result = await unloadModel();
    // The receipts are recorded whatever the fault verdict is, because they
    // answer a different question. This function decides whether the runtime
    // is in a state nobody can describe (which gates activation and delete);
    // the receipts decide whether a teardown was authoritatively proved, which
    // is what a future fallback attempt has to require. A release that threw
    // on its way out but did let go stays a clean slot here AND stays
    // unproved there, and neither answer is softened to agree with the other.
    useModelStore.setState({ cleanupReceipts: result.receipts });
    if (isLoaded()) {
      // Now reachable where it was not. Both GenieX backends used to clear
      // `loadedRef` in a `finally`, so after a failed native destroy this read
      // was false and the fault never fired over resident weights.
      const failed = result.receipts.filter((r) => !r.released);
      return {
        ok: false,
        message: failed.length
          ? `the runtime still reports a session after unload: ${failed
              .map((r) => `${r.backend} ${r.outcome} (${r.reasons.join(" ")})`)
              .join("; ")}`
          : "the runtime still reports a session after unload",
        stillLoaded: true,
        receipts: result.receipts,
      };
    }
    return { ok: true, receipts: result.receipts };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof Error ? err.message : String(err),
      stillLoaded: isLoaded(),
      receipts: lastCleanupReceipts(),
    };
  }
}

// Pure: choose which file in a repo to download. Exact filename wins, then a
// filename containing the desired quant, then the first GGUF.
export function pickFile(
  files: HfFile[],
  preferred: string,
  quant: string,
): HfFile | null {
  if (files.length === 0) return null;
  const base = (p: string) => p.split("/").pop() ?? p;
  const exact = files.find(
    (f) => base(f.path).toLowerCase() === preferred.toLowerCase(),
  );
  if (exact) return exact;
  const byQuant = files.find((f) =>
    base(f.path).toLowerCase().includes(quant.toLowerCase()),
  );
  if (byQuant) return byQuant;
  return files[0];
}

function baseName(path: string): string {
  return path.split("/").pop() ?? path;
}

/**
 * What this build and this phone can do with the Qualcomm NPU.
 *
 * The facts are kept separate because they fail separately, and a user staring
 * at "NPU unavailable" deserves to know which one it was. Produced by
 * npu-ready, which is also what the cold-start load path uses — one place that
 * decides, so the Models screen and the loader can never disagree.
 */
export type NpuStatus = NpuReadiness;

export interface ModelImport {
  name: string;
  phase: ImportPhase | "finishing";
  bytesWritten: number;
  /** 0 when the source does not say. */
  bytesTotal: number;
  etaSeconds: number | null;
}
export interface ImportedOriginal {
  uri: string;
  name: string;
  /** LODNARB's own copy. */
  keptPath: string;
  sizeBytes: number;
}

interface ModelState {
  installed: InstalledModel[];
  /**
   * Reasoning blocks real generations have produced, newest per artifact scope.
   *
   * Read alongside `installed` so a card can show the runtime half of a
   * thinking conclusion without a second async hop. Keyed by artifact SCOPE,
   * not by model id: a row whose bytes were replaced must not pick up an
   * observation about the bytes that are gone.
   */
  thinkingObservations: Record<string, ThinkingObservation>;
  progress: Record<string, DownloadProgress>;
  freeBytes: number | null;
  caps: DeviceCaps | null;
  busy: boolean;
  error: string | null;
  npu: NpuStatus;
  /** Curated NPU entries for THIS chipset. Empty on every other device. */
  npuCatalog: NpuCatalogModel[];
  /**
   * What Qualcomm's hub says it has, once asked. Null until then.
   *
   * Kept in state rather than fetched per install so the Models screen can say
   * up front whether an asset exists for this phone, instead of only after a
   * download has failed.
   */
  npuHub: HubState;
  /**
   * The last failure per model, keyed by catalog id or hub model name.
   *
   * Keyed rather than global so one doomed model cannot make the whole hub
   * catalogue look broken: the other cards stay installable and the snapshot
   * stays on screen.
   */
  npuInstallErrors: Record<string, string>;
  /**
   * Installs whose cancel has been requested but whose pull has not yet
   * stopped.
   *
   * Keyed by registry row id. It exists because those are two different moments
   * and the UI was pretending they were one: GenieX can take ~30 seconds to
   * unwind a pull, and for all of that time the screen said "Starting
   * download…" while the user tapped Cancel again and again.
   */
  npuCanceling: Record<string, true>;
  /**
   * Which hub models Qualcomm actually distributes a bundle for.
   *
   * Null until the cached manifest has been read. Absent is "unknown", never
   * "not distributed" — see npu-pullability.ts.
   */
  npuPullability: PullabilityReport | null;
  /**
   * The model whose activation is running right now, or null.
   *
   * The Models screen draws its whole pending state from this one field, and
   * the field lives here rather than in the screen because the load does: a
   * QAIRT session takes ~14 s to create, which is long enough for the user to
   * leave the screen, and a `useState` on the card would have unmounted with
   * it. Coming back re-renders the same truth.
   *
   * One observation, not reproduced: in a single early test, Back and the
   * header back button appeared unresponsive for the length of a model load.
   * Later CPU and NPU runs all navigated normally, so nothing here works
   * around it — recorded only so a second sighting is recognised as a second.
   */
  activating: string | null;
  /** True while an explicit model unload is in progress. */
  unloading: boolean;
  /**
   * Set when an unload operation fails, leaving the native runtime in an
   * indeterminate or partially-released state. Prevents activation or deletion
   * until a successful subsequent unload establishes a clean state.
   */
  runtimeFault: string | null;
  /**
   * The receipts from the most recent release, newest first, for Diagnostics.
   *
   * Separate from `runtimeFault`: the fault is "the runtime is in a state
   * nobody can describe", which gates activation and delete, while a receipt
   * is "was THIS session's teardown proved". A release that threw on its way
   * out but did let go raises no fault and still produces no proof, and a
   * future fallback attempt must read the second, never infer it from the
   * first. Read-only below; nothing routes or executes on it.
   */
  cleanupReceipts: readonly BackendCleanupReceipt[];
  /**
   * The last activation failure, per model id.
   *
   * Keyed, like npuInstallErrors and for the same reason: the message belongs
   * to the row it is about. The global `error` banner still gets a copy —
   * reloadActive() reads it to decide whether a perf change took — but the
   * banner alone could not say WHICH card failed.
   */
  activationErrors: Record<string, string>;

  refresh: () => Promise<void>;
  /**
   * Observed thinking blocks, read from the diagnostics table.
   *
   * A separate action rather than part of `refresh()` on purpose. `refresh()`
   * is on the NPU install critical path — the install flow awaits it — so a
   * read that answers nothing an install depends on must not sit in front of
   * it. The pre-run record IS derived in refresh, because it belongs to the
   * rows refresh returns and the steady state costs nothing.
   *
   * Never throws: an unreadable table leaves the map as it was.
   */
  loadThinkingEvidence: () => Promise<void>;
  /**
   * Sets (or clears) one model's ON/OFF choice for a switchable reasoning
   * channel. Persisted first, then reflected in the list — so a failed write
   * leaves the UI describing what is actually stored.
   *
   * It loads nothing, activates nothing and reloads nothing: the value is read
   * per turn when a generation is about to run, so there is no session to
   * invalidate. The next generation renders a different prompt and pays one
   * re-prefill; no model is unloaded for it.
   */
  setThinkingPreference: (modelId: string, preference: ThinkingPreference) => Promise<void>;
  /**
   * The Qualcomm runtime's own state, and nothing else.
   *
   * Exists because the Diagnostics screen needs it and had no way to get it:
   * `npu` was populated only by `refresh()`, which the Models screen owns, so
   * every Qualcomm section was invisible until the user had been to Models.
   * A screen that reports on a capability must be able to establish that
   * capability itself.
   *
   * Local and cheap — a device-info read and the process-cached native probe.
   * It queries no network, installs nothing, and does not touch the catalogue,
   * which is the Models screen's business.
   */
  ensureNpuReadiness: () => Promise<NpuStatus>;
  loadNpuHub: (force?: boolean) => Promise<HubState>;
  /**
   * The last hub snapshot as it was left on disk, and never a query.
   *
   * The counterpart to `loadNpuHub()`, split off it so that a screen can show
   * what is already known without deciding, on the user's behalf, to go to the
   * network. Offline-first is the whole premise: opening Diagnostics must cost
   * nothing but a file read.
   */
  loadCachedNpuHub: () => Promise<HubState>;
  installHubModel: (m: CompatibleHubModel) => Promise<void>;
  installNpuModel: (model: NpuCatalogModel) => Promise<void>;
  /**
   * `chipsetOverride` is the local import's "Try anyway": the user has the
   * bundle on the phone already and accepts a declared target that is not this
   * chipset. It is available on THIS action only — the hub download and the
   * curated path never offer it — and it waives one refusal without touching
   * the recorded target. See NpuAdmission in models/npu-compat.
   */
  importNpuBundle: (
    model: NpuCatalogModel,
    uri: string,
    options?: { chipsetOverride?: boolean },
  ) => Promise<void>;
  /**
   * SPIKE: registers a side-loaded GGUF directory with the GenieX model
   * manager and adds it as a `geniex_llama_cpp` row.
   *
   * Deliberately not on the Models screen and not fed by a catalog — it exists
   * so the llama.cpp lane can be driven on a real device. See
   * lib/models/geniex-gguf-import.
   */
  importGenieXGguf: (localPath: string, displayName: string) => Promise<void>;
  /**
   * G22-M1: whether an installed llama.cpp GGUF may get a GenieX llama.cpp
   * alternate registration, read from the file's own GGUF metadata. Reads and
   * decides; writes nothing.
   */
  previewGenieXAlternate: (originalId: string) => Promise<AlternateEligibility>;
  /**
   * G22-M1: registers the SAME bytes as a second, `geniex_llama_cpp` row loaded
   * by path, with the compute mode the user chose. No copy, no move, no
   * download, no model-manager import; the original row is not touched.
   * Resolves to the new row's id, or null when refused (the reason is in
   * `error`).
   */
  registerGenieXAlternate: (originalId: string, unit: GenieXComputeUnit) => Promise<string | null>;
  cancelNpuInstall: (id: string) => Promise<void>;
  verifyNpuBundle: (id: string) => Promise<void>;
  /**
   * Download a catalog entry. In a GenieX build a chat entry needs an explicit
   * `lane` (G22-M2, D-M2-2: nothing is preselected); a GenieX lane downloads
   * exactly as llama.cpp does and then performs the M1 registration with the
   * chosen unit. The choice lives only in this call: a download that pauses,
   * or an app that dies, ends as an ordinary llama.cpp row and registers
   * nothing later.
   */
  downloadFromCatalog: (model: CatalogModel, lane?: DownloadLane) => Promise<void>;
  /**
   * G22-M2: read and record the GGUF metadata quantization of a ready row that
   * is exactly a strict catalog entry's file. Once per row per process.
   */
  checkCatalogQuant: (id: string) => Promise<void>;
  /** A file from a direct address, inspected before (lib/models/direct-address.ts). */
  downloadFromAddress: (
    file: AddressFile, choice: { displayName: string; quant: string | null; sha256: string | null },
  ) => Promise<void>;
  downloadFromRepo: (
    repo: string,
    file: HfFile,
    displayName: string,
  ) => Promise<void>;
  /** Go on with a download that stopped, also after the app was closed. */
  continueDownload: (id: string) => Promise<void>;
  /** The import that is running, or null. Finishing: the copy is done and can no longer be cancelled. */
  importing: ModelImport | null;
  cancelImport: () => void;
  /** Deletes the picked file after its import, when the user has agreed. */
  deleteOriginal: (original: ImportedOriginal) => Promise<void>;
  importLocalModel: (
    uri: string,
    name: string,
    expectedSha256?: string | null,
    /** Called after the import when the picked file lies on the phone and can be deleted. */
    onOriginal?: (original: ImportedOriginal) => void,
  ) => Promise<void>;
  verifyIntegrity: (id: string) => Promise<void>;
  activate: (id: string) => Promise<void>;
  reloadActive: (expectedModelId?: string) => Promise<void>;
  unload: () => Promise<void>;
  /**
   * LODNARB's own unload, to free memory: the model stays selected and the next message loads it
   * again. False: nothing was unloaded, because nothing is loaded or something is at work.
   */
  rest: (why: RestReason, claim?: EngineClaim) => Promise<boolean>;
  remove: (id: string) => Promise<void>;
  cancel: (id: string) => Promise<void>;
  clearError: () => void;
}

// Said in one place so the hub-resolution refusal and the -100010 message
// point at the same escape hatch.
// Where the last successful catalogue is kept between launches.
//
// A FILE, in the cache directory, rather than a row in `config`. It is a
// disposable copy of someone else's data: losing it costs one network call,
// the OS is welcome to evict it, and it is not a setting the user chose. It is
// also never authoritative — every rendering of it says so and offers a
// refresh, and an absence read from it is shown with its age.
const HUB_CACHE_FILE = "npu-hub.json";

function hubCachePath(): string | null {
  return FileSystem.cacheDirectory
    ? `${FileSystem.cacheDirectory}${HUB_CACHE_FILE}`
    : null;
}

/** The cached catalogue, or null for anything at all that goes wrong. */
async function readHubCache(): Promise<string | null> {
  const path = hubCachePath();
  if (!path) return null;
  try {
    return await FileSystem.readAsStringAsync(path);
  } catch {
    // No cache, unreadable cache, no cache directory — all the same answer:
    // nothing is known yet. parseSnapshot turns this into "not checked".
    return null;
  }
}

async function writeHubCache(body: string): Promise<void> {
  const path = hubCachePath();
  if (!path) return;
  try {
    await FileSystem.writeAsStringAsync(path, body);
  } catch {
    // A catalogue that could not be cached is not a failed query.
  }
}

const MANUAL_IMPORT_HINT =
  "If you have exported a compatible bundle yourself, use Import bundle.";

type Setter = (
  partial: Partial<ModelState> | ((s: ModelState) => Partial<ModelState>),
) => void;
type Getter = () => ModelState;

/**
 * One NPU install, whatever chose it.
 *
 * Module-level rather than a store action because it is not part of the
 * surface: the two entry points above decide WHAT to install, and this is the
 * single definition of HOW. Everything past this line is identical by
 * construction for a curated entry and a hub row — the same compatibility
 * refusal, the same placeholder row, the same bundle validation, the same
 * storage, the same registry shape.
 */
interface NpuInstallSpec {
  /** Exactly what to pull by. The hub's own spelling wherever the hub knew it. */
  modelName: string;
  /** Exactly what chipset to pull for. The hub's own spelling, never ours. */
  chipset: string;
  /**
   * The canonical SoC the row records — what the load-time guard compares
   * against Build.SOC_MODEL on every later boot, long after the catalogue that
   * produced it is gone.
   */
  targetSoc: string;
  displayName: string;
  /** Null lets GenieX pick the bundle's only precision, which is the hub case. */
  precision: string | null;
  /** Null skips the runtime-version gate; the hub does not publish one. */
  runtimeVersion: string | null;
  /**
   * The runtime's own type for this model — "LLM" or "VLM" — or null when the
   * caller has none to give.
   *
   * Carried rather than assumed, because the Models screen now offers VLM rows
   * and the native side was hardcoding `ModelType.LLM` for every pull. That
   * made the app state one thing on the card and a different thing at the
   * ModelManager boundary, and the boundary is the one that gets written to
   * disk. See wireModelType for what null means and why it is not "LLM".
   */
  modelType: string | null;
  /** Null means "not published" — the fit label reads "unknown", not a guess. */
  minRamMb: number | null;
  role: ModelRole;
  artifact: ModelArtifact;
  /**
   * Which hub to resolve through. AUTO lets the runtime route by model-name
   * prefix instead of being told; AIHUB names it outright.
   */
  hub: "AIHUB" | "AUTO";
  /** Which card shows a failure from this install. */
  errorKey: string;
}

/**
 * Records a per-model failure.
 *
 * Keyed rather than global so one doomed model cannot make the whole hub
 * catalogue look broken — the other cards stay installable and the snapshot
 * stays on screen.
 */
function failInstall(set: Setter, key: string, message: string): void {
  set((s) => ({ npuInstallErrors: { ...s.npuInstallErrors, [key]: message } }));
}

/**
 * Records an activation failure, on the row it belongs to and in the banner.
 *
 * The message is whatever the layer below actually said — the backend's
 * refusal, GenieX's own words for why it could not create the session. It is
 * never replaced with a generic one: "could not load the model" is not a thing
 * anyone can act on, and the native message is the only description of the
 * failure that exists.
 */
function failActivation(set: Setter, id: string, message: string): void {
  set((s) => ({
    activationErrors: { ...s.activationErrors, [id]: message },
    error: message,
  }));
}

/**
 * Cancellation that reaches a retry backoff, not just an active pull.
 *
 * Keyed by registry row id, which is the id Cancel already carries. Module
 * level for the same reason runNpuInstall is: the store action decides whether
 * an install may start, this is the state one install has while it runs.
 */
interface LiveInstall {
  abort: AbortController;
  /** Carried so a cancel can name the model without a database round trip. */
  modelName: string;
}

const installAborts = new Map<string, LiveInstall>();

/**
 * Models whose cancel has been requested and whose pull has not yet stopped.
 *
 * By MODEL NAME, not row id, because that is what a second Download press
 * would ask for. Starting a new pull for a bundle GenieX is still unwinding is
 * how a cancel and an install end up fighting over the same `.inflight`
 * directory, and the native side would answer the race with NPU_PULL_BUSY.
 */
const cancelingModels = new Set<string>();

/** Cancels the wait as well as the pull. No-op for an install already gone. */
function abortInstall(id: string): void {
  installAborts.get(id)?.abort.abort();
}

/** Whether a runNpuInstall is currently running for this row. */
function installIsLive(id: string): boolean {
  return installAborts.has(id);
}

/** The model a live install is pulling, or null when there is no live install. */
function liveInstallModel(id: string): string | null {
  return installAborts.get(id)?.modelName ?? null;
}

/**
 * Clears the module-level install bookkeeping.
 *
 * These maps outlive a Zustand `setState`, which is the point — an install is
 * not screen state — but it also means one test's half-finished cancel would
 * block the next test's install. Same reason npu-ready has one.
 */
export function resetNpuInstallStateForTests(): void {
  installAborts.clear();
  cancelingModels.clear();
}

/**
 * One pull, asked for again while the failure is transient and the user said to.
 *
 * ## Why this is a loop and not a scheduler
 *
 * Each attempt is `await`ed to completion before the next is even considered,
 * so two pullFlows cannot overlap by construction — there is no timer holding a
 * reference to a pull, no queue, and nothing that fires while a request is in
 * flight. That matters because the native side enforces the same rule from the
 * other side (`pull()` rejects with NPU_PULL_BUSY while `pullJob` is active),
 * and a retry that raced its own predecessor would turn a transient network
 * failure into a permanent-looking BUSY.
 *
 * ## What is deliberately not here
 *
 * Nothing is deleted between attempts. No `removeBundle`, no `clean()`, no
 * touching the SDK's cache — GenieX keeps the partial download in `.inflight`
 * and resumes it, which is the entire reason retrying is cheaper than
 * restarting. See download-retry.ts for the evidence.
 *
 * The settings are read INSIDE the loop, once per decision, so a user who turns
 * auto-retry off mid-backoff is obeyed by the next decision rather than by the
 * value that was current when the download started.
 */
async function pullWithRetry(
  set: Setter,
  request: Parameters<typeof npuPull>[0],
  rowId: string,
  signal: AbortSignal,
  seenProgress: () => { events: number; bytes: number },
): Promise<Awaited<ReturnType<typeof npuPull>>> {
  let failures = 0;

  for (;;) {
    // TEMPORARY DIAGNOSTIC, records only — see npu-pull-trace.ts. The request
    // is captured as it will actually be serialised, not as it was written, so
    // an absent key and the word "null" are distinguishable afterwards.
    const before = seenProgress();
    const entry = recordPullAttempt(
      failures + 1,
      npuPullRequest(request) as unknown as Record<string, unknown>,
      signal.aborted,
    );

    try {
      const bundle = await npuPull(request);
      const after = seenProgress();
      recordPullOutcome(entry, {
        ok: true,
        elapsedMs: Date.now() - entry.startedAt,
        progressEvents: after.events - before.events,
        bytesWritten: after.bytes,
      });
      npuLogDiagnostic(formatPullTrace());
      return bundle;
    } catch (err) {
      const after = seenProgress();
      recordPullOutcome(entry, {
        ok: false,
        elapsedMs: Date.now() - entry.startedAt,
        // Zero here is the whole point: it separates a failure during setup
        // — manifest resolution, chipset lookup, asset selection, creating
        // .inflight — from one inside the transfer.
        progressEvents: after.events - before.events,
        bytesWritten: after.bytes,
        error: err instanceof Error ? err.message : String(err),
      });
      npuLogDiagnostic(formatPullTrace());
      // Read now, not at install time: this is what makes the setting live.
      const settings = await getDownloadRetrySettings();

      // Three separate reasons to stop, and the user sees the ORIGINAL error
      // in every one of them — a retry policy that swallowed the runtime's own
      // words would be worse than no retry at all.
      if (
        signal.aborted ||
        !isTransientPullFailure(err) ||
        !retryAllowed(failures, settings)
      ) {
        throw err;
      }

      failures += 1;
      const max = settings.maxRetries === "unlimited" ? null : settings.maxRetries;
      const reason = describeGenieXFailure(err);

      // No byte counts while nothing is transferring. The last progress event
      // is stale the moment the pull failed, and a bar frozen at 97% reads as a
      // hung download rather than a waiting one.
      const publish = (secondsRemaining: number) =>
        set((state) => {
          const current = state.progress[rowId];
          if (!current) return {};
          return {
            progress: {
              ...state.progress,
              [rowId]: {
                ...current,
                retry: { attempt: failures, max, secondsRemaining, reason },
              },
            },
          };
        });

      const proceed = await waitForRetry(
        retryDelayMs(failures),
        signal,
        publish,
      );
      if (!proceed) throw err; // cancelled during the wait

      // Back to the ordinary download UI for the next attempt.
      set((state) => {
        const current = state.progress[rowId];
        if (!current) return {};
        const { retry: _retry, ...rest } = current;
        return { progress: { ...state.progress, [rowId]: rest } };
      });
    }
  }
}

async function runNpuInstall(
  set: Setter,
  get: Getter,
  spec: NpuInstallSpec,
): Promise<void> {
  set((s) => {
    const errors = { ...s.npuInstallErrors };
    delete errors[spec.errorKey];
    return { npuInstallErrors: errors };
  });

  // The same refusal the backend would give at load time, applied BEFORE
  // several gigabytes are spent rather than after. A hub row does not skip
  // this: its targetSoc came from the hub's own chipset list resolved through
  // the runtime's table, so the guard is checking a real claim.
  const refusal = npuRefusalFor(
    backendModelRef({
      filePath: "",
      artifact: spec.artifact,
      contextSize: 4096,
      displayName: spec.displayName,
      targetSoc: spec.targetSoc,
      runtimeVersion: spec.runtimeVersion,
      quant: spec.precision,
    }),
  );
  if (refusal) {
    failInstall(set, spec.errorKey, refusal);
    return;
  }

  if (get().installed.some((m) => m.runtimeModelName === spec.modelName)) {
    failInstall(set, spec.errorKey, `${spec.displayName} is already installed.`);
    return;
  }

  // A cancel that has been asked for but not yet finished. Starting here would
  // hand GenieX a pull for a bundle it is still tearing down — the native side
  // would answer NPU_PULL_BUSY, and the user would read that as a new fault
  // rather than as the old one still finishing.
  // The hub lists models it does not distribute. `AiHubSource::plan()` refuses
  // them on the first line it runs — an empty `manifest_urls.release_assets` —
  // and the refusal reaches us as a bare rc=-100000 with the reason dropped.
  // There is nothing to retry and nothing to accept: the asset is not
  // published. So the download is not attempted, and the card says why.
  if (
    pullabilityOf(spec.modelName, pullabilityIndex(get().npuPullability)) ===
    "not-distributed"
  ) {
    failInstall(set, spec.errorKey, `${spec.displayName}: ${NOT_DISTRIBUTED_EXPLANATION}`);
    return;
  }

  if (cancelingModels.has(spec.modelName)) {
    failInstall(
      set,
      spec.errorKey,
      `${spec.displayName} is still being canceled. The Qualcomm runtime can ` +
        "take up to a minute to stop a download; try again once it has.",
    );
    return;
  }

  // A placeholder row so the download is visible, cancellable and -- above
  // all -- recoverable: a process killed mid-pull leaves a row in
  // "downloading" that the user can see and cancel, rather than gigabytes in
  // a cache directory nothing references.
  const row = await insertModel({
    displayName: `${spec.displayName} (NPU)`,
    filePath: "",
    quant: spec.precision,
    sizeBytes: 0,
    minRamMb: spec.minRamMb,
    contextSize: 4096,
    role: spec.role,
    state: "downloading",
    backend: "qualcomm_npu",
    artifact: spec.artifact,
    targetSoc: spec.targetSoc,
    runtimeVersion: spec.runtimeVersion,
    runtimeModelName: spec.modelName,
    trust: "unverified",
  });
  await get().refresh();

  // TEMPORARY DIAGNOSTIC, counted beside the existing subscription so it costs
  // nothing and cannot drift from what the UI saw. "Did any byte move before
  // this failed" is the one fact that separates a setup failure from a
  // transfer failure, and nothing was recording it.
  let progressEvents = 0;
  let progressBytes = 0;
  const seenProgress = () => ({ events: progressEvents, bytes: progressBytes });

  const unsubscribe = onNpuPullProgress((p) => {
    if (p.modelName !== spec.modelName) return;
    progressEvents += 1;
    progressBytes = Math.max(progressBytes, p.downloaded);
    set((state) => ({
      progress: {
        ...state.progress,
        [row.id]: {
          modelId: row.id,
          status: "downloading",
          bytesWritten: p.downloaded,
          bytesTotal: p.total,
          bytesPerSec: 0,
          etaSeconds: null,
        },
      },
    }));
  });

  // One controller per install, so Cancel reaches the WAIT as well as the pull.
  // During a backoff there is no pullFlow to cancel — npuCancelPull() would be
  // a no-op — and a user who has decided to stop should not sit through ten
  // seconds of countdown for a download that is already over.
  const abort = new AbortController();
  installAborts.set(row.id, { abort, modelName: spec.modelName });

  try {
    // The same request, asked again. Byte for byte the same: the identity a
    // resume depends on is `modelName` + `chipset` + `precision`, and a retry
    // that changed any of them would be a different download, not a
    // continuation of this one.
    const request = {
      modelName: spec.modelName,
      chipset: spec.chipset,
      precision: spec.precision,
      hub: spec.hub,
      displayName: spec.displayName,
      // Part of the request identity like everything else here: a retry that
      // changed it would be asking for a different model, and the value is
      // what the runtime records in the installed manifest.
      modelType: spec.modelType,
    };
    const bundle = await pullWithRetry(
      set,
      request,
      row.id,
      abort.signal,
      seenProgress,
    );

    // Everything that could make this unloadable, decided from the file
    // listing rather than from a load attempt that costs 20+ seconds and an
    // out-of-memory risk to learn the same thing.
    const check = checkBundle(bundle as MeasuredBundle);
    if (!check.ok) {
      // NOTHING IS DELETED HERE, and that is the point.
      //
      // Reaching this line means the runtime already committed the bundle:
      // npuPull() only resolves after PullEvent.Completed AND a non-null
      // getPaths(), which is the manager's own test for "moved out of
      // .inflight/". So this is LODNARB disagreeing with a runtime that has
      // already said yes — and a disagreement is not grounds for throwing away
      // gigabytes the user waited for. This branch used to call
      // npuRemoveBundle() before the message was even on screen, and a 2.38 GB
      // AI Hub pull that GenieX reported as rc=0 was destroyed by it.
      //
      // Instead the row is kept as a real handle on what is on disk: the
      // measured manifest is recorded so Verify has something to check, and
      // the state is then set to "error" so canActivate() refuses it. The user
      // gets the reason, the Delete button, and the choice. A GenieX pull that
      // actually FAILED never gets here — npuPull() rejects, and the catch
      // below still removes the row.
      await finalizeBundle(row.id, {
        filePath: bundle.modelPath,
        tokenizerPath: bundle.tokenizerPath ?? null,
        sizeBytes: bundle.totalBytes,
        bundleFiles: toBundleFiles(bundle.files),
      });
      await setModelState(row.id, "error");
      await get().refresh();
      failInstall(
        set,
        spec.errorKey,
        `${check.message} The download itself completed and has been KEPT — ` +
          "delete it from this screen if you want the space back.",
      );
      return;
    }

    await finalizeBundle(row.id, {
      filePath: bundle.modelPath,
      tokenizerPath: bundle.tokenizerPath ?? null,
      sizeBytes: bundle.totalBytes,
      bundleFiles: toBundleFiles(bundle.files),
    });
    await get().refresh();

    if (check.warnings.length > 0) {
      failInstall(set, spec.errorKey, check.warnings.join(" "));
    }

    // Activation stays the user's call — see the Models screen. Only a device
    // with NOTHING active gets one chosen for it, which is the first-run case.
    const active = await getActiveModel();
    if (!active) await get().activate(row.id);
  } catch (err) {
    // A cancelled or failed pull leaves partial files in the SDK's cache,
    // where a later pull resumes them — and automatic retry is built on
    // exactly that, so a FAILURE removes no bundle, calls no remove() and
    // calls no clean(). The ROW goes, because a row pointing at an incomplete
    // bundle is what makes a later load fail confusingly; pressing Download
    // again starts a fresh retry cycle on top of the bytes left behind.
    //
    // An explicit CANCEL is the exception, and this is the only correct place
    // for it. The user asked for the bytes to go, but `remove()` cannot take a
    // bundle GenieX is still writing — it blocks until the pull lets go. Doing
    // it from the Cancel handler meant awaiting that unwind before the screen
    // was touched at all, which is why a tap produced no visible response for
    // thirty seconds. Here, the pull has already exited.
    if (get().npuCanceling[row.id]) {
      await npuRemoveBundle(spec.modelName).catch(() => {});
    }
    await removeModel(row.id);
    await get().refresh();
    // Readable, with the runtime's own code kept on the end — see npu-errors.
    // The raw rc must survive: it is the only token that can be looked up
    // against Qualcomm's error definitions.
    //
    // The REQUEST goes with it. An rc with no subject cannot be acted on, and
    // the three values below are exactly what decides whether an asset
    // resolves — twice now a -100010 has turned out to be one of them being
    // wrong rather than the asset being absent.
    failInstall(
      set,
      spec.errorKey,
      `${describeGenieXFailure(err)} — asked for ${spec.modelName} · chipset ${spec.chipset} · ${spec.precision ?? "default precision"}`,
    );
  } finally {
    unsubscribe();
    installAborts.delete(row.id);
    cancelingModels.delete(spec.modelName);
    set((state) => {
      const progress = { ...state.progress };
      delete progress[row.id];
      // Cleared only now. "Canceling" ends when the pull has actually stopped,
      // not when the request was made — anything else is the screen claiming
      // something it does not know.
      const npuCanceling = { ...state.npuCanceling };
      delete npuCanceling[row.id];
      return { progress, npuCanceling };
    });
  }
}

/**
 * One activation, start to finish: the checks, the load, and the registry write
 * that records it.
 *
 * Module-level rather than a store action for the same reason runNpuInstall is:
 * the action decides WHETHER an activation may start, this is the single
 * definition of what one does. It never throws — every failure is reported as
 * state — which is what lets the single-flight wrapper clear itself in one
 * place whatever happened.
 */
async function runActivation(
  set: Setter,
  get: Getter,
  id: string,
): Promise<void> {
  // Set before the first await, so the card changes in the same frame as the
  // tap. This is the whole of the reported bug: ~14 s of a button that looked
  // dead is what made the user press it again.
  set((s) => {
    const errors = { ...s.activationErrors };
    delete errors[id];
    return { activating: id, error: null, activationErrors: errors };
  });
  let model = await getModelById(id);
  if (!model) {
    failActivation(set, id, "Model is not ready.");
    return;
  }
  // The SAME check the Models screen draws its buttons from, so a row that
  // looks selectable is selectable and a row that isn't says why. Note what
  // it does not consider: trust. An unverified model is labelled, not
  // blocked — blocking here while the UI didn't would be a second, invisible
  // policy.
  // A model whose engine is not in this app is refused here, before any check that would
  // mark it faulty.
  const check = canActivateHere(model);
  if (!check.ok) {
    failActivation(set, id, check.message);
    return;
  }
  model = (await settleEngine(model, true)) ?? model;
  const npuModel = isNpuModel(model);

  // A bundle is a DIRECTORY the GenieX model manager owns, so the single-file
  // checks below do not describe it. Its equivalents are the structural check
  // (metadata.json + shards + tokenizer, all non-empty) and the recorded
  // per-file sizes, both of which Verify runs — asking the manager whether it
  // still resolves the name is the cheap gate that belongs on every load.
  if (npuModel) {
    const stillThere = model.runtimeModelName
      ? await npuBundleInfo(model.runtimeModelName)
      : null;
    if (!stillThere) {
      await setModelState(id, "error");
      await get().refresh();
      failActivation(
        set,
        id,
        `${model.displayName}: the bundle is gone — reinstall it.`,
      );
      return;
    }
  } else {
    const info = await FileSystem.getInfoAsync(model.filePath);
    if (!info.exists) {
      await setModelState(id, "error");
      await get().refresh();
      failActivation(set, id, "Model file is missing — re-download it.");
      return;
    }
    // Cheap integrity gate on every load: the size must still be the size we
    // recorded. Re-hashing a multi-GB file here would add seconds to every cold
    // start, so the full check lives in verifyIntegrity(); this catches the
    // common case (a file replaced or truncated under us) for free.
    if (model.sizeBytes > 0 && (info.size ?? 0) !== model.sizeBytes) {
      await setModelState(id, "error");
      await get().refresh();
      failActivation(
        set,
        id,
        `${model.displayName} changed on disk (${info.size ?? 0} bytes, expected ${model.sizeBytes}). Tap Verify to check it against its source.`,
      );
      return;
    }
  }
  try {
    // Unified music-recovery step before EVERY activation: drops a mismatched/stale marker
    // without touching any model, or restores if the chosen model matches the saved chat.
    const musicStore = require("../music/store") as typeof import("../music/store");
    const restored = await musicStore.runMusicRecoveryBeforeChatLoad({
      wantedModelId: model.id,
      isAlreadyLoaded: () => isLoaded(),
    });
    if (restored && isLoaded()) {
      await setActiveModel(id);
      await get().refresh();
      return;
    }
    const perf = perfToLlmOptions(await getPerfSettings());
    await timedLoad(model, null, () => loadModel(model.filePath, {
      ...perf,
      contextSize: model.contextSize,
      gpuLayers: 0,
      chatTemplate: model.chatTemplate ?? undefined,
      // What tells the engine WHICH runtime this row belongs to. Without it
      // the engine does what it always did and loads a GGUF on llama.cpp,
      // which is right for every caller that has only a path.
      backendModel: backendModelRef({
        ...model,
        // See BackendModelRef.id — run records name the row, not just the
        // display name it happened to have.
        id: model.id,
        filePath: model.filePath,
        artifact: model.artifact,
        backend: model.backend,
        contextSize: model.contextSize,
        displayName: model.displayName,
        chatTemplate: model.chatTemplate,
        targetSoc: model.targetSoc,
        runtimeVersion: model.runtimeVersion,
        quant: model.quant,
        tokenizerPath: model.tokenizerPath,
        runtimeModelName: model.runtimeModelName,
        sharedArtifactOf: model.sharedArtifactOf ?? null,
        chipsetOverride: model.chipsetOverride,
      }),
    }));
    // Same as the app-start path (chat-store.init): restore this model's
    // persisted prefix KV before any completion. Switching back to a model
    // whose session file is on disk skips the ~30s cold prefill. A no-op on
    // the Qualcomm path, which has no KV state to restore.
    await warmSessionCache();
    await setActiveModel(id);
    await get().refresh();
  } catch (err) {
    // Whatever the backend or GenieX actually said, kept verbatim. The
    // installed model is left exactly where it is: a session that could not
    // be created says nothing about the bytes on disk.
    failActivation(set, id, err instanceof Error ? err.message : String(err));
  }
}

/**
 * The newest thinking observation per artifact scope, or nothing.
 *
 * A read failure is empty rather than fatal: an unreadable diagnostics table
 * must not stop the Models screen from listing models.
 */
async function readThinkingObservations(): Promise<Record<string, ThinkingObservation>> {
  try {
    return Object.fromEntries(byScope(await listThinkingObservations()));
  } catch (err) {
    console.warn("[thinking] could not read observations:", err);
    return {};
  }
}

/**
 * Derive the pre-run thinking record for every row that has none for its
 * CURRENT bytes, and return the rows with it attached.
 *
 * Why it runs here rather than only at install: a row installed before this
 * field existed has no record, and nothing else would ever give it one.
 * Deriving at refresh is also what repairs a row whose artifact was replaced,
 * because the stored record's scope no longer matches and is therefore not
 * merely stale but ignored.
 *
 * Three properties keep it cheap and safe. It skips any row that is not
 * `ready` (bytes still arriving are not evidence of anything) and any row whose
 * record already matches its scope, so the steady state is zero work. It runs
 * the rows in sequence, not in parallel, so a long model list cannot fan out
 * into simultaneous native reads. And a per-row failure is swallowed: that row
 * keeps whatever it had and the rest of the list still renders.
 */
/** A ready row with no thinking record for the bytes it currently holds. */
function needsThinkingDerivation(model: InstalledModel): boolean {
  if (model.state !== "ready") return false;
  const scopeKey = thinkingScopeKey(model);
  return scopeKey !== null && model.thinking?.scopeKey !== scopeKey;
}

async function deriveMissingThinkingRecords(
  installed: InstalledModel[],
): Promise<InstalledModel[]> {
  const out = [...installed];
  for (let i = 0; i < out.length; i++) {
    const model = out[i];
    if (!needsThinkingDerivation(model)) continue;
    try {
      const record = await deriveThinkingRecord(model);
      await setModelThinkingCapability(model.id, record);
      out[i] = { ...model, thinking: record };
    } catch (err) {
      console.warn(`[thinking] could not derive capability for ${model.id}:`, err);
    }
  }
  return out;
}

export const useModelStore = create<ModelState>((set, get) => ({
  installed: [],
  thinkingObservations: {},
  progress: {},
  importing: null,
  freeBytes: null,
  caps: null,
  busy: false,
  error: null,
  npu: {
    inBuild: false,
    probed: false,
    available: false,
    reason: null,
    runtimeVersion: null,
    soc: null,
    runtimeChipset: undefined,
    canonicalSoc: null,
    chipsets: undefined,
  },
  npuCatalog: [],
  npuHub: EMPTY_HUB,
  npuInstallErrors: {},
  npuCanceling: {},
  npuPullability: null,
  activating: null,
  unloading: false,
  runtimeFault: null,
  cleanupReceipts: [],
  activationErrors: {},

  /**
   * Asks GenieX for the hub's own catalogue.
   *
   * The hub IS the catalogue — a hard-coded list of one downloadable model was
   * wrong the moment Qualcomm's list changed, and on device it is wrong now
   * (19 models, and LODNARB's preferred one not among them). So this is the
   * source, and LODNARB's own entry is a preference expressed against it.
   *
   * Three rules the UI depends on:
   *   - a cached catalogue loads first, so the screen has something to show
   *     before the network answers, and it is MARKED as cached
   *   - a failure never clears the last good snapshot; it lands beside it
   *   - nothing is ever final. `force` re-queries, and the screen always
   *     offers that, because Qualcomm can publish at any time
   */
  ensureNpuReadiness: async () => {
    const npu = await prepareNpuBackend();
    set({ npu });
    return npu;
  },

  /**
   * Both halves of the last answer, from disk, without asking anybody.
   *
   * The catalogue and its pullability are ONE answer and were restored as half
   * of one: the rows came back from our cache file and the manifest did not, so
   * every row on a cold start read as "pullability unknown" — which the Models
   * screen then drew as Install. The file the second half comes from is the
   * runtime's own AI Hub manifest, cached under our data directory by an
   * earlier query; `hubPullability()` opens it and parses it and does nothing
   * else. No SDK init, no chipset detection, and above all no request to
   * Qualcomm — that distinction is the whole reason this method exists beside
   * loadNpuHub, and it is pinned by the tests in diagnostics-capability.
   *
   * Neither half overwrites something fresher: a snapshot already in state is
   * at least as fresh as the file behind it, and a pullability report already
   * in state came from a live query this session.
   */
  loadCachedNpuHub: async () => {
    if (!get().npuPullability) {
      // Recorded even when it says "no manifest yet" — that is an answer with
      // an age, and it is the honest input to "unknown", not a reason to keep
      // re-reading the same absent file on every open.
      const pullability = await npuHubPullability();
      if (pullability) set({ npuPullability: pullability });
    }
    const current = get().npuHub;
    if (current.snapshot) return current;
    const cached = parseSnapshot(await readHubCache());
    if (cached) set({ npuHub: { ...current, snapshot: cached } });
    return get().npuHub;
  },

  loadNpuHub: async (force = false) => {
    const current = get().npuHub;
    if (!force && current.snapshot && !current.snapshot.cached) return current;

    if (!force && !current.snapshot) {
      // Cheap, local, and enough to render: shown as cached until a real
      // query replaces it.
      const cached = parseSnapshot(await readHubCache());
      if (cached) set({ npuHub: { ...current, snapshot: cached } });
    }

    set((s) => ({ npuHub: { ...s.npuHub, checking: true } }));
    const result = await npuHubModels();
    const models = result?.models;

    if (!models) {
      const message =
        result?.error ??
        result?.nativeMessage ??
        "The Qualcomm model hub could not be reached.";
      // Beside, not instead of. Losing a good answer because a later query
      // timed out would be strictly worse than showing an older one.
      set((s) => ({ npuHub: { ...s.npuHub, error: message, checking: false } }));
      return get().npuHub;
    }

    // Read in the same breath as the catalogue, because it is the same
    // question half-answered: listHubModels() says which models fit this
    // silicon, and the manifest says which of those the hub will actually hand
    // over. A failure here leaves it null, which means "unknown" and changes
    // no behaviour.
    const pullability = await npuHubPullability();

    const snapshot = { models, checkedAt: Date.now(), cached: false };
    set({ npuHub: { snapshot, error: null, checking: false }, npuPullability: pullability });
    await writeHubCache(serializeSnapshot(snapshot));
    return get().npuHub;
  },

  refresh: async () => {
    if (!get().importing) leftovers ??= removeUnfinishedImports();
    const [installed, caps] = await Promise.all([listInstalled(), getDeviceCaps()]);
    // Tells the NPU backend what chipset it is on and whether its runtime
    // works. Until this has run the backend knows neither, and therefore
    // claims nothing. Cached per process, and free in a default build.
    const npu = await prepareNpuBackend(caps.soc);
    // Thinking capability's pre-run half. Derivation is the backfill for every
    // row that predates this field and the repair for every row whose bytes
    // changed -- without it, a model installed before this existed would read
    // UNKNOWN forever and no amount of using it would help. It reads a GGUF's
    // metadata KV section or a bundle's tokenizer config; it loads no model
    // and generates nothing.
    //
    // The steady state costs NOTHING, not even an await: once every ready row
    // carries a record for its current bytes there is nothing to derive, and
    // refresh must not grow a turn of the event loop per call for a question
    // that was already answered.
    const derived = installed.some(needsThinkingDerivation)
      ? await deriveMissingThinkingRecords(installed)
      : installed;

    set({
      installed: derived,
      caps,
      freeBytes: Number.isFinite(caps.freeBytes) ? caps.freeBytes : null,
      npu,
      // Offered only where it can run. An NPU entry is several gigabytes that
      // work on one chipset family and nowhere else, so showing it on the wrong
      // phone is not a harmless extra option.
      npuCatalog: npu.available ? npuCatalogFor(caps.soc, npu.chipsets) : [],
    });
  },

  loadThinkingEvidence: async () => {
    const thinkingObservations = await readThinkingObservations();
    set({ thinkingObservations });
  },

  setThinkingPreference: async (modelId, preference) => {
    await writeThinkingPreference(modelId, preference);
    set((state) => ({
      installed: state.installed.map((m) =>
        m.id === modelId ? { ...m, thinkingPreference: preference } : m,
      ),
    }));
  },

  // -- NPU install --------------------------------------------------------
  //
  // Nothing here shares code with the GGUF download path, and that is the
  // point. A GGUF is one file LODNARB fetches over HTTP into its own models
  // directory. A context bundle is many files whose URLs are resolved from a
  // chipset-keyed release manifest only the GenieX SDK can read, landing in the
  // SDK's own cache under filesDir/geniex. The two never touch the same
  // directory, so a failed NPU install cannot truncate, overwrite or delete a
  // working GGUF -- see npu-bundle.bundleIsolatedFromGguf.
  //
  // Two callers, one operation. LODNARB's curated entry and an arbitrary row from
  // Qualcomm's hub differ only in where the metadata came from; by the time
  // either reaches a download they are the same install, and duplicating it
  // would be two places for the same bug.
  installNpuModel: async (model: NpuCatalogModel) => {
    const npu = get().npu;
    if (!npu.available) {
      failInstall(
        set,
        model.id,
        npu.reason ??
          "There is no Qualcomm NPU runtime in this build, so an NPU model cannot be installed.",
      );
      return;
    }

    // What the hub says about OUR preferred model, right now. resolveAlias is
    // asked alongside: the catalogue may list a model under a name the manager
    // resolves ours to, and it is one of the few genuinely public ways to ask
    // the runtime anything about a name.
    const [hub, alias] = await Promise.all([
      get().loadNpuHub(),
      npuResolveAlias(model.modelName),
    ]);
    const availability = hubAvailability(
      hub,
      model.modelName,
      npu.soc,
      npu.chipsets,
      alias,
    );

    if (availability.status === "absent") {
      // Proven absent by a real answer. Saying so beats a download that can
      // only 404, and the card offers Import bundle for exactly this case.
      failInstall(
        set,
        model.id,
        `Qualcomm's hub did not list ${model.displayName} for ${npu.soc ?? "this chipset"}. ${MANUAL_IMPORT_HINT}`,
      );
      return;
    }

    // `unchecked` still attempts the pull with the catalog's own target: the
    // hub being unreachable is not evidence of anything, and the runtime's
    // verdict is the authority regardless.
    await runNpuInstall(set, get, {
      // The ROUTING identifier, which is not always the catalogue one. The
      // card is still found in the hub list by modelName — see
      // npu-catalog.pullIdentifier.
      modelName: pullIdentifier(model),
      // Which hub the entry declares. AUTO lets the runtime route by
      // model-name prefix rather than being told.
      hub: model.hub,
      // The SoC identifier, never the catalogue asset key — see
      // CompatibleHubModel for why those are two different vocabularies.
      chipset:
        availability.status === "listed"
          ? availability.canonicalSoc
          : model.targetSoc,
      targetSoc:
        availability.status === "listed"
          ? availability.canonicalSoc
          : model.targetSoc,
      displayName: model.displayName,
      precision: model.precision,
      // A curated entry has never carried a model type, and this is not the
      // place to invent one: null means "not stated", and the native side then
      // uses LLM exactly as it did before this field existed. Every entry in
      // NPU_CATALOG is an LLM today, so nothing changes for them — but it
      // changes because nobody claimed otherwise, not because we guessed.
      modelType: null,
      runtimeVersion: model.runtimeVersion,
      minRamMb: model.minRamMb,
      role: model.role,
      artifact: model.artifact,
      errorKey: model.id,
    });
  },

  /**
   * Installs any model the hub offers for this silicon.
   *
   * Every string comes from the hub's own answer — the model name it published
   * and the chipset spelling it published it under. Nothing is matched fuzzily,
   * nothing is aliased by hand, and the canonical id recorded on the row is the
   * one the load-time guard will check on every later boot.
   *
   * Precision and runtime version are null because `HubModel` does not carry
   * them: null precision lets GenieX pick the bundle's own, and a null runtime
   * version skips a gate rather than inventing a bound. minRamMb is null for the
   * same reason — the fit label then reads "unknown", which is true.
   */
  installHubModel: async (hubModel: CompatibleHubModel) => {
    const npu = get().npu;
    if (!npu.available) {
      failInstall(
        set,
        hubModel.entry.name,
        npu.reason ?? "There is no Qualcomm NPU runtime in this build.",
      );
      return;
    }
    await runNpuInstall(set, get, {
      modelName: hubModel.entry.name,
      // Unchanged, and deliberately so: the AUTO / ai-hub-models experiment is
      // scoped to one known model. A generic hub row still asks for exactly
      // the identifier the catalogue returned, on the hub it came from.
      hub: "AIHUB",
      // The SoC IDENTIFIER, never the catalogue asset key. `ModelPullInput`
      // documents this field with SM8850/SM8750; `HubModel.chipsets` is a
      // different field on a different bean carrying AI Hub's manifest key
      // ("qualcomm-snapdragon-8-elite-gen5"). See CompatibleHubModel.
      chipset: hubModel.canonicalSoc,
      targetSoc: hubModel.canonicalSoc,
      displayName: hubModelLabel(hubModel.entry.name),
      precision: null,
      // The type the hub row already carries, unchanged. `listHubModels()`
      // reported it, the card displays it, and this is the same string going
      // back — not a second opinion about the model.
      modelType: wireModelType(hubModel.entry.modelType),
      runtimeVersion: null,
      minRamMb: null,
      role: "primary",
      artifact: "qairt_context",
      errorKey: hubModel.entry.name,
    });
  },

  // -- Manual bundle import -----------------------------------------------
  //
  // The hub path can fail for a reason no client code can fix: Qualcomm has
  // not published the asset for this chipset. A user who exported one
  // themselves with `qai-hub-models` should not be blocked on someone else's
  // release schedule.
  //
  // What this is NOT is a way around the compatibility guard. The identical
  // refusal runs first, on the identical catalog entry, so an imported bundle
  // still has to be for THIS silicon; and the manager does the same layout
  // validation, the same measurement and the same hashing it does for a
  // download, so the row that lands is indistinguishable from a pulled one
  // except in where the bytes came from.
  //
  // Deliberately separate from importLocalModel(), which imports a .gguf. The
  // two share no code, no directory and no validation, and merging them would
  // mean one function that sometimes means a file and sometimes a directory.
  importNpuBundle: async (
    model: NpuCatalogModel,
    uri: string,
    options?: { chipsetOverride?: boolean },
  ) => {
    set({ error: null });
    const chipsetOverride = options?.chipsetOverride === true;

    const npu = get().npu;
    if (!npu.available) {
      set({
        error:
          npu.reason ??
          "There is no Qualcomm NPU runtime in this build, so an NPU bundle cannot be imported.",
      });
      return;
    }

    // The same gate the download path runs, before the same work. An import
    // skips the hub, not the chipset check.
    const refusal = npuRefusalFor(
      backendModelRef({
        filePath: "",
        artifact: model.artifact,
        contextSize: 4096,
        displayName: model.displayName,
        targetSoc: model.targetSoc,
        runtimeVersion: model.runtimeVersion,
        quant: model.precision,
        chipsetOverride,
      }),
    );
    if (refusal) {
      set({ error: refusal });
      return;
    }

    if (
      get().installed.some((m) => m.runtimeModelName === pullIdentifier(model))
    ) {
      set({ error: `${model.displayName} is already installed.` });
      return;
    }

    const row = await insertModel({
      // The override is named in the row's own label, because an overridden
      // bundle is not the same proposition as a matched one and every screen
      // that lists models shows this string.
      displayName: chipsetOverride
        ? `${model.displayName} (NPU, chipset override)`
        : `${model.displayName} (NPU)`,
      filePath: "",
      quant: model.precision,
      sizeBytes: 0,
      minRamMb: model.minRamMb,
      contextSize: 4096,
      role: model.role,
      state: "downloading",
      backend: "qualcomm_npu",
      artifact: model.artifact,
      targetSoc: model.targetSoc,
      // A curated entry always declares one. A user-imported bundle declares
      // nothing, and an empty string recorded as a version would read as a
      // claim the artifact never made.
      runtimeVersion: model.runtimeVersion || null,
      runtimeModelName: pullIdentifier(model),
      trust: "unverified",
      // Persisted, because the same guard runs again at every load: without
      // this the bundle would import and then be refused at activation.
      chipsetOverride,
    });
    await get().refresh();

    // An import still emits progress — unpacking a multi-gigabyte .zip is not
    // instant, and a screen that looks frozen gets force-quit.
    const unsubscribe = onNpuPullProgress((p) => {
      if (p.modelName !== pullIdentifier(model)) return;
      set((state) => ({
        progress: {
          ...state.progress,
          [row.id]: {
            modelId: row.id,
            status: "downloading",
            bytesWritten: p.downloaded,
            bytesTotal: p.total,
            bytesPerSec: 0,
            etaSeconds: null,
          },
        },
      }));
    });

    // The picker hands back a content:// URI, which is not a filesystem path
    // and cannot be opened as a File by the native side. So the archive is
    // staged into app storage first — the same thing the GGUF import does —
    // and removed as soon as the manager has unpacked it. That costs a second
    // copy of a multi-gigabyte file for the duration of the import, which is
    // the price of the picker handing out URIs rather than paths.
    let staged: string | null = null;
    try {
      const dir = `${FileSystem.cacheDirectory}npu-import/`;
      await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(
        () => {},
      );
      staged = `${dir}bundle-${row.id}.zip`;
      await FileSystem.copyAsync({ from: uri, to: staged });

      const bundle = await npuImportBundle({
        modelName: pullIdentifier(model),
        localPath: staged,
        precision: model.precision,
        displayName: model.displayName,
      });

      // Identical to the download path on purpose: one definition of "a
      // bundle LODNARB will load", applied to both sources — and that includes
      // not destroying one the manager has already committed. npuImportBundle()
      // resolves on the same two conditions the download does, a completed
      // pullFlow and a non-null getPaths(), so a failure here is again LODNARB
      // disagreeing after the runtime said yes. The row is kept, recorded and
      // marked errored; the user decides whether it goes.
      const check = checkBundle(bundle as MeasuredBundle);
      if (!check.ok) {
        await finalizeBundle(row.id, {
          filePath: bundle.modelPath,
          tokenizerPath: bundle.tokenizerPath ?? null,
          sizeBytes: bundle.totalBytes,
          bundleFiles: toBundleFiles(bundle.files),
        });
        await setModelState(row.id, "error");
        await get().refresh();
        set({
          error:
            `${model.displayName}: ${check.message} The imported bundle has been ` +
            "KEPT — delete it from this screen if you want the space back.",
        });
        return;
      }

      await finalizeBundle(row.id, {
        filePath: bundle.modelPath,
        tokenizerPath: bundle.tokenizerPath ?? null,
        sizeBytes: bundle.totalBytes,
        bundleFiles: toBundleFiles(bundle.files),
      });
      await get().refresh();

      if (check.warnings.length > 0) set({ error: check.warnings.join(" ") });

      const active = await getActiveModel();
      if (!active) await get().activate(row.id);
    } catch (err) {
      await npuRemoveBundle(pullIdentifier(model)).catch(() => {});
      await removeModel(row.id);
      await get().refresh();
      set({ error: `${model.displayName}: ${describeGenieXFailure(err)}` });
    } finally {
      unsubscribe();
      // The staging copy has served its purpose either way: on success the
      // manager holds its own unpacked copy, on failure there is nothing to
      // resume from a half-read archive.
      if (staged) {
        await FileSystem.deleteAsync(staged, { idempotent: true }).catch(() => {});
      }
      set((state) => {
        const progress = { ...state.progress };
        delete progress[row.id];
        return { progress };
      });
    }
  },

  /**
   * Asks for a download to stop, and says so at once.
   *
   * ## Why this used to look broken
   *
   * On device: tap Cancel, nothing happens, tap it four more times, and about
   * thirty seconds later "Download canceled" appears. Two separate faults,
   * and only one of them was GenieX's.
   *
   * GenieX's half: `pullJob.cancel()` cancels a Kotlin coroutine, and
   * coroutine cancellation is cooperative. The pull is a blocking native call
   * collecting a Flow, so the runtime unwinds at its own pace — finishing or
   * aborting in-flight range requests, flushing `.progress`, releasing the
   * `.lock`. Thirty seconds is that, and nothing here can make it faster.
   *
   * Ours: this function used to `await npuRemoveBundle(...)` — which is
   * `ModelManagerWrapper.remove()`, and cannot take a bundle the pull still
   * holds — BEFORE it touched a single piece of state. So the whole unwind
   * elapsed before the screen changed, and every extra tap fired another
   * native cancel and another remove() at a bundle mid-unwind.
   *
   * Now: the flag goes up synchronously, the native cancel is sent exactly
   * once, and the teardown moved into the install's own unwind path where the
   * pull has already exited. The screen says "Canceling…" for as long as that
   * takes, which is the truth.
   */
  cancelNpuInstall: async (id: string) => {
    // Idempotent by design: the button is disabled the moment this runs, but a
    // double-tap can still land two calls, and two cancels are one cancel.
    if (get().npuCanceling[id]) return;

    if (!installIsLive(id)) {
      // No install running for this row — a leftover "downloading" row from a
      // process that was killed mid-pull. There is nothing to unwind, so the
      // teardown happens here, as it always did.
      const model = await getModelById(id);
      if (model && missingEngine(model) === "GenieX") {
        // Only GenieX knows where an unfinished download lies.
        set({ error: t("models.delete.place", { model: model.displayName }) });
        return;
      }
      if (model?.runtimeModelName) {
        await npuRemoveBundle(model.runtimeModelName).catch(() => {});
      }
      if (model) await removeModel(id);
      set((s) => {
        const progress = { ...s.progress };
        delete progress[id];
        return { progress };
      });
      await get().refresh();
      return;
    }

    // Synchronous, and first: this is the frame the user sees.
    const modelName = liveInstallModel(id);
    if (modelName) cancelingModels.add(modelName);
    set((s) => ({ npuCanceling: { ...s.npuCanceling, [id]: true } }));

    // The wait before the pull. During a retry backoff there is nothing for
    // npuCancelPull() to stop, and without the abort the loop would sit out
    // the countdown and then start an attempt already cancelled.
    abortInstall(id);
    npuCancelPull();
    // Nothing is awaited here. runNpuInstall's catch removes the bundle and
    // the row once pullFlow has actually exited, and its finally clears the
    // canceling flag — so the state reaches "canceled" when it is true.
  },

  // The NPU equivalent of Verify. It cannot appeal to an upstream digest --
  // there is none -- so it compares what is on disk against the baseline
  // recorded at install, and says plainly how much of the bundle that actually
  // covered. See npu-bundle.verifyAgainstBaseline.
  verifyNpuBundle: async (id: string) => {
    set({ busy: true, error: null });
    try {
      const model = await getModelById(id);
      if (!model?.runtimeModelName) return;
      const missing = missingEngineText(model);
      if (missing) {
        set({ error: missing });
        return;
      }

      const bundle = await npuBundleInfo(model.runtimeModelName);
      if (!bundle) {
        await setModelState(id, "error");
        await get().refresh();
        set({ error: `${model.displayName}: the bundle is gone -- reinstall it.` });
        return;
      }

      const structure = checkBundle(bundle as MeasuredBundle);
      if (!structure.ok) {
        await setModelState(id, "error");
        await get().refresh();
        set({ error: `${model.displayName}: ${structure.message}` });
        return;
      }

      const result = verifyAgainstBaseline(model.bundleFiles, bundle.files);
      if (!result.ok) {
        await setModelState(id, "error");
        await get().refresh();
        set({
          error: `${model.displayName} has changed since it was installed: ${result.problems.join(" ")}`,
        });
        return;
      }
      await setModelIntegrity(id, { state: "ready", sizeBytes: bundle.totalBytes });
      await get().refresh();
      set({
        error:
          `${model.displayName} still matches what was recorded at install ` +
          `(${result.checked} file${result.checked === 1 ? "" : "s"} by checksum, ` +
          `${result.unchecked} by size only -- Qualcomm publishes no checksums ` +
          `for these bundles).`,
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ busy: false });
    }
  },

  downloadFromCatalog: async (model: CatalogModel, lane?: DownloadLane) => {
    set({ error: null });

    // G22-M2 (D-M2-2). Which runtime is decided by the user before anything is
    // fetched, never defaulted. A build without GenieX has one runtime and
    // asks nothing.
    const laneChoice = isNpuBuild() && model.role === "primary";
    if (laneChoice && !lane) {
      set({ error: `Choose how to run ${model.displayName} before downloading it.` });
      return;
    }
    const genieX = lane?.runtime === "geniex_llama_cpp" ? lane : null;
    if (genieX) {
      if (!laneChoice) {
        set({ error: `${model.displayName} cannot be run with GenieX in this build.` });
        return;
      }
      // The same offers the chooser drew, asked again: a refusal here means
      // nothing is downloaded, not a download registered with another unit.
      const offer = genieXOffersForQuant(model.quant).find((o) => o.unit === genieX.unit);
      if (!offer?.offered) {
        set({ error: offer?.reason ?? `Unknown compute mode ${genieX.unit}.` });
        return;
      }
    }

    // A strict entry's exact file already on this device is never fetched a
    // second time. Its metadata is read (if it has not been), and a GenieX
    // choice is honoured as M1's registration of the row that holds it.
    if (model.strictFile) {
      const target = modelPathFor(baseName(model.preferredFile));
      const holder = (await listInstalled()).find((m) => m.filePath === target);
      if (holder) {
        if (holder.state === "ready") await get().checkCatalogQuant(holder.id);
        const checked = (await getModelById(holder.id)) ?? holder;
        const label = ggufFileTypeLabel(checked.ggufFileType);
        await get().refresh();
        if (!genieX) {
          set({ error: `${baseName(model.preferredFile)} is already on this device as "${checked.displayName}". Nothing was downloaded.` });
          return;
        }
        if (label !== model.quant) {
          set({ error: `${baseName(model.preferredFile)} is already on this device as "${checked.displayName}", but its GGUF metadata declares ${label ?? "no known quantization"}, not ${model.quant}. Nothing was downloaded or registered.` });
          return;
        }
        const altId = await get().registerGenieXAlternate(checked.id, genieX.unit);
        if (altId) {
          set({ error: `${baseName(model.preferredFile)} was already on this device as "${checked.displayName}"; nothing was downloaded. It is now registered for GenieX.` });
        }
        return;
      }
    }

    // Resolve the actual downloadable file from the live repo tree.
    let file: HfFile;
    let exactSize = true; // size came from the HF tree API → safe to verify
    try {
      const files = await listGgufFiles(model.hfRepo);
      if (model.strictFile) {
        const pick = pickStrictCatalogFile(files, model);
        if (!pick.ok) {
          set({ error: pick.reason });
          return;
        }
        file = pick.file;
      } else {
        const picked = pickFile(files, model.preferredFile, model.quant);
        if (!picked) throw new Error("No .gguf files found in this repo.");
        file = picked;
      }
    } catch (err) {
      const e = err as Error & { code?: string };
      if (e.code === "GATED") {
        set({
          error: `${model.displayName} requires a HuggingFace login (gated). Support coming soon.`,
        });
        return;
      }
      // D-M2-3: a strict entry without its listing has no digest to verify
      // against, and is refused rather than fetched on the catalog's word.
      if (model.strictFile) {
        set({
          error: `Could not list ${model.hfRepo} to confirm ${model.preferredFile} and its SHA-256 (${e.message}). Nothing was downloaded.`,
        });
        return;
      }
      // Legacy entries: network/listing failure falls back to the catalog's
      // approximate size, as before G22-M2.
      file = {
        path: model.preferredFile,
        sizeBytes: model.sizeBytesApprox,
        sha256: null,
      };
      exactSize = false;
    }

    const done = await runDownload(set, get, {
      repo: model.hfRepo,
      file,
      exactSize,
      displayName: model.displayName,
      // A strict entry's label is written only once the file's own metadata
      // has said it; until then the row claims no quantization.
      quant: model.strictFile ? null : model.quant,
      minRamMb: model.minRamMb,
      contextSize: model.contextSize,
      role: model.role,
      expectQuant: model.strictFile ? model.quant : null,
      // The first-model auto-activation loads llama.rn; a user who chose
      // GenieX did not ask for that.
      autoActivate: !genieX,
    });
    if (!done || !genieX || done.quantMismatch) return;

    // The registration M1 performs from "Run with GenieX", on the row that is
    // now ready and verified: same eligibility, same refusals, same shared-file
    // rules. A refusal leaves the llama.cpp row exactly as it is.
    const altId = await get().registerGenieXAlternate(done.id, genieX.unit);
    if (!altId) {
      const reason = get().error ?? "the registration was refused.";
      set({
        error: `${model.displayName} was downloaded and verified, but registering it for GenieX did not complete: ${reason} ` +
          `It is installed as a llama.cpp model; "Run with GenieX (experimental)" on its card can register it.`,
      });
    }
  },

  checkCatalogQuant: async (id: string) => {
    if (quantChecked.has(id)) return;
    quantChecked.add(id);
    try {
      const row = await getModelById(id);
      if (!row || !needsQuantCheck(row, CATALOG)) return;
      const meta = await readGgufFileMetadata(row.filePath);
      // Unreadable metadata records nothing: the row stays under Installed,
      // and nothing about it is claimed.
      if (!meta.ok) return;
      await setModelGgufMetadata(id, meta.fileType ?? null, ggufFileTypeLabel(meta.fileType));
      await get().refresh();
    } catch (err) {
      console.warn("[catalog] could not read GGUF metadata:", err);
    }
  },

  downloadFromRepo: async (repo, file, displayName) => {
    set({ error: null });
    await runDownload(set, get, {
      repo,
      file,
      exactSize: true,
      displayName,
      quant: null,
      minRamMb: null,
      contextSize: 4096,
      role: "primary",
    });
  },

  downloadFromAddress: async (file, choice) => {
    set({ error: null });
    try {
      await runDownload(set, get, addressDownload(file, file.fileName, {
        displayName: choice.displayName, quant: choice.quant, contextSize: 4096, role: "primary", minRamMb: null,
      }, choice.sha256));
    } catch (err) {
      set({ error: hideAddress(err instanceof Error ? err.message : String(err)) });
    }
  },

  continueDownload: async (id) => {
    if (get().progress[id]?.status === "downloading") return;
    const showStart = (on: boolean) => set((s) => {
      const progress = { ...s.progress };
      delete progress[id];
      if (on) progress[id] = { modelId: id, status: "downloading", bytesWritten: 0, bytesTotal: 0, bytesPerSec: 0, etaSeconds: null };
      return { progress };
    });
    showStart(true);
    set({ error: null });
    try {
      const row = await getModelById(id);
      if (!row || !isUnfinishedDownload(row)) { showStart(false); return; }
      if (!row.hfRepo) {
        const saved = await savedAddress(id);
        if (!saved) throw new Error(t("models.address.forgotten"));
        const now = await locate(saved.address);
        const same = sameFile(saved, now);
        await runDownload(set, get, {
          ...addressDownload({ ...now, address: saved.address }, row.hfFile!, row, saved.sha256),
          unfinished: { id, samePartial: same },
        });
        return;
      }
      const named = (await listGgufFiles(row.hfRepo!)).filter((f) => baseName(f.path) === row.hfFile);
      const same = named.find((f) => !!f.sha256 && f.sha256 === row.sha256);
      const file = same ?? named[0];
      if (!file) throw new Error(t("models.download.notListed", { repo: row.hfRepo! }));
      const strict = CATALOG.find((c) => c.strictFile && c.hfRepo === row.hfRepo && baseName(c.preferredFile) === row.hfFile);
      await runDownload(set, get, {
        repo: row.hfRepo!, file, exactSize: true, displayName: row.displayName, quant: row.quant,
        minRamMb: row.minRamMb, contextSize: row.contextSize, role: row.role,
        expectQuant: strict?.quant ?? null,
        // Bytes of another version of the file are not continued.
        unfinished: { id, samePartial: !!same },
      });
    } catch (err) {
      showStart(false);
      set({ error: t("models.download.notContinued", { reason: err instanceof Error ? err.message : String(err) }) });
    }
  },

  // SPIKE: hand a side-loaded GGUF directory to the GenieX model manager.
  //
  // The user chose these bytes — pushed over adb into the spike directory — so
  // no external digest exists for them and none ever will. That is the whole
  // reason this has its own integrity policy rather than borrowing the
  // downloader's, and the reason it may not borrow the downloader's CONCLUSION
  // either:
  //
  //   source        a local file the user supplied.
  //   integrity     established here, against a baseline computed at import.
  //   authenticity  NOT established. Nothing on this path can say who built
  //                 the file, and a locally computed hash cannot be made to.
  //
  // So the absence of a supplied checksum is not a reason to refuse, to warn,
  // or to withhold the model: there was never a checksum to be had, and
  // treating "the user gave us a file" as suspicious would make the only
  // import path this lane has unusable for the thing it was built to do. What
  // it IS a reason for is recording our own digest, which is what turns "we
  // know nothing about this file" into "we know what it was at import" — a
  // real, checkable property, and the strongest true one available.
  previewGenieXAlternate: async (originalId: string) => {
    const installed = await listInstalled();
    const original = installed.find((m) => m.id === originalId) ?? null;
    // Metadata is read only for a row that could otherwise qualify: a refusal
    // that needs no file read should not wait on one.
    const precheck = alternateEligibility(original, installed, { ok: true, architecture: "?" },
      { genieXInBuild: isNpuBuild(), modelsDir: MODELS_DIR });
    if (!precheck.ok) return precheck;
    const meta = await readGgufFileMetadata(original!.filePath);
    return alternateEligibility(original, installed, meta,
      { genieXInBuild: isNpuBuild(), modelsDir: MODELS_DIR });
  },

  registerGenieXAlternate: async (originalId: string, unit: GenieXComputeUnit) => {
    set({ busy: true, error: null });
    try {
      // Decided again here, not taken from an earlier preview: the list and
      // the file may have changed while the user read the dialog.
      const verdict = await get().previewGenieXAlternate(originalId);
      if (!verdict.ok) {
        set({ error: verdict.reason });
        return null;
      }
      const original = (await getModelById(originalId))!;
      const row = alternateRow(original, verdict);
      const unitRefusal = genieXUnitRefusal({ ...row, artifact: "gguf" }, unit);
      if (unitRefusal) {
        set({ error: unitRefusal });
        return null;
      }
      const inserted = await insertModel(row);
      try {
        await saveGenieXModelComputeUnit(inserted.id, unit);
      } catch (err) {
        // A row with no chosen mode cannot load (the lane refuses it), so it
        // is not left behind half-made. Only the ROW goes: the bytes are the
        // original's and were never touched.
        await removeModel(inserted.id);
        throw err;
      }
      genieXLlamaCppBackend.setModelComputeUnit(inserted.id, unit);
      await get().refresh();
      if (verdict.warnings.length) set({ error: verdict.warnings.join(" ") });
      return inserted.id;
    } catch (err) {
      set({ error: `Could not register the GenieX alternate: ${err instanceof Error ? err.message : String(err)}` });
      return null;
    } finally {
      set({ busy: false });
    }
  },

  importGenieXGguf: async (localPath: string, displayName: string) => {
    set({ busy: true, error: null });
    const request = genieXImportRequest(localPath, displayName);
    try {
      if (
        get().installed.some((m) => m.runtimeModelName === request.modelName)
      ) {
        set({ error: `${displayName} is already imported.` });
        return;
      }

      // The same native import the QAIRT path uses, with GGUF-shaped
      // arguments. `hub` is pinned to LOCALFS by the native side.
      const bundle = await npuImportBundle({
        modelName: request.modelName,
        localPath: request.localPath,
        displayName: request.displayName,
        precision: request.precision,
      });

      // The manifest's own word, before a row exists. The manager infers
      // `plugin_id = "llama_cpp"` for any directory of GGUFs; anything else
      // means this is not the lane that should own it, and the import is undone
      // rather than left behind as a row nothing can load.
      if (bundle.runtimeId !== "llama_cpp") {
        await npuRemoveBundle(request.modelName).catch(() => {});
        set({
          error:
            `${displayName} imported as a ${bundle.runtimeId ?? "runtime-less"} ` +
            "model, not a GenieX llama.cpp GGUF. It has been removed.",
        });
        return;
      }

      // The file the manager now owns, addressed the way expo-file-system
      // addresses files. Everything below and every later Verify reads THIS,
      // so the structural check, the baseline and the activation size check
      // are all about the same bytes.
      const modelUri = genieXModelUri(bundle.modelPath);

      // "Usable GGUF" established before the row exists, exactly as the SAF
      // import does it. The manager infers its manifest from FILE NAMES and
      // never opens the weights, so a renamed .zip or a truncated adb push
      // imports perfectly happily and only fails later, inside llama.cpp.
      const header = await checkGgufFile(modelUri);
      if (!header.ok) {
        await npuRemoveBundle(request.modelName).catch(() => {});
        set({
          error: `${displayName}: ${header.error ?? "not a valid GGUF file."} It has been removed.`,
        });
        return;
      }

      // The integrity baseline, computed over the imported copy. This is the
      // ONLY digest that can exist for this model: the user supplied the file,
      // so there is no published checksum to check it against and never will
      // be. It therefore establishes integrity FROM NOW ON — a later change is
      // detectable — and says nothing whatever about who published the bytes.
      //
      // A hash failure is not an import failure. There is no expected digest
      // for it to disagree with, so nothing is in doubt; the row simply records
      // no baseline and says so. Fail-closed belongs where a checksum was
      // supplied and did not match, which cannot happen on this path.
      let baseline: string | null = null;
      try {
        baseline = await sha256File(modelUri);
      } catch {
        baseline = null;
      }

      await insertModel(
        genieXImportedRow(bundle, {
          displayName,
          modelName: request.modelName,
          sha256: baseline,
        }),
      );
      await get().refresh();
    } catch (err) {
      // Nothing half-imported is left behind: the manager's copy goes even if
      // it was the row insert that failed.
      await npuRemoveBundle(request.modelName).catch(() => {});
      set({ error: `${displayName}: ${describeGenieXFailure(err)}` });
    } finally {
      set({ busy: false });
    }
  },

  // Import an arbitrary local .gguf — one the user downloaded elsewhere, merged
  // themselves, or quantized by hand. No HuggingFace repo, no catalog entry and
  // no filename convention is required; the file comes in through the system
  // file picker (SAF) exactly as before.
  //
  // STORAGE: the picked URI is used ONCE, as a copy source. The bytes land in
  // the app-private models directory and everything afterwards — the header
  // check, the hash, llama.cpp, every later load — reads that copy. Nothing
  // outside the app can rewrite it, which is why an import-time baseline plus
  // a size check on load is enough and no multi-GB re-hash happens at startup.
  //
  // Checksum policy, in order:
  //   1. a digest the user supplied (pasted, or an adjacent `.sha256`) → the
  //      file MUST match it. Mismatch, or hashing that fails, rejects the
  //      import — same fail-closed rule as a HuggingFace download. This is the
  //      stronger claim, and stays distinct: the user vouched for a specific
  //      digest and the bytes agreed with it.
  //   2. no digest → the import proceeds, because explicitly picking a file IS
  //      the trust decision. We hash it anyway and keep that as a baseline, so
  //      an unexpected change to the file later is detectable. That is
  //      integrity from import onwards; it says nothing about provenance.
  //
  // (2) is NOT a weaker version of (1) that could be upgraded by asking harder.
  // It is a different claim about a different thing, which is why the two get
  // different trust values and different words on the card.
  importLocalModel: async (
    uri: string,
    name: string,
    expectedSha256?: string | null,
    onOriginal?: (original: ImportedOriginal) => void,
  ) => {
    if (get().importing) return;
    const fileName = name.endsWith(".gguf") ? name : `${name}.gguf`;
    const startedAt = Date.now();
    set({ importing: { name: fileName, phase: "copy", bytesWritten: 0, bytesTotal: 0, etaSeconds: null }, error: null });
    // Android may otherwise stop the app when the user leaves it during a long copy.
    startLodnarbService().catch(() => {});
    try {
      await ensureModelsDir();
      // The one from the app's start first: it must not see the file of this import.
      await leftovers;
      await removeUnfinishedImports();
      // Never import onto an existing file. Two different models can easily
      // share a name ("model.gguf"), and adopting the bytes already there would
      // silently import the WRONG file — worse, a checksum mismatch would then
      // delete a model the user still has installed. Take a free name instead.
      const finalPath = await freeModelPath(fileName);
      const copyPath = unfinishedImportPath(finalPath);
      let phaseAt = startedAt;
      const copied = await importModelFile(uri, copyPath, (phase, done, total) => {
        if (get().importing?.phase !== phase) phaseAt = Date.now();
        const rate = computeRate(0, phaseAt, done, Date.now());
        set({ importing: { name: fileName, phase, bytesWritten: done, bytesTotal: Math.max(0, total),
          etaSeconds: etaSeconds(done, total, rate) } });
      });
      set({ busy: true, importing: { name: fileName, phase: "finishing", bytesWritten: copied.sizeBytes,
        bytesTotal: copied.sizeBytes, etaSeconds: null } });

      // Cheap structural check before the native parser sees the path: catches a
      // damaged or mis-picked file with a clear message. Not a safety
      // boundary — see gguf-header.ts.
      const header = await checkGgufFile(copyPath);
      if (!header.ok) {
        await deleteModelFile(copyPath);
        set({ error: header.error ?? "Not a valid GGUF file." });
        return;
      }

      // A digest the user gave us wins; otherwise look for one next to the file.
      const expected =
        normalizeSha256(expectedSha256) ??
        parseSha256File(expectedSha256) ??
        (await readAdjacentChecksum(uri));
      const digest = normalizeSha256(copied.sha256);
      if (expected && digest !== expected) {
        await deleteModelFile(copyPath);
        set({
          error:
            "That file does not match the SHA-256 you provided. Nothing was " +
            "imported.",
        });
        return;
      }
      await FileSystem.moveAsync({ from: copyPath, to: finalPath });

      const trust: ModelTrust = expected
        ? "verified_user_checksum"
        : digest
          ? "user_supplied_baseline"
          : "unverified";

      const valid = await validateGguf(finalPath);
      if (!valid.ok) {
        await deleteModelFile(finalPath);
        set({ error: valid.error ?? "Invalid GGUF file." });
        return;
      }

      const model = await insertModel({
        displayName: fileName.replace(/\.gguf$/i, ""),
        filePath: finalPath,
        hfFile: finalPath.split("/").pop() ?? fileName,
        sizeBytes: copied.sizeBytes,
        contextSize: 4096,
        role: "primary",
        state: "ready",
        sha256: digest,
        trust,
      });

      // What this file's own chat template says about a reasoning channel,
      // read out of the metadata `validateGguf` just returned: no second
      // native read, no model load, and nothing inferred from the name the
      // user's file happens to have.
      //
      // Scoped off the INSERTED ROW rather than off the values above, so the
      // scope matches what `deriveMissingThinkingRecords` will compute on the
      // next refresh. A scope assembled by hand that disagreed by one field
      // would re-derive on every refresh forever.
      // In its own try: the file is imported and the row exists by now, so a
      // diagnostics write that fails must not report the import as failed.
      try {
        await setModelThinkingCapability(
          model.id,
          thinkingRecordFromGgufInfo(model, valid.info),
        );
      } catch (err) {
        console.warn("[thinking] could not record capability:", err);
      }

      await get().refresh();
      set({ importing: null });
      if (copied.originalDeletable) onOriginal?.({ uri, name: fileName, keptPath: finalPath, sizeBytes: copied.sizeBytes });
      await startIfFirst(get, model.id);
    } catch (err) {
      set({ error: importErrorText(err) });
    } finally {
      set({ busy: false, importing: null });
    }
  },

  cancelImport: () => cancelModelImport(),

  deleteOriginal: async (original) => {
    try {
      await deleteImportedOriginal(original.uri, original.keptPath);
    } catch (err) {
      set({ error: t("models.import.originalKept", { file: original.name, reason: err instanceof Error ? err.message : String(err) }) });
    }
  },

  // On-demand re-check, and the way back for a model that has been marked
  // unusable.
  //
  // Re-downloading multi-GB weights to fix a DATABASE row is the wrong answer,
  // and deleting the user's file to "fix" it is worse. So this re-establishes
  // the facts from the bytes that are already on disk:
  //
  //   digest matches the repo's published oid → verified_upstream, usable again
  //   digest matches the one on record        → trust kept, usable again
  //   digest mismatch                         → errored, NOT activated, said plainly
  //   no digest obtainable                    → stays unverified (nothing is
  //                                             claimed), but an intact file is
  //                                             made usable rather than stranded
  //
  // Manual by design: hashing several GB takes seconds, which does not belong
  // in a cold start (activate() does the cheap size check instead).
  verifyIntegrity: async (id: string) => {
    set({ busy: true, error: null });
    try {
      const model = await getModelById(id);
      if (!model) return;
      const missing = missingEngineText(model);
      if (missing) {
        set({ error: missing });
        return;
      }

      const info = await FileSystem.getInfoAsync(model.filePath);
      if (!info.exists) {
        await setModelState(id, "error");
        await get().refresh();
        set({ error: `${model.displayName}: the file is gone — re-download it.` });
        return;
      }
      const actualSize = info.size ?? 0;

      const digest = await sha256File(model.filePath);
      if (digest === null) {
        set({ error: "File hashing is unavailable on this build." });
        return;
      }

      // The authoritative digest, when the model came from a repo. A network
      // failure here is NOT a verification failure — it is not knowing.
      let upstream: string | null = null;
      let upstreamReachable = true;
      if (model.hfRepo && model.hfFile) {
        try {
          upstream = normalizeSha256(await fetchExpectedSha256(model.hfRepo, model.hfFile));
        } catch {
          upstreamReachable = false;
        }
      }

      if (upstream) {
        if (digest === upstream) {
          await setModelIntegrity(id, {
            sha256: digest,
            trust: "verified_upstream",
            state: "ready",
            sizeBytes: actualSize,
          });
          await get().refresh();
          set({ error: `${model.displayName} verified against ${model.hfRepo}. Ready to use.` });
          return;
        }
        await setModelState(id, "error");
        await get().refresh();
        set({
          error: `${model.displayName} does NOT match the SHA-256 published by ${model.hfRepo}. It has not been activated — delete and re-download it.`,
        });
        return;
      }

      // No upstream digest. Fall back to whatever was recorded for this file.
      const recorded = normalizeSha256(model.sha256);
      if (recorded) {
        if (digest === recorded) {
          await setModelIntegrity(id, { state: "ready", sizeBytes: actualSize });
          await get().refresh();
          set({ error: `${model.displayName} still matches its recorded SHA-256.` });
          return;
        }
        await setModelState(id, "error");
        await get().refresh();
        set({
          error: `${model.displayName} has CHANGED since it was recorded. It has not been activated.`,
        });
        return;
      }

      // Nothing authoritative to check against. Say so rather than implying a
      // pass — but an intact file should not be stranded either, so record the
      // digest as a baseline and let it be used, still labelled unverified.
      await setModelIntegrity(id, {
        sha256: digest,
        trust: "unverified",
        state: "ready",
        sizeBytes: actualSize,
      });
      await get().refresh();
      set({
        error: upstreamReachable
          ? `${model.displayName}: its repository publishes no SHA-256, so it stays unverified. The file is intact and usable.`
          : `${model.displayName}: couldn't reach ${model.hfRepo} to check it, so it stays unverified. The file is intact and usable.`,
      });
    } catch (err) {
      set({ error: err instanceof Error ? err.message : String(err) });
    } finally {
      set({ busy: false });
    }
  },

  activate: async (id: string) => {
    // Already active AND actually resident: the tap has nothing to do.
    // Deliberately synchronous, read from store state before anything awaits,
    // so a card that is already Active never flashes "Loading model…" on its
    // way to finding that out. Tearing down a warm QAIRT session and building
    // an identical one costs the user 14 s to arrive where they already were,
    // and the ~6 ms warm reuse in the diagnostics is exactly what that would
    // throw away.
    // "Already active AND the loaded session is the one a load would build now."
    //
    // The second half used to be `engine.loaded && engine.path === filePath` —
    // model IDENTITY, which is not the same question. A GenieX llama.cpp model
    // loaded as `npu` and then re-activated after the compute unit was switched
    // to `hybrid` satisfied that test perfectly, so activation returned here,
    // the native session was never rebuilt, and the run went on executing on
    // pinned HTP0 while everything downstream called it hybrid. sessionMatches()
    // asks the backend what configuration it WOULD load with and compares it to
    // what the live session was built with, so a changed setting reloads and an
    // unchanged one still costs nothing.
    const known = get().installed.find((m) => m.id === id);
    if (known?.isActive && sessionMatches(backendModelRef(known))) {
      return;
    }

    // The second tap on the card that is already loading. Join the load that is
    // running rather than start another: awaiting activate() has to mean "this
    // model is now active", and a caller told that early (remove(),
    // reloadActive()) would act on a model still ten seconds away.
    if (inFlightActivation?.id === id) return inFlightActivation.promise;

    // Never build a session while one is being torn down: join the unload
    // first. Whether activation may then PROCEED is decided by the fault
    // below, not by whether this promise rejected — an unload that released
    // the weights and then failed to write a row leaves a runtime that is
    // perfectly safe to load into, and refusing it would strand the user.
    if (inFlightUnload) {
      await inFlightUnload.catch(() => {});
    }

    // A runtime fault outlives the unload that raised it. It means the weights
    // may still be resident, so refuse to allocate a second multi-gigabyte
    // session on top of them until an unload proves the slot is empty.
    const fault = get().runtimeFault;
    if (fault) {
      failActivation(
        set,
        id,
        `Cannot activate model: the previous unload left the model runtime in an unknown state (${fault}). Unload must succeed first.`,
      );
      return;
    }

    // A test of this phone or music generation needs its whole memory.
    const owner = currentEngineOwner();
    if (owner?.surface === "system") {
      failActivation(set, id, t(owner.reason === "music" ? "music.error.modelSwitchBusy" : "phoneTest.running"));
      return;
    }

    // A DIFFERENT model while one is loading. Refused, not queued: the load in
    // flight owns the single runtime slot for the next ~14 s, and a queue would
    // only mean waiting 28 s for a model that was asked for once. Refusing says
    // so on the row — it is never a silent no-op.
    if (inFlightActivation) {
      const pendingId = inFlightActivation.id;
      const other =
        get().installed.find((m) => m.id === pendingId)?.displayName ??
        "another model";
      failActivation(
        set,
        id,
        `Still loading ${other}. Wait for it to finish, then try again.`,
      );
      return;
    }

    const promise = runActivation(set, get, id).finally(() => {
      inFlightActivation = null;
      set({ activating: null });
      // Always reflect what's actually loaded in native, even if the registry
      // write failed after a successful load (H2).
      useChatStore.getState().updateModelStatus();
    });
    inFlightActivation = { id, promise };
    return promise;
  },

  // Reload the active model so changed perf settings (threads/mlock/KV quant)
  // take effect — a no-op if nothing is active, and a no-op if nothing is
  // LOADED.
  reloadActive: async (expectedModelId) => {
    // Never unload from underneath a load that is already running. Without
    // this, a perf change landing during an activation would release the
    // session GenieX is still building, and the activate() below would join
    // that same pending load instead of starting the reload it was asked for.
    if (inFlightActivation) await inFlightActivation.promise.catch(() => {});
    if (inFlightUnload) await inFlightUnload.catch(() => {});
    const fault = get().runtimeFault;
    if (fault) {
      throw new Error(
        `Cannot reload model: the model runtime is in an unknown state (${fault}).`,
      );
    }
    // A reload reloads. It does not LOAD.
    //
    // This used to ask only `getActiveModel()`, which answers "which model is
    // SELECTED" — not "is a session loaded". A row can be selected with an
    // empty runtime for perfectly ordinary reasons: an assistant-only launch
    // boots with loadModel:false and the chat screen that would call
    // ensureModelLoaded() never mounts, and a boot whose auto-load failed keeps
    // the selection on purpose rather than making the user re-download a
    // multi-GB model. Reaching here in that state made releaseNativeSession() a
    // no-op and turned the re-activation below into a first load — which is how
    // nudging CPU threads on a device with nothing loaded built a QAIRT session
    // for the selected Gemma bundle. Asked of the engine, before the registry,
    // because the engine is the one that knows.
    if (!isLoaded()) return;
    const active = await getActiveModel();
    if (!active) return;
    if (expectedModelId && (active.id !== expectedModelId || getModelInfo().path !== active.filePath)) return;
    // Deliberately NOT get().unload(): a reload is not a deselection. unload()
    // clears is_active, so a reload whose re-activation then fails — an OOM on
    // a perf change is the realistic case — left the registry with no active
    // model at all, losing the user's choice and their model on the next boot.
    // The release still goes through the same definition of a fault, so a
    // native teardown that leaves weights resident stops the reload here
    // instead of loading a second session on top of them.
    const released = await releaseNativeSession();
    if (!released.ok) {
      if (released.stillLoaded) set({ runtimeFault: released.message });
      useChatStore.getState().updateModelStatus();
      throw new Error(`Model reload failed: ${released.message}`);
    }
    useChatStore.getState().updateModelStatus();
    await get().activate(active.id);
    // activate() reports load failures via store state, never by throwing —
    // surface them here so callers (Settings updatePerf) can actually revert
    // a rejected setting instead of silently ending up with no model loaded.
    if (!getModelInfo().loaded) {
      throw new Error(get().error ?? "Model reload failed");
    }
  },

  // Explicitly release the loaded model session without deleting model files
  // or installation metadata.
  rest: async (why, claim) => {
    const owner = currentEngineOwner();
    if (owner && !(claim && claimIsLive(claim) && owner.turnId === claim.turnId)) return false;
    if (inFlightUnload || inFlightActivation || get().runtimeFault || !isLoaded()) return false;
    const work = (async () => {
      const released = await releaseNativeSession();
      if (!released.ok) {
        set({
          ...(released.stillLoaded ? { runtimeFault: released.message } : {}),
          error: `Failed to unload model: ${released.message}`,
        });
      }
      useChatStore.getState().updateModelStatus();
      if (released.ok) useChatStore.setState({ modelResting: why });
      return released.ok;
    })().finally(() => {
      inFlightUnload = null;
      set({ unloading: false });
    });
    inFlightUnload = work.then(() => undefined);
    set({ unloading: true });
    noteResting(work);
    return work;
  },

  unload: async () => {
    // A rest keeps the model selected, so it is no substitute for what the user asks here.
    // Awaited only then: what follows must be registered before anything else can start.
    if (isResting()) await restSettled();
    useChatStore.setState({ modelResting: null });
    // If an unload is already running, join it (idempotent, double-tap safe).
    if (inFlightUnload) return inFlightUnload;

    // Registered SYNCHRONOUSLY, before anything awaits. The wait for an
    // in-flight activation used to sit out here, above the assignment, which
    // left `inFlightUnload` null across that await — so a second caller sailed
    // past the check above and started its own unload. Two ran, the first
    // one's `finally` cleared the second one's registration, and
    // `unloadInFlight()` then lied to remove() and activate().
    set({ unloading: true, error: null });

    const promise = (async () => {
      try {
        // Never unload from underneath a load that is actively building.
        if (inFlightActivation) {
          await inFlightActivation.promise.catch(() => {});
        }

        // --- Phase 1: native teardown. ------------------------------------
        // The only phase whose failure says anything about the runtime, and
        // therefore the only one that may raise a runtime fault.
        const released = await releaseNativeSession();
        if (!released.ok) {
          // Clear is_active even here. app/(shell)/index.tsx's focus effect calls
          // ensureModelLoaded(), and a row still marked active would send it
          // to build a second session on top of one that may still be there.
          await clearActiveModel().catch(() => {});
          useChatStore.getState().updateModelStatus();
          await get().refresh().catch(() => {});
          set({
            // Only when the weights may STILL be resident. A throw on the way
            // out of a release that did free them is a bad exit, not a fault.
            ...(released.stillLoaded ? { runtimeFault: released.message } : {}),
            error: `Failed to unload model: ${released.message}`,
          });
          throw new Error(released.message);
        }

        // The runtime is provably empty from here on, whatever happens below.
        // Said once, before the bookkeeping, so a recovery unload clears the
        // fault it was tapped to clear even if the database is still unwell.
        set({ runtimeFault: null });

        // --- Phase 2: bookkeeping. ----------------------------------------
        // The weights are gone. A SQLite write or a device-caps probe failing
        // here says NOTHING about the native runtime, so it surfaces as an
        // error and never as a fault: `refresh()` awaits prepareNpuBackend(),
        // four native-bridge calls on an NPU build, and letting one of those
        // poison the fault state would lock the user out of activating any
        // model for the rest of the process over a transient probe.
        try {
          await clearActiveModel();
          useChatStore.getState().updateModelStatus();
          await get().refresh();
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          useChatStore.getState().updateModelStatus();
          set({
            error: `Model unloaded, but saving that could not be completed: ${msg}`,
          });
          throw err;
        }
      } finally {
        inFlightUnload = null;
        set({ unloading: false });
      }
    })();

    inFlightUnload = promise;
    return promise;
  },

  remove: async (id: string) => {
    // Join an in-flight unload before reading any state: everything below
    // asks what the runtime is holding, and the answer is not settled until
    // that finishes. Whether the delete may then proceed is decided by the
    // fault and the engine's own `isLoaded()` below, not by whether the
    // promise rejected.
    if (inFlightUnload) {
      await inFlightUnload.catch(() => {});
    }
    // Deleting the bundle a QAIRT session is being created from is the one
    // overlap the engine lock cannot help with: the native load holds no
    // reference the model manager would refuse to remove, and the unload below
    // would race the build. Refused while that load is in flight, and said so.
    if (inFlightActivation?.id === id) {
      const name =
        get().installed.find((m) => m.id === id)?.displayName ?? "This model";
      failActivation(set, id, `${name} is still loading — wait, then delete.`);
      return;
    }
    const model = await getModelById(id);
    if (!model) return;
    const wasActive = model.isActive;
    if (wasActive) useChatStore.setState({ modelResting: null });

    // Without GenieX in the app, its files are deleted here (lib/models/geniex-files.ts).
    // Asked before anything is unloaded: a refusal changes nothing.
    const withoutManager = !!model.runtimeModelName && missingEngine(model) === "GenieX";
    if (withoutManager && !genieXFolder(model, FileSystem.documentDirectory ?? "")) {
      set({ error: t("models.delete.place", { model: model.displayName }) });
      return;
    }

    // Is the live session holding THIS model's files? The registry's own flag,
    // or the engine's loaded path pointing at this row — all three lanes
    // (llama.rn, QAIRT, GenieX llama.cpp) set currentModelPath, so the path
    // answers for a bundle as well as for a GGUF.
    // Other rows naming the same bytes (G22-M1: an alternate registration and
    // the row it shares a file with). Read once, before anything is unloaded.
    const sharers = await otherRowsNamingFile(model);
    const heldByRuntime = (m: InstalledModel) => {
      const i = getModelInfo();
      if (!i.loaded) return false;
      // Loaded but unnamed should not happen; if it ever does, "maybe" is the
      // only honest answer, and guessing "no" is the guess that unlinks a file
      // the runtime has open.
      if (!i.path) return true;
      if (i.path !== m.filePath) return false;
      // Same path, and another row names it too: the path cannot say WHICH row
      // the session was built for, the session's own row id can. Without one,
      // "maybe" again. When this row is not the one loaded, its bytes stay
      // (a sharer names them) and the other row's session is left alone.
      if (sharers.length > 0) {
        const loadedId = loadedSession()?.modelId ?? null;
        return loadedId === null || loadedId === m.id;
      }
      return true;
    };
    const isThisModelLoaded = wasActive || heldByRuntime(model);

    // A runtime fault means native teardown may have left the weights — and
    // the file handles — in place. Scoped to the model the runtime is holding:
    // deleting an unrelated model to free space is what a user does to
    // recover, and a fault about someone else's session is no reason to
    // refuse it.
    const fault = get().runtimeFault;
    if (fault && isThisModelLoaded) {
      const msg = `Cannot delete model: the model runtime is in an unknown state (${fault}). Unload must succeed before deleting this model.`;
      set({ error: msg });
      throw new Error(msg);
    }

    // Only when the runtime is holding THIS model. The condition used to also
    // fire on `engine loaded && no active row`, so deleting an unrelated
    // inactive model tore down the session the user was chatting with
    // whenever a load had succeeded but its registry write had not.
    if (isThisModelLoaded) {
      await get().unload();
    }

    // Last word before the unlink is the engine's, not ours.
    if (isLoaded() && (wasActive || heldByRuntime(model))) {
      const msg = "Cannot delete model: backend is still loaded.";
      set({ error: msg });
      throw new Error(msg);
    }
    // Deleting a bundle means asking the runtime that owns it; the path in
    // file_path points INTO the GenieX cache, and unlinking one file out of a
    // multi-file bundle would leave the rest stranded and the manager still
    // believing it has the model.
    //
    // The test is OWNERSHIP — a `runtime_model_name` — not the artifact type.
    // It used to be `isNpuModel(model) && …`, which described the same set only
    // because every GenieX-owned row was a QAIRT bundle, whose artifact is
    // `qairt_context`. A GenieX llama.cpp model breaks that coincidence: its
    // artifact is `gguf`, so isNpuModel() is false, and its file_path points at
    // a .gguf INSIDE the manager's own model directory. The old branch would
    // have unlinked that one file and left geniex.json, the tokenizer and the
    // .lock behind — with the manager still listing the model and getPaths()
    // still resolving to a path that no longer exists. The next load would then
    // fail inside the runtime instead of at a check LODNARB could explain.
    // Pinned in both directions by lib/store/__tests__/geniex-gguf-lifecycle.
    //
    // Shared bytes (G22-M1): a file another row still names is not unlinked,
    // whichever of the two rows is deleted first. Only the row goes; the last
    // row to name the file takes the file with it.
    let leftNote: string | null = null;
    if (withoutManager) {
      const result = await deleteGenieXFiles(model, await listInstalled())
        .catch(() => ({ ok: false as const, reason: "failed" as const, left: [] as string[] }));
      if (!result.ok) {
        // The entry stays, so that Delete can be tried again.
        await get().refresh();
        set({ error: result.reason === "place"
          ? t("models.delete.place", { model: model.displayName })
          : t("models.delete.failed", { model: model.displayName, count: result.left.length || "some" }) });
        return;
      }
      if (result.unknown.length > 0) {
        leftNote = t("models.delete.leftUnknown", { model: model.displayName, count: result.unknown.length });
      } else if (result.shared.length > 0) {
        leftNote = t("models.delete.leftShared", { model: model.displayName, count: result.shared.length });
      }
    } else if (model.runtimeModelName) {
      await npuRemoveBundle(model.runtimeModelName).catch(() => {});
    } else if (sharers.length === 0) {
      await deleteModelFile(model.filePath);
    }
    await removeModel(id);
    await forgetAddress(id);

    // Removing the active model: promote another ready model so the app isn't
    // left with no model loaded while others are installed (M1).
    if (wasActive) {
      const replacement = (await listInstalled()).find(
        (m, _i, rows) => m.id !== id && m.state === "ready" && !missingEngine(m) &&
          mayStartByItself(m, rows, get().caps?.totalRamMb),
      );
      if (replacement) await get().activate(replacement.id);
    }
    await get().refresh();
    if (leftNote) set({ error: leftNote });
  },

  cancel: async (id: string) => {
    // Asked synchronously, before any database round trip: a live NPU install
    // is the case where the first frame after the tap has to say "Canceling",
    // and a read on the way there is a frame the user spends looking at a
    // button that appears to have done nothing.
    if (installIsLive(id)) {
      await get().cancelNpuInstall(id);
      return;
    }
    const model = await getModelById(id);
    // An NPU install is not an HTTP download task and has no file of its own to
    // unlink; it is cancelled through the runtime that started it.
    if (model && isNpuModel(model)) {
      await get().cancelNpuInstall(id);
      return;
    }
    await cancelTask(id);
    await forgetAddress(id);
    if (model) {
      await deleteModelFile(model.filePath);
      await removeModel(id);
    }
    set((s) => {
      const progress = { ...s.progress };
      delete progress[id];
      return { progress };
    });
    await get().refresh();
  },

  clearError: () => set({ error: null }),
}));

// The first unused path for this filename: `model.gguf`, then `model-2.gguf`,
// `model-3.gguf`... Bounded, so a filesystem that reports every path as
// existing can't spin here.
/**
 * Loads a new model when none is selected: on the NPU engine where Automatic means that, and
 * otherwise only when it fits into memory. Otherwise nothing loads, and its card says why.
 */
async function startIfFirst(get: Getter, id: string): Promise<void> {
  if (autoActivateInFlight) return;
  autoActivateInFlight = true;
  try {
    if (await getActiveModel()) return;
    const model = get().installed.find((m) => m.id === id) ?? (await getModelById(id));
    if (!model) return;
    const moved = await settleEngine(model, false);
    if (moved) await get().refresh();
    if (moved || mayStartByItself(model, get().installed, get().caps?.totalRamMb)) {
      await get().activate(id);
    }
  } finally {
    autoActivateInFlight = false;
  }
}

function importErrorText(err: unknown): string | null {
  const { code, message, userInfo } = err as { code?: string; message?: string; userInfo?: { needed?: number; free?: number } };
  if (code === "CANCELLED") return null;
  if (code === "NO_SPACE") {
    return t("models.import.noSpace", { needed: formatBytes(userInfo?.needed ?? 0), free: formatBytes(userInfo?.free ?? 0) });
  }
  if (code === "NOT_GGUF") return t("models.import.notGguf");
  return t("models.import.failed", { reason: message ?? String(err) });
}

async function freeModelPath(fileName: string): Promise<string> {
  const base = fileName.replace(/\.gguf$/i, "");
  for (let n = 1; n <= 50; n++) {
    const candidate = modelPathFor(n === 1 ? fileName : `${base}-${n}.gguf`);
    const info = await FileSystem.getInfoAsync(candidate);
    if (!info.exists) return candidate;
  }
  // 50 files of the same name is not a real situation; fall back to a unique
  // suffix rather than failing the import.
  return modelPathFor(`${base}-${Date.now()}.gguf`);
}

/** What `runDownload` needs for a direct address. */
function addressDownload(
  file: Pick<AddressFile, "address" | "url" | "size" | "ranges" | "version">, fileName: string,
  row: Pick<InstalledModel, "displayName" | "quant" | "contextSize" | "role" | "minRamMb">, sha256: string | null,
): Parameters<typeof runDownload>[2] {
  return {
    repo: null, direct: file, exactSize: true,
    file: { path: fileName, sizeBytes: file.size ?? 0, sha256 },
    displayName: row.displayName, quant: row.quant, contextSize: row.contextSize, role: row.role, minRamMb: row.minRamMb,
  };
}

// Shared download flow for catalog, ad-hoc repo and direct-address downloads.
async function runDownload(
  set: (partial: Partial<ModelState> | ((s: ModelState) => Partial<ModelState>)) => void,
  get: () => ModelState,
  args: {
    /** Null: from a direct address, which is then in `direct`. */
    repo: string | null;
    direct?: Pick<AddressFile, "address" | "url" | "size" | "ranges" | "version">;
    file: HfFile;
    exactSize: boolean;
    displayName: string;
    quant: string | null;
    minRamMb: number | null;
    contextSize: number;
    role: InstalledModel["role"];
    /**
     * G22-M2: the quantization the file's own GGUF metadata must declare
     * (strict catalog entries). Read after validation and recorded on the row;
     * a mismatch keeps the row, labelled with what it really is.
     */
    expectQuant?: string | null;
    /** The row of a download that stopped, instead of a new one. */
    unfinished?: { id: string; samePartial: boolean };
    /** Auto-activate the first model installed (default true). */
    autoActivate?: boolean;
  },
): Promise<{ id: string; quantMismatch: boolean } | null> {
  const fileName = baseName(args.file.path);
  // The downloader writes to exactly this path, and on failure unlinks it. A
  // row that already names it — an earlier download of the same file, or an
  // alternate GenieX registration (G22-M1) whose original row was deleted —
  // would have its live bytes overwritten or removed. Refused, never renamed:
  // the existing entry is the one the user has to deal with first.
  const target = modelPathFor(fileName);
  const holder = (await listInstalled()).find((m) => m.filePath === target && m.id !== args.unfinished?.id);
  if (holder) {
    set({ error: `${fileName} is already on this device as "${holder.displayName}". Delete that entry first to download it again.` });
    return null;
  }
  if (args.unfinished) {
    // Canceled while the repository was being asked.
    if (!(await getModelById(args.unfinished.id))) return null;
    await setModelIntegrity(args.unfinished.id, { state: "downloading", sha256: args.file.sha256, sizeBytes: args.file.sizeBytes });
  }
  const id = args.unfinished?.id ?? (await insertModel({
    displayName: args.displayName,
    hfRepo: args.repo,
    hfFile: fileName,
    filePath: modelPathFor(fileName),
    quant: args.quant,
    sizeBytes: args.file.sizeBytes,
    minRamMb: args.minRamMb,
    sha256: args.file.sha256,
    contextSize: args.contextSize,
    role: args.role,
    state: "downloading",
  })).id;

  const direct = args.direct;
  if (direct) await saveAddress(id, { ...direct, sha256: args.file.sha256 });

  set((s) => ({
    progress: {
      ...s.progress,
      [id]: {
        modelId: id,
        status: "downloading",
        bytesWritten: 0,
        bytesTotal: args.file.sizeBytes,
        bytesPerSec: 0,
        etaSeconds: null,
      },
    },
  }));
  await get().refresh();

  const outcome = await downloadModel({
    modelId: id,
    url: direct ? direct.url : resolveUrl(args.repo!, args.file.path),
    ...(direct ? { headers: PLAIN } : {}),
    ...(direct?.ranges && direct.size ? { mayContinue: () => mayContinue(direct.url, direct) } : {}),
    fileName,
    expectedBytes: args.file.sizeBytes,
    verifySize: args.exactSize,
    // HuggingFace's LFS oid for this file. When present the downloader refuses
    // to promote a file that doesn't hash to it; when absent (non-LFS file, or
    // the repo listing failed and we fell back to the catalog) the download is
    // committed unverified and the user is told so below.
    expectedSha256: args.file.sha256,
    continuePartial: args.unfinished?.samePartial ?? false,
    onProgress: (p) =>
      set((s) => ({
        progress: {
          ...s.progress,
          [id]: { modelId: id, status: "downloading", ...p },
        },
      })),
    onResumeToken: (token) => {
      setResumeToken(id, token).catch(() => {});
    },
  });

  if (direct) {
    if (outcome.error) outcome.error = hideAddress(outcome.error);
    // What cannot be continued would only fill the phone.
    if (!outcome.ok && !outcome.interrupted) await deleteModelFile(modelPathFor(fileName));
    if (!outcome.interrupted) await forgetAddress(id);
  }

  // If the row was removed mid-flight (user cancel), stop — and sweep any file
  // the download may have committed in the cancel race so it can't orphan (C1).
  const stillExists = await getModelById(id);
  if (!stillExists) {
    await deleteModelFile(modelPathFor(fileName));
    return null;
  }

  // Canceled: drop the row + partial entirely (cancel() usually already did,
  // but cover the race where downloadModel returned canceled first).
  if (outcome.canceled) {
    await deleteModelFile(stillExists.filePath);
    await removeModel(id);
    set((s) => {
      const progress = { ...s.progress };
      delete progress[id];
      return { progress };
    });
    await get().refresh();
    return null;
  }

  // Paused: keep the row + partial so the user can resume later.
  if (outcome.paused) {
    await setModelState(id, "paused");
    await get().refresh();
    return null;
  }

  if (!outcome.ok) {
    await setModelState(id, "error");
    // What "Continue" is offered by, once the app has been closed too.
    await setResumeToken(id, outcome.interrupted ? String(outcome.sizeBytes ?? 0) : null);
    set((s) => ({
      progress: {
        ...s.progress,
        [id]: {
          modelId: id,
          status: "error",
          bytesWritten: 0,
          bytesTotal: args.file.sizeBytes,
          bytesPerSec: 0,
          etaSeconds: null,
          error: outcome.error,
        },
      },
    }));
    await get().refresh();
    set({ error: outcome.error ?? "Download failed." });
    return null;
  }

  // Verify it actually loads as a GGUF before marking ready.
  const valid = await validateGguf(outcome.filePath!);
  if (!valid.ok) {
    await deleteModelFile(outcome.filePath!);
    await setModelState(id, "error");
    await get().refresh();
    set({ error: valid.error ?? "Downloaded file is not a valid model." });
    return null;
  }

  await finalizeModel(id, {
    filePath: outcome.filePath,
    sizeBytes: outcome.sizeBytes,
    // Only a digest we computed AND matched is recorded as such.
    sha256: outcome.sha256 ?? null,
    trust: !outcome.verified ? "unverified" : direct ? "verified_user_checksum" : "verified_upstream",
  });

  // Thinking capability for the bytes that just landed. `finalizeModel` clears
  // the column first, so a re-download cannot inherit the previous file's
  // answer even if this write fails -- an unwritten record reads as UNKNOWN,
  // which is honest, while a kept one would be a claim about bytes that are
  // gone. Derived from the metadata `validateGguf` read a few lines above, and
  // scoped off the FINALIZED ROW so the scope matches the one the next
  // refresh computes.
  try {
    const finalized = await getModelById(id);
    if (finalized) {
      await setModelThinkingCapability(
        id,
        thinkingRecordFromGgufInfo(finalized, valid.info),
      );
    }
  } catch (err) {
    console.warn("[thinking] could not record capability:", err);
  }

  // G22-M2: a strict entry's file must declare, in its own metadata, the
  // quantization the user chose it for. The row keeps what the file really
  // is; it is not labelled with the entry's quantization, not shown on the
  // entry's card, and not registered for GenieX by this download.
  let quantMismatch = false;
  if (args.expectQuant) {
    let label: string | null = null;
    let fileType: number | null = null;
    let readError: string | null = null;
    try {
      const meta = await readGgufFileMetadata(outcome.filePath!);
      if (meta.ok) {
        fileType = meta.fileType ?? null;
        label = ggufFileTypeLabel(fileType);
        await setModelGgufMetadata(id, fileType, label);
      } else {
        readError = meta.error ?? "unreadable";
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }
    if (label !== args.expectQuant) {
      quantMismatch = true;
      set({
        error: readError
          ? `${args.displayName} was downloaded, but its GGUF metadata could not be read (${readError}), so it is not treated as ${args.expectQuant}. It is listed under Installed as an ordinary llama.cpp model.`
          : `${args.displayName} was downloaded, but its GGUF metadata declares ${label ?? `file_type ${fileType ?? "none"}`}, not ${args.expectQuant}. It is listed under Installed as an ordinary llama.cpp model, and HTP and hybrid are not offered for it.`,
      });
    }
  }

  // Reaching here unverified means one thing only: the repo published no
  // SHA-256, so there was nothing authoritative to check (a failed or
  // impossible check against an existing digest never commits). Say so rather
  // than letting "ready" imply the bytes were vouched for.
  if (!outcome.verified) {
    set({
      error: direct
        ? t("models.address.unchecked", { model: args.displayName })
        : `${args.displayName} was installed without an integrity check — its repository publishes no SHA-256 for this file.`,
    });
  }
  set((s) => {
    const progress = { ...s.progress };
    delete progress[id];
    return { progress };
  });
  await get().refresh();

  // Auto-activate the first model the user installs. Guarded so concurrent
  // downloads don't both pass the no-active-model check and double-load (H1).
  if (args.autoActivate !== false && !quantMismatch) await startIfFirst(get, id);
  return { id, quantMismatch };
}
