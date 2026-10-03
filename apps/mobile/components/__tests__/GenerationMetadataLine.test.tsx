// How the provenance line behaves in the three visibility modes, and on whose
// messages it appears at all.
//
// Two rules the UI has to honour beyond "render the values":
//
//   • **User messages never show it.** A user message has no generation behind
//     it. A timestamp on one is a different feature and is not in scope.
//   • **An absent metric is not a row.** The bubble must never show "0 tok/s"
//     or "—" where a measurement would go, because in a metrics line both read
//     as evidence. `off` is total: no line, no expander, nothing.

import React from "react";
import renderer, {
  act,
  type ReactTestInstance,
  type ReactTestRenderer,
} from "react-test-renderer";
import { Text, StyleSheet } from "react-native";
import { ChatBubble } from "../ChatBubble";
import { GenerationMetadataLine } from "../GenerationMetadataLine";
import { generationMetadataFromRun } from "../../lib/llm/generation-metadata";
import type { RunRecord } from "../../lib/llm/run-record";
import type { Message } from "../../lib/orchestrator/types";

const cpuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  modelName: "Qwen3 4B",
  artifactLabel: "GGUF Q4_K_M",
  promptTokens: 1629,
  prefillMs: 3870,
  generatedTokens: 25,
  decodeTokensPerSecond: 9.2,
  totalMs: 49_400,
  stopReason: "eos",
};

/**
 * A QAIRT run, with the VERBOSE compute label the backend really writes.
 *
 * This is the fixture the overflow bug hid behind: the earlier tests used a
 * tidy "NPU" here, so they never saw the 17-character string the device
 * actually renders. It stays verbose now, and the compact assertions are what
 * prove the summary shortens it.
 */
const npuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_500_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "Hexagon HTP / NPU",
  modelName: "Gemma 4 E4B",
  artifactLabel: "w4a16 context bundle",
  soc: "SM8850",
  runtimeVersion: "0.4.0",
  ttftMs: 180,
  generatedTokens: 18,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
};

/** The three real device configurations from the bug report. */
const PHONE_CASES = [
  {
    name: "Qwen3 4B Instruct (2507) on CPU",
    run: { ...cpuRun, modelName: "Qwen3 4B Instruct (2507)", totalMs: 36_400, generatedTokens: 24, decodeTokensPerSecond: 10.7 },
    expectMetrics: "CPU · 36.4s · 24 tok · 10.7 tok/s",
  },
  {
    name: "Gemma 4 E4B it (NPU)",
    run: { ...npuRun, modelName: "Gemma 4 E4B it (NPU)", totalMs: 3780, generatedTokens: 59, decodeTokensPerSecond: 21.9 },
    expectMetrics: "NPU · 3.78s · 59 tok · 21.9 tok/s",
  },
  {
    name: "Qwen3 4B Instruct 2507 (NPU)",
    run: { ...npuRun, modelName: "Qwen3 4B Instruct 2507 (NPU)", totalMs: 3780, generatedTokens: 59, decodeTokensPerSecond: 21.9 },
    expectMetrics: "NPU · 3.78s · 59 tok · 21.9 tok/s",
  },
] as const;

const meta = (run: RunRecord) => generationMetadataFromRun(run);

/** Every literal string rendered under `node`, in order. */
function textsIn(node: ReactTestInstance): string[] {
  const collect = (children: unknown): string[] => {
    if (typeof children === "string") return [children];
    if (Array.isArray(children)) return children.flatMap(collect);
    return [];
  };
  return node
    .findAllByType(Text)
    .flatMap((t) => collect(t.props.children as unknown));
}

type Visibility = "off" | "compact" | "detailed";

function renderLine(visibility: Visibility, run: RunRecord = cpuRun) {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <GenerationMetadataLine metadata={meta(run)} visibility={visibility} />,
    );
  });
  return tree;
}

/**
 * Change the setting on an ALREADY RENDERED row.
 *
 * The distinction this whole file turns on: re-rendering the same component
 * with a new prop is what the app does when the setting changes, and it is not
 * the same as mounting a fresh one. The original bug was invisible to any test
 * that only ever mounted.
 */
function setVisibility(
  tree: ReactTestRenderer,
  visibility: Visibility,
  run: RunRecord = cpuRun,
) {
  act(() => {
    tree.update(
      <GenerationMetadataLine metadata={meta(run)} visibility={visibility} />,
    );
  });
}

