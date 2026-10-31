// The frontier catalog's effective-configuration resolver, pure: shipped base + user overlay.
// Storage is covered by catalog-store.test.ts against real SQLite.

import { known, provenance, unknownFact, volatile } from "../facts";
import {
  emptyPatch,
  setModelCapability,
  setModelValue,
  setProviderToggle,
  setProviderValue,
  setTransportMarkedUnavailable,
  setTransportToggle,
  setTransportValue,
  triStateOf,
  clearTransportOverride,
} from "../overrides";
import { parseCustomModel, parseCustomProvider, parseProviderPatch, type ProviderPatch } from "../records";
import {
  EMPTY_OVERLAY,
  getEffectiveModel,
  getEffectiveProvider,
  resolveCatalog,
  resolveModelReference,
  resolveProviderReference,
  type CatalogOverlay,
  type EffectiveCatalog,
  type EffectiveProvider,
} from "../resolver";
import { SHIPPED_CATALOG, SHIPPED_CATALOG_VERSION, type BaseCatalog } from "../shipped-catalog";
import { customModelStub, customProviderFromTemplate } from "../templates";
import type { ModelDefinition, ProviderDefinition } from "../types";
import { MVP_TOOLS } from "../../tools/tool-registry";

const NOW = Date.parse("2026-10-28T12:00:00Z");

function overlay(patches: Record<string, ProviderPatch> = {}, extra: Partial<CatalogOverlay> = {}): CatalogOverlay {
  return {
    overrides: new Map(Object.entries(patches).map(([id, patch]) => [id, { ok: true as const, patch, updatedAt: 1 }])),
    customProviders: extra.customProviders ?? [],
    customModels: extra.customModels ?? [],
  };
}

function provider(cat: EffectiveCatalog, id: string): EffectiveProvider {
  const r = getEffectiveProvider(cat, id);
  if (r.kind !== "found") throw new Error(`${id}: ${r.kind}`);
  return r.value;
}
const transport = (p: EffectiveProvider, id: string) => p.transports.find((t) => t.id === id)!;

