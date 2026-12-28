// Performance settings: draft edits, one explicit Save, and a reload only when
// the session that is actually loaded reads the setting that changed.
//
// What the device did before this file existed:
//
//   • Raising CPU threads by 3 meant three writes and three full model reloads,
//     one per tap, because every control persisted and reloaded on press.
//   • With NO model loaded, one tap on CPU threads LOADED a model — a Gemma 3n
//     E4B bundle, on QAIRT. The cause is one layer down, in
//     `reloadActive()` (see model-unload.test.ts, "does not LOAD when nothing
//     is loaded"): it asked the registry which model was SELECTED rather than
//     asking the engine whether a session existed, so with `is_active` set and
//     an empty runtime the "reload" was a first load. This screen is the other
//     half of the fix — it does not ask for a reload it does not need.
//   • That load was for a QAIRT model, which cannot read a CPU thread count at
//     all: `threads`/`useMlock`/`kvCacheType` reach exactly one lane, the
//     `initLlama(...)` call at the bottom of `loadModel()`. So even a genuine
//     QAIRT session must not be rebuilt for them.
//
// The layer split matters when reading the assertions here: this file counts
// `reloadActive` calls, because the screen's whole job is deciding whether to
// make one. That a `reloadActive` with an empty runtime loads nothing is the
// store's job and is asserted there.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { Alert, Switch, Text, TouchableOpacity, View } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
import { getPerfSettings, DEFAULT_PERF } from "../../lib/llm/perf-config";
import { loadedBackendId } from "../../lib/llm/llm-engine";
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));

// An in-memory config table, so perf-config really round-trips through the
// same getConfig/setConfig it uses on device — "persisted" is then a fact about
// what a later read returns, not about which mock was called.
const configStore: Record<string, string> = {};
jest.mock("../../lib/storage/database", () => ({
  getConfig: jest.fn(async (key: string) => configStore[key] ?? null),
  setConfig: jest.fn(async (key: string, value: string) => {
    configStore[key] = value;
  }),
}));

jest.mock("../../lib/llm/llm-engine", () => ({
  loadedBackendId: jest.fn(() => null),
}));

const mockReloadActive = jest.fn(async () => {});
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (selector: (s: unknown) => unknown) =>
    selector({ reloadActive: mockReloadActive }),
}));

jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({
      language: "en",
      modelLoaded: false,
      modelPath: null,
      setLanguage: jest.fn(),
      // Not what this file is about, but the screen reads them: a selector
      // returning undefined for a rendered control is a mock that happens to
      // work rather than one that is right. See settings-metadata.test.tsx.
      metadataVisibility: "compact",
      setMetadataVisibility: jest.fn(async () => {}),
    }),
}));

jest.mock("expo-router", () => ({ useRouter: () => ({ navigate: jest.fn() }) }));
jest.mock("expo-document-picker", () => ({
  getDocumentAsync: jest.fn(async () => ({ canceled: true })),
}));
jest.mock("../../lib/orchestrator/knowledge-manager", () => ({
  importKnowledgeFile: jest.fn(async () => {}),
  removeKnowledgeFile: jest.fn(async () => {}),
  listKnowledgeFiles: jest.fn(async () => []),
  KnowledgeTooLargeError: class extends Error {},
}));
jest.mock("../../lib/native/assist", () => ({
  isDefaultAssistant: jest.fn(async () => false),
  openAssistantSettings: jest.fn(async () => "settings"),
}));

const mockLoadedBackendId = loadedBackendId as jest.MockedFunction<
  typeof loadedBackendId
>;
const mockSetConfig = jest.requireMock("../../lib/storage/database")
  .setConfig as jest.Mock;

/** The literal strings rendered under a node, in order. */
function textsIn(node: ReactTestInstance): string[] {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    // The stepper renders its value as a number child, and the thread count is
    // exactly the thing several of these tests read off the screen.
    if (typeof children === "number") return [String(children)];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return node.findAllByType(Text).flatMap((t) => collect(t.props.children));
}

function button(tree: ReactTestRenderer, label: string): ReactTestInstance {
  const found = tree.root
    .findAllByType(TouchableOpacity)
    .filter((b) => textsIn(b).includes(label));
  if (found.length !== 1) {
    throw new Error(`expected 1 "${label}" button, found ${found.length}`);
  }
  return found[0];
}

