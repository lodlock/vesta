// scripts/build-release.ps1, executed — under Windows PowerShell 5.1 and
// PowerShell 7 where present — with Expo, Gradle and git replaced by fakes.
//
// What is real here: the script, every verification step it runs (node
// plugins/build-features.js), the generated trees (produced by the real plugins
// through Expo's mod chain, fixtures/generated-tree.ts), and the APKs' zip
// format. What is fake: the three steps that would run `expo prebuild`,
// `gradlew` and `git` — each records that it ran and the LODNARB_* environment it
// saw, then does what the case needs (regenerate, decline, fail natively,
// throw, write an APK, bump the counter).
//
// Every case runs in a temp "apps/mobile" with its own android/ and
// version.properties. The real apps/mobile/android/ and version.properties are
// never touched. Skipped where no PowerShell exists (non-Windows CI).

/* eslint-disable @typescript-eslint/no-require-imports */

import { spawnSync } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { generateTree, setTreeProperty, FULL_ENV, DEFAULT_ENV, PUBLIC_ENV, MOBILE_ROOT } from "./fixtures/generated-tree";

const SCRIPT = path.resolve(MOBILE_ROOT, "..", "..", "scripts", "build-release.ps1");
const RUN = "testrun0001";
const SHA = "a6a9af4fb955958bfc3b7af25708cc8e387e550a";
const OTHER_SHA = "0000000000000000000000000000000000000001";
// The official certificate the fake apksigner reports by default, a community
// developer's own certificate, and an unrelated one.
const RELEASE_CERT = "a1".repeat(32);
const OTHER_CERT = "b2".repeat(32);
const COMMUNITY_CERT = "c3".repeat(32);
const CREDENTIAL_ENV = [
  "ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD",
  "ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD",
  "ORG_GRADLE_PROJECT_LODNARB_COMMUNITY_STORE_PASSWORD",
  "ORG_GRADLE_PROJECT_LODNARB_COMMUNITY_KEY_PASSWORD",
];

function shellAvailable(exe: string): boolean {
  if (process.platform !== "win32" && exe === "powershell.exe") return false;
  const r = spawnSync(exe, ["-NoProfile", "-Command", "exit 0"], { encoding: "utf8", windowsHide: true });
  return r.status === 0;
}
const SHELLS = ["powershell.exe", "pwsh"].filter(shellAvailable);
const describeIfShell = SHELLS.length > 0 ? describe : describe.skip;

const psq = (s: string) => `'${s.replace(/'/g, "''")}'`;

type EnvSpec = Record<string, { absent: true } | { value: string }>;
type Case = {
  name: string;
  profile?: string;
  dryRun?: boolean;
  env: EnvSpec;
  prebuild: string; // regen:<dir> | noop | fail
  gradle: string; // ok:<apk>:<code> | nobump:<apk> | fail | throw
  pwshOnly?: boolean;
  engines?: string; // a stage file for -EngineManifest
  pin?: "release" | "other" | "none"; // apps/mobile/signing/release-cert.sha256; default release
  signing?: "official" | "community" | "development"; // -Signing; default official
  signer?: string; // the digest the fake apksigner reports; default RELEASE_CERT
  prompt?: boolean; // -PromptForCredentials, answered by a fake ReadCredentials step
  // The credential flag passed; default: prompt when `prompt`, else stored for official/community.
  credFlag?: "prompt" | "stored" | "none" | "both";
  // <GRADLE_USER_HOME>/gradle.properties for this case ({KS} = the fixture keystore,
  // written with forward slashes). Default: a correct file for the case's mode
  // and credential choice. Never the real user-level file.
  gradleProps?: string;
};
type Result = {
  name: string;
  exit: number;
  trace: string[];
  before: Record<string, { Present: boolean; Value: string | null }>;
  after: Record<string, { Present: boolean; Value: string | null }>;
  cwdBefore: string;
  cwdAfter: string;
  output: string;
  token: string | null;
  creds: string[];
};

const MANAGED = ["LODNARB_ENABLE_NPU", "LODNARB_ENABLE_ROUTER", "LODNARB_SCHEDULING_ONLY", "LODNARB_PUBLIC_BUILD", "LODNARB_ENABLE_BIGMOE", "LODNARB_ENABLE_VULKAN", "LODNARB_ENABLE_MUSIC", "LODNARB_MUSIC_AAR_DIR", "LODNARB_ENABLE_MODULE_HOST", "LODNARB_MODULE_WORKER_DIR", "LODNARB_PREBUILD_RUN", ...CREDENTIAL_ENV];

let root = "";
const stage: Record<string, string> = {};

const OFFICIAL_SIGNING = { mode: "official", buildType: "release", certSha256: RELEASE_CERT };

