# APK 0.4.1.1215: archival and verification report

**Date:** 2026-12-08. **Result:** archived and verified. Nothing was rebuilt, re-signed,
installed, deleted or moved. Same procedure as 1214
(`docs/reports/2026-12-07-apk-1214-archive-verification.md`).

**Archive:** `recovery/lodnarb-1215-official/` at the repository root (untracked, like the
1210/1212/1214 archives). Its `PROVENANCE.md` is the full record.

| Item | Value |
|---|---|
| `LODNARB-1215-full-85a9309-official.apk` | 137,104,275 B, SHA-256 `265ac39a2e696687e24aba05ce7e35708db33a4d2509cfcc43bda3567462f0e4` |
| `LODNARB-1215-full-85a9309-mapping.txt` | 61,044,167 B, SHA-256 `c9f0a681…8ff37`; byte-identical to 1214's mapping, as expected: `0d83fc2..85a9309` changes no Kotlin/Java, Gradle, `native/` or `plugins/` file |
| `original-build-outputs/` | the same 24 release outputs as 1212/1214, `cp -p`; `sha256sum -c` 24/24, `cmp` 24/24 |

## Verification

| Check | Result |
|---|---|
| Source | `scheduling-intent-admission` at **`85a9309`** (G23), owner build with `build-release.ps1 -Profile full -Signing official` |
| Identity / version | `com.postcog.lodnarb`, versionCode **1215**, versionName **`0.4.1.1215`** (badging, `output-metadata.json`, embedded `app.config`) |
| Allocator | ledger `2026-12-08T03:36:11.493Z`, `.worktrees/ln/apps/mobile`, `refs/heads/scheduling-intent-admission`, `85a9309`, `assembleRelease`, after 1214; counter 1215; no gap |
| Embedded provenance | schema 3, commit `85a9309…`, `dirty: false`, `builtAt 2026-12-08T03:36:27.798Z`, `npu on · router on · schedulingOnly off` (tree found), signing `official` |
| Signer | apksigner verifies; v2 only; `CN=LODNARB, O=PostCog`; SHA-256 `cb752b5c…6579cb` = pin; RSA 4096; `release-signing.js verify-apk --mode official` exit 0 |
| Profile / version rule | `verify-apk full … --version-rule four-component` exit 0 |
| Negative controls | commit `0d83fc2` → exit 1; profile `npu-scheduling-only` → exit 1 |
| Other | targetSdk 36, compileSdk 37, `arm64-v8a`, not debuggable. Carries `libgeniex_plugin_llama_cpp.so`, `libggml-opencl.so`, `libggml-hexagon.so`, `libggml-htp-v81.so` (relevant to G22) |

## Preservation

`recovery/lodnarb-1210-official/`, `lodnarb-1212-official/`, `lodnarb-1214-official/`,
`overlay-1114/` and `.worktrees/ln/.build-env/logs/incident-1211-consumed-by-test/` (177 files)
hashed before and after: unchanged.
