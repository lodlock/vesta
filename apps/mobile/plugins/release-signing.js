#!/usr/bin/env node
// Verifies WHICH certificate signed a built APK, from the APK itself, and that
// the APK's embedded signing provenance agrees with it.
//
// plugins/lodnarb-signing.gradle refuses to package a release build unless an
// explicit signing mode is selected and, for official/community, the selected
// key's certificate matches the expected fingerprint. This is the second half:
// after the build, the APK's actual signer (apksigner) and the signing stamp
// the build embedded in assets/app.config (plugins/with-build-provenance.js)
// must both say the same thing as the mode that was asked for.
//
//   node plugins/release-signing.js verify-apk <apk> --mode official|community|development
//        [--expected-sha256 <fingerprint>] [--mobile-root <dir>]
//
//   official     FAILS unless the pin apps/mobile/signing/release-cert.sha256
//                exists, the APK has exactly one signer, that signer is the
//                pin, and the APK's stamp says official with the same
//                certificate.
//   community    FAILS unless the APK has exactly one signer, its stamp says
//                community, the signer equals the stamp's certificate (and
//                --expected-sha256, when given), and the signer is neither the
//                official certificate nor an Android debug key.
//   development  a debug-signed, NON-PRODUCTION build. Prints the signer and
//                says so; fails if the APK does not verify, its stamp does not
//                say development, or the signer is the official certificate.
//
// The fingerprint is public; the keystore and its passwords never pass through
// here. apksigner comes from the newest Android SDK build-tools under
// ANDROID_HOME / ANDROID_SDK_ROOT, or from LODNARB_APKSIGNER (a .js path runs
// under node; the build-script tests use that to stand in for the SDK tool,
// while the parsing and comparison below stay real).

/* global __dirname */
const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const PIN_RELATIVE = path.join("signing", "release-cert.sha256");
const MODES = ["official", "community", "development"];

