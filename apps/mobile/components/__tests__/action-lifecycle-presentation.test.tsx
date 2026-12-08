// What a chat card says at each point of an action's life (BUGS #123), and that the metadata
// line never cuts an essential outcome (BUGS #122).
//
//   • awaiting confirmation: the question, with Confirm/Cancel; never "set";
//   • dispatching: says so; never "set" yet, never "cancelled";
//   • completed: the completed sentence, only from a successful stored result;
//   • failed: the failure with the result's reason, a ✗ and no tick;
//   • cancelled (declined, or dropped unanswered): nothing was done, no tick, no ✗;
//   • a hand-off action (calendar editor) shows the dispatcher's receipt;
//   • EN and IT;
//   • the metadata line: the action status, refusal attribution and notices wrap in full
//     (no numberOfLines), only the model name and model metrics are bounded, and the whole
//     summary is the accessibility label.

import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { ChatBubble } from "../ChatBubble";
import { GenerationMetadataLine } from "../GenerationMetadataLine";
import { generationMetadataFromRun } from "../../lib/llm/generation-metadata";
import { actionWording } from "../../lib/orchestrator/action-wording";
import type { MessageProducer } from "../../lib/orchestrator/message-producer";
import type { Language, Message, ToolCallResult } from "../../lib/orchestrator/types";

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

// Monday 2026-12-07, 17:00 local.
const NOW = new Date(2026, 11, 7, 17, 0, 0);

function card(lang: Language, result?: ToolCallResult, tool = "set_alarm", parameters: Record<string, unknown> = { time: "20:00", date: "2026-12-07" }): Message {
  const wording = actionWording(tool, parameters, lang, NOW);
  return {
    id: "m1",
    conversationId: "c1",
    role: "assistant",
    content: wording.pending,
    toolCall: JSON.stringify({ tool, parameters, wording }),
    ...(result ? { toolResult: JSON.stringify(result) } : {}),
    createdAt: 1,
  };
}

describe("a chat proposal through its lifecycle (BUGS #123)", () => {
  it("awaiting confirmation: asks, with Confirm and Cancel, and claims nothing", () => {
    const text = flat(render(<ChatBubble message={card("en")} awaitingConfirmation />));
    expect(text).toContain("Set an alarm for 20:00 today?");
    expect(text).toContain("Confirm");
    expect(text).not.toMatch(/Alarm set|✓/);
  });

  it("dispatching: says it is being sent, not that it is set or cancelled", () => {
    const text = flat(render(<ChatBubble message={card("en")} dispatching />));
    expect(text).toContain("Sending to the device…");
    expect(text).not.toMatch(/Alarm set|Cancelled|✓|✗/);
  });

  it("completed: only from a successful stored result", () => {
    const text = flat(render(<ChatBubble message={card("en", { success: true, message: "Alarm set for 20:00" })} />));
    expect(text).toContain("Alarm set for 20:00 today");
    expect(text).toContain("set alarm ✓");
    expect(text).not.toContain("Set an alarm for 20:00 today?");
  });

  it("failed: the failure and its reason, never a tick", () => {
    const text = flat(render(
      <ChatBubble message={card("en", { success: false, message: "Failed to set alarm", error: "x", errorCode: "action_failed" })} />,
    ));
    expect(text).toContain("The alarm for 20:00 today was not set. Failed to set alarm");
    expect(text).toContain("set alarm ✗");
    expect(text).not.toContain("✓");
  });

  it("declined: nothing was done; neutral badge", () => {
    const text = flat(render(<ChatBubble message={card("en", { success: false, message: "Canceled", error: "declined" })} />));
    expect(text).toContain("Cancelled: no alarm was set.");
    expect(text).toContain("set alarm · cancelled");
    expect(text).not.toMatch(/✓|✗/);
  });

  it("dropped unanswered (no result, no live card): nothing was done", () => {
    const text = flat(render(<ChatBubble message={card("en")} />));
    expect(text).toContain("Cancelled: no alarm was set.");
  });

  it("Italian", () => {
    expect(flat(render(<ChatBubble message={card("it")} awaitingConfirmation language="it" />))).toContain(
      "Imposto una sveglia alle 20:00 oggi?",
    );
    expect(flat(render(<ChatBubble message={card("it", { success: true, message: "ok" })} language="it" />))).toContain(
      "Sveglia alle 20:00 oggi",
    );
    expect(flat(render(<ChatBubble message={card("it", { success: false, message: "Annullato", error: "declined" })} language="it" />))).toContain(
      "Annullato: nessuna sveglia impostata.",
    );
  });

  it("a hand-off action shows the dispatcher's receipt, not a completion claim", () => {
    const msg = card("en", { success: true, message: 'Calendar editor opened for "Dentist" — confirm to save.' }, "create_event", {
      title: "Dentist",
      start: "2026-12-08T10:00:00",
    });
    expect(msg.content).toBe('Create the event "Dentist" tomorrow 10:00?');
    expect(flat(render(<ChatBubble message={msg} />))).toContain('Calendar editor opened for "Dentist" — confirm to save.');
  });

  it("an old proposal stored without wording renders as before", () => {
    const legacy: Message = {
      id: "m0",
      conversationId: "c1",
      role: "assistant",
      content: "Alarm set for 07:00",
      toolCall: JSON.stringify({ tool: "set_alarm", parameters: { time: "07:00" } }),
      toolResult: JSON.stringify({ success: true, message: "ok" }),
      createdAt: 1,
    };
    expect(flat(render(<ChatBubble message={legacy} />))).toContain("Alarm set for 07:00");
  });
});

