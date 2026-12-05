/* eslint-disable @typescript-eslint/no-require-imports */
import fs from "fs";
import os from "os";
import path from "path";

const {
  normalizeFingerprint,
  parseApksignerOutput,
  singleSignerCertificate,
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

/** `apksigner verify --verbose --print-certs` output; build-tools 37 names the signer by scheme. */
const out = (digest: string, dn = "CN=PostCog", label = "V2 Signer:") =>
  `Verifies\nNumber of signers: 1\n${label} certificate DN: ${dn}\n${label} certificate SHA-256 digest: ${digest}\n`;
const FIXTURES = path.join(__dirname, "fixtures", "apksigner");
const fixture = (name: string) => fs.readFileSync(path.join(FIXTURES, name), "utf8");
// Real output for the build-1210 official APK (public certificate data only).
const REAL_37 = fixture("build-tools-37.0.0-v2-official.txt");
const REAL_36 = fixture("build-tools-36.1.0-v2-official.txt");
// The same signer's PUBLIC KEY digest, which must never be taken for the certificate's.
const PUBKEY = "722eabf6f85c040f0999160b7951df388830e42ba65a10b06d7e7aa767c6866b";
const DEBUG_DN = "CN=Android Debug, O=Android, C=US";
const env = { LODNARB_APKSIGNER: "fake-apksigner" };

/** An embedded app.config carrying a signing stamp. */
const config = (signing: unknown) => async () => ({ extra: { buildProvenance: { schema: 3, signing } } });
const stamp = (mode: string, certSha256?: string) => config({ mode, buildType: "release", ...(certSha256 ? { certSha256 } : {}) });

async function verify(mode: string, opts: { pin?: string | null; signer?: string; dn?: string; stdout?: string; readConfig?: () => Promise<unknown>; status?: number; expectedSha256?: string; env?: object }) {
  return verifyApkSigner("x.apk", mode, {
    mobileRoot: mobileRootWithPin(opts.pin === undefined ? `${colon(OFFICIAL)}\n` : opts.pin),
    env: opts.env ?? env,
    run: fakeRun(opts.status ? "" : (opts.stdout ?? out(opts.signer ?? OFFICIAL, opts.dn)), opts.status ?? 0),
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

  describe("apksigner output (both formats, fail-closed)", () => {
    const only = (stdout: string) => singleSignerCertificate(parseApksignerOutput(stdout));

    it("reads the real build-tools 37.0.0 'V2 Signer:' output of the official APK", () => {
      const p = parseApksignerOutput(REAL_37);
      expect(p.verifies).toBe(true);
      expect(p.numberOfSigners).toBe(1);
      expect(p.problems).toEqual([]);
      expect(p.signers).toEqual([
        { label: "V2 Signer", scheme: "V2", index: null, certSha256: OFFICIAL, dn: "CN=LODNARB, O=PostCog", publicKeySha256: PUBKEY },
      ]);
      expect(only(REAL_37)).toMatchObject({ ok: true, certSha256: OFFICIAL, dns: ["CN=LODNARB, O=PostCog"] });
    });

    it("reads the real build-tools 36.1.0 legacy 'Signer #1' output of the same APK identically", () => {
      const p = parseApksignerOutput(REAL_36);
      expect(p.signers).toEqual([
        { label: "Signer #1", scheme: "any", index: 1, certSha256: OFFICIAL, dn: "CN=LODNARB, O=PostCog", publicKeySha256: PUBKEY },
      ]);
      expect(only(REAL_36)).toMatchObject({ ok: true, certSha256: OFFICIAL });
    });

    it("accepts colon notation and LF or CRLF line endings", () => {
      expect(only(out(colon(OFFICIAL)))).toMatchObject({ ok: true, certSha256: OFFICIAL });
      expect(only(out(OFFICIAL).replace(/\n/g, "\r\n"))).toMatchObject({ ok: true, certSha256: OFFICIAL });
      expect(only(out(OFFICIAL, "CN=PostCog", "Signer #1"))).toMatchObject({ ok: true, certSha256: OFFICIAL });
    });

    it("never takes a public-key digest for the certificate digest", () => {
      const keyOnly = REAL_37.split(/\r?\n/).filter((l) => !/certificate SHA-256 digest/.test(l)).join("\n");
      const p = parseApksignerOutput(keyOnly);
      expect(p.signers[0].certSha256).toBeNull();
      expect(p.signers[0].publicKeySha256).toBe(PUBKEY);
      const r = only(keyOnly);
      expect(r.ok).toBe(false);
      expect(r.reason).toContain("printed no certificate SHA-256 digest");
      // A public key digest that happens to equal the pin does not make the certificate the pin.
      const spoof = out(OTHER) + `V2 Signer: public key SHA-256 digest: ${OFFICIAL}\n`;
      expect(only(spoof)).toMatchObject({ ok: true, certSha256: OTHER });
    });

    it("fails closed on a missing or malformed certificate digest", () => {
      const missing = only("Verifies\nNumber of signers: 1\nV2 Signer: certificate DN: CN=PostCog\n");
      expect(missing.ok).toBe(false);
      expect(missing.reason).toContain("printed no certificate SHA-256 digest");
      const short = only(out("cb752b5c"));
      expect(short.ok).toBe(false);
      expect(short.reason).toContain("is not one SHA-256 fingerprint");
      const none = only("Verifies\nNumber of signers: 1\n");
      expect(none.ok).toBe(false);
      expect(none.reason).toContain("no signer certificate");
    });

    it("fails closed on an invalid signature", () => {
      for (const bad of [out(OFFICIAL).replace("Verifies", "DOES NOT VERIFY"), out(OFFICIAL).replace("Verifies\n", ""),
        `${out(OFFICIAL)}ERROR: APK Signature Scheme v2 signer #1: digest mismatch\n`]) {
        expect(only(bad).ok).toBe(false);
      }
    });

    it("fails closed on more than one signer, in either format, or two certificates across schemes", () => {
      const twoLegacy = `Verifies\nNumber of signers: 2\nSigner #1 certificate SHA-256 digest: ${OFFICIAL}\nSigner #2 certificate SHA-256 digest: ${OTHER}\n`;
      expect(only(twoLegacy)).toMatchObject({ ok: false, reason: expect.stringContaining("apksigner reports 2") });
      // Even if the count line were to claim one signer, two labelled signers in one scheme refuse.
      const twoV2 = `Verifies\nNumber of signers: 1\nV2 Signer #1: certificate SHA-256 digest: ${OFFICIAL}\nV2 Signer #2: certificate SHA-256 digest: ${OTHER}\n`;
      expect(only(twoV2)).toMatchObject({ ok: false, reason: expect.stringContaining("found 2 V2 signers") });
      // A v2 and a v3 block naming different certificates (e.g. rotation) are not "one signer".
      const rotated = `${out(OFFICIAL)}V3.0 Signer: certificate SHA-256 digest: ${OTHER}\n`;
      expect(only(rotated)).toMatchObject({ ok: false, reason: expect.stringContaining("exactly one signer certificate, found 2") });
      // The same certificate under v2 and v3 is one signer.
      const sameAcrossSchemes = `${out(OFFICIAL)}V3.0 Signer: certificate SHA-256 digest: ${OFFICIAL}\n`;
      expect(only(sameAcrossSchemes)).toMatchObject({ ok: true, certSha256: OFFICIAL, labels: ["V2 Signer", "V3.0 Signer"] });
    });

    it("requires the signer count, and refuses an unknown signer label instead of skipping it", () => {
      const noCount = only(`Verifies\nV2 Signer: certificate SHA-256 digest: ${OFFICIAL}\n`);
      expect(noCount).toMatchObject({ ok: false, reason: expect.stringContaining("Number of signers") });
      const future = only(`Verifies\nNumber of signers: 1\nV5 Signer: certificate SHA-256 digest: ${OFFICIAL}\n`);
      expect(future).toMatchObject({ ok: false, reason: expect.stringContaining('unrecognised apksigner signer label "V5 Signer"') });
    });

    it("keeps a source-stamp certificate apart from the APK signer", () => {
      const p = parseApksignerOutput(`${out(OFFICIAL)}Source Stamp Signer: certificate SHA-256 digest: ${OTHER}\n`);
      expect(p.sourceStamp).toEqual({ certSha256: OTHER });
      expect(singleSignerCertificate(p)).toMatchObject({ ok: true, certSha256: OFFICIAL });
    });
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

    it("passes on the real build-tools 37.0.0 and 36.1.0 output of build 1210, asking apksigner for --verbose", async () => {
      for (const stdout of [REAL_37, REAL_36]) {
        const run = fakeRun(stdout);
        const r = await verifyApkSigner("x.apk", "official", {
          mobileRoot: mobileRootWithPin(OFFICIAL),
          env,
          run,
          readConfig: stamp("official", OFFICIAL),
        });
        expect(r.ok).toBe(true);
        expect(text(r)).toContain("CN=LODNARB, O=PostCog");
        expect(run.mock.calls[0]).toEqual(expect.arrayContaining([expect.arrayContaining(["verify", "--verbose", "--print-certs"])]));
      }
    });

    it("refuses a certificate digest that is not the pin even when the public-key digest is", async () => {
      const r = await verify("official", { stdout: `${out(OTHER)}V2 Signer: public key SHA-256 digest: ${OFFICIAL}\n`, readConfig: stamp("official", OFFICIAL) });
      expect(r.ok).toBe(false);
      expect(text(r)).toContain("not the pinned official certificate");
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
        run: fakeRun(out(OFFICIAL).replace("Number of signers: 1", "Number of signers: 2") + `V2 Signer #2: certificate SHA-256 digest: ${OTHER}\n`),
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
