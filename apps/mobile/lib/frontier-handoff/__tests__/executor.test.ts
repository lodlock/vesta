// The generic handoff executor: confirmation policy, lock-held pending state, freshness,
// cancellation, duplicate prevention and revalidation — against fake ports.

import {
  emptyPatch,
  setProviderToggle,
  setTransportToggle,
  setTransportValue,
} from "../../frontier/overrides";
import type { ProviderPatch } from "../../frontier/records";
import { resolveCatalog, type CatalogOverlay, type EffectiveCatalog } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { ANDROID_INTENT_ACTIONS } from "../../frontier/types";
import { parseProviderCommand } from "../command";
import {
  cancelAwaitingUser,
  cancelProviderHandoff,
  confirmProviderHandoff,
  reevaluateHeld,
  requestProviderHandoff,
  type HandoffEnv,
  type HandoffPorts,
  type LaunchOutcome,
  type LockState,
} from "../executor";
import { DEFAULT_FRESHNESS_POLICY, PendingHandoffRegistry, freshnessOf, type HandoffOrigin } from "../pending";
import type { HandoffIntent } from "../plan";
import { __resetHandoffTracesForTests, handoffTraceReport, handoffTraces } from "../trace";

const T0 = Date.parse("2026-10-28T12:00:00Z");
const MIN = 60_000;

/** Packages for every shipped text transport, so the whole path can be exercised. */
const CONFIGURED: Record<string, ProviderPatch> = Object.fromEntries(
  ["claude", "gemini", "perplexity", "grok", "deepseek"].map((id) =>
    [id, setTransportValue(emptyPatch(), "app_text_send", "packageName", `com.example.${id}`)]));

function catalog(patches: Record<string, ProviderPatch> = CONFIGURED, extra: Partial<CatalogOverlay> = {}): EffectiveCatalog {
  return resolveCatalog(SHIPPED_CATALOG, {
    overrides: new Map(Object.entries(patches).map(([id, patch]) => [id, { ok: true as const, patch, updatedAt: 1 }])),
    customProviders: extra.customProviders ?? [],
    customModels: extra.customModels ?? [],
  }, T0);
}

interface Harness {
  env: HandoffEnv;
  clock: { t: number };
  state: { cat: EffectiveCatalog; lock: LockState; foreground: boolean; available: boolean; originValid: boolean;
    outcome: LaunchOutcome };
  launches: HandoffIntent[];
}

function harness(lang: "en" | "it" = "en"): Harness {
  const clock = { t: T0 };
  const launches: HandoffIntent[] = [];
  const state: Harness["state"] = { cat: catalog(), lock: "unlocked", foreground: true, available: true, originValid: true,
    outcome: { kind: "launched", preflight: "resolvable" } };
  let n = 0;
  const ports: HandoffPorts = {
    now: () => clock.t,
    newId: () => `h${++n}`,
    catalog: async () => state.cat,
    launcherAvailable: () => state.available,
    launch: async (intent) => {
      launches.push(intent);
      return state.outcome;
    },
    lockState: async () => state.lock,
    foregroundEligible: async () => state.foreground,
    originStillValid: async () => state.originValid,
  };
  return { env: { ports, registry: new PendingHandoffRegistry(), freshness: DEFAULT_FRESHNESS_POLICY, lang }, clock, state, launches };
}

const CHAT: HandoffOrigin = { surface: "chat", conversationId: "c1", messageId: "m1" };
const ACTOR = { surface: "chat" as const, conversationId: "c1" };

async function request(h: Harness, text: string, origin: HandoffOrigin = CHAT) {
  const cmd = parseProviderCommand(text, h.state.cat);
  if (!cmd) throw new Error(`not a command: ${text}`);
  return requestProviderHandoff(cmd, h.state.cat, origin, h.env);
}

beforeEach(() => __resetHandoffTracesForTests());

