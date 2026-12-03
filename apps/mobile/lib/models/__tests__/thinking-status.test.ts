// The five-state thinking status: capability AND controllability.
//
// The three cases that drove it are physical, observed on device, and each one
// is asserted here by name:
//
//   QAIRT Qwen3 0.6B        emitted visible reasoning, then selected
//                           `general_chat` and emitted the tool JSON. LODNARB
//                           cannot attest a thinking switch on that lane → it
//                           must read "Thinking observed", never "optional".
//   Qwen3 1.7B GGUF         visibly reasons, and llama.rn's `enable_thinking`
//                           is driven and attested → "Thinking optional".
//   Qwen3-4B-Instruct-2507  the exact published variant is non-thinking and
//                           must not inherit a sibling's channel → "No
//                           thinking mode", whatever the repacked template
//                           mentions.

import {
  resolveThinkingCapability,
  thinkingStatus,
  thinkingStatusBadgeLabel,
  THINKING_STATUS_LABELS,
  THINKING_STATUS_MEANINGS,
  BADGED_STATUSES,
  type ThinkingEvidenceItem,
  type ThinkingStatus,
} from "../thinking-capability";

/** A switch in THIS artifact's own template — the Qwen3 hybrid shape. */
const templateSwitch: ThinkingEvidenceItem = {
  source: "gguf-chat-template",
  capability: "OPTIONAL_THINKING",
  detail: "`enable_thinking` gates a `<think>` channel.",
  switchNames: ["enable_thinking"],
  weak: false,
};

/** A channel the generation prompt OPENS, with no switch to close it. */
const alwaysOn: ThinkingEvidenceItem = {
  source: "gguf-chat-template",
  capability: "CONFIRMED_THINKING",
  detail: "The generation prompt opens `<think>`.",
  weak: false,
};

/** A real reasoning block this device produced for this exact artifact. */
const observation: ThinkingEvidenceItem = {
  source: "observed-generation",
  capability: "CONFIRMED_THINKING",
  detail: "A 214-character `<think>` block was produced on Qualcomm GenieX / QAIRT.",
  weak: false,
};

/** The publisher's own statement about the exact variant. */
const upstreamNonThinking: ThinkingEvidenceItem = {
  source: "upstream-variant",
  capability: "CONFIRMED_NON_THINKING",
  detail: "Qwen/Qwen3-4B-Instruct-2507 generates no reasoning block.",
  weak: false,
};

const upstreamThinking: ThinkingEvidenceItem = {
  source: "upstream-variant",
  capability: "CONFIRMED_THINKING",
  detail: "Qwen/Qwen3-4B-Thinking-2507 always reasons.",
  weak: false,
};

const status = (items: ThinkingEvidenceItem[], backend?: string) =>
  thinkingStatus(resolveThinkingCapability(items, null), backend);

describe("the three device cases this status exists for", () => {
  it("QAIRT Qwen3 0.6B that has been seen reasoning is OBSERVED, not optional", () => {
    // Even with its own template switch read from the bundle: the lane forwards
    // the flag and reports nothing back, so there is no attested control.
    const s = status([templateSwitch, observation], "qualcomm_npu");
    expect(s.status).toBe("observed");
    expect(s.observed).toBe(true);
    expect(s.controllable).toBe(false);
    // And no control is offered: the value is genuinely sent, which is not
    // enough to present a switch as reliable. The note says both halves rather
    // than hiding one.
    expect(s.control.exposed).toBe(false);
    expect(s.control.applied).toBe(true);
    expect(s.controllabilityNote).toContain("cannot confirm");
  });

  it("Qwen3 1.7B GGUF on llama.rn is OPTIONAL, because the control is attested", () => {
    const s = status([templateSwitch], "llama_cpp");
    expect(s.status).toBe("optional");
    expect(s.controllable).toBe(true);
    expect(s.control.switchName).toBe("enable_thinking");
  });

  it("Qwen3-4B-Instruct-2507 is NONE on every lane", () => {
    for (const backend of ["llama_cpp", "geniex_llama_cpp", "qualcomm_npu"]) {
      expect(status([upstreamNonThinking], backend).status).toBe("none");
    }
  });

  it("does not let the Thinking sibling's identity reach the Instruct variant", () => {
    // Two exact rows with opposite answers. The status layer reads whichever
    // identity was resolved and never a family.
    expect(status([upstreamThinking], "llama_cpp").status).toBe("capable");
    expect(status([upstreamNonThinking], "llama_cpp").status).toBe("none");
  });
});

