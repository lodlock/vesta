<#
.SYNOPSIS
  Builds a Vesta release APK from a named build profile, and proves the APK
  carries the native features that profile asks for.

.DESCRIPTION
  VESTA_ENABLE_NPU, VESTA_ENABLE_ROUTER and VESTA_SCHEDULING_ONLY are PREBUILD
  inputs. Setting them before `gradlew assembleRelease` over a tree prebuilt
  without them changes nothing — Gradle packages whatever android/ already
  contains — and that is how several release APKs from one commit shipped with
  no Qualcomm bridge while looking like ordinary builds.

  This script removes the shell state from the question:

    1. snapshots the caller's VESTA_* variables, then sets (or CLEARS) every
       feature flag from the profile table in
       apps/mobile/plugins/build-features.js — the one definition;
    2. prints the profile before touching anything;
    3. runs a CLEAN Expo Android prebuild, handing it a fresh run token
       (VESTA_PREBUILD_RUN) that the provenance plugin writes into the
       generated gradle.properties;
    4. verifies the tree carries THIS run's token (so a declined or skipped
       prebuild — which exits 0 — cannot pass with an old tree), that its
       feature stamps match the profile, and that the files each stamp stands
       for are really there (or really gone); stops before Gradle otherwise;
    5. runs assembleRelease with -PvestaExpectedProfile=<profile>, so Gradle
       re-checks the tree at configuration time, before packaging;
    6. re-verifies the tree, reads the build number this run allocated from the
       counter file (read-only), and verifies the APK's own embedded provenance:
       the profile, that build number, and the commit at HEAD;
    7. restores the caller's VESTA_* variables EXACTLY — absent stays absent,
       an empty value stays empty, a value stays that value — on every outcome,
       and only then exits.

  Any mismatch fails with the exact field, e.g.
    MISMATCH: Expected NPU=on; generated stamp says off.

  Build numbers keep their existing semantics: prebuild consumes none, the one
  assembleRelease invocation consumes exactly one (plugins/build-number.js),
  and every verification only reads. -DryRun consumes none and touches nothing.

.PARAMETER BuildProfile
  full                 NPU on, Router on, Scheduling-only off — the complete
                       Vesta build used for physical testing.
  default              every flag off — what a bare prebuild produces.
  npu-scheduling-only  NPU on, Router off, Scheduling-only on — the sequence
                       README documented before `full` existed.

.PARAMETER DryRun
  Print the profile, the environment it would set and the commands it would
  run, then exit. Sets nothing, runs no prebuild and no Gradle.

.EXAMPLE
  .\scripts\build-release.ps1 -Profile full
#>
[CmdletBinding()]
param(
  # Not named $Profile: that is PowerShell's automatic profile-path variable.
  # The alias keeps the command line reading `-Profile full`.
  [Parameter(Mandatory = $true)]
  [Alias("Profile")]
  [ValidateSet("full", "default", "npu-scheduling-only")]
  [string]$BuildProfile,

  [switch]$DryRun,

  # Test seams (scripts/__tests__ via apps/mobile/plugins/__tests__): a fixture
  # apps/mobile root, a fixed run token instead of a random one, and stand-ins
  # for the three steps that would otherwise run Expo, Gradle and git. The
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
$apkPath = Join-Path $android "app/build/outputs/apk/release/app-release.apk"

# Every variable this script may change. Restored exactly in `finally`.
$managedEnv = @("VESTA_ENABLE_NPU", "VESTA_ENABLE_ROUTER", "VESTA_SCHEDULING_ONLY", "VESTA_PREBUILD_RUN")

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

# --- 1. The profile's environment, from the one table -------------------------
$envJson = & node $features profile-env $BuildProfile
if ($LASTEXITCODE -ne 0) {
  Write-Host "BUILD STOPPED: could not read build profile '$BuildProfile' from $features." -ForegroundColor Red
  exit 1
}
$profileEnv = $envJson | ConvertFrom-Json

# --- 2. Say what is about to happen ------------------------------------------
Write-Host "Vesta build profile: $BuildProfile" -ForegroundColor Cyan
foreach ($p in $profileEnv.PSObject.Properties) {
  $shown = if ($null -eq $p.Value) { "<cleared>" } else { $p.Value }
  Write-Host ("  {0,-24} {1}" -f $p.Name, $shown)
}
Write-Host "Steps: clean expo prebuild (run token) -> verify token + stamps + generated files -> assembleRelease -PvestaExpectedProfile=$BuildProfile -> verify tree + APK (profile, build number, commit)"

if ($DryRun) {
  Write-Host ""
  Write-Host "Dry run: would run, in $MobileRoot"
  Write-Host "  npx expo prebuild --platform android --clean      (VESTA_PREBUILD_RUN=<fresh token>)"
  Write-Host "  node plugins/build-features.js verify-tree $BuildProfile <android> --run <token>"
  Write-Host "  (in android/) gradlew.bat assembleRelease -PvestaExpectedProfile=$BuildProfile"
  Write-Host "  node plugins/build-features.js verify-tree $BuildProfile <android> --run <token>"
  Write-Host "  node plugins/build-features.js verify-apk $BuildProfile app/build/outputs/apk/release/app-release.apk --version-code <allocated> --commit <HEAD>"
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
    try { .\gradlew.bat assembleRelease "-PvestaExpectedProfile=$($ctx.Profile)" } finally { Pop-Location }
  }
  HeadCommit = {
    param($ctx)
    git -C $ctx.RepoRoot rev-parse HEAD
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
try {
  # Set or CLEAR every flag, inside the protected scope. Clearing matters: a
  # profile that only set what it wants on would inherit VESTA_SCHEDULING_ONLY=1.
  foreach ($p in $profileEnv.PSObject.Properties) {
    if ($null -eq $p.Value) {
      Remove-Item -LiteralPath "Env:$($p.Name)" -ErrorAction SilentlyContinue
    } else {
      [Environment]::SetEnvironmentVariable($p.Name, [string]$p.Value, "Process")
    }
  }
  [Environment]::SetEnvironmentVariable("VESTA_PREBUILD_RUN", $RunToken, "Process")

  # --- 3. Clean prebuild: the only step that reads the flags ----------------
  Invoke-Native { & $steps.Prebuild $ctx }
  if ($LASTEXITCODE -ne 0) { Stop-Build "expo prebuild failed (exit $LASTEXITCODE)." }

  # --- 4. THIS run regenerated the tree, and it says what the profile asked --
  Assert-Tree "after prebuild"
  $versionBefore = Read-VersionCode

  # --- 5. Assemble; Gradle re-checks the tree before packaging --------------
  Invoke-Native { & $steps.Gradle $ctx }
  if ($LASTEXITCODE -ne 0) { Stop-Build "gradlew assembleRelease failed (exit $LASTEXITCODE)." }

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
  Invoke-Native { & node $features verify-apk $BuildProfile $apkPath --version-code $versionAfter --commit $commit }
  if ($LASTEXITCODE -ne 0) { Stop-Build "the APK is not this run's build of profile '$BuildProfile': $apkPath" }

  Write-Host ""
  Write-Host "OK: $apkPath is build $versionAfter of $commit and matches profile '$BuildProfile'." -ForegroundColor Green
  $exitCode = 0
} catch {
  Write-Host ""
  Write-Host "BUILD STOPPED: $($_.Exception.Message)" -ForegroundColor Red
  $exitCode = 1
} finally {
  # Every outcome, including Ctrl+C: the caller's shell gets back exactly the
  # VESTA_* state it had.
  Restore-EnvState $savedEnv
}
exit $exitCode
