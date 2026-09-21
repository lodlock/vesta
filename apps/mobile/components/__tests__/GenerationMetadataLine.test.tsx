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
import { Text } from "react-native";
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

function renderLine(
  visibility: "off" | "compact" | "detailed",
  run: RunRecord = cpuRun,
) {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(
      <GenerationMetadataLine metadata={meta(run)} visibility={visibility} />,
    );
  });
  return tree;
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
    const texts = textsIn(tree.root).join(" ");
    expect(texts).toContain("Providence.");
    expect(texts).not.toContain("Qwen3 4B");
    expect(texts).not.toContain("tok/s");
  });
});

describe("Compact", () => {
  it("renders one concise line and nothing else", () => {
    const tree = renderLine("compact");
    const texts = textsIn(tree.root).join("");

    expect(texts).toContain("Qwen3 4B · CPU · 49.4s · 25 tok · 9.2 tok/s");
    // Collapsed: none of the detail labels are on screen.
    expect(texts).not.toContain("Prompt tokens");
    expect(texts).not.toContain("Stop reason");
  });

  it("renders the NPU shape the same way, with that lane's own numbers", () => {
    const tree = renderLine("compact", npuRun);
    expect(textsIn(tree.root).join("")).toContain(
      "Gemma 4 E4B · NPU · 3.8s · 18 tok · 13.9 tok/s",
    );
  });

  it("expands on tap and collapses again", () => {
    const tree = renderLine("compact");
    const toggle = tree.root.findByProps({ accessibilityRole: "button" });

    expect(textsIn(tree.root).join("")).not.toContain("Stop reason");

    act(() => {
      toggle.props.onPress();
    });
    expect(textsIn(tree.root).join("")).toContain("Stop reason");
    expect(textsIn(tree.root).join("")).toContain("Prompt tokens");

    act(() => {
      tree.root.findByProps({ accessibilityRole: "button" }).props.onPress();
    });
    expect(textsIn(tree.root).join("")).not.toContain("Stop reason");
  });
});

describe("Detailed", () => {
  it("opens already expanded", () => {
    const tree = renderLine("detailed");
    const texts = textsIn(tree.root).join("");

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
    const texts = textsIn(tree.root).join("");

    expect(texts).toContain("TTFT");
    expect(texts).not.toContain("Prefill time");
    expect(texts).not.toContain("KV cache reuse");
    expect(texts).not.toContain("not reported");
    expect(texts).not.toContain("0 tok/s");
  });

  it("can still be collapsed for one noisy message", () => {
    const tree = renderLine("detailed");
    act(() => {
      tree.root.findByProps({ accessibilityRole: "button" }).props.onPress();
    });
    expect(textsIn(tree.root).join("")).not.toContain("Stop reason");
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
      const texts = textsIn(tree.root).join(" ");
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
    const texts = textsIn(tree.root).join(" ");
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
