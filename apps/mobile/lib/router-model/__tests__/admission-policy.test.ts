// The fourth compatibility axis: the deterministic protections a model was
// evaluated behind.
//
// The other three axes refuse an artifact that will not RUN. This one refuses an
// artifact that will run perfectly and is more dangerous than its eval result
// says, because the host no longer refuses what the harness refused around it.
// That failure has no symptom — the model loads, routes and proposes exactly
// what it proposed on the corpus — so there is nothing to notice later and the
// check has to be the thing that notices.
//
// Four directions are asserted here and each one is a different decision:
//
//   equal / host newer   admitted. `>=`, because a STRICTER host satisfies
//                        everything a model was measured behind.
//   host older           refused, by this axis and named as this axis.
//   field absent         admitted. The legacy allowance: no manifest in the
//                        field declares it, and inventing a requirement for them
//                        would break a contract they were never shown.
//   field malformed      refused. The allowance is for SILENCE, not for a claim
//                        nobody can evaluate.

import {
  ROUTER_ADMISSION_POLICY_UNDECLARED,
  ROUTER_ADMISSION_POLICY_VERSION,
} from "../../guards/admission-policy";
import {
  checkCompatibilityAxes,
  checkManifestCompatibility,
  checkReleaseCompatibility,
} from "../compat";
import { validateRouterManifest } from "../manifest";
import type { RouterCompatibility } from "../types";
import { host, manifest, manifestDoc, manifestDocV2, releaseEntry } from "./fixtures";

/** The refusal reason, or "ok". Keeps every assertion below one line. */
const reason = (result: { ok: boolean } & Record<string, unknown>): string =>
  result.ok ? "ok" : String(result.reason);

/** The compatibility block the base fixture carries, with one field changed. */
const axes = (overrides: Partial<RouterCompatibility> = {}): RouterCompatibility => ({
  ...manifest().compatibility,
  ...overrides,
});

describe("the constant itself", () => {
  it("is a positive integer, so `>=` means something and 0 is free to mean undeclared", () => {
    expect(Number.isInteger(ROUTER_ADMISSION_POLICY_VERSION)).toBe(true);
    expect(ROUTER_ADMISSION_POLICY_VERSION).toBeGreaterThanOrEqual(1);
  });

  it("keeps `undeclared` below every real version", () => {
    // If these two ever met, a manifest that said nothing and a manifest that
    // declared the first real contract would be indistinguishable.
    expect(ROUTER_ADMISSION_POLICY_UNDECLARED).toBe(0);
    expect(ROUTER_ADMISSION_POLICY_UNDECLARED).toBeLessThan(ROUTER_ADMISSION_POLICY_VERSION);
  });

  it("is not a git revision", () => {
    // A SHA is unordered, so it cannot answer "am I at least as strict as the
    // model was evaluated behind" — and it changes on every commit that touches
    // a comment, which would invalidate every manifest in the field.
    expect(typeof ROUTER_ADMISSION_POLICY_VERSION).toBe("number");
  });
});

describe("a host that meets the requirement", () => {
  it("admits a model that asks for exactly this version", () => {
    expect(
      checkCompatibilityAxes(
        axes({ minRouterAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION }),
        host({ routerAdmissionPolicyVersion: ROUTER_ADMISSION_POLICY_VERSION }),
      ),
    ).toEqual({ ok: true });
  });

  it("admits a model on a STRICTER host", () => {
    // The whole reason this axis is `>=` and the protocol version is `===`. More
    // refusals than the harness had cannot invalidate a safety result.
    expect(
      checkCompatibilityAxes(
        axes({ minRouterAdmissionPolicyVersion: 1 }),
        host({ routerAdmissionPolicyVersion: 7 }),
      ),
    ).toEqual({ ok: true });
  });
});

