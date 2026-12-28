// What LODNARB SENT a generation's sampler, rendered for a reader.
//
// Pure, and deliberately one module rather than a line in the screen and
// another in the pasted report: the whole value of this section is that the two
// agree, because the question it answers ("did the anti-loop penalty reach this
// lane?") is usually asked from a pasted report rather than from the device.
//
// Two things this must never do, both of them the reason the section exists:
//
//   * It must never say a runtime HONOURED a value. No lane in this build
//     reports its applied sampler back, so every label here is about the
//     request. `SAMPLING_ATTESTATION_NOTE` is the sentence that says so, and it
//     is rendered beside the values rather than left to the reader.
//   * It must never print a default in place of an absent value. An absent
//     control means LODNARB sent nothing and the runtime's own default stood,
//     which is a different fact from a sent 1.0 — and on a repeat-penalty row
//     specifically, those two are the difference between #53 and its fix.

import type { RunBackendId } from "../llm/run-record";
import {
  SAMPLER_SUPPORT,
  type RequestedSampling,
  type SamplerControl,
} from "../llm/sampling";

/** Rendered with the values, every time. Requested is not attested. */
export const SAMPLING_ATTESTATION_NOTE =
  "Requested, not attested: these are the values LODNARB sent. No backend in " +
  "this build reports back what its sampler applied.";

/** One label : value pair, in the order a reader wants them. */
export interface SamplingLine {
  label: string;
  value: string;
}

/**
 * The per-control label, carrying the lane's own support qualifier.
 *
 * The qualifier is part of the label rather than a footnote because the number
 * beside it means something different per lane: 1.1 on llama.rn and on the
 * GenieX llama.cpp lane is the same `penalty_repeat` field of the same sampler,
 * and on QAIRT it is Genie's own penalty over a window the context bundle
 * chose. Printing both as a bare "Repeat penalty 1.1" invites the comparison
 * that is not available.
 */
function label(control: SamplerControl, lane: RunBackendId, base: string): string {
  return SAMPLER_SUPPORT[lane][control] === "approximate"
    ? `${base} (approx. on this lane)`
    : base;
}

/**
 * The rows for one run, or an empty list when the record carries no sampling.
 *
 * An empty list is not "nothing was sent" — it is a record filed by something
 * that does not report its sampling, and the caller renders no section at all
 * rather than an empty one that would read as "nothing".
 */
export function samplingLines(
  lane: RunBackendId,
  sampling: RequestedSampling | undefined,
): SamplingLine[] {
  if (!sampling) return [];
  const lines: SamplingLine[] = [];

  if (sampling.temperature !== undefined) {
    lines.push({
      label: label("temperature", lane, "Temperature"),
      value: String(sampling.temperature),
    });
  }
  if (sampling.topP !== undefined) {
    lines.push({ label: label("topP", lane, "Top-p"), value: String(sampling.topP) });
  }
  for (const [control, name] of [["topK", "Top-k"], ["minP", "Min-p"], ["seed", "Seed"]] as const) {
    const value = sampling[control];
    if (value !== undefined) lines.push({ label: label(control, lane, name), value: String(value) });
  }
  // The row this section was built for. Rendered even on a lane where the value
  // is approximate, and labelled as approximate there — the alternative is a
  // reader who cannot tell a lane with the control off from a lane that has it.
  lines.push({
    label: label("penaltyRepeat", lane, "Repeat penalty"),
    value:
      sampling.penaltyRepeat !== undefined
        ? String(sampling.penaltyRepeat)
        : "not sent (runtime default)",
  });
  // Only ever a row on a lane that HAS a window. On both GenieX lanes there is
  // no argument for one, so the row is absent rather than printed as "not
  // sent" — which would read as a choice LODNARB made rather than a parameter
  // that does not exist. The detail line below says which it is.
  if (SAMPLER_SUPPORT[lane].penaltyLastN !== "unsupported") {
    lines.push({
      label: "Repeat window",
      value:
        sampling.penaltyLastN !== undefined
          ? `last ${sampling.penaltyLastN} tokens`
          : "not sent (runtime default)",
    });
  }
  lines.push({
    label: "Stop sequences",
    value:
      SAMPLER_SUPPORT[lane].stopSequences === "unsupported"
        ? "not supported by this runtime"
        : String(sampling.stopSequenceCount),
  });
  return lines;
}

/**
 * Why a control is missing from the rows above, on this lane, in one sentence.
 *
 * Null when every control LODNARB has is at least carryable here, so llama.rn
 * renders no explanation it does not need.
 */
export function samplingLimitNote(lane: RunBackendId): string | null {
  const unsupported = (
    Object.entries(SAMPLER_SUPPORT[lane]) as [SamplerControl, string][]
  )
    .filter(([, support]) => support === "unsupported")
    .map(([control]) => control);
  if (unsupported.length === 0) return null;
  const names = unsupported
    .map((c) => (c === "penaltyLastN" ? "a repeat window" : c === "minP" ? "min-p" : "stop sequences"))
    .join(" and ");
  return `This runtime has no parameter for ${names}, so none is sent.`;
}

/** The same rows as flat `key: value` text, for the pasted report. */
export function samplingReportLines(
  lane: RunBackendId,
  sampling: RequestedSampling | undefined,
): string[] {
  const lines = samplingLines(lane, sampling);
  if (lines.length === 0) return [];
  return [
    `  sampler requested (not attested): ${lines
      .map((l) => `${l.label.toLowerCase()} ${l.value}`)
      .join(", ")}`,
  ];
}