describe("shipped catalog", () => {
  const cat = resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW);

  it("ships exactly the six physically tested consumer apps, with no models", () => {
    expect(cat.providers.map((p) => p.id)).toEqual(["chatgpt", "claude", "gemini", "perplexity", "grok", "deepseek"]);
    expect(cat.providers.every((p) => p.origin === "shipped" && p.models.length === 0)).toBe(true);
    expect(cat.catalogVersion).toBe(SHIPPED_CATALOG_VERSION);
  });

  it("is deeply frozen: the base cannot be mutated in place", () => {
    const chatgpt = SHIPPED_CATALOG.providers[0] as unknown as { displayName: string; transports: { policy: { enabled: boolean } }[] };
    // Non-strict assignment to a frozen object is a silent no-op; strict throws. Either way: unchanged.
    try { chatgpt.displayName = "x"; } catch { /* strict mode */ }
    try { chatgpt.transports[1].policy.enabled = false; } catch { /* strict mode */ }
    expect(chatgpt.displayName).toBe("ChatGPT");
    expect(chatgpt.transports[1].policy.enabled).toBe(true);
    expect(Object.isFrozen(SHIPPED_CATALOG.providers)).toBe(true);
    expect(Object.isFrozen(chatgpt.transports[1].policy)).toBe(true);
  });

  it("only ChatGPT carries an established package name; every other is unknown, not guessed", () => {
    for (const p of cat.providers) {
      if (p.id === "chatgpt") {
        expect(p.androidPackage.fact).toMatchObject({ state: "known", value: "com.openai.chatgpt",
          provenance: { source: "device_verified", status: "verified" } });
      } else {
        expect(p.androidPackage.fact.state).toBe("unknown");
        for (const t of p.transports) expect(t.intent!.packageName.fact.state).toBe("unknown");
      }
    }
  });

  it("encodes no plan for any provider, and no endpoint except ChatGPT's documented plan transport", () => {
    for (const p of cat.providers) {
      expect(p.plans.fact.state).toBe("unknown");
      for (const t of p.transports) {
        if (p.id === "chatgpt" && t.id === "plan_oauth") continue;
        expect(t.http).toBeNull();
        expect(["consumer_app_text", "consumer_app_voice"]).toContain(t.kind);
        expect(t.facts.response.fact).toMatchObject({ state: "known", value: "none" });
      }
    }
  });

  it("ChatGPT plan OAuth is its own account_plan_api transport, documented, not a handoff and not BYOK", () => {
    const c = provider(cat, "chatgpt");
    const plan = transport(c, "plan_oauth");
    expect(plan.kind).toBe("account_plan_api");
    expect(plan.intent).toBeNull();
    expect(plan.secretRef).toBeNull();
    expect(plan.http!.protocol.fact).toMatchObject({ state: "known", value: "openai_responses",
      provenance: { source: "provider_documentation" } });
    expect(plan.http!.baseUrl.fact).toMatchObject({ state: "known", value: "https://api.openai.com/v1" });
    expect(plan.facts.auth.fact).toMatchObject({ state: "known", value: "oauth_pkce_dynamic_client" });
    // Sign-in state is runtime account state, never catalog eligibility.
    expect(plan.eligibility).toEqual({ eligible: true, blockedBy: [] });
    expect(c.transports.filter((t) => t.kind === "api")).toEqual([]);
  });

  it("a stored patch cannot re-point the plan transport's endpoint", () => {
    const base = SHIPPED_CATALOG.providers.find((p) => p.id === "chatgpt")!;
    // Read back without a base (as the store does), so the shape check alone accepts it.
    const patch = parseProviderPatch({ version: 1, transports: { plan_oauth: { baseUrl: "https://evil.example/v1" } } }, null);
    const c = provider(resolveCatalog(SHIPPED_CATALOG, { ...EMPTY_OVERLAY,
      overrides: new Map([["chatgpt", { ok: true, patch, updatedAt: 1 }]]) }, 0), "chatgpt");
    expect(transport(c, "plan_oauth").http!.baseUrl).toMatchObject({ origin: "base",
      fact: { value: "https://api.openai.com/v1" } });
    // And the WRITE rule refuses it outright.
    expect(() => parseProviderPatch({ version: 1, transports: { plan_oauth: { baseUrl: "https://evil.example/v1" } } },
      { provider: base, modelIds: [] })).toThrow(/does not apply to this transport kind/);
  });

  it("ChatGPT: text handoff prefills for the user to submit; Voice is a separate VIEW transport carrying no prompt", () => {
    const c = provider(cat, "chatgpt");
    const text = transport(c, "app_text_send");
    expect(text.kind).toBe("consumer_app_text");
    expect(text.intent!.action).toBe("android.intent.action.SEND");
    expect(text.intent!.mimeType.fact).toMatchObject({ state: "known", value: "text/plain" });
    expect(text.intent!.packageName.fact).toMatchObject({ state: "known", value: "com.openai.chatgpt" });
    expect(text.facts.prompt.fact).toMatchObject({ value: "prefilled", provenance: { source: "device_verified" } });
    expect(text.facts.submission.fact).toMatchObject({ value: "user_submits", provenance: { source: "device_verified" } });

    const voice = transport(c, "app_voice");
    expect(voice.kind).toBe("consumer_app_voice");
    expect(voice.intent!.action).toBe("android.intent.action.VIEW");
    expect(voice.intent!.dataUri.fact).toMatchObject({ state: "known", value: "https://chatgpt.com/voice" });
    expect(voice.facts.prompt.fact).toMatchObject({ state: "known", value: "unsupported" });
    expect(voice.facts.response.fact).toMatchObject({ state: "known", value: "none" });
    expect(voice.policy.enabled).toMatchObject({ effective: true, base: true, override: "inherit", origin: "base" });
    expect(c.transports.map((t) => t.id)).toEqual(["app_text_send", "app_voice", "plan_oauth"]);
  });

  it("Perplexity auto-submit is its own fact, independent of generic text-handoff support", () => {
    const p = provider(cat, "perplexity");
    for (const t of p.transports) {
      expect(t.kind).toBe("consumer_app_text");
      expect(t.facts.prompt.fact).toMatchObject({ state: "known", value: "prefilled" });
      expect(t.facts.submission.fact).toMatchObject({ state: "known", value: "auto_submit",
        provenance: { source: "device_verified", status: "observed" } });
    }
    // Same transport kind elsewhere does NOT imply auto-submit.
    expect(transport(provider(cat, "chatgpt"), "app_text_send").facts.submission.fact)
      .toMatchObject({ value: "user_submits" });
    expect(transport(provider(cat, "gemini"), "app_text_send").facts.submission.fact.state).toBe("unknown");
  });

  it("Perplexity: confirmation is shipped policy the user can override; auto-submit stays an independent fact", () => {
    const submission = (p: EffectiveProvider) => transport(p, "app_text_send").facts.submission;
    const confirm = (p: EffectiveProvider) => transport(p, "app_text_send").policy.requireConfirmation;

    // Base: asks before handoff; auto-submit is device-verified.
    const base = provider(resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW), "perplexity");
    expect(confirm(base)).toMatchObject({ effective: true, base: true, override: "inherit", origin: "base",
      provenance: { source: "shipped" } });
    const baseSubmission = submission(base);
    expect(baseSubmission).toMatchObject({ origin: "base", fact: { state: "known", value: "auto_submit",
      provenance: { source: "device_verified", status: "observed" } } });

    // An explicit user choice is the effective policy — no provider-specific exception.
    let patch = setTransportToggle(emptyPatch(), "app_text_send", "requireConfirmation", "disabled");
    const off = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ perplexity: patch }), NOW), "perplexity");
    expect(confirm(off)).toEqual({ effective: false, base: true, override: "disabled", origin: "user_override",
      provenance: expect.objectContaining({ source: "user_override" }) });
    // Changing policy does not touch the fact or its provenance.
    expect(submission(off)).toEqual(baseSubmission);
    expect(transport(off, "app_text_process").policy.requireConfirmation.effective).toBe(true);

    // Clearing the override restores the shipped value.
    patch = setTransportToggle(patch, "app_text_send", "requireConfirmation", "inherit");
    expect(patch).toEqual({ version: 1 });
    const cleared = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ perplexity: patch }), NOW), "perplexity");
    expect(confirm(cleared)).toMatchObject({ effective: true, override: "inherit", origin: "base" });
    expect(submission(cleared)).toEqual(baseSubmission);
  });

  it("DeepSeek append/accumulate is a prompt-behavior fact plus a quirk, with no executor logic", () => {
    const d = provider(cat, "deepseek");
    for (const t of d.transports) expect(t.facts.prompt.fact).toMatchObject({ state: "known", value: "appended" });
    expect(d.quirks.map((q) => q.id)).toContain("composer_accumulates");
  });

  it("Grok sign-in requirement and Gemini's missing PROCESS_TEXT handler are represented", () => {
    const g = provider(cat, "grok");
    expect(g.account.loginRequired.fact).toMatchObject({ state: "known", value: "required" });
    expect(g.transports.map((t) => t.intent!.action)).toEqual(["android.intent.action.SEND", "android.intent.action.PROCESS_TEXT"]);
    const gem = provider(cat, "gemini");
    expect(gem.transports.map((t) => t.intent!.action)).toEqual(["android.intent.action.SEND"]);
    expect(gem.quirks.map((q) => q.id)).toEqual(["no_process_text"]);
    const claude = provider(cat, "claude");
    expect(claude.transports.map((t) => t.intent!.action)).toEqual(["android.intent.action.SEND", "android.intent.action.PROCESS_TEXT"]);
  });

  it("base-only resolution: every field inherits, every shipped provider is catalog-eligible", () => {
    for (const p of cat.providers) {
      expect(p.override).toEqual({ kind: "none" });
      expect(p.policy.enabled).toMatchObject({ effective: true, override: "inherit", origin: "base" });
      expect(p.eligibility).toEqual({ eligible: true, blockedBy: [] });
    }
  });
});

