package com.postcog.lodnarb

/**
 * The shared diagnostic redaction rule on the Kotlin side of the always-built native layer.
 *
 * Same patterns and replacements as `lib/diagnostics/secret-redaction.ts` (parity is asserted
 * by `secret-redaction.test.ts` against this file). The first two are byte-identical to
 * `LodnarbNpuModule.redactSecrets`; the last three cover OAuth material: authorization-flow
 * parameters, credential fields in a JSON body, and a bare JWT.
 */
object LodnarbSecretRedaction {
    private val SECRET_QUERY_PARAM =
        Regex(
            """([?&][A-Za-z0-9_-]*""" +
                """(?:token|signature|credential|secret|password|accesskey|apikey)""" +
                """[A-Za-z0-9_-]*)=[^&\s"']+""",
            RegexOption.IGNORE_CASE,
        )

    private val AUTH_SCHEME_TOKEN =
        Regex("""\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}""", RegexOption.IGNORE_CASE)

    private val OAUTH_FLOW_PARAM =
        Regex("""((?:^|[?&#\s])(?:code|code_verifier|state|nonce|login_hint))=[^&\s"'#]+""", RegexOption.IGNORE_CASE)

    private val JSON_CREDENTIAL_FIELD =
        Regex(""""((?:access|refresh|id)_token|code|code_verifier)"\s*:\s*"[^"]*"""", RegexOption.IGNORE_CASE)

    private val BARE_JWT =
        Regex("""\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]*""")

    fun redactSecrets(text: String): String =
        text
            .replace(SECRET_QUERY_PARAM, "\$1=REDACTED")
            .replace(AUTH_SCHEME_TOKEN, "\$1 REDACTED")
            .replace(OAUTH_FLOW_PARAM, "\$1=REDACTED")
            .replace(JSON_CREDENTIAL_FIELD, "\"\$1\":\"REDACTED\"")
            .replace(BARE_JWT, "REDACTED_JWT")
}