describe("a host that does not", () => {
  it("refuses, and names this axis rather than a neighbouring one", () => {
    const result = checkCompatibilityAxes(
      axes({ minRouterAdmissionPolicyVersion: 4 }),
      host({ routerAdmissionPolicyVersion: 2 }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
    // Both numbers in the message: a reviewer reading a log needs to know how far
    // behind the build is, not only that it is behind.
    expect(result.message).toContain("v4");
    expect(result.message).toContain("v2");
  });

  it("refuses through the full manifest screen too, not only the axes helper", () => {
    const result = checkManifestCompatibility(
      manifest({ compatibility: axes({ minRouterAdmissionPolicyVersion: 99 }) }),
      host(),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
  });

  it("refuses an index entry before anything is downloaded", () => {
    // The pre-download filter and the post-download gate run through one
    // function, so a model this build would refuse on arrival is never offered.
    const result = checkReleaseCompatibility(
      releaseEntry({ minRouterAdmissionPolicyVersion: 99 }),
      host(),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
  });

  it("is reported ahead of a protocol mismatch the same manifest also has", () => {
    // A model refused on safety grounds must say so. Reporting it as a protocol
    // mismatch it happens to share would send the reader to re-issue a manifest
    // instead of to the host's admission semantics.
    const result = checkCompatibilityAxes(
      axes({ minRouterAdmissionPolicyVersion: 99, requiredRouterProtocolVersion: 42 }),
      host(),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
  });
});

describe("manifest v1 — the legacy case", () => {
  it("validates with no policy field at all", () => {
    // THE SINGLE MOST IMPORTANT PROPERTY OF THIS CHANGE. The Needle manifests
    // already in the field are v1 and declare nothing; refusing them over a
    // clause they were never shown would not improve anyone's safety.
    const result = validateRouterManifest(manifestDoc());

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    // Absent stays ABSENT. A 0 written here would make "said nothing"
    // indistinguishable from "declared a floor of zero".
    expect(result.manifest.compatibility.minRouterAdmissionPolicyVersion).toBeUndefined();
  });

  it("is admitted by the compatibility screen on any host", () => {
    const legacy = axes();
    delete legacy.minRouterAdmissionPolicyVersion;

    expect(checkCompatibilityAxes(legacy, host({ routerAdmissionPolicyVersion: 1 }))).toEqual({
      ok: true,
    });
  });

  it("may still declare one, and it is then enforced", () => {
    // v1 does not REQUIRE the field; a v1 manifest that volunteers one is held to
    // it, because the only reason to state it is to be screened against it.
    const doc = manifestDoc();
    const result = validateRouterManifest({
      ...doc,
      compatibility: {
        ...(doc.compatibility as Record<string, unknown>),
        minRouterAdmissionPolicyVersion: 3,
      },
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(
      reason(checkCompatibilityAxes(result.manifest.compatibility, host({ routerAdmissionPolicyVersion: 2 }))),
    ).toBe("admission-policy-too-old");
  });
});

describe("manifest v2 — the field is required", () => {
  it("validates when it declares an integer >= 1", () => {
    expect(validateRouterManifest(manifestDocV2()).ok).toBe(true);
  });

  it.each([
    ["missing", undefined],
    ["null", null],
    ["zero", 0],
    ["fractional", 1.5],
    ["a string", "1"],
    ["a negative", -1],
  ])("refuses %s", (_label, value) => {
    const doc = manifestDocV2();
    const compatibility = { ...(doc.compatibility as Record<string, unknown>) };
    if (value === undefined) delete compatibility.minRouterAdmissionPolicyVersion;
    else compatibility.minRouterAdmissionPolicyVersion = value;

    const result = validateRouterManifest({ ...doc, compatibility });

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.problems.map((p) => p.field)).toContain(
      "compatibility.minRouterAdmissionPolicyVersion",
    );
  });

  it("requires it regardless of status — an experimental build is not exempt", () => {
    // Keyed on the ENVELOPE, not on `status`. The experimental build is the one
    // being deployed, so exempting it would exempt the only artifact that exists.
    for (const status of ["experimental", "candidate", "stable"] as const) {
      const doc = manifestDocV2({ status, modelVersion: status === "stable" ? "2.0.0" : undefined });
      const compatibility = { ...(doc.compatibility as Record<string, unknown>) };
      delete compatibility.minRouterAdmissionPolicyVersion;
      expect(validateRouterManifest({ ...doc, compatibility }).ok).toBe(false);
    }
  });
});

describe("a manifest that declares something unusable", () => {
  it("refuses a malformed value at the compatibility screen as well", () => {
    // A document that reached a host by some route other than the validator —
    // a store written by an older build, a hand-edited row — still refuses.
    const result = checkCompatibilityAxes(
      axes({ minRouterAdmissionPolicyVersion: 1.5 }),
      host({ routerAdmissionPolicyVersion: 99 }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
  });

  it.each([null, 0, -1, 1.5] as const)("refuses %p at the screen, not only at validation", (value) => {
    // A document that reached a host by some route other than the validator — a
    // store written by an older build, a hand-edited row — still refuses. `null`
    // is here because it used to pass: the screen defaulted it to 0 through a
    // `??`, so an explicit null was admitted while a float was refused.
    const result = checkCompatibilityAxes(
      axes({ minRouterAdmissionPolicyVersion: value as unknown as number }),
      host({ routerAdmissionPolicyVersion: 99 }),
    );

    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.reason).toBe("admission-policy-too-old");
  });
});