describe("the metadata line never cuts an essential outcome (BUGS #122)", () => {
  const LONG_REFUSAL_RULE: MessageProducer = {
    v: 1,
    kind: "local_model",
    router: { invoked: false },
    action: { tool: "set_alarm", status: "refused", refusal: { rule: "unrequested-action", basis: "unanswered-question" } },
    visible: "lodnarb_text",
    startedAt: 0,
    finishedAt: 1,
  };
  const run = generationMetadataFromRun({
    purpose: "foreground",
    at: 1,
    backend: "llama_cpp",
    backendLabel: "llama.cpp",
    computeLabel: "CPU",
    modelName: "A Model Name That Is Far Too Long To Fit On One Line Of A Narrow Phone Screen",
    artifactLabel: "GGUF Q4_K_M",
    generatedTokens: 25,
    decodeTokensPerSecond: 9.2,
    totalMs: 49_400,
  });

  const linesOf = (tree: ReactTestRenderer) =>
    tree.root.findAllByType(Text).map((t) => ({
      testID: t.props.testID as string | undefined,
      numberOfLines: t.props.numberOfLines as number | undefined,
      text: [t.props.children].flat().join(""),
    }));

  it("a refusal attribution wraps; only the model name and its metrics are bounded", () => {
    const tree = render(<GenerationMetadataLine metadata={run} producer={LONG_REFUSAL_RULE} visibility="compact" />);
    const lines = linesOf(tree);
    const attribution = lines.find((l) => l.testID === "metadata-attribution-notice")!;
    expect(attribution.text).toContain("refused (unanswered-question), not dispatched");
    expect(attribution.numberOfLines).toBeUndefined();
    const bounded = lines.filter((l) => l.numberOfLines !== undefined).map((l) => l.testID ?? "model-name");
    expect(bounded.sort()).toEqual(["metadata-metrics", "model-name"]);
    // Larger system text: nothing opts out of font scaling or caps its growth, so a wrapping
    // line grows downwards instead of being clipped.
    for (const t of tree.root.findAllByType(Text)) {
      expect(t.props.allowFontScaling).not.toBe(false);
      expect(t.props.maxFontSizeMultiplier).toBeUndefined();
      expect(t.props.adjustsFontSizeToFit).toBeUndefined();
    }
  });

  it("a deterministic action's status line wraps", () => {
    const producer: MessageProducer = {
      v: 1,
      kind: "deterministic",
      layer: "scheduling",
      router: { invoked: false },
      action: { tool: "set_alarm", status: "awaiting_confirmation" },
      visible: "confirmation_card",
      startedAt: 0,
      finishedAt: 1,
    };
    const tree = render(<GenerationMetadataLine producer={producer} actionState="cancelled" visibility="compact" />);
    const status = linesOf(tree).find((l) => l.testID === "metadata-action-status")!;
    expect(status.text).toBe("set_alarm · cancelled; nothing was done · router not invoked");
    expect(status.numberOfLines).toBeUndefined();
  });

  it("a screen reader hears the whole summary, and the tap is a hint", () => {
    const tree = render(<GenerationMetadataLine metadata={run} producer={LONG_REFUSAL_RULE} visibility="compact" />);
    const button = tree.root.findByProps({ testID: "metadata-summary-button" });
    expect(button.props.accessibilityLabel).toContain("A Model Name That Is Far Too Long To Fit On One Line Of A Narrow Phone Screen");
    expect(button.props.accessibilityLabel).toContain("refused (unanswered-question), not dispatched");
    expect(button.props.accessibilityHint).toBe("Shows generation details");
    expect(button.props.accessibilityState).toEqual({ expanded: false });
  });
});