function hasButton(tree: ReactTestRenderer, label: string): boolean {
  return tree.root
    .findAllByType(TouchableOpacity)
    .some((b) => textsIn(b).includes(label));
}

/**
 * The switch whose own row carries `title`.
 *
 * Deepest-wins, deliberately: every switch on the screen has SOME ancestor
 * containing every title, so an upward walk that stops at the first match
 * returns whichever switch happens to be first in the tree.
 */
function switchFor(tree: ReactTestRenderer, title: string): ReactTestInstance {
  const rows = tree.root
    .findAllByType(View)
    .filter(
      (v) =>
        v.findAllByType(Switch).length === 1 &&
        textsIn(v).some((t) => t.includes(title)),
    );
  if (rows.length === 0) throw new Error(`no switch row for "${title}"`);
  return rows[rows.length - 1].findByType(Switch);
}

/** Reading the persisted value the way the next app launch would. */
const persisted = () => getPerfSettings();

const mounted: ReactTestRenderer[] = [];

async function renderScreen(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<SettingsScreen />);
  });
  mounted.push(tree);
  return tree;
}

async function press(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onPress();
  });
}

/** Tap "+" on CPU threads `times` times, without saving. */
async function bumpThreads(tree: ReactTestRenderer, times: number) {
  for (let i = 0; i < times; i++) {
    await press(
      tree.root
        .findAllByType(TouchableOpacity)
        .filter((b) => textsIn(b).includes("+"))[0],
    );
  }
}

async function save(tree: ReactTestRenderer) {
  await press(button(tree, "Save changes"));
}

let alertSpy: jest.SpyInstance;

beforeEach(() => {
  jest.clearAllMocks();
  for (const k of Object.keys(configStore)) delete configStore[k];
  mockLoadedBackendId.mockReturnValue(null);
  alertSpy = jest.spyOn(Alert, "alert").mockImplementation(() => {});
});

afterEach(async () => {
  await act(async () => {
    while (mounted.length) mounted.pop()!.unmount();
  });
  alertSpy.mockRestore();
});

describe("Performance settings — drafting", () => {
  it("4. three taps before Save write once and reload once", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    const tree = await renderScreen();

    await bumpThreads(tree, 3);

    // Nothing has happened yet — this is the whole point of a draft.
    expect(mockSetConfig).not.toHaveBeenCalledWith(
      "perf_settings",
      expect.anything(),
    );
    expect(mockReloadActive).not.toHaveBeenCalled();

    await save(tree);

    expect((await persisted()).threads).toBe(DEFAULT_PERF.threads + 3);
    expect(mockReloadActive).toHaveBeenCalledTimes(1);
  });

  it("5. several reload-requiring settings changed together reload once", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await act(async () => {
      switchFor(tree, "Quantize KV cache").props.onValueChange(true);
    });
    await act(async () => {
      switchFor(tree, "Keep model in RAM").props.onValueChange(true);
    });
    await save(tree);

    expect(mockReloadActive).toHaveBeenCalledTimes(1);
    // Transactional: all three land, or the reload above would be applying a
    // configuration nobody can read back.
    expect(await persisted()).toEqual({
      threads: DEFAULT_PERF.threads + 1,
      kvQuant: true,
      useMlock: true,
    });
  });

  it("6. Save is not offered, and nothing reloads, when nothing changed", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    const tree = await renderScreen();

    expect(hasButton(tree, "Save changes")).toBe(false);

    // And a change taken back by hand is no change at all.
    await bumpThreads(tree, 1);
    await press(button(tree, "Discard"));

    expect(hasButton(tree, "Save changes")).toBe(false);
    expect(mockReloadActive).not.toHaveBeenCalled();
    expect(mockSetConfig).not.toHaveBeenCalledWith(
      "perf_settings",
      expect.anything(),
    );
  });

  it("7. leaving the screen with unsaved edits persists nothing and reloads nothing", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    const tree = await renderScreen();

    await bumpThreads(tree, 2);
    await act(async () => {
      mounted.pop();
      tree.unmount();
    });

    expect(mockSetConfig).not.toHaveBeenCalledWith(
      "perf_settings",
      expect.anything(),
    );
    expect(mockReloadActive).not.toHaveBeenCalled();
    // Defined behaviour: the draft is discarded, so a fresh screen shows the
    // saved values again.
    const again = await renderScreen();
    expect(textsIn(again.root)).toContain(String(DEFAULT_PERF.threads));
  });
});

