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
import { Text, View, StyleSheet } from "react-native";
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

/** A QAIRT run: no prefill wall time, no KV reuse — those rows must not appear. */
const npuRun: RunRecord = {
  purpose: "foreground",
  at: 1_700_000_500_000,
  backend: "qualcomm_npu",
  backendLabel: "Qualcomm GenieX / QAIRT",
  computeLabel: "NPU",
  modelName: "Gemma 4 E4B",
  artifactLabel: "w4a16 context bundle",
  ttftMs: 180,
  generatedTokens: 18,
  decodeTokensPerSecond: 13.9,
  totalMs: 3800,
};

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

/** Whether the expanded detail block is on screen. */
function isExpanded(tree: ReactTestRenderer): boolean {
  return flatText(tree).includes("Stop reason");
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
  it("renders one concise line and nothing else", () => {
    const tree = renderLine("compact");
    const texts = flatText(tree);

    expect(texts).toContain("Qwen3 4B · CPU · 49.4s · 25 tok · 9.2 tok/s");
    // Collapsed: none of the detail labels are on screen.
    expect(texts).not.toContain("Prompt tokens");
    expect(texts).not.toContain("Stop reason");
  });

  it("renders the NPU shape the same way, with that lane's own numbers", () => {
    const tree = renderLine("compact", npuRun);
    expect(flatText(tree)).toContain(
      "Gemma 4 E4B · NPU · 3.8s · 18 tok · 13.9 tok/s",
    );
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
    // Still shows the summary line above the detail.
    expect(texts).toContain("Qwen3 4B · CPU · 49.4s · 25 tok · 9.2 tok/s");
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

// A real display name can be long — "Qwen3 4B Instruct 2507 (NPU)" is one —
// and on a narrow phone it pushed "13.9 tok/s" off the end of the row. The
// model name is the only unbounded part of the line, so it is the only part
// allowed to shrink, and it shrinks visually rather than by inventing a
// shortened identity for the model.
describe("the compact line survives a long model name", () => {
  const longNames = ["Qwen3 4B Instruct 2507 (NPU)", "Gemma 4 E4B it (NPU)"];

  /** The two Texts of the summary row, by their distinguishing props. */
  function summaryTexts(tree: ReactTestRenderer) {
    const texts = tree.root.findAllByType(Text);
    return {
      name: texts.find((t) => t.props.ellipsizeMode === "tail"),
      metrics: texts.find(
        (t) =>
          t.props.numberOfLines === 1 &&
          typeof t.props.children === "string" &&
          t.props.children.includes("tok/s"),
      ),
    };
  }

  it.each(longNames)("renders %s on one line with a tail ellipsis", (modelName) => {
    const tree = renderLine("compact", { ...npuRun, modelName });
    const { name } = summaryTexts(tree);

    expect(name).toBeDefined();
    expect(name!.props.children).toBe(modelName);
    expect(name!.props.numberOfLines).toBe(1);
    expect(name!.props.ellipsizeMode).toBe("tail");
    // Shrinks before anything else does, and is allowed to go below its
    // intrinsic width — without minWidth:0 Android keeps the full name and
    // pushes the metrics past the edge instead.
    const style = StyleSheet.flatten(name!.props.style);
    expect(style.flexShrink).toBe(1);
    expect(style.minWidth).toBe(0);
  });

  it.each(longNames)("keeps the metrics unshrunk and whole beside %s", (modelName) => {
    const tree = renderLine("compact", { ...npuRun, modelName });
    const { metrics } = summaryTexts(tree);

    expect(metrics).toBeDefined();
    // Every measurement still present and readable — this is the half the
    // long name must not be able to push off-screen.
    expect(metrics!.props.children).toBe("NPU · 3.8s · 18 tok · 13.9 tok/s");
    expect(metrics!.props.numberOfLines).toBe(1);
    expect(StyleSheet.flatten(metrics!.props.style).flexShrink).toBe(0);
  });

  it("lays the summary out as a single row, so nothing wraps into a header", () => {
    const tree = renderLine("compact", { ...npuRun, modelName: longNames[0] });
    // The row containing the caret; its direction is what stops the wrap.
    const row = tree.root
      .findAllByType(View)
      .find((v) => StyleSheet.flatten(v.props.style)?.flexDirection === "row");
    expect(row).toBeDefined();
    expect(StyleSheet.flatten(row!.props.style).alignItems).toBe("center");
  });

  it("shows the full, untruncated name in the expanded rows", () => {
    // The ellipsis is a rendering, not a new identity: nothing abbreviates the
    // model, and the whole name is one tap away.
    const tree = renderLine("detailed", { ...npuRun, modelName: longNames[0] });
    expect(textsIn(tree.root)).toContain(longNames[0]);
  });

  it("renders cleanly when the record has a name but no measurements at all", () => {
    const tree = renderLine("compact", {
      purpose: "foreground",
      at: 1,
      backend: "llama_cpp",
      backendLabel: "llama.cpp",
      computeLabel: "CPU",
      modelName: "Qwen3 4B Instruct 2507 (NPU)",
      artifactLabel: "GGUF",
    });
    const texts = flatText(tree);

    expect(texts).toContain("Qwen3 4B Instruct 2507 (NPU)");
    expect(texts).toContain("CPU");
    expect(texts).not.toContain("tok/s");
    // No orphaned separator where a missing half used to be.
    expect(texts).not.toContain("··");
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
