// The remote (ChatGPT plan) thread target as stored data: version 2 beside the unchanged
// version 1, read back exactly, and never mistaken for default routing by the local path.

import {
  describeThreadRouting,
  parseThreadRouting,
  planTargetLabel,
  routingStateFor,
  serializeThreadOverride,
  storedOverrideLabel,
  type ChatGptPlanThreadOverride,
} from "../thread-routing";
import { conversationTurnRoute } from "../../llm/conversation-routing";
import { prepareConversationTurn, type ThreadTargetPorts } from "../../llm/thread-target";

const plan: ChatGptPlanThreadOverride = {
  version: 2,
  kind: "chatgpt_plan",
  target: { profileId: "6f1c2b9e-1111-4c2d-9a7b-000000000001", modelSlug: "gpt-6.1-terra", modelDisplayName: "GPT-6.1 Terra" },
  setAt: 1_700_000,
  origin: { kind: "thread-picker" },
};

describe("serialization", () => {
  it("round-trips a plan target exactly", () => {
    const back = parseThreadRouting(serializeThreadOverride(plan));
    expect(back).toEqual({ kind: "chatgpt_plan", override: plan });
    expect(routingStateFor(plan)).toEqual(back);
  });

  it("drops unknown extra keys on read rather than trusting them", () => {
    const back = parseThreadRouting(JSON.stringify({ ...plan, target: { ...plan.target, apiKey: "sk-x" }, extra: 1 }));
    expect(back.kind).toBe("chatgpt_plan");
    expect(JSON.stringify(back)).not.toContain("sk-x");
  });

  it.each([
    ["no profile", { ...plan, target: { ...plan.target, profileId: undefined } }],
    ["no slug", { ...plan, target: { ...plan.target, modelSlug: "" } }],
    ["bad kind", { ...plan, kind: "api_key" }],
    ["no provenance", { ...plan, setAt: undefined }],
    ["foreign origin", { ...plan, origin: { kind: "fallback-consent" } }],
  ])("a malformed plan row (%s) is unreadable, never default", (_, raw) => {
    expect(parseThreadRouting(JSON.stringify(raw)).kind).toBe("unreadable");
  });

  it("version 1 rows are read exactly as before; unknown versions stay unreadable", () => {
    expect(parseThreadRouting(null)).toEqual({ kind: "default" });
    expect(parseThreadRouting(JSON.stringify({ version: 1 })).kind).toBe("unreadable");
    expect(parseThreadRouting(JSON.stringify({ ...plan, version: 3 })).kind).toBe("unreadable");
  });

  it("labels name the plan and the model", () => {
    expect(planTargetLabel(plan.target)).toBe("ChatGPT plan · GPT-6.1 Terra");
    expect(storedOverrideLabel(plan)).toBe("ChatGPT plan · GPT-6.1 Terra");
    expect(describeThreadRouting({ kind: "chatgpt_plan", override: plan })).toMatch(/gpt-6\.1-terra\) — remote/);
  });
});

describe("the local path never treats a plan thread as default", () => {
  const routing = { kind: "chatgpt_plan" as const, override: plan };

  it("conversation routing: loads nothing, names the remote target", () => {
    const route = conversationTurnRoute({
      routing,
      selected: { modelId: "gemma", displayName: "Gemma" },
      resident: false,
      live: null,
      claim: null,
      threadSession: null,
    });
    expect(route).toMatchObject({ load: "none", basis: "remote-plan", requested: "thread-override" });
  });

  it("prepareConversationTurn refuses it and loads nothing (the chat turn branches before the engine)", async () => {
    const loads: string[] = [];
    const ports: ThreadTargetPorts = {
      selected: async () => ({ id: "gemma", displayName: "Gemma" }) as never,
      resident: () => false,
      live: () => null,
      fallbackClaim: () => null,
      threadSession: () => null,
      plannerInput: async () => null,
      prepareRuntime: async () => {},
      payloadCheck: async () => ({ status: "pass", reason: "" }),
      loadPinned: async () => void loads.push("pinned"),
      loadSelected: async () => void loads.push("selected"),
      markThreadSession: () => {},
      now: () => 1,
    };
    const out = await prepareConversationTurn({ conversationId: "c", routing }, ports);
    expect(out.ok).toBe(false);
    expect(loads).toEqual([]);
  });
});