async function apk(
  file: string,
  versionCode: number,
  commit: string,
  features: Record<string, string>,
  signing: Record<string, string> = OFFICIAL_SIGNING,
  // What the fake Gradle's output-metadata.json records as the manifest's
  // versionName; null writes no metadata file at all.
  versionName: string | null = `0.4.0.${versionCode}`,
  extraFiles: Record<string, Buffer | string> = {},
) {
  if (versionName !== null) {
    fs.writeFileSync(
      `${file}.output-metadata.json`,
      JSON.stringify({ version: 3, elements: [{ type: "SINGLE", versionCode, versionName, outputFile: "app-release.apk" }] }),
    );
  }
  const JSZip = require("jszip");
  const zip = new JSZip();
  for (const [name, content] of Object.entries(extraFiles)) zip.file(name, content);
  zip.file(
    "assets/app.config",
    JSON.stringify({
      version: "0.4.0",
      android: { versionCode },
      extra: { buildProvenance: { schema: 3, commit, features: { source: "android/gradle.properties", treeFound: true, ...features }, signing } },
    }),
  );
  fs.writeFileSync(file, await zip.generateAsync({ type: "nodebuffer" }));
  return file;
}

const PUBLIC_FEATURES = { npu: "off", router: "on", schedulingOnly: "off", publicBuild: "on" };
/** Everything the public gate requires of an APK, as empty shells. */
function publicFiles(): Record<string, Buffer | string> {
  const gate = require("../public-apk-gate");
  const files: Record<string, Buffer | string> = {};
  for (const f of gate.REQUIRED) if (f !== "assets/app.config") files[f] = "libOpenCL.so";
  return files;
}

const FULL_FEATURES = { npu: "on", router: "on", schedulingOnly: "off" };

beforeAll(async () => {
  if (SHELLS.length === 0) return;
  root = fs.mkdtempSync(path.join(os.tmpdir(), "lodnarb-build-script-"));
  stage.full = await generateTree(path.join(root, "stage-full"), { ...FULL_ENV, LODNARB_PREBUILD_RUN: RUN });
  stage.default = await generateTree(path.join(root, "stage-default"), { ...DEFAULT_ENV, LODNARB_PREBUILD_RUN: RUN });
  stage.public = await generateTree(path.join(root, "stage-public"), { ...PUBLIC_ENV, LODNARB_PREBUILD_RUN: RUN });
  stage.publicApk = await apk(path.join(root, "public.apk"), 1101, SHA, PUBLIC_FEATURES, OFFICIAL_SIGNING, undefined, publicFiles());
  // With the module host, which the manifest asks for.
  const worker = Buffer.concat([Buffer.alloc(64), Buffer.from("lodnarb_module_get_api_v2 LODNARB_PARENT_PID")]);
  worker.writeUInt32BE(0x7f454c46, 0);
  worker[4] = 2;
  worker[5] = 1;
  worker.writeUInt16LE(183, 18);
  const workerPath = "lib/arm64-v8a/liblodnarb_module_worker.so";
  stage.publicModulesApk = await apk(path.join(root, "public-modules.apk"), 1101, SHA, PUBLIC_FEATURES, OFFICIAL_SIGNING, undefined, { ...publicFiles(), [workerPath]: worker });
  stage.modulesManifest = path.join(root, "modules.json");
  fs.writeFileSync(stage.modulesManifest, JSON.stringify([
    { path: workerPath, sha256: require("crypto").createHash("sha256").update(worker).digest("hex"), source: "https://github.com/lodlock/vesta", commit: SHA },
  ]));
  // Stamped and signed as public, but with a Qualcomm library in it.
  stage.publicQnnApk = await apk(path.join(root, "public-qnn.apk"), 1101, SHA, PUBLIC_FEATURES, OFFICIAL_SIGNING, undefined, {
    ...publicFiles(),
    "lib/arm64-v8a/libQnnHtp.so": "x",
  });
  stage.broken = await generateTree(path.join(root, "stage-broken"), { ...FULL_ENV, LODNARB_PREBUILD_RUN: RUN });
  setTreeProperty(stage.broken, "expo.useLegacyPackaging", "false");
  // A previous run's correctly stamped full tree: what a declined prebuild leaves.
  stage.old = await generateTree(path.join(root, "stage-old"), { ...FULL_ENV, LODNARB_PREBUILD_RUN: "oldrun00001" });
  stage.goodApk = await apk(path.join(root, "good.apk"), 1101, SHA, FULL_FEATURES);
  stage.staleApk = await apk(path.join(root, "stale.apk"), 1100, SHA, FULL_FEATURES);
  stage.otherCommitApk = await apk(path.join(root, "other.apk"), 1101, OTHER_SHA, FULL_FEATURES);
  stage.communityApk = await apk(path.join(root, "community.apk"), 1101, SHA, FULL_FEATURES, {
    mode: "community",
    buildType: "release",
    certSha256: COMMUNITY_CERT,
  });
  // Manifest versionName from before the four-component scheme (build 1212's shape).
  stage.oldNameApk = await apk(path.join(root, "old-name.apk"), 1101, SHA, FULL_FEATURES, OFFICIAL_SIGNING, "0.4.0");
  stage.noMetaApk = await apk(path.join(root, "no-meta.apk"), 1101, SHA, FULL_FEATURES, OFFICIAL_SIGNING, null);
  stage.devApk = await apk(path.join(root, "dev.apk"), 1101, SHA, FULL_FEATURES, { mode: "development", buildType: "release" });
  // Stands in for the SDK's apksigner; plugins/release-signing.js parses and compares for real.
  // A stand-in keystore: only its PKCS12 header (0x30) is read by the preflight,
  // which never opens a keystore. Outside every case's "checkout".
  fs.mkdirSync(path.join(root, "keys"), { recursive: true });
  stage.keystore = path.join(root, "keys", "fixture-release.p12");
  fs.writeFileSync(stage.keystore, Buffer.from([0x30, 0x82, 0x0a, 0x00]));
  stage.apksigner = path.join(root, "fake-apksigner.js");
  fs.writeFileSync(
    stage.apksigner,
    // Emits the build-tools 37.0.0 format ("V2 Signer:"), the one that broke build 1210's
    // verification; and, like the real tool, prints the signer count only under --verbose.
    `const verbose = process.argv.includes("--verbose");\n` +
      `process.stdout.write("Verifies\\n" + (verbose ? "Number of signers: 1\\n" : "") + "V2 Signer: certificate DN: " + (process.env.FAKE_SIGNER_DN || "CN=Test") + "\\nV2 Signer: certificate SHA-256 digest: " + (process.env.FAKE_SIGNER_DIGEST || ${JSON.stringify(RELEASE_CERT)}) + "\\n");\n`,
  );
}, 120000);