/**
 * Everything on screen, as one readable string.
 *
 * The summary is deliberately several Text nodes — caret, model name,
 * separator, metrics — so that the name alone can shrink and ellipsize. Joining
 * with a space and collapsing the runs reassembles what a reader actually sees,
 * which is what these assertions are about.
 */
function flatText(tree: ReactTestRenderer): string {
  return textsIn(tree.root).join(" ").replace(/\s+/g, " ").trim();
}

/**
 * Whether the expanded detail block is on screen.
 *
 * Keyed on "Backend", which every record has — a stop reason is optional, and
 * using it silently made this answer "no" for a run whose runtime did not
 * report one.
 */
function isExpanded(tree: ReactTestRenderer): boolean {
  return flatText(tree).includes("Backend");
}

function tapToggle(tree: ReactTestRenderer) {
  act(() => {
    tree.root.findByProps({ accessibilityRole: "button" }).props.onPress();
  });
}

const assistantMessage = (over: Partial<Message> = {}): Message => ({
  id: "a1",
  conversationId: "c1",
  role: "assistant",
  content: "Providence.",
  createdAt: 1,
  generation: meta(cpuRun),
  ...over,
});

describe("Off", () => {
  it("renders nothing at all — no line, no expander", () => {
    const tree = renderLine("off");
    expect(tree.toJSON()).toBeNull();
  });

  it("hides it on the bubble too, even though the message carries metadata", () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <ChatBubble message={assistantMessage()} metadataVisibility="off" />,
      );
    });
    const texts = flatText(tree);
    expect(texts).toContain("Providence.");
    expect(texts).not.toContain("Qwen3 4B");
    expect(texts).not.toContain("tok/s");
  });
});

describe("Compact", () => {
  it("renders the two summary lines and nothing else", () => {
    const tree = renderLine("compact");
    const texts = flatText(tree);

    expect(texts).toContain("Qwen3 4B");
    expect(texts).toContain("CPU · 49.4s · 25 tok · 9.2 tok/s");
    // Collapsed: none of the detail labels are on screen.
    expect(texts).not.toContain("Prompt tokens");
    expect(texts).not.toContain("Stop reason");
  });

  it("renders the NPU shape the same way, with that lane's own numbers", () => {
    const tree = renderLine("compact", npuRun);
    const texts = flatText(tree);

    expect(texts).toContain("Gemma 4 E4B");
    expect(texts).toContain("NPU · 3.8s · 18 tok · 13.9 tok/s");
  });

  it("expands on tap and collapses again", () => {
    const tree = renderLine("compact");
    expect(isExpanded(tree)).toBe(false);

    tapToggle(tree);
    expect(isExpanded(tree)).toBe(true);
    expect(flatText(tree)).toContain("Prompt tokens");

    tapToggle(tree);
    expect(isExpanded(tree)).toBe(false);
  });
});

describe("Detailed", () => {
  it("opens already expanded", () => {
    const tree = renderLine("detailed");
    const texts = flatText(tree);

    expect(texts).toContain("Backend");
    expect(texts).toContain("llama.cpp");
    expect(texts).toContain("Prompt tokens");
    expect(texts).toContain("1629");
    expect(texts).toContain("Stop reason");
    expect(texts).toContain("eos");
    // Still shows the two summary lines above the detail.
    expect(texts).toContain("Qwen3 4B");
    expect(texts).toContain("CPU · 49.4s · 25 tok · 9.2 tok/s");
  });

  it("shows no row for a metric this runtime does not report", () => {
    const tree = renderLine("detailed", npuRun);
    const texts = flatText(tree);

    expect(texts).toContain("TTFT");
    expect(texts).not.toContain("Prefill time");
    expect(texts).not.toContain("KV cache reuse");
    expect(texts).not.toContain("not reported");
    expect(texts).not.toContain("0 tok/s");
  });

  it("can still be collapsed for one noisy message", () => {
    const tree = renderLine("detailed");
    tapToggle(tree);
    expect(isExpanded(tree)).toBe(false);
  });
});