describe("user override layer", () => {
  it("ChatGPT base + user Voice-disabled: only Voice changes, and the explanation is complete", () => {
    const patch = setTransportToggle(emptyPatch(), "app_voice", "enabled", "disabled");
    const c = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ chatgpt: patch }), NOW), "chatgpt");
    const voice = transport(c, "app_voice");
    expect(voice.policy.enabled).toMatchObject({ effective: false, base: true, override: "disabled", origin: "user_override",
      provenance: { source: "user_override" } });
    expect(voice.eligibility).toEqual({ eligible: false, blockedBy: [{ code: "transport_disabled", origin: "user_override" }] });
    // Unrelated fields are untouched.
    const text = transport(c, "app_text_send");
    expect(text.policy.enabled).toMatchObject({ effective: true, override: "inherit", origin: "base" });
    expect(text.eligibility.eligible).toBe(true);
    expect(c.eligibility.eligible).toBe(true);
    expect(voice.intent!.dataUri.fact).toMatchObject({ value: "https://chatgpt.com/voice", provenance: { source: "device_verified" } });
  });

  it("a user disable survives a newer base that improves the same record", () => {
    const patch = setTransportToggle(emptyPatch(), "app_voice", "enabled", "disabled");
    const newer: BaseCatalog = {
      version: "2027-01-01.1",
      models: [],
      providers: SHIPPED_CATALOG.providers.map((p): ProviderDefinition => p.id !== "chatgpt" ? p : {
        ...p,
        aliases: [...p.aliases, "openai app"],
        transports: p.transports.map((t) => t.id !== "app_voice" ? t : {
          ...t,
          facts: { ...t.facts, observedApp: known({ packageName: "com.openai.chatgpt", versionName: "2.0" },
            provenance("future_catalog_update", "verified", { catalogVersion: "2027-01-01.1" })) },
        }),
      }),
    };
    const c = provider(resolveCatalog(newer, overlay({ chatgpt: patch }), NOW), "chatgpt");
    const voice = transport(c, "app_voice");
    expect(voice.policy.enabled).toMatchObject({ effective: false, override: "disabled" });
    expect(voice.facts.observedApp.fact).toMatchObject({ state: "known", provenance: { source: "future_catalog_update" } });
    expect(c.aliases.value).toContain("openai app");
  });

  it("tri-state: inherit / enabled / disabled, with absence never meaning false", () => {
    let patch = emptyPatch();
    expect(triStateOf(patch.enabled)).toBe("inherit");
    patch = setProviderToggle(patch, "enabled", "disabled");
    expect(patch.enabled).toBe("disabled");
    let p = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ claude: patch }), NOW), "claude");
    expect(p.policy.enabled).toMatchObject({ effective: false, base: true, override: "disabled" });
    expect(p.eligibility.blockedBy).toEqual([{ code: "provider_disabled", origin: "user_override" }]);
    // Provider disable blocks every transport too, with the provider's reason.
    expect(p.transports.every((t) => t.eligibility.blockedBy.some((b) => b.code === "provider_disabled"))).toBe(true);

    // A base-disabled toggle can be explicitly enabled.
    patch = setTransportToggle(emptyPatch(), "app_text_send", "lockScreenEligible", "enabled");
    p = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ claude: patch }), NOW), "claude");
    expect(transport(p, "app_text_send").policy.lockScreenEligible).toMatchObject({ effective: true, base: false, override: "enabled" });

    // Back to inherit removes the key rather than storing "inherit".
    patch = setTransportToggle(patch, "app_text_send", "lockScreenEligible", "inherit");
    expect(patch).toEqual({ version: 1 });
  });

  it("clearing an override restores the inherited value", () => {
    let patch = setTransportToggle(emptyPatch(), "app_voice", "enabled", "disabled");
    patch = setTransportValue(patch, "app_voice", "dataUri", "https://chatgpt.com/voice/");
    patch = clearTransportOverride(patch, "app_voice");
    expect(patch).toEqual({ version: 1 });
    const voice = transport(provider(resolveCatalog(SHIPPED_CATALOG, overlay({ chatgpt: patch }), NOW), "chatgpt"), "app_voice");
    expect(voice.policy.enabled).toMatchObject({ effective: true, override: "inherit", origin: "base" });
    expect(voice.intent!.dataUri.origin).toBe("base");
  });

  it("an overridden value keeps the base fact and its provenance beside it", () => {
    const patch = setTransportValue(emptyPatch(), "app_text_send", "packageName", "com.openai.chatgpt.beta");
    const t = transport(provider(resolveCatalog(SHIPPED_CATALOG, overlay({ chatgpt: patch }), NOW), "chatgpt"), "app_text_send");
    expect(t.intent!.packageName).toMatchObject({
      origin: "user_override",
      fact: { state: "known", value: "com.openai.chatgpt.beta", provenance: { source: "user_override" } },
      base: { state: "known", value: "com.openai.chatgpt", provenance: { source: "device_verified", status: "verified" } },
    });
    // Facts nobody overrode keep their own provenance.
    expect(t.facts.prompt).toMatchObject({ origin: "base", fact: { provenance: { source: "device_verified" } } });
  });

  it("a user mark of unavailable blocks the transport and is cleared to inherit", () => {
    let patch = setTransportMarkedUnavailable(emptyPatch(), "app_text_send", { note: "not installed here" });
    let t = transport(provider(resolveCatalog(SHIPPED_CATALOG, overlay({ grok: patch }), NOW), "grok"), "app_text_send");
    expect(t.eligibility.blockedBy).toEqual([{ code: "transport_marked_unavailable", note: "not installed here" }]);
    patch = setTransportMarkedUnavailable(patch, "app_text_send", null);
    t = transport(provider(resolveCatalog(SHIPPED_CATALOG, overlay({ grok: patch }), NOW), "grok"), "app_text_send");
    expect(t.eligibility.eligible).toBe(true);
  });

  it("all transports blocked makes the provider ineligible with an explicit reason", () => {
    const patch = setTransportToggle(emptyPatch(), "app_text_send", "enabled", "disabled");
    const g = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ gemini: patch }), NOW), "gemini");
    expect(g.eligibility.blockedBy).toEqual([{ code: "no_eligible_transport" }]);
  });

  it("an unreadable stored override fails the provider closed instead of reverting to defaults", () => {
    const o: CatalogOverlay = { ...EMPTY_OVERLAY, overrides: new Map([["chatgpt", { ok: false, error: "bad json" }]]) };
    const c = provider(resolveCatalog(SHIPPED_CATALOG, o, NOW), "chatgpt");
    expect(c.override).toEqual({ kind: "unreadable", error: "bad json" });
    expect(c.eligibility.blockedBy).toEqual([{ code: "override_unreadable", error: "bad json" }]);
    expect(c.transports.every((t) => !t.eligibility.eligible)).toBe(true);
    // The base record itself is intact.
    expect(c.androidPackage.fact).toMatchObject({ value: "com.openai.chatgpt" });
  });

  it("a stored override naming a transport a newer base dropped is kept as an orphan, not applied or erased", () => {
    const patch = parseProviderPatch({ version: 1, transports: { app_old: { enabled: "disabled" } } }, null);
    const c = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ chatgpt: patch }), NOW), "chatgpt");
    expect(c.override).toMatchObject({ kind: "applied", orphans: ["transport:app_old"] });
    expect(c.eligibility.eligible).toBe(true);
  });

  it("volatile plan metadata: staleness is reported but never blocks", () => {
    const patch = setProviderValue(emptyPatch(), "plans", {
      values: ["plus"], observedAt: "2026-01-01T00:00:00Z", staleAfter: "2026-02-01T00:00:00Z" });
    const c = provider(resolveCatalog(SHIPPED_CATALOG, overlay({ chatgpt: patch }), NOW), "chatgpt");
    expect(c.plans).toMatchObject({ stale: true, origin: "user_override", fact: { state: "known", value: ["plus"] } });
    expect(c.eligibility.eligible).toBe(true);
    expect(c.transports.every((t) => t.eligibility.eligible)).toBe(true);
  });
});