describe("confirmation policy", () => {
  it("the shipped default asks first; nothing launches until the user confirms", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT explain this error");
    expect(r).toMatchObject({ status: "confirmation_required", awaitingConfirmation: true, providerId: "chatgpt",
      transportId: "app_text_send" });
    expect(r.message).toMatch(/Send this request to ChatGPT\?/);
    expect(r.message).toMatch(/leaves your device/);
    expect(h.launches).toEqual([]);

    const done = await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(done).toMatchObject({ status: "launched", awaitingConfirmation: false });
    expect(done.message).toMatch(/Handed your request to the ChatGPT app\. Submit it there/);
    expect(done.message).toMatch(/doesn't receive the answer/);
    expect(h.launches).toEqual([{ action: ANDROID_INTENT_ACTIONS.SEND, packageName: "com.openai.chatgpt",
      mimeType: "text/plain", textExtra: { key: "android.intent.extra.TEXT", value: "explain this error" }, dataUri: null }]);
  });

  it("a user override of requireConfirmation=false is honoured: launch without asking", async () => {
    const h = harness();
    h.state.cat = catalog({ ...CONFIGURED, chatgpt: setTransportToggle(emptyPatch(), "app_text_send", "requireConfirmation", "disabled") });
    const r = await request(h, "Ask ChatGPT hi");
    expect(r.status).toBe("launched");
    expect(h.launches).toHaveLength(1);
    expect(handoffTraces().find((e) => e.event === "confirmation_waived")?.detail)
      .toMatchObject({ requireConfirmation: false, policyOrigin: "user_override", override: "disabled" });
  });

  it("Perplexity: auto-submit is shown in the confirmation; the user's false override still wins", async () => {
    const h = harness();
    const r = await request(h, "Ask Perplexity latest information about this");
    expect(r.status).toBe("confirmation_required");
    expect(r.message).toMatch(/submits it immediately/);

    h.state.cat = catalog({ ...CONFIGURED, perplexity: setTransportToggle(CONFIGURED.perplexity, "app_text_send",
      "requireConfirmation", "disabled") });
    const r2 = await request(h, "Ask Perplexity latest information about this");
    expect(r2.status).toBe("launched");
    expect(r2.message).toMatch(/Perplexity submits it immediately/);
    // The fact is untouched by the policy.
    const t = h.state.cat.providers.find((p) => p.id === "perplexity")!.transports[0];
    expect(t.facts.submission.fact).toMatchObject({ state: "known", value: "auto_submit",
      provenance: { source: "device_verified" } });
  });

  it("DeepSeek's append fact and Grok's account fact are stated, not hidden", async () => {
    const h = harness();
    expect((await request(h, "Ask DeepSeek hi")).message).toMatch(/adds it to any unsent text/);
    expect((await request(h, "Ask Grok hi")).message).toMatch(/requires you to be signed in/);
  });

  it("cancelling the confirmation prevents the launch, and a late confirm cannot revive it", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    const cancelled = cancelProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(cancelled).toMatchObject({ status: "cancelled", message: "Cancelled. Nothing was sent to ChatGPT." });
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("not_pending");
    expect(h.launches).toEqual([]);
  });

  it("the assistant surface holds a confirmation owned by its invocation", async () => {
    const h = harness();
    const origin = { surface: "assist" as const, conversationId: "assist-session:5", messageId: null };
    const r = await request(h, "Open ChatGPT Voice", origin);
    expect(r).toMatchObject({ status: "confirmation_required", awaitingConfirmation: true });
    // Another invocation, or chat, cannot answer it.
    expect((await confirmProviderHandoff(r.pendingId!, { surface: "assist", conversationId: "assist-session:6" }, h.env)).status)
      .toBe("not_owner");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("not_owner");
    expect(h.launches).toEqual([]);
    expect((await confirmProviderHandoff(r.pendingId!, { surface: "assist", conversationId: "assist-session:5" }, h.env)).status)
      .toBe("launched");
    expect(h.launches).toHaveLength(1);
  });

  it("Italian messages", async () => {
    const h = harness("it");
    const r = await request(h, "Chiedi a ChatGPT: spiega questo errore");
    expect(r.message).toMatch(/Inviare questa richiesta a ChatGPT\?/);
  });
});

