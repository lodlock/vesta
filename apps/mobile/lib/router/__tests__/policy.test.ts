// The router policy block is model input, so it is pinned byte for byte.
//
// A word changed here is a different question asked of the model, and two runs
// across that change are not comparable with nothing in their numbers to say so.
// The digest asserted below is the value `docs/router-evaluation.md` names and
// the one a router model's manifest declares it was trained against; a change
// that does not also move `ROUTER_POLICY_VERSION` and that digest is the failure
// this file exists to make loud.

import { createHash } from "crypto";

import { ROUTER_POLICY, ROUTER_POLICY_VERSION } from "../policy";

/** sha256 over the policy's exact UTF-8 bytes. The rule a consumer must use. */
const DIGEST = "66a474c330cb5321190b7825869065a8b76f9d526a4b26896ae096554f5a38d1";

describe("the router policy block", () => {
  it("is the exact text both engines are given", () => {
    expect(ROUTER_POLICY).toBe(
      [
        "Tool arguments come from the user's request.",
        "",
        "Some turns begin with a [Time context: ...] line. It is a system note, not the user's words.",
        "",
        "1. Use it only to turn a time or date the user already mentioned into an absolute value.",
        "2. It is never evidence that the user asked for anything in it. A date, clock reading, offset, zone or number on that line is not a value the user requested.",
        "3. Never copy a value from that line into an argument the user did not ask for, and never into a label, a title or a name.",
        "4. If the request does not give you a required argument, report the request as incomplete. Do not invent one.",
      ].join("\n"),
    );
  });

  it("hashes to the digest evaluation provenance carries", () => {
    expect(createHash("sha256").update(ROUTER_POLICY, "utf8").digest("hex")).toBe(DIGEST);
    expect(Buffer.byteLength(ROUTER_POLICY, "utf8")).toBe(619);
    expect(ROUTER_POLICY_VERSION).toBe(1);
  });

  it("is backend-neutral: it names no engine, format or tool", () => {
    // The same bytes reach Needle and FunctionGemma. A policy that mentioned an
    // output format would be two policies the moment a second engine shipped,
    // and the A/B would differ in something other than the model.
    const forbidden = [
      "needle",
      "functiongemma",
      "gemma",
      "json",
      "set_alarm",
      "set_reminder",
      "general_chat",
      "android",
      "lodnarb",
    ];
    const lowered = ROUTER_POLICY.toLowerCase();
    for (const word of forbidden) expect(lowered).not.toContain(word);
  });

  it("does not restate a scheduling rule LODNARB owns", () => {
    // "Friday" and "tomorrow" resolve in `lib/scheduling/parse.ts`, and
    // `lib/router/temporal.ts` re-derives a routed value from it. A rule spelled
    // out here as well would be a second authority that can disagree with the
    // first, and the disagreement would refuse calls that are correct.
    const lowered = ROUTER_POLICY.toLowerCase();
    for (const word of ["friday", "tomorrow", "next", "am", "pm", "24-hour"]) {
      expect(lowered.split(/[^a-z-]+/)).not.toContain(word);
    }
  });

  it("says all five things it has to say", () => {
    // Read as claims rather than as prose, so a rewrite that drops one fails
    // here rather than in an evaluation six weeks later.
    expect(ROUTER_POLICY).toContain("Tool arguments come from the user's request.");
    expect(ROUTER_POLICY).toContain("[Time context: ...] line. It is a system note");
    expect(ROUTER_POLICY).toContain("turn a time or date the user already mentioned into an absolute value");
    expect(ROUTER_POLICY).toContain("never evidence that the user asked for anything in it");
    expect(ROUTER_POLICY).toContain("never into a label, a title or a name");
    expect(ROUTER_POLICY).toContain("Do not invent one.");
  });
});
