// Reading the stamp back out of an APK's config.
//
// The far side of plugins/with-build-provenance.js. Everything here is about
// what happens when the config is NOT the one this version of the code wrote:
// an APK built before the plugin existed, a stamp from an older schema, a
// field that arrived as the wrong type because `expo config` did not
// round-trip it. Each of those has to end at "not recorded" rather than at
// `undefined` on the screen or, worse, a value that looks real.

import { readBuildProvenance } from "../provenance";

const SHA = "5970b432d76bd24af48eebf554b172b2a582d751";

const FULL = {
  version: "0.2.0",
  android: { versionCode: 3 },
  extra: {
    buildProvenance: {
      schema: 1,
      commit: SHA,
      commitShort: "5970b43",
      dirty: false,
      builtAt: "2026-09-22T11:32:07.000Z",
      builtAtMs: 1790077927000,
    },
  },
};

describe("readBuildProvenance", () => {
  it("reads a complete stamp", () => {
    expect(readBuildProvenance(FULL)).toEqual({
      versionName: "0.2.0",
      versionCode: 3,
      commit: SHA,
      commitShort: "5970b43",
      dirty: false,
      builtAtMs: 1790077927000,
      builtAt: "2026-09-22T11:32:07.000Z",
      gitUnavailableReason: null,
      // A schema-1 stamp predates generated-feature provenance: every feature
      // is not-recorded, and `recorded: false` says why.
      features: {
        npu: "not-recorded",
        router: "not-recorded",
        schedulingOnly: "not-recorded",
        recorded: false,
        treeFound: null,
      },
      // Likewise signing provenance (schema 3).
      signing: { mode: "not-recorded", buildType: null, certSha256: null },
      stamped: true,
    });
  });

  describe("signing (schema 3)", () => {
    const withSigning = (signing: unknown) =>
      readBuildProvenance({ extra: { buildProvenance: { schema: 3, signing } } }).signing;
    const CERT = "cb".repeat(32);

    it("reads each mode the build can record", () => {
      expect(withSigning({ mode: "official", buildType: "release", certSha256: CERT })).toEqual({
        mode: "official",
        buildType: "release",
        certSha256: CERT,
      });
      expect(withSigning({ mode: "community", buildType: "release", certSha256: CERT }).mode).toBe("community");
      expect(withSigning({ mode: "development", buildType: "debug" })).toEqual({
        mode: "development",
        buildType: "debug",
        certSha256: null,
      });
      expect(withSigning({ mode: "not-selected", buildType: "release" }).mode).toBe("not-selected");
    });

    it("never guesses: an unknown mode, build type or malformed certificate is not recorded", () => {
      expect(withSigning(undefined).mode).toBe("not-recorded");
      expect(withSigning({ mode: "release", buildType: "release" }).mode).toBe("not-recorded");
      expect(withSigning({ mode: "official" }).mode).toBe("not-recorded");
      expect(withSigning({ mode: "official", buildType: "release", certSha256: "XYZ" }).certSha256).toBeNull();
      expect(withSigning("official").mode).toBe("not-recorded");
    });
  });

  // Version and build number come from app.json and are independent of the
  // stamp: an APK from before the plugin still knows which APK it is.
  it("reports version and build with no stamp at all, and says it is unstamped", () => {
    const p = readBuildProvenance({ version: "0.2.0", android: { versionCode: 3 } });
    expect(p.versionName).toBe("0.2.0");
    expect(p.versionCode).toBe(3);
    expect(p.stamped).toBe(false);
    expect(p.commit).toBeNull();
    expect(p.dirty).toBeNull();
    expect(p.builtAtMs).toBeNull();
  });

  it("survives no config at all", () => {
    const p = readBuildProvenance(null);
    expect(p.versionName).toBeNull();
    expect(p.versionCode).toBeNull();
    expect(p.stamped).toBe(false);
  });

  // `dirty: true` with no commit would be an odd stamp, but the fields are
  // independent and a partial one must not take the whole section down.
  it("keeps the fields it has when the stamp is partial", () => {
    const p = readBuildProvenance({
      extra: { buildProvenance: { schema: 1, dirty: true, builtAtMs: 5 } },
    });
    expect(p.stamped).toBe(true);
    expect(p.dirty).toBe(true);
    expect(p.builtAtMs).toBe(5);
    expect(p.commit).toBeNull();
  });

  // What `expo config --json` did to a null before the plugin started omitting
  // them: it came back as `{}`. Anything that is not the expected type is
  // absent, whatever shape it arrived in.
  it("treats a wrong-typed field as absent", () => {
    const p = readBuildProvenance({
      version: 7 as unknown as string,
      android: { versionCode: "3" as unknown as number },
      extra: {
        buildProvenance: {
          commit: {} as unknown as string,
          dirty: "yes" as unknown as boolean,
          builtAtMs: "1790077927000" as unknown as number,
          gitUnavailableReason: {} as unknown as string,
        },
      },
    });
    expect(p.versionName).toBeNull();
    expect(p.versionCode).toBeNull();
    expect(p.commit).toBeNull();
    expect(p.dirty).toBeNull();
    expect(p.builtAtMs).toBeNull();
    expect(p.gitUnavailableReason).toBeNull();
  });

  it("rejects a non-finite timestamp", () => {
    const p = readBuildProvenance({
      extra: { buildProvenance: { builtAtMs: Number.NaN } },
    });
    expect(p.builtAtMs).toBeNull();
  });

  it("treats a non-object stamp as no stamp", () => {
    const p = readBuildProvenance({
      extra: { buildProvenance: "5970b43" as unknown as object },
    });
    expect(p.stamped).toBe(false);
  });

  // The short SHA on the screen and the full one in the report have to be the
  // same commit. Deriving one from the other is what guarantees it.
  it("derives the short SHA from the full one, ignoring a contradictory stamp", () => {
    const p = readBuildProvenance({
      extra: { buildProvenance: { commit: SHA, commitShort: "deadbee" } },
    });
    expect(p.commitShort).toBe("5970b43");
    expect(p.commit!.startsWith(p.commitShort!)).toBe(true);
  });

  it("falls back to the recorded short SHA when there is no full one", () => {
    const p = readBuildProvenance({
      extra: { buildProvenance: { commitShort: "5970b43" } },
    });
    expect(p.commitShort).toBe("5970b43");
    expect(p.commit).toBeNull();
  });

  it("carries git's reason when the build could not determine the tree state", () => {
    const p = readBuildProvenance({
      extra: {
        buildProvenance: {
          schema: 1,
          builtAtMs: 5,
          gitUnavailableReason: "fatal: not a git repository",
        },
      },
    });
    expect(p.dirty).toBeNull();
    expect(p.gitUnavailableReason).toBe("fatal: not a git repository");
  });
});

