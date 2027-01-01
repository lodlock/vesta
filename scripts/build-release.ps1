<#
.SYNOPSIS
  Builds a LODNARB release APK from a named build profile, and proves the APK
  carries the native features that profile asks for.

.DESCRIPTION
  LODNARB_ENABLE_NPU, LODNARB_ENABLE_ROUTER and LODNARB_SCHEDULING_ONLY are PREBUILD
  inputs. Setting them before `gradlew assembleRelease` over a tree prebuilt
  without them changes nothing — Gradle packages whatever android/ already
  contains — and that is how several release APKs from one commit shipped with
  no Qualcomm bridge while looking like ordinary builds.

  This script removes the shell state from the question:

    1. snapshots the caller's LODNARB_* variables, then sets (or CLEARS) every
       feature flag from the profile table in
       apps/mobile/plugins/build-features.js — the one definition;
    2. prints the profile before touching anything;
    3. runs a CLEAN Expo Android prebuild, handing it a fresh run token
       (LODNARB_PREBUILD_RUN) that the provenance plugin writes into the
       generated gradle.properties;
    4. verifies the tree carries THIS run's token (so a declined or skipped
       prebuild — which exits 0 — cannot pass with an old tree), that its
       feature stamps match the profile, and that the files each stamp stands
       for are really there (or really gone); stops before Gradle otherwise;
    5. runs assembleRelease with -PlodnarbExpectedProfile=<profile> and
       -PlodnarbSigningMode=<mode>, so Gradle re-checks the tree, and (official
       / community) opens the selected keystore and checks its certificate,
       at configuration time, before packaging;
    6. re-verifies the tree, reads the build number this run allocated from the
       counter file (read-only), and verifies the APK's own embedded provenance:
       the profile, that build number, and the commit at HEAD;
    6b. verifies WHICH certificate signed the APK, from the APK itself, and
       that the APK's embedded signing provenance agrees
       (plugins/release-signing.js --mode <mode>); fails closed when the key,
       the pin (official) or apksigner is missing, or anything disagrees;
    7. restores the caller's LODNARB_* variables EXACTLY — absent stays absent,
       an empty value stays empty, a value stays that value — on every outcome,
       and only then exits.

  Any mismatch fails with the exact field, e.g.
    MISMATCH: Expected NPU=on; generated stamp says off.

  Build numbers keep their existing semantics: prebuild consumes none, the one
  assembleRelease invocation consumes exactly one (plugins/build-number.js),
  and every verification only reads. -DryRun consumes none and touches nothing.

.PARAMETER BuildProfile
  full                 NPU on, Router on, Scheduling-only off — the complete
                       LODNARB build used for physical testing.
  default              every flag off — what a bare prebuild produces.
  npu-scheduling-only  NPU on, Router off, Scheduling-only on — the sequence
                       README documented before `full` existed.
  public               Router on, no Qualcomm binary, nothing built with the
                       Hexagon SDK. The finished APK must also pass
                       plugins/public-apk-gate.js. What GitHub publishes.

.PARAMETER Signing
  Required; there is no default and no fallback between modes.
  official     the permanent PostCog key (LODNARB_OFFICIAL_* Gradle
               properties); the APK must be signed by the certificate pinned in
               apps/mobile/signing/release-cert.sha256.
  community    your own independently generated key (LODNARB_COMMUNITY_*
               properties, including your own LODNARB_COMMUNITY_CERT_SHA256).
               Needs no PostCog credential and no change to the official pin.
  development  the debug key. A NON-PRODUCTION test build, announced as such.
  See docs/RELEASING.md.

.PARAMETER PromptForCredentials
  official/community only; this or -StoredCredentials is required for those
  modes. The safer choice: passwords exist only for this run. Prompts (hidden input) for the keystore and key
  passwords and hands them to this one Gradle run as
  ORG_GRADLE_PROJECT_LODNARB_<MODE>_STORE_PASSWORD / _KEY_PASSWORD process
  environment variables, with --no-daemon so no Gradle daemon outlives the
  build holding them. They are set only around the Gradle step and removed
  (restored to their previous state) immediately after it, before any other
  step runs. Nothing is written to disk. Refused (before the prompt) when the
  user-level gradle.properties also stores either password.

