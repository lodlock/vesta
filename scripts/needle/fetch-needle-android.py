#!/usr/bin/env python3
"""Fetch the Needle 3 Android arm64 engine and test weights for the router spike.

WHY THIS IS A SCRIPT AND NOT A COMMITTED VENDOR DROP

    The archive and the weights are Apache-2.0 (Cactus-Compute/needle3 on
    Hugging Face carries the full licence text, and a copy lands beside the
    binaries), so redistributing them would be permitted. They are still fetched
    rather than committed, for the reason LODNARB already applies to .gguf files:
    a 34 MB model in git is 34 MB in every clone, forever, for an experiment
    that may not be adopted.

    Nothing in the app downloads any of this. LODNARB is offline-first; the only
    outbound request a default build makes is a model the user picked. This is a
    DEVELOPER BUILD STEP, run deliberately, on a workstation.

WHAT IT WRITES  (all gitignored)

    apps/mobile/native/needle/android-arm64/libneedle.a   ~1.6 MB  static engine
    apps/mobile/native/needle/android-arm64/needle.h      ~1.2 kB  C API
    apps/mobile/native/needle/LICENSE                    ~11   kB  Apache-2.0
    apps/mobile/native/needle/models/needle3.cact        ~34   MB  base weights

    The .cact still has to reach the device by hand -- see --print-adb.

USAGE

    python scripts/needle/fetch-needle-android.py
    python scripts/needle/fetch-needle-android.py --engine-only    # no weights
    python scripts/needle/fetch-needle-android.py --print-adb

PINNED

    The upstream repository deleted its android-arm64 folder in October 2026, so
    `main` no longer has the engine. This fetches the revision LODNARB has always
    used and compares SHA-256 with docs/router-device-testing.md section 1. Those
    hashes are our own record of what we built with, not a statement by the vendor.
"""

from __future__ import annotations

import argparse
import hashlib
import os
import sys
import urllib.request

REPO = "Cactus-Compute/needle3"
REVISION = "b274efcb211a9eef48c9a88da4b43bd569696a39"
ABI = "android-arm64"

# Every file this spike needs, as (repo path, destination relative to
# apps/mobile/native/needle, SHA-256 or None where no hash was recorded).
#
# The armv7 and riscv64 folders are published too and are deliberately NOT
# fetched: the spike targets the arm64 test device, the repo's own
# reactNativeArchitectures is already arm64-v8a, and a second ABI here would be
# an untested artifact rather than wider support.
FILES = [
    (f"{ABI}/libneedle.a", f"{ABI}/libneedle.a",
     "5e0a5daaadca1fbe1c518110bee6bbb1cc97a5e53a16a1e964d0af0186eac60a"),
    (f"{ABI}/needle.h", f"{ABI}/needle.h",
     "3aa713942528d944598458cecb4a262f2cc49349bec63355f91df0b159964e55"),
    ("LICENSE", "LICENSE",
     "cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30"),
    ("needle3.cact", "models/needle3.cact", None),
]

# Where the device expects the model. External app-specific storage, so adb can
# write it without root and Android removes it with the app.
DEVICE_PATH = "/sdcard/Android/data/com.postcog.lodnarb/files/needle/needle3.cact"


def repo_root() -> str:
    return os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))


def vendor_dir() -> str:
    return os.path.join(repo_root(), "apps", "mobile", "native", "needle")


def sha256(path: str) -> str:
    digest = hashlib.sha256()
    with open(path, "rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fetch(engine_only: bool = False) -> int:
    dest_root = vendor_dir()
    print(f"Needle 3 ({REPO} at {REVISION[:8]}) -> {dest_root}\n")

    for remote, relative, expected in FILES:
        if engine_only and expected is None:
            continue
        target = os.path.join(dest_root, relative.replace("/", os.sep))
        os.makedirs(os.path.dirname(target), exist_ok=True)
        partial = target + ".part"

        print(f"  {remote} ...", end=" ", flush=True)
        try:
            url = f"https://huggingface.co/{REPO}/resolve/{REVISION}/{remote}"
            with urllib.request.urlopen(url, timeout=120) as response, open(partial, "wb") as out:
                while chunk := response.read(1024 * 1024):
                    out.write(chunk)
        except Exception as exc:  # noqa: BLE001 - the message is what matters here
            print("FAILED")
            print(f"    {exc}", file=sys.stderr)
            return 1

        digest = sha256(partial)
        if expected is not None and digest != expected:
            os.remove(partial)
            print("REFUSED")
            print(f"    sha256 {digest}, expected {expected}", file=sys.stderr)
            return 1
        os.replace(partial, target)
        size = os.path.getsize(target)
        checked = "matches the record" if expected is not None else "no record to compare with"
        print(f"ok  {size / (1024 * 1024):.2f} MB  sha256:{digest[:16]}  ({checked})")

    print("\nDone. The static library and header are in place; the next")
    print("`LODNARB_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean`")
    print("will pick them up.")
    if not engine_only:
        print_adb()
    return 0


def print_adb() -> None:
    local = os.path.join(vendor_dir(), "models", "needle3.cact")
    print("\nFirst open LODNARB -> Settings -> Open Router Developer Screen, so the app")
    print("creates its own needle/ directory. Do NOT `adb shell mkdir` it: a shell-owned")
    print("directory is unreadable by the app (docs/BUGS.md #99,")
    print("docs/router-device-testing.md section 3). Then push the weights:\n")
    print(f'  adb push "{local}" "{DEVICE_PATH}"')
    print("\n(The app never downloads this. It reads exactly that path.)")


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--print-adb", action="store_true",
                        help="print the adb push commands and exit")
    parser.add_argument("--engine-only", action="store_true",
                        help="fetch what a build needs, without the 34 MB weights")
    args = parser.parse_args()

    if args.print_adb:
        print_adb()
        return 0
    return fetch(args.engine_only)


if __name__ == "__main__":
    raise SystemExit(main())