afterAll(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

function harness(cases: Case[], shell: string): string {
  const lines: string[] = [
    "$ErrorActionPreference = 'Stop'",
    `$script = ${psq(SCRIPT)}`,
    `$managed = @(${MANAGED.map(psq).join(", ")})`,
    "function Snap { $o = [ordered]@{}; foreach ($n in $managed) { if (Test-Path -LiteralPath \"Env:$n\") { $o[$n] = @{ Present = $true; Value = [Environment]::GetEnvironmentVariable($n, 'Process') } } else { $o[$n] = @{ Present = $false; Value = $null } } }; return $o }",
  ];
  cases.forEach((c, i) => {
    if (c.pwshOnly && shell !== "pwsh") return;
    const caseDir = path.join(root, shell.replace(/\W/g, "_"), `case-${i}`);
    const mobile = path.join(caseDir, "mobile");
    fs.mkdirSync(mobile, { recursive: true });
    fs.cpSync(stage.old, path.join(mobile, "android"), { recursive: true });
    fs.writeFileSync(path.join(mobile, "version.properties"), "VERSION_CODE=1100\n");
    const pin = c.pin ?? "release";
    if (pin !== "none") {
      fs.mkdirSync(path.join(mobile, "signing"), { recursive: true });
      fs.writeFileSync(path.join(mobile, "signing", "release-cert.sha256"), `${pin === "release" ? RELEASE_CERT : OTHER_CERT}\n`);
    }
    if (c.engines) {
      fs.mkdirSync(path.join(mobile, "plugins"), { recursive: true });
      fs.writeFileSync(path.join(mobile, "plugins", "with-module-host.js"), "");
    }
    const trace = path.join(caseDir, "trace.txt");
    const creds = path.join(caseDir, "creds.txt");
    const signing = c.signing ?? "official";
    const credFlag = c.credFlag ?? (c.prompt ? "prompt" : signing === "development" ? "none" : "stored");
    const gradleHome = path.join(caseDir, "gradle-home");
    fs.mkdirSync(gradleHome, { recursive: true });
    const pfx = signing === "community" ? "LODNARB_COMMUNITY_" : "LODNARB_OFFICIAL_";
    const defaultProps =
      `${pfx}STORE_FILE={KS}\n${pfx}KEY_ALIAS=lodnarb\n` +
      (signing === "community" ? `LODNARB_COMMUNITY_CERT_SHA256=${COMMUNITY_CERT}\n` : "") +
      (credFlag === "stored" ? `${pfx}STORE_PASSWORD=stored-store-pw\n${pfx}KEY_PASSWORD=stored-key-pw\n` : "");
    fs.writeFileSync(
      path.join(gradleHome, "gradle.properties"),
      (c.gradleProps ?? defaultProps).replace(/\{KS\}/g, stage.keystore.split(path.sep).join("/")),
      "latin1",
    );
    const flags =
      (credFlag === "prompt" || credFlag === "both" ? "-PromptForCredentials " : "") +
      (credFlag === "stored" || credFlag === "both" ? "-StoredCredentials " : "");

    const [pKind, pArg] = [c.prebuild.split(":")[0], c.prebuild.slice(c.prebuild.indexOf(":") + 1)];
    let prebuildBody = "";
    if (pKind === "regen") {
      prebuildBody = `Remove-Item -LiteralPath (Join-Path $m 'android') -Recurse -Force; Copy-Item -LiteralPath ${psq(stage[pArg])} -Destination (Join-Path $m 'android') -Recurse`;
    } else if (pKind === "fail") {
      prebuildBody = "& node -e 'process.exit(7)'";
    }
    const g = c.gradle.split(":");
    let gradleBody = "";
    const outDir = "(Join-Path $m 'android/app/build/outputs/apk/release')";
    if (g[0] === "ok" || g[0] === "nobump") {
      const meta = `${stage[g[1]]}.output-metadata.json`;
      gradleBody =
        `New-Item -ItemType Directory -Force -Path ${outDir} | Out-Null; Copy-Item -LiteralPath ${psq(stage[g[1]])} -Destination (Join-Path ${outDir} 'app-release.apk')` +
        (fs.existsSync(meta) ? `; Copy-Item -LiteralPath ${psq(meta)} -Destination (Join-Path ${outDir} 'output-metadata.json')` : "");
      if (g[0] === "ok") gradleBody += `; Set-Content -LiteralPath (Join-Path $m 'version.properties') -Value 'VERSION_CODE=${g[2]}'`;
    } else if (g[0] === "fail") {
      gradleBody = "& node -e 'process.exit(1)'";
    } else if (g[0] === "throw") {
      gradleBody = "throw 'gradle exploded'";
    }

    // One shell runs all cases: a switch that one case sets must not reach the next.
    const setEnv = Object.entries<EnvSpec[string]>({ LODNARB_ENABLE_MODULE_HOST: { absent: true }, LODNARB_MODULE_WORKER_DIR: { absent: true }, ...c.env })
      .map(([k, v]) =>
        "absent" in v
          ? `Remove-Item -LiteralPath 'Env:${k}' -ErrorAction SilentlyContinue`
          : `[Environment]::SetEnvironmentVariable('${k}', ${psq(v.value)}, 'Process')`,
      )
      .join("; ");

    lines.push(
      `# --- ${c.name}`,
      `$m = ${psq(mobile)}; $t = ${psq(trace)}; $cr = ${psq(creds)}; $env:GRADLE_USER_HOME = ${psq(gradleHome)}`,
      `$env:FAKE_SIGNER_DIGEST = ${psq(c.signer === "debug" ? OTHER_CERT : (c.signer ?? RELEASE_CERT))}; $env:FAKE_SIGNER_DN = ${psq(c.signer === "debug" ? "CN=Android Debug, O=Android, C=US" : "CN=Test")}`,
      // What each later step can see of the injected credentials, and how Gradle was asked to run.
      "$recCreds = { param($what, $ctx) Add-Content -LiteralPath $cr -Value (\"$what OPW=\" + $env:ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD + '|OKPW=' + $env:ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD + '|CPW=' + $env:ORG_GRADLE_PROJECT_LODNARB_COMMUNITY_STORE_PASSWORD + '|MODE=' + $ctx.Signing + '|NODAEMON=' + $ctx.NoDaemon) }.GetNewClosure()",
      "$rec = { param($what) Add-Content -LiteralPath $t -Value (\"$what NPU=\" + $env:LODNARB_ENABLE_NPU + '|ROUTER=' + $env:LODNARB_ENABLE_ROUTER + '|SCHED=' + (Test-Path Env:LODNARB_SCHEDULING_ONLY) + $(if ($env:LODNARB_PUBLIC_BUILD) { '|PUBLIC=' + $env:LODNARB_PUBLIC_BUILD }) + $(if ($env:LODNARB_ENABLE_MODULE_HOST) { '|MODULES=' + $env:LODNARB_ENABLE_MODULE_HOST + $env:LODNARB_MODULE_WORKER_DIR }) + '|RUN=' + $env:LODNARB_PREBUILD_RUN) }.GetNewClosure()",
      `$steps = @{`,
      `  Prebuild = { param($ctx) & $rec 'prebuild'; ${prebuildBody} }.GetNewClosure()`,
      `  Gradle = { param($ctx) & $rec 'gradle'; & $recCreds 'gradle' $ctx; ${gradleBody} }.GetNewClosure()`,
      `  HeadCommit = { param($ctx) & $rec 'head'; & $recCreds 'head' $ctx; '${SHA}' }.GetNewClosure()`,
      `  ReadCredentials = { param($ctx) & $rec 'prompt'; $mk = { param($t) $x = New-Object System.Security.SecureString; foreach ($ch in $t.ToCharArray()) { $x.AppendChar($ch) }; return ,$x }; @{ StorePassword = (& $mk 'test-store-pw'); KeyPassword = (& $mk 'test-key-pw') } }.GetNewClosure()`,
      `}`,
      setEnv,
      "$before = Snap",
      `Set-Location -LiteralPath ${psq(caseDir)}; $cwdBefore = (Get-Location).Path`,
      `$out = & $script -Profile ${c.profile ?? "full"} ${c.dryRun ? "-DryRun " : ""}-Signing ${signing} ${flags}${c.engines ? `-EngineManifest ${psq(stage[c.engines])} ` : ""}-MobileRoot $m -RunToken '${RUN}' -StepOverrides $steps *>&1 | Out-String -Width 4096`,
      "$code = $LASTEXITCODE",
      "$after = Snap",
      // [string]: 5.1's ConvertTo-Json serializes Get-Content's note properties.
      "$traceLines = @(); if (Test-Path -LiteralPath $t) { $traceLines = @(Get-Content -LiteralPath $t | ForEach-Object { [string]$_ }) }",
      "$credLines = @(); if (Test-Path -LiteralPath $cr) { $credLines = @(Get-Content -LiteralPath $cr | ForEach-Object { [string]$_ }) }",
      "$props = Get-Content -LiteralPath (Join-Path $m 'android/gradle.properties') | Where-Object { $_ -like 'lodnarb.prebuildRun=*' }",
      `$res = [ordered]@{ name = ${psq(c.name)}; exit = $code; trace = $traceLines; before = $before; after = $after; cwdBefore = $cwdBefore; cwdAfter = (Get-Location).Path; output = $out; creds = $credLines; token = $(if ($props) { ($props | Select-Object -First 1).Split('=')[1] } else { $null }) }`,
      "Write-Output ('CASE_RESULT ' + ($res | ConvertTo-Json -Compress -Depth 6))",
    );
  });
  return lines.join("\n");
}

function run(shell: string, cases: Case[]): Record<string, Result> {
  const file = path.join(root, `harness-${shell.replace(/\W/g, "_")}.ps1`);
  // BOM: Windows PowerShell 5.1 reads a BOM-less script as the ANSI code page.
  fs.writeFileSync(file, "﻿" + harness(cases, shell), "utf8");
  const r = spawnSync(shell, ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", file], {
    encoding: "utf8",
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, LODNARB_ENABLE_NPU: undefined, LODNARB_ENABLE_ROUTER: undefined, LODNARB_SCHEDULING_ONLY: undefined, LODNARB_PUBLIC_BUILD: undefined, LODNARB_PREBUILD_RUN: undefined, LODNARB_APKSIGNER: stage.apksigner, GRADLE_USER_HOME: path.join(root, "no-gradle-home"), ...Object.fromEntries(CREDENTIAL_ENV.map((k) => [k, undefined])) },
  });
  const results: Record<string, Result> = {};
  for (const line of (r.stdout ?? "").split(/\r?\n/)) {
    if (!line.startsWith("CASE_RESULT ")) continue;
    const res = JSON.parse(line.slice("CASE_RESULT ".length)) as Result;
    res.trace = Array.isArray(res.trace) ? res.trace : res.trace ? [res.trace as unknown as string] : [];
    res.creds = Array.isArray(res.creds) ? res.creds : res.creds ? [res.creds as unknown as string] : [];
    results[res.name] = res;
  }
  if (Object.keys(results).length === 0) {
    throw new Error(`harness produced no results (exit ${r.status}):\n${r.stdout}\n${r.stderr}`);
  }
  return results;
}