describe("refusals before anything is held", () => {
  it.each([
    ["Ask Claude hi", { claude: setProviderToggle(emptyPatch(), "enabled", "disabled") }, "provider_disabled"],
    ["Ask Gemini hi", { gemini: setTransportToggle(CONFIGURED.gemini, "app_text_send", "enabled", "disabled") }, "transport_disabled"],
    ["Open Claude Voice", {}, "no_transport_for_capability"],
    ["Ask Claude hi", {}, "target_not_configured"],
    ["Ask ChatGPT", {}, "empty_payload"],
    ["Ask Claude AI safety", CONFIGURED, "ambiguous_split"],
  ] as const)("%s → %s", async (text, patches, status) => {
    const h = harness();
    h.state.cat = catalog(patches as Record<string, ProviderPatch>);
    const r = await request(h, text);
    expect(r.status).toBe(status);
    expect(r.awaitingConfirmation).toBe(false);
    expect(h.env.registry.list()).toEqual([]);
    expect(h.launches).toEqual([]);
  });

  it("a build without a native launcher refuses after planning, before asking", async () => {
    const h = harness();
    h.state.available = false;
    const r = await request(h, "Open ChatGPT Voice");
    expect(r.status).toBe("handoff_unavailable");
    expect(h.env.registry.list()).toEqual([]);
    expect(h.launches).toEqual([]);
  });
});

describe("launch outcomes", () => {
  it("ChatGPT Voice: VIEW on the catalog URI, pinned; launched claims no reply", async () => {
    const h = harness();
    const r = await request(h, "Open ChatGPT Voice");
    expect(r.message).toMatch(/Open ChatGPT Voice\?/);
    expect(r.message).toMatch(/can't give it an opening prompt or hear its reply/);
    const done = await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(done.status).toBe("launched");
    expect(done.message).toMatch(/LODNARB doesn't receive its replies/);
    expect(h.launches).toEqual([{ action: ANDROID_INTENT_ACTIONS.VIEW, packageName: "com.openai.chatgpt",
      mimeType: null, textExtra: null, dataUri: "https://chatgpt.com/voice" }]);
    expect(handoffTraces().find((e) => e.event === "launch_result")?.detail).toMatchObject({ accepted: true,
      native: "started", preflight: "resolvable", responseChannel: "none" });
  });

  it("not resolvable and failed launches are distinct results; error text is redacted in the trace", async () => {
    const h = harness();
    h.state.outcome = { kind: "activity_not_found", preflight: "unknown", error: "No Activity found" };
    const r = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("app_unavailable");

    h.state.outcome = { kind: "failed", preflight: null, errorClass: "java.lang.RuntimeException",
      error: "boom https://x?access_token=SECRET123 Bearer SECRET123abc" };
    const r2 = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r2.pendingId!, ACTOR, h.env)).status).toBe("launch_failed");
    const report = handoffTraceReport();
    expect(report).not.toMatch(/SECRET123/);
    expect(report).toMatch(/native=activity_not_found/);
    expect(report).toMatch(/errorClass=java.lang.RuntimeException/);
  });

  it("the trace never holds the request text", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT my secret plan for the merger");
    await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    const report = handoffTraceReport();
    expect(report).not.toMatch(/merger/);
    expect(report).toMatch(/payloadChars=/);
  });
});

