// Brief 079 Part A tests: score adherence, advanced sampling, score length, memory estimate,
// heat wording/placement/resting readout, preflight checks, slow score notice, and bridge mapping.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

jest.mock("../../lib/storage/database", () => {
  const kv = new Map<string, string>();
  return {
    getConfig: jest.fn(async (key: string) => kv.get(key) ?? null),
    setConfig: jest.fn(async (key: string, value: string) => {
      kv.set(key, value);
    }),
    __resetKv: () => kv.clear(),
  };
});

jest.mock("../../lib/diagnostics/event-log", () => {
  const actual = jest.requireActual("../../lib/diagnostics/event-log");
  const events: unknown[] = [];
  return {
    ...actual,
    emit: jest.fn((event: unknown) => {
      events.push(event);
    }),
    __getEvents: () => events,
    __resetEvents: () => {
      events.length = 0;
    },
  };
});

import MusicScreen from "../music";
import { FakeChatEngineSuspender } from "../../lib/music/chat-suspender";
import { FakeMusicEngine } from "../../lib/music/fake-engine";
import { NativeMusicEngine } from "../../lib/music/native-engine";
import type { LodnarbMusicNative } from "../../lib/native/music";
import {
  configureMusicDependencies,
  resetMusicDependenciesForTests,
  useMusicAddonStore,
} from "../../lib/music/store";
import { InMemoryMusicSongStore } from "../../lib/music/songs";
import { InMemoryMusicSongTextStore } from "../../lib/music/song-texts";
import { MUSIC_UI_TEMPLATE } from "../../lib/music/template";
import * as MusicTypes from "../../lib/music/types";
import { EN } from "../../lib/strings";

const dbMock = jest.requireMock("../../lib/storage/database") as { __resetKv: () => void };
const eventLogMock = jest.requireMock("../../lib/diagnostics/event-log") as {
  __getEvents: () => unknown[];
  __resetEvents: () => void;
};

const VALID_ABC = [
  "X:1",
  "T:Test",
  "M:4/4",
  "L:1/8",
  "Q:1/4=120",
  "K:C",
  "V:Vocal",
  '"C"C2 D2 E2 F2 | G2 A2 G2 E2 | "G"D2 E2 F2 D2 | "C"C4 z4 |',
  "V:Ins",
  "C,4 G,4 | C,4 G,4 | G,,4 D,4 | C,8 |",
].join("\n");

const SECRET_STYLE = "SecretAmbientSynthStyle987";
const SECRET_LYRIC = "SecretLyricPhraseDoNotLog654";

function findNode(root: unknown, id: string): Record<string, unknown> | null {
  if (!root || typeof root !== "object") return null;
  if (Array.isArray(root)) {
    for (const item of root) {
      const hit = findNode(item, id);
      if (hit) return hit;
    }
    return null;
  }
  const obj = root as Record<string, unknown>;
  if (obj.id === id) return obj;
  for (const val of Object.values(obj)) {
    const hit = findNode(val, id);
    if (hit) return hit;
  }
  return null;
}

function collectText(tree: ReactTestRenderer): string {
  const parts: string[] = [];
  const walk = (node: unknown) => {
    if (typeof node === "string") {
      parts.push(node);
      return;
    }
    if (Array.isArray(node)) {
      node.forEach(walk);
      return;
    }
    if (node && typeof node === "object" && "children" in node) {
      const children = (node as { children?: unknown[] | null }).children;
      if (children) children.forEach(walk);
    }
  };
  walk(tree.toJSON());
  return parts.join("\n");
}

