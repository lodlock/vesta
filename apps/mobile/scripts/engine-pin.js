#!/usr/bin/env node
// Which Bestagon source belongs to this commit of LODNARB, checked before anything is compiled.
//
//   node apps/mobile/scripts/engine-pin.js     prints repository=… and commit=… for GITHUB_OUTPUT
//
// The pin is plugins/bestagon-source.json; the hashes its build must give are
// plugins/bigmoe-engine-hashes.json. Both change in the same commit. Exit 1 with one line that
// says what is wrong: a pin that is no full commit, a commit that is not on GitHub, or
// a commit whose own bigmoe/SHA256SUMS names other files than LODNARB expects.

const { execFileSync } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");

const PLUGINS = path.resolve(__dirname, "..", "plugins");
const PIN_FILE = "plugins/bestagon-source.json";
const HASH_FILE = "plugins/bigmoe-engine-hashes.json";

/** The pin, or an Error that names the file and the field. */
function readPin(file = path.join(PLUGINS, "bestagon-source.json")) {
  let pin;
  try {
    pin = JSON.parse(fs.readFileSync(file, "utf8"));
  } catch (e) {
    throw new Error(`${PIN_FILE} cannot be read: ${e.message}`);
  }
  const { repository, commit } = pin || {};
  if (typeof repository !== "string" || !/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/.test(repository)) {
    throw new Error(`${PIN_FILE}: "repository" must be owner/name on GitHub`);
  }
  if (typeof commit !== "string" || !/^[0-9a-f]{40}$/.test(commit)) {
    throw new Error(`${PIN_FILE}: "commit" must be the full commit, 40 characters 0-9 a-f, not a branch, tag or short form`);
  }
  return { repository, commit };
}

/** What is wrong with the pinned commit, or null. `url` is where Git fetches it from. */
function checkSource(pin, hashes, url = `https://github.com/${pin.repository}`) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "engine-pin-"));
  const git = (...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, GIT_TERMINAL_PROMPT: "0" } });
  try {
    git("init", "-q");
    try {
      git("fetch", "-q", "--depth", "1", url, pin.commit);
    } catch (e) {
      const said = String(e.stderr || e.message).trim().split("\n").pop();
      return `Bestagon commit ${pin.commit} could not be fetched from ${pin.repository}. Is it pushed? Git said: ${said}`;
    }
    let sums;
    try {
      sums = git("show", "FETCH_HEAD:bigmoe/SHA256SUMS");
    } catch {
      return `Bestagon commit ${pin.commit} has no bigmoe/SHA256SUMS, so it cannot build this engine`;
    }
    const recorded = new Map([...sums.matchAll(/^([0-9a-f]{64}) [ *](\S+)\r?$/gm)].map((m) => [m[2], m[1]]));
    for (const [name, sha256] of Object.entries(hashes)) {
      if (recorded.get(name) !== sha256) {
        return `Bestagon commit ${pin.commit} builds ${name} with SHA-256 ${recorded.get(name) || "(not listed)"}, but ${HASH_FILE} expects ${sha256}. Change both files together`;
      }
    }
    return null;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = { readPin, checkSource };

if (require.main === module) {
  let wrong;
  try {
    const pin = readPin();
    wrong = checkSource(pin, require(path.join(PLUGINS, "bigmoe-engine-hashes.json")));
    if (!wrong) console.log(`repository=${pin.repository}\ncommit=${pin.commit}`);
  } catch (e) {
    wrong = e.message;
  }
  if (wrong) {
    console.error(wrong);
    process.exitCode = 1;
  }
}
