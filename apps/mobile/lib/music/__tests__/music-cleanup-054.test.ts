// Integration tests for brief 054 §A using a real temporary outputs directory
// and a native fake that follows LodnarbMusicModule.kt + MusicLibraryCleanup.kt rules.

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
}));

import fs from "fs";
import os from "os";
import path from "path";
import { acquireEngine, releaseEngine, __resetEngineOwnerForTests } from "../../llm/engine-owner";
import type { SavedBigMoeChat } from "../../llm/backends/bigmoe-backend";
import { RealChatEngineSuspender, type RealSuspenderPorts } from "../chat-suspender";
import type { MusicCleanupOptions, MusicEngine, MusicEngineState, MusicJobResult, MusicModelsApi, MusicStartResult } from "../engine";
import { MusicController } from "../controller";
import { InMemoryMusicSongStore } from "../songs";
import { loadActiveSongMarker, resetMusicRecoveryForTests, saveActiveSongMarker } from "../recovery";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  runMusicRecoveryBeforeChatLoad,
  useMusicAddonStore,
} from "../store";
import { DEFAULT_MUSIC_SETTINGS, MUSIC_MODELS, type MusicJobRequest } from "../types";
import { t } from "../../strings";

const DRAFT = { style: "Acoustic", lyrics: "[Verse]\nReal folder test", abc: "" };
const SAVED_CHAT: SavedBigMoeChat = {
  name: "music-054.bckp",
  model: {
    id: "m1",
    filePath: "/models/bigmoe.gguf",
    artifact: "gguf",
    backend: "bigmoe",
    contextSize: 4096,
    displayName: "BigMoE Test",
  },
  compute: "npu_reads",
  contextSize: 4096,
  modelSha256: "1".repeat(64),
  dspLibSha256: "0".repeat(64),
  llamaCommit: "7".repeat(40),
  expectedTokens: 128,
};

function looksLikeFinishedSong(dir: string): boolean {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
  if (!fs.existsSync(path.join(dir, "info.json"))) return false;
  if (fs.existsSync(path.join(dir, "job.json")) || fs.existsSync(path.join(dir, "job.json.queued"))) return false;
  return fs.readdirSync(dir).some((name) => {
    const ext = path.extname(name).toLowerCase();
    return (ext === ".mp3" || ext === ".flac" || ext === ".wav") && fs.statSync(path.join(dir, name)).size > 0;
  });
}

