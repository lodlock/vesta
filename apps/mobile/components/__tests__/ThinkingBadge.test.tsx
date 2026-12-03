import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";

import { ThinkingBadge } from "../ThinkingBadge";
import {
  resolveThinkingCapability,
  type ThinkingCapability,
  type ThinkingEvidenceItem,
} from "../../lib/models/thinking-capability";

/** A template item carrying a real switch, which is what makes a model controllable. */
function switchItem(): ThinkingEvidenceItem {
  return {
    source: "gguf-chat-template",
    capability: "OPTIONAL_THINKING",
    detail: "fixture",
    switchNames: ["enable_thinking"],
    weak: false,
  };
}

/** A non-weak item that establishes exactly `capability`. */
function item(capability: Exclude<ThinkingCapability, "UNKNOWN">): ThinkingEvidenceItem {
  return { source: "gguf-chat-template", capability, detail: "fixture", weak: false };
}

type Report = Parameters<typeof ThinkingBadge>[0]["report"];

function render(report: Report, backend = "llama_cpp"): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => { tree = renderer.create(<ThinkingBadge report={report} backend={backend} />); });
  return tree;
}

function labels(report: Report, backend = "llama_cpp"): string[] {
  const tree = render(report, backend);
  const found = tree.root.findAllByType(Text).map((node) => node.props.children as string);
  act(() => tree.unmount());
  return found;
}

it("draws a badge for the statuses that are a positive claim", () => {
  // A template that opens the channel with no switch: supported, never
  // observed here, nothing to control it with.
  expect(labels(resolveThinkingCapability([item("CONFIRMED_THINKING")], null)))
    .toEqual(["Thinking capable"]);
  // A switch in this artifact's own template, on the one lane that can show
  // the runtime honoured it.
  expect(labels(resolveThinkingCapability([switchItem()], null)))
    .toEqual(["Thinking optional"]);
  // The SAME artifact on a lane that forwards the flag but attests nothing is
  // not "optional": LODNARB cannot claim control it cannot confirm.
  expect(labels(resolveThinkingCapability([switchItem()], null), "qualcomm_npu"))
    .toEqual(["Thinking capable"]);
});

it("draws 'observed' for an artifact that has been seen reasoning, uncontrollably", () => {
  const observation: ThinkingEvidenceItem = {
    source: "observed-generation", capability: "CONFIRMED_THINKING",
    detail: "A 120-character `<think>` block was produced.", weak: false,
  };
  expect(labels(resolveThinkingCapability([observation], null), "qualcomm_npu"))
    .toEqual(["Thinking observed"]);
});

it("draws nothing for non-thinking or unknown", () => {
  // "No thinking mode" on every ordinary instruct model is noise, and a badge
  // on UNKNOWN would be a claim about a model nothing has examined. Both still
  // say what they are in the detail line beside this badge.
  expect(labels(resolveThinkingCapability([item("CONFIRMED_NON_THINKING")], null))).toEqual([]);
  expect(labels(resolveThinkingCapability([], null))).toEqual([]);
  expect(labels(resolveThinkingCapability([], "Not a valid GGUF file."))).toEqual([]);
});

it("draws nothing from a weak file-name hint, whatever the hint claims", () => {
  // The badge reads the RESOLVED capability, never the evidence items, so a
  // file name cannot put one on screen through any route.
  const hint: ThinkingEvidenceItem = {
    source: "filename-heuristic", capability: "CONFIRMED_THINKING",
    detail: 'The file name contains "Thinking".', weak: true,
  };
  const report = resolveThinkingCapability([hint], null);
  expect(report.capability).toBe("UNKNOWN");
  expect(labels(report)).toEqual([]);
});

it("names the status for a screen reader rather than leaving a bare word", () => {
  const tree = render(resolveThinkingCapability([switchItem()], null));
  expect(tree.root.findByType(Text).props.accessibilityLabel)
    .toBe("Reasoning: Thinking optional");
  act(() => tree.unmount());
});
