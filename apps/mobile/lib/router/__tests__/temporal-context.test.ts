// The frozen temporal context: what it refuses, and that nothing reads a clock.
//
// Every context below is built with `captureRouterTemporalContext` from an injected
// instant, so these tests pass in any timezone. That is not a convenience — it is the
// property being asserted: a capture that read anything but its argument would make
// the assertions machine-dependent, which is exactly the failure protocol 3 exists to
// remove.

import fs from "fs";
import path from "path";

import {
  captureRouterTemporalContext,
  formatOffset,
  matchesDeviceZone,
  referenceInstant,
  routerTemporalContextProblem,
} from "../temporal-context";
import { isKnownZone } from "../../time/world-time";

const DEVICE_ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;

describe("capturing the turn's context", () => {
  it("is a pure function of the instant it is given", () => {
    const instant = new Date(2026, 8, 25, 13, 42, 7);
    expect(captureRouterTemporalContext(instant)).toEqual(
      captureRouterTemporalContext(instant),
    );
  });

  it("produces a context it would itself accept", () => {
    for (const instant of [
      new Date(2026, 0, 15, 3, 0, 0), // winter
      new Date(2026, 6, 15, 23, 59, 59), // summer
      new Date(2026, 8, 25, 13, 42, 7),
    ]) {
      expect(routerTemporalContextProblem(captureRouterTemporalContext(instant))).toBeNull();
    }
  });

  it("names the same instant it was given", () => {
    const instant = new Date(2026, 8, 25, 13, 42, 7);
    const context = captureRouterTemporalContext(instant);
    // To the second. Milliseconds are not carried and are not needed — nothing in
    // LODNARB's scheduling resolves below a second.
    expect(Math.floor(referenceInstant(context).getTime() / 1000)).toBe(
      Math.floor(instant.getTime() / 1000),
    );
  });

  it("carries seconds and an explicit offset", () => {
    const { referenceTime } = captureRouterTemporalContext(new Date(2026, 8, 25, 13, 42, 7));
    expect(referenceTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(Z|[+-]\d{2}:\d{2})$/);
  });

  it("defaults to the device's zone, and says when a context is not in it", () => {
    const context = captureRouterTemporalContext(new Date(2026, 8, 25, 13, 42, 7));
    expect(context.timeZone).toBe(DEVICE_ZONE);
    expect(matchesDeviceZone(context)).toBe(true);
    expect(matchesDeviceZone({ ...context, timeZone: "Antarctica/Troll" })).toBe(
      DEVICE_ZONE === "Antarctica/Troll",
    );
  });
});

describe("what a request may not carry", () => {
  const VALID = "2026-09-25T13:42:07+02:00";

  it("refuses an absent context rather than defaulting one", () => {
    expect(routerTemporalContextProblem(undefined)).toMatch(/no temporal context/);
    expect(routerTemporalContextProblem(null)).toMatch(/no temporal context/);
  });

  it("refuses a missing field", () => {
    expect(routerTemporalContextProblem({ referenceTime: "", timeZone: "Europe/Rome" })).toMatch(
      /referenceTime is missing/,
    );
    expect(routerTemporalContextProblem({ referenceTime: VALID, timeZone: "   " })).toMatch(
      /timeZone is missing/,
    );
  });

  it("refuses a naive reference time", () => {
    // The one that matters most: a local time with no offset names two different
    // instants during a fall-back hour, and this value is what every other temporal
    // decision in the turn is measured from.
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-09-25T13:42:07", timeZone: "Europe/Rome" }),
    ).toMatch(/offset-aware/);
  });

  it("refuses a reference time with no seconds", () => {
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-09-25T13:42+02:00", timeZone: "Europe/Rome" }),
    ).toMatch(/offset-aware/);
  });

  it("refuses a day that does not exist", () => {
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-02-30T13:42:07+01:00", timeZone: "Europe/Rome" }),
    ).toMatch(/no real calendar day/);
  });

  it("refuses a zone that is not an IANA name", () => {
    for (const zone of ["CEST", "+02:00", "-0500", "Z", "GMT+2", "Europe/Atlantis"]) {
      expect(routerTemporalContextProblem({ referenceTime: VALID, timeZone: zone })).toMatch(
        /not an IANA zone/,
      );
    }
  });

  it("refuses a bare offset even though Intl accepts it as a timeZone", () => {
    // The specific hole a tzdata lookup alone leaves open: modern ICU takes "+02:00"
    // as a valid timeZone, and it is exactly the value this field exists to rule out.
    // An offset says what the clock reads at one instant and nothing about the rules
    // that apply to the days after it — which is what "next Friday" needs.
    expect(isKnownZone("+02:00")).toBe(true);
    expect(
      routerTemporalContextProblem({ referenceTime: VALID, timeZone: "+02:00" }),
    ).toMatch(/not an IANA zone name/);
  });

  it("accepts the bare UTC name and a three-part zone", () => {
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-09-25T11:42:07Z", timeZone: "UTC" }),
    ).toBeNull();
    expect(
      routerTemporalContextProblem({
        referenceTime: "2026-09-25T08:42:07-03:00",
        timeZone: "America/Argentina/Buenos_Aires",
      }),
    ).toBeNull();
  });

  it("refuses an offset that is not the one the zone was at that instant", () => {
    // Rome is +02:00 in September and +01:00 in January. A summer instant declaring
    // the winter offset is self-contradictory, and no reading of it is safe to pick.
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-09-25T13:42:07+01:00", timeZone: "Europe/Rome" }),
    ).toMatch(/declares offset/);
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-01-15T13:42:07+01:00", timeZone: "Europe/Rome" }),
    ).toBeNull();
  });

  it("accepts Z as an offset", () => {
    expect(
      routerTemporalContextProblem({ referenceTime: "2026-09-25T11:42:07Z", timeZone: "Etc/UTC" }),
    ).toBeNull();
  });
});

