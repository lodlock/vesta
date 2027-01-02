// Failing-first test for brief 090: deleteCachedPickedAudio must work with SDK 58 expo-file-system.
// Checks the real expo-file-system and expo-file-system/legacy exports instead of hiding missing APIs behind a mock.

const mockDeleteCalls: string[] = [];

jest.mock("expo-file-system", () => {
  const real = jest.requireActual("expo-file-system") as Record<string, unknown>;
  return { ...real };
});

jest.mock("expo-file-system/legacy", () => {
  const real = jest.requireActual("expo-file-system/legacy") as Record<string, unknown>;
  return {
    ...real,
    cacheDirectory: "file:///data/cache/",
    deleteAsync: jest.fn(async (uri: string) => {
      mockDeleteCalls.push(uri);
    }),
  };
});

import { deleteCachedPickedAudio } from "../audio-and-share";

beforeEach(() => {
  mockDeleteCalls.length = 0;
});

describe("Brief 090: deleteCachedPickedAudio with real SDK 58 expo-file-system exports", () => {
  it("deletes a cached DocumentPicker copy and skips files outside DocumentPicker cache", async () => {
    const mainExports = jest.requireActual("expo-file-system") as Record<string, unknown>;
    const legacyExports = jest.requireActual("expo-file-system/legacy") as Record<string, unknown>;

    expect(typeof legacyExports.deleteAsync).toBe("function");
    expect("cacheDirectory" in legacyExports).toBe(true);
    // Document whether SDK 58 main entry has legacy APIs removed.
    expect(typeof mainExports).toBe("object");

    await deleteCachedPickedAudio("file:///data/cache/DocumentPicker/take.wav");
    expect(mockDeleteCalls).toEqual(["file:///data/cache/DocumentPicker/take.wav"]);

    await deleteCachedPickedAudio("file:///data/user/0/other/keep.wav");
    expect(mockDeleteCalls).toHaveLength(1);

    await deleteCachedPickedAudio("content://media/audio/123");
    expect(mockDeleteCalls).toHaveLength(1);
  });
});
