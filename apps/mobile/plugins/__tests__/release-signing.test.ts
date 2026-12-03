/* eslint-disable @typescript-eslint/no-require-imports */
import fs from "fs";
import os from "os";
import path from "path";

const {
  normalizeFingerprint,
  parseSignerDigests,
  readPinnedFingerprint,
  verifyApkSigner,
} = require("../release-signing");

const CERT = "a1".repeat(32);
const OTHER = "b2".repeat(32);
const colon = (hex: string) => hex.toUpperCase().match(/../g)!.join(":");

function fakeRun(stdout: string, status = 0) {
  return jest.fn(() => ({ status, stdout, stderr: status === 0 ? "" : "DOES NOT VERIFY" }));
}

function mobileRootWithPin(pin: string | null): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-signing-"));
  if (pin !== null) {
    fs.mkdirSync(path.join(dir, "signing"));
    fs.writeFileSync(path.join(dir, "signing", "release-cert.sha256"), pin);
  }
  return dir;
}

const out = (digest: string, dn = "CN=PostCog") =>
  `Verifies\nSigner #1 certificate DN: ${dn}\nSigner #1 certificate SHA-256 digest: ${digest}\n`;
const env = { LODNARB_APKSIGNER: "fake-apksigner" };

describe("release-signing", () => {
  it("normalises fingerprints in either notation and ignores comments", () => {
    expect(normalizeFingerprint(colon(CERT))).toBe(CERT);
    expect(normalizeFingerprint(`# LODNARB release certificate\n${CERT}\n`)).toBe(CERT);
    expect(normalizeFingerprint("abc")).toBeNull();
  });

  it("reads signer digests from apksigner output", () => {
    expect(parseSignerDigests(out(CERT))).toEqual([CERT]);
    expect(parseSignerDigests(out(colon(CERT)))).toEqual([CERT]);
    expect(parseSignerDigests("Verifies\n")).toEqual([]);
  });

  it("the repository ships no pin until the owner adds one", () => {
    const shipped = readPinnedFingerprint(path.resolve(__dirname, "..", ".."));
    // Either absent (fail closed) or one valid fingerprint — never a placeholder.
    if (!shipped.ok) expect(shipped.reason).toContain("no pinned release certificate");
    else expect(shipped.value).toMatch(/^[0-9a-f]{64}$/);
  });

  it("release mode: passes only for the pinned certificate", () => {
    const root = mobileRootWithPin(`${CERT}\n`);
    expect(verifyApkSigner("x.apk", "release", { mobileRoot: root, env, run: fakeRun(out(CERT)) }).ok).toBe(true);
    const wrong = verifyApkSigner("x.apk", "release", { mobileRoot: root, env, run: fakeRun(out(OTHER, "CN=Android Debug,O=Android,C=US")) });
    expect(wrong.ok).toBe(false);
    expect(wrong.lines.join("\n")).toContain("not the pinned LODNARB release certificate");
  });

  it("release mode: fails closed without a pin, without apksigner, or on an unverifiable APK", () => {
    const noPin = verifyApkSigner("x.apk", "release", { mobileRoot: mobileRootWithPin(null), env, run: fakeRun(out(CERT)) });
    expect(noPin.ok).toBe(false);
    const root = mobileRootWithPin(CERT);
    const noTool = verifyApkSigner("x.apk", "release", { mobileRoot: root, env: {}, run: fakeRun(out(CERT)) });
    expect(noTool.ok).toBe(false);
    expect(noTool.lines.join("\n")).toContain("apksigner not found");
    expect(verifyApkSigner("x.apk", "release", { mobileRoot: root, env, run: fakeRun("", 1) }).ok).toBe(false);
    const two = `${out(CERT)}Signer #2 certificate SHA-256 digest: ${OTHER}\n`;
    expect(verifyApkSigner("x.apk", "release", { mobileRoot: root, env, run: fakeRun(two) }).ok).toBe(false);
  });

  it("debug mode reports the signer and says it is not a production build", () => {
    const r = verifyApkSigner("x.apk", "debug", { mobileRoot: mobileRootWithPin(null), env, run: fakeRun(out(OTHER)) });
    expect(r.ok).toBe(true);
    expect(r.lines.join("\n")).toContain("NOT a production LODNARB build");
  });

  it("refuses an unknown mode", () => {
    expect(verifyApkSigner("x.apk", "auto", { mobileRoot: mobileRootWithPin(CERT), env, run: fakeRun(out(CERT)) }).ok).toBe(false);
  });
});
