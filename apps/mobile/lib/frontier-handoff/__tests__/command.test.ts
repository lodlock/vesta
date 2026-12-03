// The explicit-provider command parser: narrow grammar, catalog names only, payload exact.

import { emptyPatch, setProviderToggle, setProviderValue, setTransportToggle } from "../../frontier/overrides";
import { parseCustomProvider, type ProviderPatch } from "../../frontier/records";
import { EMPTY_OVERLAY, resolveCatalog, type CatalogOverlay } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { customProviderFromTemplate } from "../../frontier/templates";
import { mayBeProviderCommand, parseProviderCommand } from "../command";

const NOW = Date.parse("2026-10-28T12:00:00Z");
const shipped = resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW);

function withOverlay(patches: Record<string, ProviderPatch> = {}, extra: Partial<CatalogOverlay> = {}) {
  return resolveCatalog(SHIPPED_CATALOG, {
    overrides: new Map(Object.entries(patches).map(([id, patch]) => [id, { ok: true as const, patch, updatedAt: 1 }])),
    customProviders: extra.customProviders ?? [],
    customModels: extra.customModels ?? [],
  }, NOW);
}

const parse = (text: string, cat = shipped) => parseProviderCommand(text, cat);

describe("explicit provider command grammar", () => {
  it("Ask <provider> <request> keeps the request exactly", () => {
    expect(parse("Ask ChatGPT explain this error")).toEqual({
      kind: "request", providerId: "chatgpt", capability: "text_handoff", payload: "explain this error", syntax: "ask" });
  });

  it("colon syntax", () => {
    expect(parse("Ask ChatGPT: explain this error")).toMatchObject({ kind: "request", providerId: "chatgpt",
      payload: "explain this error", syntax: "ask_colon" });
    expect(parse("Ask Claude : review this idea")).toMatchObject({ providerId: "claude", payload: "review this idea" });
  });

  it("dictation punctuation after the name is a separator (device transcript)", () => {
    expect(parse("Ask chatgpt. This is a LODNARB handoff test.")).toEqual({ kind: "request", providerId: "chatgpt",
      capability: "text_handoff", payload: "This is a LODNARB handoff test.", syntax: "ask_punctuation" });
    expect(parse("Ask Claude, review this idea")).toMatchObject({ providerId: "claude", payload: "review this idea" });
    expect(parse("Chiedi a Gemini. Cosa significa?")).toMatchObject({ providerId: "gemini", payload: "Cosa significa?" });
    // Only a full stop/comma followed by a space or the end: a domain is not "chatgpt" + ".".
    expect(parse("Ask chatgpt.com about pricing")).toBeNull();
    expect(parse("Ask ChatGPT.")).toMatchObject({ kind: "refused", reason: "empty_payload" });
    expect(parse("Ask Claude AI. safety question")).toMatchObject({ kind: "request", payload: "safety question" });
  });

  it("preserves case, punctuation, inner whitespace and newlines of the request", () => {
    const r = parse("ask perplexity   Latest info on  X?\nAnd   cite sources.  ");
    expect(r).toMatchObject({ providerId: "perplexity", payload: "Latest info on  X?\nAnd   cite sources." });
    // "to" is part of the user's words, not command syntax; it is not stripped.
    expect(parse("Ask Gemini to summarize: this")).toMatchObject({ providerId: "gemini", payload: "to summarize: this" });
  });

  it("matches provider ids and catalog aliases case-insensitively", () => {
    expect(parse("ASK CHATGPT hi")).toMatchObject({ providerId: "chatgpt", payload: "hi" });
    expect(parse("Ask Chat GPT hi")).toMatchObject({ providerId: "chatgpt", payload: "hi" });
    expect(parse("Ask Deep  Seek hi")).toMatchObject({ providerId: "deepseek", payload: "hi" });
    expect(parse("Ask Grok what's new")).toMatchObject({ providerId: "grok" });
    expect(parse("Chiedi a Claude: rivedi questa idea")).toMatchObject({ providerId: "claude", payload: "rivedi questa idea" });
  });

  it("uses the EFFECTIVE aliases, including a user override", () => {
    const cat = withOverlay({ gemini: setProviderValue(emptyPatch(), "aliases", ["bard"]) });
    expect(parse("Ask Bard hello", cat)).toMatchObject({ providerId: "gemini", payload: "hello" });
    expect(parse("Ask Bard hello")).toBeNull();
  });

  it("an unknown provider is not a provider command, and is never fuzzy-matched", () => {
    expect(parse("Ask Copilot explain this")).toBeNull();
    expect(parse("Ask ChatGTP explain this")).toBeNull();
    expect(parse("Ask ChatGPTs opinion")).toBeNull();
  });

  it("ordinary sentences containing 'ask' do not trigger", () => {
    for (const t of ["Can you ask ChatGPT about this?", "I want to ask Claude something", "ask me anything",
      "Ask Bob about dinner", "Explain quantum mechanics", "What is the weather?", "Help me debug this"]) {
      expect({ t, r: parse(t) }).toEqual({ t, r: null });
    }
  });

  it("an empty payload is refused, never fabricated", () => {
    for (const t of ["Ask ChatGPT", "Ask ChatGPT:", "ask claude :   ", "Ask Gemini   "]) {
      expect(parse(t)).toMatchObject({ kind: "refused", reason: "empty_payload" });
    }
  });

  it("one provider under names of different lengths needs a colon to say where the request starts", () => {
    // "claude" and the alias "claude ai" both match "Claude AI safety …": refuse rather than edit the payload.
    expect(parse("Ask Claude AI safety question")).toMatchObject({ kind: "refused", reason: "ambiguous_split",
      providerId: "claude" });
    expect(parse("Ask Claude: AI safety question")).toMatchObject({ kind: "request", payload: "AI safety question" });
    expect(parse("Ask Claude AI: safety question")).toMatchObject({ kind: "request", payload: "safety question" });
  });

  it("a name that matches two different providers is ambiguous, never the first", () => {
    // Overrides are not collision-checked against other providers' aliases, so this can happen.
    const cat = withOverlay({
      gemini: setProviderValue(emptyPatch(), "aliases", ["assistant"]),
      grok: setProviderValue(emptyPatch(), "aliases", ["assistant"]),
    });
    expect(parse("Ask assistant hello", cat)).toMatchObject({ kind: "refused", reason: "ambiguous_provider",
      candidates: ["gemini", "grok"] });
    expect(parse("Open assistant Voice", cat)).toMatchObject({ kind: "refused", reason: "ambiguous_provider" });
  });

  it("Open/Launch <provider> Voice is the voice capability, with no payload", () => {
    for (const t of ["Open ChatGPT Voice", "launch chatgpt voice", "Open Chat GPT Voice.", "Apri ChatGPT Voice"]) {
      expect(parse(t)).toEqual({ kind: "request", providerId: "chatgpt", capability: "voice_handoff",
        payload: null, syntax: "open_voice" });
    }
    expect(parse("Open ChatGPT")).toBeNull();
    expect(parse("Open ChatGPT Voice and say hi")).toBeNull();
    expect(parse("Open the garage voice")).toBeNull();
  });

  it("naming is not eligibility: a disabled provider or transport still parses (the executor refuses)", () => {
    const cat = withOverlay({
      claude: setProviderToggle(emptyPatch(), "enabled", "disabled"),
      gemini: setTransportToggle(emptyPatch(), "app_text_send", "enabled", "disabled"),
    });
    expect(parse("Ask Claude hi", cat)).toMatchObject({ kind: "request", providerId: "claude" });
    expect(parse("Ask Gemini hi", cat)).toMatchObject({ kind: "request", providerId: "gemini" });
  });

  it("a custom provider resolves by its id; a shadowed one is refused as invalid", () => {
    const mine = parseCustomProvider(customProviderFromTemplate("android_app_handoff",
      { id: "myai", displayName: "My AI", packageName: "com.example.myai" }));
    const cat = withOverlay({}, { customProviders: [{ ok: true, record: mine }] });
    expect(parse("Ask myai hello", cat)).toMatchObject({ kind: "request", providerId: "myai", payload: "hello" });

    const broken = withOverlay({}, { customProviders: [{ ok: false, id: "brokenai", error: "bad row" }] });
    expect(parse("Ask brokenai hello", broken)).toMatchObject({ kind: "refused", reason: "invalid_provider",
      providerId: "brokenai", error: "bad row" });
  });

  it("the cheap gate needs no catalog", () => {
    expect(mayBeProviderCommand("Ask anything")).toBe(true);
    expect(mayBeProviderCommand("Set a timer")).toBe(false);
    expect(mayBeProviderCommand("asking")).toBe(false);
  });
});
