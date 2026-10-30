// The explicit-provider layer inside the real deterministic chain, and the authority boundary:
// a handoff is reachable only from the user's own utterance, never from a model, router or
// the Action Registry.

import * as fs from "fs";
import * as path from "path";
import { tryDeterministicAnswer, processMessage } from "../../orchestrator/orchestrator";
import { dispatchToolCall } from "../../orchestrator/tool-dispatcher";
import { MVP_TOOLS, formatToolsForPrompt } from "../../tools/tool-registry";
import { generate, isLoaded } from "../../llm/llm-engine";
import { emptyPatch, setTransportToggle } from "../../frontier/overrides";
import { EMPTY_OVERLAY, resolveCatalog } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { __setHandoffServiceForTests, deviceHandoffPorts, tryExplicitProviderHandoff } from "../service";
import type { HandoffPorts } from "../executor";
import type { HandoffOrigin } from "../pending";

jest.mock("../../llm/llm-engine", () => ({
  loadedSession: jest.fn(() => null),
  unloadModel: jest.fn(async () => ({ receipts: [], released: true, live: null })),
  userStopRequested: jest.fn(() => false),
  generate: jest.fn(),
  isLoaded: jest.fn(() => false),
}));
jest.mock("../../orchestrator/memory-manager", () => ({
  getMemoriesForPrompt: jest.fn(async () => null),
  queueMemoryExtraction: jest.fn(),
  shouldExtractMemory: jest.fn(() => false),
  cancelExtraction: jest.fn(),
}));
jest.mock("../../orchestrator/knowledge-manager", () => ({ getKnowledgeForPrompt: jest.fn(async () => null) }));
jest.mock("../../orchestrator/session-warmer", () => ({ schedulePrefixPersist: jest.fn() }));
jest.mock("../../storage/database", () => ({ getConfig: jest.fn(async () => "false"), getMessages: jest.fn(async () => []) }));
jest.mock("../../native/system-actions", () => ({
  setAlarm: jest.fn(async () => ({ success: true, message: "alarm set" })),
  setTimer: jest.fn(async () => ({ success: true, message: "timer set" })),
  createEvent: jest.fn(),
  navigateTo: jest.fn(),
}));
jest.mock("../../native/reminders", () => ({ scheduleReminder: jest.fn() }));
jest.mock("../../native/contacts", () => ({ searchContacts: jest.fn(), resolveContactNumber: jest.fn(),
  unresolvedContactMessage: jest.fn(() => ({ message: "", error: "" })) }));
jest.mock("../../native/communication", () => ({ makeCall: jest.fn(), sendSms: jest.fn() }));
jest.mock("../../native/calendar", () => ({ getCalendarEvents: jest.fn() }));
jest.mock("../../orchestrator/document-retriever", () => ({ queryDocuments: jest.fn() }));

import { setAlarm } from "../../native/system-actions";

const NOW = new Date("2026-10-28T12:00:00Z");
const CHAT: HandoffOrigin = { surface: "chat", conversationId: "c1", messageId: "m1" };

function fakePorts(over: Partial<HandoffPorts> = {}): HandoffPorts & { launch: jest.Mock; catalog: jest.Mock } {
  let n = 0;
  return {
    now: () => NOW.getTime(),
    newId: () => `p${++n}`,
    catalog: jest.fn(async () => resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW.getTime())),
    launcherAvailable: () => true,
    launch: jest.fn(async () => ({ kind: "launched" as const, preflight: "resolvable" as const })),
    lockState: async () => "unlocked" as const,
    foregroundEligible: async () => true,
    originStillValid: async () => true,
    ...over,
  } as HandoffPorts & { launch: jest.Mock; catalog: jest.Mock };
}

let restore: () => void = () => {};
afterEach(() => restore());

