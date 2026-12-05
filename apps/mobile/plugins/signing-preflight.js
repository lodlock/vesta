#!/usr/bin/env node
// Signing preflight for scripts/build-release.ps1: checks the selected
// official/community signing configuration BEFORE the script prompts for a
// password, runs the clean prebuild or starts Gradle. Gradle allocates a build
// number at configuration time (plugins/build-number.js), so a configuration
// mistake caught here costs no build number and no prebuild.
//
//   node plugins/signing-preflight.js --mode official|community
//        --credentials prompt|stored --mobile-root <dir>
//
// It reads the two Gradle property sources a release build is configured from:
//
//   <GRADLE_USER_HOME>/gradle.properties   default ~/.gradle/gradle.properties
//   ORG_GRADLE_PROJECT_<name>              process environment
//
// The file is parsed with java.util.Properties rules, as Gradle parses it, so
// the preflight sees the value Gradle will see. In particular a backslash is
// an escape character and quotation marks are kept literally:
//
//   LODNARB_OFFICIAL_STORE_FILE="C:\keys\lodnarb.jks"   ->  "C:keyslodnarb.jks"
//   LODNARB_OFFICIAL_STORE_FILE=C:/keys/lodnarb.jks     ->  C:/keys/lodnarb.jks
//
// It checks presence, the store path (absolute, quoted, eaten backslashes,
// exists, outside the checkout, PKCS12/JKS header, STORE_TYPE agreement), the
// community fingerprint, and the credential choice. It never opens the
// keystore: that needs the password, and plugins/lodnarb-signing.gradle does it
// (before allocation, and again before packaging). It never prints a password,
// only property names and whether they are present.
//
// This is an early check, not the authority. lodnarb-signing.gradle stays
// fail-closed on its own, for builds that do not go through the script.

/* global __dirname */
const { Buffer } = require("buffer");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PREFIX = { official: "LODNARB_OFFICIAL_", community: "LODNARB_COMMUNITY_" };
const PASSWORDS = ["STORE_PASSWORD", "KEY_PASSWORD"];

/**
 * java.util.Properties.load semantics (the subset that matters: comments,
 * continuations, separators, escapes, \uXXXX). Throws on a malformed \u escape,
 * as Java does — Gradle then fails before configuring anything.
 * @param {string} text the file decoded as ISO-8859-1
 * @returns {Map<string, string>} later keys win, as in Java
 */
function parseJavaProperties(text) {
  const out = new Map();
  const raw = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < raw.length; i++) {
    let line = raw[i].replace(/^[ \t\f]+/, "");
    if (line === "" || line[0] === "#" || line[0] === "!") continue;
    // A line continues while it ends in an odd number of backslashes.
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && i + 1 < raw.length) {
      line = line.slice(0, -1) + raw[++i].replace(/^[ \t\f]+/, "");
    }
    if (/(^|[^\\])(\\\\)*\\$/.test(line)) line = line.slice(0, -1);
    let k = 0;
    while (k < line.length) {
      const c = line[k];
      if (c === "\\") { k += 2; continue; }
      if (c === "=" || c === ":" || c === " " || c === "\t" || c === "\f") break;
      k++;
    }
    const keyRaw = line.slice(0, Math.min(k, line.length));
    let v = k;
    while (v < line.length && /[ \t\f]/.test(line[v])) v++;
    if (v < line.length && (line[v] === "=" || line[v] === ":")) v++;
    while (v < line.length && /[ \t\f]/.test(line[v])) v++;
    out.set(unescapeJava(keyRaw, i + 1), unescapeJava(line.slice(v), i + 1));
  }
  return out;
}

function unescapeJava(s, lineNo) {
  let r = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c !== "\\") { r += c; continue; }
    const n = s[++i];
    if (n === undefined) break;
    if (n === "u") {
      const hex = s.slice(i + 1, i + 5);
      if (!/^[0-9a-fA-F]{4}$/.test(hex)) {
        throw new Error(
          `line ${lineNo}: malformed \\uxxxx escape. A Windows path written with backslashes (C:\\users\\...) ` +
            "is read by Java as escapes; write it with forward slashes and no quotation marks",
        );
      }
      r += String.fromCharCode(parseInt(hex, 16));
      i += 4;
    } else r += { t: "\t", n: "\n", r: "\r", f: "\f" }[n] ?? n;
  }
  return r;
}

