// Lock-screen policy: capability floors are hard, user choices can only tighten (or relax down
// to the floor), unreadable choices never relax anything, a choice that is not implemented is
// never offered or honoured, and the dispatcher's gate decides from LODNARB's own tool table.
// Plus the native lock-screen surface itself, asserted on its source.

import * as fs from "fs";
import * as path from "path";
import { MVP_TOOLS } from "../../tools/tool-registry";
import {
  LOCK_CAPABILITIES,
  LOCK_CAPABILITY_SPECS,
  allowedPolicies,
  lockAdmission,
  lockCapabilityForTool,
  parseLockOverrides,
  resolveLockPolicy,
  withLockOverride,
} from "../policy";
import { dispatchToolCall } from "../../orchestrator/tool-dispatcher";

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

import { setTimer } from "../../native/system-actions";
import { sendSms } from "../../native/communication";

describe("resolution", () => {
  it("defaults", () => {
    expect(resolveLockPolicy("timers_alarms")).toMatchObject({ policy: "allow_locked", origin: "default" });
    expect(resolveLockPolicy("general_questions").policy).toBe("allow_locked_redacted");
    expect(resolveLockPolicy("provider_handoff").policy).toBe("defer_until_unlock");
    expect(resolveLockPolicy("private_actions").policy).toBe("require_unlock");
    expect(resolveLockPolicy("lodnarb_app").policy).toBe("require_unlock");
  });

  it("a user may make anything stricter", () => {
    expect(resolveLockPolicy("timers_alarms", { timers_alarms: "require_unlock" }))
      .toEqual({ capability: "timers_alarms", policy: "require_unlock", origin: "user", clampedToFloor: false });
    expect(resolveLockPolicy("timers_alarms", { timers_alarms: "allow_locked_redacted" }).policy).toBe("allow_locked_redacted");
    expect(resolveLockPolicy("provider_handoff", { provider_handoff: "require_unlock" }).policy).toBe("require_unlock");
  });

  it("a user may relax an eligible capability down to its floor", () => {
    expect(resolveLockPolicy("general_questions", { general_questions: "allow_locked" }).policy).toBe("allow_locked");
  });

  it("a hard requirement cannot be weakened by a user override", () => {
    expect(resolveLockPolicy("provider_handoff", { provider_handoff: "allow_locked" }))
      .toMatchObject({ policy: "defer_until_unlock", clampedToFloor: true });
    expect(resolveLockPolicy("private_actions", { private_actions: "allow_locked" }))
      .toMatchObject({ policy: "require_unlock", clampedToFloor: true });
    expect(resolveLockPolicy("lodnarb_app", { lodnarb_app: "allow_locked_redacted" }).policy).toBe("require_unlock");
  });

  it("a stored choice that is not implemented resolves to the next stricter one that is", () => {
    // There is no deferred device action: a timer set minutes late is a different timer.
    expect(resolveLockPolicy("timers_alarms", { timers_alarms: "defer_until_unlock" }).policy).toBe("require_unlock");
    expect(resolveLockPolicy("general_questions", { general_questions: "defer_until_unlock" }).policy).toBe("require_unlock");
  });

  it("settings offer only implemented choices at or above the floor; writing anything else is refused", () => {
    expect(allowedPolicies("provider_handoff")).toEqual(["defer_until_unlock", "require_unlock"]);
    expect(allowedPolicies("private_actions")).toEqual(["require_unlock"]);
    expect(allowedPolicies("lodnarb_app")).toEqual(["require_unlock"]);
    expect(allowedPolicies("timers_alarms")).toEqual(["allow_locked", "allow_locked_redacted", "require_unlock"]);
    expect(allowedPolicies("general_questions")).toEqual(["allow_locked", "allow_locked_redacted", "require_unlock"]);
    expect(() => withLockOverride({}, "provider_handoff", "allow_locked")).toThrow(/floor/);
    expect(() => withLockOverride({}, "timers_alarms", "defer_until_unlock")).toThrow(/not implemented/);
    expect(withLockOverride({ timers_alarms: "require_unlock" }, "timers_alarms", null)).toEqual({});
  });

  it("unreadable or unknown stored choices are dropped — which can only return to the default", () => {
    expect(parseLockOverrides("{not json")).toEqual({});
    expect(parseLockOverrides(JSON.stringify({ timers_alarms: "maybe", bogus: "allow_locked",
      provider_handoff: "require_unlock" }))).toEqual({ provider_handoff: "require_unlock" });
    expect(parseLockOverrides("[1,2]")).toEqual({});
    // Even a stored relaxation below a floor is clamped at resolution.
    expect(resolveLockPolicy("private_actions", parseLockOverrides(JSON.stringify({ private_actions: "allow_locked" }))).policy)
      .toBe("require_unlock");
  });

  it("every default is implemented and no weaker than its floor", () => {
    for (const c of LOCK_CAPABILITIES) {
      const s = LOCK_CAPABILITY_SPECS[c];
      expect({ c, ok: allowedPolicies(c).includes(s.default) }).toEqual({ c, ok: true });
      expect({ c, unlock: s.supported.includes("require_unlock") }).toEqual({ c, unlock: true });
    }
  });
});

