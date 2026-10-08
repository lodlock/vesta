import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";

import { ThinkingBadge } from "../ThinkingBadge";
import {
  resolveThinkingCapability,
  type ThinkingCapability,
  type ThinkingEvidenceItem,
} from "../../lib/models/thinking-capability";

/** A non-weak item that establishes exactly `capability`. */
function item(capability: Exclude<ThinkingCapability, "UNKNOWN">): ThinkingEvidenceItem {
  return { source: "gguf-chat-template", capability, detail: "fixture", weak: false };
}

type Report = Parameters<typeof ThinkingBadge>[0]["report"];

function render(report: Report): ReactTestRenderer {
  let tree!: ReactTestRenderer;
  act(() => { tree = renderer.create(<ThinkingBadge report={report} />); });
  return tree;
}

function labels(report: Report): string[] {
  const tree = render(report);
  const found = tree.root.findAllByType(Text).map((node) => node.props.children as string);
  act(() => tree.unmount());
  return found;
}

it("draws a badge for the two states that are a positive claim", () => {
  expect(labels(resolveThinkingCapability([item("CONFIRMED_THINKING")], null)))
    .toEqual(["Thinking"]);
  expect(labels(resolveThinkingCapability([item("OPTIONAL_THINKING")], null)))
    .toEqual(["Thinking optional"]);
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

it("names the capability for a screen reader rather than leaving a bare word", () => {
  const tree = render(resolveThinkingCapability([item("OPTIONAL_THINKING")], null));
  expect(tree.root.findByType(Text).props.accessibilityLabel)
    .toBe("Reasoning: Thinking optional");
  act(() => tree.unmount());
});
