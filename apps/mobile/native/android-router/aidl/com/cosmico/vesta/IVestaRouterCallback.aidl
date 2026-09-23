package com.cosmico.vesta;

/**
 * One result envelope, delivered back to the main process.
 *
 * Every router operation is oneway plus a callback rather than a blocking
 * binder call. A needle_complete on a 121M-parameter model is hundreds of
 * milliseconds to seconds; a synchronous AIDL call would hold a binder thread
 * in the main process for that long and, worse, would make a dead :router
 * process look like a hung UI instead of a reported error.
 *
 * resultJson is always a complete envelope, including for failures — see
 * VestaRouterService.envelope(). Nothing here throws across the boundary.
 */
interface IVestaRouterCallback {
    void onResult(String resultJson);
}