describe("lock-held pending requests", () => {
  async function held(h: Harness, text = "Ask ChatGPT hi") {
    h.state.lock = "locked";
    const r = await request(h, text);
    const p = await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(p).toMatchObject({ status: "pending_unlock", pendingId: r.pendingId });
    expect(p.message).toMatch(/Unlock your phone/);
    expect(h.launches).toEqual([]);
    h.state.lock = "unlocked";
    return r.pendingId!;
  }

  it("a locked device is never dispatched to; each pending request has a unique id", async () => {
    const h = harness();
    const a = await held(h);
    const b = await held(h);
    expect(a).not.toBe(b);
    expect(h.env.registry.get(a)?.state).toBe("awaiting_device");
  });

  it("< 5 min: completes once on unlock", async () => {
    const h = harness();
    const id = await held(h);
    h.clock.t += 4 * MIN;
    const out = await reevaluateHeld(h.env, "user_present");
    expect(out.map((r) => r.status)).toEqual(["launched"]);
    expect(h.launches).toHaveLength(1);
    // A duplicate unlock event dispatches nothing.
    expect(await reevaluateHeld(h.env, "user_present")).toEqual([]);
    expect(h.launches).toHaveLength(1);
    expect(h.env.registry.get(id)?.state).toBe("launched");
    expect(h.env.registry.get(id)?.payload).toBeNull();
  });

  it("keyguard still showing (or unknown) at the hint: stays held, nothing launched", async () => {
    const h = harness();
    const id = await held(h);
    for (const lock of ["locked", "unknown"] as const) {
      h.state.lock = lock;
      expect(await reevaluateHeld(h.env, "user_present")).toEqual([]);
      expect(h.env.registry.get(id)?.state).toBe("awaiting_device");
    }
    expect(h.launches).toEqual([]);
  });

  it("unlocked but LODNARB not in the foreground: no forced launch; the next foreground completes it", async () => {
    const h = harness();
    const id = await held(h);
    h.state.foreground = false;
    expect(await reevaluateHeld(h.env, "user_present")).toEqual([]);
    expect(h.env.registry.get(id)?.state).toBe("awaiting_device");
    expect(h.launches).toEqual([]);
    h.clock.t += 2 * MIN;
    h.state.foreground = true;
    expect((await reevaluateHeld(h.env, "foreground")).map((r) => r.status)).toEqual(["launched"]);
    expect(h.launches).toHaveLength(1);
    expect(handoffTraces().filter((e) => e.event === "device_reevaluation").map((e) => e.detail.trigger))
      .toEqual(["user_present", "foreground"]);
  });

  it("a confirm while LODNARB is not foreground holds instead of launching", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    h.state.foreground = false;
    const p = await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(p).toMatchObject({ status: "pending_foreground" });
    expect(p.message).toMatch(/open LODNARB to continue/);
    expect(h.launches).toEqual([]);
  });

  it("a last-moment native refusal holds (keyguard/foreground) or fails closed (unknown)", async () => {
    const h = harness();
    for (const [reason, status, state] of [
      ["keyguard_locked", "pending_unlock", "awaiting_device"],
      ["not_foreground", "pending_foreground", "awaiting_device"],
      ["keyguard_unknown", "lock_state_unavailable", "refused"],
    ] as const) {
      h.state.outcome = { kind: "blocked", reason };
      const r = await request(h, "Ask ChatGPT hi");
      const done = await confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
      expect({ reason, status: done.status, state: h.env.registry.get(r.pendingId!)?.state }).toEqual({ reason, status, state });
    }
  });

  it("native SecurityException and malformed-request results map to distinct statuses", async () => {
    const h = harness();
    h.state.outcome = { kind: "security_rejected", preflight: "unknown", error: "Permission Denial" };
    let r = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("launch_rejected");
    h.state.outcome = { kind: "invalid_request", error: "missing or malformed package" };
    r = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("transport_unsupported");
    expect(handoffTraceReport()).toMatch(/native=security_rejected/);
  });

  it("5–10 min: asks again, then dispatches once on yes", async () => {
    const h = harness();
    const id = await held(h, "Ask ChatGPT a fairly long request");
    h.clock.t += 7 * MIN;
    const [r] = await reevaluateHeld(h.env, "user_present");
    expect(r).toMatchObject({ status: "reconfirmation_required", awaitingConfirmation: true, pendingId: id });
    expect(r.message).toMatch(/Do you still want me to send this request to ChatGPT\?/);
    expect(r.message).toMatch(/a fairly long request/);
    expect(h.launches).toEqual([]);
    expect((await confirmProviderHandoff(id, ACTOR, h.env)).status).toBe("launched");
    expect((await confirmProviderHandoff(id, ACTOR, h.env)).status).toBe("not_pending");
    expect(h.launches).toHaveLength(1);
  });

  it("a reconfirmation answered after 10 min is expired", async () => {
    const h = harness();
    const id = await held(h);
    h.clock.t += 6 * MIN;
    await reevaluateHeld(h.env, "user_present");
    h.clock.t += 5 * MIN;
    expect((await confirmProviderHandoff(id, ACTOR, h.env)).status).toBe("expired");
    expect(h.launches).toEqual([]);
  });

  it("> 10 min: expired and discarded on unlock", async () => {
    const h = harness();
    const id = await held(h);
    h.clock.t += 11 * MIN;
    expect((await reevaluateHeld(h.env, "user_present")).map((r) => r.status)).toEqual(["expired"]);
    expect(h.env.registry.get(id)?.state).toBe("expired");
    expect(h.launches).toEqual([]);
    expect(handoffTraces().some((e) => e.event === "expired" && e.pendingId === id)).toBe(true);
  });

  it("cancel means cancel: a held request never launches afterwards", async () => {
    const h = harness();
    const id = await held(h);
    expect(cancelProviderHandoff(id, ACTOR, h.env).status).toBe("cancelled");
    expect(await reevaluateHeld(h.env, "user_present")).toEqual([]);
    expect(h.launches).toEqual([]);
  });

  it("provider disabled while pending: revalidated and refused", async () => {
    const h = harness();
    await held(h);
    h.state.cat = catalog({ ...CONFIGURED, chatgpt: setProviderToggle(emptyPatch(), "enabled", "disabled") });
    expect((await reevaluateHeld(h.env, "user_present")).map((r) => r.status)).toEqual(["provider_disabled"]);
    expect(h.launches).toEqual([]);
  });

  it("transport disabled, or its target changed, while pending: refused, never re-selected", async () => {
    const h = harness();
    await held(h, "Ask Claude hi");
    h.state.cat = catalog({ ...CONFIGURED, claude: setTransportToggle(CONFIGURED.claude, "app_text_send", "enabled", "disabled") });
    // app_text_process is still eligible, but the user was never shown it.
    expect((await reevaluateHeld(h.env, "user_present")).map((r) => r.status)).toEqual(["transport_disabled"]);

    h.state.cat = catalog();
    await held(h, "Ask Claude hi");
    h.state.cat = catalog({ ...CONFIGURED, claude: setTransportValue(emptyPatch(), "app_text_send", "packageName", "com.other.app") });
    expect((await reevaluateHeld(h.env, "user_present")).map((r) => r.status)).toEqual(["changed_while_pending"]);
    expect(h.launches).toEqual([]);
  });

  it("confirmation turned on while a waived request was held: asks before launching", async () => {
    const h = harness();
    h.state.cat = catalog({ ...CONFIGURED, chatgpt: setTransportToggle(emptyPatch(), "app_text_send", "requireConfirmation", "disabled") });
    h.state.lock = "locked";
    const r = await request(h, "Ask ChatGPT hi");
    expect(r.status).toBe("pending_unlock");
    h.state.lock = "unlocked";
    h.state.cat = catalog();
    const [again] = await reevaluateHeld(h.env, "user_present");
    expect(again).toMatchObject({ status: "confirmation_required", awaitingConfirmation: true });
    expect(h.launches).toEqual([]);
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("launched");
  });

  it("the originating message was deleted while pending: fails closed", async () => {
    const h = harness();
    await held(h);
    h.state.originValid = false;
    expect((await reevaluateHeld(h.env, "user_present")).map((r) => r.status)).toEqual(["origin_invalid"]);
    expect(h.launches).toEqual([]);
  });

  it("unknown lock state is never read as unlocked", async () => {
    const h = harness();
    h.state.lock = "unknown";
    const r = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("lock_state_unavailable");
    expect(h.launches).toEqual([]);
  });

  it("no catalog override can permit an external launch while locked (lock-policy floor)", async () => {
    const h = harness();
    h.state.cat = catalog({ ...CONFIGURED, chatgpt: setTransportToggle(emptyPatch(), "app_text_send", "lockScreenEligible", "enabled") });
    h.state.lock = "locked";
    const r = await request(h, "Ask ChatGPT hi");
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("pending_unlock");
    expect(h.launches).toEqual([]);
    h.state.lock = "unlocked";
    expect((await reevaluateHeld(h.env, "foreground")).map((x) => x.status)).toEqual(["launched"]);
    expect((await reevaluateHeld(h.env, "foreground"))).toEqual([]);
    expect(h.launches).toHaveLength(1);
  });
});