describe("Brief 079 Part A: Music Create settings & YuE2 parity", () => {
  let activeEngine: FakeMusicEngine;

  beforeEach(async () => {
    dbMock.__resetKv();
    eventLogMock.__resetEvents();
    resetMusicDependenciesForTests();
    activeEngine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    configureMusicDependencies({
      engine: activeEngine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
      songStore: new InMemoryMusicSongStore(),
      songTextStore: new InMemoryMusicSongTextStore(),
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);
  });

  afterEach(() => {
    activeEngine.dispose();
  });

  it("A1: defaults to creative adherence and maps presets + score_fidelity overrides into the request", () => {
    const defaults = MusicTypes.DEFAULT_MUSIC_SETTINGS as unknown as Record<string, unknown>;
    const samplingDefaults = (MusicTypes as unknown as Record<string, Record<string, unknown>>)
      .MUSIC_SAMPLING_DEFAULTS;
    expect(defaults.adherenceMode).toBe("creative");

    const creativeReq = MusicTypes.buildMusicJobRequest(
      "job-creative",
      MusicTypes.DEFAULT_MUSIC_SETTINGS,
      { style: "folk", lyrics: "[Verse]\nhello", abc: VALID_ABC },
      42,
    ) as unknown as Record<string, unknown>;
    expect(creativeReq.adherenceMode).toBe("creative");
    expect(creativeReq.semanticSampling).toBeNull();
    expect(creativeReq.abcSampling).toBeNull();
    expect(creativeReq.lmSeed).toBeNull();

    const guidedSettings = MusicTypes.parseMusicSettings({
      ...MusicTypes.DEFAULT_MUSIC_SETTINGS,
      adherenceMode: "guided",
    });
    const guidedReq = MusicTypes.buildMusicJobRequest(
      "job-guided",
      guidedSettings,
      { style: "folk", lyrics: "[Verse]\nhello", abc: VALID_ABC },
      42,
    ) as unknown as Record<string, unknown>;
    expect(guidedReq.adherenceMode).toBe("guided");
    expect(guidedReq.semanticSampling).toEqual(samplingDefaults?.semanticGuided);

    const fidelitySettings = MusicTypes.parseMusicSettings({
      ...MusicTypes.DEFAULT_MUSIC_SETTINGS,
      adherenceMode: "score_fidelity",
      endWithScore: false,
    });
    const fidelityReq = MusicTypes.buildMusicJobRequest(
      "job-fidelity",
      fidelitySettings,
      { style: "folk", lyrics: "[Verse]\nhello", abc: VALID_ABC },
      42,
    ) as unknown as Record<string, unknown>;
    expect(fidelityReq.adherenceMode).toBe("score_fidelity");
    expect(fidelityReq.endWithScore).toBe(true);
    expect(fidelityReq.semanticSampling).toEqual(samplingDefaults?.semanticFidelity);
  });

  it("A2: validates advanced sampling bounds, forwards overrides to bridge request, and resets cleanly", async () => {
    const samplingDefaults = (MusicTypes as unknown as Record<string, Record<string, Record<string, unknown>>>)
      .MUSIC_SAMPLING_DEFAULTS;
    const custom = MusicTypes.parseMusicSettings({
      ...MusicTypes.DEFAULT_MUSIC_SETTINGS,
      adherenceMode: "score_fidelity",
      lmSeed: 1234,
      abcTemp: 0.55,
      semTemp: 0.85,
      semTopK: 40,
    });
    const req = MusicTypes.buildMusicJobRequest(
      "job-sample",
      custom,
      { style: "jazz", lyrics: "[Verse]\nla", abc: VALID_ABC },
      77,
    ) as unknown as Record<string, unknown>;
    expect(req.lmSeed).toBe(1234);
    expect(req.abcSampling).toEqual({
      ...samplingDefaults?.abc,
      temperature: 0.55,
    });
    expect(req.semanticSampling).toEqual({
      ...samplingDefaults?.semanticCreative,
      temperature: 0.85,
      topK: 40,
    });

    const bad = MusicTypes.validateMusicInput(
      {
        ...MusicTypes.DEFAULT_MUSIC_SETTINGS,
        abcTemp: 6,
        abcTopP: 0,
        semTopK: 0,
        semRepPenalty: 0,
        semPenaltyWindow: 101,
        lmSeed: -5,
      } as unknown as typeof MusicTypes.DEFAULT_MUSIC_SETTINGS,
      { style: "jazz", lyrics: "[Verse]\nla", abc: "" },
    );
    const badFields = bad.map((e) => e.field);
    expect(badFields).toContain("abcTemp");
    expect(badFields).toContain("abcTopP");
    expect(badFields).toContain("semTopK");
    expect(badFields).toContain("semRepPenalty");
    expect(badFields).toContain("semPenaltyWindow");
    expect(badFields).toContain("lmSeed");

    const store = useMusicAddonStore.getState() as unknown as Record<string, unknown>;
    await useMusicAddonStore.getState().updateSetting("abcTemp" as never, 0.5 as never);
    await useMusicAddonStore.getState().updateSetting("lmSeed" as never, 999 as never);
    await (store.resetSamplingDefaults as () => Promise<void>)();
    const after = useMusicAddonStore.getState().config.settings as unknown as Record<string, unknown>;
    expect(after.abcTemp).toBeNull();
    expect(after.lmSeed).toBeNull();

    await useMusicAddonStore.getState().updateSetting("adherenceMode" as never, "guided" as never);
    await useMusicAddonStore.getState().updateSetting("semTemp" as never, 0.6 as never);
    await useMusicAddonStore.getState().restoreDefaults();
    const restored = useMusicAddonStore.getState().config.settings as unknown as Record<string, unknown>;
    expect(restored.adherenceMode).toBe("creative");
    expect(restored.semTemp).toBeNull();
  });

  it("A3: Use score length sets seconds from score, marks source, warns when stale or truncated", async () => {
    const store = useMusicAddonStore.getState() as unknown as {
      useScoreLength: () => Promise<void>;
    };
    useMusicAddonStore.getState().updateField("style", "Acoustic pop");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nsinging a line");
    useMusicAddonStore.getState().updateField("abc", VALID_ABC);

    await store.useScoreLength();
    let s = useMusicAddonStore.getState() as unknown as {
      config: { settings: { seconds: number } };
      durationSource: string;
      durationStatusText: string;
    };
    // VALID_ABC = 4 bars * 4 beats = 16 beats at 120 BPM = 8.0 s -> cap ceil(8 + max(20, 1.2)) = 28 s
    expect(s.config.settings.seconds).toBe(28);
    expect(s.durationSource).toBe("score");
    expect(s.durationStatusText.toLowerCase()).toContain("score");

    useMusicAddonStore.getState().updateField("abc", VALID_ABC.replace("120", "100"));
    s = useMusicAddonStore.getState() as unknown as typeof s;
    expect(s.durationStatusText.toLowerCase()).toContain("changed");

    useMusicAddonStore.getState().updateField("seconds", 5);
    s = useMusicAddonStore.getState() as unknown as typeof s;
    expect(s.durationSource).toBe("manual");
    expect(s.durationStatusText.toLowerCase()).toContain("cut");
  });

  it("A4: Estimate memory reports fits, sessions, MB, and longest fitting duration when too big", async () => {
    const store = useMusicAddonStore.getState() as unknown as {
      estimateMemory: () => Promise<void>;
    };
    useMusicAddonStore.getState().updateField("style", "Warm folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nsing");
    useMusicAddonStore.getState().updateField("seconds", 30);

    await store.estimateMemory();
    let text = (useMusicAddonStore.getState() as unknown as { memoryEstimateText: string }).memoryEstimateText;
    expect(text).toMatch(/session/i);
    expect(text).toMatch(/MB/);
    expect(text.toLowerCase()).toContain("fits");

    await useMusicAddonStore.getState().updateSetting("model", "yue2-3b-q8_0");
    await useMusicAddonStore.getState().updateSetting("npuSessions", "1");
    useMusicAddonStore.getState().updateField("seconds", 600);
    await store.estimateMemory();
    text = (useMusicAddonStore.getState() as unknown as { memoryEstimateText: string }).memoryEstimateText;
    expect(text.toLowerCase()).toContain("does not fit");
    expect(text).toMatch(/up to \d+ s/i);
  });

  it("A5: Heat uses YuE2's exact wording in main settings and reports resting + restedSeconds", async () => {
    expect((EN as Record<string, string>)["music.field.heat"]).toBe("When the phone gets hot");
    expect((EN as Record<string, string>)["music.field.heat.ease"]).toBe("Slow down when hot, pause when very hot");
    expect((EN as Record<string, string>)["music.field.heat.cool"]).toBe("Stay cooler: rest early and longer");
    expect((EN as Record<string, string>)["music.field.heat.full"]).toBe("Keep going at full speed");

    const promptSection = findNode(MUSIC_UI_TEMPLATE, "music.compose.promptSection");
    const optionsPanel = findNode(MUSIC_UI_TEMPLATE, "music.compose.optionsPanel");
    expect(findNode(promptSection, "music.field.heat")).not.toBeNull();
    expect(findNode(optionsPanel, "music.field.heat")).toBeNull();

    useMusicAddonStore.getState().updateField("style", "Soft piano");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nrest gently");

    const runPromise = useMusicAddonStore.getState().generate();
    await new Promise((r) => setTimeout(r, 15));
    (activeEngine as unknown as { updateState: (p: Record<string, unknown>) => void }).updateState?.({
      heat: "resting 15 s (severe)",
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(useMusicAddonStore.getState().statusText.toLowerCase()).toContain("rest");

    activeEngine.completeActiveJob({ restedSeconds: 18 } as never);
    const outcome = await runPromise;
    expect(outcome.kind).toBe("completed");
    expect(useMusicAddonStore.getState().statusText).toContain("18 s");
  });

  it("A6: Check song and generate() run preflight, block on ERROR, warn on ABC in lyrics, and never log song texts", async () => {
    const store = useMusicAddonStore.getState() as unknown as {
      checkSong: () => Promise<unknown>;
    };
    useMusicAddonStore.getState().updateField("style", SECRET_STYLE);
    useMusicAddonStore.getState().updateField("lyrics", VALID_ABC);
    useMusicAddonStore.getState().updateField("abc", "");

    await store.checkSong();
    const warnText = (useMusicAddonStore.getState() as unknown as { preflightText: string }).preflightText;
    expect(warnText.toLowerCase()).toContain("abc");
    expect(warnText.toLowerCase()).toContain("lyrics");

    useMusicAddonStore.getState().updateField("lyrics", `[Verse]\n${SECRET_LYRIC}`);
    useMusicAddonStore.getState().updateField("abc", "not valid native abc");
    const outcome = await useMusicAddonStore.getState().generate();
    expect(outcome.kind).toBe("validation_failed");
    const blockText = (useMusicAddonStore.getState() as unknown as { preflightText: string }).preflightText;
    expect(blockText.toLowerCase()).toContain("error");

    const serializedEvents = JSON.stringify(eventLogMock.__getEvents());
    expect(serializedEvents).not.toContain(SECRET_STYLE);
    expect(serializedEvents).not.toContain(SECRET_LYRIC);
    expect(serializedEvents).not.toContain("not valid native abc");
  });

  it("A7: shows the slow score notice only when score is full or melody and ABC is empty", async () => {
    expect((EN as Record<string, string>)["music.compose.scoreSlowNotice"]).toBe(
      "Writing the score is slow at the moment. Off is much quicker.",
    );

    let tree!: ReactTestRenderer;
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
      await Promise.resolve();
    });
    expect(collectText(tree)).toContain("Writing the score is slow at the moment. Off is much quicker.");

    await act(async () => {
      useMusicAddonStore.getState().updateField("score", "melody");
    });
    expect(collectText(tree)).toContain("Writing the score is slow at the moment. Off is much quicker.");

    await act(async () => {
      useMusicAddonStore.getState().updateField("abc", VALID_ABC);
    });
    expect(collectText(tree)).not.toContain("Writing the score is slow at the moment. Off is much quicker.");

    await act(async () => {
      useMusicAddonStore.getState().updateField("abc", "");
      useMusicAddonStore.getState().updateField("score", "off");
    });
    expect(collectText(tree)).not.toContain("Writing the score is slow at the moment. Off is much quicker.");

    const noticeNode = findNode(MUSIC_UI_TEMPLATE, "music.compose.scoreSlowNotice");
    expect(noticeNode).not.toBeNull();
    expect(noticeNode?.visibility).toEqual({ kind: "truthy", stateKey: "scoreWritesOwn" });

    const samplingPanel = findNode(MUSIC_UI_TEMPLATE, "music.compose.samplingPanel");
    expect(samplingPanel).not.toBeNull();
    expect((samplingPanel?.customization as Record<string, unknown>)?.defaultCollapsed).toBe(true);

    await act(async () => {
      tree.unmount();
    });
  });

  it("A-bridge: NativeMusicEngine forwards adherenceMode, lmSeed, sampling overrides, and Part A methods", async () => {
    const startMock = jest.fn(async () => ({ ok: true, jobId: "j1" }));
    const measureMock = jest.fn(async () => ({
      ok: true,
      nominalSeconds: 8,
      suggestedCapSeconds: 28,
      measureCount: 4,
      bpm: 120,
      clampedToLimit: false,
      scoreSha256: "abc",
      errorMessage: null,
      infoMessage: "ok",
    }));
    const estimateMock = jest.fn(async () => ({
      ok: true,
      maxSeq: 4096,
      sessions: 1,
      splitLayer: 0,
      fits: true,
      lmMb: 1405,
      firstSessionMb: null,
      secondSessionMb: null,
      kvMb: 448,
      kvSets: 1,
      marginMb: 64,
      windowMb: 3192,
      headroomMb: 1275,
      longestFittingSeconds: 60,
      description: "ok",
      errorMessage: null,
    }));
    const preflightMock = jest.fn(async () => ({
      ok: true,
      findings: [],
      abcInLyrics: false,
      scoreNominalSeconds: 8,
      scoreSuggestedCapSeconds: 28,
    }));

    const nativeFake = {
      setAdmitReason: jest.fn(async () => {}),
      start: startMock,
      state: jest.fn(),
      cancel: jest.fn(),
      result: jest.fn(async () => null),
      modelsList: jest.fn(async () => []),
      modelsFreeBytes: jest.fn(async () => null),
      modelDownload: jest.fn(),
      modelImport: jest.fn(),
      modelVerify: jest.fn(),
      modelCancelTransfer: jest.fn(),
      modelDelete: jest.fn(),
      measureScoreDuration: measureMock,
      estimateMemory: estimateMock,
      preflightCheck: preflightMock,
    } as unknown as LodnarbMusicNative;

    const nativeEngine = new NativeMusicEngine(nativeFake);
    const req = MusicTypes.buildMusicJobRequest(
      "j1",
      MusicTypes.parseMusicSettings({
        ...MusicTypes.DEFAULT_MUSIC_SETTINGS,
        adherenceMode: "score_fidelity",
        lmSeed: 2025,
        abcTemp: 0.65,
        semTemp: 0.45,
      }),
      { style: "folk", lyrics: "[Verse]\nhi", abc: VALID_ABC },
      99,
    );
    await nativeEngine.start(req);
    expect(startMock).toHaveBeenCalledTimes(1);
    const sent = (startMock.mock.calls[0] as unknown as [Record<string, unknown>])[0];
    expect(sent.adherenceMode).toBe("score_fidelity");
    expect(sent.lmSeed).toBe(2025);
    expect(sent.endWithScore).toBe(true);
    expect(sent.abcSampling).toEqual({
      ...MusicTypes.MUSIC_SAMPLING_DEFAULTS.abc,
      temperature: 0.65,
    });
    expect(sent.semanticSampling).toEqual({
      ...MusicTypes.MUSIC_SAMPLING_DEFAULTS.semanticCreative,
      temperature: 0.45,
    });

    await nativeEngine.measureScoreDuration(VALID_ABC);
    expect(measureMock).toHaveBeenCalledWith(VALID_ABC);
    await nativeEngine.estimateMemory(req);
    expect(estimateMock).toHaveBeenCalledWith(req);
    await nativeEngine.preflightCheck(req);
    expect(preflightMock).toHaveBeenCalledWith(req);
  });

  it("A-race: useScoreLength keeps concurrent setting edits and ignores stale results if score changes", async () => {
    let resolveFirst!: (val: {
      ok: boolean;
      nominalSeconds: number;
      suggestedCapSeconds: number;
      measureCount: number;
      bpm: number;
      clampedToLimit: boolean;
      scoreSha256: string;
      errorMessage: null;
      infoMessage: string;
    }) => void;
    let resolveSecond!: typeof resolveFirst;
    const measureScoreDuration = jest
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveFirst = r;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((r) => {
            resolveSecond = r;
          }),
      );
    const engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    engine.measureScoreDuration = measureScoreDuration;
    configureMusicDependencies({
      engine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
      songStore: new InMemoryMusicSongStore(),
      songTextStore: new InMemoryMusicSongTextStore(),
    });
    await useMusicAddonStore.getState().hydrate();
    useMusicAddonStore.getState().updateField("abc", VALID_ABC);

    // Concurrent setting change (steps) must survive when useScoreLength resolves
    const p1 = useMusicAddonStore.getState().useScoreLength();
    await useMusicAddonStore.getState().updateSetting("steps", 48);
    resolveFirst({
      ok: true,
      nominalSeconds: 8,
      suggestedCapSeconds: 28,
      measureCount: 4,
      bpm: 120,
      clampedToLimit: false,
      scoreSha256: "h1",
      errorMessage: null,
      infoMessage: "Score 8.0 s -> cap 28 s",
    });
    await p1;
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(28);
    expect(useMusicAddonStore.getState().config.settings.steps).toBe(48);

    // Changing ABC while measureScoreDuration is in flight causes the stale result to be ignored
    const p2 = useMusicAddonStore.getState().useScoreLength();
    useMusicAddonStore.getState().updateField("abc", VALID_ABC.replace("120", "90"));
    resolveSecond({
      ok: true,
      nominalSeconds: 20,
      suggestedCapSeconds: 40,
      measureCount: 4,
      bpm: 120,
      clampedToLimit: false,
      scoreSha256: "h2",
      errorMessage: null,
      infoMessage: "STALE_RESULT",
    });
    await p2;
    expect(useMusicAddonStore.getState().config.settings.seconds).toBe(28);
    expect(useMusicAddonStore.getState().durationStatusText).not.toContain("STALE_RESULT");
    engine.dispose();
  });

  it("A-race: estimateMemory and checkSong ignore stale results when inputs change while awaiting", async () => {
    let resolveMem!: (val: Awaited<ReturnType<FakeMusicEngine["estimateMemory"]>>) => void;
    let resolvePf!: (val: Awaited<ReturnType<FakeMusicEngine["preflightCheck"]>>) => void;
    const engine = new FakeMusicEngine({
      installedModels: ["yue2-3b-q5_k_m", "yue2-vae-f32"],
      manualCompletion: true,
    });
    engine.estimateMemory = jest.fn(
      () =>
        new Promise((r) => {
          resolveMem = r;
        }),
    );
    engine.preflightCheck = jest.fn(
      () =>
        new Promise((r) => {
          resolvePf = r;
        }),
    );
    configureMusicDependencies({
      engine,
      suspender: new FakeChatEngineSuspender({ hadLoadedModel: false }),
      songStore: new InMemoryMusicSongStore(),
      songTextStore: new InMemoryMusicSongTextStore(),
    });
    await useMusicAddonStore.getState().hydrate();
    useMusicAddonStore.getState().updateField("style", "folk");
    useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nline");
    useMusicAddonStore.getState().updateField("abc", VALID_ABC);

    const pMem = useMusicAddonStore.getState().estimateMemory();
    useMusicAddonStore.getState().updateField("seconds", 120);
    resolveMem({
      ok: true,
      maxSeq: 4096,
      sessions: 1,
      splitLayer: 0,
      fits: true,
      lmMb: 1405,
      firstSessionMb: null,
      secondSessionMb: null,
      kvMb: 448,
      kvSets: 1,
      marginMb: 64,
      windowMb: 3192,
      headroomMb: 1275,
      longestFittingSeconds: 60,
      description: "STALE_MEM",
      errorMessage: null,
    });
    await pMem;
    expect(useMusicAddonStore.getState().memoryEstimateText).not.toContain("STALE_MEM");

    const pPf = useMusicAddonStore.getState().checkSong();
    useMusicAddonStore.getState().updateField("abc", VALID_ABC.replace("120", "80"));
    resolvePf({
      ok: false,
      findings: [{ severity: "ERROR", code: "abc", message: "STALE_PF" }],
      abcInLyrics: false,
      scoreNominalSeconds: 99,
      scoreSuggestedCapSeconds: 119,
    });
    const resPf = await pPf;
    expect(resPf).toBeNull();
    expect(useMusicAddonStore.getState().preflightText).not.toContain("STALE_PF");
    expect(useMusicAddonStore.getState().lastScoreNominalSeconds).toBeNull();
    engine.dispose();
  });
});
