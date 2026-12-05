/* eslint-disable @typescript-eslint/no-require-imports */
import fs from "fs";
import os from "os";
import path from "path";

const {
  normalizeFingerprint,
  parseSignerDigests,
  readPinnedFingerprint,
  readSigningStamp,
  verifyApkSigner,
} = require("../release-signing");

// The real official pin, as supplied by the owner.
const OFFICIAL_COLON = "CB:75:2B:5C:A0:5C:AF:FE:4C:CE:B7:0B:3D:C2:86:6D:6C:C6:B7:C1:C2:F3:B9:C7:D2:48:38:9A:CE:65:79:CB";
const OFFICIAL = OFFICIAL_COLON.replace(/:/g, "").toLowerCase();
const COMMUNITY = "a1".repeat(32);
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
const DEBUG_DN = "CN=Android Debug, O=Android, C=US";
const env = { LODNARB_APKSIGNER: "fake-apksigner" };

/** An embedded app.config carrying a signing stamp. */
const config = (signing: unknown) => async () => ({ extra: { buildProvenance: { schema: 3, signing } } });
const stamp = (mode: string, certSha256?: string) => config({ mode, buildType: "release", ...(certSha256 ? { certSha256 } : {}) });

async function verify(mode: string, opts: { pin?: string | null; signer?: string; dn?: string; readConfig?: () => Promise<unknown>; status?: number; expectedSha256?: string; env?: object }) {
  return verifyApkSigner("x.apk", mode, {
    mobileRoot: mobileRootWithPin(opts.pin === undefined ? `${colon(OFFICIAL)}\n` : opts.pin),
    env: opts.env ?? env,
    run: fakeRun(opts.status ? "" : out(opts.signer ?? OFFICIAL, opts.dn), opts.status ?? 0),
    readConfig: opts.readConfig,
    expectedSha256: opts.expectedSha256,
  });
}
const text = (r: { lines: string[] }) => r.lines.join("\n");

