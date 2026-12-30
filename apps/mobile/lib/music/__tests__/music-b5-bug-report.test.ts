// Regression tests for Brief 061 B5: sanitized music events reach event-log.ts
// and bug reports include non-private music facts with ZERO leaked user texts/paths.

const mockConfig: Record<string, string> = {};
jest.mock("uuid", () => ({ v4: () => "00000000-0000-4000-8000-000000000001" }));
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
  getDatabase: jest.fn(async () => ({
    runAsync: async () => ({ changes: 0 }),
    getAllAsync: async () => [],
    getFirstAsync: async () => null,
    execAsync: async () => {},
  })),
}));

const emittedEvents: Array<Record<string, unknown>> = [];
jest.mock("../../diagnostics/event-log", () => {
  const actual = jest.requireActual("../../diagnostics/event-log");
  return {
    ...actual,
    emit: jest.fn((input: Record<string, unknown>) => {
      emittedEvents.push(input);
    }),
  };
});

import { collectFacts } from "../../bug-reports/capture";
import { FakeChatEngineSuspender } from "../chat-suspender";
import type { MusicEngine } from "../engine";
import { FakeMusicEngine } from "../fake-engine";
import { InMemoryMusicSongStore } from "../songs";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../store";

const SECRET_STYLE = "SECRET_STYLE_MARKER_XYZ";
const SECRET_LYRICS = "SECRET_LYRICS_MARKER_ABC";
const SECRET_ABC = "X:1 SECRET_ABC_MARKER_123";
const SECRET_TITLE = "SECRET_TITLE_MARKER_789";
const SECRET_PATH = "/data/user/0/com.postcog.lodnarb/no_backup/music/outputs/SECRET_FILE_MARKER.mp3";