describe("the explicit-provider deterministic layer", () => {
  it("answers 'Ask ChatGPT …' without a model, holding a confirmation", async () => {
    const ports = fakePorts();
    restore = __setHandoffServiceForTests({ ports });
    const r = await tryDeterministicAnswer("Ask ChatGPT explain this error", "en", NOW, true, null, CHAT);
    expect(r?.resume).toBeUndefined();
    expect(r?.clarification).toBeUndefined();
    expect(r?.response).toMatchObject({ type: "text", handoff: { status: "confirmation_required",
      pendingId: "p1", awaitingConfirmation: true } });
    expect(generate).not.toHaveBeenCalled();
    expect(ports.launch).not.toHaveBeenCalled();
  });

  it("'Ask ChatGPT to set an alarm' is a request FOR ChatGPT, not a scheduling command", async () => {
    restore = __setHandoffServiceForTests({ ports: fakePorts() });
    const r = await tryDeterministicAnswer("Ask ChatGPT to set an alarm at 7am", "en", NOW, false, null, CHAT);
    expect(r?.response).toMatchObject({ type: "text", handoff: { status: "confirmation_required" } });
    expect(setAlarm).not.toHaveBeenCalled();
  });

  it("abandonment still wins", async () => {
    const ports = fakePorts();
    restore = __setHandoffServiceForTests({ ports });
    const r = await tryDeterministicAnswer("Ask ChatGPT explain this, actually cancel", "en", NOW, true, null, CHAT);
    expect(r?.response).toMatchObject({ type: "text" });
    expect((r?.response as { handoff?: unknown }).handoff).toBeUndefined();
    expect(ports.catalog).not.toHaveBeenCalled();
  });

  it("generic requests never enter, and never read the catalog", async () => {
    const ports = fakePorts();
    restore = __setHandoffServiceForTests({ ports });
    for (const t of ["Explain quantum mechanics", "What is the weather?", "Help me debug this"]) {
      expect(await tryExplicitProviderHandoff(t, "en", CHAT)).toBeNull();
    }
    expect(ports.catalog).not.toHaveBeenCalled();
    // An unknown name reads the catalog and steps aside.
    expect(await tryExplicitProviderHandoff("Ask Bob about dinner", "en", CHAT)).toBeNull();
  });

  it("without an owner the layer does not run", async () => {
    const ports = fakePorts();
    restore = __setHandoffServiceForTests({ ports });
    expect(await tryDeterministicAnswer("Ask ChatGPT hi", "en", NOW, true)).toBeNull();
    expect(ports.catalog).not.toHaveBeenCalled();
  });

  it("a waived confirmation launches through the generic executor", async () => {
    const cat = resolveCatalog(SHIPPED_CATALOG, { ...EMPTY_OVERLAY, overrides: new Map([["chatgpt", { ok: true as const,
      patch: setTransportToggle(emptyPatch(), "app_text_send", "requireConfirmation", "disabled"), updatedAt: 1 }]]) },
      NOW.getTime());
    const ports = fakePorts({ catalog: jest.fn(async () => cat) });
    restore = __setHandoffServiceForTests({ ports });
    const r = await tryDeterministicAnswer("Ask ChatGPT hi", "en", NOW, true, null, CHAT);
    expect(r?.response).toMatchObject({ handoff: { status: "launched", awaitingConfirmation: false } });
    expect(ports.launch).toHaveBeenCalledTimes(1);
  });

  it("an unreadable catalog refuses deterministically instead of handing the text to a model", async () => {
    restore = __setHandoffServiceForTests({ ports: fakePorts({ catalog: jest.fn(async () => { throw new Error("db"); }) }) });
    const r = await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT);
    expect(r).toMatchObject({ status: "catalog_unavailable", pendingId: null });
  });

  it("processMessage answers the command with no model loaded", async () => {
    restore = __setHandoffServiceForTests({ ports: fakePorts() });
    (isLoaded as jest.Mock).mockReturnValue(false);
    const res = await processMessage("Open ChatGPT Voice", [], "en", undefined, undefined, NOW,
      { conversationId: "c1", messageId: "m1" });
    expect(res).toMatchObject({ type: "text", handoff: { status: "confirmation_required" } });
    expect(generate).not.toHaveBeenCalled();
  });
});