/** The keystore format from its first bytes, as lodnarb-signing.gradle sniffs it. */
function sniffStoreType(file, fsImpl = fs) {
  const fd = fsImpl.openSync(file, "r");
  try {
    const head = Buffer.alloc(4);
    const n = fsImpl.readSync(fd, head, 0, 4, 0);
    if (n === 4 && head.equals(Buffer.from([0xfe, 0xed, 0xfe, 0xed]))) return "JKS";
    if (n === 4 && head.equals(Buffer.from([0xce, 0xce, 0xce, 0xce]))) return "JCEKS";
    if (n >= 1 && head[0] === 0x30) return "PKCS12";
    return null;
  } finally {
    fsImpl.closeSync(fd);
  }
}

function normalizeFingerprint(text) {
  if (typeof text !== "string") return null;
  const hex = text.replace(/#.*$/gm, "").replace(/[\s:]/g, "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hex) ? hex : null;
}

/**
 * Problems with a STORE_FILE value that come from how it was written, not from
 * the file system. The usual cause: a Windows path pasted into a .properties
 * file with quotation marks and backslashes.
 */
function storePathFormatProblems(name, value) {
  const problems = [];
  if (/^["']|["']$/.test(value)) {
    problems.push(
      `${name} is wrapped in quotation marks; .properties files keep them as part of the value. Remove them`,
    );
  }
  const unquoted = value.replace(/^["']|["']$/g, "");
  if (/^[A-Za-z]:(?![\\/])/.test(unquoted)) {
    problems.push(
      `${name} is read as '${unquoted}', a Windows path whose backslashes were consumed as escape characters. ` +
        "Write it with forward slashes, for example C:/Users/<you>/keys/lodnarb-release.jks",
    );
  }
  return problems;
}

/**
 * @param {{ mode: "official"|"community", credentials: "prompt"|"stored", mobileRoot: string,
 *           env?: NodeJS.ProcessEnv, homedir?: string, fsImpl?: typeof fs }} o
 * @returns {{ ok: boolean, problems: string[], notes: string[] }}
 */
function preflight(o) {
  const env = o.env ?? process.env;
  const fsImpl = o.fsImpl ?? fs;
  const p = PREFIX[o.mode];
  if (!p) return { ok: false, problems: [`unknown signing mode '${o.mode}'`], notes: [] };
  if (o.credentials !== "prompt" && o.credentials !== "stored") {
    return { ok: false, problems: ["choose a credential source: prompt or stored"], notes: [] };
  }
  const problems = [];
  const notes = [];

  const userHome = env.GRADLE_USER_HOME || path.join(o.homedir ?? os.homedir(), ".gradle");
  const propsFile = path.join(userHome, "gradle.properties");
  let fileProps = new Map();
  if (fsImpl.existsSync(propsFile)) {
    try {
      fileProps = parseJavaProperties(fsImpl.readFileSync(propsFile).toString("latin1"));
    } catch (e) {
      return { ok: false, problems: [`${propsFile}: ${e.message}`], notes: [] };
    }
  }
  const fromEnv = (name) => {
    const v = env["ORG_GRADLE_PROJECT_" + name];
    return v === undefined ? undefined : v;
  };
  const fromFile = (name) => fileProps.get(name);
  const value = (name) => {
    const e = fromEnv(name);
    const f = fromFile(name);
    const v = e !== undefined ? e : f;
    return v === undefined || v.trim() === "" ? null : v.trim();
  };

  // Non-secret properties: one value, wherever it comes from.
  for (const suffix of ["STORE_FILE", "KEY_ALIAS", "STORE_TYPE", ...(o.mode === "community" ? ["CERT_SHA256"] : [])]) {
    const e = fromEnv(p + suffix);
    const f = fromFile(p + suffix);
    if (e !== undefined && f !== undefined && e.trim() !== f.trim()) {
      problems.push(`${p + suffix} is set both in ${propsFile} and by ORG_GRADLE_PROJECT_${p + suffix} with different values; keep exactly one`);
    }
  }
  for (const suffix of ["STORE_FILE", "KEY_ALIAS", ...(o.mode === "community" ? ["CERT_SHA256"] : [])]) {
    if (value(p + suffix) == null) problems.push(`${p + suffix} is not set (${propsFile} or ORG_GRADLE_PROJECT_${p + suffix})`);
  }

  // Credentials: the owner's explicit choice.
  const stored = PASSWORDS.filter((s) => fromFile(p + s) !== undefined && fromFile(p + s).trim() !== "");
  if (o.credentials === "prompt") {
    if (stored.length > 0) {
      problems.push(
        `-PromptForCredentials was chosen, but ${propsFile} also stores ${stored.map((s) => p + s).join(" and ")}. ` +
          "Use one source: remove the stored password(s), or choose -StoredCredentials",
      );
    }
  } else {
    for (const s of PASSWORDS) {
      if (value(p + s) == null) {
        problems.push(`-StoredCredentials was chosen, but ${p + s} is not set (${propsFile} or ORG_GRADLE_PROJECT_${p + s})`);
      }
    }
    for (const s of PASSWORDS) {
      const e = fromEnv(p + s);
      const f = fromFile(p + s);
      if (e !== undefined && f !== undefined && e !== f) {
        problems.push(`${p + s} is supplied by ORG_GRADLE_PROJECT_${p + s} and by ${propsFile} with different values; keep exactly one`);
      }
    }
  }

  // The store path, as Gradle will read it.
  const storeName = p + "STORE_FILE";
  const store = value(storeName);
  if (store != null) {
    const format = storePathFormatProblems(storeName, store);
    problems.push(...format);
    if (format.length === 0) {
      if (!path.isAbsolute(store) || (process.platform === "win32" && !/^([A-Za-z]:[\\/]|[\\/]{2})/.test(store))) {
        problems.push(`${storeName} must be an absolute path (it is resolved against nothing)`);
      } else if (!fsImpl.existsSync(store) || !fsImpl.statSync(store).isFile()) {
        problems.push(`the keystore named by ${storeName} does not exist: ${store}`);
      } else {
        const real = fsImpl.realpathSync(store);
        const checkout = path.resolve(o.mobileRoot, "..", "..");
        const realCheckout = fsImpl.existsSync(checkout) ? fsImpl.realpathSync(checkout) : checkout;
        if (real.toLowerCase().startsWith(realCheckout.toLowerCase() + path.sep)) {
          problems.push(`the keystore named by ${storeName} is inside this checkout; keep keystores outside the project directory`);
        } else {
          const sniffed = sniffStoreType(real, fsImpl);
          const declared = value(p + "STORE_TYPE")?.toUpperCase() ?? null;
          if (declared != null && !["PKCS12", "JKS"].includes(declared)) problems.push(`${p}STORE_TYPE must be PKCS12 or JKS`);
          else if (sniffed == null) problems.push(`the keystore named by ${storeName} is not a PKCS12 or JKS keystore`);
          else if (sniffed === "JCEKS") problems.push(`the keystore named by ${storeName} is JCEKS; convert it to PKCS12 (keytool -importkeystore)`);
          else if (declared != null && declared !== sniffed) problems.push(`${p}STORE_TYPE says ${declared} but the file is ${sniffed}`);
          else notes.push(`${storeName}: ${sniffed} keystore found outside the checkout`);
        }
      }
    }
  }

  if (o.mode === "official") {
    const pin = path.join(o.mobileRoot, "signing", "release-cert.sha256");
    if (!fsImpl.existsSync(pin) || normalizeFingerprint(fsImpl.readFileSync(pin, "utf8")) == null) {
      problems.push("apps/mobile/signing/release-cert.sha256 is missing or does not hold one SHA-256 fingerprint");
    }
  } else {
    const cert = value("LODNARB_COMMUNITY_CERT_SHA256");
    if (cert != null && normalizeFingerprint(cert) == null) problems.push("LODNARB_COMMUNITY_CERT_SHA256 is not one SHA-256 fingerprint");
  }

  notes.push(`credentials: ${o.credentials === "prompt" ? "prompted for this run only" : "stored Gradle properties (unattended)"}`);
  return { ok: problems.length === 0, problems, notes };
}

function main(argv) {
  const arg = (name) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const r = preflight({ mode: arg("--mode"), credentials: arg("--credentials"), mobileRoot: arg("--mobile-root") ?? path.resolve(__dirname, "..") });
  for (const n of r.notes) console.log(`SIGNING PREFLIGHT: ${n}`);
  for (const pr of r.problems) console.log(`SIGNING PREFLIGHT PROBLEM: ${pr}`);
  if (r.ok) console.log(`SIGNING PREFLIGHT: ${arg("--mode")} configuration OK (the keystore itself is opened and its certificate checked by Gradle before a build number is allocated)`);
  return r.ok ? 0 : 1;
}

if (require.main === module) process.exit(main(process.argv.slice(2)));

module.exports = { parseJavaProperties, storePathFormatProblems, sniffStoreType, preflight };
