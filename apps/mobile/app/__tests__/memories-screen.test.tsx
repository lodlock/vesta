// The Memory screen, from the user's side.
//
// What is asserted here is what a person would check by hand: the cards say
// what the memory is and what kind of thing it is; provenance appears when
// there is provenance and nothing pretends otherwise when there isn't; Save
// writes the edited text through the same function the storage layer tests
// cover; Delete asks first and only deletes on the destructive button; the
// empty state says something useful.
//
// The one claim that is not cosmetic is the LAST describe block: the queue of
// turns awaiting extraction is not memory, and this screen must never read or
// write it. That is a boundary the UI could cross silently and only a test
// notices.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { Alert } from "react-native";
import MemoriesScreen from "../memories";

const mockEdit = jest.fn(async (_id: string, content: string) => content.trim());
const mockForget = jest.fn(async (_id: string) => {});
let mockMemories: unknown[] = [];

jest.mock("../../lib/orchestrator/memory-manager", () => ({
  listMemories: jest.fn(async () => mockMemories),
  editMemory: (...a: unknown[]) => mockEdit(...(a as [string, string])),
  forgetMemory: (...a: unknown[]) => mockForget(...(a as [string])),
  EmptyMemoryError: class EmptyMemoryError extends Error {},
  MemoryTooLongError: class MemoryTooLongError extends Error {},
  MEMORY_CONTENT_MAX: 500,
}));

jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({ language: "en" }),
}));

function memory(over: Record<string, unknown>) {
  return {
    id: "m1",
    category: "topic_interest",
    content: "the user is interested in badgers",
    sourceMessageId: null,
    confidence: 1,
    accessCount: 0,
    createdAt: Date.UTC(2026, 2, 12),
    lastAccessed: Date.UTC(2026, 2, 12),
    sourceConversationId: null,
    sourceConversationTitle: null,
    sourceText: null,
    sourceCreatedAt: null,
    ...over,
  };
}

function allText(tree: ReactTestRenderer): string {
  const collect = (node: unknown): string[] => {
    if (typeof node === "string") return [node];
    if (Array.isArray(node)) return node.flatMap(collect);
    if (node && typeof node === "object" && "children" in (node as object)) {
      return collect((node as { children: unknown }).children);
    }
    return [];
  };
  return collect(tree.toJSON()).join(" | ");
}

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<MemoriesScreen />);
  });
  return tree;
}

