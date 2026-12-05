// plugins/signing-preflight.js: the early signing check build-release.ps1 runs
// before prompting, prebuilding or starting Gradle. Every case uses a temporary
// GRADLE_USER_HOME; the real user-level gradle.properties is never read.

/* eslint-disable @typescript-eslint/no-require-imports */

import fs from "fs";
import os from "os";
import path from "path";

const { parseJavaProperties, storePathFormatProblems, preflight } = require("../signing-preflight");

const CERT = "c3".repeat(32);
let root = "";
let mobileRoot = "";
let keystore = "";

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-preflight-"));
  mobileRoot = path.join(root, "checkout", "apps", "mobile");
  fs.mkdirSync(path.join(mobileRoot, "signing"), { recursive: true });
  fs.writeFileSync(path.join(mobileRoot, "signing", "release-cert.sha256"), "a1".repeat(32) + "\n");
  fs.mkdirSync(path.join(root, "keys"));
  keystore = path.join(root, "keys", "release.p12");
  fs.writeFileSync(keystore, Buffer.from([0x30, 0x82, 0x01, 0x00]));
});

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const fwd = (p: string) => p.split(path.sep).join("/");

function run(props: string, opts: { mode?: string; credentials?: string; env?: Record<string, string> } = {}) {
  const home = fs.mkdtempSync(path.join(root, "gh-"));
  fs.writeFileSync(path.join(home, "gradle.properties"), props, "latin1");
  return preflight({
    mode: opts.mode ?? "official",
    credentials: opts.credentials ?? "prompt",
    mobileRoot,
    env: { GRADLE_USER_HOME: home, ...(opts.env ?? {}) },
  });
}

const base = () => `LODNARB_OFFICIAL_STORE_FILE=${fwd(keystore)}\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\n`;

describe("parseJavaProperties reads values the way Java (and so Gradle) does", () => {
  it("handles separators, comments, continuations and escapes", () => {
    const m = parseJavaProperties(
      "# comment\n! also\na=1\nb : 2\nc 3\n  d=x\\\n    y\ne=C:\\\\keys\\\\x.jks\nf=tab\\there\ng=\\u0041\n",
    );
    expect(Object.fromEntries(m)).toEqual({ a: "1", b: "2", c: "3", d: "xy", e: "C:\\keys\\x.jks", f: "tab\there", g: "A" });
  });

  it("consumes single backslashes and keeps quotation marks", () => {
    const m = parseJavaProperties('P="C:\\keys\\lodnarb.jks"\nQ=C:/keys/lodnarb.jks\n');
    expect(m.get("P")).toBe('"C:keyslodnarb.jks"');
    expect(m.get("Q")).toBe("C:/keys/lodnarb.jks");
  });

  it("refuses a malformed \\u escape, as Java does", () => {
    expect(() => parseJavaProperties("P=C:\\users\\me\\x.jks\n")).toThrow(/malformed \\uxxxx escape.*forward slashes/);
  });
});

describe("storePathFormatProblems", () => {
  it("names quotation marks and eaten backslashes, and accepts forward slashes", () => {
    expect(storePathFormatProblems("X", '"C:keyslodnarb.jks"').join(" ")).toMatch(/quotation marks.*backslashes were consumed/);
    expect(storePathFormatProblems("X", "C:keyslodnarb.jks")).toHaveLength(1);
    expect(storePathFormatProblems("X", "C:/keys/lodnarb.jks")).toEqual([]);
    expect(storePathFormatProblems("X", "C:\\keys\\lodnarb.jks")).toEqual([]);
    expect(storePathFormatProblems("X", "/home/me/lodnarb.jks")).toEqual([]);
  });
});