describe("Brief 061 B5: music diagnostics & bug report privacy", () => {
  beforeEach(() => {
    emittedEvents.length = 0;
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    resetMusicDependenciesForTests();
  });

  it("emits sanitized music events to event-log and adds non-private music facts with zero secret leaks", async () => {
    const failingEngine: MusicEngine = {
      isFake: false,
      async start(req) {
        return { ok: true, jobId: req.jobId };
      },
      async state(jobId) {
        return {
          status: "failed",
          jobId: jobId ?? null,
          progress: { stage: "nar", done: 40, total: 100, fraction: 0.4 },
          deviceUsed: "npu",
          error: {
            code: "npu_unavailable",
            detail: `Crash near ${SECRET_STYLE} / ${SECRET_LYRICS} / ${SECRET_ABC} / ${SECRET_TITLE} at ${SECRET_PATH}`,
          },
          startedAt: 1,
          finishedAt: 2,
        };
      },
      async cancel() {},
      async result() {
        return null;
      },
      models: {
        async list() {
          return [
            {
              asset: { id: "yue2-3b-q5_k_m", fileName: "m.gguf", role: "backbone", needed: "one_of", sizeBytes: 1, sha256: "a", url: "" },
              status: "installed",
              bytesDownloaded: 1,
              verified: true,
              resumable: false,
              filePath: SECRET_PATH,
              error: null,
            },
            {
              asset: { id: "yue2-vae-f32", fileName: "v.gguf", role: "vae", needed: "always", sizeBytes: 1, sha256: "b", url: "" },
              status: "installed",
              bytesDownloaded: 1,
              verified: true,
              resumable: false,
              filePath: SECRET_PATH,
              error: null,
            },
          ];
        },
        async freeBytes() {
          return 10e9;
        },
        async download() {
          return { ok: true, modelId: "yue2-3b-q5_k_m" };
        },
        async resume() {
          return { ok: true, modelId: "yue2-3b-q5_k_m" };
        },
        async importFile() {
          return { ok: true, modelId: "yue2-3b-q5_k_m" };
        },
        async verify() {
          return { ok: true, modelId: "yue2-3b-q5_k_m" };
        },
        async cancelTransfer() {},
        async delete() {
          return { ok: true, modelId: "yue2-3b-q5_k_m" };
        },
      },
    };

    configureMusicDependencies({
      engine: failingEngine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
      songStore: new InMemoryMusicSongStore(),
      // Do NOT override logger — must use default logger wired to event-log.ts!
    });
    useMusicAddonStore.setState({ engineAvailable: true });
    await useMusicAddonStore.getState().setEnabled(true);
    await useMusicAddonStore.getState().refreshModels();
    useMusicAddonStore.getState().updateField("style", SECRET_STYLE);
    useMusicAddonStore.getState().updateField("lyrics", SECRET_LYRICS);
    useMusicAddonStore.getState().updateField("abc", SECRET_ABC);

    const out = await useMusicAddonStore.getState().generate();
    expect(out.kind).toBe("failed");

    const failedEvent = emittedEvents.find((e) => e.event === "music.job_failed");
    expect(failedEvent).toBeDefined();

    const facts = await collectFacts("report");
    const factValue = (id: string) => facts.find((f) => f.id === id);

    expect(factValue("engine.musicBuiltIn")).toBeDefined();
    expect(factValue("engine.musicEnabled")).toMatchObject({ value: true });
    expect(factValue("engine.musicEngineVersion")).toBeDefined();
    expect(factValue("engine.musicLastStage")).toBeDefined();
    expect(factValue("engine.musicLastErrorCode")).toMatchObject({ value: "npu_unavailable" });
    expect(factValue("engine.musicDeviceUsed")).toMatchObject({ value: "npu" });
    expect(factValue("engine.musicChatRestored")).toMatchObject({ value: true });

    const dump = JSON.stringify({ emittedEvents, facts });
    for (const secret of [SECRET_STYLE, SECRET_LYRICS, SECRET_ABC, SECRET_TITLE, SECRET_PATH, "SECRET_FILE_MARKER"]) {
      expect(dump).not.toContain(secret);
    }
  });

  const failing = (name: string) => ({
    async save() { throw new Error(`${name} broke near ${SECRET_STYLE} at ${SECRET_PATH}`); },
  });
  it.each([
    ["music.job_exception", "exception", "engine_failed", "failed"],
    ["music.song_save_failed", "save_song", "song_save_failed", "completed"],
    ["music.song_texts_save_failed", "save_texts", "song_texts_save_failed", "completed"],
  ])("records %s as failed, with a fixed stage and code and no free text", async (event, stage, code, kind) => {
    const songStore = new InMemoryMusicSongStore();
    if (event === "music.song_save_failed") Object.assign(songStore, failing("songs"));
    configureMusicDependencies({
      engine: new FakeMusicEngine({
        installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
        autoStepDelayMs: 0,
        throwOnResult: event === "music.job_exception" ? new Error(`lost at ${SECRET_PATH} ${SECRET_STYLE}`) : undefined,
      }),
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: true }),
      songStore,
      songTextStore: { load: async () => null, remove: async () => {}, ...failing("texts") } as never,
    });
    useMusicAddonStore.setState({ engineAvailable: true });
    await useMusicAddonStore.getState().setEnabled(true);
    await useMusicAddonStore.getState().refreshModels();
    useMusicAddonStore.getState().updateField("style", SECRET_STYLE);
    useMusicAddonStore.getState().updateField("lyrics", SECRET_LYRICS);
    expect((await useMusicAddonStore.getState().generate()).kind).toBe(kind);

    const recorded = emittedEvents.filter((e) => e.event === event);
    expect(recorded).toEqual([
      { category: "action", event, outcome: "failed", fields: { jobId: expect.any(String), stage, code } },
    ]);
    const facts = await collectFacts("report");
    expect(facts.find((f) => f.id === "engine.musicLastErrorCode")).toMatchObject({ value: code });
    const dump = JSON.stringify({ emittedEvents, facts });
    for (const secret of [SECRET_STYLE, SECRET_LYRICS, SECRET_PATH, "broke near"]) expect(dump).not.toContain(secret);
  });
});