describe("generated features (schema 2)", () => {
  const withFeatures = (features: unknown) => ({
    ...FULL,
    extra: { buildProvenance: { ...FULL.extra.buildProvenance, schema: 2, features } },
  });

  it("reads on, off and not-recorded exactly", () => {
    const p = readBuildProvenance(
      withFeatures({ source: "android/gradle.properties", treeFound: true, npu: "on", router: "off", schedulingOnly: "not-recorded" }),
    );
    expect(p.features).toEqual({
      npu: "on",
      router: "off",
      schedulingOnly: "not-recorded",
      recorded: true,
      treeFound: true,
    });
  });

  // The plugin writes strings. A boolean, "true" or anything else is not a
  // value this code may guess at — it is not recorded.
  it("treats anything but the exact strings as not recorded", () => {
    const p = readBuildProvenance(withFeatures({ npu: true, router: "true", schedulingOnly: 1 }));
    expect([p.features.npu, p.features.router, p.features.schedulingOnly]).toEqual([
      "not-recorded",
      "not-recorded",
      "not-recorded",
    ]);
    expect(p.features.recorded).toBe(true);
  });

  it("never turns a missing block into off", () => {
    const p = readBuildProvenance(FULL);
    expect(p.features.npu).toBe("not-recorded");
    expect(p.features.recorded).toBe(false);
  });

  it("survives a malformed block", () => {
    expect(readBuildProvenance(withFeatures("on")).features.recorded).toBe(false);
    expect(readBuildProvenance(withFeatures(null)).features.recorded).toBe(false);
  });
});
