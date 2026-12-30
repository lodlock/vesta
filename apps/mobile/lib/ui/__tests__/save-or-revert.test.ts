import { Alert } from "react-native";
import { saveOrRevert } from "../save-or-revert";

describe("saveOrRevert", () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it("applies next value and resolves true on success", async () => {
    const applied: string[] = [];
    const onSuccess = jest.fn();
    const onError = jest.fn();

    const ok = await saveOrRevert({
      previous: "old",
      next: "new",
      apply: (v) => applied.push(v),
      persist: async () => {},
      onSuccess,
      onError,
    });

    expect(ok).toBe(true);
    expect(applied).toEqual(["new"]);
    expect(onSuccess).toHaveBeenCalledTimes(1);
    expect(onError).not.toHaveBeenCalled();
  });

  it("reverts to previous value and alerts when persist fails without onError", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const applied: string[] = [];

    const ok = await saveOrRevert({
      previous: "old",
      next: "new",
      apply: (v) => applied.push(v),
      persist: async () => {
        throw new Error("disk full");
      },
    });

    expect(ok).toBe(false);
    expect(applied).toEqual(["new", "old"]);
    expect(alert).toHaveBeenCalledWith(
      "Could not save setting",
      "The previous value was restored. disk full",
    );
  });

  it("reverts and delegates error handling when onError is provided", async () => {
    const alert = jest.spyOn(Alert, "alert").mockImplementation(() => {});
    const onError = jest.fn();
    const applied: boolean[] = [];

    const ok = await saveOrRevert({
      previous: false,
      next: true,
      apply: (v) => applied.push(v),
      persist: async () => {
        throw new Error("boom");
      },
      onError,
    });

    expect(ok).toBe(false);
    expect(applied).toEqual([true, false]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(alert).not.toHaveBeenCalled();
  });
});