async function press(node: ReactTestInstance): Promise<void> {
  await act(async () => {
    node.props.onPress();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockMemories = [];
});

describe("rendering", () => {
  test("a card shows the memory's content and its category", async () => {
    mockMemories = [memory({})];
    const text = allText(await render());
    expect(text).toContain("the user is interested in badgers");
    expect(text).toContain("Topic interest");
  });

  test("the stable id is not put in front of the user", async () => {
    mockMemories = [memory({ id: "3f1c-uuid-9a", content: "drinks coffee black" })];
    expect(allText(await render())).not.toContain("3f1c-uuid-9a");
  });

  test("every category renders its own human label", async () => {
    mockMemories = [
      memory({ id: "a", category: "preference", content: "a" }),
      memory({ id: "b", category: "fact", content: "b" }),
      memory({ id: "c", category: "routine", content: "c" }),
      memory({ id: "d", category: "contact_note", content: "d" }),
      memory({ id: "e", category: "topic_interest", content: "e" }),
    ];
    const text = allText(await render());
    for (const label of [
      "Preference",
      "Fact",
      "Routine",
      "Contact note",
      "Topic interest",
    ]) {
      expect(text).toContain(label);
    }
  });
});

describe("provenance", () => {
  test("a titled source conversation is named", async () => {
    mockMemories = [
      memory({
        sourceMessageId: "msg-1",
        sourceConversationId: "c1",
        sourceConversationTitle: "Wildlife",
        sourceText: "badgers... I mean beavers",
        sourceCreatedAt: Date.UTC(2026, 2, 10),
      }),
    ];
    expect(allText(await render())).toContain('From "Wildlife"');
  });

  test("an untitled source conversation says so rather than showing an empty name", async () => {
    mockMemories = [
      memory({
        sourceMessageId: "msg-1",
        sourceConversationId: "c2",
        sourceConversationTitle: null,
        sourceCreatedAt: Date.UTC(2026, 2, 10),
      }),
    ];
    const text = allText(await render());
    expect(text).toContain("From a conversation");
    expect(text).not.toContain('From ""');
  });

  test("the source turn's own words are quoted back, so a wrong memory settles at a glance", async () => {
    mockMemories = [
      memory({
        sourceMessageId: "msg-1",
        sourceConversationId: "c1",
        sourceConversationTitle: "Wildlife",
        // As the orchestrator stored it: the model-facing time annotation on
        // the first line, the user's words on the second.
        sourceText:
          "[Time context: Thursday 2026-03-10T09:15. Today: 2026-03-10. Tomorrow: 2026-03-11]\nbadgers... I mean beavers",
        sourceCreatedAt: Date.UTC(2026, 2, 10),
      }),
    ];
    const tree = await render();
    const text = allText(tree);
    expect(text).toContain("badgers... I mean beavers");
    // LODNARB talking to itself is not the user's own words.
    expect(text).not.toContain("Time context");
  });

  test("a memory with no source turn shows no excerpt block at all", async () => {
    mockMemories = [memory({})];
    const tree = await render();
    expect(
      tree.root.findAllByProps({ testID: "memory-excerpt-m1" }),
    ).toHaveLength(0);
  });

  test("no provenance at all falls back to the memory's own date, inventing nothing", async () => {
    mockMemories = [memory({})];
    const text = allText(await render());
    expect(text).toContain("Saved");
    expect(text).not.toContain("From");
    expect(text).not.toContain("undefined");
    expect(text).not.toContain("null");
  });
});

describe("editing", () => {
  test("Edit opens a field holding the current content", async () => {
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    const input = tree.root.findByProps({ testID: "memory-input-m1" });
    expect(input.props.value).toBe("the user is interested in badgers");
  });

  test("Save writes the new content for that memory", async () => {
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    await act(async () => {
      tree.root
        .findByProps({ testID: "memory-input-m1" })
        .props.onChangeText("the user is interested in beavers");
    });
    await press(tree.root.findByProps({ testID: "memory-save-m1" }));

    expect(mockEdit).toHaveBeenCalledWith(
      "m1",
      "the user is interested in beavers", false,
    );
    expect(mockForget).not.toHaveBeenCalled();
  });

  test("a very long memory is saved after a question", async () => {
    mockMemories = [memory({})];
    const { MemoryTooLongError } = jest.requireMock("../../lib/orchestrator/memory-manager");
    mockEdit.mockRejectedValueOnce(new MemoryTooLongError());
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    await press(tree.root.findByProps({ testID: "memory-save-m1" }));
    const buttons = alert.mock.calls.at(-1)![2]!;
    expect(buttons.map((b) => b.text)).toEqual(["Cancel", "Use anyway"]);
    await act(async () => { buttons[1].onPress!(); });
    expect(mockEdit).toHaveBeenLastCalledWith("m1", "the user is interested in badgers", true);
    alert.mockRestore();
  });

  test("Save is disabled while the field is empty, so a memory cannot be blanked by accident", async () => {
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    await act(async () => {
      tree.root.findByProps({ testID: "memory-input-m1" }).props.onChangeText("   ");
    });
    expect(
      tree.root.findByProps({ testID: "memory-save-m1" }).props.disabled,
    ).toBe(true);
  });

  test("Cancel closes the field and writes nothing", async () => {
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    await act(async () => {
      tree.root.findByProps({ testID: "memory-input-m1" }).props.onChangeText("beavers");
    });
    await press(tree.root.findByProps({ testID: "memory-cancel-m1" }));

    expect(tree.root.findAllByProps({ testID: "memory-input-m1" })).toHaveLength(0);
    expect(mockEdit).not.toHaveBeenCalled();
    expect(allText(tree)).toContain("the user is interested in badgers");
  });

  test("only the pressed card opens for editing", async () => {
    mockMemories = [memory({}), memory({ id: "m2", content: "drinks coffee black" })];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-edit-m1" }));
    expect(tree.root.findAllByProps({ testID: "memory-input-m2" })).toHaveLength(0);
  });
});

describe("deleting", () => {
  test("Delete asks before it deletes", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-delete-m1" }));

    expect(alert).toHaveBeenCalled();
    expect(mockForget).not.toHaveBeenCalled();
    alert.mockRestore();
  });

  test("confirming deletes that memory; cancelling deletes nothing", async () => {
    let buttons: { text: string; style?: string; onPress?: () => void }[] = [];
    const alert = jest
      .spyOn(Alert, "alert")
      .mockImplementation((_t, _m, b) => {
        buttons = (b ?? []) as typeof buttons;
      });
    mockMemories = [memory({})];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-delete-m1" }));

    const cancel = buttons.find((b) => b.style === "cancel")!;
    expect(cancel.onPress).toBeUndefined();

    const confirm = buttons.find((b) => b.style === "destructive")!;
    await act(async () => {
      confirm.onPress?.();
    });
    expect(mockForget).toHaveBeenCalledWith("m1");
    expect(mockForget).toHaveBeenCalledTimes(1);
    alert.mockRestore();
  });
});