// The bug physical testing found: Detailed expanded every row, and switching
// to Compact left them all expanded. The cause was that the mode was read once,
// at mount, into the same boolean the tap toggles — so a forced expansion
// became per-message state nobody chose, and no later prop could undo it.
//
// Every test here changes the setting on an ALREADY RENDERED row, because that
// is the thing that was broken; mounting fresh in each mode always worked.
describe("changing the setting re-applies to rows already on screen", () => {
  it("Detailed -> Compact collapses rows that the mode had expanded", () => {
    const tree = renderLine("detailed");
    expect(isExpanded(tree)).toBe(true);

    setVisibility(tree, "compact");

    expect(isExpanded(tree)).toBe(false);
    // The summary is still there — collapsed, not hidden.
    expect(flatText(tree)).toContain("Qwen3 4B");
  });

  it("Compact -> Detailed expands rows that were collapsed", () => {
    const tree = renderLine("compact");
    expect(isExpanded(tree)).toBe(false);

    setVisibility(tree, "detailed");

    expect(isExpanded(tree)).toBe(true);
    expect(flatText(tree)).toContain("Prompt tokens");
  });

  it("Off -> Compact comes back collapsed", () => {
    // Starting from Detailed so there is a forced expansion to forget, then
    // through Off (where nothing renders) and back.
    const tree = renderLine("detailed");
    expect(isExpanded(tree)).toBe(true);

    setVisibility(tree, "off");
    expect(tree.toJSON()).toBeNull();

    setVisibility(tree, "compact");
    expect(isExpanded(tree)).toBe(false);
  });

  it("a Detailed-forced expansion does not survive as per-message state", () => {
    // Never tapped: the row was open only because the mode said so. Compact
    // must therefore close it, and going back to Compact a second time must
    // not resurrect an expansion the user never asked for.
    const tree = renderLine("detailed");
    setVisibility(tree, "compact");
    expect(isExpanded(tree)).toBe(false);

    setVisibility(tree, "detailed");
    setVisibility(tree, "compact");
    expect(isExpanded(tree)).toBe(false);
  });

  it("a manual expansion in Compact still works, and is still per-message", () => {
    const tree = renderLine("compact");
    tapToggle(tree);
    expect(isExpanded(tree)).toBe(true);

    // A re-render that does NOT change the mode leaves the user's choice alone.
    setVisibility(tree, "compact");
    expect(isExpanded(tree)).toBe(true);
  });

  it("a manual collapse in Detailed is forgotten once the mode changes", () => {
    // The symmetric case. The user closed one noisy row under Detailed; that
    // is an answer to Detailed, not a standing instruction, so the next mode
    // change starts from what the new mode says.
    const tree = renderLine("detailed");
    tapToggle(tree);
    expect(isExpanded(tree)).toBe(false);

    setVisibility(tree, "compact");
    setVisibility(tree, "detailed");
    expect(isExpanded(tree)).toBe(true);
  });

  it("mode changes reach the row through the bubble too", () => {
    // The real path: the setting lives in the store and arrives as a ChatBubble
    // prop. Asserted here because ChatBubble is memoized, and a prop that never
    // reaches the child is a second way to reproduce the same symptom.
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <ChatBubble message={assistantMessage()} metadataVisibility="detailed" />,
      );
    });
    expect(isExpanded(tree)).toBe(true);

    act(() => {
      tree.update(
        <ChatBubble message={assistantMessage()} metadataVisibility="compact" />,
      );
    });
    expect(isExpanded(tree)).toBe(false);
  });
});

