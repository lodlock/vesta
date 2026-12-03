// The ChatGPT-plan lane in the chat UI: the thread picker's plan group, the in-chat failure
// notice and its recovery actions, and remote generation metadata in the normal debug line.

import React from "react";
import renderer, { act, type ReactTestInstance, type ReactTestRenderer } from "react-test-renderer";
import { Text, TouchableOpacity } from "react-native";
import { ChatBubble } from "../ChatBubble";
import { ThreadModelPicker, planTargetProblem, type PlanModelGroup } from "../ThreadModelPicker";
import {
  compactMetadataSegments,
  generationMetadataFromRemote,
  generationMetadataRows,
  remoteModelMismatchNotice,
  remoteTerminalNotice,
  type RemoteGenerationMetadata,
} from "../../lib/llm/generation-metadata";
import type { Message } from "../../lib/orchestrator/types";
import type { PlanTurnFailure } from "../../lib/chatgpt-plan/plan-failure";

jest.mock("expo-sqlite", () => ({ openDatabaseAsync: jest.fn() }));
jest.mock("../../lib/diagnostics/execution-plan-snapshot", () => ({
  gatherModelExecutionSnapshot: jest.fn(async () => ({ input: null, unavailableReason: "no local models in this test" })),
}));
jest.mock("../../lib/models/npu-ready", () => ({ prepareNpuBackend: jest.fn(async () => {}) }));

const texts = (t: ReactTestRenderer) => t.root.findAllByType(Text).map((n) => [n.props.children].flat().join(""));
const byTestId = (t: ReactTestRenderer, id: string): ReactTestInstance | undefined =>
  t.root.findAll((n) => n.props.testID === id && n.type === TouchableOpacity)[0] ?? t.root.findAll((n) => n.props.testID === id)[0];

const remote = (over: Partial<RemoteGenerationMetadata> = {}): RemoteGenerationMetadata => ({
  provider: "chatgpt_plan", transport: "openai_responses", execution: "remote", profileId: "p1",
  requestedModel: "gpt-6.1-terra", requestedModelName: "GPT-6.1 Terra", terminal: "response.completed",
  requestStartedAt: 1_000, firstDeltaAt: 1_620, terminalAt: 3_800, responseId: "resp_1", requestId: "req_1",
  inputTokens: 1842, cachedInputTokens: 1200, outputTokens: 312, reasoningTokens: 96, totalTokens: 2154, ...over,
});

describe("remote metadata", () => {
  it("compact: ChatGPT plan · model, Cloud · LODNARB-observed total · output tokens — never a decode rate", () => {
    const meta = generationMetadataFromRemote(remote());
    expect(compactMetadataSegments(meta)).toEqual({ modelName: "ChatGPT plan · GPT-6.1 Terra", metrics: "Cloud · 2.8s · 312 tok" });
    expect(JSON.stringify(compactMetadataSegments(meta))).not.toMatch(/tok\/s/);
  });

  it("detailed: provider, transport, remote, ids, every reported token field, labelled timings", () => {
    const rows = Object.fromEntries(generationMetadataRows(generationMetadataFromRemote(remote())).map((r) => [r.label, r.value]));
    expect(rows).toMatchObject({
      Provider: "ChatGPT plan", Transport: "OpenAI Responses API", Execution: "remote / cloud",
      "Requested model": "gpt-6.1-terra", "Response ID": "resp_1", "Request ID": "req_1", Terminal: "response.completed",
      "Input tokens": "1,842", "Cached input tokens": "1,200", "Output tokens": "312", "Reasoning tokens": "96", "Total tokens": "2,154",
      "TTFT (LODNARB-observed, incl. network)": "620ms", "Total (LODNARB-observed, incl. network)": "2.8s",
    });
    // Local-only labels never describe a remote run.
    expect(rows).not.toHaveProperty("KV cache reuse");
    expect(rows).not.toHaveProperty("Decode");
  });

  it("only reported token subfields appear", () => {
    const rows = generationMetadataRows(generationMetadataFromRemote(remote({
      inputTokens: undefined, cachedInputTokens: undefined, reasoningTokens: undefined, totalTokens: undefined, outputTokens: undefined,
      firstDeltaAt: undefined,
    }))).map((r) => r.label);
    expect(rows.filter((l) => /tokens|TTFT/.test(l))).toEqual([]);
  });

  it("a server model different from the request is named beside it", () => {
    expect(remoteModelMismatchNotice(generationMetadataFromRemote(remote({ responseModel: "gpt-6.1-terra-2026-10" }))))
      .toBe("Server reported model gpt-6.1-terra-2026-10 (requested gpt-6.1-terra)");
    expect(remoteModelMismatchNotice(generationMetadataFromRemote(remote({ responseModel: "gpt-6.1-terra" })))).toBeNull();
  });

  it("a non-completed terminal is always marked; completed is not", () => {
    expect(remoteTerminalNotice(generationMetadataFromRemote(remote()))).toBeNull();
    expect(remoteTerminalNotice(generationMetadataFromRemote(remote({ terminal: "stopped" })))).toBe("Incomplete · stopped by you");
    expect(remoteTerminalNotice(generationMetadataFromRemote(remote({ terminal: "response.incomplete", incompleteReason: "max_output_tokens" }))))
      .toBe("Incomplete · response incomplete (max_output_tokens)");
  });
});

