// Ownership of pending handoff questions through the real service: chat- and assistant-owned
// requests coexist, an assistant request moves to a conversation intact, and "don't ask again"
// writes the catalog policy rather than a second preference.

jest.mock("../../storage/database", () => ({ getMessages: jest.fn(async () => []), getConfig: jest.fn() }));
jest.mock("../../frontier/catalog-store", () => ({
  getEffectiveCatalog: jest.fn(),
  editProviderOverride: jest.fn(async () => ({ version: 1 })),
  readCustomProvider: jest.fn(async () => null),
  updateCustomProvider: jest.fn(async () => ({})),
}));

import { editProviderOverride, readCustomProvider, updateCustomProvider } from "../../frontier/catalog-store";
import { emptyPatch } from "../../frontier/overrides";
import { parseCustomProvider } from "../../frontier/records";
import { EMPTY_OVERLAY, resolveCatalog, type CatalogOverlay } from "../../frontier/resolver";
import { SHIPPED_CATALOG } from "../../frontier/shipped-catalog";
import { customProviderFromTemplate } from "../../frontier/templates";
import type { HandoffPorts } from "../executor";
import {
  __setHandoffServiceForTests,
  cancelHandoffsAwaitingUser,
  confirmHandoff,
  confirmHandoffAndStopAsking,
  openHandoffQuestionFor,
  reevaluateHeldHandoffs,
  transferHandoffToChat,
  tryExplicitProviderHandoff,
} from "../service";
import { handoffTraces, __resetHandoffTracesForTests } from "../trace";

const NOW = Date.parse("2026-10-29T16:18:48Z");
const CHAT = { surface: "chat" as const, conversationId: "conv-a", messageId: "m-a" };
const ASSIST = { surface: "assist" as const, conversationId: "assist-session:41", messageId: null };
const actor = (o: { surface: "chat" | "assist"; conversationId: string | null }) =>
  ({ surface: o.surface, conversationId: o.conversationId });

let launches = 0;
function ports(overlay: CatalogOverlay = EMPTY_OVERLAY): HandoffPorts {
  let n = 0;
  return {
    now: () => NOW, newId: () => `p${++n}`,
    catalog: async () => resolveCatalog(SHIPPED_CATALOG, overlay, NOW),
    launcherAvailable: () => true,
    launch: async () => { launches++; return { kind: "launched", preflight: "resolvable" }; },
    lockState: async () => "unlocked", foregroundEligible: async () => true, originStillValid: async () => true,
  };
}
let restore = () => {};
beforeEach(() => { launches = 0; jest.clearAllMocks(); __resetHandoffTracesForTests(); restore = __setHandoffServiceForTests({ ports: ports() }); });
afterEach(() => restore());

describe("independent owners", () => {
  it("an unanswered chat question and a later assistant question coexist; neither answers the other", async () => {
    const chat = await tryExplicitProviderHandoff("Ask ChatGPT. This is a LODNARB handoff test too.", "en", CHAT);
    const assist = await tryExplicitProviderHandoff("Ask ChatGPT. Hey, how's it going?", "en", ASSIST);
    expect([chat!.status, assist!.status]).toEqual(["confirmation_required", "confirmation_required"]);
    expect(chat!.pendingId).not.toBe(assist!.pendingId);

    expect((await confirmHandoff(chat!.pendingId!, actor(ASSIST), "en")).status).toBe("not_owner");
    expect((await confirmHandoff(assist!.pendingId!, actor(CHAT), "en")).status).toBe("not_owner");
    // Leaving the chat touches only the chat's own question.
    expect(cancelHandoffsAwaitingUser(actor(CHAT))).toBe(1);
    expect((await confirmHandoff(assist!.pendingId!, actor(ASSIST), "en")).status).toBe("launched");
    expect(launches).toBe(1);
  });
});