describe("offsets", () => {
  it("formats east, west and zero", () => {
    expect(formatOffset(120)).toBe("+02:00");
    expect(formatOffset(-330)).toBe("-05:30");
    expect(formatOffset(0)).toBe("+00:00");
  });
});

describe("no stage under lib/router reads a clock", () => {
  // The structural half of the claim. `captureRouterTemporalContext` is the ONE place
  // the routing lane may touch the clock, and it is only reached with the turn's
  // instant already in hand — so a `Date.now()` or a bare `new Date()` anywhere else
  // in this directory is a second answer to a question the turn has answered.
  //
  // Scans real files, for the same reason `isolation.test.ts` does: the property is
  // literally "no file in this directory does this".
  const ROUTER_DIR = path.resolve(__dirname, "..");

  function sources(dir: string): { relative: string; code: string }[] {
    const out: { relative: string; code: string }[] = [];
    const walk = (current: string) => {
      for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
        if (entry.name === "__tests__") continue;
        const full = path.join(current, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (/\.ts$/.test(entry.name)) {
          out.push({
            relative: path.relative(ROUTER_DIR, full).replace(/\\/g, "/"),
            // Comments are exempt: they discuss the rule on purpose.
            code: fs
              .readFileSync(full, "utf8")
              .replace(/\/\*[\s\S]*?\*\//g, "")
              .split("\n")
              .filter((line) => !line.trim().startsWith("//"))
              .join("\n"),
          });
        }
      }
    };
    walk(dir);
    return out;
  }

  const FILES = sources(ROUTER_DIR);

  it("has the files it claims to be checking", () => {
    const names = FILES.map((f) => f.relative);
    expect(names).toContain("temporal.ts");
    expect(names).toContain("temporal-context.ts");
    expect(names).toContain("route.ts");
  });

  it("calls Date.now() nowhere", () => {
    expect(FILES.filter((f) => f.code.includes("Date.now(")).map((f) => f.relative)).toEqual([]);
  });

  it("constructs a clock-reading Date nowhere", () => {
    // `new Date(someString)` is fine — that is reading the context back. `new Date()`
    // with no argument is the clock.
    const offenders = FILES.filter((f) => /new Date\(\s*\)/.test(f.code)).map((f) => f.relative);
    expect(offenders).toEqual([]);
  });

  it("catches a clock read added to a shared file", () => {
    // Without this, the two rules above could pass because the patterns stopped
    // matching rather than because the property held.
    expect(/new Date\(\s*\)/.test("const now = new Date();")).toBe(true);
    expect(/new Date\(\s*\)/.test('const t = new Date(context.referenceTime);')).toBe(false);
  });
});