describe("ownership and duplicates", () => {
  it("another conversation cannot confirm or cancel the request", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    const other = { surface: "chat" as const, conversationId: "c2" };
    expect((await confirmProviderHandoff(r.pendingId!, other, h.env)).status).toBe("not_owner");
    expect(cancelProviderHandoff(r.pendingId!, other, h.env).status).toBe("not_owner");
    expect((await confirmProviderHandoff(r.pendingId!, { surface: "assist", conversationId: "c1" }, h.env)).status).toBe("not_owner");
    expect(h.env.registry.get(r.pendingId!)?.state).toBe("awaiting_confirmation");
  });

  it("two concurrent confirms launch once", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    const [a, b] = await Promise.all([confirmProviderHandoff(r.pendingId!, ACTOR, h.env),
      confirmProviderHandoff(r.pendingId!, ACTOR, h.env)]);
    expect([a.status, b.status].sort()).toEqual(["launched", "not_pending"]);
    expect(h.launches).toHaveLength(1);
  });

  it("a cancel that lands while the confirm is still validating wins over the launch", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    const pending = confirmProviderHandoff(r.pendingId!, ACTOR, h.env);
    expect(cancelProviderHandoff(r.pendingId!, ACTOR, h.env).status).toBe("cancelled");
    expect((await pending).status).toBe("cancelled");
    expect(h.launches).toEqual([]);
  });

  it("leaving the conversation cancels its open question but not other conversations'", async () => {
    const h = harness();
    const mine = await request(h, "Ask ChatGPT hi");
    const theirs = await request(h, "Ask ChatGPT hi", { surface: "chat", conversationId: "c2", messageId: "m2" });
    expect(cancelAwaitingUser(ACTOR, h.env)).toBe(1);
    expect(h.env.registry.get(mine.pendingId!)?.state).toBe("cancelled");
    expect(h.env.registry.get(theirs.pendingId!)?.state).toBe("awaiting_confirmation");
  });

  it("an unanswered confirmation expires after the window", async () => {
    const h = harness();
    const r = await request(h, "Ask ChatGPT hi");
    h.clock.t += 10 * MIN;
    expect((await confirmProviderHandoff(r.pendingId!, ACTOR, h.env)).status).toBe("expired");
    expect(h.launches).toEqual([]);
  });
});

