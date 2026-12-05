// What the build stamps into the APK, and what it refuses to stamp.
//
// The interesting behaviour here is all about ABSENCE. A provenance section is
// only worth having if "Dirty: no" is a claim someone can act on, which means
// every path where the tree state is unknown has to produce "unknown" rather
// than falling through to a default. Those paths — no git on the machine, not
// a repository, a `git status` that fails after `rev-parse` succeeded — are
// awkward to reach for real, so the git call is injected and driven here.
//
// The other half is the dirty predicate itself. Porcelain v1 output is the
// contract, and the semantics chosen (tracked + staged + untracked, ignored
// paths excluded by git) are the reason `--untracked-files=all` is passed.

/* eslint-disable @typescript-eslint/no-require-imports */

const plugin = require("../with-build-provenance") as {
  (config: Record<string, unknown>): Record<string, unknown>;
  isDirtyPorcelain: (stdout: string) => boolean;
  collectGitState: (run: (args: string[]) => string) => {
    commit: string | null;
    commitShort: string | null;
    dirty: boolean | null;
    unavailable: string | null;
  };
  buildProvenanceValue: (
    run: (args: string[]) => string,
    now: Date,
    stamps?: unknown,
    signingStamp?: string,
  ) => Record<string, unknown>;
  parseSigningStamp: (raw: unknown) => Record<string, unknown> | null;
  PROVENANCE_SCHEMA: number;
};

const SHA = "5970b432d76bd24af48eebf554b172b2a582d751";

/** A fake git: answers from a map, throws for anything not in it. */
function fakeGit(answers: Record<string, string | Error>) {
  return (args: string[]) => {
    const key = args[0];
    const answer = answers[key];
    if (answer === undefined) throw new Error(`unexpected git ${args.join(" ")}`);
    if (answer instanceof Error) throw answer;
    return answer;
  };
}

describe("isDirtyPorcelain", () => {
  it("calls an empty tree clean", () => {
    expect(plugin.isDirtyPorcelain("")).toBe(false);
    expect(plugin.isDirtyPorcelain("\n")).toBe(false);
    expect(plugin.isDirtyPorcelain("   \n  \n")).toBe(false);
  });

  it("calls a tracked modification dirty", () => {
    expect(plugin.isDirtyPorcelain(" M apps/mobile/app.json\n")).toBe(true);
  });

  it("calls a staged change dirty", () => {
    expect(plugin.isDirtyPorcelain("M  apps/mobile/app.json\n")).toBe(true);
    expect(plugin.isDirtyPorcelain("A  apps/mobile/lib/build/provenance.ts\n")).toBe(true);
  });

  // The case the semantics were chosen for: a new source file that is in the
  // APK and is not in the commit. A dirty flag that ignored it would say the
  // SHA describes the build when it does not.
  it("calls an untracked file dirty", () => {
    expect(plugin.isDirtyPorcelain("?? apps/mobile/lib/new-thing.ts\n")).toBe(true);
  });

  it("calls a conflict dirty", () => {
    expect(plugin.isDirtyPorcelain("UU docs/ROADMAP.md\n")).toBe(true);
  });

  it("is dirty if any line is, not only the first", () => {
    expect(plugin.isDirtyPorcelain("\n\n M docs/BUGS.md\n")).toBe(true);
  });
});

describe("collectGitState", () => {
  it("reports the commit and a clean tree", () => {
    const state = plugin.collectGitState(
      fakeGit({ "rev-parse": `${SHA}\n`, status: "" }),
    );
    expect(state).toEqual({
      commit: SHA,
      commitShort: "5970b43",
      dirty: false,
      unavailable: null,
    });
  });

  it("reports a dirty tree", () => {
    const state = plugin.collectGitState(
      fakeGit({ "rev-parse": `${SHA}\n`, status: " M app.json\n" }),
    );
    expect(state.dirty).toBe(true);
    expect(state.unavailable).toBeNull();
  });

  it("asks git for untracked files explicitly", () => {
    const seen: string[][] = [];
    plugin.collectGitState((args) => {
      seen.push(args);
      return args[0] === "rev-parse" ? `${SHA}\n` : "";
    });
    expect(seen).toEqual([
      ["rev-parse", "HEAD"],
      ["status", "--porcelain", "--untracked-files=all"],
    ]);
  });

  // No git, or not a repository. Everything git-derived is null and git's own
  // sentence is carried — never a fabricated clean tree.
  it("records nothing and says why when git cannot run", () => {
    const err = Object.assign(new Error("spawnSync git ENOENT"), {
      stderr: "",
    });
    const state = plugin.collectGitState(fakeGit({ "rev-parse": err }));
    expect(state.commit).toBeNull();
    expect(state.commitShort).toBeNull();
    expect(state.dirty).toBeNull();
    expect(state.unavailable).toBe("spawnSync git ENOENT");
  });

  it("prefers git's own stderr to the thrown message", () => {
    const err = Object.assign(new Error("Command failed"), {
      stderr: "fatal: not a git repository (or any of the parent directories): .git\n",
    });
    const state = plugin.collectGitState(fakeGit({ "rev-parse": err }));
    expect(state.unavailable).toBe(
      "fatal: not a git repository (or any of the parent directories): .git",
    );
  });

  // The half-known case. The SHA is real; the tree state is not. It must not
  // collapse to "clean" — that is the reading a reader would act on.
  it("keeps the commit but leaves dirty unknown when status fails", () => {
    const state = plugin.collectGitState(
      fakeGit({
        "rev-parse": `${SHA}\n`,
        status: Object.assign(new Error("Command failed"), {
          stderr: "fatal: unable to read index\n",
        }),
      }),
    );
    expect(state.commit).toBe(SHA);
    expect(state.dirty).toBeNull();
    expect(state.unavailable).toBe("git status failed: fatal: unable to read index");
  });

  it("refuses output that is not a SHA", () => {
    const state = plugin.collectGitState(fakeGit({ "rev-parse": "HEAD\n" }));
    expect(state.commit).toBeNull();
    expect(state.unavailable).toContain("not a SHA");
  });
});