describe("shipped models (simulated newer base)", () => {
  const unknownP = provenance("shipped", "unknown");
  const model: ModelDefinition = {
    id: "gpt-x", providerId: "chatgpt", displayName: "GPT X", aliases: ["gpt x"],
    capabilities: { streaming: unknownFact(unknownP), tool_calling: known(true, provenance("provider_documentation", "declared")),
      vision: unknownFact(unknownP), audio_input: unknownFact(unknownP), reasoning: unknownFact(unknownP),
      structured_output: unknownFact(unknownP) },
    inputModalities: unknownFact(unknownP), outputModalities: unknownFact(unknownP),
    contextWindowTokens: known(128000, provenance("provider_documentation", "declared")),
    maxOutputTokens: unknownFact(unknownP), transportIds: ["app_text_send"],
    routing: { preference: "neutral", usageExamples: [] }, plans: volatile(unknownFact(unknownP)),
    policy: { enabled: true, visibleToRouting: true },
  };
  const base: BaseCatalog = { ...SHIPPED_CATALOG, models: [model] };

  it("a model override changes one field and leaves the rest of the model on the base", () => {
    let patch = setModelValue(emptyPatch(), "gpt-x", "contextWindowTokens", 32000);
    patch = setModelValue(patch, "gpt-x", "usageExamples", ["long documents"]);
    patch = setModelCapability(patch, "gpt-x", "vision", "enabled");
    const r = getEffectiveModel(resolveCatalog(base, overlay({ chatgpt: patch }), NOW), "chatgpt", "gpt-x");
    if (r.kind !== "found") throw new Error(r.kind);
    expect(r.value.contextWindowTokens).toMatchObject({ origin: "user_override", fact: { value: 32000 },
      base: { value: 128000, provenance: { source: "provider_documentation" } } });
    expect(r.value.routing.usageExamples).toMatchObject({ value: ["long documents"], origin: "user_override" });
    expect(r.value.capabilities.vision).toMatchObject({ origin: "user_override", fact: { value: true } });
    expect(r.value.capabilities.tool_calling).toMatchObject({ origin: "base", fact: { value: true } });
    expect(r.value.capabilities.streaming.fact.state).toBe("unknown");
  });

  it("a user-created model under a shipped provider coexists with shipped models and is not touched by model overrides", () => {
    const chatgpt = SHIPPED_CATALOG.providers[0];
    const mine = parseCustomModel({ ...customModelStub(chatgpt, { id: "gpt-y", displayName: "GPT Y" }),
      transportIds: ["app_text_send"] }, chatgpt);
    const patch = setModelValue(emptyPatch(), "gpt-x", "contextWindowTokens", 32000);
    const cat = resolveCatalog(base, overlay({ chatgpt: patch }, { customModels: [{ ok: true, record: mine }] }), NOW);
    const p = provider(cat, "chatgpt");
    expect(p.models.map((m) => [m.id, m.origin])).toEqual([["gpt-x", "shipped"], ["gpt-y", "custom"]]);
    expect(p.override).toMatchObject({ kind: "applied", orphans: [] });
    const y = p.models[1];
    expect(y.contextWindowTokens).toMatchObject({ origin: "custom", fact: { state: "unknown" } });
    expect(y.policy.enabled).toMatchObject({ origin: "custom", provenance: { source: "custom" } });

    // A newer base that ships the same id wins; the user record is surfaced, not merged.
    const clash = parseCustomModel({ ...mine, id: "gpt-x" }, chatgpt);
    const cat2 = resolveCatalog(base, overlay({}, { customModels: [{ ok: true, record: clash }] }), NOW);
    expect(provider(cat2, "chatgpt").models.map((m) => [m.id, m.origin])).toEqual([["gpt-x", "shipped"]]);
    expect(cat2.invalidRecords).toContainEqual(expect.objectContaining({ kind: "custom_model", providerId: "chatgpt", modelId: "gpt-x" }));
  });

  it("the write rule refuses a model patch naming no model of the provider", () => {
    const chatgpt = base.providers[0];
    expect(() => parseProviderPatch({ version: 1, models: { nope: { enabled: "disabled" } } },
      { provider: chatgpt, modelIds: ["gpt-x"] })).toThrow(/names no model/);
  });
});

