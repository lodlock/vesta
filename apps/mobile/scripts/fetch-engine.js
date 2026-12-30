#!/usr/bin/env node
// Gets the finished Bestagon engine from the release that plugins/bestagon-source.json names, or checks one
// that is already there. Every file must be the pinned one: the archive, both libraries and all licences.
//
//   node apps/mobile/scripts/fetch-engine.js <new folder>            download, check, unpack
//   node apps/mobile/scripts/fetch-engine.js --check <folder>        only check a folder
//
// Exit 0: the folder has the engine. 3: the release cannot be had, and nothing was written; the caller then
// compiles the engine. 1: a file is not the pinned one. Then nothing may be built: neither compiling nor
// leaving the engine out is an answer to a changed file. 2: wrong usage.

/* eslint-disable @typescript-eslint/no-require-imports */

const { execFileSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { checkPackage } = require("../plugins/bigmoe-engine-package");
const { readPin, readRelease } = require("./engine-pin");

const TRIES = 3;

/** The release's file, or null when it cannot be had. */
async function download(url, wait, get) {
  for (let i = 1; i <= TRIES; i++) {
    try {
      const answer = await get(url);
      if (answer.ok) return Buffer.from(await answer.arrayBuffer());
      console.error(`${url}: HTTP ${answer.status}`);
      if (answer.status === 404) return null;
    } catch (e) {
      console.error(`${url}: ${e.message}`);
    }
    if (i < TRIES) await new Promise((r) => setTimeout(r, wait));
  }
  return null;
}

/** True: the engine is in `out`. False: the release cannot be had. Throws for a file that is not the pinned one. */
async function fetchEngine(out, { url, sha256 }, { check = checkPackage, wait = 5000, get = fetch } = {}) {
  if (fs.existsSync(out) && fs.readdirSync(out).length > 0) throw new Error(`${out} is not empty`);
  const archive = await download(url, wait, get);
  if (!archive) return false;
  const actual = crypto.createHash("sha256").update(archive).digest("hex");
  if (actual !== sha256) throw new Error(`the archive at ${url} has SHA-256 ${actual}, bestagon-source.json expects ${sha256}`);
  const work = fs.mkdtempSync(path.join(os.tmpdir(), "bestagon-"));
  try {
    fs.writeFileSync(path.join(work, "engine.tar.gz"), archive);
    fs.mkdirSync(path.join(work, "files"));
    // Relative names: a drive letter means another computer to GNU tar.
    execFileSync("tar", ["-xzf", "engine.tar.gz", "-C", "files"], { cwd: work });
    check(path.join(work, "files"));
    fs.cpSync(path.join(work, "files"), out, { recursive: true });
  } finally {
    fs.rmSync(work, { recursive: true, force: true });
  }
  return true;
}

module.exports = { fetchEngine };

async function main(args) {
  if (args[0] === "--check" && args.length === 2) {
    checkPackage(path.resolve(args[1]));
    console.log("The engine and its licences are the pinned ones.");
    return 0;
  }
  if (args.length !== 1 || args[0].startsWith("--")) {
    console.error("usage: fetch-engine.js <new folder> | --check <folder>");
    return 2;
  }
  const release = readRelease(readPin());
  if (!(await fetchEngine(path.resolve(args[0]), release))) return 3;
  console.log(`Bestagon ${release.tag}, downloaded and checked`);
  return 0;
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => (process.exitCode = code),
    (e) => {
      console.error(e.message);
      process.exitCode = 1;
    },
  );
}