.PARAMETER StoredCredentials
  official/community only. The owner's explicit choice to read both passwords
  from stored Gradle properties (<GRADLE_USER_HOME>/gradle.properties, e.g.
  LODNARB_OFFICIAL_STORE_PASSWORD / LODNARB_OFFICIAL_KEY_PASSWORD) or from
  ORG_GRADLE_PROJECT_* variables already in the environment. Needs no
  interaction, so the build can run unattended. Plaintext passwords on disk
  are the weaker option; see docs/RELEASING.md.

  For official/community, the signing configuration is checked BEFORE any
  prompt, prebuild or Gradle run (plugins/signing-preflight.js): property
  presence, the keystore path as Java reads it (forward slashes, no quotation
  marks), the file and its type, and the credential choice. A mistake found
  there costs no build number. Gradle then opens the keystore and checks the
  certificate at configuration time, before the build-number allocation.

.PARAMETER DryRun
  Print the profile, the environment it would set and the commands it would
  run, then exit. Sets nothing, runs no prebuild and no Gradle.

.EXAMPLE
  .\scripts\build-release.ps1 -Profile full -Signing official -PromptForCredentials
.EXAMPLE
  .\scripts\build-release.ps1 -Profile full -Signing official -StoredCredentials
.EXAMPLE
  .\scripts\build-release.ps1 -Profile full -Signing community -StoredCredentials
.EXAMPLE
  .\scripts\build-release.ps1 -Profile full -Signing development
#>
[CmdletBinding()]
param(
  # Not named $Profile: that is PowerShell's automatic profile-path variable.
  # The alias keeps the command line reading `-Profile full`.
  [Parameter(Mandatory = $true)]
  [Alias("Profile")]
  [ValidateSet("full", "default", "npu-scheduling-only", "public")]
  [string]$BuildProfile,

  [switch]$DryRun,

  [Parameter(Mandatory = $true)]
  [ValidateSet("official", "community", "development")]
  [string]$Signing,

  [switch]$PromptForCredentials,

  [switch]$StoredCredentials,

  # public only: build with the engines this file names (Bestagon's two files,
  # the Vulkan engine), made from public sources. The gate compares the app with
  # it (format: plugins/public-apk-gate.js). Without it a public build has no
  # engine, even when the shell asks for one.
  [string]$EngineManifest,

  # Test seams (scripts/__tests__ via apps/mobile/plugins/__tests__): a fixture
  # apps/mobile root, a fixed run token instead of a random one, and stand-ins
  # for the steps that would otherwise run Expo, Gradle, git and the password
  # prompt (ReadCredentials). The
  # verification steps are never replaceable.
  [Parameter(DontShow = $true)] [string]$MobileRoot,
  [Parameter(DontShow = $true)] [string]$RunToken,
  [Parameter(DontShow = $true)] [hashtable]$StepOverrides
)

$ErrorActionPreference = "Stop"
Set-StrictMode -Version Latest

$repoRoot = Split-Path -Parent $PSScriptRoot
if (-not $MobileRoot) { $MobileRoot = Join-Path $repoRoot "apps/mobile" }
$android = Join-Path $MobileRoot "android"
$versionFile = Join-Path $MobileRoot "version.properties"
# Always the repository's copy: the verifier is what is under test, never a fixture.
$features = Join-Path $repoRoot "apps/mobile/plugins/build-features.js"
$publicGate = Join-Path $repoRoot "apps/mobile/plugins/public-apk-gate.js"
$signingVerifier = Join-Path $repoRoot "apps/mobile/plugins/release-signing.js"
$signingPreflight = Join-Path $repoRoot "apps/mobile/plugins/signing-preflight.js"
$signingPrefix = switch ($Signing) { "official" { "LODNARB_OFFICIAL_" } "community" { "LODNARB_COMMUNITY_" } default { $null } }
$credentialEnv = @(
  "ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_STORE_PASSWORD", "ORG_GRADLE_PROJECT_LODNARB_OFFICIAL_KEY_PASSWORD",
  "ORG_GRADLE_PROJECT_LODNARB_COMMUNITY_STORE_PASSWORD", "ORG_GRADLE_PROJECT_LODNARB_COMMUNITY_KEY_PASSWORD"
)
$apkPath = Join-Path $android "app/build/outputs/apk/release/app-release.apk"
# AGP's record of the manifest it wrote: versionCode and the four-component
# versionName (MAJOR.MINOR.PATCH.BUILD) that Android App Info shows.
$outputMetadataPath = Join-Path $android "app/build/outputs/apk/release/output-metadata.json"

