// What the Build section says, and what it refuses to say.
//
// The screen and the text report are formatted from one function on purpose:
// the whole value of this section is that a screenshot and a pasted report can
// be shown to agree about which APK they describe, and two formatters drift.
// These tests hold both to the same rows.
//
// The rest is the "never invent a measurement" rule applied to build state. A
// missing field reads "not recorded"; an unknown tree state is a third answer,
// not a quiet "no"; and the one-line note that explains a gap is separate from
// the row, because the screen truncates a row to a single line.

import {
  buildProvenanceRows,
  buildProvenanceNote,
  describeDirty,
  describeGeneratedFeature,
  formatBuildProvenance,
} from "../sections";
import type { BuildProvenance, GeneratedFeatureState } from "../../build/provenance";

const SHA = "5970b432d76bd24af48eebf554b172b2a582d751";

const CLEAN: BuildProvenance = {
  versionName: "0.2.0",
  versionCode: 3,
  commit: SHA,
  commitShort: "5970b43",
  dirty: false,
  builtAtMs: Date.UTC(2026, 8, 22, 11, 32, 7),
  builtAt: "2026-09-22T11:32:07.000Z",
  gitUnavailableReason: null,
  features: { npu: "on", router: "on", schedulingOnly: "off", recorded: true, treeFound: true },
  signing: { mode: "official", buildType: "release", certSha256: "cb752b5c".padEnd(64, "0") },
  stamped: true,
};

const iso = (ms: number) => new Date(ms).toISOString();
const rowMap = (p: BuildProvenance) =>
  Object.fromEntries(buildProvenanceRows(p, iso).map((r) => [r.label, r.value]));

describe("buildProvenanceRows", () => {
  it("produces the nine fields, in the order the screen reads them", () => {
    expect(buildProvenanceRows(CLEAN, iso).map((r) => r.label)).toEqual([
      "Version",
      "Build",
      "Commit",
      "Dirty",
      "Built",
      "Built with GenieX",
      "Built with Router",
      "Scheduling-only",
      "Signing",
    ]);
  });

  it("shows the four-component version, the build number, the short SHA and a clean tree", () => {
    expect(rowMap(CLEAN)).toMatchObject({
      Version: "0.2.0.3",
      Build: "3",
      Commit: "5970b43",
      Dirty: "no",
    });
  });

  it("never invents the build half of the version", () => {
    expect(rowMap({ ...CLEAN, versionCode: null }).Version).toBe("0.2.0 (build not recorded)");
    expect(rowMap({ ...CLEAN, versionName: null }).Version).toBe("version not recorded (build 3)");
  });

  // Build 0 is a legitimate versionCode and must not read as absent.
  it("prints a zero build number rather than treating it as missing", () => {
    expect(rowMap({ ...CLEAN, versionCode: 0 }).Build).toBe("0");
  });

  it("says not recorded for every field a build could not determine", () => {
    const blank: BuildProvenance = {
      versionName: null,
      versionCode: null,
      commit: null,
      commitShort: null,
      dirty: null,
      builtAtMs: null,
      builtAt: null,
      gitUnavailableReason: null,
      features: {
        npu: "not-recorded",
        router: "not-recorded",
        schedulingOnly: "not-recorded",
        recorded: false,
        treeFound: null,
      },
      signing: { mode: "not-recorded", buildType: null, certSha256: null },
      stamped: false,
    };
    expect(Object.values(rowMap(blank))).toEqual(Array(9).fill("not recorded"));
  });

  // The instant is stored, not read from the clock: the same provenance
  // formats to the same string however long the app has been open.
  it("formats the stored instant through the caller's formatter", () => {
    expect(rowMap(CLEAN).Built).toBe("2026-09-22T11:32:07.000Z");
    expect(buildProvenanceRows(CLEAN, () => "LOCAL")[4].value).toBe("LOCAL");
  });

  it("distinguishes official, community and development signing", () => {
    expect(rowMap(CLEAN).Signing).toBe("official (PostCog) CB752B5C…");
    const community = { mode: "community", buildType: "release", certSha256: "ab".repeat(32) } as const;
    expect(rowMap({ ...CLEAN, signing: community }).Signing).toBe("community ABABABAB…");
    expect(rowMap({ ...CLEAN, signing: { mode: "development", buildType: "release", certSha256: null } }).Signing).toBe(
      "development (debug key)",
    );
    expect(rowMap({ ...CLEAN, signing: { mode: "development", buildType: "debug", certSha256: null } }).Signing).toBe(
      "development (debug build)",
    );
    expect(rowMap({ ...CLEAN, signing: { mode: "not-selected", buildType: "release", certSha256: null } }).Signing).toBe(
      "no mode selected",
    );
  });

  it("falls back to the ISO string when only that was stamped", () => {
    expect(rowMap({ ...CLEAN, builtAtMs: null }).Built).toBe("2026-09-22T11:32:07.000Z");
  });
});

describe("describeDirty", () => {
  it("answers yes, no, or not recorded — three states, never two", () => {
    expect(describeDirty({ ...CLEAN, dirty: true })).toBe("yes");
    expect(describeDirty({ ...CLEAN, dirty: false })).toBe("no");
    expect(describeDirty({ ...CLEAN, dirty: null })).toBe("not recorded");
  });

  // The failure this guards: an unknown tree state rendering as "no" is a
  // claim that the SHA above is the whole story, which is the one thing a
  // reader would act on.
  it("never renders an unknown tree state as clean", () => {
    expect(describeDirty({ ...CLEAN, dirty: null })).not.toBe("no");
  });
});

