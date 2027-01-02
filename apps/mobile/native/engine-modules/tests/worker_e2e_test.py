#!/usr/bin/env python3
"""End-to-end verification of H1 (worker), H3 (.lodmod), and H9 (test-pattern v1/v2).

Compiles `lodnarb_module_worker` and both versions of `lodnarb_test_pattern` on Linux/POSIX,
packages v1 and v2 into real `.lodmod` zip files, and proves:
  1. v1 installs read-only, loads via dlopen, checks ABI v2.1, renders pattern v1 (raw bytes).
  2. Cooperative cancel stops a slow generation cleanly (status == 6, CANCELLED).
  3. memory_info returns live memory stats.
  4. v2 replaces v1 atomically, previous v1 stays on disk, v2 renders a DIFFERENT pattern.
  5. Going back switches back to v1 and renders exact v1 bytes again.
  6. Worker SIGSEGV, abort(), and hang do not crash the host; host cleans up and loads again.
"""

import hashlib
import json
import os
import shutil
import stat
import struct
import subprocess
import tempfile
import threading
import time
import zipfile

ROOT = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
INC = os.path.join(ROOT, "include")
WORKER_SRC = os.path.join(ROOT, "worker", "lodnarb_module_worker.c")
WORKER_INC = os.path.join(ROOT, "worker")
PATTERN_SRC = os.path.join(ROOT, "modules", "test-pattern", "lodnarb_test_pattern.c")

MAGIC = b"LMIP"
MSG_LOAD = 0x0001
MSG_GENERATE = 0x0002
MSG_CANCEL = 0x0003
MSG_MEMORY_INFO = 0x0004
MSG_UNLOAD = 0x0005
MSG_SHUTDOWN = 0x0006

MSG_LOADED = 0x0081
MSG_PROGRESS = 0x0082
MSG_RESULT_HEADER = 0x0083
MSG_RESULT_BLOB = 0x0084
MSG_MEMORY_INFO_RESP = 0x0085
MSG_UNLOADED = 0x0086
MSG_LOG = 0x0087
MSG_ERROR = 0x0088


def send_frame(pipe, msg_type, payload):
    hdr = struct.pack("<4sHHI", MAGIC, msg_type, 0, len(payload))
    pipe.write(hdr + payload)
    pipe.flush()


def send_json(pipe, msg_type, obj):
    send_frame(pipe, msg_type, json.dumps(obj).encode("utf-8"))


def read_exact(pipe, n):
    buf = bytearray()
    while len(buf) < n:
        chunk = pipe.read(n - len(buf))
        if not chunk:
            return None
        buf.extend(chunk)
    return bytes(buf)


def read_frame(pipe):
    hdr = read_exact(pipe, 12)
    if hdr is None:
        return None
    magic, mtype, flags, length = struct.unpack("<4sHHI", hdr)
    assert magic == MAGIC, f"Bad magic: {magic!r}"
    payload = read_exact(pipe, length) if length > 0 else b""
    assert payload is not None, "Truncated frame"
    return mtype, payload


def sha256_bytes(b):
    return hashlib.sha256(b).hexdigest()