describe("filtering", () => {
  test("chips appear only for categories that actually hold something", async () => {
    mockMemories = [
      memory({ id: "a", category: "preference", content: "a" }),
      memory({ id: "b", category: "fact", content: "b" }),
    ];
    const tree = await render();
    expect(tree.root.findAllByProps({ testID: "memory-filter-all" })).not.toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "memory-filter-preference" })).not.toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "memory-filter-fact" })).not.toHaveLength(0);
    // A filter that could only ever produce an empty list is a dead control.
    expect(tree.root.findAllByProps({ testID: "memory-filter-routine" })).toHaveLength(0);
  });

  test("no filter bar at all when everything is one category", async () => {
    mockMemories = [
      memory({ id: "a", category: "fact", content: "a" }),
      memory({ id: "b", category: "fact", content: "b" }),
    ];
    const tree = await render();
    expect(tree.root.findAllByProps({ testID: "memory-filter-all" })).toHaveLength(0);
  });

  test("picking a category shows only its memories", async () => {
    mockMemories = [
      memory({ id: "a", category: "preference", content: "drinks coffee black" }),
      memory({ id: "b", category: "fact", content: "lives in Turin" }),
    ];
    const tree = await render();
    await press(tree.root.findByProps({ testID: "memory-filter-fact" }));

    const text = allText(tree);
    expect(text).toContain("lives in Turin");
    expect(text).not.toContain("drinks coffee black");
  });
});

describe("empty state", () => {
  test("says nothing has been remembered yet, and why that is normal", async () => {
    mockMemories = [];
    const tree = await render();
    expect(tree.root.findAllByProps({ testID: "memory-empty" })).not.toHaveLength(0);
    expect(allText(tree)).toContain(
      "LODNARB hasn't saved any long-term memories yet.",
    );
  });

  test("no filter bar when there is nothing to filter", async () => {
    mockMemories = [];
    const tree = await render();
    expect(tree.root.findAllByProps({ testID: "memory-filter-all" })).toHaveLength(0);
  });
});

describe("the extraction queue stays internal", () => {
  test("the screen reads memories and nothing else", async () => {
    // `pending_extractions` holds turns that have not been examined yet. They
    // are not memories: showing one would promise control over a fact that
    // does not exist, and deleting one would cancel a scheduled pass rather
    // than forget anything. The module surface this screen imports is the
    // boundary, so assert it by name.
    const manager = jest.requireMock("../../lib/orchestrator/memory-manager");
    for (const forbidden of [
      "getPendingExtractions",
      "clearPendingExtractions",
      "drainPendingExtractions",
      "queueMemoryExtraction",
    ]) {
      expect(manager[forbidden]).toBeUndefined();
    }
    mockMemories = [memory({})];
    await render();
    expect(manager.listMemories).toHaveBeenCalledTimes(1);
  });
});

describe("load failure", () => {
  test("shows an error with retry instead of the empty state when reading fails", async () => {
    const manager = jest.requireMock("../../lib/orchestrator/memory-manager");
    manager.listMemories.mockRejectedValueOnce(new Error("db locked"));
    const tree = await render();
    expect(tree.root.findAllByProps({ testID: "memory-load-error" })).not.toHaveLength(0);
    expect(tree.root.findAllByProps({ testID: "memory-empty" })).toHaveLength(0);
    expect(allText(tree)).toContain("db locked");

    mockMemories = [memory({ content: "recovered memory" })];
    await press(tree.root.findAllByProps({ testID: "memory-retry" })[0]);
    expect(tree.root.findAllByProps({ testID: "memory-load-error" })).toHaveLength(0);
    expect(allText(tree)).toContain("recovered memory");
  });
});
