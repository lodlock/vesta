#!/usr/bin/env node
// Verifies WHICH certificate signed a built APK, from the APK itself.
//
// The Gradle guard (plugins/with-android-signing.js) refuses to package a
// release build without the LODNARB release key configured. This is the second
// half: after the build, the APK's signer must be the owner's permanent release
// certificate, identified by its PUBLIC SHA-256 fingerprint pinned in
// apps/mobile/signing/release-cert.sha256. The fingerprint is not a secret; the
// keystore and its passwords never enter the repository.
//
//   node plugins/release-signing.js verify-apk <apk> --mode release|debug [--mobile-root <dir>]
//
//   release  FAILS unless the pin file exists and the APK has exactly one
//            signer whose certificate SHA-256 equals it. No pin, no apksigner,
//            an unverifiable APK, or a different certificate (including the
//            debug key) all stop the build.
//   debug    a build explicitly made with -PlodnarbDevSigning=debug. Prints the
//            signer and says it is NOT a production build. Fails only if the
//            APK does not verify at all.
//
// apksigner comes from the newest Android SDK build-tools under ANDROID_HOME /
// ANDROID_SDK_ROOT, or from LODNARB_APKSIGNER (a .js path runs under node; the
// build-script tests use that to stand in for the SDK tool, while the parsing
// and comparison below stay real).

const fs = require("fs");
const path = require("path");
const { spawnSync } = require("child_process");

const PIN_RELATIVE = path.join("signing", "release-cert.sha256");

/** Normalises "AB:cd:…" / "abcd…" to 64 lowercase hex characters, or null. */
function normalizeFingerprint(text) {
  if (typeof text !== "string") return null;
  const hex = text.replace(/#.*$/gm, "").replace(/[\s:]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * The pinned release fingerprint.
 * @returns {{ ok: true, value: string } | { ok: false, reason: string }}
 */
function readPinnedFingerprint(mobileRoot, fsImpl = fs) {
  const file = path.join(mobileRoot, PIN_RELATIVE);
  if (!fsImpl.existsSync(file)) {
    return { ok: false, reason: `no pinned release certificate: ${PIN_RELATIVE} does not exist (see docs/RELEASING.md)` };
  }
  const value = normalizeFingerprint(fsImpl.readFileSync(file, "utf8"));
  if (!value) return { ok: false, reason: `${PIN_RELATIVE} does not hold one SHA-256 fingerprint` };
  return { ok: true, value };
}

/** Signer certificate SHA-256 digests from `apksigner verify --print-certs` output. */
function parseSignerDigests(output) {
  const digests = [];
  const re = /^Signer #\d+ certificate SHA-256 digest:\s*([0-9a-fA-F:]+)\s*$/gm;
  let m;
  while ((m = re.exec(output)) !== null) {
    const d = normalizeFingerprint(m[1]);
    if (d) digests.push(d);
  }
  return digests;
}

function signerDns(output) {
  const dns = [];
  const re = /^Signer #\d+ certificate DN:\s*(.+?)\s*$/gm;
  let m;
  while ((m = re.exec(output)) !== null) dns.push(m[1]);
  return dns;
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
 * @returns {{ ok: boolean, lines: string[] }}
 */
function verifyApkSigner(apkPath, mode, { mobileRoot, env = process.env, run = spawnSync, fsImpl = fs } = {}) {
  const lines = [];
  const fail = (msg) => ({ ok: false, lines: [...lines, `SIGNING: ${msg}`] });
  if (mode !== "release" && mode !== "debug") return fail(`unknown mode '${mode}' (release|debug)`);

  let pin = null;
  if (mode === "release") {
    const read = readPinnedFingerprint(mobileRoot, fsImpl);
    if (!read.ok) return fail(read.reason);
    pin = read.value;
  }

  const tool = findApksigner(env, fsImpl);
  if (!tool) return fail("apksigner not found (set ANDROID_HOME, or LODNARB_APKSIGNER); the signer cannot be verified");
  const isBatch = /\.(bat|cmd)$/i.test(tool.command);
  // A .bat needs a shell on Windows; quote every argument for it.
  const args = [...tool.args, "verify", "--print-certs", apkPath];
  const r = isBatch
    ? run(`"${tool.command}"`, args.map((a) => `"${a}"`), { encoding: "utf8", windowsHide: true, shell: true })
    : run(tool.command, args, { encoding: "utf8", windowsHide: true });
  const out = `${r.stdout ?? ""}`;
  if (r.status !== 0) return fail(`apksigner could not verify ${apkPath} (exit ${r.status}): ${(r.stderr ?? "").trim()}`);

  const digests = parseSignerDigests(out);
  const dns = signerDns(out);
  if (digests.length === 0) return fail("apksigner reported no signer certificate");
  lines.push(`Signer certificate SHA-256: ${digests.join(", ")}${dns.length ? ` (${dns.join("; ")})` : ""}`);

  if (mode === "debug") {
    lines.push("DEBUG-SIGNED (-PlodnarbDevSigning=debug): NOT a production LODNARB build.");
    return { ok: true, lines };
  }
  if (digests.length !== 1) return fail(`expected exactly one signer, found ${digests.length}`);
  if (digests[0] !== pin) {
    return fail(`the APK is signed by ${digests[0]}, not the pinned LODNARB release certificate ${pin}`);
  }
  lines.push("Signed with the pinned LODNARB release certificate.");
  return { ok: true, lines };
}

function main(argv) {
  const [cmd, apk, ...rest] = argv;
  const opt = (name) => {
    const i = rest.indexOf(name);
    return i >= 0 ? rest[i + 1] : undefined;
  };
  if (cmd !== "verify-apk" || !apk) {
    process.stderr.write("usage: release-signing.js verify-apk <apk> --mode release|debug [--mobile-root <dir>]\n");
    return 2;
  }
  const mobileRoot = opt("--mobile-root") ?? path.resolve(__dirname, "..");
  const res = verifyApkSigner(apk, opt("--mode"), { mobileRoot });
  for (const l of res.lines) (res.ok ? process.stdout : process.stderr).write(`${l}\n`);
  return res.ok ? 0 : 1;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = {
  PIN_RELATIVE,
  normalizeFingerprint,
  readPinnedFingerprint,
  parseSignerDigests,
  findApksigner,
  verifyApkSigner,
};
