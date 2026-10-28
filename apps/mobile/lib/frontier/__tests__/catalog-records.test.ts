// Schema policy for the frontier catalog's user layer: strict, closed, fail-closed.

import {
  CatalogError,
  isEmptyPatch,
  parseCustomModel,
  parseCustomProvider,
  parseProviderPatch,
  type PatchBase,
} from "../records";
import { SHIPPED_CATALOG } from "../shipped-catalog";
import { CUSTOM_TEMPLATES, customModelStub, customProviderFromTemplate } from "../templates";

const chatgpt: PatchBase = { provider: SHIPPED_CATALOG.providers.find((p) => p.id === "chatgpt")!, modelIds: [] };

function issues(fn: () => unknown): string[] {
  try {
    fn();
  } catch (err) {
    if (err instanceof CatalogError) return err.issues.map((i) => `${i.path} ${i.message}`);
    throw err;
  }
  throw new Error("expected a CatalogError");
}

describe("provider patch", () => {
  it("accepts a partial patch and preserves it as a patch", () => {
    const p = parseProviderPatch({ version: 1, transports: { app_voice: { enabled: "disabled" } } }, chatgpt);
    expect(p).toEqual({ version: 1, transports: { app_voice: { enabled: "disabled" } } });
  });

  it("refuses unknown fields, unknown versions, and a stored 'inherit'", () => {
    expect(issues(() => parseProviderPatch({ version: 1, colour: "red" }, chatgpt))).toEqual(["patch.colour is not a recognised field"]);
    expect(issues(() => parseProviderPatch({ version: 2 }, chatgpt))).toEqual(["patch.version must be 1"]);
    expect(issues(() => parseProviderPatch({ version: 1, enabled: "inherit" }, chatgpt))[0]).toMatch(/patch.enabled must be one of enabled, disabled/);
    expect(issues(() => parseProviderPatch({ version: 1, transports: { app_voice: { enabled: true } } }, chatgpt))[0])
      .toMatch(/must be one of/);
  });

  it("refuses transports the base does not have, and fields that do not fit the transport kind", () => {
    expect(issues(() => parseProviderPatch({ version: 1, transports: { api: { enabled: "disabled" } } }, chatgpt)))
      .toEqual(["patch.transports.api names no transport of this provider"]);
    expect(issues(() => parseProviderPatch({ version: 1, transports: { app_text_send: { dataUri: "https://x.example" } } }, chatgpt)))
      .toEqual(["patch.transports.app_text_send.dataUri does not apply to this transport kind"]);
    expect(issues(() => parseProviderPatch({ version: 1, transports: { app_voice: { baseUrl: "https://x.example" } } }, chatgpt)))
      .toEqual(["patch.transports.app_voice.baseUrl does not apply to this transport kind"]);
  });

  it("refuses deep links that would reach a device action or an arbitrary intent", () => {
    for (const uri of ["tel:123", "sms:123", "intent://x#Intent;end", "file:///sdcard/x", "content://x", "javascript:alert(1)", "http://chatgpt.com/voice"]) {
      expect(issues(() => parseProviderPatch({ version: 1, transports: { app_voice: { dataUri: uri } } }, chatgpt)).length).toBe(1);
    }
    expect(parseProviderPatch({ version: 1, transports: { app_voice: { dataUri: "https://chatgpt.com/voice/" } } }, chatgpt))
      .toMatchObject({ transports: { app_voice: { dataUri: "https://chatgpt.com/voice/" } } });
  });

  it("isEmptyPatch treats pruned/empty sub-objects as no override", () => {
    expect(isEmptyPatch({ version: 1 })).toBe(true);
    expect(isEmptyPatch({ version: 1, transports: { app_voice: {} } })).toBe(true);
    expect(isEmptyPatch({ version: 1, enabled: "disabled" })).toBe(false);
  });
});