describe("buildProvenanceNote", () => {
  it("says nothing when a clean stamped build needs no explaining", () => {
    expect(buildProvenanceNote(CLEAN)).toBeNull();
  });

  it("warns that the commit is not the whole story on a dirty build", () => {
    expect(buildProvenanceNote({ ...CLEAN, dirty: true })).toContain("uncommitted");
  });

  // An unstamped APK and a stamped one whose git lookup failed are different
  // facts and get different sentences.
  it("distinguishes an unstamped build from a failed git lookup", () => {
    const unstamped = buildProvenanceNote({ ...CLEAN, dirty: null, stamped: false });
    const failed = buildProvenanceNote({
      ...CLEAN,
      dirty: null,
      gitUnavailableReason: "fatal: not a git repository",
    });
    expect(unstamped).toContain("no provenance stamp");
    expect(failed).toContain("fatal: not a git repository");
    expect(unstamped).not.toBe(failed);
  });
});

describe("formatBuildProvenance", () => {
  it("carries the same values as the rows", () => {
    const text = formatBuildProvenance(CLEAN);
    for (const row of buildProvenanceRows(CLEAN, iso)) {
      expect(text).toContain(`${row.label.toLowerCase()}: ${row.value}`);
    }
  });

  // The short SHA is what fits on a screen; the full one is what goes into
  // `git show`. The report is the artefact that has room for both.
  it("carries the full SHA as well as the short one", () => {
    const text = formatBuildProvenance(CLEAN);
    expect(text).toContain("commit: 5970b43");
    expect(text).toContain(`commit (full): ${SHA}`);
  });

  it("omits the full SHA line rather than printing an empty one", () => {
    const text = formatBuildProvenance({ ...CLEAN, commit: null, commitShort: null });
    expect(text).not.toContain("commit (full)");
    expect(text).toContain("commit: not recorded");
  });

  it("appends the note when there is one", () => {
    expect(formatBuildProvenance({ ...CLEAN, dirty: true })).toContain("note: ");
    expect(formatBuildProvenance(CLEAN)).not.toContain("note: ");
  });

  // A fixed number of lines whatever the device holds — so it can be essential
  // in the clipboard summary without ever being the section that gets cut.
  // Ten with the three generated-feature rows; still fixed whatever the device holds.
  it("stays a handful of lines", () => {
    expect(formatBuildProvenance(CLEAN).split("\n").length).toBeLessThanOrEqual(11);
  });
});

// Generated-feature provenance: what the Android tree was GENERATED with.
// Three answers per feature, because a build from before stamping existed
// says nothing — and "nothing" on the NPU row must not read as "off".
describe("generated features on the Build card", () => {
  const withFeatures = (
    npu: GeneratedFeatureState,
    router: GeneratedFeatureState,
    schedulingOnly: GeneratedFeatureState,
    recorded = true,
  ): BuildProvenance => ({
    ...CLEAN,
    features: { npu, router, schedulingOnly, recorded, treeFound: recorded ? true : null },
  });

  it("shows on, off and not recorded as three different values", () => {
    expect(describeGeneratedFeature("on")).toBe("on");
    expect(describeGeneratedFeature("off")).toBe("off");
    expect(describeGeneratedFeature("not-recorded")).toBe("not recorded");
  });

  it("distinguishes a full build from an NPU-less build of the same commit", () => {
    const full = rowMap(withFeatures("on", "on", "off"));
    const crippled = rowMap(withFeatures("off", "off", "off"));
    expect(full.Commit).toBe(crippled.Commit);
    expect(full["Built with GenieX"]).toBe("on");
    expect(crippled["Built with GenieX"]).toBe("off");
    expect(full["Built with Router"]).toBe("on");
    expect(crippled["Built with Router"]).toBe("off");
  });

  it("renders a legacy build as not recorded, never off, and explains why", () => {
    const legacy = withFeatures("not-recorded", "not-recorded", "not-recorded", false);
    const rows = rowMap(legacy);
    expect(rows["Built with GenieX"]).toBe("not recorded");
    expect(rows["Built with Router"]).toBe("not recorded");
    expect(rows["Scheduling-only"]).toBe("not recorded");
    expect(buildProvenanceNote(legacy)).toContain("predates feature stamping");
    expect(buildProvenanceNote(legacy)).toContain("different question");
  });

  it("names exactly which features a stamped tree failed to record", () => {
    const partial = withFeatures("on", "not-recorded", "off");
    expect(buildProvenanceNote(partial)).toContain("did not record Router");
    expect(buildProvenanceNote(partial)).not.toContain("NPU");
  });

  it("says nothing extra when every feature was recorded", () => {
    expect(buildProvenanceNote(withFeatures("off", "off", "off"))).toBeNull();
  });

  it("keeps both notes when a dirty build also lacks feature stamps", () => {
    const note = buildProvenanceNote({ ...withFeatures("not-recorded", "not-recorded", "not-recorded", false), dirty: true });
    expect(note).toContain("uncommitted");
    expect(note).toContain("predates feature stamping");
  });

  it("carries the feature rows into the text report", () => {
    const text = formatBuildProvenance(withFeatures("on", "off", "not-recorded"));
    expect(text).toContain("built with geniex: on");
    expect(text).toContain("built with router: off");
    expect(text).toContain("scheduling-only: not recorded");
  });
});