// The compact line, after the device showed the first attempt was wrong.
//
// That version put the model name and the metrics in one row and let the name
// shrink, on the theory that the metrics were bounded. They are not: on a
// narrow phone "Hexagon HTP / NPU · 3.78s · 59 tok · 21.9 tok/s" is wider than
// the bubble on its own, so the name was squeezed to a bare "…" AND the numbers
// still ran past the right edge. Sacrificing one half cannot rescue a row the
// other half already overflows.
//
// So the summary is two lines — name, then metrics — each with the full width
// inside the caret column, and the COMPUTE LABEL is what shrinks: from prose to
// a processor name. That removes width rather than redistributing it, and the
// verbose backend/runtime strings stay in the expanded view where they fit.
describe("the compact summary is two lines that fit the bubble", () => {
  /** The Texts of the summary block, in render order, excluding the caret. */
  function summaryLines(tree: ReactTestRenderer) {
    const column = tree.root.findByProps({ testID: "metadata-summary-lines" });
    return column.findAllByType(Text);
  }

  function lineTexts(tree: ReactTestRenderer): string[] {
    return summaryLines(tree).map((t) => t.props.children as string);
  }

  it.each(PHONE_CASES.map((c) => [c.name, c] as const))(
    "%s renders the model on line 1 and concise metrics on line 2",
    (_name, testCase) => {
      const tree = renderLine("compact", testCase.run);

      expect(lineTexts(tree)).toEqual([
        testCase.run.modelName,
        testCase.expectMetrics,
      ]);
    },
  );

  it.each(PHONE_CASES.map((c) => [c.name, c] as const))(
    "%s keeps the model name fully present, never reduced to an ellipsis",
    (_name, testCase) => {
      // The reported symptom: "▸ … · CPU · 36.4s · 24 tok · 10.7 tok/s". The
      // name has its own line now, so nothing competes with it for width.
      const tree = renderLine("compact", testCase.run);
      const [name] = summaryLines(tree);

      expect(name.props.children).toBe(testCase.run.modelName);
      expect(name.props.children).not.toBe("…");
      // No flex property at all: it is a block on its own line, so there is
      // nothing for a sibling to take space from.
      const style = StyleSheet.flatten(name.props.style);
      expect(style.flexShrink).toBeUndefined();
      expect(style.flexBasis).toBeUndefined();
    },
  );

  it("uses the short processor label, not the verbose one the record stores", () => {
    const tree = renderLine("compact", PHONE_CASES[1].run);
    const rendered = flatText(tree);

    expect(rendered).toContain("NPU · 3.78s · 59 tok · 21.9 tok/s");
    // The strings that did not fit.
    expect(rendered).not.toContain("Hexagon HTP / NPU");
    expect(rendered).not.toContain("Qualcomm GenieX / QAIRT");
  });

  it("gives every summary Text a one-line tail ellipsis, so neither can overflow", () => {
    // The hard guarantee, independent of any width estimate: a Text that is
    // `numberOfLines={1}` with `ellipsizeMode="tail"` is measured against the
    // space it has and truncated inside it. Nothing it is handed can push past
    // the edge.
    const tree = renderLine("compact", PHONE_CASES[2].run);
    for (const line of summaryLines(tree)) {
      expect(line.props.numberOfLines).toBe(1);
      expect(line.props.ellipsizeMode).toBe("tail");
    }
  });

  it("bounds the summary column to the width it is given", () => {
    // `flex: 1` with `minWidth: 0` is what makes the ellipsis fire instead of
    // the column growing: without minWidth:0 a child Text's intrinsic width
    // wins on Android and the block renders outside the bubble, which is the
    // second half of what the device showed.
    const tree = renderLine("compact", PHONE_CASES[2].run);
    const column = StyleSheet.flatten(
      tree.root.findByProps({ testID: "metadata-summary-lines" }).props.style,
    );

    expect(column.flex).toBe(1);
    expect(column.minWidth).toBe(0);
  });

  it("keeps the caret out of the shrinking, beside the first line", () => {
    const tree = renderLine("compact", PHONE_CASES[2].run);
    const row = tree.root.findByProps({ testID: "metadata-summary-row" });
    const rowStyle = StyleSheet.flatten(row.props.style);

    expect(rowStyle.flexDirection).toBe("row");
    // Top-aligned, so the caret sits by the model name rather than floating
    // in the middle of a two-line block.
    expect(rowStyle.alignItems).toBe("flex-start");

    const caret = row.findAllByType(Text)[0];
    expect(["▸", "▾"]).toContain(caret.props.children);
    expect(StyleSheet.flatten(caret.props.style).flexShrink).toBe(0);
  });

  it("still toggles on tap, with the caret tracking the state", () => {
    const tree = renderLine("compact", PHONE_CASES[2].run);
    const caretNow = () =>
      tree.root.findByProps({ testID: "metadata-summary-row" }).findAllByType(Text)[0]
        .props.children;

    expect(caretNow()).toBe("▸");
    tapToggle(tree);
    expect(isExpanded(tree)).toBe(true);
    expect(caretNow()).toBe("▾");
  });

  it("keeps the summary small and muted, not a heading", () => {
    const tree = renderLine("compact", PHONE_CASES[0].run);
    for (const line of summaryLines(tree)) {
      const style = StyleSheet.flatten(line.props.style);
      expect(style.fontSize).toBeLessThanOrEqual(12);
      expect(style.fontWeight).toBeUndefined();
    }
  });

  it("renders only the model line when a run reported no measurements", () => {
    const tree = renderLine("compact", {
      purpose: "foreground",
      at: 1,
      backend: "llama_cpp",
      backendLabel: "llama.cpp",
      computeLabel: "CPU",
      modelName: "Qwen3 4B Instruct 2507 (NPU)",
      artifactLabel: "GGUF",
    });

    // The compute label is always known, so the metrics line is "CPU" alone —
    // and there is no orphaned separator anywhere.
    expect(lineTexts(tree)).toEqual(["Qwen3 4B Instruct 2507 (NPU)", "CPU"]);
    expect(flatText(tree)).not.toContain("··");
  });
});

