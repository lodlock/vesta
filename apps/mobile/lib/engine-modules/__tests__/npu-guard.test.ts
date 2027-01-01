import {
  acquireNpuOwner,
  canStartImage,
  canStartMusic,
  getNpuOwner,
  isMusicStateBusy,
  onNpuOwnerChange,
  releaseNpuOwner,
  resetNpuGuardForTests,
} from "../npu-guard";

describe("R8 shared NPU guard (images and music exclude each other)", () => {
  beforeEach(() => resetNpuGuardForTests());

  it("prevents a song from starting while an image owns the NPU, and vice versa", () => {
    expect(getNpuOwner()).toBeNull();
    expect(canStartImage().allowed).toBe(true);
    expect(canStartMusic().allowed).toBe(true);

    const claim = acquireNpuOwner("image", "img-1");
    expect(claim.ok).toBe(true);
    expect(canStartMusic().allowed).toBe(false);
    expect(canStartImage().allowed).toBe(false);

    releaseNpuOwner("image", "img-1");
    expect(getNpuOwner()).toBeNull();
    expect(canStartMusic().allowed).toBe(true);

    const musicClaim = acquireNpuOwner("music", "song-1");
    expect(musicClaim.ok).toBe(true);
    expect(canStartImage().allowed).toBe(false);
    releaseNpuOwner("music", "song-1");
    expect(canStartImage().allowed).toBe(true);
  });

  it("treats a running or cancelling song as busy, and a queue that is about to start", () => {
    const queue = { items: [1], held: false, cool: true };
    for (const status of ["running", "cancelling"]) expect(isMusicStateBusy({ status })).toBe(true);
    for (const status of ["idle", "completed", "paused", "failed", null]) expect(isMusicStateBusy({ status })).toBe(false);
    expect(isMusicStateBusy({ status: "idle", queue })).toBe(true);
    expect(isMusicStateBusy({ status: "idle", queue: { ...queue, items: [] } })).toBe(false);
    expect(isMusicStateBusy({ status: "idle", queue: { ...queue, held: true } })).toBe(false);
    expect(isMusicStateBusy({ status: "idle", queue: { ...queue, cool: false } })).toBe(false);
  });

  it("gives back only one's own claim, and tells of each change", () => {
    const seen: (string | null)[] = [];
    const stop = onNpuOwnerChange((owner) => { seen.push(owner?.jobId ?? null); });
    acquireNpuOwner("music", "a");
    acquireNpuOwner("music", "b");
    releaseNpuOwner("music", "b");
    releaseNpuOwner("image", "a");
    expect(getNpuOwner()?.jobId).toBe("a");
    releaseNpuOwner("music", "a");
    stop();
    acquireNpuOwner("image", "c");
    expect(seen).toEqual(["a", null]);
  });
});