describe("device ports without the native module (this test runtime) fail closed", () => {
  it("no launcher, lock state unknown, not foreground-eligible — never assumed usable", async () => {
    const p = deviceHandoffPorts();
    expect(p.launcherAvailable()).toBe(false);
    expect(await p.lockState()).toBe("unknown");
    expect(await p.foregroundEligible()).toBe(false);
    expect(await p.launch({ action: "android.intent.action.SEND", packageName: "com.openai.chatgpt", mimeType: "text/plain",
      textExtra: { key: "android.intent.extra.TEXT", value: "hi" }, dataUri: null }))
      .toMatchObject({ kind: "failed", errorClass: "bridge_error" });
  });

  it("so every explicit handoff ends as handoff_unavailable, after real resolution", async () => {
    restore = __setHandoffServiceForTests({ ports: { ...deviceHandoffPorts(),
      catalog: async () => resolveCatalog(SHIPPED_CATALOG, EMPTY_OVERLAY, NOW.getTime()) } });
    expect(await tryExplicitProviderHandoff("Ask ChatGPT hi", "en", CHAT)).toMatchObject({ status: "handoff_unavailable" });
    // Package identity is checked first: an unconfigured provider says so rather than "unavailable".
    expect(await tryExplicitProviderHandoff("Ask Claude hi", "en", CHAT)).toMatchObject({ status: "target_not_configured" });
  });
});

describe("authority boundary", () => {
  it("no handoff tool exists in the Action Registry or the model's tool prompt", () => {
    expect(MVP_TOOLS.map((t) => t.name).filter((n) => /handoff|provider|frontier|chatgpt/i.test(n))).toEqual([]);
    for (const lang of ["en", "it"] as const) {
      expect(formatToolsForPrompt(lang)).not.toMatch(/handoff|ChatGPT|Perplexity|frontier/i);
    }
  });

  it("the dispatcher refuses a model-proposed handoff as an unknown tool", async () => {
    const r = await dispatchToolCall("provider_handoff", { provider: "chatgpt", text: "hi" }, "en");
    expect(r).toMatchObject({ success: false, error: expect.stringMatching(/not registered|Unknown tool/) });
  });

  // The three user surfaces: chat, the assistant overlay, and the lock-screen surface (its
  // Confirm/Cancel buttons; its headless boot only installs the device observers).
  it("only the orchestrator's deterministic layer and the user surfaces reach the handoff service", () => {
    const root = path.resolve(__dirname, "../../..");
    const offenders: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, e.name);
        if (e.isDirectory()) {
          if (!["node_modules", "android", "__tests__", "frontier-handoff", ".expo"].includes(e.name)) walk(full);
        } else if (/\.(ts|tsx)$/.test(e.name) && /frontier-handoff\/(service|executor)/.test(fs.readFileSync(full, "utf8"))) {
          offenders.push(path.relative(root, full).replace(/\\/g, "/"));
        }
      }
    };
    walk(path.join(root, "lib"));
    walk(path.join(root, "app"));
    walk(path.join(root, "components"));
    expect(offenders.sort()).toEqual(["lib/lockscreen/headless.ts", "lib/lockscreen/locked-turn.ts",
      "lib/orchestrator/orchestrator.ts", "lib/store/assist-store.ts", "lib/store/chat-store.ts"]);
  });

  it("the handoff modules import no dispatcher, tool registry, router or guards; only the service reaches native", () => {
    const dir = path.resolve(__dirname, "..");
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".ts"))) {
      const src = fs.readFileSync(path.join(dir, f), "utf8");
      const natives = [...src.matchAll(/from\s+"([^"]*native\/[^"]*)"/g)].map((m) => m[1]);
      expect({ f, bad: /from\s+"[^"]*(tool-registry|tool-dispatcher|lib\/router|\.\.\/router|guards)/.test(src) })
        .toEqual({ f, bad: false });
      expect({ f, natives }).toEqual({ f, natives: f === "service.ts" ? ["../native/provider-handoff"] : [] });
    }
  });
});
