// Transport selection and package-pinned intent construction, all from catalog data.

import { known, provenance, unknownFact } from "../../frontier/facts";
import {
  emptyPatch,
  setProviderToggle,
  setProviderValue,
  setTransportMarkedUnavailable,
  setTransportToggle,
  setTransportValue,
} from "../../frontier/overrides";
import { parseCustomProvider, type ProviderPatch } from "../../frontier/records";
import {
  EMPTY_OVERLAY,
  getEffectiveProvider,
  resolveCatalog,
  type CatalogOverlay,
  type EffectiveCatalog,
  type EffectiveProvider,
} from "../../frontier/resolver";
import { SHIPPED_CATALOG, type BaseCatalog } from "../../frontier/shipped-catalog";
import { customProviderFromTemplate } from "../../frontier/templates";
import { ANDROID_INTENT_ACTIONS, type ProviderDefinition } from "../../frontier/types";
import { EXTRA_PROCESS_TEXT, EXTRA_TEXT, intentTargetKey, planHandoffIntent, selectTransport } from "../plan";

const NOW = Date.parse("2026-10-28T12:00:00Z");

function catalog(patches: Record<string, ProviderPatch> = {}, extra: Partial<CatalogOverlay> = {},
  base: BaseCatalog = SHIPPED_CATALOG): EffectiveCatalog {
  return resolveCatalog(base, {
    overrides: new Map(Object.entries(patches).map(([id, patch]) => [id, { ok: true as const, patch, updatedAt: 1 }])),
    customProviders: extra.customProviders ?? [],
    customModels: extra.customModels ?? [],
  }, NOW);
}
function provider(cat: EffectiveCatalog, id: string): EffectiveProvider {
  const r = getEffectiveProvider(cat, id);
  if (r.kind !== "found") throw new Error(`${id}: ${r.kind}`);
  return r.value;
}
const shipped = resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW);

describe("transport selection", () => {
  it("ChatGPT text and voice select distinct transports by capability", () => {
    const p = provider(shipped, "chatgpt");
    expect(selectTransport(p, "text_handoff")).toMatchObject({ kind: "selected", rule: "catalog_preference",
      preferenceOrigin: "base", transport: { id: "app_text_send", kind: "consumer_app_text" } });
    expect(selectTransport(p, "voice_handoff")).toMatchObject({ kind: "selected",
      transport: { id: "app_voice", kind: "consumer_app_voice" } });
  });

  it("two eligible text transports: the catalog preference decides, not array order", () => {
    for (const id of ["claude", "perplexity", "grok", "deepseek"]) {
      expect(selectTransport(provider(shipped, id), "text_handoff")).toMatchObject({ kind: "selected",
        rule: "catalog_preference", transport: { id: "app_text_send" } });
    }
    // Reversing the base array does not change the answer.
    const reversed: BaseCatalog = { ...SHIPPED_CATALOG, providers: SHIPPED_CATALOG.providers.map((p) =>
      ({ ...p, transports: [...p.transports].reverse() })) };
    expect(selectTransport(provider(catalog({}, {}, reversed), "claude"), "text_handoff"))
      .toMatchObject({ transport: { id: "app_text_send" } });
  });

  it("without a preference, several eligible candidates are refused as ambiguous", () => {
    const noPref: BaseCatalog = { ...SHIPPED_CATALOG, providers: SHIPPED_CATALOG.providers.map((p): ProviderDefinition =>
      ({ ...p, preferredTransports: undefined })) };
    const cat = catalog({}, {}, noPref);
    expect(selectTransport(provider(cat, "claude"), "text_handoff")).toEqual({ kind: "ambiguous_transport",
      candidates: ["app_text_process", "app_text_send"] });
    // A single candidate needs no preference.
    expect(selectTransport(provider(cat, "gemini"), "text_handoff")).toMatchObject({ kind: "selected", rule: "only_eligible" });
  });

  it("a user steers selection by disabling the preferred transport", () => {
    const cat = catalog({ claude: setTransportToggle(emptyPatch(), "app_text_send", "enabled", "disabled") });
    expect(selectTransport(provider(cat, "claude"), "text_handoff")).toMatchObject({ kind: "selected",
      rule: "only_eligible", transport: { id: "app_text_process" } });
  });

  it("disabled provider, disabled/marked transports and missing capability are refused", () => {
    const cat = catalog({
      claude: setProviderToggle(emptyPatch(), "enabled", "disabled"),
      gemini: setTransportToggle(emptyPatch(), "app_text_send", "enabled", "disabled"),
      grok: setTransportMarkedUnavailable(setTransportToggle(emptyPatch(), "app_text_process", "enabled", "disabled"),
        "app_text_send", { note: "broken" }),
    });
    expect(selectTransport(provider(cat, "claude"), "text_handoff")).toMatchObject({ kind: "provider_blocked" });
    expect(selectTransport(provider(cat, "gemini"), "text_handoff")).toMatchObject({ kind: "no_eligible_transport" });
    expect(selectTransport(provider(cat, "grok"), "text_handoff")).toMatchObject({ kind: "no_eligible_transport" });
    expect(selectTransport(provider(shipped, "claude"), "voice_handoff")).toEqual({ kind: "no_transport_for_capability" });
  });

  it("a preference naming a missing or wrong-kind transport is no preference", () => {
    const bad: BaseCatalog = { ...SHIPPED_CATALOG, providers: SHIPPED_CATALOG.providers.map((p): ProviderDefinition =>
      p.id === "chatgpt" ? { ...p, preferredTransports: {
        text_handoff: { transportId: "app_voice", provenance: provenance("shipped", "declared") },
        voice_handoff: { transportId: "nope", provenance: provenance("shipped", "declared") } } } : p) };
    const p = provider(catalog({}, {}, bad), "chatgpt");
    expect(p.preferredTransports).toEqual({});
    expect(selectTransport(p, "text_handoff")).toMatchObject({ rule: "only_eligible", transport: { id: "app_text_send" } });
  });
});