describe("freshness policy", () => {
  it("boundaries and a clock that runs backwards", () => {
    const p = DEFAULT_FRESHNESS_POLICY;
    expect(freshnessOf(T0, T0, p)).toBe("fresh");
    expect(freshnessOf(T0, T0 + 5 * MIN - 1, p)).toBe("fresh");
    expect(freshnessOf(T0, T0 + 5 * MIN, p)).toBe("reconfirm");
    expect(freshnessOf(T0, T0 + 10 * MIN - 1, p)).toBe("reconfirm");
    expect(freshnessOf(T0, T0 + 10 * MIN, p)).toBe("expired");
    expect(freshnessOf(T0, T0 - 1, p)).toBe("reconfirm");
  });

  it("is a parameter, not a constant buried in the executor", async () => {
    const h = harness();
    const env = { ...h.env, freshness: { autoCompleteWithinMs: MIN, reconfirmWithinMs: 2 * MIN } };
    h.state.lock = "locked";
    const r = await requestProviderHandoff(parseProviderCommand("Ask ChatGPT hi", h.state.cat)!, h.state.cat, CHAT, env);
    await confirmProviderHandoff(r.pendingId!, ACTOR, env);
    h.state.lock = "unlocked";
    h.clock.t += 90_000;
    expect((await reevaluateHeld(env, "user_present")).map((x) => x.status)).toEqual(["reconfirmation_required"]);
  });
});
