# APK 0.4.1.1218: archival and verification report

**Date:** 2026-12-09. **Result:** archived and verified. Nothing was rebuilt, re-signed,
installed, deleted or moved. Same procedure as 1215
(`docs/reports/2026-12-08-apk-1215-archive-verification.md`).

**Archive:** `recovery/lodnarb-1218-official/` at the repository root (untracked, like the
earlier archives). Its `PROVENANCE.md` is the full record.

| Item | Value |
|---|---|
| `LODNARB-1218-full-c0bbcd9-official.apk` | 137,144,023 B, SHA-256 `97fd62c6b4bddb3700867b12bd0a6f8d963030325a94f8eeda7f3fd98f9f0a63` |
| `LODNARB-1218-full-c0bbcd9-mapping.txt` | 61,081,068 B, SHA-256 `fcb8581b…69fd1b8` (differs from 1215's: G22-M1 changed Kotlin) |
| `original-build-outputs/` | the same 24 release outputs as 1212/1214/1215, `cp -p`; `sha256sum -c` 24/24, `cmp` 24/24 |

## Verification

| Check | Result |
|---|---|
| Source | `geniex-gguf-lane` at **`ecb6b2c`** (G22-M1), owner build with `build-release.ps1 -Profile full -Signing official` |
| Identity / version | `com.postcog.lodnarb`, versionCode **1218**, versionName **`0.4.1.1218`** (badging, `output-metadata.json`, embedded `app.config`) |
| Allocator | ledger `2026-12-09T00:21:48.562Z`, `.worktrees/ln/apps/mobile`, `refs/heads/geniex-gguf-lane`, `ecb6b2c`, `assembleRelease`, after 1217; counter 1218 |
| Embedded provenance | schema 3, commit `ecb6b2c…`, `dirty: false`, `builtAt 2026-12-09T00:22:01.246Z`, `npu on · router on · schedulingOnly off` (tree found), signing `official` |
| Signer | apksigner verifies; v2 only; `CN=LODNARB, O=PostCog`; SHA-256 `cb752b5c…6579cb` = pin; RSA 4096; `release-signing.js verify-apk --mode official` exit 0 |
| Profile / version rule | `verify-apk full … --version-rule four-component` exit 0 |
| Negative controls | commit `125f8ce` → exit 1; profile `npu-scheduling-only` → exit 1 |
| Other | targetSdk 36, compileSdk 37, `arm64-v8a`, not debuggable; carries `libgeniex_plugin_llama_cpp.so`, `libggml-opencl.so`, `libggml-hexagon.so`, `libggml-htp-v81.so` |

## Physical result

G22-M1 acceptance **A1 failed** on this build (no "Run with GenieX" on the catalog GGUFs);
cause and fix: `docs/BUGS.md` #132.

## Preservation

`recovery/lodnarb-1210-official/`, `lodnarb-1212-official/`, `lodnarb-1214-official/`,
`lodnarb-1215-official/`, `overlay-1114/` and
`.worktrees/ln/.build-env/logs/incident-1211-consumed-by-test/` (206 files together) hashed
before and after: unchanged.