const steps = (r: Result) => r.trace.map((l) => l.split(" ")[0]);

const ENV0: EnvSpec = { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } };

const CASES: Case[] = [
  { name: "public", profile: "public", env: ENV0, prebuild: "regen:public", gradle: "ok:publicApk:1101" },
  // A shell's own switch and folder count for nothing: only the manifest puts the module host in.
  { name: "public-modules", profile: "public", env: { ...ENV0, LODNARB_MODULE_WORKER_DIR: { value: "elsewhere" } }, engines: "modulesManifest", prebuild: "regen:public", gradle: "ok:publicModulesApk:1101" },
  { name: "public-modules-missing", profile: "public", env: ENV0, engines: "modulesManifest", prebuild: "regen:public", gradle: "ok:publicApk:1101" },
  { name: "public-modules-by-shell", profile: "public", env: { ...ENV0, LODNARB_ENABLE_MODULE_HOST: { value: "1" } }, prebuild: "regen:public", gradle: "ok:publicApk:1101" },
  { name: "public-with-qualcomm", profile: "public", env: ENV0, prebuild: "regen:public", gradle: "ok:publicQnnApk:1101" },
  {
    name: "success",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { value: "caller-router" }, LODNARB_SCHEDULING_ONLY: { value: "1" }, LODNARB_PREBUILD_RUN: { value: "caller-run-token" } },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "success-with-empty-var",
    pwshOnly: true,
    env: { LODNARB_ENABLE_NPU: { value: "" }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { value: "" }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "declined-prebuild",
    env: { LODNARB_ENABLE_NPU: { value: "1" }, LODNARB_ENABLE_ROUTER: { value: "1" }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "noop",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "prebuild-native-failure",
    env: { LODNARB_ENABLE_NPU: { value: "true" }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "fail",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "profile-mismatch",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:default",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "artifact-mismatch",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:broken",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "gradle-native-failure",
    env: { LODNARB_ENABLE_NPU: { value: "0" }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { value: "true" }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "fail",
  },
  {
    name: "gradle-throws",
    env: { LODNARB_ENABLE_NPU: { value: "0" }, LODNARB_ENABLE_ROUTER: { value: "yes" }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "throw",
  },
  {
    name: "stale-apk",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:staleApk:1101",
  },
  {
    name: "pre-scheme-version-name",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:oldNameApk:1101",
  },
  {
    name: "no-output-metadata",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:noMetaApk:1101",
  },
  {
    name: "wrong-commit-apk",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:otherCommitApk:1101",
  },
  {
    name: "no-build-number-allocated",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "nobump:goodApk",
  },
  {
    name: "release-no-pin",
    pin: "none",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "release-wrong-signer",
    pin: "other",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "dev-signing",
    pin: "none",
    signing: "development",
    signer: "debug",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:devApk:1101",
  },
  {
    name: "community",
    pin: "release",
    signing: "community",
    signer: COMMUNITY_CERT,
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:communityApk:1101",
  },
  {
    name: "community-signed-with-official-key",
    signing: "community",
    signer: RELEASE_CERT,
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:communityApk:1101",
  },
  {
    name: "official-requested-community-apk",
    signing: "official",
    signer: RELEASE_CERT,
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:communityApk:1101",
  },
  {
    name: "prompted-credentials",
    prompt: true,
    env: {
      LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true },
      ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD: { absent: true },
      ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD: { value: "caller-had-this" },
    },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "prompted-credentials-gradle-fails",
    prompt: true,
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "throw",
  },
  {
    name: "prompt-with-development",
    prompt: true,
    signing: "development",
    env: { LODNARB_ENABLE_NPU: { absent: true }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { absent: true }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:devApk:1101",
  },
  { name: "no-credential-flag", credFlag: "none", env: ENV0, prebuild: "regen:full", gradle: "ok:goodApk:1101" },
  { name: "both-credential-flags", credFlag: "both", env: ENV0, prebuild: "regen:full", gradle: "ok:goodApk:1101" },
  {
    name: "quoted-backslash-path",
    prompt: true,
    gradleProps: 'LODNARB_OFFICIAL_STORE_FILE="C:\\keys\\lodnarb-release.jks"\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\n',
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "unicode-escape-path",
    prompt: true,
    gradleProps: "LODNARB_OFFICIAL_STORE_FILE=C:\\users\\owner\\lodnarb-release.jks\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\n",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "missing-keystore",
    gradleProps: "LODNARB_OFFICIAL_STORE_FILE={KS}.missing\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\nLODNARB_OFFICIAL_STORE_PASSWORD=stored-store-pw\nLODNARB_OFFICIAL_KEY_PASSWORD=stored-key-pw\n",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "stored-without-passwords",
    credFlag: "stored",
    gradleProps: "LODNARB_OFFICIAL_STORE_FILE={KS}\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\n",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "prompt-but-stored-passwords",
    prompt: true,
    gradleProps: "LODNARB_OFFICIAL_STORE_FILE={KS}\nLODNARB_OFFICIAL_KEY_ALIAS=lodnarb\nLODNARB_OFFICIAL_STORE_PASSWORD=stored-store-pw\n",
    env: ENV0,
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
  {
    name: "dry-run",
    dryRun: true,
    env: { LODNARB_ENABLE_NPU: { value: "caller" }, LODNARB_ENABLE_ROUTER: { absent: true }, LODNARB_SCHEDULING_ONLY: { value: "1" }, LODNARB_PREBUILD_RUN: { absent: true } },
    prebuild: "regen:full",
    gradle: "ok:goodApk:1101",
  },
];

describeIfShell.each(SHELLS.length > 0 ? SHELLS : ["no PowerShell here"])("scripts/build-release.ps1 under %s", (shell) => {
  let results: Record<string, Result> = {};
  beforeAll(() => {
    results = run(shell, CASES);
  }, 240000);

  const get = (name: string) => {
    const r = results[name];
    if (!r) throw new Error(`no result for ${name}`);
    return r;
  };

  it("restores the caller's LODNARB_* state exactly and keeps its location, in EVERY case", () => {
    for (const r of Object.values(results)) {
      expect({ name: r.name, after: r.after }).toEqual({ name: r.name, after: r.before });
      expect({ name: r.name, cwd: r.cwdAfter }).toEqual({ name: r.name, cwd: r.cwdBefore });
    }
  });

  it("success: runs every stage with the profile environment, then restores absent / value", () => {
    const r = get("success");
    expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
    expect(steps(r)).toEqual(["prebuild", "gradle", "head"]);
    // During prebuild: the profile, not the caller's values; SCHED cleared.
    expect(r.trace[0]).toBe(`prebuild NPU=1|ROUTER=1|SCHED=False|RUN=${RUN}`);
    expect(r.before.LODNARB_ENABLE_NPU).toEqual({ Present: false, Value: null });
    expect(r.after.LODNARB_ENABLE_ROUTER).toEqual({ Present: true, Value: "caller-router" });
    expect(r.after.LODNARB_SCHEDULING_ONLY).toEqual({ Present: true, Value: "1" });
    expect(r.after.LODNARB_PREBUILD_RUN).toEqual({ Present: true, Value: "caller-run-token" });
    expect(r.output).toContain("OK:");
    expect(r.output).toContain(`is LODNARB 0.4.0.1101 (build 1101) of ${SHA}`);
    expect(r.output).toContain("APK version: 0.4.0.1101");
    expect(r.output).toContain("Signed with the pinned official PostCog LODNARB certificate.");
    expect(r.output).toContain("signed with the official PostCog key");
    expect(r.token).toBe(RUN);
    // Official mode, asked of Gradle explicitly; no credential injected, daemon allowed.
    expect(r.creds[0]).toBe("gradle OPW=|OKPW=|CPW=|MODE=official|NODAEMON=False");
  });

  it("public: passes the gate, and an APK with a Qualcomm library in it stops the build", () => {
    const ok = get("public");
    expect({ exit: ok.exit, output: ok.exit === 0 ? "" : ok.output }).toEqual({ exit: 0, output: "" });
    expect(ok.trace[0]).toBe(`prebuild NPU=|ROUTER=1|SCHED=False|PUBLIC=1|RUN=${RUN}`);
    expect(ok.output).toContain("PUBLIC GATE: passed.");
    const bad = get("public-with-qualcomm");
    expect(bad.exit).toBe(1);
    expect(bad.output).toContain("NAME: lib/arm64-v8a/libQnnHtp.so");
    expect(bad.output).toContain("must not be published");
    expect(bad.output).not.toContain("OK:");
  });

  it("public: the manifest puts the module host in, and its worker must be in the APK", () => {
    const r = get("public-modules");
    expect([r.exit, r.output]).toEqual([0, expect.stringContaining("PUBLIC GATE: passed")]);
    expect(r.trace[0]).toContain("|MODULES=1|");
    const missing = get("public-modules-missing");
    expect(missing.exit).not.toBe(0);
    expect(missing.output).toContain("MISSING: lib/arm64-v8a/liblodnarb_module_worker.so");
    expect(get("public-modules-by-shell").exit).toBe(0);
    expect(get("public-modules-by-shell").trace[0]).not.toContain("MODULES");
  });

  it("a release build with no pinned certificate fails closed", () => {
    const r = get("release-no-pin");
    expect(r.exit).toBe(1);
    // Now caught by the preflight, before the prebuild; the APK-side check
    // (release-signing.js, "no pinned official certificate") still fails closed
    // on its own and is covered in release-signing.test.ts.
    expect(steps(r)).toEqual([]);
    expect(r.output).toContain("release-cert.sha256 is missing");
    expect(r.output).not.toContain("OK:");
  });

  it("an APK signed by any other certificate is rejected", () => {
    const r = get("release-wrong-signer");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("not the pinned official certificate B2:B2");
  });

  it("-Signing development is explicit, announced, and needs no pin", () => {
    const r = get("dev-signing");
    expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
    expect(r.output).toContain("Signing: development - DEBUG key - NOT a production build");
    expect(r.output).toContain("DEVELOPMENT-SIGNED (lodnarbSigningMode=development): NOT a production LODNARB build.");
    expect(r.output).toContain("signed with the DEBUG key - not for production");
    expect(r.creds[0]).toContain("|MODE=development|");
  });

  it("-Signing community uses the developer's own certificate and never claims to be official", () => {
    const r = get("community");
    expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
    expect(r.output).toContain("Signing: community - your own key");
    expect(r.output).toContain("COMMUNITY-SIGNED");
    expect(r.output).toContain("signed with your community key - not an official PostCog build");
    expect(r.creds[0]).toContain("|MODE=community|");
  });

  it("a community build signed with the official key is refused", () => {
    const r = get("community-signed-with-official-key");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("official PostCog certificate");
  });

  it("there is no fallback between modes: an official request with a community APK is refused", () => {
    const r = get("official-requested-community-apk");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("embedded provenance says community");
  });

  it("-PromptForCredentials hands the passwords to the Gradle step only, with --no-daemon, then restores", () => {
    const r = get("prompted-credentials");
    expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
    expect(steps(r)).toEqual(["prompt", "prebuild", "gradle", "head"]);
    expect(r.creds).toEqual([
      "gradle OPW=test-store-pw|OKPW=test-key-pw|CPW=|MODE=official|NODAEMON=True",
      // Gone before the next step: the caller's own value is back, the absent one absent.
      "head OPW=|OKPW=caller-had-this|CPW=|MODE=official|NODAEMON=True",
    ]);
    expect(r.after.ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD).toEqual({ Present: true, Value: "caller-had-this" });
    expect(r.after.ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD).toEqual({ Present: false, Value: null });
    // Never echoed.
    expect(r.output).not.toContain("test-store-pw");
    expect(r.output).not.toContain("test-key-pw");
  });

  it("-PromptForCredentials removes the passwords even when Gradle throws", () => {
    const r = get("prompted-credentials-gradle-fails");
    expect(r.exit).toBe(1);
    expect(r.after.ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD).toEqual({ Present: false, Value: null });
    expect(r.output).not.toContain("test-store-pw");
  });

  it("-PromptForCredentials is refused for development signing, before anything runs", () => {
    const r = get("prompt-with-development");
    expect(r.exit).toBe(1);
    expect(r.trace).toEqual([]);
    expect(r.output).toContain("apply to -Signing official or community");
  });

  it("an official build needs an explicit credential choice, made before anything runs", () => {
    for (const name of ["no-credential-flag", "both-credential-flags"]) {
      const r = get(name);
      expect({ name, exit: r.exit, trace: r.trace }).toEqual({ name, exit: 1, trace: [] });
    }
    expect(get("no-credential-flag").output).toContain("needs an explicit credential source");
    expect(get("both-credential-flags").output).toContain("choose one credential source");
  });

  it("-StoredCredentials runs unattended: no prompt, passwords left to Gradle, never echoed", () => {
    const r = get("success");
    expect(steps(r)).toEqual(["prebuild", "gradle", "head"]);
    expect(r.output).toContain("Credentials: stored Gradle properties");
    expect(r.output).toContain("SIGNING PREFLIGHT: official configuration OK");
    // The script injects nothing; Gradle reads the stored properties itself.
    expect(r.creds[0]).toContain("gradle OPW=|OKPW=|");
    expect(r.output).not.toContain("stored-store-pw");
    expect(r.output).not.toContain("stored-key-pw");
  });

  it("a quoted Windows path with backslashes stops before the prompt, the prebuild and Gradle", () => {
    const r = get("quoted-backslash-path");
    expect({ exit: r.exit, trace: r.trace }).toEqual({ exit: 1, trace: [] });
    expect(r.output).toContain("wrapped in quotation marks");
    expect(r.output).toContain("backslashes were consumed as escape characters");
    expect(r.output).toContain("forward slashes");
    expect(r.output).toContain("no build number was allocated");
  });

  it("a backslash path Java cannot even parse (C:\\users) is explained, before anything runs", () => {
    const r = get("unicode-escape-path");
    expect({ exit: r.exit, trace: r.trace }).toEqual({ exit: 1, trace: [] });
    expect(r.output).toContain("malformed \\uxxxx escape");
    expect(r.output).toContain("forward slashes");
  });

  it("a missing keystore, a missing stored password, or prompt + stored passwords stop before anything runs", () => {
    expect(get("missing-keystore").output).toContain("does not exist");
    expect(get("stored-without-passwords").output).toContain("-StoredCredentials was chosen, but LODNARB_OFFICIAL_STORE_PASSWORD is not set");
    expect(get("prompt-but-stored-passwords").output).toContain("Use one source");
    for (const name of ["missing-keystore", "stored-without-passwords", "prompt-but-stored-passwords"]) {
      const r = get(name);
      expect({ name, exit: r.exit, trace: r.trace }).toEqual({ name, exit: 1, trace: [] });
      expect(r.output).not.toContain("stored-store-pw");
    }
  });

  if (shell === "pwsh") {
    it("success: an originally EMPTY variable is restored as present-and-empty", () => {
      const r = get("success-with-empty-var");
      expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
      expect(r.before.LODNARB_ENABLE_NPU).toEqual({ Present: true, Value: "" });
      expect(r.after.LODNARB_ENABLE_NPU).toEqual({ Present: true, Value: "" });
      expect(r.after.LODNARB_SCHEDULING_ONLY).toEqual({ Present: true, Value: "" });
      expect(r.after.LODNARB_ENABLE_ROUTER).toEqual({ Present: false, Value: null });
    });
  }

  it("declined prebuild (exit 0, old full tree left in place) stops before Gradle", () => {
    const r = get("declined-prebuild");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild"]);
    expect(r.output).toContain(`expected lodnarb.prebuildRun=${RUN}, found oldrun00001`);
    expect(r.token).toBe("oldrun00001");
  });

  it("native prebuild failure stops before verification and Gradle", () => {
    const r = get("prebuild-native-failure");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild"]);
    expect(r.output).toContain("expo prebuild failed (exit 7)");
    expect(r.output).not.toContain("Generated features:");
  });

  it("a regenerated tree with the wrong stamps stops before Gradle", () => {
    const r = get("profile-mismatch");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild"]);
    expect(r.output).toContain("Expected NPU=on; generated stamp says off.");
  });

  it("a stamp the generated files do not back stops before Gradle", () => {
    const r = get("artifact-mismatch");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild"]);
    expect(r.output).toContain("NPU stamp says on, but the generated tree has no expo.useLegacyPackaging=true.");
  });

  it("native Gradle failure stops before any APK check", () => {
    const r = get("gradle-native-failure");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild", "gradle"]);
    expect(r.output).toContain("gradlew assembleRelease failed (exit 1)");
    expect(r.output).not.toContain("APK features:");
  });

  it("a thrown failure stops and still restores", () => {
    const r = get("gradle-throws");
    expect(r.exit).toBe(1);
    expect(steps(r)).toEqual(["prebuild", "gradle"]);
    expect(r.output).toContain("gradle exploded");
    expect(r.after.LODNARB_ENABLE_ROUTER).toEqual({ Present: true, Value: "yes" });
  });

  it("an APK carrying an earlier build number is rejected", () => {
    const r = get("stale-apk");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("APK: build number is 1100, but this run allocated 1101.");
  });

  it("a manifest versionName that is not MAJOR.MINOR.PATCH.BUILD is rejected", () => {
    const r = get("pre-scheme-version-name");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("Manifest versionName is '0.4.0', expected '0.4.0.1101' (MAJOR.MINOR.PATCH.BUILD).");
    expect(r.output).not.toContain("OK:");
  });

  it("a Gradle 'success' without output-metadata.json is rejected", () => {
    const r = get("no-output-metadata");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("wrote no");
    expect(r.output).toContain("output-metadata.json");
  });

  it("an APK built from another commit is rejected", () => {
    const r = get("wrong-commit-apk");
    expect(r.exit).toBe(1);
    expect(r.output).toContain(`APK: built from commit ${OTHER_SHA}, but this run built ${SHA}.`);
  });

  it("a Gradle 'success' that allocated no build number is rejected", () => {
    const r = get("no-build-number-allocated");
    expect(r.exit).toBe(1);
    expect(r.output).toContain("did not allocate a build number (counter 1100 -> 1100)");
  });

  it("-Signing is required: no mode, no build", () => {
    const r = spawnSync(
      shell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, "-Profile", "full", "-DryRun"],
      { encoding: "utf8", windowsHide: true },
    );
    expect(r.status).not.toBe(0);
    expect(`${r.stdout}${r.stderr}`).toMatch(/Signing/);
    expect(`${r.stdout}${r.stderr}`).not.toContain("Dry run: would run");
  });

  it("-DryRun runs nothing, changes nothing, and leaves the old tree alone", () => {
    const r = get("dry-run");
    expect({ exit: r.exit, output: r.exit === 0 ? "" : r.output }).toEqual({ exit: 0, output: "" });
    expect(r.trace).toEqual([]);
    expect(r.output).toContain("Nothing was run and no environment variable was changed.");
    expect(r.token).toBe("oldrun00001");
  });
});
