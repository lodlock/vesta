// The moment the first screen is drawn and the app can react. The model load at a start waits for
// it, so that nothing heavy runs before the first tap can be answered (BUGS #152).

import { __stopStartupWatchForTests, markStartup, watchStartup } from "../dev/startup-trace";

/** The load never waits longer than this, for example when Android draws no frames for us. */
export const FIRST_SCREEN_WAIT_MS = 4_000;

let release: () => void = () => {};
let reached = new Promise<void>((resolve) => { release = resolve; });
let limit: ReturnType<typeof setTimeout> | null = null;

/** Resolves once the first screen reacts; at once ever after. */
export function afterFirstScreen(): Promise<void> {
  limit ??= setTimeout(release, FIRST_SCREEN_WAIT_MS);
  return reached;
}

/**
 * The navigator has mounted its first screen. Two frames later it has been drawn; the timer after
 * them runs only once the JS thread is free again, which is when a tap would be answered.
 */
export function firstScreenMounted(): void {
  watchStartup();
  requestAnimationFrame(() => requestAnimationFrame(() => {
    markStartup("firstScreen");
    setTimeout(() => {
      markStartup("responsive");
      release();
    }, 0);
  }));
}

export function __resetFirstScreenForTests(): void {
  __stopStartupWatchForTests();
  if (limit) clearTimeout(limit);
  limit = null;
  reached = new Promise<void>((resolve) => { release = resolve; });
}