function listDirNames(root: string): string[] | null {
  try {
    return fs.readdirSync(root, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return null;
  }
}

/**
 * Native fake backed by real directories on disk under `outputsDir`,
 * mirroring LodnarbMusicModule.kt's job-scoped tracking and MusicLibraryCleanup.kt's safety rules.
 */
class RealDirNativeFakeEngine implements MusicEngine {
  readonly isFake = false;
  readonly models: MusicModelsApi;
  readonly outputsDir: string;

  // Mirrors LodnarbMusicModule.kt fields
  private currentJobId: string | null = null;
  private trackedJobId: string | null = null;
  private trackedLibraryId: string | null = null;
  private trackedBeforeDirs: Set<string> | null = null;
  private trackedJobSucceeded = false;

  private activeResult: MusicJobResult | null = null;
  private activeState: MusicEngineState = {
    status: "idle",
    jobId: null,
    progress: null,
    deviceUsed: null,
    error: null,
    startedAt: null,
    finishedAt: null,
  };
  private seq = 1;
  private mode: "complete" | "cancel" | "fail" | "throw_start" = "complete";

  constructor(outputsDir: string) {
    this.outputsDir = outputsDir;
    fs.mkdirSync(outputsDir, { recursive: true });
    this.models = {
      list: async () =>
        MUSIC_MODELS.map((asset) => ({
          asset,
          status: "installed" as const,
          bytesDownloaded: asset.sizeBytes,
          verified: true,
          resumable: false,
          filePath: `/models/${asset.fileName}`,
          error: null,
        })),
      freeBytes: async () => 50e9,
      download: async (id) => ({ ok: true, modelId: id }),
      resume: async (id) => ({ ok: true, modelId: id }),
      importFile: async () => ({ ok: true, modelId: null }),
      verify: async (id) => ({ ok: true, modelId: id }),
      cancelTransfer: async () => {},
      delete: async (id) => ({ ok: true, modelId: id }),
    };
  }

  setMode(mode: "complete" | "cancel" | "fail" | "throw_start"): void {
    this.mode = mode;
  }

  async snapshotOutputDirs(): Promise<string[] | null> {
    return listDirNames(this.outputsDir);
  }

  async start(request: MusicJobRequest): Promise<MusicStartResult> {
    // Mirrors LodnarbMusicModule.kt: clear previous tracking before validation/start.
    this.trackedJobId = null;
    this.trackedLibraryId = null;
    this.trackedBeforeDirs = null;
    this.trackedJobSucceeded = false;

    if (this.mode === "throw_start") {
      throw new Error("simulated start crash");
    }

    const before = listDirNames(this.outputsDir);
    const stampName = `20261229-16000${this.seq++}`;
    const songDir = path.join(this.outputsDir, stampName);
    fs.mkdirSync(songDir, { recursive: true });
    const audioPath = path.join(songDir, "song.mp3");

    this.currentJobId = request.jobId;
    this.trackedJobId = request.jobId;
    this.trackedBeforeDirs = before ? new Set(before) : null;
    this.trackedLibraryId = null;
    this.trackedJobSucceeded = false;

    if (this.mode === "complete") {
      fs.writeFileSync(audioPath, Buffer.from([0xff, 0xfb, 0x90, 0x64, 1, 2, 3, 4]));
      fs.writeFileSync(path.join(songDir, "info.json"), JSON.stringify({ ok: true }));
      fs.writeFileSync(path.join(songDir, "song.json"), JSON.stringify({ lyrics: "SECRET" }));
      this.activeState = {
        status: "completed",
        jobId: request.jobId,
        progress: { stage: "done", done: 100, total: 100, fraction: 1 },
        deviceUsed: "npu",
        error: null,
        startedAt: 1,
        finishedAt: 2,
      };
      this.activeResult = {
        jobId: request.jobId,
        libraryId: stampName,
        filePath: audioPath,
        format: "mp3",
        durationSeconds: 30,
        sizeBytes: 8,
        deviceUsed: "npu",
        faults: [],
      };
    } else if (this.mode === "cancel") {
      fs.writeFileSync(path.join(songDir, "job.json"), JSON.stringify({ lyrics: "CANCELLED_SECRET" }));
      fs.writeFileSync(path.join(songDir, "checkpoint.bin"), "CKPT");
      this.activeState = {
        status: "cancelled",
        jobId: request.jobId,
        progress: null,
        deviceUsed: null,
        error: { code: "cancelled" },
        startedAt: 1,
        finishedAt: 2,
      };
      this.activeResult = null;
    } else {
      fs.writeFileSync(path.join(songDir, "job.json"), JSON.stringify({ lyrics: "FAILED_SECRET" }));
      this.activeState = {
        status: "failed",
        jobId: request.jobId,
        progress: null,
        deviceUsed: null,
        error: { code: "engine_failed", detail: "boom" },
        startedAt: 1,
        finishedAt: 2,
      };
      this.activeResult = null;
    }

    return { ok: true, jobId: request.jobId };
  }

  async state(jobId?: string): Promise<MusicEngineState> {
    if (this.activeState.status === "completed" && jobId && this.trackedJobId === jobId) {
      this.trackedJobSucceeded = true;
      this.trackedBeforeDirs = null;
    }
    return this.activeState;
  }

  async cancel(): Promise<void> {}

  async result(jobId: string): Promise<MusicJobResult | null> {
    if (!this.activeResult || this.currentJobId !== jobId) return null;
    if (this.trackedJobId === jobId) {
      this.trackedLibraryId = this.activeResult.libraryId ?? null;
    }
    return this.activeResult;
  }

  async markJobFinished(jobId: string): Promise<void> {
    if (this.trackedJobId === jobId) {
      this.trackedJobSucceeded = true;
      this.trackedLibraryId = null;
      this.trackedBeforeDirs = null;
    }
  }

  async cleanupCancelledJob(jobId?: string | null, options?: MusicCleanupOptions): Promise<boolean> {
    const reqId = jobId ?? "";
    if (!reqId) return false;
    if (this.trackedJobId === reqId && this.trackedJobSucceeded) return false;

    const after = listDirNames(this.outputsDir);
    if (!after) return false;

    const candidates = new Set<string>();
    if (Array.isArray(options?.beforeDirs)) {
      const beforeSet = new Set(options.beforeDirs);
      for (const name of after) {
        if (!beforeSet.has(name)) candidates.add(name);
      }
    } else if (this.trackedJobId === reqId) {
      if (this.trackedLibraryId) candidates.add(this.trackedLibraryId);
      if (this.trackedBeforeDirs) {
        for (const name of after) {
          if (!this.trackedBeforeDirs.has(name)) candidates.add(name);
        }
      }
    } else {
      return false;
    }

    const savedDirs = new Set((options?.savedAudioPaths ?? []).map((p) => path.resolve(path.dirname(p))));
    let removed = false;
    for (const id of candidates) {
      const full = path.resolve(this.outputsDir, id);
      if (path.dirname(full) !== path.resolve(this.outputsDir)) continue;
      if (savedDirs.has(full)) continue;
      if (looksLikeFinishedSong(full)) continue;
      if (fs.existsSync(full)) {
        fs.rmSync(full, { recursive: true, force: true });
        removed = true;
      }
    }
    if (this.trackedJobId === reqId && !this.trackedJobSucceeded) {
      this.trackedJobId = null;
      this.trackedLibraryId = null;
      this.trackedBeforeDirs = null;
    }
    return removed;
  }
}

function makeSuspenderPorts(overrides: Partial<RealSuspenderPorts> = {}): RealSuspenderPorts {
  return {
    hasBigMoeSession: () => true,
    suspendBigMoe: async (name) => ({ mode: "suspended", saved: { ...SAVED_CHAT, name } }),
    restoreBigMoe: async (saved) => ({ ok: true, restored: true, nTokens: saved.expectedTokens }),
    hasOtherLocalModel: () => false,
    unloadOtherLocalModel: async () => true,
    setAdmitReason: async () => {},
    ...overrides,
  };
}

describe("Brief 054 §A: real temp-folder cleanup safety", () => {
  let outputsDir: string;

  beforeEach(() => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    __resetEngineOwnerForTests();
    resetMusicDependenciesForTests();
    resetMusicRecoveryForTests();
    outputsDir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-054-outputs-"));
  });

  afterEach(() => {
    fs.rmSync(outputsDir, { recursive: true, force: true });
  });

  it("1. finished song + no_room -> message, model choice, hydrate, and new process keep audio and list entry", async () => {
    let attempts = 0;
    const ports = makeSuspenderPorts({
      restoreBigMoe: async (saved) => {
        attempts += 1;
        if (attempts === 1) return { ok: false, kind: "no_room", fileKept: true, reason: "NPU busy" };
        return { ok: true, restored: true, nTokens: saved.expectedTokens };
      },
    });
    const engine = new RealDirNativeFakeEngine(outputsDir);
    const songStore = new InMemoryMusicSongStore();
    configureMusicDependencies({ engine, suspender: new RealChatEngineSuspender(ports), songStore });
    useMusicAddonStore.setState({ engineAvailable: true });
    await useMusicAddonStore.getState().refreshModels();
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const out = await useMusicAddonStore.getState().generate();
    expect(out.kind).toBe("completed");
    if (out.kind !== "completed") return;
    expect(out.restoreErrorKind).toBe("no_room");
    const savedSongPath = out.song.filePath;
    expect(fs.existsSync(savedSongPath)).toBe(true);
    expect((await loadActiveSongMarker())?.stage).toBe("finished");

    // a) Next message (live turn claim) -> audio and list entry stay intact.
    const turn = acquireEngine({ surface: "chat", conversationId: "c1", state: "loading" });
    if (!turn.acquired) throw new Error("expected claim");
    await runMusicRecoveryBeforeChatLoad({ wantedModelId: SAVED_CHAT.model.id ?? null, claim: turn.claim, isAlreadyLoaded: () => false });
    releaseEngine(turn.claim);
    expect(fs.existsSync(savedSongPath)).toBe(true);
    expect(await songStore.list()).toHaveLength(1);

    // b) Simulate finished marker still present + model choice -> audio stays intact.
    await saveActiveSongMarker({ jobId: out.jobId, startedAt: 1, stage: "finished", outputDirsBeforeStart: null, suspendToken: { id: SAVED_CHAT.name, suspendedAt: 1, hadLoadedModel: true, mode: "bigmoe_suspended", saved: SAVED_CHAT } });
    resetMusicRecoveryForTests();
    await runMusicRecoveryBeforeChatLoad({ wantedModelId: "different-model", isAlreadyLoaded: () => false });
    expect(fs.existsSync(savedSongPath)).toBe(true);
    expect(await songStore.list()).toHaveLength(1);

    // c) Simulate new process (fresh native engine instance) + hydrate() -> audio stays intact.
    const freshEngine = new RealDirNativeFakeEngine(outputsDir);
    await saveActiveSongMarker({ jobId: out.jobId, startedAt: 1, stage: "finished", outputDirsBeforeStart: null, suspendToken: { id: SAVED_CHAT.name, suspendedAt: 1, hadLoadedModel: true, mode: "bigmoe_suspended", saved: SAVED_CHAT } });
    resetMusicDependenciesForTests();
    configureMusicDependencies({ engine: freshEngine, suspender: new RealChatEngineSuspender(ports), songStore });
    await useMusicAddonStore.getState().hydrate();
    expect(fs.existsSync(savedSongPath)).toBe(true);
    expect(await songStore.list()).toHaveLength(1);
  });

  it("2. songStore.save throws -> finished audio file stays on disk and status explains it", async () => {
    const engine = new RealDirNativeFakeEngine(outputsDir);
    const brokenStore = new InMemoryMusicSongStore();
    jest.spyOn(brokenStore, "save").mockRejectedValueOnce(new Error("disk full"));
    configureMusicDependencies({ engine, suspender: new RealChatEngineSuspender(makeSuspenderPorts()), songStore: brokenStore });
    useMusicAddonStore.setState({ engineAvailable: true });
    await useMusicAddonStore.getState().refreshModels();
    useMusicAddonStore.getState().updateField("style", DRAFT.style);
    useMusicAddonStore.getState().updateField("lyrics", DRAFT.lyrics);

    const out = await useMusicAddonStore.getState().generate();
    expect(out.kind).toBe("completed");
    if (out.kind !== "completed") return;
    expect(out.saveError).toContain("disk full");
    expect(fs.existsSync(out.song.filePath)).toBe(true);
    expect(useMusicAddonStore.getState().unsavedSongs).toHaveLength(1);
    expect(useMusicAddonStore.getState().statusText).toBe(
      t("music.songs.unsavedWarning", {
        count: 1,
        reason: "disk full",
      }),
    );
  });

  it("3. good song finishes, then next song's engine.start throws -> first good song stays intact", async () => {
    const engine = new RealDirNativeFakeEngine(outputsDir);
    const songStore = new InMemoryMusicSongStore();
    const ctrl = new MusicController({ engine, suspender: new RealChatEngineSuspender(makeSuspenderPorts()), songStore });

    const good = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(good.kind).toBe("completed");
    if (good.kind !== "completed") return;
    expect(fs.existsSync(good.song.filePath)).toBe(true);

    engine.setMode("throw_start");
    const bad = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(bad.kind).toBe("failed");
    expect(fs.existsSync(good.song.filePath)).toBe(true);
    expect(await songStore.list()).toHaveLength(1);
  });

  it("4. OS kill mid-song -> new process deletes ONLY the unfinished folder; all older songs stay", async () => {
    const old1 = path.join(outputsDir, "20261229-100001");
    const old2 = path.join(outputsDir, "20261229-100002");
    const interrupted = path.join(outputsDir, "20261229-155959");
    fs.mkdirSync(old1, { recursive: true });
    fs.mkdirSync(old2, { recursive: true });
    fs.mkdirSync(interrupted, { recursive: true });
    fs.writeFileSync(path.join(old1, "song.mp3"), Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    fs.writeFileSync(path.join(old1, "info.json"), "{}");
    fs.writeFileSync(path.join(old2, "song.mp3"), Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    fs.writeFileSync(path.join(old2, "info.json"), "{}");
    fs.writeFileSync(path.join(interrupted, "job.json"), JSON.stringify({ lyrics: "INTERRUPTED_SECRET" }));
    fs.writeFileSync(path.join(interrupted, "checkpoint.bin"), "CKPT");

    // Simulate brand-new process (no trackedJobId in native memory).
    const freshEngine = new RealDirNativeFakeEngine(outputsDir);
    const songStore = new InMemoryMusicSongStore();
    await saveActiveSongMarker({
      jobId: "killed-job",
      startedAt: 1000,
      stage: "running",
      outputDirsBeforeStart: ["20261229-100001", "20261229-100002"],
      suspendToken: { id: SAVED_CHAT.name, suspendedAt: 1000, hadLoadedModel: true, mode: "bigmoe_suspended", saved: SAVED_CHAT },
    });
    configureMusicDependencies({ engine: freshEngine, suspender: new RealChatEngineSuspender(makeSuspenderPorts()), songStore });

    await useMusicAddonStore.getState().hydrate();
    // Brief 086 Q1/Q9: an app kill deletes NOTHING so the interrupted song stays under Unfinished.
    expect(fs.existsSync(interrupted)).toBe(true);
    expect(fs.existsSync(old1)).toBe(true);
    expect(fs.existsSync(old2)).toBe(true);
  });

  it("5. cancelled song deletes ONLY its known folder; failed song and older songs stay intact", async () => {
    const oldSong = path.join(outputsDir, "20261229-090001");
    fs.mkdirSync(oldSong, { recursive: true });
    fs.writeFileSync(path.join(oldSong, "song.mp3"), Buffer.from([0xff, 0xfb, 0x90, 0x64]));
    fs.writeFileSync(path.join(oldSong, "info.json"), "{}");

    const engine = new RealDirNativeFakeEngine(outputsDir);
    const songStore = new InMemoryMusicSongStore();
    const ctrl = new MusicController({ engine, suspender: new RealChatEngineSuspender(makeSuspenderPorts()), songStore });

    engine.setMode("cancel");
    const c = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(c.kind).toBe("cancelled");
    expect(listDirNames(outputsDir)).toEqual(["20261229-090001"]);

    engine.setMode("fail");
    const f = await ctrl.run(DEFAULT_MUSIC_SETTINGS, DRAFT);
    expect(f.kind).toBe("failed");
    // Brief 086 Q9: failed songs stay untouched so any usable checkpoint remains under Unfinished.
    expect(listDirNames(outputsDir)).toEqual(["20261229-090001", "20261229-160002"]);
  });
});