describe("custom provider records", () => {
  it("every template produces a valid record once its required input is supplied", () => {
    for (const t of CUSTOM_TEMPLATES) {
      const input = { id: `t-${t.id.replace(/_/g, "-")}`, displayName: t.label,
        ...(t.needs === "packageName" ? { packageName: "com.example.app" } : {}),
        ...(t.needs === "url" ? { url: t.id === "deep_link" ? "myapp://ask?q={prompt}" : "https://api.example.com" } : {}) };
      expect(() => parseCustomProvider(customProviderFromTemplate(t.id, input))).not.toThrow();
    }
  });

  it("a template missing its required input is refused, not saved half-made", () => {
    expect(issues(() => parseCustomProvider(customProviderFromTemplate("android_app_handoff", { id: "app", displayName: "A" }))))
      .toContain("provider.transports[0].packageName must be an Android package name");
    expect(issues(() => parseCustomProvider(customProviderFromTemplate("openai_compatible_api", { id: "api", displayName: "A" }))))
      .toContain("provider.transports[0].baseUrl must be a non-empty string");
  });

  it("represents the full API-style metadata surface", () => {
    const r = parseCustomProvider(customProviderFromTemplate("openai_compatible_api",
      { id: "lan", displayName: "LAN", url: "http://192.168.0.5:1234" }));
    expect(r.transports[0]).toMatchObject({ kind: "custom_http", protocol: "openai_chat_completions",
      baseUrl: "http://192.168.0.5:1234", endpointPaths: { chat: "/v1/chat/completions", models: "/v1/models" },
      auth: "none", secretRef: null, response: "bidirectional_api" });
    const m = parseCustomModel({ ...customModelStub(r, { id: "qwen", displayName: "Qwen" }),
      capabilities: { streaming: true, tool_calling: false, vision: true, reasoning: true, structured_output: true } }, r);
    expect(m.capabilities).toEqual({ streaming: true, tool_calling: false, vision: true, reasoning: true, structured_output: true });
  });

  it("never stores a secret: secretRef must be null and URLs cannot carry credentials or a query", () => {
    const base = customProviderFromTemplate("openai_compatible_api", { id: "api", displayName: "A", url: "https://api.example.com" });
    const t = base.transports[0];
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, secretRef: { kind: "secure_store", refId: "k" } }] }))[0])
      .toMatch(/secretRef must be null/);
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, apiKey: "sk-123" }] })))
      .toEqual(["provider.transports[0].apiKey is not a recognised field"]);
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, baseUrl: "https://user:sk@api.example.com" }] }))[0])
      .toMatch(/credentials/);
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, baseUrl: "https://api.example.com/?key=sk" }] }))[0])
      .toMatch(/no query/);
  });

  it("an official-API transport must use https; a custom HTTP one may be cleartext (LAN)", () => {
    const base = customProviderFromTemplate("openai_compatible_api", { id: "api", displayName: "A", url: "http://10.0.0.1" });
    expect(() => parseCustomProvider(base)).not.toThrow();
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...base.transports[0], kind: "api" }] }))[0]).toMatch(/https/);
  });

  it("an intent handoff cannot claim a return channel or API auth", () => {
    const base = customProviderFromTemplate("android_app_handoff", { id: "app", displayName: "A", packageName: "com.example.a" });
    const t = base.transports[0];
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, response: "bidirectional_api" }] })))
      .toEqual(["provider.transports[0].response an intent handoff has no return channel"]);
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...t, auth: "bearer_token" }] }))[0]).toMatch(/authenticates/);
  });

  it("local_custom accepts only a loopback base URL", () => {
    const base = customProviderFromTemplate("custom_local", { id: "loc", displayName: "L" });
    expect(() => parseCustomProvider({ ...base, transports: [{ ...base.transports[0], baseUrl: "http://127.0.0.1:11434" }] })).not.toThrow();
    expect(issues(() => parseCustomProvider({ ...base, transports: [{ ...base.transports[0], baseUrl: "http://10.0.0.1" }] }))[0])
      .toMatch(/loopback/);
  });

  it("refuses unknown capabilities and modalities rather than preserving them", () => {
    const p = parseCustomProvider(customProviderFromTemplate("custom_local", { id: "loc", displayName: "L" }));
    const m = customModelStub(p, { id: "m", displayName: "M" });
    expect(issues(() => parseCustomModel({ ...m, capabilities: { telepathy: true } }, p)))
      .toEqual(["model.capabilities.telepathy is not a recognised field"]);
    expect(issues(() => parseCustomModel({ ...m, inputModalities: ["smell"] }, p))).toEqual(['model.inputModalities "smell" is not a modality']);
    expect(issues(() => parseCustomModel({ ...m, transportIds: ["nope"] }, p))).toEqual(['model.transportIds "nope" is not a transport of loc']);
  });
});