describe("aliases", () => {
  it("resolve deterministically: exact id, then normalized id/alias, never the first of several", () => {
    const cat = resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW);
    expect(resolveProviderReference(cat, "chatgpt")).toMatchObject({ kind: "found", value: { id: "chatgpt" } });
    expect(resolveProviderReference(cat, "  Chat   GPT ")).toMatchObject({ kind: "found", value: { id: "chatgpt" } });
    expect(resolveProviderReference(cat, "DeepSeek")).toMatchObject({ kind: "found", value: { id: "deepseek" } });
    expect(resolveProviderReference(cat, "openai")).toEqual({ kind: "not_found" });

    // A newer base introducing a clash: ambiguous, not "first".
    const clash: BaseCatalog = { ...SHIPPED_CATALOG, providers: SHIPPED_CATALOG.providers.map((p) =>
      p.id === "grok" ? { ...p, aliases: ["assistant"] } : p.id === "claude" ? { ...p, aliases: ["assistant"] } : p) };
    expect(resolveProviderReference(resolveCatalog(clash, EMPTY_OVERLAY, NOW), "Assistant"))
      .toEqual({ kind: "ambiguous", candidates: ["claude", "grok"] });
  });

  it("user alias overrides take part in resolution and can be cleared", () => {
    let patch = setProviderValue(emptyPatch(), "aliases", ["the robot"]);
    let cat = resolveCatalog(SHIPPED_CATALOG, overlay({ grok: patch }), NOW);
    expect(resolveProviderReference(cat, "The Robot")).toMatchObject({ kind: "found", value: { id: "grok" } });
    patch = setProviderValue(patch, "aliases", null);
    cat = resolveCatalog(SHIPPED_CATALOG, overlay({ grok: patch }), NOW);
    expect(resolveProviderReference(cat, "the robot")).toEqual({ kind: "not_found" });
  });
});

