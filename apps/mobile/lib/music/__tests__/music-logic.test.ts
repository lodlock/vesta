// Unit tests for Music add-on types, privacy, models, FakeMusicEngine, and MusicController.

import {
  DEFAULT_MUSIC_SETTINGS,
  MUSIC_MODELS,
  MUSIC_VAE_ID,
  buildMusicJobRequest,
  parseMusicAddonConfig,
  parseMusicSettings,
  validateMusicInput,
} from "../types";
import {
  safeMusicJobSummary,
  sanitizeMusicLogFields,
  sanitizeMusicMessage,
  type MusicLogEntry,
} from "../privacy";
import { FakeChatEngineSuspender } from "../chat-suspender";
import { FakeMusicEngine } from "../fake-engine";
import { MusicController } from "../controller";
import { InMemoryMusicSongStore, defaultSongTitle } from "../songs";
import { FakeMusicAudioPlayer, FakeMusicFilePicker, FakeMusicSharer } from "../audio-and-share";

const VALID_DRAFT = {
  style: "Warm acoustic guitar indie folk",
  lyrics: "Secret verse line that must never appear in logs",
  abc: "X:1\nT:Secret Tune\nM:4/4\nK:C\nCDEF|",
};

it("names a song by the phone's own date and time, not UTC (#179)", () => {
  expect(defaultSongTitle(new Date(2026, 11, 30, 19, 44).getTime())).toBe("Song 2026-12-30 19:44");
  expect(defaultSongTitle(new Date(2027, 0, 1, 0, 5).getTime())).toBe("Song 2027-01-01 00:05");
});

describe("music settings and validation", () => {
  it("keeps PackContract defaults with strict NPU device", () => {
    expect(DEFAULT_MUSIC_SETTINGS).toEqual({
      model: "yue2-3b-q5_k_m",
      score: "full",
      adherenceMode: "creative",
      lengthMode: "auto",
      seconds: 60,
      seed: null,
      lmSeed: null,
      steps: 32,
      guidance: null,
      abcTemp: null,
      abcTopP: null,
      abcTopK: null,
      abcRepPenalty: null,
      abcPenaltyWindow: null,
      semTemp: null,
      semTopP: null,
      semTopK: null,
      semRepPenalty: null,
      semPenaltyWindow: null,
      format: "mp3",
      device: "npu",
      power: "sustained_high_performance",
      npuSessions: "auto",
      cpuThreads: 8,
      heat: "ease",
      endWithScore: true,
      faults: "ask",
      keepSongTexts: true,
      dimWhileResting: true,
    });
  });

  it("validates required fields, ranges, and rejects ABC when score is off", () => {
    expect(validateMusicInput(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT)).toEqual([]);

    const missing = validateMusicInput(DEFAULT_MUSIC_SETTINGS, { style: "", lyrics: " ", abc: "" });
    expect(missing).toEqual([
      { field: "style", code: "required" },
      { field: "lyrics", code: "required" },
    ]);

    const badRanges = validateMusicInput(
      { ...DEFAULT_MUSIC_SETTINGS, lengthMode: "fixed", seconds: 601, seed: -1, steps: 201, guidance: 21, cpuThreads: 33, score: "off" },
      VALID_DRAFT,
    );
    expect(badRanges).toEqual([
      { field: "abc", code: "abc_not_allowed_when_score_off" },
      { field: "seconds", code: "out_of_range" },
      { field: "seed", code: "out_of_range" },
      { field: "steps", code: "out_of_range" },
      { field: "guidance", code: "out_of_range" },
      { field: "cpuThreads", code: "out_of_range" },
    ]);
  });

  it("parses saved config defensively and falls back without changing NPU to CPU", () => {
    const parsed = parseMusicAddonConfig(
      JSON.stringify({
        enabled: true,
        settings: {
          model: "invalid",
          device: "gpu",
          seconds: 9999,
          steps: 12.5,
          format: "flac24",
          heat: "cool",
        },
      }),
    );
    expect(parsed.enabled).toBe(true);
    expect(parsed.settings.model).toBe("yue2-3b-q5_k_m");
    expect(parsed.settings.device).toBe("npu");
    expect(parsed.settings.seconds).toBe(60);
    expect(parsed.settings.steps).toBe(32);
    expect(parsed.settings.format).toBe("flac24");
    expect(parsed.settings.heat).toBe("cool");
    expect(parseMusicAddonConfig("not json").enabled).toBe(false);
    expect(parseMusicSettings(null)).toEqual(DEFAULT_MUSIC_SETTINGS);
  });
});

