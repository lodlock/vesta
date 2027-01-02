// What the songs page says about the queue must be what the queue really waits for.

jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => null), setConfig: jest.fn(async () => {}) }));

import { resetNpuGuardForTests } from "../../engine-modules/npu-guard";
import { __resetEngineOwnerForTests } from "../../llm/engine-owner";
import { t } from "../../strings";
import { FakeMusicEngine } from "../fake-engine";
import { queueStatusText } from "../queue-status";
import { InMemoryMusicSongTextStore } from "../song-texts";
import { InMemoryMusicSongStore } from "../songs";
import { configureMusicDependencies, resetMusicDependenciesForTests, useMusicAddonStore } from "../store";
import { MUSIC_MODELS } from "../types";

const music = () => useMusicAddonStore.getState();
const text = () => queueStatusText(music().queue, music().waitingForImage);
const wait = () => new Promise((r) => setTimeout(r, 30));
let engine: FakeMusicEngine;

beforeEach(async () => {
  __resetEngineOwnerForTests();
  resetMusicDependenciesForTests();
  resetNpuGuardForTests();
  engine = new FakeMusicEngine({ installedModels: MUSIC_MODELS.map((m) => m.id), manualCompletion: true });
  configureMusicDependencies({ engine, songStore: new InMemoryMusicSongStore(), songTextStore: new InMemoryMusicSongTextStore() });
  await music().hydrate();
  await music().setEnabled(true);
  music().updateField("style", "Folk");
  music().updateField("lyrics", "[Verse]\nhello");
});
afterEach(async () => {
  await music().cancel();
  await wait();
  resetMusicDependenciesForTests();
});

it("says that songs wait their turn while another one is made, and names the heat only when the phone is hot", async () => {
  void music().generate();
  await wait();
  await music().addToQueue();
  expect(text()).toBe(t("music.queue.waitingTurn", { count: 1 }));
  engine.setQueueCoolForTest(false);
  await music().refreshQueue();
  expect(text()).toBe(t("music.queue.waitingCool", { count: 1 }));
});

it("shows at once that a pause put the queue on hold, so that it can be let go", async () => {
  void music().generate();
  await wait();
  await music().addToQueue();
  await music().pause();
  await wait();
  expect(music().queue).toMatchObject({ held: true, items: [expect.anything()] });
  expect(text()).toBe(t("music.queue.held"));
  await music().holdQueue(false);
  await wait();
  expect(music().queue.items).toEqual([]);
  expect(music().isRunning).toBe(true);
});