def build_lodmod(so_path, version, out_zip):
    with open(so_path, "rb") as f:
        so_bytes = f.read()
    lic_bytes = b"MIT License\n"
    manifest = {
        "schemaVersion": 1,
        "id": "lodnarb.test.pattern",
        "version": version,
        "kind": "image",
        "abiMajor": 2,
        "abiMinor": 1,
        "minHostVersion": "0.3.0",
        "entryLibrary": "lib/liblodnarb_test_pattern.so",
        "loadOrder": [],
        "modalities": ["image"],
        "backends": ["cpu"],
        "licenseSpdx": "MIT",
        "licenseFile": "LICENSE",
        "minRamBytes": 16 * 1024 * 1024,
        "requiresExclusiveHtp": False,
        "files": [
            {
                "path": "lib/liblodnarb_test_pattern.so",
                "sha256": sha256_bytes(so_bytes),
                "sizeBytes": len(so_bytes),
                "isLibrary": True,
                "ptLoadAlign": 16384,
            },
            {
                "path": "LICENSE",
                "sha256": sha256_bytes(lic_bytes),
                "sizeBytes": len(lic_bytes),
                "isLibrary": False,
            },
        ],
    }
    with zipfile.ZipFile(out_zip, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        zf.writestr("manifest.json", json.dumps(manifest, indent=2))
        zf.writestr("lib/liblodnarb_test_pattern.so", so_bytes)
        zf.writestr("LICENSE", lic_bytes)


def install_lodmod(zip_path, modules_root):
    with zipfile.ZipFile(zip_path, "r") as zf:
        manifest = json.loads(zf.read("manifest.json").decode("utf-8"))
        mod_dir = os.path.join(modules_root, manifest["id"], "versions", manifest["version"])
        if os.path.exists(mod_dir):
            for dp, _, fns in os.walk(mod_dir):
                for fn in fns:
                    os.chmod(os.path.join(dp, fn), stat.S_IWRITE | stat.S_IREAD)
            shutil.rmtree(mod_dir)
        os.makedirs(mod_dir, exist_ok=True)
        for info in zf.infolist():
            assert not info.filename.startswith("/") and ".." not in info.filename
            data = zf.read(info.filename)
            dest = os.path.join(mod_dir, info.filename)
            os.makedirs(os.path.dirname(dest), exist_ok=True)
            with open(dest, "wb") as out:
                out.write(data)
            os.chmod(dest, 0o444)
        for fe in manifest["files"]:
            actual = sha256_bytes(open(os.path.join(mod_dir, fe["path"]), "rb").read())
            assert actual == fe["sha256"], f"Hash mismatch for {fe['path']}"
    return mod_dir, manifest


def run_worker_session(worker_bin, mod_dir, entry_lib):
    return subprocess.Popen(
        [worker_bin, "--parent-pid", str(os.getpid())],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
    )


def load_module(proc, mod_dir, entry_lib):
    send_json(proc.stdin, MSG_LOAD, {
        "moduleDir": mod_dir,
        "entryLibrary": entry_lib,
        "loadOrder": [],
        "expectedAbiMajor": 2,
    })
    while True:
        frame = read_frame(proc.stdout)
        assert frame is not None, "Worker died during load"
        mtype, payload = frame
        if mtype == MSG_LOADED:
            obj = json.loads(payload.decode("utf-8"))
            assert obj["ok"] is True
            return obj
        if mtype == MSG_ERROR:
            raise RuntimeError(payload.decode("utf-8"))


def generate_image(proc, job_id, req, cancel_after_steps=None):
    send_json(proc.stdin, MSG_GENERATE, {
        "jobId": job_id,
        "requestJson": json.dumps(req),
    })
    progress = []
    hdr = None
    blob = bytearray()
    cancelled = False
    while True:
        frame = read_frame(proc.stdout)
        if frame is None:
            return None, progress, b""
        mtype, payload = frame
        if mtype == MSG_PROGRESS:
            ev = json.loads(payload.decode("utf-8"))
            progress.append(ev)
            if cancel_after_steps is not None and not cancelled and ev["step"] >= cancel_after_steps:
                cancelled = True
                send_json(proc.stdin, MSG_CANCEL, {"jobId": job_id})
        elif mtype == MSG_RESULT_HEADER:
            hdr = json.loads(payload.decode("utf-8"))
            if hdr["blobBytes"] == 0:
                return hdr, progress, b""
        elif mtype == MSG_RESULT_BLOB:
            blob.extend(payload)
            if hdr and len(blob) >= hdr["blobBytes"]:
                return hdr, progress, bytes(blob)


def cleanup_ro_dir(path):
    if not os.path.exists(path):
        return
    for dp, _, fns in os.walk(path):
        for fn in fns:
            try:
                os.chmod(os.path.join(dp, fn), stat.S_IWRITE | stat.S_IREAD)
            except OSError:
                pass
    shutil.rmtree(path, ignore_errors=True)


def main():
    tmp = tempfile.mkdtemp(prefix="lodnarb_h1h3h9_")
    try:
        worker_bin = os.path.join(tmp, "lodnarb_module_worker")
        so_v1 = os.path.join(tmp, "libtest_v1.so")
        so_v2 = os.path.join(tmp, "libtest_v2.so")
        pkg_v1 = os.path.join(tmp, "test-pattern-1.0.0.lodmod")
        pkg_v2 = os.path.join(tmp, "test-pattern-2.0.0.lodmod")
        modules_root = os.path.join(tmp, "modules")

        subprocess.check_call([
            "gcc", "-std=c99", "-O2", "-Wall", "-Wextra", "-Werror",
            f"-I{INC}", f"-I{WORKER_INC}", WORKER_SRC, "-ldl", "-lpthread", "-o", worker_bin
        ])
        subprocess.check_call([
            "gcc", "-std=c99", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
            "-fvisibility=hidden", "-DPATTERN_VERSION=1", f"-I{INC}", PATTERN_SRC, "-o", so_v1
        ])
        subprocess.check_call([
            "gcc", "-std=c99", "-O2", "-Wall", "-Wextra", "-Werror", "-fPIC", "-shared",
            "-fvisibility=hidden", "-DPATTERN_VERSION=2", f"-I{INC}", PATTERN_SRC, "-o", so_v2
        ])

        build_lodmod(so_v1, "1.0.0", pkg_v1)
        build_lodmod(so_v2, "2.0.0", pkg_v2)

        # 1. Install v1, load, run, verify LRGB header & progress
        dir_v1, m1 = install_lodmod(pkg_v1, modules_root)
        p = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        info1 = load_module(p, dir_v1, m1["entryLibrary"])
        assert info1["id"] == "lodnarb.test.pattern" and info1["version"] == "1.0.0"

        hdr1, prog1, blob1 = generate_image(p, 1, {"width": 64, "height": 64, "steps": 4, "seed": 42, "step_delay_ms": 5})
        assert hdr1["status"] == 0, hdr1
        assert len(prog1) == 4
        assert blob1[:4] == b"LRGB"
        assert len(blob1) == 16 + 64 * 64 * 3
        sha_v1 = sha256_bytes(blob1)

        # 2. memory_info
        send_json(p.stdin, MSG_MEMORY_INFO, {})
        mt, mp = read_frame(p.stdout)
        while mt == MSG_LOG:
            mt, mp = read_frame(p.stdout)
        assert mt == MSG_MEMORY_INFO_RESP
        mem = json.loads(mp.decode("utf-8"))
        assert mem["rssBytes"] > 0 and mem["availableBytes"] > 0

        # 3. Cancel slow job
        hdr_c, prog_c, blob_c = generate_image(
            p, 2, {"width": 64, "height": 64, "steps": 20, "seed": 42, "step_delay_ms": 30},
            cancel_after_steps=2,
        )
        assert hdr_c["status"] == 6, f"Expected CANCELLED (6), got {hdr_c}"
        assert len(prog_c) < 20 and len(blob_c) == 0

        send_json(p.stdin, MSG_UNLOAD, {})
        mt, _ = read_frame(p.stdout)
        while mt == MSG_LOG:
            mt, _ = read_frame(p.stdout)
        assert mt == MSG_UNLOADED
        send_json(p.stdin, MSG_SHUTDOWN, {})
        assert p.wait(timeout=5) == 0

        # 4. Install v2 alongside v1 (v1 stays for rollback), verify v2 draws different pattern
        dir_v2, m2 = install_lodmod(pkg_v2, modules_root)
        p = run_worker_session(worker_bin, dir_v2, m2["entryLibrary"])
        info2 = load_module(p, dir_v2, m2["entryLibrary"])
        assert info2["version"] == "2.0.0"
        hdr2, _, blob2 = generate_image(p, 3, {"width": 64, "height": 64, "steps": 4, "seed": 42, "step_delay_ms": 5})
        assert hdr2["status"] == 0
        sha_v2 = sha256_bytes(blob2)
        assert sha_v1 != sha_v2, "v1 and v2 must draw distinct patterns"
        send_json(p.stdin, MSG_SHUTDOWN, {})
        assert p.wait(timeout=5) == 0

        # 5. Roll back to v1 and confirm exact original bytes
        assert os.path.isdir(dir_v1)
        p = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        info_rb = load_module(p, dir_v1, m1["entryLibrary"])
        assert info_rb["version"] == "1.0.0"
        hdr_rb, _, blob_rb = generate_image(p, 4, {"width": 64, "height": 64, "steps": 4, "seed": 42, "step_delay_ms": 5})
        assert hdr_rb["status"] == 0
        assert sha256_bytes(blob_rb) == sha_v1, "Rollback to v1 must reproduce exact v1 pattern"
        send_json(p.stdin, MSG_SHUTDOWN, {})
        assert p.wait(timeout=5) == 0

        # 6. Crash isolation: SIGSEGV and abort() in worker do not harm host
        for mode in ("segfault", "abort"):
            p = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
            load_module(p, dir_v1, m1["entryLibrary"])
            hdr_crash, _, _ = generate_image(p, 5, {"crash_mode": mode})
            assert hdr_crash is None, f"Expected IPC EOF on {mode}"
            rc = p.wait(timeout=5)
            assert rc != 0, f"Expected non-zero exit code on {mode}, got {rc}"

        # 7. Hang kill: host terminates hung worker cleanly
        p = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        load_module(p, dir_v1, m1["entryLibrary"])
        send_json(p.stdin, MSG_GENERATE, {"jobId": 6, "requestJson": json.dumps({"crash_mode": "hang"})})
        time.sleep(0.15)
        p.kill()
        assert p.wait(timeout=5) != 0

        # 8. Host can immediately start a fresh worker and run v1 again after crashes
        p = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        load_module(p, dir_v1, m1["entryLibrary"])
        hdr_after, _, blob_after = generate_image(p, 7, {"width": 64, "height": 64, "steps": 4, "seed": 42, "step_delay_ms": 1})
        assert hdr_after["status"] == 0 and sha256_bytes(blob_after) == sha_v1

        # 9. R5: stdout printf() noise inside a module must go to stderr, never corrupting LMIP frames
        hdr_noisy, _, blob_noisy = generate_image(
            p, 8, {"width": 64, "height": 64, "steps": 4, "seed": 42, "step_delay_ms": 1, "print_noise": True}
        )
        assert hdr_noisy["status"] == 0 and sha256_bytes(blob_noisy) == sha_v1
        send_json(p.stdin, MSG_SHUTDOWN, {})
        assert p.wait(timeout=5) == 0
        stderr_out = p.stderr.read().decode("utf-8", errors="replace")
        assert "MODULE_STDOUT_NOISE" in stderr_out, f"Expected stdout noise redirected to stderr, got: {stderr_out!r}"

        # 10. V3: unexpected EOF while a job is hung must exit promptly via _exit(3), not wait forever
        p_eof = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        load_module(p_eof, dir_v1, m1["entryLibrary"])
        send_json(p_eof.stdin, MSG_GENERATE, {"jobId": 9, "requestJson": json.dumps({"crash_mode": "hang"})})
        time.sleep(0.1)
        t0 = time.monotonic()
        p_eof.stdin.close()
        rc_eof = p_eof.wait(timeout=2)
        elapsed_eof = time.monotonic() - t0
        assert rc_eof != 0 and elapsed_eof < 1.5, f"V3: expected fast exit on unexpected EOF, got rc={rc_eof} after {elapsed_eof:.2f}s"

        # 11. X2: orderly SHUTDOWN uses _exit(0) so atexit() handlers left by unloaded modules cannot crash
        p_exit = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        load_module(p_exit, dir_v1, m1["entryLibrary"])
        hdr_ax, _, _ = generate_image(
            p_exit, 10, {"width": 64, "height": 64, "steps": 1, "seed": 42, "step_delay_ms": 0, "register_atexit_crash": True}
        )
        assert hdr_ax["status"] == 0
        send_json(p_exit.stdin, MSG_SHUTDOWN, {})
        rc_exit = p_exit.wait(timeout=5)
        assert rc_exit == 0, f"X2: expected clean exit 0 despite module atexit handler, got {rc_exit}"

        # 12. M3: out-of-bounds blob offset/length from module returns an error, never a result
        p_oob = run_worker_session(worker_bin, dir_v1, m1["entryLibrary"])
        load_module(p_oob, dir_v1, m1["entryLibrary"])
        hdr_oob, _, _ = generate_image(
            p_oob, 11, {"width": 64, "height": 64, "steps": 1, "seed": 42, "step_delay_ms": 0, "trigger_oob_blob": True}
        )
        assert hdr_oob["status"] != 0 and hdr_oob["blobBytes"] == 0, f"M3: expected error and 0 bytes, got {hdr_oob}"
        send_json(p_oob.stdin, MSG_SHUTDOWN, {})
        p_oob.wait(timeout=5)

        print("WORKER_E2E_PASS", json.dumps({"v1_sha256": sha_v1[:16], "v2_sha256": sha_v2[:16]}))
    finally:
        cleanup_ro_dir(tmp)


if __name__ == "__main__":
    main()