describe("release-signing", () => {
  it("normalises fingerprints in either notation and ignores comments", () => {
    expect(normalizeFingerprint(colon(OFFICIAL))).toBe(OFFICIAL);
    expect(normalizeFingerprint(`# LODNARB release certificate\n${OFFICIAL}\n`)).toBe(OFFICIAL);
    expect(normalizeFingerprint("abc")).toBeNull();
  });

  it("reads signer digests from apksigner output", () => {
    expect(parseSignerDigests(out(OFFICIAL))).toEqual([OFFICIAL]);
    expect(parseSignerDigests(out(colon(OFFICIAL)))).toEqual([OFFICIAL]);
    expect(parseSignerDigests("Verifies\n")).toEqual([]);
  });

  it("the repository pins exactly the official PostCog certificate the owner supplied", () => {
    const shipped = readPinnedFingerprint(path.resolve(__dirname, "..", ".."));
    expect(shipped).toEqual({
      ok: true,
      value: OFFICIAL,
    });
  });

  it("reads only well-formed signing stamps", () => {
    const s = (signing: unknown) => readSigningStamp({ extra: { buildProvenance: { signing } } });
    expect(s({ mode: "community", buildType: "release", certSha256: COMMUNITY })).toEqual({
      mode: "community",
      buildType: "release",
      certSha256: COMMUNITY,
    });
    expect(s({ mode: "release", buildType: "release" })).toBeNull();
    expect(s({ mode: "official" })).toBeNull();
    expect(s(undefined)).toBeNull();
  });

  describe("official", () => {
    it("passes only for the pinned certificate with a matching official stamp", async () => {
      const r = await verify("official", { readConfig: stamp("official", OFFICIAL) });
      expect(r.ok).toBe(true);
      expect(text(r)).toContain("Signed with the pinned official PostCog LODNARB certificate.");
    });

    it("rejects any other signer, including a debug key", async () => {
      const other = await verify("official", { signer: OTHER, readConfig: stamp("official", OFFICIAL) });
      expect(other.ok).toBe(false);
      expect(text(other)).toContain("not the pinned official certificate");
      const debug = await verify("official", { signer: OTHER, dn: DEBUG_DN, readConfig: stamp("official", OFFICIAL) });
      expect(debug.ok).toBe(false);
      expect(text(debug)).toContain("Android debug key");
    });

    it("fails closed without a pin, without apksigner, on an unverifiable APK or more than one signer", async () => {
      expect((await verify("official", { pin: null, readConfig: stamp("official", OFFICIAL) })).ok).toBe(false);
      const noTool = await verify("official", { env: {}, readConfig: stamp("official", OFFICIAL) });
      expect(noTool.ok).toBe(false);
      expect(text(noTool)).toContain("apksigner not found");
      expect((await verify("official", { status: 1, readConfig: stamp("official", OFFICIAL) })).ok).toBe(false);
      const two = await verifyApkSigner("x.apk", "official", {
        mobileRoot: mobileRootWithPin(OFFICIAL),
        env,
        run: fakeRun(`${out(OFFICIAL)}Signer #2 certificate SHA-256 digest: ${OTHER}\n`),
        readConfig: stamp("official", OFFICIAL),
      });
      expect(two.ok).toBe(false);
    });

    it("requires the APK's own provenance to say official", async () => {
      for (const readConfig of [stamp("community", OFFICIAL), stamp("development"), config(undefined)]) {
        expect((await verify("official", { readConfig })).ok).toBe(false);
      }
      const unreadable = await verify("official", { readConfig: async () => Promise.reject(new Error("no app.config")) });
      expect(unreadable.ok).toBe(false);
      expect(text(unreadable)).toContain("cannot read the APK's embedded provenance");
    });
  });

  describe("community", () => {
    it("passes for the developer's own declared certificate, with no PostCog credential involved", async () => {
      const r = await verify("community", { signer: COMMUNITY, readConfig: stamp("community", COMMUNITY) });
      expect(r.ok).toBe(true);
      expect(text(r)).toContain("COMMUNITY-SIGNED");
      expect(text(r)).toContain("NOT an official PostCog build");
    });

    it("works in a checkout without the official pin", async () => {
      const r = await verify("community", { pin: null, signer: COMMUNITY, readConfig: stamp("community", COMMUNITY) });
      expect(r.ok).toBe(true);
    });

    it("refuses the official certificate, a debug key, or a signer the APK does not declare", async () => {
      const official = await verify("community", { signer: OFFICIAL, readConfig: stamp("community", OFFICIAL) });
      expect(official.ok).toBe(false);
      expect(text(official)).toContain("official PostCog certificate");
      expect((await verify("community", { signer: COMMUNITY, dn: DEBUG_DN, readConfig: stamp("community", COMMUNITY) })).ok).toBe(false);
      const undeclared = await verify("community", { signer: OTHER, readConfig: stamp("community", COMMUNITY) });
      expect(undeclared.ok).toBe(false);
      expect(text(undeclared)).toContain("not the community certificate it declares");
      expect((await verify("community", { signer: COMMUNITY, readConfig: stamp("community") })).ok).toBe(false);
    });

    it("honours --expected-sha256 when given", async () => {
      expect((await verify("community", { signer: COMMUNITY, readConfig: stamp("community", COMMUNITY), expectedSha256: colon(COMMUNITY) })).ok).toBe(true);
      expect((await verify("community", { signer: COMMUNITY, readConfig: stamp("community", COMMUNITY), expectedSha256: OTHER })).ok).toBe(false);
      expect((await verify("community", { signer: COMMUNITY, readConfig: stamp("community", COMMUNITY), expectedSha256: "nope" })).ok).toBe(false);
    });

    it("an official-stamped APK is not a community build, and vice versa", async () => {
      expect((await verify("community", { signer: COMMUNITY, readConfig: stamp("official", COMMUNITY) })).ok).toBe(false);
    });
  });

  describe("development", () => {
    it("reports the signer and says it is not a production build", async () => {
      const r = await verify("development", { signer: OTHER, dn: DEBUG_DN, readConfig: stamp("development") });
      expect(r.ok).toBe(true);
      expect(text(r)).toContain("NOT a production LODNARB build");
    });

    it("refuses an APK whose provenance is not development, or that carries the official signature", async () => {
      expect((await verify("development", { signer: OTHER, readConfig: stamp("community", OTHER) })).ok).toBe(false);
      expect((await verify("development", { signer: OFFICIAL, readConfig: stamp("development") })).ok).toBe(false);
    });
  });

  it("refuses an unknown or retired mode name", async () => {
    for (const mode of ["auto", "release", "debug"]) {
      const r = await verify(mode, { readConfig: stamp("official", OFFICIAL) });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("unknown mode");
    }
  });
});