describe("Performance settings — what a Save may touch", () => {
  it("1. nothing loaded: settings persist and NO reload is requested", async () => {
    mockLoadedBackendId.mockReturnValue(null);
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    expect((await persisted()).threads).toBe(DEFAULT_PERF.threads + 1);
    expect(mockReloadActive).not.toHaveBeenCalled();
  });

  it("9. an explicitly unloaded device stays unloaded across several saves", async () => {
    mockLoadedBackendId.mockReturnValue(null);
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);
    await act(async () => {
      switchFor(tree, "Keep model in RAM").props.onValueChange(true);
    });
    await save(tree);

    expect(mockReloadActive).not.toHaveBeenCalled();
    expect(await persisted()).toEqual({
      threads: DEFAULT_PERF.threads + 1,
      useMlock: true,
      kvQuant: false,
    });
  });

  it("2. a QAIRT session is never rebuilt for a CPU thread change", async () => {
    mockLoadedBackendId.mockReturnValue("qualcomm_npu");
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    expect(mockReloadActive).not.toHaveBeenCalled();
    // Saved all the same — for the next CPU model, which is the only thing
    // that will ever read it.
    expect((await persisted()).threads).toBe(DEFAULT_PERF.threads + 1);
  });

  it("2b. nor for mlock or KV quantization, which QAIRT also cannot read", async () => {
    mockLoadedBackendId.mockReturnValue("qualcomm_npu");
    const tree = await renderScreen();

    await act(async () => {
      switchFor(tree, "Quantize KV cache").props.onValueChange(true);
    });
    await save(tree);

    expect(mockReloadActive).not.toHaveBeenCalled();
    expect((await persisted()).kvQuant).toBe(true);
  });

  it("2c. a GenieX session is not rebuilt either — its load takes no LlmOptions", async () => {
    mockLoadedBackendId.mockReturnValue("geniex_llama_cpp");
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    expect(mockReloadActive).not.toHaveBeenCalled();
  });

  it("3. a CPU llama.cpp session is rebuilt exactly once", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    expect(mockReloadActive).toHaveBeenCalledTimes(1);
  });
});

describe("Performance settings — failure", () => {
  it("8. a failed reload keeps the saved settings and loads nothing more", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    mockReloadActive.mockRejectedValueOnce(new Error("OOM on reload"));
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    // Said out loud...
    expect(alertSpy).toHaveBeenCalledWith(
      "Performance",
      expect.stringContaining("OOM on reload"),
      expect.anything(),
    );
    // ...the user's choice kept...
    expect((await persisted()).threads).toBe(DEFAULT_PERF.threads + 1);
    expect(textsIn(tree.root)).toContain(String(DEFAULT_PERF.threads + 1));
    // ...and no second attempt at building a session behind their back.
    expect(mockReloadActive).toHaveBeenCalledTimes(1);
    // The form is clean: saved and drafted agree, so there is nothing to save.
    expect(hasButton(tree, "Save changes")).toBe(false);
  });

  it("8b. Revert puts back the previous settings without loading anything", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    mockReloadActive.mockRejectedValueOnce(new Error("OOM on reload"));
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    const buttons = alertSpy.mock.calls[0][2] as {
      text: string;
      onPress?: () => void;
    }[];
    const revert = buttons.find((b) => b.text === "Revert settings");
    expect(revert).toBeDefined();
    await act(async () => {
      revert!.onPress!();
    });

    expect((await persisted()).threads).toBe(DEFAULT_PERF.threads);
    expect(mockReloadActive).toHaveBeenCalledTimes(1);
  });

  it("a failed WRITE reports itself and reloads nothing", async () => {
    mockLoadedBackendId.mockReturnValue("llama_cpp");
    mockSetConfig.mockRejectedValueOnce(new Error("database is locked"));
    const tree = await renderScreen();

    await bumpThreads(tree, 1);
    await save(tree);

    expect(alertSpy).toHaveBeenCalledWith(
      "Performance",
      expect.stringContaining("database is locked"),
    );
    expect(mockReloadActive).not.toHaveBeenCalled();
    // The edit is still on screen, still unsaved, still offered.
    expect(hasButton(tree, "Save changes")).toBe(true);
  });
});