describe("Action Registry classification", () => {
  it("is conservative: only plainly harmless tools are lock-eligible; anything unknown requires unlock", () => {
    const eligible = MVP_TOOLS.map((t) => t.name).filter((n) => resolveLockPolicy(lockCapabilityForTool(n)).policy !== "require_unlock");
    expect(eligible.sort()).toEqual(["general_chat", "get_time", "set_alarm", "set_timer"]);
    for (const sensitive of ["send_sms", "make_call", "search_contacts", "get_calendar_events", "set_reminder",
      "create_event", "query_document", "navigate_to", "some_future_tool", "__proto__", "constructor"]) {
      expect({ sensitive, p: resolveLockPolicy(lockCapabilityForTool(sensitive)).policy })
        .toEqual({ sensitive, p: "require_unlock" });
      expect(lockAdmission(sensitive, { overrides: {} })).toMatchObject({ executable: false });
    }
  });

  it("no override can make a private tool executable while locked", () => {
    const everything = Object.fromEntries(LOCK_CAPABILITIES.map((c) => [c, "allow_locked"]));
    expect(lockAdmission("send_sms", { overrides: parseLockOverrides(JSON.stringify(everything)) }))
      .toMatchObject({ executable: false, escalation: { capability: "private_actions", policy: "require_unlock" } });
  });
});

describe("the dispatcher's lock gate", () => {
  beforeEach(() => jest.clearAllMocks());

  it("refuses a held tool before anything runs, with an escalation", async () => {
    const r = await dispatchToolCall("send_sms", { contact: "Irene", text: "hi" }, "en",
      { source: "model", utterance: "text Irene hi", lang: "en" }, { overrides: {} });
    expect(r).toMatchObject({ success: false, lockEscalation: { tool: "send_sms", policy: "require_unlock" } });
    expect(sendSms).not.toHaveBeenCalled();
  });

  it("runs an allowed tool through the ordinary validation (a malformed call is still refused)", async () => {
    const bad = await dispatchToolCall("set_timer", {}, "en", { source: "parser", utterance: "set a timer", lang: "en" },
      { overrides: {} });
    expect(bad).toMatchObject({ success: false, message: "Invalid parameters" });
    expect(bad.lockEscalation).toBeUndefined();
    expect(setTimer).not.toHaveBeenCalled();
  });

  it("without a gate (an unlocked surface) nothing changes", async () => {
    const r = await dispatchToolCall("set_timer", { minutes: 5 }, "en",
      { source: "parser", utterance: "set a timer for 5 minutes", lang: "en" });
    expect(r.lockEscalation).toBeUndefined();
    expect(setTimer).toHaveBeenCalledTimes(1);
  });
});