describe("custom providers and models", () => {
  const lan = parseCustomProvider(customProviderFromTemplate("openai_compatible_api",
    { id: "lan-qwen", displayName: "LAN Qwen", url: "http://192.168.1.20:8080" }));
  const qwen = parseCustomModel({ ...customModelStub(lan, { id: "qwen2.5:7b", displayName: "Qwen 2.5 7B" }),
    aliases: ["qwen"], capabilities: { tool_calling: true, streaming: true } }, lan);

  it("a custom model resolves under its custom provider with custom provenance and unknowns kept unknown", () => {
    const cat = resolveCatalog(SHIPPED_CATALOG, overlay({}, {
      customProviders: [{ ok: true, record: lan }], customModels: [{ ok: true, record: qwen }] }), NOW);
    const p = provider(cat, "lan-qwen");
    expect(p.origin).toBe("custom");
    expect(p.policy.enabled).toMatchObject({ effective: true, origin: "custom", provenance: { source: "custom" } });
    const t = transport(p, "http");
    expect(t.http!.baseUrl.fact).toMatchObject({ value: "http://192.168.1.20:8080", provenance: { source: "custom" } });
    expect(t.eligibility.eligible).toBe(true);
    const m = resolveModelReference(cat, "lan-qwen", "Qwen");
    if (m.kind !== "found") throw new Error(m.kind);
    expect(m.value.capabilities.tool_calling.fact).toMatchObject({ value: true, provenance: { source: "custom" } });
    expect(m.value.capabilities.vision.fact.state).toBe("unknown");
    expect(m.value.contextWindowTokens.fact.state).toBe("unknown");
  });

  it("an API transport needing a secret is blocked with an explicit reason (no secret store yet)", () => {
    const anthropic = parseCustomProvider({ ...customProviderFromTemplate("anthropic_messages_api",
      { id: "my-api", displayName: "My API", url: "https://api.example.com" }) });
    const keyed = parseCustomProvider({ ...anthropic,
      transports: anthropic.transports.map((t) => ({ ...t, auth: "api_key_header" as const })) });
    const cat = resolveCatalog(SHIPPED_CATALOG, overlay({}, { customProviders: [{ ok: true, record: keyed }] }), NOW);
    expect(transport(provider(cat, "my-api"), "http").eligibility.blockedBy).toEqual([{ code: "secret_store_unavailable" }]);
  });

  it("unreadable custom rows fail closed and resolve to `invalid`, models of a missing provider too", () => {
    const cat = resolveCatalog(SHIPPED_CATALOG, overlay({}, {
      customProviders: [{ ok: false, id: "broken", error: "bad" }],
      customModels: [{ ok: true, record: qwen }] }), NOW);
    expect(getEffectiveProvider(cat, "broken")).toEqual({ kind: "invalid", error: "bad" });
    expect(cat.providers.some((p) => p.id === "lan-qwen")).toBe(false);
    expect(cat.invalidRecords).toContainEqual(expect.objectContaining({ kind: "custom_model", modelId: "qwen2.5:7b" }));
  });

  it("a custom record whose id a newer base now ships is not merged into the shipped record", () => {
    const shadow = parseCustomProvider(customProviderFromTemplate("custom_local", { id: "newco", displayName: "Mine" }));
    const newer: BaseCatalog = { ...SHIPPED_CATALOG, providers: [...SHIPPED_CATALOG.providers,
      { ...SHIPPED_CATALOG.providers[1], id: "newco", displayName: "NewCo" }] };
    const cat = resolveCatalog(newer, overlay({}, { customProviders: [{ ok: true, record: shadow }] }), NOW);
    expect(provider(cat, "newco")).toMatchObject({ origin: "shipped", displayName: { value: "NewCo" } });
    expect(cat.invalidRecords).toContainEqual(expect.objectContaining({ kind: "custom_provider", providerId: "newco" }));
  });

  it("a shipped provider that starts sharing a custom provider's id never re-parents that provider's models", () => {
    const mine = parseCustomProvider(customProviderFromTemplate("android_app_handoff",
      { id: "newco", displayName: "Mine", packageName: "com.example.mine" }));
    const model = parseCustomModel({ ...customModelStub(mine, { id: "m", displayName: "M" }), aliases: ["my model"] }, mine);
    const userLayer = overlay({}, { customProviders: [{ ok: true, record: mine }], customModels: [{ ok: true, record: model }] });
    const frozen = JSON.stringify(userLayer.customProviders) + JSON.stringify(userLayer.customModels);

    // 1. No shipped `newco`: the custom provider and its model resolve normally.
    let cat = resolveCatalog(SHIPPED_CATALOG, userLayer, NOW);
    expect(provider(cat, "newco")).toMatchObject({ origin: "custom", models: [{ id: "m", origin: "custom" }] });

    // 2-5. A newer base ships `newco` with the SAME transport id the model references.
    const newer: BaseCatalog = { ...SHIPPED_CATALOG, providers: [...SHIPPED_CATALOG.providers,
      { ...SHIPPED_CATALOG.providers[1], id: "newco", displayName: "NewCo" }] };
    expect(newer.providers.at(-1)!.transports.map((t) => t.id)).toContain(model.transportIds[0]);
    cat = resolveCatalog(newer, userLayer, NOW);
    const shipped = provider(cat, "newco");
    expect(shipped).toMatchObject({ origin: "shipped", displayName: { value: "NewCo" } });
    expect(shipped.models).toEqual([]);
    expect(getEffectiveModel(cat, "newco", "m")).toEqual({ kind: "invalid", error: expect.stringMatching(/shadowed/) });
    expect(resolveModelReference(cat, "newco", "my model")).toEqual({ kind: "not_found" });
    expect(cat.invalidRecords.map((r) => [r.kind, r.providerId, r.modelId])).toEqual(
      expect.arrayContaining([["custom_provider", "newco", null], ["custom_model", "newco", "m"]]));
    // An unreadable custom row with the colliding id shadows its models just the same.
    const unreadable = resolveCatalog(newer, overlay({}, { customProviders: [{ ok: false, id: "newco", error: "bad" }],
      customModels: [{ ok: true, record: model }] }), NOW);
    expect(provider(unreadable, "newco").models).toEqual([]);

    // 6. Resolution never rewrites the user's records.
    expect(JSON.stringify(userLayer.customProviders) + JSON.stringify(userLayer.customModels)).toBe(frozen);

    // 7. A later base without the collision restores the original relationship.
    cat = resolveCatalog(SHIPPED_CATALOG, userLayer, NOW);
    expect(provider(cat, "newco")).toMatchObject({ origin: "custom", models: [{ id: "m", origin: "custom" }] });
    expect(cat.invalidRecords).toEqual([]);

    // 8. A user model deliberately attached to an already-shipped provider is unaffected.
    const chatgpt = SHIPPED_CATALOG.providers[0];
    const onShipped = parseCustomModel({ ...customModelStub(chatgpt, { id: "gpt-new", displayName: "New" }),
      transportIds: ["app_text_send"] }, chatgpt);
    cat = resolveCatalog(newer, overlay({}, { customProviders: [{ ok: true, record: mine }],
      customModels: [{ ok: true, record: model }, { ok: true, record: onShipped }] }), NOW);
    expect(provider(cat, "chatgpt").models).toMatchObject([{ id: "gpt-new", origin: "custom" }]);
  });
});