// The expanded view is where the verbose strings belong, and it keeps them.
describe("expanding still shows the full backend and compute detail", () => {
  it("gives a long historical model name the full width with unlimited wrapping and selection", () => {
    const name = "Qwen3-4B-Instruct-2507 For Galaxy — SM8850-AD (NPU, chipset override)";
    const tree = renderLine("compact", { ...npuRun, modelName: name });
    tapToggle(tree);
    const label = tree.root.findAllByType(Text).find((node) => node.props.children === "Model")!;
    const row = label.parent!;
    const value = row.findAllByType(Text).find((node) => node.props.children === name)!;
    expect(value.props.numberOfLines).toBeUndefined();
    expect(value.props.adjustsFontSizeToFit).toBeUndefined();
    expect(value.props.selectable).toBe(true);
    expect(StyleSheet.flatten(row.props.style).flexDirection).toBe("column");
    expect(StyleSheet.flatten(row.props.style).alignItems).toBe("stretch");
    expect(StyleSheet.flatten(value.props.style).textAlign).toBe("left");
  });

  it.each(PHONE_CASES.map((c) => [c.name, c] as const))(
    "%s shows its full labels once expanded",
    (_name, testCase) => {
      const tree = renderLine("detailed", testCase.run);
      const texts = flatText(tree);

      expect(texts).toContain(testCase.run.backendLabel);
      expect(texts).toContain(testCase.run.computeLabel);
      // And the model name in full, untruncated — the compact ellipsis is a
      // rendering, not a new identity for the model.
      expect(textsIn(tree.root)).toContain(testCase.run.modelName);
    },
  );

  it("still names the SoC, runtime and artifact for a QAIRT turn", () => {
    const tree = renderLine("detailed", PHONE_CASES[1].run);
    const texts = flatText(tree);

    expect(texts).toContain("Hexagon HTP / NPU");
    expect(texts).toContain("Qualcomm GenieX / QAIRT");
    expect(texts).toContain("SM8850");
    expect(texts).toContain("0.4.0");
    expect(texts).toContain("w4a16 context bundle");
  });
});

describe("which messages get a line", () => {
  it("a user message never does, whatever the setting", () => {
    for (const visibility of ["compact", "detailed"] as const) {
      let tree!: ReactTestRenderer;
      act(() => {
        tree = renderer.create(
          <ChatBubble
            // A user message with metadata on it would be a bug upstream; the
            // bubble refuses to render it either way.
            message={assistantMessage({ role: "user", content: "hello" })}
            metadataVisibility={visibility}
          />,
        );
      });
      const texts = flatText(tree);
      expect(texts).toContain("hello");
      expect(texts).not.toContain("Qwen3 4B");
    }
  });

  it("an assistant message with no metadata renders exactly as it always did", () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(
        <ChatBubble
          message={assistantMessage({ generation: undefined })}
          metadataVisibility="detailed"
        />,
      );
    });
    const texts = flatText(tree);
    expect(texts).toContain("Providence.");
    expect(texts).not.toContain("·");
    expect(texts).not.toContain("Backend");
  });

  it("defaults to hidden when a caller does not pass a visibility", () => {
    let tree!: ReactTestRenderer;
    act(() => {
      tree = renderer.create(<ChatBubble message={assistantMessage()} />);
    });
    expect(textsIn(tree.root).join(" ")).not.toContain("Qwen3 4B");
  });
});
