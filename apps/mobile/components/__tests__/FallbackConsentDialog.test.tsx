// The fallback confirmation as it renders, per conversation.
//
// A granted choice becomes the ASKING conversation's thread model, so the
// question is drawn only there. Switching to another conversation hides it —
// and must not show it over a thread it would appear to be about — without
// resolving it; switching back draws the same pending proposal again.

import React from "react";
import renderer, { act, type ReactTestRenderer } from "react-test-renderer";
import { Text } from "react-native";
import { FallbackConsentDialog } from "../FallbackConsentDialog";
import {
  requestFallbackConsent,
  useFallbackConsentStore,
} from "../../lib/store/fallback-consent-store";
import type { FallbackConsentProposal } from "../../lib/llm/fallback-executor";

const proposal: FallbackConsentProposal = {
  runId: "run-A",
  conversationId: "conv-A",
  primary: { modelName: "Qwen3 4B (NPU)", lane: "qairt", laneLabel: "QAIRT / NPU" },
  fallback: {
    modelName: "Qwen3-4B HiFi",
    lane: "htp",
    laneLabel: "llama / HTP NPU",
    capability: "CONFIRMED",
    capabilityLabel: "Confirmed on this device",
    capabilityReason: "Successful pinned HTP0 generation for this exact installation.",
    thinking: null,
    warnings: [],
  },
  reason: "Qwen3 4B (NPU) failed before producing any output: no tokens",
  alternates: [],
  otherModels: [],
};

function textOf(tree: ReactTestRenderer): string {
  return tree.root
    .findAllByType(Text)
    .flatMap((node) => node.props.children)
    .filter((child): child is string => typeof child === "string")
    .join("\n");
}

let tree: ReactTestRenderer;
afterEach(() => {
  act(() => tree.unmount());
  useFallbackConsentStore.getState().cancel();
});

it("is drawn only in the conversation whose turn asked, and survives A → B → A unresolved", async () => {
  let settled = false;
  void requestFallbackConsent(proposal, true).then(() => {
    settled = true;
  });

  await act(async () => {
    tree = renderer.create(<FallbackConsentDialog conversationId="conv-A" />);
  });
  expect(tree.root.findAllByProps({ testID: "fallback-consent-confirm" })).not.toHaveLength(0);
  expect(textOf(tree)).toMatch(/Use suggested for this thread/);
  expect(textOf(tree)).toMatch(/globally selected model and your fallback profile are not changed/);

  // The user switches to B: nothing is drawn there, so no wording can imply
  // the choice is B's, and nothing is resolved.
  await act(async () => {
    tree.update(<FallbackConsentDialog conversationId="conv-B" />);
  });
  expect(tree.toJSON()).toBeNull();
  expect(useFallbackConsentStore.getState().pending).toMatchObject({ runId: "run-A" });
  expect(settled).toBe(false);

  // Back to A: the same pending proposal is drawn again.
  await act(async () => {
    tree.update(<FallbackConsentDialog conversationId="conv-A" />);
  });
  expect(tree.root.findAllByProps({ testID: "fallback-consent-confirm" })).not.toHaveLength(0);
  expect(settled).toBe(false);
});

it("draws nothing for a proposal with no conversation", async () => {
  void requestFallbackConsent({ ...proposal, conversationId: null }, true);
  await act(async () => {
    tree = renderer.create(<FallbackConsentDialog conversationId="conv-A" />);
  });
  expect(tree.toJSON()).toBeNull();
});