describe("buildProvenanceValue", () => {
  const now = new Date("2026-09-22T11:32:07.000Z");

  it("stamps the schema, the commit, the tree state and the instant", () => {
    const value = plugin.buildProvenanceValue(
      fakeGit({ "rev-parse": `${SHA}\n`, status: "" }),
      now,
    );
    expect(value).toEqual({
      schema: plugin.PROVENANCE_SCHEMA,
      commit: SHA,
      commitShort: "5970b43",
      dirty: false,
      builtAt: "2026-09-22T11:32:07.000Z",
      builtAtMs: now.getTime(),
    });
  });

  // `dirty: false` is a value and must survive the null-stripping; only
  // genuinely absent fields are dropped.
  it("keeps false and drops absent fields rather than writing null", () => {
    const value = plugin.buildProvenanceValue(
      fakeGit({ "rev-parse": Object.assign(new Error("ENOENT"), { stderr: "" }) }),
      now,
    );
    expect(Object.keys(value).sort()).toEqual([
      "builtAt",
      "builtAtMs",
      "gitUnavailableReason",
      "schema",
    ]);
    expect(value).not.toHaveProperty("dirty");
    expect(value).not.toHaveProperty("commit");
  });

  it("embeds the signing stamp Gradle handed it, public fields only", () => {
    const git = fakeGit({ "rev-parse": `${SHA}\n`, status: "" });
    const cert = "cb".repeat(32);
    const official = plugin.buildProvenanceValue(
      git,
      now,
      null,
      JSON.stringify({ mode: "official", buildType: "release", certSha256: cert, storePassword: "hunter2" }),
    );
    expect(official.signing).toEqual({ mode: "official", buildType: "release", certSha256: cert });
    expect(JSON.stringify(official)).not.toContain("hunter2");
    expect(plugin.buildProvenanceValue(git, now, null, '{"mode":"development","buildType":"debug"}').signing).toEqual({
      mode: "development",
      buildType: "debug",
    });
    expect(plugin.buildProvenanceValue(git, now, null, '{"mode":"community","buildType":"release"}').signing).toEqual({
      mode: "community",
      buildType: "release",
    });
  });

  it("omits signing (not recorded) when the stamp is absent or malformed", () => {
    const git = fakeGit({ "rev-parse": `${SHA}\n`, status: "" });
    for (const raw of [undefined, "", "not json", '"official"', '{"mode":"release","buildType":"release"}', '{"mode":"official"}']) {
      expect(plugin.buildProvenanceValue(git, now, null, raw)).not.toHaveProperty("signing");
    }
    expect(
      plugin.parseSigningStamp('{"mode":"official","buildType":"release","certSha256":"CB:75"}'),
    ).toEqual({ mode: "official", buildType: "release" });
  });

  it("records the timestamp it was given, not the clock", () => {
    const a = plugin.buildProvenanceValue(fakeGit({ "rev-parse": `${SHA}\n`, status: "" }), now);
    const b = plugin.buildProvenanceValue(
      fakeGit({ "rev-parse": `${SHA}\n`, status: "" }),
      new Date("2020-01-01T00:00:00.000Z"),
    );
    expect(a.builtAt).toBe("2026-09-22T11:32:07.000Z");
    expect(b.builtAt).toBe("2020-01-01T00:00:00.000Z");
  });
});

describe("the plugin itself", () => {
  // It runs real git against this repository — which is the point: the thing
  // that has to work is the plugin reading the tree it was invoked in.
  it("adds buildProvenance without disturbing the rest of extra", () => {
    const out = plugin({
      name: "LODNARB",
      extra: { router: {}, eas: { projectId: "x" } },
    }) as { extra: Record<string, unknown>; name: string };

    expect(out.name).toBe("LODNARB");
    expect(out.extra.router).toEqual({});
    expect(out.extra.eas).toEqual({ projectId: "x" });

    const stamp = out.extra.buildProvenance as Record<string, unknown>;
    expect(stamp.schema).toBe(plugin.PROVENANCE_SCHEMA);
    expect(typeof stamp.builtAtMs).toBe("number");
  });

  it("does not require an existing extra", () => {
    const out = plugin({ name: "LODNARB" }) as { extra: Record<string, unknown> };
    expect(out.extra.buildProvenance).toBeDefined();
  });

  // The dev-server case. Metro evaluates the config repeatedly in one process,
  // and a timestamp that moved each time would be "when something last asked",
  // not "when this was built".
  it("captures the instant once per process", () => {
    const first = (plugin({}) as { extra: Record<string, unknown> }).extra
      .buildProvenance as { builtAtMs: number };
    const second = (plugin({}) as { extra: Record<string, unknown> }).extra
      .buildProvenance as { builtAtMs: number };
    expect(second.builtAtMs).toBe(first.builtAtMs);
  });
});