describe("music privacy guards", () => {
  it("never includes style, lyrics, or ABC in summaries or sanitized logs", () => {
    const req = buildMusicJobRequest("job-1", DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    const summary = safeMusicJobSummary(req);
    const json = JSON.stringify(summary);
    expect(json).not.toContain(VALID_DRAFT.style);
    expect(json).not.toContain(VALID_DRAFT.lyrics);
    expect(json).not.toContain(VALID_DRAFT.abc);
    expect(summary.styleBytes).toBeGreaterThan(0);
    expect(summary.lyricsBytes).toBeGreaterThan(0);
    expect(summary.abcBytes).toBeGreaterThan(0);
    expect(summary.hasAbc).toBe(true);

    const fields = sanitizeMusicLogFields(
      {
        style: VALID_DRAFT.style,
        lyrics: VALID_DRAFT.lyrics,
        abc: VALID_DRAFT.abc,
        detail: `Failed near ${VALID_DRAFT.lyrics} with token?hf_token=supersecret123`,
      },
      VALID_DRAFT,
    );
    expect(fields.style).toBeUndefined();
    expect(fields.lyrics).toBeUndefined();
    expect(fields.abc).toBeUndefined();
    expect(String(fields.detail)).not.toContain(VALID_DRAFT.lyrics);
    expect(String(fields.detail)).not.toContain("supersecret123");
    expect(String(fields.detail)).toContain("[redacted]");
    expect(String(fields.detail)).toContain("REDACTED");

    expect(sanitizeMusicMessage("[BPE] WARNING: unknown token 'hello'")).toBe(
      "[BPE] WARNING: unknown token <redacted 5 bytes>",
    );
  });
});

describe("FakeMusicEngine models", () => {
  it("downloads, verifies SHA-256, checks free space, resumes, imports, and deletes", async () => {
    const backbone = MUSIC_MODELS[0];
    const engine = new FakeMusicEngine({ freeBytes: backbone.sizeBytes + 100 });

    const ok = await engine.models.download(backbone.id);
    expect(ok.ok).toBe(true);
    expect((await engine.models.freeBytes())).toBe(100);

    // Insufficient space for VAE now
    const vaeFail = await engine.models.download(MUSIC_VAE_ID);
    expect(vaeFail).toEqual({ ok: false, modelId: MUSIC_VAE_ID, error: { code: "insufficient_space" } });

    // Delete frees space
    await engine.models.delete(backbone.id);
    expect((await engine.models.freeBytes())).toBe(backbone.sizeBytes + 100);

    // Resume from partial download
    engine.setPartialDownload(backbone.id, backbone.sizeBytes - 50);
    engine.setFreeBytes(60);
    const resumed = await engine.models.resume(backbone.id);
    expect(resumed.ok).toBe(true);
    expect((await engine.models.freeBytes())).toBe(10);

    // Import with SHA-256 mismatch refused
    const mismatchEngine = new FakeMusicEngine({
      computeHash: async () => ({ sizeBytes: backbone.sizeBytes, sha256: "0".repeat(64) }),
    });
    const badImport = await mismatchEngine.models.importFile("file:///tmp/YuE2-3B-Q5_K_M.gguf", backbone.id);
    expect(badImport).toEqual({ ok: false, modelId: backbone.id, error: { code: "sha256_mismatch" } });

    // Import with exact SHA-256 succeeds
    const goodImportEngine = new FakeMusicEngine({
      computeHash: async () => ({ sizeBytes: backbone.sizeBytes, sha256: backbone.sha256 }),
    });
    const goodImport = await goodImportEngine.models.importFile("file:///tmp/any-name.gguf");
    expect(goodImport).toEqual({ ok: true, modelId: backbone.id });
  });
});

describe("MusicController suspend/restore ordering", () => {
  const installed: ("yue2-3b-q5_k_m" | "yue2-vae-f32")[] = ["yue2-3b-q5_k_m", "yue2-vae-f32"];

  it("suspends chat, runs song on NPU, saves metadata, and restores chat", async () => {
    const logs: MusicLogEntry[] = [];
    const engine = new FakeMusicEngine({ installedModels: installed, autoStepDelayMs: 1 });
    const suspender = new FakeChatEngineSuspender({ hadLoadedModel: true });
    const songStore = new InMemoryMusicSongStore();
    const controller = new MusicController({
      engine,
      suspender,
      songStore,
      logger: (e) => logs.push(e),
      nextJobId: () => "song-1",
      now: () => 1_700_000_000_000,
    });

    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") {
      expect(outcome.deviceUsed).toBe("npu");
      expect(outcome.restoreError).toBeNull();
      expect(outcome.song.id).toBe("song-1");
      expect(outcome.song.lyricsBytes).toBe(VALID_DRAFT.lyrics.length);
    }
    expect(suspender.events).toEqual(["suspend:song-1", "restore:fake-suspend-1"]);
    expect(suspender.isSuspended).toBe(false);
    expect(await songStore.list()).toHaveLength(1);

    const logDump = JSON.stringify(logs);
    expect(logDump).not.toContain(VALID_DRAFT.style);
    expect(logDump).not.toContain(VALID_DRAFT.lyrics);
    expect(logDump).not.toContain(VALID_DRAFT.abc);
  });

  it("fails on NPU unavailable without switching to CPU, and still restores chat", async () => {
    const engine = new FakeMusicEngine({ installedModels: installed, npuAvailable: false });
    const suspender = new FakeChatEngineSuspender({ hadLoadedModel: true });
    const songStore = new InMemoryMusicSongStore();
    const controller = new MusicController({ engine, suspender, songStore, nextJobId: () => "song-npu" });

    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(outcome).toEqual({
      kind: "failed",
      jobId: "song-npu",
      error: { code: "npu_unavailable" },
      restoreError: null,
    });
    expect(suspender.events).toEqual(["suspend:song-npu", "restore:fake-suspend-1"]);
    expect(suspender.isSuspended).toBe(false);
    expect(await songStore.list()).toHaveLength(0);
  });

  it("rejects a silent CPU fallback reported in result and still restores chat", async () => {
    const engine = new FakeMusicEngine({
      installedModels: installed,
      simulateSilentCpuFallback: true,
      autoStepDelayMs: 1,
    });
    const suspender = new FakeChatEngineSuspender();
    const songStore = new InMemoryMusicSongStore();
    const controller = new MusicController({ engine, suspender, songStore, nextJobId: () => "song-fb" });

    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(outcome).toEqual({
      kind: "failed",
      jobId: "song-fb",
      error: { code: "unexpected_device_fallback" },
      restoreError: null,
    });
    expect(suspender.events).toEqual(["suspend:song-fb", "restore:fake-suspend-1"]);
    expect(await songStore.list()).toHaveLength(0);
  });

  it("restores chat after runtime error, cancel, and result() exception", async () => {
    // Runtime error
    const errEngine = new FakeMusicEngine({
      installedModels: installed,
      autoStepDelayMs: 1,
      failRunWith: { code: "engine_failed", detail: `oops ${VALID_DRAFT.lyrics}` },
    });
    const errSuspender = new FakeChatEngineSuspender();
    const errController = new MusicController({
      engine: errEngine,
      suspender: errSuspender,
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "song-err",
    });
    const errOutcome = await errController.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(errOutcome.kind).toBe("failed");
    if (errOutcome.kind === "failed") {
      expect(errOutcome.error.detail).not.toContain(VALID_DRAFT.lyrics);
    }
    expect(errSuspender.events).toEqual(["suspend:song-err", "restore:fake-suspend-1"]);

    // Cancel
    const cancelEngine = new FakeMusicEngine({ installedModels: installed, manualCompletion: true });
    const cancelSuspender = new FakeChatEngineSuspender();
    const cancelController = new MusicController({
      engine: cancelEngine,
      suspender: cancelSuspender,
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "song-cancel",
    });
    const pending = cancelController.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    await new Promise((r) => setTimeout(r, 5));
    // Concurrent start refused
    expect(await cancelController.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT)).toEqual({ kind: "busy" });
    await cancelController.cancel();
    const cancelOutcome = await pending;
    expect(cancelOutcome).toEqual({ kind: "cancelled", jobId: "song-cancel", restoreError: null });
    expect(cancelSuspender.events).toEqual(["suspend:song-cancel", "restore:fake-suspend-1"]);

    // result() throws
    const throwEngine = new FakeMusicEngine({
      installedModels: installed,
      autoStepDelayMs: 1,
      throwOnResult: new Error("disk error"),
    });
    const throwSuspender = new FakeChatEngineSuspender();
    const throwController = new MusicController({
      engine: throwEngine,
      suspender: throwSuspender,
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "song-throw",
    });
    const throwOutcome = await throwController.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(throwOutcome.kind).toBe("failed");
    expect(throwSuspender.events).toEqual(["suspend:song-throw", "restore:fake-suspend-1"]);
  });

  it("does not start the engine or call restore if suspend fails", async () => {
    const engine = new FakeMusicEngine({ installedModels: installed });
    const suspender = new FakeChatEngineSuspender({ failSuspendWith: new Error("chat busy") });
    const controller = new MusicController({
      engine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "song-sf",
    });
    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(outcome).toEqual({ kind: "suspend_failed", jobId: "song-sf", error: "chat busy" });
    expect(engine.startedRequests).toHaveLength(0);
    expect(suspender.events).toEqual(["suspend:song-sf"]);
  });

  it("surfaces restore failure without hiding completed song", async () => {
    const engine = new FakeMusicEngine({ installedModels: installed, autoStepDelayMs: 1 });
    const suspender = new FakeChatEngineSuspender({ failRestoreWith: new Error("oom on restore") });
    const controller = new MusicController({
      engine,
      suspender,
      songStore: new InMemoryMusicSongStore(),
      nextJobId: () => "song-rf",
    });
    const outcome = await controller.run(DEFAULT_MUSIC_SETTINGS, VALID_DRAFT);
    expect(outcome.kind).toBe("completed");
    if (outcome.kind === "completed") {
      expect(outcome.restoreError).toBe("oom on restore");
    }
  });
});

