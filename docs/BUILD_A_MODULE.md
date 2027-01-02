# Building a module without building the app

A module is a file ending in `.lodmod`. The user installs it from a file or from the catalog, and the app itself
stays as it is. This guide needs only this repository, Node, Python and the Android NDK. What a module may contain is
checked in `apps/mobile/lib/engine-modules/manifest.ts` and `package.ts`; if this text and the code disagree, the code is right.

## What works today, and what does not

- An app from the `trip-build` branch installs, updates, goes back to the previous version and removes modules of any kind, but
  **only `image` modules have a page**. Other kinds: [plans/module-actions.md](plans/module-actions.md).
- With two image modules the Images page uses the first one; the user cannot choose yet (same plan).
- No workflow builds modules. The commands below run on any machine with the NDK. GitHub's Ubuntu machines can install it
  (`.github/workflows/public-apk.yml` shows how), so a workflow is possible, but **nobody has written it**. It needs no secret.
- **No module can be signed yet.** The app knows no publisher key, so every module is shown as unsigned and the
  user has to confirm that.
- A module for the NPU also needs a private DSP library, made with a Hexagon SDK. That SDK cannot be used here, and its files must
  never come into this repository. So from here: modules for the CPU only.
- A module has to be tried on a phone. Nothing here proves speed, memory or a real picture.

## 1. Write it

A module is one C library (C++ inside is fine) with the function `lodnarb_module_get_api_v2`. The contract is
`apps/mobile/native/engine-modules/include/lodnarb_module_abi_v2.h`. Start from a copy of
`apps/mobile/native/engine-modules/modules/test-pattern/`, a complete image module without a model. Points that are easy to miss:

- Check `cancel` between all steps and return `LODNARB_V2_ERR_CANCELLED`.
- Report progress honestly: loading is its own stage, not the last step of the work.
- Models are not in the package. They are listed in `modelsNeeded` with an address, size and SHA-256, and arrive in `model_dir`.
- Never write the user's prompt to a log.

## 2. Try it without Android

```bash
python3 apps/mobile/native/engine-modules/tests/worker_e2e_test.py
```

On Linux this builds the worker and the example, loads it, makes pictures, cancels, updates, goes back and lets it crash.
Copy it for your module; the crashes are the part worth keeping.

## 3. Compile it for the phone

NDK 27 or newer, `arm64-v8a`, memory pages of 16 KB (the example's `CMakeLists.txt` sets that):

```bash
E=apps/mobile/native/engine-modules/modules/test-pattern
cmake -G Ninja -S $E -B build-module -DCMAKE_BUILD_TYPE=Release \
  -DCMAKE_TOOLCHAIN_FILE=$ANDROID_NDK_HOME/build/cmake/android.toolchain.cmake \
  -DANDROID_ABI=arm64-v8a -DANDROID_PLATFORM=android-26
cmake --build build-module
```

`llvm-readelf -lW <file>.so` must show `0x4000` or more at the end of every `LOAD` line. `llvm-readelf -d` lists the libraries
it needs: everything that is not part of Android belongs in the package and in `loadOrder`. If C++ is used, link
`c++_static`. Then `llvm-strip --strip-unneeded <file>.so`. Do not commit the `build-module` folder.

## 4. Pack it

Save as `pack.py` next to a folder that holds the library in `lib/` and the `LICENSE`, and fill in the top part:

```python
import hashlib, json, pathlib, sys, zipfile

folder, out = pathlib.Path(sys.argv[1]), sys.argv[2]
manifest = {
    "schemaVersion": 1,
    "id": "example.image.sample",          # never change it later: updates are found by it
    "version": "1.0.0",                    # the same as in the C code
    "kind": "image", "modalities": ["image"], "backends": ["cpu"],
    "abiMajor": 2, "abiMinor": 1, "minHostVersion": "0.4.1",
    "entryLibrary": "lib/libsample.so", "loadOrder": [],
    "licenseSpdx": "MIT", "licenseFile": "LICENSE",
    "minRamBytes": 64 * 1024 * 1024, "requiresExclusiveHtp": False,
    "modelsNeeded": [],
}
files = sorted(p for p in folder.rglob("*") if p.is_file() and p.name != "manifest.json")
manifest["files"] = []
for p in files:
    data = p.read_bytes()
    entry = {"path": p.relative_to(folder).as_posix(), "sha256": hashlib.sha256(data).hexdigest(),
             "sizeBytes": len(data), "isLibrary": p.suffix == ".so"}
    if entry["isLibrary"]:
        entry["ptLoadAlign"] = 16384
    manifest["files"].append(entry)
with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as z:
    def add(name, data):                   # a fixed date: the same input gives the same file
        info = zipfile.ZipInfo(name, (2020, 1, 1, 0, 0, 0))
        info.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(info, data)
    add("manifest.json", json.dumps(manifest, indent=2).encode())
    for p in files:
        add(p.relative_to(folder).as_posix(), p.read_bytes())
data = pathlib.Path(out).read_bytes()
print(len(data), hashlib.sha256(data).hexdigest())
```

`python3 pack.py <folder> sample-1.0.0.lodmod` prints the size and the SHA-256 that the catalog needs. An image module may bring
its own form: a layout file named in `layoutFile`. Without one it gets the normal form.

## 5. Check it

- The app's own check, in a throwaway test in `apps/mobile`: `inspectLodmodPackage(bytes, options)` from
  `lib/engine-modules/package.ts` must give `ok: true`. `lib/engine-modules/__tests__/package.test.ts` shows the options.
- `strings` on the library: no paths of your machine, no names, no keys.
- The licences of everything in the package are in it, not only your own.

## 6. Put it into the catalog

The catalog is the repository `lodlock/lodnarb-modules`; the fields are in [MODULE_CATALOG.md](MODULE_CATALOG.md).

1. Small packages go into `modules/<name>/`, larger ones to that repository's releases. A published file is never
   replaced: a change is a new version.
2. Write or update `modules/<name>/lodnarb.explore.json`.
3. Enter size and SHA-256 of both files in `catalog.json` and raise `revision` by one.
4. `node scripts/check-catalog.mjs catalog.json --prev <the catalog before>` must pass.
5. Open a pull request. The maintainer decides. Until a phone has run it, the channel is `experimental`.

The user then taps *Modules → Check for modules*.

## Missing, in a useful order

1. A workflow that does steps 2 to 5 for one module folder and keeps the `.lodmod` as an artifact.
2. A publisher key and its place outside the repository; the maintainer's decision.
3. Pages for other kinds than images, and a choice between image modules.