/** Normalises "AB:cd:…" / "abcd…" to 64 lowercase hex characters, or null. */
function normalizeFingerprint(text) {
  if (typeof text !== "string") return null;
  const hex = text.replace(/#.*$/gm, "").replace(/[\s:]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

const colon = (hex) => hex.toUpperCase().match(/../g).join(":");

/**
 * The pinned official fingerprint.
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
function readPinnedFingerprint(mobileRoot, fsImpl = fs) {
  const file = path.join(mobileRoot, PIN_RELATIVE);
  if (!fsImpl.existsSync(file)) {
    return { ok: false, reason: `no pinned official certificate: ${PIN_RELATIVE} does not exist (see docs/RELEASING.md)` };
  }
  const value = normalizeFingerprint(fsImpl.readFileSync(file, "utf8"));
  if (!value) return { ok: false, reason: `${PIN_RELATIVE} does not hold one SHA-256 fingerprint` };
  return { ok: true, value };
}

/**
 * What `apksigner verify --verbose --print-certs` said, parsed fail-closed.
 *
 * apksigner names each signer it prints, and the naming changed between
 * SDK build-tools releases:
 *
 *   build-tools <= 36.1.0   "Signer #1 certificate SHA-256 digest: <hex>"
 *   build-tools 37.0.0      "V2 Signer: certificate SHA-256 digest: <hex>"
 *                           (one label per scheme: V1, V2, V3.0, V3.1, V3.2
 *                           Hybrid Classical/PQC; "Signer #N" when a scheme
 *                           has more than one signer)
 *
 * Both are read. Every line that carries a certificate, key or public-key
 * field is attributed to its label, and a label this parser does not know is
 * a problem, never skipped: a future format must fail loudly, not quietly
 * yield zero or fewer signers. "Source Stamp Signer" is a source-stamp
 * certificate, not an APK signer, and is reported separately. A signer's
 * "public key SHA-256 digest" is a different value from its certificate's
 * and is never used as one.
 *
 * @returns {{
 *   verifies: boolean, doesNotVerify: boolean, numberOfSigners: number|null,
 *   signers: {label: string, scheme: string, index: number|null, certSha256: string|null,
 *             dn: string|null, publicKeySha256: string|null}[],
 *   sourceStamp: {certSha256: string|null} | null,
 *   problems: string[],
 * }}
 */
function parseApksignerOutput(output) {
  const result = { verifies: false, doesNotVerify: false, numberOfSigners: null, signers: [], sourceStamp: null, problems: [] };
  const byLabel = new Map();
  const FIELD = /^(.+?):? (certificate DN|certificate SHA-256 digest|certificate SHA-1 digest|certificate MD5 digest|key algorithm|key size \(bits\)|public key SHA-256 digest|public key SHA-1 digest|public key MD5 digest): ?(.*)$/;
  const LEGACY = /^Signer #(\d+)$/;
  const SCHEMED = /^(V1|V2|V3\.0|V3\.1|V3\.2 Hybrid Classical|V3\.2 Hybrid PQC) Signer(?: #(\d+))?(?: \([^()]*\))?$/;
  for (const raw of `${output ?? ""}`.split(/\r?\n/)) {
    const line = raw.trimEnd();
    if (line === "Verifies") { result.verifies = true; continue; }
    if (line === "DOES NOT VERIFY") { result.doesNotVerify = true; continue; }
    if (/^ERROR:/.test(line)) { result.problems.push(`apksigner reported an error: ${line}`); continue; }
    const count = /^Number of signers: (.*)$/.exec(line);
    if (count) {
      const n = /^\d+$/.test(count[1].trim()) ? Number(count[1].trim()) : NaN;
      if (Number.isNaN(n)) result.problems.push(`unreadable "Number of signers" line: ${line}`);
      else if (result.numberOfSigners !== null && result.numberOfSigners !== n) result.problems.push("apksigner reported two different signer counts");
      else result.numberOfSigners = n;
      continue;
    }
    const m = FIELD.exec(line);
    if (!m) continue;
    const label = m[1].replace(/:$/, "");
    const field = m[2];
    const value = m[3].trim();
    let entry = byLabel.get(label);
    if (!entry) {
      if (label === "Source Stamp Signer") {
        entry = { kind: "stamp", label, fields: {} };
      } else {
        const legacy = LEGACY.exec(label);
        const schemed = legacy ? null : SCHEMED.exec(label);
        if (!legacy && !schemed) {
          result.problems.push(`unrecognised apksigner signer label "${label}" (line: ${line})`);
          continue;
        }
        entry = legacy
          ? { kind: "signer", label, scheme: "any", index: Number(legacy[1]), fields: {} }
          : { kind: "signer", label, scheme: schemed[1], index: schemed[2] ? Number(schemed[2]) : null, fields: {} };
      }
      byLabel.set(label, entry);
    }
    if (Object.prototype.hasOwnProperty.call(entry.fields, field) && entry.fields[field] !== value) {
      result.problems.push(`apksigner printed two different "${field}" values for ${label}`);
      continue;
    }
    entry.fields[field] = value;
  }
  for (const entry of byLabel.values()) {
    const rawCert = entry.fields["certificate SHA-256 digest"];
    const cert = rawCert === undefined ? null : normalizeFingerprint(rawCert);
    if (rawCert !== undefined && !cert) result.problems.push(`${entry.label}: certificate SHA-256 digest "${rawCert}" is not one SHA-256 fingerprint`);
    if (entry.kind === "stamp") {
      result.sourceStamp = { certSha256: cert };
      continue;
    }
    if (rawCert === undefined) result.problems.push(`${entry.label}: apksigner printed no certificate SHA-256 digest`);
    const rawKey = entry.fields["public key SHA-256 digest"];
    result.signers.push({
      label: entry.label,
      scheme: entry.scheme,
      index: entry.index,
      certSha256: cert,
      dn: entry.fields["certificate DN"] ?? null,
      publicKeySha256: rawKey === undefined ? null : normalizeFingerprint(rawKey),
    });
  }
  return result;
}

/**
 * The one signer certificate apksigner attests, or why there is not exactly one.
 * @returns {{ ok: true, certSha256: string, dns: string[], labels: string[] } | { ok: false, reason: string }}
 */
function singleSignerCertificate(parsed) {
  const no = (reason) => ({ ok: false, reason });
  if (parsed.doesNotVerify || !parsed.verifies) return no('apksigner did not report "Verifies"');
  if (parsed.problems.length) return no(`apksigner output could not be read safely: ${parsed.problems.join("; ")}`);
  if (parsed.signers.length === 0) return no("apksigner reported no signer certificate");
  if (parsed.numberOfSigners === null) return no('apksigner did not report "Number of signers" (it must run with --verbose)');
  if (parsed.numberOfSigners !== 1) return no(`expected exactly one signer, apksigner reports ${parsed.numberOfSigners}`);
  const perScheme = new Map();
  for (const s of parsed.signers) perScheme.set(s.scheme, (perScheme.get(s.scheme) ?? 0) + 1);
  for (const [scheme, n] of perScheme) {
    if (n !== 1) return no(`expected exactly one signer, found ${n} ${scheme === "any" ? "" : `${scheme} `}signers`);
  }
  const certs = [...new Set(parsed.signers.map((s) => s.certSha256))];
  if (certs.length !== 1) {
    return no(`expected exactly one signer certificate, found ${certs.length}: ${certs.map(colon).join(", ")}`);
  }
  return {
    ok: true,
    certSha256: certs[0],
    dns: [...new Set(parsed.signers.map((s) => s.dn).filter((d) => d !== null))],
    labels: parsed.signers.map((s) => s.label),
  };
}

/**
 * The signing stamp from an APK's embedded config, validated. Anything
 * malformed is `null` ("not recorded"), never a guess.
 * @returns {{mode: string, buildType: string, certSha256: string|null} | null}
 */
function readSigningStamp(config) {
  const s = config && config.extra && config.extra.buildProvenance && config.extra.buildProvenance.signing;
  if (!s || typeof s !== "object") return null;
  if (![...MODES, "not-selected"].includes(s.mode)) return null;
  if (s.buildType !== "release" && s.buildType !== "debug") return null;
  return { mode: s.mode, buildType: s.buildType, certSha256: normalizeFingerprint(s.certSha256) };
}

/** Reads and parses assets/app.config out of an APK. */
async function readEmbeddedConfig(apkPath, fsImpl = fs) {
  const JSZip = require("jszip");
  const zip = await JSZip.loadAsync(fsImpl.readFileSync(apkPath));
  const entry = zip.file("assets/app.config");
  if (!entry) throw new Error(`${apkPath} contains no assets/app.config`);
  return JSON.parse(await entry.async("string"));
}

function compareVersionsDesc(a, b) {
  const pa = a.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split(/[.-]/).map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pb[i] ?? 0) - (pa[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** @returns {{ command: string, args: string[] } | null} */
function findApksigner(env = process.env, fsImpl = fs) {
  if (env.LODNARB_APKSIGNER) {
    const p = env.LODNARB_APKSIGNER;
    return p.endsWith(".js") ? { command: process.execPath, args: [p] } : { command: p, args: [] };
  }
  const sdk = env.ANDROID_HOME || env.ANDROID_SDK_ROOT;
  if (!sdk) return null;
  const tools = path.join(sdk, "build-tools");
  if (!fsImpl.existsSync(tools)) return null;
  const versions = fsImpl.readdirSync(tools).sort(compareVersionsDesc);
  for (const v of versions) {
    for (const name of process.platform === "win32" ? ["apksigner.bat"] : ["apksigner"]) {
      const candidate = path.join(tools, v, name);
      if (fsImpl.existsSync(candidate)) return { command: candidate, args: [] };
    }
  }
  return null;
}

/**
 * @param {string} apkPath
 * @param {string} mode official | community | development
 * @param {{ mobileRoot: string, expectedSha256?: string, env?: object, run?: Function,
 *           fsImpl?: object, readConfig?: (apk: string) => Promise<object> }} options
 * @returns {Promise<{ ok: boolean, lines: string[] }>}
 */
async function verifyApkSigner(apkPath, mode, options = {}) {
  const { mobileRoot, expectedSha256, env = process.env, run = spawnSync, fsImpl = fs } = options;
  const readConfig = options.readConfig ?? ((apk) => readEmbeddedConfig(apk, fsImpl));
  const lines = [];
  const fail = (msg) => ({ ok: false, lines: [...lines, `SIGNING: ${msg}`] });
  if (!MODES.includes(mode)) return fail(`unknown mode '${mode}' (official|community|development)`);

  // The official pin: required for official, and the thing community and
  // development builds must NOT be signed with. A missing pin is fatal only
  // where it is the expectation.
  const pinRead = readPinnedFingerprint(mobileRoot, fsImpl);
  const pin = pinRead.ok ? pinRead.value : null;
  if (mode === "official" && !pin) return fail(pinRead.reason);

  let expected = null;
  if (expectedSha256 !== undefined) {
    expected = normalizeFingerprint(expectedSha256);
    if (!expected) return fail("--expected-sha256 is not one SHA-256 fingerprint");
  }

  let stamp;
  try {
    stamp = readSigningStamp(await readConfig(apkPath));
  } catch (e) {
    return fail(`cannot read the APK's embedded provenance: ${e && e.message ? e.message : e}`);
  }
  if (!stamp) return fail("the APK's embedded provenance records no signing mode; it was not built by this signing configuration");
  if (stamp.mode !== mode || stamp.buildType !== "release") {
    return fail(`the APK's embedded provenance says ${stamp.mode} (${stamp.buildType} build type), but ${mode} was requested`);
  }

  const tool = findApksigner(env, fsImpl);
  if (!tool) return fail("apksigner not found (set ANDROID_HOME, or LODNARB_APKSIGNER); the signer cannot be verified");
  const isBatch = /\.(bat|cmd)$/i.test(tool.command);
  // A .bat needs a shell on Windows; quote every argument for it.
  // --verbose: "Verifies" and "Number of signers" are required evidence below.
  const args = [...tool.args, "verify", "--verbose", "--print-certs", apkPath];
  const r = isBatch
    ? run(`"${tool.command}"`, args.map((a) => `"${a}"`), { encoding: "utf8", windowsHide: true, shell: true })
    : run(tool.command, args, { encoding: "utf8", windowsHide: true });
  const out = `${r.stdout ?? ""}`;
  if (r.status !== 0) return fail(`apksigner could not verify ${apkPath} (exit ${r.status}): ${(r.stderr ?? "").trim()}`);

  const single = singleSignerCertificate(parseApksignerOutput(out));
  if (!single.ok) return fail(single.reason);
  const signer = single.certSha256;
  const dns = single.dns;
  lines.push(`Signer certificate SHA-256: ${colon(signer)}${dns.length ? ` (${dns.join("; ")})` : ""} [${single.labels.join(", ")}]`);
  const debugDn = dns.some((dn) => /CN=Android Debug/i.test(dn));

  if (mode === "development") {
    if (pin && signer === pin) return fail("a development build is signed with the official certificate; use --mode official");
    lines.push("DEVELOPMENT-SIGNED (lodnarbSigningMode=development): NOT a production LODNARB build.");
    return { ok: true, lines };
  }
  if (debugDn) return fail(`the APK is signed with an Android debug key, which ${mode} mode never accepts`);
  if (mode === "official") {
    if (signer !== pin) return fail(`the APK is signed by ${colon(signer)}, not the pinned official certificate ${colon(pin)}`);
    if (stamp.certSha256 !== pin) return fail("the APK's embedded provenance names a different certificate than the official pin");
    if (expected && expected !== pin) return fail("--expected-sha256 is not the official pin");
    lines.push("Signed with the pinned official PostCog LODNARB certificate.");
    return { ok: true, lines };
  }
  // community
  if (pin && signer === pin) return fail("a community build is signed with the official PostCog certificate; use --mode official");
  if (!stamp.certSha256) return fail("the APK's embedded provenance records no community certificate");
  if (signer !== stamp.certSha256) {
    return fail(`the APK is signed by ${colon(signer)}, not the community certificate it declares ${colon(stamp.certSha256)}`);
  }
  if (expected && signer !== expected) return fail(`the APK is signed by ${colon(signer)}, not --expected-sha256 ${colon(expected)}`);
  lines.push("COMMUNITY-SIGNED: signed with the developer's own key; NOT an official PostCog build.");
  return { ok: true, lines };
}

async function main(argv) {
  const [cmd, apk, ...rest] = argv;
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd !== "verify-apk" || !apk) {
    process.stderr.write(
      "usage: release-signing.js verify-apk <apk> --mode official|community|development [--expected-sha256 <fp>] [--mobile-root <dir>]\n",
    );
    return 2;
  }
  const mobileRoot = opt("--mobile-root") ?? path.resolve(__dirname, "..");
  const res = await verifyApkSigner(apk, opt("--mode"), { mobileRoot, expectedSha256: opt("--expected-sha256") });
  for (const l of res.lines) (res.ok ? process.stdout : process.stderr).write(`${l}\n`);
  return res.ok ? 0 : 1;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      process.stderr.write(`SIGNING: ${e && e.stack ? e.stack : e}\n`);
      process.exitCode = 1;
    },
  );
}

module.exports = {
  PIN_RELATIVE,
  MODES,
  normalizeFingerprint,
  readPinnedFingerprint,
  parseApksignerOutput,
  singleSignerCertificate,
  readSigningStamp,
  findApksigner,
  verifyApkSigner,
};
