package com.postcog.lodnarb

import fi.iki.elonen.NanoHTTPD
import java.security.MessageDigest

/**
 * The loopback endpoint ONE "Continue with ChatGPT" attempt returns to:
 * `http://127.0.0.1:<ephemeral port>/auth/callback`.
 *
 * Its own NanoHTTPD instance, never the MCP server's: different lifecycle, and the MCP server
 * may be bound to the LAN. This one binds 127.0.0.1 only, on port 0 (the OS picks a free one).
 *
 * - Only `GET /auth/callback` is served; anything else is a 404.
 * - A request whose `state` is not this attempt's is answered 400 and IGNORED: the attempt
 *   keeps waiting, so another local app cannot end a legitimate sign-in by guessing the port.
 * - The first request with the right state is the result. It is handed to [onResult] at once
 *   and answered with a fixed page, without waiting for JavaScript (which may be paused while
 *   the browser is in front). Later requests get a 410.
 * - The page echoes nothing from the request. Only the parameters the contract defines are
 *   kept; nothing is logged.
 */
class LodnarbOAuthCallbackServer(
    private val expectedState: String,
    private val onResult: (Map<String, String>) -> Unit,
) : NanoHTTPD(LOOPBACK, 0) {

    companion object {
        const val LOOPBACK = "127.0.0.1"
        const val CALLBACK_PATH = "/auth/callback"
        private const val MAX_VALUE_CHARS = 8192
        val ALLOWED_PARAMS = setOf("code", "state", "client_id", "scope", "error", "error_description")

        private fun page(title: String, body: String): String =
            "<!doctype html><html><head><meta charset=\"utf-8\">" +
                "<meta name=\"viewport\" content=\"width=device-width,initial-scale=1\">" +
                "<title>$title</title><style>body{font-family:sans-serif;margin:2em;line-height:1.5}</style>" +
                "</head><body><h1>$title</h1><p>$body</p></body></html>"

        private val DONE = page("Sign-in received", "You can return to LODNARB.")
        private val FAILED = page("Sign-in did not complete", "Return to LODNARB to see what happened.")
        private val MISMATCH = page("Not this sign-in", "This response does not belong to the sign-in LODNARB is waiting for.")
        private val USED = page("Already handled", "LODNARB already received a response for this sign-in. You can return to LODNARB.")
    }

    @Volatile private var done = false

    private fun respond(status: Response.Status, html: String): Response =
        newFixedLengthResponse(status, "text/html; charset=utf-8", html).apply {
            addHeader("Cache-Control", "no-store")
            addHeader("Referrer-Policy", "no-referrer")
            addHeader("X-Content-Type-Options", "nosniff")
            addHeader("Content-Security-Policy", "default-src 'none'; style-src 'unsafe-inline'")
        }

    override fun serve(session: IHTTPSession): Response {
        if (session.method != Method.GET || session.uri != CALLBACK_PATH) {
            return newFixedLengthResponse(Response.Status.NOT_FOUND, "text/plain", "Not found")
        }
        val raw = session.parameters
        // A repeated parameter is ambiguous; refuse it rather than pick one.
        if (raw.values.any { it.size != 1 }) return respond(Response.Status.BAD_REQUEST, MISMATCH)
        val params = raw.mapValues { it.value[0] }
        if (params.values.any { it.length > MAX_VALUE_CHARS }) return respond(Response.Status.BAD_REQUEST, MISMATCH)
        val state = params["state"]
        if (state == null || !MessageDigest.isEqual(state.toByteArray(Charsets.UTF_8), expectedState.toByteArray(Charsets.UTF_8))) {
            return respond(Response.Status.BAD_REQUEST, MISMATCH)
        }
        synchronized(this) {
            if (done) return respond(Response.Status.GONE, USED)
            done = true
        }
        val kept = params.filterKeys { it in ALLOWED_PARAMS }
        onResult(kept)
        return respond(Response.Status.OK, if (kept.containsKey("error")) FAILED else DONE)
    }
}