describe("intent construction", () => {
  it("ChatGPT text: explicit-package ACTION_SEND, text/plain, payload in EXTRA_TEXT", () => {
    const p = provider(shipped, "chatgpt");
    const t = p.transports.find((x) => x.id === "app_text_send")!;
    expect(planHandoffIntent(p, t, "text_handoff", "explain this")).toEqual({ kind: "planned", plan: {
      packageSource: "transport", packageOrigin: "base", carriesPayload: true,
      intent: { action: ANDROID_INTENT_ACTIONS.SEND, packageName: "com.openai.chatgpt", mimeType: "text/plain",
        textExtra: { key: EXTRA_TEXT, value: "explain this" }, dataUri: null } } });
  });

  it("ChatGPT Voice: package-pinned ACTION_VIEW on the catalog URI, carrying no prompt", () => {
    const p = provider(shipped, "chatgpt");
    const t = p.transports.find((x) => x.id === "app_voice")!;
    // The route has no recorded package of its own, so the provider's verified package pins it.
    expect(planHandoffIntent(p, t, "voice_handoff", null)).toEqual({ kind: "planned", plan: {
      packageSource: "provider", packageOrigin: "base", carriesPayload: false,
      intent: { action: ANDROID_INTENT_ACTIONS.VIEW, packageName: "com.openai.chatgpt", mimeType: null,
        textExtra: null, dataUri: "https://chatgpt.com/voice" } } });
    expect(planHandoffIntent(p, t, "voice_handoff", "hello")).toMatchObject({ kind: "transport_unsupported" });
  });

  it("no package identity anywhere: target_not_configured, never a broad intent", () => {
    for (const id of ["claude", "gemini", "perplexity", "grok", "deepseek"]) {
      const p = provider(shipped, id);
      const t = p.transports.find((x) => x.id === "app_text_send")!;
      expect(planHandoffIntent(p, t, "text_handoff", "hi")).toEqual({ kind: "target_not_configured", missing: "package" });
    }
  });

  it("a user-configured package (transport or provider) becomes the pinned target", () => {
    const cat = catalog({
      claude: setTransportValue(emptyPatch(), "app_text_process", "packageName", "com.anthropic.claude"),
      perplexity: setProviderValue(emptyPatch(), "androidPackage", "ai.perplexity.app.android"),
    });
    const c = provider(cat, "claude");
    expect(planHandoffIntent(c, c.transports.find((x) => x.id === "app_text_process")!, "text_handoff", "hi"))
      .toMatchObject({ kind: "planned", plan: { packageSource: "transport", packageOrigin: "user_override",
        intent: { action: ANDROID_INTENT_ACTIONS.PROCESS_TEXT, packageName: "com.anthropic.claude",
          textExtra: { key: EXTRA_PROCESS_TEXT, value: "hi" } } } });
    const px = provider(cat, "perplexity");
    expect(planHandoffIntent(px, px.transports[0], "text_handoff", "hi")).toMatchObject({ kind: "planned",
      plan: { packageSource: "provider", packageOrigin: "user_override", intent: { packageName: "ai.perplexity.app.android" } } });
  });

  it("re-validates what the catalog validated: malformed package, non-https URI, wrong MIME, prompt unsupported", () => {
    const base = provider(shipped, "chatgpt");
    const send = base.transports.find((x) => x.id === "app_text_send")!;
    const voice = base.transports.find((x) => x.id === "app_voice")!;
    const fact = <T>(v: T) => ({ fact: known(v, provenance("custom", "declared")), origin: "custom" as const, base: null });
    const badPkg = { ...send, intent: { ...send.intent!, packageName: fact("not a package; rm -rf") } };
    expect(planHandoffIntent(base, badPkg, "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
    for (const uri of ["intent://x#Intent;end", "http://chatgpt.com/voice", "tel:123", "https://x/{prompt}", "https://u:p@x/"]) {
      const v = { ...voice, intent: { ...voice.intent!, dataUri: fact(uri) } };
      expect({ uri, r: planHandoffIntent(base, v, "voice_handoff", null).kind }).toEqual({ uri, r: "transport_unsupported" });
    }
    const noUri = { ...voice, intent: { ...voice.intent!, dataUri: { ...fact(""), fact: unknownFact<string>(provenance("custom", "unknown")) } } };
    expect(planHandoffIntent(base, noUri, "voice_handoff", null)).toEqual({ kind: "target_not_configured", missing: "uri" });
    const html = { ...send, intent: { ...send.intent!, mimeType: fact("text/html") } };
    expect(planHandoffIntent(base, html, "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
    const noPrompt = { ...send, facts: { ...send.facts, prompt: fact("unsupported" as const) } };
    expect(planHandoffIntent(base, noPrompt, "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
  });

  it("an action outside the kind's closed table, or the wrong capability, is refused", () => {
    const p = provider(shipped, "chatgpt");
    const send = p.transports.find((x) => x.id === "app_text_send")!;
    const asView = { ...send, intent: { ...send.intent!, action: ANDROID_INTENT_ACTIONS.VIEW } };
    expect(planHandoffIntent(p, asView, "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
    const asCall = { ...send, intent: { ...send.intent!, action: "android.intent.action.CALL" as never } };
    expect(planHandoffIntent(p, asCall, "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
    expect(planHandoffIntent(p, send, "voice_handoff", null)).toMatchObject({ kind: "transport_unsupported" });
  });

  it("HTTP/API transports are never executed by this path", () => {
    const lan = parseCustomProvider(customProviderFromTemplate("openai_compatible_api",
      { id: "lan", displayName: "LAN", url: "http://192.168.1.2:8080" }));
    const p = provider(catalog({}, { customProviders: [{ ok: true, record: lan }] }), "lan");
    expect(selectTransport(p, "text_handoff")).toEqual({ kind: "no_transport_for_capability" });
    expect(planHandoffIntent(p, p.transports[0], "text_handoff", "x")).toMatchObject({ kind: "transport_unsupported" });
  });

  it("a custom app-handoff provider builds the same explicit-package SEND", () => {
    const mine = parseCustomProvider(customProviderFromTemplate("android_app_handoff",
      { id: "myai", displayName: "My AI", packageName: "com.example.myai" }));
    const p = provider(catalog({}, { customProviders: [{ ok: true, record: mine }] }), "myai");
    const sel = selectTransport(p, "text_handoff");
    expect(sel).toMatchObject({ kind: "selected", rule: "only_eligible" });
    if (sel.kind !== "selected") throw new Error();
    expect(planHandoffIntent(p, sel.transport, "text_handoff", "hello")).toMatchObject({ kind: "planned",
      plan: { packageSource: "transport", packageOrigin: "custom",
        intent: { action: ANDROID_INTENT_ACTIONS.SEND, packageName: "com.example.myai", mimeType: "text/plain" } } });
  });

  it("the target key ignores the payload but sees every target field", () => {
    const p = provider(shipped, "chatgpt");
    const t = p.transports.find((x) => x.id === "app_text_send")!;
    const a = planHandoffIntent(p, t, "text_handoff", "one");
    const b = planHandoffIntent(p, t, "text_handoff", "two");
    if (a.kind !== "planned" || b.kind !== "planned") throw new Error();
    expect(intentTargetKey(a.plan.intent)).toBe(intentTargetKey(b.plan.intent));
    expect(intentTargetKey({ ...a.plan.intent, packageName: "com.other" })).not.toBe(intentTargetKey(a.plan.intent));
  });
});
