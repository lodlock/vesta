// The in-chat debug line for every producer, through the one shared component.
//
//   • a deterministic or router message — no generation — shows its producer record alone;
//   • a local or remote model message renders EXACTLY as before when its producer adds nothing
//     (no router consulted, no action), so those debug views are unchanged;
//   • a model message whose turn consulted the router gains the router rows, expanded only.

import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { ChatBubble } from "../ChatBubble";
import { GenerationMetadataLine } from "../GenerationMetadataLine";
import { generationMetadataFromRemote, generationMetadataFromRun } from "../../lib/llm/generation-metadata";
import type { MessageProducer } from "../../lib/orchestrator/message-producer";
import type { Message } from "../../lib/orchestrator/types";

function flat(tree: ReactTestRenderer): string {
  const collect = (c: unknown): string[] =>
    typeof c === "string" ? [c] : Array.isArray(c) ? c.flatMap(collect) : [];
  return tree.root
    .findAllByType(Text)
    .flatMap((t: ReactTestInstance) => collect(t.props.children))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
}

function render(el: React.ReactElement): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => {
    tree = renderer.create(el);
  });
  return tree;
}

const timer: MessageProducer = {
  v: 1,
  kind: "deterministic",
  layer: "scheduling",
  router: { invoked: false },
  action: { tool: "set_timer", status: "executed" },
  visible: "tool_receipt",
  startedAt: 1_000,
  finishedAt: 1_012,
};

const localRun = generationMetadataFromRun({
  purpose: "foreground",
  at: 1_700_000_000_000,
  backend: "llama_cpp",
  backendLabel: "llama.cpp",
  computeLabel: "CPU",
  modelName: "Qwen3 4B",
  artifactLabel: "GGUF Q4_K_M",
  generatedTokens: 25,
  decodeTokensPerSecond: 9.2,
  totalMs: 49_400,
});

const remoteRun = generationMetadataFromRemote({
  provider: "chatgpt_plan",
  transport: "openai_responses",
  execution: "remote",
  profileId: "p1",
  requestedModel: "gpt-test",
  responseModel: "gpt-test",
  terminal: "response.completed",
  outputTokens: 12,
  requestStartedAt: 1_000,
  firstDeltaAt: 1_300,
  terminalAt: 2_000,
});

const plainProducer = (kind: MessageProducer["kind"]): MessageProducer => ({
  v: 1,
  kind,
  router: { invoked: false },
  visible: "model_prose",
  startedAt: 0,
  finishedAt: 1,
});

describe("a deterministic timer message", () => {
  const message: Message = {
    id: "a1",
    conversationId: "c1",
    role: "assistant",
    content: "Timer set for 2 minutes.",
    toolCall: JSON.stringify({ tool: "set_timer", parameters: { minutes: 2 } }),
    toolResult: JSON.stringify({ success: true, message: "Timer set for 2 minutes." }),
    producer: timer,
    createdAt: 1,
  };

  it("compact: shows the producer line on the bubble with no generation behind it", () => {
    const text = flat(render(<ChatBubble message={message} metadataVisibility="compact" />));
    expect(text).toContain("Deterministic · scheduling parser");
    expect(text).toContain("set_timer · completed · router not invoked");
    expect(text).not.toContain("tok/s");
  });

  it("detailed: Source / Action / Router / Result rows", () => {
    const text = flat(render(<ChatBubble message={message} metadataVisibility="detailed" />));
    for (const s of ["Source Deterministic", "Action set_timer", "Router not invoked", "Result tool receipt"]) {
      expect(text).toContain(s);
    }
    // No model row is invented for a turn no model ran.
    expect(text).not.toContain("Backend");
  });

  it("off: nothing", () => {
    expect(render(<GenerationMetadataLine producer={timer} visibility="off" />).toJSON()).toBeNull();
  });
});

describe("model messages are unchanged when the producer adds nothing", () => {
  it.each([
    ["local", localRun, plainProducer("local_model")],
    ["ChatGPT plan", remoteRun, plainProducer("remote_model")],
  ] as const)("%s: identical compact and detailed output with and without the producer", (_n, meta, producer) => {
    for (const visibility of ["compact", "detailed"] as const) {
      const without = flat(render(<GenerationMetadataLine metadata={meta} visibility={visibility} />));
      const withP = flat(render(<GenerationMetadataLine metadata={meta} producer={producer} visibility={visibility} />));
      expect(withP).toBe(without);
    }
  });
});

it("a model answer whose turn consulted the router gains the router rows when expanded", () => {
  const producer: MessageProducer = {
    ...plainProducer("local_model"),
    router: {
      invoked: true,
      backend: "functiongemma",
      backendLabel: "FunctionGemma",
      outcome: "chat",
      durationMs: 95,
    },
  };
  const compact = flat(render(<GenerationMetadataLine metadata={localRun} producer={producer} visibility="compact" />));
  const plainCompact = flat(render(<GenerationMetadataLine metadata={localRun} visibility="compact" />));
  expect(compact).toBe(plainCompact);
  const detailed = flat(render(<GenerationMetadataLine metadata={localRun} producer={producer} visibility="detailed" />));
  expect(detailed).toContain("Backend llama.cpp");
  expect(detailed).toContain("Source Local model");
  expect(detailed).toContain("Router escalated to the chat model (chat)");
  expect(detailed).toContain("Router backend (selected) FunctionGemma");
});

// BUGS #118. The model ran and proposed set_alarm; LODNARB's guard refused it and wrote the
// sentence in the bubble. The model's own line and metrics stay — it did run — and a notice in
// BOTH modes says whose sentence it is, so the refusal is not read as the model's.
describe("a model proposal refused by LODNARB (BUGS #118)", () => {
  const refused: MessageProducer = {
    v: 1,
    kind: "local_model",
    router: { invoked: false },
    action: {
      tool: "set_alarm",
      status: "refused",
      refusal: { rule: "unrequested-action", basis: "unanswered-question" },
    },
    visible: "lodnarb_text",
    startedAt: 0,
    finishedAt: 1,
  };

  it("compact: keeps the model's name and metrics and adds LODNARB's authorship", () => {
    const text = flat(render(<GenerationMetadataLine metadata={localRun} producer={refused} visibility="compact" />));
    expect(text).toContain("Qwen3 4B");
    expect(text).toContain("tok/s");
    expect(text).toContain(
      "Reply written by LODNARB: the model proposed set_alarm; refused (unanswered-question), not dispatched",
    );
  });

  it("detailed: the refusal rule, basis and dispatch outcome are rows", () => {
    const text = flat(render(<GenerationMetadataLine metadata={localRun} producer={refused} visibility="detailed" />));
    for (const s of [
      "Source Local model",
      "Action set_alarm",
      "Action status refused by LODNARB",
      "Refused by LODNARB (unrequested-action)",
      "Refusal reason not recognized as a request",
      "Refusal basis reply did not answer LODNARB's pending question",
      "Dispatch not dispatched",
      "Result LODNARB's own text",
    ]) {
      expect(text).toContain(s);
    }
  });

  it("a model's own prose carries no authorship notice", () => {
    const prose: MessageProducer = { ...refused, action: undefined, visible: "model_prose" };
    const text = flat(render(<GenerationMetadataLine metadata={localRun} producer={prose} visibility="compact" />));
    expect(text).not.toContain("Reply written by LODNARB");
  });

  it("a remote model's refused proposal is attributed the same way", () => {
    const text = flat(
      render(<GenerationMetadataLine metadata={remoteRun} producer={{ ...refused, kind: "remote_model" }} visibility="compact" />),
    );
    expect(text).toContain("Reply written by LODNARB");
  });
});