describe("audio player, sharer, and file picker fakes", () => {
  it("tracks play/pause/stop, share calls, and picked files", async () => {
    const song = {
      id: "s1",
      title: "Track 1",
      filePath: "fake://outputs/s1.mp3",
      format: "mp3" as const,
      durationSeconds: 30,
      sizeBytes: 1234,
      createdAt: 1,
      updatedAt: 1,
      deviceUsed: "npu" as const,
      modelId: "yue2-3b-q5_k_m" as const,
      seed: 0,
      steps: 32,
      score: "full" as const,
      guidance: null,
      faultCount: 0,
      styleBytes: 10,
      lyricsBytes: 20,
      abcBytes: 0,
    };

    const player = new FakeMusicAudioPlayer();
    await player.play(song);
    expect(player.state()).toMatchObject({ songId: "s1", playing: true, durationSeconds: 30 });
    await player.pause();
    expect(player.state().playing).toBe(false);
    await player.stop();
    expect(player.state().songId).toBeNull();

    const sharer = new FakeMusicSharer();
    expect(await sharer.share(song)).toEqual({ ok: false, reason: "unavailable" });
    sharer.nextResult = { ok: true };
    expect(await sharer.share(song)).toEqual({ ok: true });
    expect(sharer.sharedSongIds).toEqual(["s1", "s1"]);

    const picker = new FakeMusicFilePicker();
    expect(await picker.pickModelFile()).toBeNull();
    picker.nextFile = { uri: "file:///model.gguf", name: "model.gguf", sizeBytes: 100 };
    expect(await picker.pickModelFile()).toEqual({ uri: "file:///model.gguf", name: "model.gguf", sizeBytes: 100 });
  });
});
