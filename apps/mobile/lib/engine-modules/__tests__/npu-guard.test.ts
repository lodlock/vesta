import {
  acquireNpuOwner,
  canStartImage,
  canStartMusic,
  getNpuOwner,
  isMusicStateBusy,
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

  it("treats running, cancelling, queued, saving, and paused songs as busy", () => {
    expect(isMusicStateBusy({ status: "idle", queueLength: 0 })).toBe(false);
    expect(isMusicStateBusy({ status: "running", queueLength: 0 })).toBe(true);
    expect(isMusicStateBusy({ status: "cancelling", queueLength: 0 })).toBe(true);
    expect(isMusicStateBusy({ status: "paused", queueLength: 0 })).toBe(true);
    expect(isMusicStateBusy({ status: "saving", queueLength: 0 })).toBe(true);
    expect(isMusicStateBusy({ status: "idle", queueLength: 2 })).toBe(true);
    expect(isMusicStateBusy({ status: "completed", queueLength: 0 })).toBe(false);
  });
});
