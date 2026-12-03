// Compatibility screening. Every unknown is a refusal, and the tests say so
// case by case — an "unknown" that quietly passes is the failure mode.

import { checkManifestCompatibility, checkReleaseCompatibility, screenForActivation } from "../compat";
import { host, installed, manifest, releaseEntry } from "./fixtures";

/** The refusal reason, or "ok". Keeps the assertions readable. */
function reason(result: ReturnType<typeof checkManifestCompatibility>): string {
  return result.ok ? "ok" : result.reason;
}

describe("a compatible pair", () => {
  it("passes", () => {
    expect(checkManifestCompatibility(manifest(), host())).toEqual({ ok: true });
  });

  it("passes when the app is newer than the declared minimum", () => {
    expect(reason(checkManifestCompatibility(manifest(), host({ vestaVersion: "0.9.3" })))).toBe("ok");
  });
});

describe("manifest envelope", () => {
  it("refuses a manifest version this build cannot read", () => {
    // 99, not 2: v2 is the CURRENT envelope and this build reads it. A test that
    // used the next real version as its "unknown" example would stop testing the
    // gate the moment that version shipped, which is what happened here.
    const result = checkManifestCompatibility(manifest({ manifestVersion: 99 }), host());
    expect(reason(result)).toBe("manifest-unsupported");
  });

  it("reads both versions this build supports", () => {
    expect(host().supportedManifestVersions).toEqual([1, 2]);
  });
});

describe("router protocol version", () => {
  it("refuses a model that needs a newer protocol", () => {
    const m = manifest({
      compatibility: { ...manifest().compatibility, requiredRouterProtocolVersion: 2 },
    });
    const result = checkManifestCompatibility(m, host({ routerProtocolVersion: 1 }));
    expect(reason(result)).toBe("protocol-unsupported");
    expect(result.ok === false && result.message).toContain("v2");
  });

  it("refuses a model that needs an OLDER protocol, too", () => {
    // The protocol covers both directions of the envelope, so an older model on
    // a newer router is as broken as the reverse. ">=" would let it through.
    const result = checkManifestCompatibility(manifest(), host({ routerProtocolVersion: 2 }));
    expect(reason(result)).toBe("protocol-unsupported");
  });
});

describe("tool schema version", () => {
  it("refuses a tool surface this build cannot dispatch", () => {
    const m = manifest({ compatibility: { ...manifest().compatibility, toolSchemaVersion: 3 } });
    expect(reason(checkManifestCompatibility(m, host({ toolSchemaVersions: [2] })))).toBe(
      "tool-schema-unsupported",
    );
  });

  it("accepts any version the build declares it dispatches", () => {
    const m = manifest({ compatibility: { ...manifest().compatibility, toolSchemaVersion: 3 } });
    expect(reason(checkManifestCompatibility(m, host({ toolSchemaVersions: [2, 3] })))).toBe("ok");
  });

  it("refuses everything when the build dispatches nothing", () => {
    expect(reason(checkManifestCompatibility(manifest(), host({ toolSchemaVersions: [] })))).toBe(
      "tool-schema-unsupported",
    );
  });
});

describe("LODNARB version range", () => {
  it("refuses an app older than the declared minimum", () => {
    const result = checkManifestCompatibility(manifest(), host({ vestaVersion: "0.1.9" }));
    expect(reason(result)).toBe("vesta-too-old");
    expect(result.ok === false && result.message).toContain("0.2.0");
  });

  it("refuses an app newer than a declared maximum", () => {
    const m = manifest({ compatibility: { ...manifest().compatibility, maxVestaVersion: "0.4.0" } });
    expect(reason(checkManifestCompatibility(m, host({ vestaVersion: "0.5.0" })))).toBe("vesta-too-new");
  });

  it("accepts the boundary at both ends", () => {
    const m = manifest({ compatibility: { ...manifest().compatibility, maxVestaVersion: "0.4.0" } });
    expect(reason(checkManifestCompatibility(m, host({ vestaVersion: "0.2.0" })))).toBe("ok");
    expect(reason(checkManifestCompatibility(m, host({ vestaVersion: "0.4.0" })))).toBe("ok");
  });

  it("refuses when the app cannot read its OWN version", () => {
    expect(reason(checkManifestCompatibility(manifest(), host({ vestaVersion: "dev" })))).toBe(
      "vesta-version-unknown",
    );
  });

  it("refuses an unreadable declared minimum", () => {
    const m = manifest({ compatibility: { ...manifest().compatibility, minVestaVersion: "0.2" } });
    expect(reason(checkManifestCompatibility(m, host()))).toBe("vesta-version-unknown");
  });
});

