// The Generation metadata card's layout, and the setting it writes.
//
// The card first copied the side-by-side `toggleRow` shape the other settings
// use: explanation on the left with `flex: 1`, controls on the right. That is
// right for "Maximum retries", whose hint is one line and whose chips are
// short. It was wrong here — three chips plus a four-line explanation left the
// text in a column a few words wide on a narrow Android screen, which is what
// physical testing found.
//
// So the claims below are structural rather than cosmetic: the explanation must
// not share a row with the controls, and the controls must sit under it at full
// card width. A snapshot would lock the styling too; these lock the thing that
// was actually broken.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { StyleSheet, Text, TouchableOpacity } from "react-native";
import SettingsScreen from "../../components/settings/SettingsScreen";
jest.mock("../../lib/orchestrator/background-work", () => ({
  backgroundMemoriesOn: jest.fn(async () => true),
  setBackgroundMemories: jest.fn(async () => {}),
}));
jest.mock("../../lib/models/model-registry", () => ({ getActiveModel: jest.fn(async () => null) }));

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
jest.mock("../../lib/store/model-store", () => ({
  useModelStore: (selector: (s: unknown) => unknown) =>
    selector({ reloadActive: jest.fn(async () => {}) }),
}));

// The store state the screen reads. `metadataVisibility` is driven from here so
// a test can render the screen as it looks under each setting.
// Both names start with `mock` on purpose: jest hoists module factories above
// the file, and only `mock`-prefixed bindings may be referenced from one.
let mockVisibility: "off" | "compact" | "detailed" = "compact";
const mockSetVisibility = jest.fn(async (v: typeof mockVisibility) => {
  mockVisibility = v;
});
jest.mock("../../lib/store/chat-store", () => ({
  useChatStore: (selector: (s: unknown) => unknown) =>
    selector({
      language: "en",
      modelLoaded: false,
      modelPath: null,
      setLanguage: jest.fn(),
      metadataVisibility: mockVisibility,
      setMetadataVisibility: mockSetVisibility,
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

const TITLE = "Show under replies";

function childText(node: ReactTestInstance): string {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return collect(node.props.children as unknown).join("");
}

async function render(): Promise<ReactTestRenderer> {
  let tree!: ReactTestRenderer;
  await act(async () => {
    tree = renderer.create(<SettingsScreen />);
  });
  return tree;
}

/** The Text nodes of the metadata card: its title and its explanation. */
function cardTexts(tree: ReactTestRenderer) {
  const title = tree.root
    .findAllByType(Text)
    .find((t) => childText(t) === TITLE);
  const hint = tree.root
    .findAllByType(Text)
    .find((t) => childText(t).startsWith("Which model and runtime produced"));
  return { title, hint };
}

/**
 * The Off / Compact / Detailed chips, found by their LABELS.
 *
 * Located through the label Text and then walked up to the pressable, because
 * a TouchableOpacity's children are elements rather than strings — and because
 * finding them by what the user reads is what makes this survive a restyle.
 */
function chips(tree: ReactTestRenderer): ReactTestInstance[] {
  const labels = ["Off", "Compact", "Detailed"];
  return tree.root
    .findAllByType(Text)
    .filter((t) => labels.includes(childText(t)))
    .map((label) => {
      let node: ReactTestInstance | null = label.parent;
      while (node && node.type !== TouchableOpacity) node = node.parent;
      return node!;
    })
    .filter(Boolean);
}

/** The label a chip shows. */
function chipLabel(chip: ReactTestInstance): string {
  return childText(chip.findByType(Text));
}

const flat = (node: ReactTestInstance) =>
  (StyleSheet.flatten(node.props.style) ?? {}) as Record<string, unknown>;

/**
 * The card itself: the container the explanation sits directly in.
 *
 * Derived from the hint rather than found by style, so the test says "whatever
 * box the explanation is in" and the assertions are then about what else is in
 * that box — which is exactly the property that was wrong.
 */
function cardOf(tree: ReactTestRenderer): ReactTestInstance {
  return cardTexts(tree).hint!.parent!;
}

/** The chain from `node` up to the root, nearest first. */
function ancestors(node: ReactTestInstance): ReactTestInstance[] {
  const chain: ReactTestInstance[] = [];
  let current: ReactTestInstance | null = node.parent;
  while (current) {
    chain.push(current);
    current = current.parent;
  }
  return chain;
}

/** The nearest box that contains both nodes. */
function commonAncestor(
  a: ReactTestInstance,
  b: ReactTestInstance,
): ReactTestInstance {
  const bChain = new Set(ancestors(b));
  return ancestors(a).find((node) => bChain.has(node))!;
}

/**
 * The direct child of the card that contains `node`.
 *
 * Walks up rather than assuming a depth: RN inserts its own wrappers between a
 * TouchableOpacity and the view that lays it out, and how many is not something
 * this test should have an opinion about.
 */
function cardChildContaining(
  card: ReactTestInstance,
  node: ReactTestInstance,
): ReactTestInstance | null {
  let current: ReactTestInstance | null = node;
  while (current && current.parent !== card) current = current.parent;
  return current;
}

beforeEach(() => {
  mockVisibility = "compact";
  jest.clearAllMocks();
  for (const key of Object.keys(configStore)) delete configStore[key];
});

describe("the card is laid out vertically", () => {
  it("renders the title, the explanation and all three controls", async () => {
    const tree = await render();
    const { title, hint } = cardTexts(tree);

    expect(title).toBeDefined();
    expect(hint).toBeDefined();
    expect(chips(tree).map(chipLabel)).toEqual(["Off", "Compact", "Detailed"]);
  });

  it("puts the explanation and the controls in the SAME container, stacked", async () => {
    // The fix, stated structurally: title, hint and the chip row are siblings
    // in the card, rather than the hint being nested in a flex column beside
    // the chips. Siblings in a non-row container stack at full width.
    const tree = await render();
    const { title } = cardTexts(tree);
    const card = cardOf(tree);

    expect(title!.parent === card).toBe(true);
    // The card is a plain block: no flexDirection means column, means stacked.
    expect(flat(card).flexDirection).toBeUndefined();
    // And the controls are in that same box, not off to one side of the text.
    expect(cardChildContaining(card, chips(tree)[0])).not.toBeNull();
  });

  it("does not put the explanation inside a horizontal row", async () => {
    // The actual defect: a `flexDirection: "row"` ancestor with the chips on
    // the other side of it is what squeezed the text into a narrow column.
    const tree = await render();
    const { hint } = cardTexts(tree);

    // The precise statement of the defect: the nearest box holding BOTH the
    // explanation and the controls used to be a `flexDirection: "row"`, with
    // the text in a `flex: 1` column on one side of it. Whatever that box is
    // now, it must stack.
    const shared = commonAncestor(hint!, chips(tree)[0]);
    expect(flat(shared).flexDirection).not.toBe("row");

    // And nothing between the explanation and that box constrains its width.
    for (const node of ancestors(hint!)) {
      if (node === shared) break;
      expect(flat(node).flex).toBeUndefined();
      expect(flat(node).width).toBeUndefined();
    }
  });

  it("orders the card title, then the explanation, then the controls", async () => {
    const tree = await render();
    const { title, hint } = cardTexts(tree);
    const card = cardOf(tree);
    const order = card.children.filter(
      (c): c is ReactTestInstance => typeof c !== "string",
    );

    const titleAt = order.indexOf(title!);
    const hintAt = order.indexOf(hint!);
    const chipsAt = order.indexOf(cardChildContaining(card, chips(tree)[0])!);

    expect(titleAt).toBeGreaterThanOrEqual(0);
    expect(hintAt).toBeGreaterThan(titleAt);
    expect(chipsAt).toBeGreaterThan(hintAt);
  });

  it("lets the chips wrap rather than shrink on a narrow screen", async () => {
    const tree = await render();
    const chipRow = flat(
      cardChildContaining(cardOf(tree), chips(tree)[0])!,
    );

    expect(chipRow.flexDirection).toBe("row");
    expect(chipRow.flexWrap).toBe("wrap");
    // Left-aligned: they start a line of their own now instead of being pushed
    // to the far edge of a row shared with the text.
    expect(chipRow.justifyContent).toBe("flex-start");
  });
});

describe("the control itself", () => {
  it("marks the current choice as selected, and only that one", async () => {
    mockVisibility = "detailed";
    const tree = await render();

    const selected = chips(tree).filter(
      (c) => c.props.accessibilityState?.selected,
    );
    expect(selected.map(chipLabel)).toEqual(["Detailed"]);
  });

  it("writes the chosen value through the store", async () => {
    const tree = await render();
    const off = chips(tree).find((c) => chipLabel(c) === "Off")!;

    await act(async () => {
      off.props.onPress();
    });

    expect(mockSetVisibility).toHaveBeenCalledWith("off");
  });
});
