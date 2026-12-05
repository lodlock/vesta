import {
  classifyFunctionGemma,
  classifyNeedle,
  type DevelopmentArtifactEvidence,
  type PathEvidence,
} from "../artifact-access";

// docs/BUGS.md #99: the owner's first physical test of build 1210. Both artifacts
// were pushed with matching hashes into directories `adb shell mkdir` had created
// (shell:ext_data_rw, drwxrws---), and both engines reported "missing".

const ROOT = "/storage/emulated/0/Android/data/com.postcog.lodnarb/files";
const APP = 10917; // u0_a917
const SHELL = 2000;
const DIR_2770 = 0o2770;

const dir = (path: string, ownerUid: number, ok: boolean): PathEvidence => ({
  path,
  statErrno: 0,
  ownerUid,
  mode: DIR_2770,
  isDirectory: true,
  sizeBytes: null,
  readable: ok,
  searchable: ok,
});
const file = (path: string, sizeBytes: number, readable = true): PathEvidence => ({
  path,
  statErrno: 0,
  ownerUid: SHELL,
  mode: 0o666,
  isDirectory: false,
  sizeBytes,
  readable,
  searchable: false,
});
const absent = (path: string, errno = 2): PathEvidence => ({ path, statErrno: errno });

const NEEDLE_FILE = `${ROOT}/needle/needle3.cact`;
const GEMMA = `${ROOT}/functiongemma/vesta-router-0.1.0-exp.1.litertlm`;

function evidence(over: Partial<DevelopmentArtifactEvidence> = {}): DevelopmentArtifactEvidence {
  return {
    appUid: APP,
    createdNow: [],
    externalFilesDir: dir(ROOT, APP, true),
    needle: { directory: dir(`${ROOT}/needle`, APP, true), file: file(NEEDLE_FILE, 35_335_380) },
    functiongemma: {
      directory: dir(`${ROOT}/functiongemma`, APP, true),
      candidates: [file(GEMMA, 285_577_392)],
    },
    ...over,
  };
}

describe("development artifact access", () => {
  it("app-owned directories with readable files are present", () => {
    const e = evidence();
    expect(classifyNeedle(e)).toMatchObject({ state: "present", path: NEEDLE_FILE, sizeBytes: 35_335_380 });
    expect(classifyFunctionGemma(e)).toMatchObject({ state: "present", path: GEMMA, sizeBytes: 285_577_392 });
  });

  it("the 1210 device state is inaccessible, not missing", () => {
    // The shell-owned directory hides the file: stat of the file itself fails with
    // EACCES and listing returns null.
    const e = evidence({
      needle: { directory: dir(`${ROOT}/needle`, SHELL, false), file: absent(NEEDLE_FILE, 13) },
      functiongemma: { directory: dir(`${ROOT}/functiongemma`, SHELL, false), candidates: null },
    });
    const n = classifyNeedle(e);
    const g = classifyFunctionGemma(e);
    expect(n.state).toBe("inaccessible");
    expect(g.state).toBe("inaccessible");
    expect(n.detail).toContain("uid 2000, not this app (uid 10917)");
    expect(n.detail).toContain("mode 2770");
    expect(g.detail).toContain("adb shell mkdir");
  });

  it("a missing file in an app-owned directory is missing", () => {
    const e = evidence({
      needle: { directory: dir(`${ROOT}/needle`, APP, true), file: absent(NEEDLE_FILE) },
      functiongemma: { directory: dir(`${ROOT}/functiongemma`, APP, true), candidates: [] },
    });
    expect(classifyNeedle(e).state).toBe("missing");
    expect(classifyFunctionGemma(e).state).toBe("missing");
  });

  it("a missing directory is missing", () => {
    const e = evidence({
      needle: { directory: absent(`${ROOT}/needle`), file: absent(NEEDLE_FILE) },
      functiongemma: { directory: absent(`${ROOT}/functiongemma`), candidates: null },
    });
    expect(classifyNeedle(e).state).toBe("missing");
    expect(classifyFunctionGemma(e).state).toBe("missing");
  });

  it("an unreadable file in an accessible directory is inaccessible", () => {
    const e = evidence({
      needle: { directory: dir(`${ROOT}/needle`, APP, true), file: file(NEEDLE_FILE, 1, false) },
      functiongemma: {
        directory: dir(`${ROOT}/functiongemma`, APP, true),
        candidates: [file(GEMMA, 1, false)],
      },
    });
    expect(classifyNeedle(e).state).toBe("inaccessible");
    expect(classifyFunctionGemma(e).state).toBe("inaccessible");
  });

  it("two FunctionGemma artifacts are ambiguous, never resolved by order", () => {
    const e = evidence({
      functiongemma: {
        directory: dir(`${ROOT}/functiongemma`, APP, true),
        candidates: [file(`${ROOT}/functiongemma/a.litertlm`, 1), file(GEMMA, 2)],
      },
    });
    expect(classifyFunctionGemma(e)).toMatchObject({ state: "ambiguous", path: null });
  });

  it("no evidence (an older native build) is unknown, not missing", () => {
    expect(classifyNeedle(undefined).state).toBe("unknown");
    expect(classifyFunctionGemma(null).state).toBe("unknown");
    expect(classifyNeedle({ appUid: APP, createdNow: [], externalFilesDir: null }).state).toBe("unknown");
  });

  it("a directory where the file should be is not present", () => {
    const e = evidence({
      needle: {
        directory: dir(`${ROOT}/needle`, APP, true),
        file: { ...dir(NEEDLE_FILE, APP, true) },
      },
    });
    expect(classifyNeedle(e).state).toBe("inaccessible");
  });
});