# Every variable this script may change. Restored exactly in `finally`.
$managedEnv = @("LODNARB_ENABLE_NPU", "LODNARB_ENABLE_ROUTER", "LODNARB_SCHEDULING_ONLY", "LODNARB_PUBLIC_BUILD", "LODNARB_ENABLE_BIGMOE", "LODNARB_ENABLE_VULKAN", "LODNARB_ENABLE_MUSIC", "LODNARB_MUSIC_AAR_DIR", "LODNARB_ENABLE_MODULE_HOST", "LODNARB_MODULE_WORKER_DIR", "LODNARB_PREBUILD_RUN") + $credentialEnv

function Save-EnvState([string[]]$names) {
  $state = @{}
  foreach ($n in $names) {
    # Test-Path distinguishes absent from present-but-empty; the .NET read
    # returns the value verbatim, including "".
    if (Test-Path -LiteralPath "Env:$n") {
      $state[$n] = @{ Present = $true; Value = [Environment]::GetEnvironmentVariable($n, "Process") }
    } else {
      $state[$n] = @{ Present = $false; Value = $null }
    }
  }
  return $state
}

function Select-EnvState([hashtable]$state, [string[]]$names) {
  $subset = @{}
  foreach ($n in $names) { if ($state.ContainsKey($n)) { $subset[$n] = $state[$n] } }
  return $subset
}

function Restore-EnvState([hashtable]$state) {
  foreach ($n in $state.Keys) {
    $s = $state[$n]
    if ($s.Present) {
      # SetEnvironmentVariable keeps an empty value on PowerShell 7. Windows
      # PowerShell 5.1 (.NET Framework) cannot hold an empty variable at all —
      # assigning "" deletes it — so there "empty" was never observable to save.
      [Environment]::SetEnvironmentVariable($n, $s.Value, "Process")
    } else {
      Remove-Item -LiteralPath "Env:$n" -ErrorAction SilentlyContinue
    }
  }
}

# A native command's exit code, with stderr left alone: under
# $ErrorActionPreference = "Stop", a redirected host can turn native stderr
# into a terminating error, which would mask the real exit code.
function Invoke-Native([scriptblock]$command) {
  $ErrorActionPreference = "Continue"
  $global:LASTEXITCODE = 0
  & $command
}

function Stop-Build([string]$message) { throw [System.InvalidOperationException]::new($message) }

# A SecureString's plaintext, only for the instant it is copied into the
# process environment. The unmanaged copy is zeroed and freed.
function ConvertFrom-SecureStringPlain([System.Security.SecureString]$secure) {
  $bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)
  try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr) }
  finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }
}

if (($PromptForCredentials -or $StoredCredentials) -and -not $signingPrefix) {
  Write-Host "BUILD STOPPED: -PromptForCredentials / -StoredCredentials apply to -Signing official or community; development uses the debug key and needs no password." -ForegroundColor Red
  exit 1
}
if ($PromptForCredentials -and $StoredCredentials) {
  Write-Host "BUILD STOPPED: choose one credential source: -PromptForCredentials (safer) or -StoredCredentials (unattended)." -ForegroundColor Red
  exit 1
}
if ($signingPrefix -and -not ($PromptForCredentials -or $StoredCredentials)) {
  Write-Host "BUILD STOPPED: -Signing $Signing needs an explicit credential source: -PromptForCredentials (asked now, this run only; safer) or -StoredCredentials (read from your user-level gradle.properties; unattended). See docs/RELEASING.md." -ForegroundColor Red
  exit 1
}

# --- 1. The profile's environment, from the one table -------------------------
$envJson = & node $features profile-env $BuildProfile
if ($LASTEXITCODE -ne 0) {
  Write-Host "BUILD STOPPED: could not read build profile '$BuildProfile' from $features." -ForegroundColor Red
  exit 1
}
$profileEnv = $envJson | ConvertFrom-Json