describe("engine", () => {
  it("refuses a model built for a different engine", () => {
    expect(
      reason(checkManifestCompatibility(manifest(), host({ engines: [{ name: "llama.cpp", version: "1.0" }] }))),
    ).toBe("engine-mismatch");
  });

  it("refuses an engine older than the model requires", () => {
    const m = manifest({ runtime: { ...manifest().runtime, minEngineVersion: "3.2.0" } });
    expect(reason(checkManifestCompatibility(m, host({ engines: [{ name: "needle", version: "3.1.4" }] })))).toBe(
      "engine-too-old",
    );
  });

  it("accepts a newer engine", () => {
    expect(
      reason(checkManifestCompatibility(manifest(), host({ engines: [{ name: "needle", version: "3.4.0" }] }))),
    ).toBe("ok");
  });

  it("refuses when the runtime will not say its version", () => {
    // Absent is a value, and it is not "yes". The spike learned this about a
    // /proc probe that could not be read; it holds here too.
    expect(
      reason(checkManifestCompatibility(manifest(), host({ engines: [{ name: "needle", version: null }] }))),
    ).toBe("engine-version-unknown");
  });

  it("orders a prerelease BELOW the release it leads to", () => {
    // THIS REPLACES A TEST THAT ASSERTED THE OPPOSITE. The old comparison took
    // the leading numeric run and threw the suffix away, so `3.1.0-rc2` and
    // `3.1.0` compared equal and a manifest requiring the final release was
    // satisfied by a release candidate. That is the "close enough" assumption
    // every other rule in this module refuses, and it stopped being hypothetical
    // the moment the shipped LiteRT-LM runtime became `0.9.0-beta`.
    //
    // Semver precedence, in both directions:
    expect(
      reason(
        checkManifestCompatibility(
          manifest({ runtime: { ...manifest().runtime, minEngineVersion: "3.1.0" } }),
          host({ engines: [{ name: "needle", version: "3.1.0-rc2" }] }),
        ),
      ),
    ).toBe("engine-too-old");

    // ...and a prerelease floor IS satisfied by the same prerelease.
    expect(
      reason(
        checkManifestCompatibility(
          manifest({ runtime: { ...manifest().runtime, minEngineVersion: "3.1.0-rc2" } }),
          host({ engines: [{ name: "needle", version: "3.1.0-rc2" }] }),
        ),
      ),
    ).toBe("ok");

    // ...and by the final release that follows it.
    expect(
      reason(
        checkManifestCompatibility(
          manifest({ runtime: { ...manifest().runtime, minEngineVersion: "3.1.0-rc2" } }),
          host({ engines: [{ name: "needle", version: "3.1.0" }] }),
        ),
      ),
    ).toBe("ok");
  });

  it("ignores build metadata, which semver says never affects precedence", () => {
    // `+sha` is not a prerelease and must not order below the release. The
    // fixture manifest needs needle 3.0.0, and `3.0.0+a1b2c3` IS 3.0.0.
    expect(
      reason(
        checkManifestCompatibility(
          manifest(),
          host({ engines: [{ name: "needle", version: "3.0.0+a1b2c3" }] }),
        ),
      ),
    ).toBe("ok");
  });

  it("refuses a runtime whose version string has no numeric run at all", () => {
    expect(
      reason(
        checkManifestCompatibility(
          manifest(),
          host({ engines: [{ name: "needle", version: "nightly" }] }),
        ),
      ),
    ).toBe("engine-version-unknown");
  });
});

describe("terminal statuses", () => {
  it.each(["rejected", "superseded"] as const)("refuses a %s build", (status) => {
    const result = checkManifestCompatibility(manifest({ status }), host());
    expect(reason(result)).toBe("status-not-activatable");
    expect(result.ok === false && result.message).toContain(status);
  });
});

describe("an update-index entry is screened the same way", () => {
  it("passes a compatible entry", () => {
    expect(checkReleaseCompatibility(releaseEntry(), host())).toEqual({ ok: true });
  });

  it("refuses the same things the manifest gate refuses", () => {
    // The pre-download filter and the post-download gate share
    // checkCompatibilityAxes so they cannot drift and offer the user a download
    // that will be refused on arrival.
    expect(reason(checkReleaseCompatibility(releaseEntry({ toolSchemaVersion: 3 }), host()))).toBe(
      "tool-schema-unsupported",
    );
    expect(
      reason(checkReleaseCompatibility(releaseEntry({ requiredRouterProtocolVersion: 2 }), host())),
    ).toBe("protocol-unsupported");
    expect(reason(checkReleaseCompatibility(releaseEntry({ minVestaVersion: "0.4.0" }), host()))).toBe(
      "vesta-too-old",
    );
  });
});

describe("screenForActivation also asks about the bytes", () => {
  it("activates a verified, compatible model", () => {
    expect(screenForActivation(installed(), host())).toEqual({ ok: true });
  });

  it.each([
    ["incomplete", "the download did not finish"],
    ["quarantined", "does not match the digest"],
    ["unverified", "has not been checked"],
  ] as const)("refuses an %s artifact", (artifactState, fragment) => {
    const result = screenForActivation(installed({ artifactState }), host());
    expect(reason(result)).toBe("artifact-not-verified");
    expect(result.ok === false && result.message).toContain(fragment);
  });

  it("refuses an unverified artifact as firmly as a quarantined one", () => {
    // "Not known to be bad" is the state an interrupted transfer is in a moment
    // before it is either verified or quarantined.
    expect(screenForActivation(installed({ artifactState: "unverified" }), host()).ok).toBe(false);
  });

  it("reports the artifact state before any compatibility problem", () => {
    // A refusal about a half-downloaded file should say the download did not
    // finish, not that the protocol is wrong.
    const result = screenForActivation(
      installed({ artifactState: "incomplete" }),
      host({ routerProtocolVersion: 9 }),
    );
    expect(reason(result)).toBe("artifact-not-verified");
  });
});