describe("capability is not controllability", () => {
  it("an always-on channel is CAPABLE, never optional — there is nothing to switch", () => {
    const s = status([alwaysOn], "llama_cpp");
    expect(s.status).toBe("capable");
    expect(s.control.blocked).toBe("not-optional");
  });

  it("a model optional only because its PUBLISHER says so is CAPABLE", () => {
    // A QAIRT bundle whose own tokenizer config exposed no template: the
    // identity is honoured for the state, and there is nothing to carry a
    // value, so no control and no "optional".
    const upstreamOptional: ThinkingEvidenceItem = {
      source: "upstream-variant",
      capability: "OPTIONAL_THINKING",
      detail: "Qwen3-1.7B takes `enable_thinking`.",
      weak: false,
    };
    const s = status([upstreamOptional], "llama_cpp");
    expect(s.status).toBe("capable");
    expect(s.control.blocked).toBe("no-switch-in-artifact");
  });

  it("the same evidence gives different statuses on different lanes", () => {
    expect(status([templateSwitch], "llama_cpp").status).toBe("optional");
    expect(status([templateSwitch], "geniex_llama_cpp").status).toBe("capable");
    expect(status([templateSwitch], "qualcomm_npu").status).toBe("capable");
  });

  it("names no lane at all rather than assuming one", () => {
    // An absent backend is an answer: nothing can attest a switch, so the
    // status cannot be optional. It must not silently default to a lane.
    expect(status([templateSwitch]).status).toBe("capable");
    expect(status([templateSwitch], "some_future_backend").status).toBe("capable");
  });
});

describe("observation is not controllability, and absence is not negative", () => {
  it("an observation upgrades capable → observed", () => {
    expect(status([alwaysOn], "qualcomm_npu").status).toBe("capable");
    expect(status([alwaysOn, observation], "qualcomm_npu").status).toBe("observed");
  });

  it("a controllable model that has been seen reasoning stays OPTIONAL", () => {
    // `observed` means in so many words that LODNARB cannot control the channel,
    // so controllability wins. Nothing is lost: `observed` is still true on the
    // report.
    const s = status([templateSwitch, observation], "llama_cpp");
    expect(s.status).toBe("optional");
    expect(s.observed).toBe(true);
  });

  it("never downgrades a positive for want of an observation", () => {
    // No observation anywhere in these, and none of them is `none`.
    expect(status([alwaysOn], "llama_cpp").status).toBe("capable");
    expect(status([templateSwitch], "llama_cpp").status).toBe("optional");
    expect(status([upstreamThinking], "qualcomm_npu").status).toBe("capable");
  });

  it("nothing readable is UNKNOWN, which is not 'no thinking mode'", () => {
    expect(status([], "llama_cpp").status).toBe("unknown");
    expect(thinkingStatus(resolveThinkingCapability([], "Not a valid GGUF."), "llama_cpp").status)
      .toBe("unknown");
  });

  it("a weak file-name hint decides nothing", () => {
    const hint: ThinkingEvidenceItem = {
      source: "filename-heuristic",
      capability: "CONFIRMED_THINKING",
      detail: 'The file name contains "Thinking".',
      weak: true,
    };
    expect(status([hint], "llama_cpp").status).toBe("unknown");
  });

  it("an ambiguous future variant that resolved to nothing stays unknown", () => {
    // `upstream-variants` refuses on ambiguity and produces NO item; the status
    // layer sees an empty evidence list and must not guess from the lane.
    expect(status([], "qualcomm_npu").status).toBe("unknown");
  });
});

describe("the five labels and the badge rule", () => {
  it("has a label and a meaning for every status, and no extras", () => {
    const all: ThinkingStatus[] = ["optional", "observed", "capable", "none", "unknown"];
    expect(Object.keys(THINKING_STATUS_LABELS).sort()).toEqual([...all].sort());
    expect(Object.keys(THINKING_STATUS_MEANINGS).sort()).toEqual([...all].sort());
  });

  it("badges the three positive claims and nothing else", () => {
    expect([...BADGED_STATUSES]).toEqual(["optional", "observed", "capable"]);
    expect(thinkingStatusBadgeLabel("none")).toBeNull();
    expect(thinkingStatusBadgeLabel("unknown")).toBeNull();
  });

  it("keeps the evidence conclusion on the report, so nothing is hidden", () => {
    const s = status([templateSwitch, observation], "qualcomm_npu");
    expect(s.capability).toBe("OPTIONAL_THINKING");
    expect(s.decidedBy?.source).toBe("gguf-chat-template");
  });
});
