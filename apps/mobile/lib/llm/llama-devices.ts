// llama.rn's first look at the phone's processors compiles every GPU program, which takes seconds.
// `initLlama` does that on the JS thread, before it hands the load to a worker, so the whole app
// stood still (BUGS #152). Asking for the device list does the same work on a worker, once per
// process; `initLlama` then finds it done. Every `initLlama` call must wait for this first.

import { getBackendDevicesInfo } from "llama.rn";

let prepared: Promise<void> | null = null;

/** Never rejects: a fault here shows itself in the load that follows. */
export function prepareLlamaDevices(): Promise<void> {
  prepared ??= (async () => {
    try {
      await getBackendDevicesInfo();
    } catch {
      // The load reports its own failure.
    }
  })();
  return prepared;
}
