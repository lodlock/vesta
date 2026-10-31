// The Frontier providers root card's account line, from the profile state machine. Pure.

// presentation imports the profile helpers, which import the database module; nothing here reads it.
jest.mock("../../storage/database", () => ({}));

import { connectionSummary, planAccountSummary } from "../presentation";
import type { ChatGptProfile } from "../profiles";

const profile = (id: string, over: Partial<ChatGptProfile> = {}): ChatGptProfile =>
  ({
    id,
    issuer: "https://auth.openai.com",
    subject: `s-${id}`,
    planState: "granted",
    credentialState: "present",
    usageLimited: false,
    ...over,
  }) as ChatGptProfile;

it.each([
  ["connected", {}, "Connected · ChatGPT plan", false],
  ["usage limited", { usageLimited: true }, "Usage limited · ChatGPT plan", true],
  ["plan not authorized", { planState: "not_granted" }, "Plan not authorized", true],
  ["needs reconnect", { credentialState: "needs_reauth" }, "Needs reconnect", true],
  ["signed out, identity kept", { credentialState: "none" }, "Signed out · account retained", false],
  ["never signed in", { credentialState: "none", issuer: null, subject: null }, "Not signed in · registration retained", false],
] as const)("%s", (_name, over, text, attention) => {
  const p = profile("a", over as Partial<ChatGptProfile>);
  expect(connectionSummary(p)).toBe(text);
  expect(planAccountSummary([p], "a")).toEqual({ text, attention });
});

it("no profile at all is 'not signed in', not an alarm", () => {
  expect(planAccountSummary([], null)).toEqual({ text: "ChatGPT plan · not signed in", attention: false });
});

it("describes the SELECTED profile, and counts the others", () => {
  const a = profile("a", { credentialState: "none" });
  const b = profile("b");
  expect(planAccountSummary([a, b], "b").text).toBe("Connected · ChatGPT plan · 2 accounts");
  expect(planAccountSummary([a, b], "a").text).toBe("Signed out · account retained · 2 accounts");
});

it("saved profiles with none selected do not borrow one's state", () => {
  expect(planAccountSummary([profile("a")], null)).toEqual({ text: "ChatGPT plan · 1 saved account, none selected", attention: false });
  expect(planAccountSummary([profile("a"), profile("b")], "gone").text).toBe("ChatGPT plan · 2 saved accounts, none selected");
});
