// Failing-first tests for brief 111 part A: lyrics are optional.

import React from "react";
import { Text } from "react-native";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";

jest.mock("expo-router", () => ({
  useRouter: () => ({ navigate: jest.fn(), back: jest.fn() }),
  useFocusEffect: () => {},
}));

const mockConfig: Record<string, string> = {};
jest.mock("../../storage/database", () => ({
  getConfig: jest.fn(async (k: string) => mockConfig[k] ?? null),
  setConfig: jest.fn(async (k: string, v: string) => {
    mockConfig[k] = v;
  }),
  deleteConfig: jest.fn(async (k: string) => {
    delete mockConfig[k];
  }),
}));

jest.mock("../../diagnostics/event-log", () => ({
  ...jest.requireActual("../../diagnostics/event-log"),
  emit: jest.fn(),
}));

jest.mock("../../models/model-registry", () => ({
  getActiveModel: jest.fn(async () => null),
  getModelById: jest.fn(async () => null),
}));

jest.mock("../../bigmoe/settings", () => ({
  currentCompute: jest.fn(async () => ({ compute: "npu_reads", automatic: false })),
}));

jest.mock("../../native/bigmoe", () => ({
  bigMoeNative: jest.fn(() => null),
}));

jest.mock("../../llm/llm-engine", () => ({
  isLoaded: jest.fn(() => false),
}));

/* eslint-disable import/first */
import { buildMusicJobRequest, DEFAULT_MUSIC_SETTINGS, validateMusicInput } from "../types";
import { MUSIC_UI_TEMPLATE } from "../template";
import { safeMusicJobSummary } from "../privacy";
import { FakeMusicAudioPlayer, FakeMusicFilePicker } from "../audio-and-share";
import { FakeChatEngineSuspender } from "../chat-suspender";
import { FakeMusicEngine } from "../fake-engine";
import { InMemoryMusicSongStore } from "../songs";
import { InMemoryMusicSongTextStore } from "../song-texts";
import { configureMusicDependencies, resetMusicDependenciesForTests, useMusicAddonStore } from "../store";
import { t } from "../../strings";
import MusicScreen from "../../../app/music";
/* eslint-enable import/first */

let tree: ReactTestRenderer | null = null;

afterEach(async () => {
  if (tree) {
    await act(async () => {
      tree?.unmount();
    });
    tree = null;
  }
  resetMusicDependenciesForTests();
});

describe("Brief 111 part A: lyrics are optional", () => {
  it("allows empty lyrics in every score mode while keeping style required", () => {
    for (const score of ["off", "melody", "full"] as const) {
      const settings = { ...DEFAULT_MUSIC_SETTINGS, score };
      expect(validateMusicInput(settings, { style: "Calm piano", lyrics: "", abc: "" })).toEqual([]);
      expect(validateMusicInput(settings, { style: "Calm piano", lyrics: "   ", abc: "" })).toEqual([]);
      expect(validateMusicInput(settings, { style: "  ", lyrics: "", abc: "" })).toEqual([
        { field: "style", code: "required" },
      ]);
    }
    const req = buildMusicJobRequest("job-inst", { ...DEFAULT_MUSIC_SETTINGS, score: "off" }, { style: "Calm piano", lyrics: "", abc: "" });
    const summary = safeMusicJobSummary(req);
    expect(summary.lyricsBytes).toBe(0);
    expect(summary.styleBytes).toBeGreaterThan(0);
  });

  it("marks lyrics as optional in the PTE template schema", () => {
    const lyricsField = MUSIC_UI_TEMPLATE.inputs?.lyrics;
    expect(lyricsField?.required).toBe(false);
    expect(MUSIC_UI_TEMPLATE.inputs?.style?.required).toBe(true);
  });

  it("shows the calm instrumental note when lyrics are empty and hides it when text is entered", async () => {
    for (const k of Object.keys(mockConfig)) delete mockConfig[k];
    resetMusicDependenciesForTests();
    configureMusicDependencies({
      engine: new FakeMusicEngine(),
      suspender: new FakeChatEngineSuspender(),
      songStore: new InMemoryMusicSongStore(),
      songTextStore: new InMemoryMusicSongTextStore(),
      filePicker: new FakeMusicFilePicker(),
      player: new FakeMusicAudioPlayer(),
    });
    await useMusicAddonStore.getState().hydrate();
    await useMusicAddonStore.getState().setEnabled(true);

    const note = t("music.field.lyricsEmptyNote");
    await act(async () => {
      tree = renderer.create(<MusicScreen />);
    });
    const textEmpty = () =>
      tree!.root
        .findAllByType(Text)
        .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")))
        .join("\n");
    expect(textEmpty()).toContain(note);

    await act(async () => {
      useMusicAddonStore.getState().updateField("lyrics", "[Verse]\nHello");
    });
    expect(textEmpty()).not.toContain(note);
  });
});