# --- 2. Say what is about to happen ------------------------------------------
Write-Host "LODNARB build profile: $BuildProfile" -ForegroundColor Cyan
foreach ($p in $profileEnv.PSObject.Properties) {
  $shown = if ($null -eq $p.Value) { "<cleared>" } else { $p.Value }
  Write-Host ("  {0,-24} {1}" -f $p.Name, $shown)
}
switch ($Signing) {
  "official" { Write-Host "Signing: official - PostCog release key (LODNARB_OFFICIAL_*), pinned certificate; fails closed" }
  "community" { Write-Host "Signing: community - your own key (LODNARB_COMMUNITY_*), your own certificate; NOT an official PostCog build" -ForegroundColor Yellow }
  "development" { Write-Host "Signing: development - DEBUG key - NOT a production build" -ForegroundColor Yellow }
}
if ($PromptForCredentials) { Write-Host "Credentials: prompted now, passed to the Gradle step only, as process environment variables (--no-daemon)" }
if ($StoredCredentials) { Write-Host "Credentials: stored Gradle properties (owner's choice; unattended)" }
Write-Host "Steps: $(if ($signingPrefix) { 'signing preflight -> ' })clean expo prebuild (run token) -> verify token + stamps + generated files -> assembleRelease -PlodnarbExpectedProfile=$BuildProfile -PlodnarbSigningMode=$Signing -> verify tree + APK (profile, build number, commit) -> verify signer"

if ($DryRun) {
  Write-Host ""
  Write-Host "Dry run: would run, in $MobileRoot"
  if ($signingPrefix) {
    $credChoice = if ($PromptForCredentials) { "prompt" } else { "stored" }
    Write-Host "  node plugins/signing-preflight.js --mode $Signing --credentials $credChoice   (before any prompt)"
  }
  Write-Host "  npx expo prebuild --platform android --clean      (LODNARB_PREBUILD_RUN=<fresh token>)"
  Write-Host "  node plugins/build-features.js verify-tree $BuildProfile <android> --run <token>"
  $daemonFlag = if ($PromptForCredentials) { " --no-daemon" } else { "" }
  Write-Host "  (in android/) gradlew assembleRelease -PlodnarbExpectedProfile=$BuildProfile -PlodnarbSigningMode=$Signing$daemonFlag"
  Write-Host "  node plugins/build-features.js verify-tree $BuildProfile <android> --run <token>"
  Write-Host "  node plugins/build-features.js verify-apk $BuildProfile app/build/outputs/apk/release/app-release.apk --version-code <allocated> --commit <HEAD> --output-metadata app/build/outputs/apk/release/output-metadata.json"
  Write-Host "  node plugins/release-signing.js verify-apk app/build/outputs/apk/release/app-release.apk --mode $Signing"
  if ($BuildProfile -eq "public") { Write-Host "  node plugins/public-apk-gate.js app/build/outputs/apk/release/app-release.apk" }
  Write-Host "Nothing was run and no environment variable was changed."
  exit 0
}

if (-not $RunToken) { $RunToken = [guid]::NewGuid().ToString("N") }

