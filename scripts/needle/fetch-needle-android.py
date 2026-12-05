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
    python scripts/needle/fetch-needle-android.py --print-adb

REQUIRES

    pip install huggingface_hub
"""

from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import sys

REPO = "Cactus-Compute/needle3"
ABI = "android-arm64"

# Every file this spike needs, as (repo path, destination relative to
# apps/mobile/native/needle).
#
# The armv7 and riscv64 folders are published too and are deliberately NOT
# fetched: the spike targets the arm64 test device, the repo's own
# reactNativeArchitectures is already arm64-v8a, and a second ABI here would be
# an untested artifact rather than wider support.
FILES = [
    (f"{ABI}/libneedle.a", f"{ABI}/libneedle.a"),
    (f"{ABI}/needle.h", f"{ABI}/needle.h"),
    ("LICENSE", "LICENSE"),
    ("needle3.cact", "models/needle3.cact"),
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


def fetch() -> int:
    try:
        from huggingface_hub import hf_hub_download
    except ImportError:
        print("huggingface_hub is not installed. Run: pip install huggingface_hub",
              file=sys.stderr)
        return 1

    dest_root = vendor_dir()
    print(f"Needle 3 ({REPO}) -> {dest_root}\n")

    for remote, relative in FILES:
        target = os.path.join(dest_root, relative.replace("/", os.sep))
        os.makedirs(os.path.dirname(target), exist_ok=True)

        print(f"  {remote} ...", end=" ", flush=True)
        try:
            cached = hf_hub_download(repo_id=REPO, filename=remote, repo_type="model")
        except Exception as exc:  # noqa: BLE001 - the message is what matters here
            print("FAILED")
            print(f"    {exc}", file=sys.stderr)
            return 1

        shutil.copyfile(cached, target)
        size = os.path.getsize(target)
        # The digest is printed, not checked against a pinned value. Cactus
        # publishes no digest for these files, so a hard-coded one here would
        # be a baseline of our own invention masquerading as verification --
        # the same distinction LODNARB draws for NPU bundles, which are labelled
        # user_supplied_baseline rather than verified.
        print(f"ok  {size / (1024 * 1024):.2f} MB  sha256:{sha256(target)[:16]}")

    print("\nDone. The static library and header are in place; the next")
    print("`LODNARB_ENABLE_ROUTER=1 npx expo prebuild --platform android --clean`")
    print("will pick them up.")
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
    args = parser.parse_args()

    if args.print_adb:
        print_adb()
        return 0
    return fetch()


if __name__ == "__main__":
    raise SystemExit(main())