describe("preflight", () => {
  it("accepts a forward-slash path with prompted credentials", () => {
    const r = run(base());
    expect(r.problems).toEqual([]);
    expect(r.ok).toBe(true);
  });

  it("explains the failure the owner hit: a quoted backslash path", () => {
    const r = run('LODNARB_OFFICIAL_STORE_FILE="C:\\Users\\Owner\\keys\\lodnarb.jks"\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\n');
    expect(r.ok).toBe(false);
    const text = r.problems.join("\n");
    expect(text).toContain("wrapped in quotation marks");
    expect(text).toContain("backslashes were consumed as escape characters");
  });

  it("a C:\\users path cannot be parsed at all, and says why", () => {
    const r = run("LODNARB_OFFICIAL_STORE_FILE=C:\\users\\owner\\lodnarb.jks\n");
    expect(r.ok).toBe(false);
    expect(r.problems[0]).toMatch(/malformed \\uxxxx escape/);
  });

  it("requires the alias, an existing keystore outside the checkout, and the official pin", () => {
    expect(run(`LODNARB_OFFICIAL_STORE_FILE=${fwd(keystore)}\n`).problems.join()).toContain("LODNARB_OFFICIAL_KEY_ALIAS is not set");
    expect(run(base().replace("release.p12", "missing.p12")).problems.join()).toContain("does not exist");
    const inside = path.join(mobileRoot, "inside.p12");
    fs.writeFileSync(inside, Buffer.from([0x30]));
    expect(run(`LODNARB_OFFICIAL_STORE_FILE=${fwd(inside)}\nLODNARB_OFFICIAL_KEY_ALIAS=a\n`).problems.join()).toContain("inside this checkout");
    const notKs = path.join(root, "keys", "not.p12");
    fs.writeFileSync(notKs, "hello");
    expect(run(`LODNARB_OFFICIAL_STORE_FILE=${fwd(notKs)}\nLODNARB_OFFICIAL_KEY_ALIAS=a\n`).problems.join()).toContain("not a PKCS12 or JKS");
    expect(run(base() + "LODNARB_OFFICIAL_STORE_TYPE=JKS\n").problems.join()).toContain("STORE_TYPE says JKS but the file is PKCS12");
  });

  it("prompted credentials refuse passwords also stored in gradle.properties", () => {
    const r = run(base() + "LODNARB_OFFICIAL_KEY_PASSWORD=secret-value\n");
    expect(r.ok).toBe(false);
    expect(r.problems.join()).toContain("Use one source");
    expect(JSON.stringify(r)).not.toContain("secret-value");
  });

  it("stored credentials need both passwords, from the file or the environment, and never print them", () => {
    const missing = run(base(), { credentials: "stored" });
    expect(missing.problems.join("\n")).toMatch(/STORE_PASSWORD is not set[\s\S]*KEY_PASSWORD is not set/);
    const ok = run(base() + "LODNARB_OFFICIAL_STORE_PASSWORD=s3cr3t-a\nLODNARB_OFFICIAL_KEY_PASSWORD=s3cr3t-b\n", { credentials: "stored" });
    expect(ok.problems).toEqual([]);
    expect(JSON.stringify(ok)).not.toMatch(/s3cr3t/);
    const viaEnv = run(base(), {
      credentials: "stored",
      env: { ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD: "e1", ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD: "e2" },
    });
    expect(viaEnv.problems).toEqual([]);
    const disagree = run(base() + "LODNARB_OFFICIAL_STORE_PASSWORD=one\nLODNARB_OFFICIAL_KEY_PASSWORD=k\n", {
      credentials: "stored",
      env: { ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD: "two" },
    });
    expect(disagree.problems.join()).toContain("different values");
    expect(JSON.stringify(disagree)).not.toMatch(/"one"|"two"/);
  });

  it("community mode reads only its own namespace and needs the developer's certificate", () => {
    const props = `LODNARB_COMMUNITY_STORE_FILE=${fwd(keystore)}\nLODNARB_COMMUNITY_KEY_ALIAS=me\n`;
    expect(run(props, { mode: "community" }).problems.join()).toContain("LODNARB_COMMUNITY_CERT_SHA256 is not set");
    expect(run(props + `LODNARB_COMMUNITY_CERT_SHA256=${CERT}\n`, { mode: "community" }).problems).toEqual([]);
    // Official properties do not satisfy a community build.
    expect(run(base(), { mode: "community" }).ok).toBe(false);
  });

  it("refuses an unknown mode or credential choice", () => {
    expect(run(base(), { mode: "development" }).ok).toBe(false);
    expect(run(base(), { credentials: "maybe" }).ok).toBe(false);
  });
});