$defaultSteps = @{
  Prebuild   = {
    param($ctx)
    Push-Location -LiteralPath $ctx.MobileRoot
    try { npx expo prebuild --platform android --clean } finally { Pop-Location }
  }
  Gradle     = {
    param($ctx)
    Push-Location -LiteralPath $ctx.AndroidRoot
    $gradleArgs = @("assembleRelease", "-PlodnarbExpectedProfile=$($ctx.Profile)", "-PlodnarbSigningMode=$($ctx.Signing)")
    if ($ctx.NoDaemon) { $gradleArgs += "--no-daemon" }
    $onWindows = [Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT
    try { if ($onWindows) { .\gradlew.bat @gradleArgs } else { ./gradlew @gradleArgs } } finally { Pop-Location }
  }
  HeadCommit = {
    param($ctx)
    git -C $ctx.RepoRoot rev-parse HEAD
  }
  # Hidden input. Enter on the key prompt reuses the keystore password (PKCS12
  # keystores made by keytool use one password for both).
  ReadCredentials = {
    param($ctx)
    $store = Read-Host -AsSecureString "LODNARB $($ctx.Signing) keystore password"
    $key = Read-Host -AsSecureString "LODNARB $($ctx.Signing) key password (Enter = same as keystore)"
    if ($key.Length -eq 0) { $key = $store }
    return @{ StorePassword = $store; KeyPassword = $key }
  }
}
$steps = @{}
foreach ($k in $defaultSteps.Keys) { $steps[$k] = $defaultSteps[$k] }
if ($StepOverrides) { foreach ($k in $StepOverrides.Keys) { $steps[$k] = $StepOverrides[$k] } }

$ctx = @{
  Profile     = $BuildProfile
  RepoRoot    = $repoRoot
  MobileRoot  = $MobileRoot
  AndroidRoot = $android
  RunToken    = $RunToken
  Signing     = $Signing
  NoDaemon    = [bool]$PromptForCredentials
}

function Read-VersionCode {
  $value = Invoke-Native { & node $features read-version-code $versionFile }
  switch ($LASTEXITCODE) {
    0 { return [long]($value | Select-Object -Last 1) }
    3 { return $null }
    default { Stop-Build "the build counter $versionFile is unreadable (see the message above)." }
  }
}

function Assert-Tree([string]$when) {
  Invoke-Native { & node $features verify-tree $BuildProfile $android --run $RunToken }
  if ($LASTEXITCODE -ne 0) {
    Stop-Build "the generated Android tree $when does not match profile '$BuildProfile' or was not regenerated by this run (see MISMATCH lines above)."
  }
}

$savedEnv = Save-EnvState $managedEnv
$exitCode = 1
$credentials = $null
try {
  # --- 0. Signing configuration, before any prompt, prebuild or build number --
  if ($signingPrefix) {
    $credChoice = if ($PromptForCredentials) { "prompt" } else { "stored" }
    Invoke-Native { & node $signingPreflight --mode $Signing --credentials $credChoice --mobile-root $MobileRoot }
    if ($LASTEXITCODE -ne 0) {
      Stop-Build "the $Signing signing configuration is not usable (see the SIGNING PREFLIGHT lines above). Nothing was prompted, prebuilt or built, and no build number was allocated."
    }
  }

  if ($PromptForCredentials) {
    # Asked before the long prebuild, held as SecureStrings until the Gradle step.
    $credentials = & $steps.ReadCredentials $ctx
    if (-not $credentials -or -not $credentials.StorePassword -or $credentials.StorePassword.Length -eq 0) {
      Stop-Build "no keystore password was entered."
    }
  }

  # Set or CLEAR every flag, inside the protected scope. Clearing matters: a
  # profile that only set what it wants on would inherit LODNARB_SCHEDULING_ONLY=1.
  foreach ($p in $profileEnv.PSObject.Properties) {
    if ($null -eq $p.Value) {
      Remove-Item -LiteralPath "Env:$($p.Name)" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($p.Name, [string]$p.Value, "Process")
    }
  }
  [Environment]::SetEnvironmentVariable("LODNARB_PREBUILD_RUN", $RunToken, "Process")
  # The music package comes from its usual folder, never from one that a shell names.
  Remove-Item -LiteralPath "Env:LODNARB_MUSIC_AAR_DIR" -ErrorAction SilentlyContinue
  # The module worker is always built from this source, never taken from a folder that a shell names.
  Remove-Item -LiteralPath "Env:LODNARB_MODULE_WORKER_DIR" -ErrorAction SilentlyContinue
  if ($BuildProfile -eq "public") {
    # The manifest says which engines this app gets. Each is put in by its own plugin.
    $engineFiles = if ($EngineManifest) { @((Get-Content -Raw -LiteralPath $EngineManifest | ConvertFrom-Json) | ForEach-Object { Split-Path -Leaf $_.path }) } else { @() }
    foreach ($engine in @(
        @{ Env = "LODNARB_ENABLE_BIGMOE"; Plugin = "plugins/with-bigmoe-engine.js"; File = "libbestagon-bigmoe-server.so" },
        @{ Env = "LODNARB_ENABLE_VULKAN"; Plugin = "plugins/with-vulkan-engine.js"; File = "libllama-vulkan-server.so" },
        @{ Env = "LODNARB_ENABLE_MUSIC"; Plugin = "plugins/with-music-engine.js"; File = "libyue2engine.so" },
        # Its entry comes from apps/mobile/scripts/add-module-worker.js.
        @{ Env = "LODNARB_ENABLE_MODULE_HOST"; Plugin = "plugins/with-module-host.js"; File = "liblodnarb_module_worker.so" })) {
      if ($engineFiles -contains $engine.File) {
        if (-not (Test-Path -LiteralPath (Join-Path $MobileRoot $engine.Plugin))) {
          Stop-Build "-EngineManifest names $($engine.File), but this source has no $($engine.Plugin) to put it into the app."
        }
        [Environment]::SetEnvironmentVariable($engine.Env, "1", "Process")
      } else {
        Remove-Item -LiteralPath "Env:$($engine.Env)" -ErrorAction SilentlyContinue
      }
    }
  }

  # --- 3. Clean prebuild: the only step that reads the flags ----------------
  Invoke-Native { & $steps.Prebuild $ctx }
  if ($LASTEXITCODE -ne 0) { Stop-Build "expo prebuild failed (exit $LASTEXITCODE)." }

  # --- 4. THIS run regenerated the tree, and it says what the profile asked --
  Assert-Tree "after prebuild"
  $versionBefore = Read-VersionCode

  # --- 5. Assemble; Gradle re-checks the tree and the key before packaging ---
  if ($credentials) {
    [Environment]::SetEnvironmentVariable("ORG_GRADLE_PROJECT_$($signingPrefix)STORE_PASSWORD", (ConvertFrom-SecureStringPlain $credentials.StorePassword), "Process")
    [Environment]::SetEnvironmentVariable("ORG_GRADLE_PROJECT_$($signingPrefix)KEY_PASSWORD", (ConvertFrom-SecureStringPlain $credentials.KeyPassword), "Process")
  }
  try {
    Invoke-Native { & $steps.Gradle $ctx }
    $gradleExit = $LASTEXITCODE
  } finally {
    # Gone before any later step (verification, git) can inherit them.
    if ($credentials) { Restore-EnvState (Select-EnvState $savedEnv $credentialEnv) }
  }
  if ($gradleExit -ne 0) { Stop-Build "gradlew assembleRelease failed (exit $gradleExit)." }

  # --- 6. Nothing moved underneath us, and the APK is THIS run's -------------
  Assert-Tree "after assembleRelease"

  $versionAfter = Read-VersionCode
  if ($null -eq $versionAfter) { Stop-Build "assembleRelease reported success but $versionFile does not exist." }
  if ($null -ne $versionBefore -and $versionAfter -le $versionBefore) {
    Stop-Build "assembleRelease did not allocate a build number (counter $versionBefore -> $versionAfter)."
  }

  $commit = Invoke-Native { & $steps.HeadCommit $ctx } | Select-Object -Last 1
  if ($LASTEXITCODE -ne 0 -or -not ("$commit" -match '^[0-9a-f]{40}$')) {
    Stop-Build "could not read the commit at HEAD (got '$commit')."
  }

  if (-not (Test-Path -LiteralPath $apkPath)) { Stop-Build "assembleRelease reported success but wrote no $apkPath." }
  if (-not (Test-Path -LiteralPath $outputMetadataPath)) { Stop-Build "assembleRelease reported success but wrote no $outputMetadataPath." }
  Invoke-Native { & node $features verify-apk $BuildProfile $apkPath --version-code $versionAfter --commit $commit --output-metadata $outputMetadataPath --version-rule four-component }
  if ($LASTEXITCODE -ne 0) { Stop-Build "the APK is not this run's build of profile '$BuildProfile': $apkPath" }

  # --- 6b. Which certificate signed it, read from the APK ---------------------
  Invoke-Native { & node $signingVerifier verify-apk $apkPath --mode $Signing --mobile-root $MobileRoot }
  if ($LASTEXITCODE -ne 0) { Stop-Build "the APK's signer is not the one this build requires (see the SIGNING line above): $apkPath" }

  # --- 6c. A public APK is judged by what is in it, not by its profile --------
  if ($BuildProfile -eq "public") {
    $gateArgs = @($publicGate, $apkPath)
    if ($EngineManifest) { $gateArgs += @("--engine-manifest", $EngineManifest) }
    Invoke-Native { & node @gateArgs }
    if ($LASTEXITCODE -ne 0) { Stop-Build "the APK did not pass the public gate (see the lines above) and must not be published: $apkPath" }
  }

  Write-Host ""
  $signedWith = switch ($Signing) {
    "official" { "the official PostCog key" }
    "community" { "your community key - not an official PostCog build" }
    default { "the DEBUG key - not for production" }
  }
  # The versionName verify-apk just checked against the embedded base + build.
  $fullVersion = (Get-Content -LiteralPath $outputMetadataPath -Raw | ConvertFrom-Json).elements[0].versionName
  Write-Host "OK: $apkPath is LODNARB $fullVersion (build $versionAfter) of $commit, matches profile '$BuildProfile', signed with $signedWith." -ForegroundColor Green
  $exitCode = 0
} catch {
  Write-Host ""
  Write-Host "BUILD STOPPED: $($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  # Every outcome, including Ctrl+C: the caller's shell gets back exactly the
  # LODNARB_* state it had.
  Restore-EnvState $savedEnv
  if ($credentials) {
    foreach ($k in @("StorePassword", "KeyPassword")) { if ($credentials[$k]) { $credentials[$k].Dispose() } }
  }
}
exit $exitCode