describe("native lock-screen surface (source)", () => {
  const MOBILE = path.resolve(__dirname, "../../..");
  const DIR = path.join(MOBILE, "native/android/src/main/java/com/postcog/lodnarb");
  const voice = fs.readFileSync(path.join(DIR, "LodnarbVoiceActivity.kt"), "utf8");
  const bridge = fs.readFileSync(path.join(DIR, "LodnarbLockAssist.kt"), "utf8");
  const body = (name: string, until: string) => voice.slice(voice.indexOf(name), voice.indexOf(until, voice.indexOf(name)));

  it("only the assistant invocation may show over the keyguard, and it never turns the screen on", () => {
    expect(voice).toMatch(/if \(fromAssistant && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.O_MR1\) \{\s*setShowWhenLocked\(true\)/);
    expect(voice).not.toMatch(/setTurnScreenOn|turnScreenOn\s*=|FLAG_TURN_SCREEN_ON/);
  });

  it("while the keyguard shows, the transcript goes to the lock-screen turn — not to the app", () => {
    const result = body("override fun onActivityResult", "private fun keyguardShowing");
    const lockedBranch = result.slice(result.indexOf("if (keyguardShowing())"), result.indexOf("deliverToApp(spokenText)"));
    expect(lockedBranch).toMatch(/startLockedTurn\(spokenText\)\s*return/);
    expect(lockedBranch).not.toMatch(/LodnarbAssistBridge|startActivity|MainActivity/);
    const start = body("private fun startLockedTurn", "fun onLockedOutcome");
    expect(start).not.toMatch(/LodnarbAssistBridge|startActivity|MainActivity|deliverToApp/);
    expect(voice).toMatch(/\.isKeyguardLocked/);
    expect(voice).not.toMatch(/\.isDeviceLocked\b/);
  });

  it("the app is opened only from a successful unlock (or an unlock already observed)", () => {
    // MainActivity appears exactly four times: the widget, deliverToApp, continueInApp, openChatInApp.
    expect(voice.match(/MainActivity::class\.java/g)).toHaveLength(4);
    // deliverToApp from the lock-screen path only inside the success callback of unlockThen.
    const req = body("private fun requireUnlock", "private fun continueInApp");
    expect(req).toMatch(/unlockThen\(onCancelled = \{ dismissAndFinish\(\) \}\) \{[\s\S]*deliverToApp\(t\)/);
    expect(req.slice(0, req.indexOf("unlockThen("))).not.toMatch(/deliverToApp/);
    // continueInApp is reached only through unlockThen or the unlock broadcast with the keyguard gone.
    const calls = [...voice.matchAll(/(?<!fun )continueInApp\(\)/g)].map((m) => voice.slice(m.index! - 120, m.index));
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      const ok = /unlockThen \{ $/.test(c) || /!keyguardShowing\(\) && !isFinishing\) $/.test(c);
      expect({ c, ok }).toEqual({ c, ok: true });
    }
    const unlock = body("private fun unlockThen", "private fun watchForUnlock");
    expect(unlock).toMatch(/requestDismissKeyguard\(this,/);
    expect(unlock).toMatch(/override fun onDismissSucceeded\(\) = then\(\)/);
    expect(unlock).toMatch(/override fun onDismissCancelled\(\) = onCancelled\(\)/);
    expect(unlock).toMatch(/override fun onDismissError\(\) = onCancelled\(\)/);
  });

  it("the panel shows the utterance, a status line and buttons — no navigation, no chats, no settings", () => {
    const panel = body("private fun buildPanel", "private fun setStatus");
    expect(panel).not.toMatch(/Intent|startActivity|lodnarb:\/\/|WebView|RecyclerView/);
    const outcome = body("fun onLockedOutcome", "private fun withOpenChat");
    const kinds = [...outcome.matchAll(/^\s*"(\w+)" ->/gm)].map((m) => m[1]);
    expect(kinds).toEqual(["working", "result", "withheld", "confirm", "deferred", "opened", "require_unlock"]);
    expect(outcome).not.toMatch(/startActivity|MainActivity|deliverToApp/);
  });

  it("Open chat: unlock first, then JS writes the turn; the app comes up only on JS's \"opened\"", () => {
    // The request to JS is sent once, and only from the success callback of the user's unlock.
    expect(voice.match(/sendAction\("open_chat"\)/g)).toHaveLength(1);
    const req = body("private fun requestOpenChat", "private fun openChatInApp");
    expect(req).toMatch(/unlockThen\(onCancelled = \{ openingChat = false \}\) \{[\s\S]*sendAction\("open_chat"\)/);
    expect(req.slice(0, req.indexOf("unlockThen("))).not.toMatch(/sendAction|startActivity/);
    expect(req).not.toMatch(/startActivity|MainActivity/);
    // The app is brought up from exactly one place: JS's "opened" answer.
    expect([...voice.matchAll(/(?<!fun )openChatInApp\(\)/g)]).toHaveLength(1);
    expect(voice).toMatch(/"opened" -> openChatInApp\(\)/);
    // Offered only when JS marks the outcome continuable; no conversation id rides an Intent.
    expect(voice).toMatch(/if \(o\.optBoolean\("continuable"\)\)/);
    const open = body("private fun openChatInApp", "private fun requireUnlock");
    expect(open).not.toMatch(/putExtra|setData|Uri|lodnarb:\/\//);
    // An Open chat in progress is not pre-empted by the deferred request's unlock hint.
    expect(body("private fun continueInApp", "private fun unlockThen")).toMatch(/isFinishing \|\| openingChat/);
    // And JS re-reads the keyguard itself before writing anything.
    const turn = fs.readFileSync(path.join(MOBILE, "lib/lockscreen/locked-turn.ts"), "utf8");
    const js = turn.slice(turn.indexOf("async function openChat"));
    expect(js.indexOf("ports.keyguard()")).toBeGreaterThan(-1);
    expect(js.indexOf("ports.keyguard()")).toBeLessThan(js.indexOf("ports.writeTurn("));
  });

  it("a slow JS turn and the surface's fallback cannot both run the same invocation", () => {
    expect(bridge).toMatch(/fun claim\(invocationId: Long\): Boolean \{\s*synchronized\(claimLock\)/);
    expect(bridge).toMatch(/fun abandonUnclaimed\(invocationId: Long\): Boolean \{\s*synchronized\(claimLock\)/);
    expect(voice).toMatch(/LodnarbLockAssist\.abandonUnclaimed\(id\)\) \{\s*requireUnlock/);
    // The headless task is started in-process; no service, no Intent extra carries the transcript.
    expect(bridge).not.toMatch(/Intent|startService|putExtra/);
  });

  it("MainActivity — the whole app — is never allowed over the keyguard", () => {
    const plugin = fs.readFileSync(path.join(MOBILE, "plugins/with-system-actions.js"), "utf8");
    const appJson = fs.readFileSync(path.join(MOBILE, "app.json"), "utf8");
    for (const src of [plugin, appJson]) expect(src).not.toMatch(/showWhenLocked/);
    const kotlin = fs.readdirSync(DIR)
      .filter((f) => f.endsWith(".kt") && f !== "LodnarbVoiceActivity.kt")
      .map((f) => fs.readFileSync(path.join(DIR, f), "utf8"));
    for (const src of kotlin) expect(src).not.toMatch(/setShowWhenLocked|FLAG_SHOW_WHEN_LOCKED|requestDismissKeyguard/);
  });

  it("the lock-screen turn reaches no chat, persistence, settings or navigation code", () => {
    const turn = fs.readFileSync(path.join(MOBILE, "lib/lockscreen/locked-turn.ts"), "utf8");
    const imports = [...turn.matchAll(/from "([^"]+)"/g)].map((m) => m[1]);
    for (const i of imports) {
      expect({ i, ok: !/store\/|assist-session|storage\/|expo-router|app\/|memory|knowledge/.test(i) }).toEqual({ i, ok: true });
    }
  });

  it("the headless task the surface starts is the one index.ts registers", () => {
    const index = fs.readFileSync(path.join(MOBILE, "index.ts"), "utf8");
    expect(bridge).toMatch(/const val TASK = "LodnarbLockedAssist"/);
    expect(index).toMatch(/registerHeadlessTask\("LodnarbLockedAssist"/);
  });
});
