# APK 0.4.1.1214: archival and verification report

**Date:** 2026-12-07. **Result:** archived and verified. Nothing was rebuilt, re-signed,
installed, deleted or moved.

**Archive:** `recovery/lodnarb-1214-official/` at the repository root. It is untracked, like
the 1210 and 1212 archives. Its `PROVENANCE.md` is the full record; this report summarises it.

## What was archived

The owner built APK 1214 from `.worktrees/ln`, branch `scheduling-intent-admission`, at
**`0d83fc2`** (the #120 fix), using `build-release.ps1 -Profile full -Signing official`. It
was not built from `14051bc` or `5cdb245`: both are later commits that change only
documentation.

| Item | Value |
|---|---|
| `LODNARB-1214-full-0d83fc2-official.apk` | 137,082,283 B, SHA-256 `01877150f110e4a40f9d059eea095e85b3175ab698b5a5cb3c99f7d3ab6da681` |
| `LODNARB-1214-full-0d83fc2-mapping.txt` | 61,044,167 B, SHA-256 `c9f0a681f94d4c6a9d92c08271187279f1f300d62ec0f457324f966f96f8ff37` |
| `original-build-outputs/` | 24 untouched copies of the release outputs, the same set as for 1212 (APK, metadata, baseline profiles, R8 files, native symbols, SDK dependency report, manifest merger, source maps, ART profiles) |
| `SHA256SUMS`, `SHA256SUMS.original` | hashes of the named copies and of the 24 originals |

Copies were made with `cp -p`. `sha256sum -c` passed 24/24 and `cmp` passed 24/24 against
the originals, which stay in place under `apps/mobile/android/app/build/`. The named APK and
mapping are byte-identical to `app-release.apk` and `mapping.txt`.

## Verification

| Check | Tool | Result |
|---|---|---|
| Application identity | aapt2 badging; `output-metadata.json` | `com.postcog.lodnarb`, label `LODNARB` |
| Complete version | badging; metadata; embedded `app.config` | versionCode **1214**, versionName **`0.4.1.1214`**, base `0.4.1` |
| Version rule | `build-features.js verify-apk … --version-rule four-component --output-metadata …` | exit 0, rule `MAJOR.MINOR.PATCH.BUILD` |
| Official certificate | `apksigner verify --print-certs` (build-tools 37.0.0) | verifies; v2 only; 1 signer `CN=LODNARB, O=PostCog`; SHA-256 `cb752b5c…6579cb` matches the pin `apps/mobile/signing/release-cert.sha256`; RSA 4096 |
| Official signing check | `release-signing.js verify-apk --mode official` | exit 0 |
| Feature profile | `verify-apk full`; embedded provenance | `full`: NPU on, Router on, Scheduling-only off (from `android/gradle.properties`, tree found) |
| Build provenance | embedded `buildProvenance` (schema 3) | commit `0d83fc2c…`, `dirty: false`, `builtAt 2026-12-07T17:06:29.253Z`, signing `official`/`release` |
| Allocator | shared ledger | 1214 issued `2026-12-07T17:06:08.472Z` to `.worktrees/ln/apps/mobile`, `refs/heads/scheduling-intent-admission`, `0d83fc2`, `assembleRelease`; counter 1214 |
| Negative controls | `verify-apk` | wrong commit (`14051bc`) exit 1; wrong profile (`npu-scheduling-only`) exit 1 |
| Other: target, ABI, debuggable | badging | targetSdk 36, compileSdk 37, `arm64-v8a`, not debuggable |

## Preservation

These were hashed before and after the archive was made, 148 files in total:
`recovery/lodnarb-1210-official/`, `recovery/lodnarb-1212-official/`,
`recovery/overlay-1114/` and `.worktrees/ln/.build-env/logs/incident-1211-consumed-by-test/`.
All are unchanged. Earlier archives and incident evidence were not touched.