describe("Open chat transfer", () => {
  it("moves the SAME request to the conversation; it dispatches once, only for its new owner", async () => {
    const r = await tryExplicitProviderHandoff("Ask ChatGPT. hi", "en", ASSIST);
    const to = { surface: "chat" as const, conversationId: "conv-new", messageId: "user-1" };
    expect(transferHandoffToChat(r!.pendingId!, actor(ASSIST), to, "lodnarb-1")).toBe(true);
    expect(openHandoffQuestionFor(actor(to))).toEqual({ pendingId: r!.pendingId, promptMessageId: "lodnarb-1" });
    expect(openHandoffQuestionFor(actor(ASSIST))).toBeNull();
    expect((await confirmHandoff(r!.pendingId!, actor(ASSIST), "en")).status).toBe("not_owner");
    expect((await confirmHandoff(r!.pendingId!, actor(to), "en")).status).toBe("launched");
    expect((await confirmHandoff(r!.pendingId!, actor(to), "en")).status).toBe("not_pending");
    expect(launches).toBe(1);
    expect(handoffTraces().some((e) => e.event === "owner_transferred")).toBe(true);
  });

  it("only the current owner can transfer, and only while the question is open", async () => {
    const r = await tryExplicitProviderHandoff("Ask ChatGPT. hi", "en", ASSIST);
    const to = { surface: "chat" as const, conversationId: "conv-new", messageId: "u" };
    expect(transferHandoffToChat(r!.pendingId!, actor(CHAT), to, "v")).toBe(false);
    await confirmHandoff(r!.pendingId!, actor(ASSIST), "en");
    expect(transferHandoffToChat(r!.pendingId!, actor(ASSIST), to, "v")).toBe(false);
  });
});

describe("Open chat transfer of a HELD request (lock screen)", () => {
  it("a confirmed request waiting for the device moves intact and still dispatches once, for its new owner", async () => {
    let lock: "locked" | "unlocked" = "locked";
    restore();
    restore = __setHandoffServiceForTests({ ports: { ...ports(), lockState: async () => lock } });
    const LOCK = { surface: "assist" as const, conversationId: "lock-assist:3", messageId: null };
    const r = await tryExplicitProviderHandoff("Ask ChatGPT. hi", "en", LOCK);
    expect((await confirmHandoff(r!.pendingId!, actor(LOCK), "en")).status).toBe("pending_unlock");
    const to = { surface: "chat" as const, conversationId: "conv-lock", messageId: "u-1" };
    expect(transferHandoffToChat(r!.pendingId!, actor(LOCK), to, "a-1")).toBe(true);
    // Not a question any more: nothing to show a card for, nothing to cancel by leaving.
    expect(openHandoffQuestionFor(actor(to))).toBeNull();
    expect(cancelHandoffsAwaitingUser(actor(to))).toBe(0);
    lock = "unlocked";
    const settled = await reevaluateHeldHandoffs("foreground", "en");
    await reevaluateHeldHandoffs("foreground", "en");
    expect(launches).toBe(1);
    expect(settled[0]).toMatchObject({ status: "launched", origin: to });
    // Moved once: the old owner cannot move it again.
    expect(transferHandoffToChat(r!.pendingId!, actor(LOCK), to, "a-1")).toBe(false);
  });
});

describe("don't ask again", () => {
  it("writes requireConfirmation=disabled for THIS shipped transport, then sends once", async () => {
    const r = await tryExplicitProviderHandoff("Open ChatGPT Voice", "en", CHAT);
    const done = await confirmHandoffAndStopAsking(r!.pendingId!, actor(CHAT), "en");
    expect(done.status).toBe("launched");
    expect(launches).toBe(1);
    const edit = (editProviderOverride as jest.Mock).mock.calls[0];
    expect(edit[0]).toBe("chatgpt");
    expect(edit[1](emptyPatch())).toEqual({ version: 1, transports: { app_voice: { requireConfirmation: "disabled" } } });
    expect(handoffTraces().find((e) => e.event === "confirmation_policy_changed")?.detail)
      .toMatchObject({ requireConfirmation: false, source: "dont_ask_again", scope: "transport" });
  });

  it("edits a user-created provider's own record instead of an override", async () => {
    const mine = parseCustomProvider(customProviderFromTemplate("android_app_handoff",
      { id: "myai", displayName: "My AI", packageName: "com.example.myai" }));
    restore(); restore = __setHandoffServiceForTests({ ports: ports({ ...EMPTY_OVERLAY, customProviders: [{ ok: true, record: mine }] }) });
    (readCustomProvider as jest.Mock).mockResolvedValueOnce(mine);
    const r = await tryExplicitProviderHandoff("Ask myai hello", "en", CHAT);
    await confirmHandoffAndStopAsking(r!.pendingId!, actor(CHAT), "en");
    expect(editProviderOverride).not.toHaveBeenCalled();
    expect((updateCustomProvider as jest.Mock).mock.calls[0][0].transports[0].requireConfirmation).toBe(false);
  });

  it("another owner's tap writes nothing", async () => {
    const r = await tryExplicitProviderHandoff("Ask ChatGPT. hi", "en", CHAT);
    expect((await confirmHandoffAndStopAsking(r!.pendingId!, actor(ASSIST), "en")).status).toBe("not_owner");
    expect(editProviderOverride).not.toHaveBeenCalled();
    expect(launches).toBe(0);
  });
});