describe("the bubble", () => {
  const base: Message = { id: "a1", conversationId: "c", role: "assistant", content: "", createdAt: 1 };
  const failure = (kind: PlanTurnFailure["kind"]): PlanTurnFailure => ({
    version: 1, kind, profileId: "p1", modelSlug: "gpt-6.1-terra", userMessageId: "u1", code: "c", httpStatus: 429,
    requestId: "req_9", partial: false,
  });

  it.each([
    ["usage_limit", ["manage_usage", "try_again"], /usage limit reached/],
    ["needs_reconnect", ["reconnect"], /needs reconnecting/],
    ["model_unavailable", ["choose_model"], /no longer available/],
    ["usage_unavailable", ["retry"], /temporarily unavailable/],
  ] as const)("%s shows its sentence and actions, and reports the pressed action", (kind, actions, sentence) => {
    const onPlanAction = jest.fn();
    let t!: ReactTestRenderer;
    act(() => {
      t = renderer.create(<ChatBubble message={{ ...base, planFailure: failure(kind) }} onPlanAction={onPlanAction} language="en" />);
    });
    expect(texts(t).some((s) => sentence.test(s))).toBe(true);
    for (const a of actions) {
      act(() => byTestId(t, `plan-failure-action-${a}`)!.props.onPress());
      expect(onPlanAction).toHaveBeenLastCalledWith(a, expect.objectContaining({ id: "a1" }));
    }
    // Codes stay out of the sentence.
    expect(texts(t).some((s) => s.includes("req_9"))).toBe(false);
  });

  it("partial remote text is rendered with its incomplete marker even when metadata is off", () => {
    let t!: ReactTestRenderer;
    act(() => {
      t = renderer.create(
        <ChatBubble
          message={{ ...base, content: "Half an answer", generation: generationMetadataFromRemote(remote({ terminal: "transport_interrupted" })) }}
          metadataVisibility="off"
        />,
      );
    });
    expect(texts(t)).toContain("Incomplete · connection ended before completion");
  });

  it("a completed remote answer shows its plan metadata in the normal debug line", () => {
    let t!: ReactTestRenderer;
    act(() => {
      t = renderer.create(
        <ChatBubble message={{ ...base, content: "Answer", generation: generationMetadataFromRemote(remote()) }} metadataVisibility="compact" />,
      );
    });
    expect(texts(t)).toEqual(expect.arrayContaining(["ChatGPT plan · GPT-6.1 Terra", "Cloud · 2.8s · 312 tok"]));
    expect(texts(t).some((s) => s.startsWith("Incomplete"))).toBe(false);
  });
});

describe("the thread picker", () => {
  const groups: PlanModelGroup[] = [
    { profileId: "p1", accountLabel: "me@example.com", models: [{ slug: "gpt-6.1-terra", displayName: "GPT-6.1 Terra" }, { slug: "gpt-6-mini", displayName: "GPT-6 Mini" }] },
  ];

  async function open(routing: React.ComponentProps<typeof ThreadModelPicker>["routing"], g = groups) {
    const onChoosePlan = jest.fn(async () => ({ ok: true as const }));
    let t!: ReactTestRenderer;
    await act(async () => {
      t = renderer.create(
        <ThreadModelPicker visible routing={routing} onChoose={jest.fn()} onChoosePlan={onChoosePlan}
          onReturnToDefault={jest.fn()} onClose={jest.fn()} loadPlanGroups={async () => g} />,
      );
    });
    return { t, onChoosePlan };
  }

  it("lists the account's models under ChatGPT plan, in server order, and saves the exact profile + slug", async () => {
    const { t, onChoosePlan } = await open({ kind: "default" });
    expect(texts(t)).toEqual(expect.arrayContaining(["ChatGPT plan", "GPT-6.1 Terra", "GPT-6 Mini"]));
    // One account: no account label clutter.
    expect(texts(t).some((s) => s.includes("me@example.com"))).toBe(false);
    await act(async () => byTestId(t, "thread-model-option-chatgpt_plan/p1/gpt-6-mini")!.props.onPress());
    expect(onChoosePlan).toHaveBeenCalledWith({ profileId: "p1", modelSlug: "gpt-6-mini", modelDisplayName: "GPT-6 Mini" });
  });

  it("several accounts: each group names its account", async () => {
    const { t } = await open({ kind: "default" }, [...groups, { profileId: "p2", accountLabel: "work@example.com", models: [{ slug: "x", displayName: "X" }] }]);
    expect(texts(t)).toEqual(expect.arrayContaining(["ChatGPT plan · me@example.com", "ChatGPT plan · work@example.com"]));
  });

  it("a saved plan target is shown as current; a vanished slug or profile is reported, not substituted", async () => {
    const routing = { kind: "chatgpt_plan" as const, override: { version: 2 as const, kind: "chatgpt_plan" as const,
      target: { profileId: "p1", modelSlug: "gpt-6.1-terra", modelDisplayName: "GPT-6.1 Terra" }, setAt: 1, origin: { kind: "thread-picker" as const } } };
    const { t } = await open(routing);
    expect(texts(t).some((s) => s.startsWith("ChatGPT plan · GPT-6.1 Terra (remote)"))).toBe(true);
    expect(texts(t).some((s) => s.includes("· current"))).toBe(true);
    expect(planTargetProblem(routing.override.target, groups)).toBeNull();
    expect(planTargetProblem({ ...routing.override.target, modelSlug: "gone" }, groups)).toMatch(/no longer in that account's model list/);
    expect(planTargetProblem({ ...routing.override.target, profileId: "p9" }, groups)).toMatch(/not signed in with plan usage/);
  });
});
