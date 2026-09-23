// The offline-first update policy: what gets offered, what gets filtered out,
// and the fact that none of this module can reach the network.

import fs from "fs";
import path from "path";

import {
  describeOffer,
  parseUpdateIndex,
  releaseOnChannel,
  selectUpdate,
  type RouterNetworkTrigger,
} from "../update-policy";
import { host, releaseEntry } from "./fixtures";
import type { RouterUpdateIndex } from "../types";

const TRIGGER: RouterNetworkTrigger = "user-check-for-update";

function index(releases: unknown[]): RouterUpdateIndex {
  return {
    indexVersion: 1,
    generatedAt: "2026-10-05T00:00:00Z",
    releases: releases as RouterUpdateIndex["releases"],
  };
}

describe("channel filtering", () => {
  it("offers only stable on the default channel", () => {
    expect(releaseOnChannel(releaseEntry({ status: "stable" }), "stable")).toBe(true);
    expect(releaseOnChannel(releaseEntry({ status: "candidate" }), "stable")).toBe(false);
    expect(releaseOnChannel(releaseEntry({ status: "experimental" }), "stable")).toBe(false);
  });

  it("widens to candidates only when asked", () => {
    expect(releaseOnChannel(releaseEntry({ status: "candidate" }), "candidate")).toBe(true);
    // Never experimental, on any channel. An -exp build is disposable by
    // construction and is not something to offer a user.
    expect(releaseOnChannel(releaseEntry({ status: "experimental" }), "candidate")).toBe(false);
  });

  it("never offers a rejected or superseded release", () => {
    for (const channel of ["stable", "candidate"] as const) {
      expect(releaseOnChannel(releaseEntry({ status: "rejected" }), channel)).toBe(false);
      expect(releaseOnChannel(releaseEntry({ status: "superseded" }), channel)).toBe(false);
    }
  });

  it("does not offer a candidate on the default channel even when it is newest", () => {
    const result = selectUpdate(
      index([
        releaseEntry({ modelVersion: "1.1.0", status: "stable" }),
        releaseEntry({ modelVersion: "1.2.0-rc.1", status: "candidate" }),
      ]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind).toBe("available");
    expect(result.kind === "available" && result.entry.modelVersion).toBe("1.1.0");
  });

  it("offers the candidate when the candidate channel is selected", () => {
    const result = selectUpdate(
      index([
        releaseEntry({ modelVersion: "1.1.0", status: "stable" }),
        releaseEntry({ modelVersion: "1.2.0-rc.1", status: "candidate" }),
      ]),
      host(),
      "1.0.0",
      { trigger: TRIGGER, channel: "candidate" },
    );
    expect(result.kind === "available" && result.entry.modelVersion).toBe("1.2.0-rc.1");
  });
});

describe("selection", () => {
  it("picks the highest compatible version, not the most recently published", () => {
    // A republished older build is not an update.
    const result = selectUpdate(
      index([
        releaseEntry({ modelVersion: "1.1.0", publishedAt: "2026-12-01T00:00:00Z" }),
        releaseEntry({ modelVersion: "1.3.0", publishedAt: "2026-10-01T00:00:00Z" }),
        releaseEntry({ modelVersion: "1.2.0", publishedAt: "2026-11-01T00:00:00Z" }),
      ]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind === "available" && result.entry.modelVersion).toBe("1.3.0");
  });

  it("is up-to-date when nothing is newer", () => {
    const result = selectUpdate(
      index([releaseEntry({ modelVersion: "1.0.0" }), releaseEntry({ modelVersion: "0.9.0" })]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind).toBe("up-to-date");
    expect(result.kind === "up-to-date" && result.rejected.map((r) => r.reason)).toEqual([
      "not-newer",
      "not-newer",
    ]);
  });

  it("separates 'nothing newer' from 'newer but incompatible'", () => {
    // Two very different sentences for the user: "you are current" and "there
    // is an update your app cannot run".
    const result = selectUpdate(
      index([releaseEntry({ modelVersion: "2.0.0", minVestaVersion: "0.9.0", toolSchemaVersion: 2 })]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind).toBe("none-compatible");
    expect(result.kind === "none-compatible" && result.rejected[0].reason).toBe("vesta-too-old");
  });

  it("keeps every rejection with its reason rather than summarising them away", () => {
    const result = selectUpdate(
      index([
        releaseEntry({ modelVersion: "1.2.0-rc.1", status: "candidate" }),
        releaseEntry({ modelVersion: "0.9.0" }),
        releaseEntry({ modelVersion: "2.0.0", requiredRouterProtocolVersion: 2 }),
        releaseEntry({ modelVersion: "1.1.0" }),
      ]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind).toBe("available");
    if (result.kind !== "available") return;
    expect(result.entry.modelVersion).toBe("1.1.0");
    expect(result.rejected.map((r) => r.reason).sort()).toEqual([
      "not-newer",
      "protocol-unsupported",
      "wrong-channel",
    ]);
  });

  it("reports an unreadable version rather than ordering it by guesswork", () => {
    const result = selectUpdate(
      index([releaseEntry({ modelVersion: "v2" })]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind === "up-to-date" && result.rejected[0].reason).toBe("unreadable-version");
  });

  it("drops one malformed entry without hiding the good ones behind it", () => {
    const result = selectUpdate(
      index([{ modelVersion: "1.5.0" }, releaseEntry({ modelVersion: "1.1.0" })]),
      host(),
      "1.0.0",
      { trigger: TRIGGER },
    );
    expect(result.kind === "available" && result.entry.modelVersion).toBe("1.1.0");
  });

  it("offers the newest compatible release when nothing is installed yet", () => {
    const result = selectUpdate(
      index([releaseEntry({ modelVersion: "1.1.0" })]),
      host(),
      null,
      { trigger: TRIGGER },
    );
    expect(result.kind === "available" && result.entry.modelVersion).toBe("1.1.0");
  });
});

describe("the index document", () => {
  it("parses a well-formed index", () => {
    const result = parseUpdateIndex(JSON.stringify(index([releaseEntry()])));
    expect(result.ok).toBe(true);
  });

  it.each([
    ["not JSON", "{{"],
    ["an array", "[]"],
    ["missing indexVersion", JSON.stringify({ generatedAt: "x", releases: [] })],
    ["missing releases", JSON.stringify({ indexVersion: 1, generatedAt: "x" })],
    ["an unreadable index version", JSON.stringify({ indexVersion: 9, generatedAt: "x", releases: [] })],
  ])("refuses an index that is %s", (_label, text) => {
    expect(parseUpdateIndex(text).ok).toBe(false);
  });
});

describe("the offer shown to the user", () => {
  it("carries the size, because the user is agreeing to spend it", () => {
    const offer = describeOffer(releaseEntry({ releaseNotes: "Italian slot filling." }));
    expect(offer).toEqual({
      modelVersion: "1.1.0",
      sizeBytes: 35341204,
      publishedAt: "2026-10-05T08:30:00Z",
      releaseNotes: "Italian slot filling.",
    });
  });

  it("reports absent notes as null rather than an empty string", () => {
    expect(describeOffer(releaseEntry()).releaseNotes).toBeNull();
  });
});

describe("the documented example index", () => {
  const examplePath = path.resolve(
    __dirname,
    "../../../../../docs/router-model/examples/update-index.json",
  );

  it("exists where the contract says it does", () => {
    // Without this the assertions below would pass vacuously if the file moved.
    expect(fs.existsSync(examplePath)).toBe(true);
  });

  it("parses, and behaves exactly as the contract describes", () => {
    const parsed = parseUpdateIndex(fs.readFileSync(examplePath, "utf8"));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    // Installed 1.0.0 on a 0.2.0 build: 1.1.0 is the answer. 1.2.0-rc.1 is a
    // candidate, 2.0.0 needs a newer app and tool schema, 1.0.0 is superseded.
    const result = selectUpdate(parsed.index, host(), "1.0.0", { trigger: TRIGGER });
    expect(result.kind).toBe("available");
    if (result.kind !== "available") return;
    expect(result.entry.modelVersion).toBe("1.1.0");
    expect(result.rejected.map((r) => [r.entry.modelVersion, r.reason])).toEqual([
      ["1.2.0-rc.1", "wrong-channel"],
      ["2.0.0", "tool-schema-unsupported"],
      ["1.0.0", "wrong-channel"],
    ]);
  });
});

describe("offline-first is enforced by the source, not by discipline", () => {
  const source = fs.readFileSync(path.resolve(__dirname, "../update-policy.ts"), "utf8");

  it("performs no network I/O of its own", () => {
    // This module decides; a later, separate layer fetches. If that ever stops
    // being true, "Check for update is the only network request" becomes a
    // claim nobody can check.
    for (const forbidden of ["fetch(", "XMLHttpRequest", "axios", "require(", "expo-file-system"]) {
      expect(source).not.toContain(forbidden);
    }
  });

  it("names only user actions as network triggers", () => {
    // Adding "startup", "periodic" or "background" would be a visible change to
    // this type, reviewed as such.
    const declaration = /export type RouterNetworkTrigger =([\s\S]*?);/.exec(source);
    expect(declaration).not.toBeNull();
    const triggers = [...declaration![1].matchAll(/"([a-z-]+)"/g)].map((m) => m[1]);
    expect(triggers).toEqual(["user-check-for-update", "user-download-update", "user-retry-download"]);
    for (const trigger of triggers) {
      expect(trigger.startsWith("user-")).toBe(true);
    }
  });
});