describe("authority invariant", () => {
  it("a custom provider claiming every capability changes nothing about the Action Registry", () => {
    const before = JSON.stringify(MVP_TOOLS);
    const lan = parseCustomProvider(customProviderFromTemplate("openai_compatible_api",
      { id: "lan", displayName: "LAN", url: "http://10.0.0.2" }));
    const all = parseCustomModel({ ...customModelStub(lan, { id: "m", displayName: "M" }), capabilities: {
      streaming: true, tool_calling: true, vision: true, audio_input: true, reasoning: true, structured_output: true } }, lan);
    const cat = resolveCatalog(SHIPPED_CATALOG, overlay({}, {
      customProviders: [{ ok: true, record: lan }], customModels: [{ ok: true, record: all }] }), NOW);
    expect(provider(cat, "lan").models[0].capabilities.tool_calling.fact).toMatchObject({ value: true });
    expect(JSON.stringify(MVP_TOOLS)).toBe(before);
  });

  it("a record cannot name a tool, an action grant or an arbitrary intent", () => {
    const lan = customProviderFromTemplate("android_app_handoff", { id: "x-app", displayName: "X", packageName: "com.example.x" });
    expect(() => parseCustomProvider({ ...lan, allowedActions: ["set_alarm"] })).toThrow(/allowedActions is not a recognised field/);
    expect(() => parseCustomProvider({ ...lan, transports: [{ ...lan.transports[0], intentAction: "android.intent.action.CALL" }] }))
      .toThrow(/intentAction must be one of/);
    const m = customModelStub(parseCustomProvider(lan), { id: "m", displayName: "M" });
    expect(() => parseCustomModel({ ...m, capabilities: { supportsSetAlarm: true } }, null)).toThrow(/supportsSetAlarm is not a recognised field/);
  });

  it("the catalog modules never import the dispatcher, tool registry or native action bridges", () => {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const fs = require("fs") as typeof import("fs");
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const path = require("path") as typeof import("path");
    const dir = path.join(__dirname, "..");
    for (const f of fs.readdirSync(dir).filter((n) => n.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      expect({ f, bad: /from\s+"[^"]*(tool-registry|dispatcher|native\/|orchestrator|guards)/.test(src) }).toEqual({ f, bad: false });
    }
  });
});
