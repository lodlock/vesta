package com.postcog.lodnarb

import android.app.Activity
import android.app.KeyguardManager
import android.content.ActivityNotFoundException
import android.content.Context
import android.content.Intent
import android.net.Uri

/**
 * Explicit frontier provider handoff ("Ask ChatGPT …"): the native half.
 *
 * Everything provider-specific was decided in TypeScript from the effective catalog
 * (lib/frontier-handoff). This file only refuses anything outside a closed shape and launches
 * it:
 *
 *   kind        send | process_text | view   → ACTION_SEND / ACTION_PROCESS_TEXT / ACTION_VIEW.
 *               A wire name, never an action string: no other action is expressible.
 *   packageName REQUIRED, and set with setPackage(). There is no unpinned path and no
 *               chooser, so a missing target is an error, never a broad intent.
 *   mimeType    "text/plain" for send/process_text, absent for view
 *   text        EXTRA_TEXT (send) or EXTRA_PROCESS_TEXT (process_text); absent for view
 *   uri         view only: https, with a host and no user info
 *
 * Package visibility: no <queries> and no QUERY_ALL_PACKAGES. An explicit-package
 * startActivity() does not need the target to be visible. A null resolveActivity() can
 * therefore mean "not visible to us" as easily as "not installed", so the preflight is
 * reported as "unknown" and never blocks a launch. The launch itself is what reports
 * ActivityNotFoundException.
 *
 * Launch policy: only from LODNARB's own RESUMED activity, and never while the keyguard is
 * showing. A background launch is never forced, and nothing relies on Android queueing an
 * intent behind the lock screen. "started" means Android accepted the start. It says nothing
 * about the provider receiving, submitting or answering anything.
 */
object LodnarbProviderHandoff {

    enum class Kind(val wire: String, val action: String) {
        SEND("send", Intent.ACTION_SEND),
        PROCESS_TEXT("process_text", Intent.ACTION_PROCESS_TEXT),
        VIEW("view", Intent.ACTION_VIEW);

        companion object {
            fun fromWire(value: String?): Kind? = values().firstOrNull { it.wire == value }
        }
    }

    /** The only keys a request may carry. Anything else is refused, not ignored. */
    val REQUEST_KEYS = setOf("kind", "packageName", "mimeType", "text", "uri")

    private val PACKAGE = Regex("^[a-zA-Z][a-zA-Z0-9_]*(\\.[a-zA-Z][a-zA-Z0-9_]*)+$")

    sealed class Built {
        data class Ok(val intent: Intent) : Built()
        data class Invalid(val reason: String) : Built()
    }

    fun build(kind: String?, packageName: String?, mimeType: String?, text: String?, uri: String?): Built {
        val k = Kind.fromWire(kind) ?: return Built.Invalid("unsupported handoff kind")
        if (packageName == null || packageName.length > 200 || !PACKAGE.matches(packageName)) {
            return Built.Invalid("missing or malformed package")
        }
        val intent = Intent(k.action)
            .setPackage(packageName)
            // The provider opens in its own task, not stacked inside LODNARB's.
            .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        when (k) {
            Kind.SEND, Kind.PROCESS_TEXT -> {
                if (mimeType != "text/plain") return Built.Invalid("text handoff requires text/plain")
                if (text.isNullOrBlank()) return Built.Invalid("text handoff requires text")
                if (uri != null) return Built.Invalid("text handoff carries no uri")
                intent.type = "text/plain"
                intent.putExtra(if (k == Kind.SEND) Intent.EXTRA_TEXT else Intent.EXTRA_PROCESS_TEXT, text)
            }
            Kind.VIEW -> {
                if (mimeType != null || text != null) return Built.Invalid("view handoff carries no type or text")
                val parsed = uri?.let { Uri.parse(it) } ?: return Built.Invalid("view handoff requires a uri")
                if (parsed.scheme != "https" || parsed.host.isNullOrEmpty() || parsed.userInfo != null) {
                    return Built.Invalid("view uri must be https with a host")
                }
                intent.data = parsed
            }
        }
        return Built.Ok(intent)
    }

    /** Whether the keyguard is SHOWING. Deliberately not isDeviceLocked(): see header. */
    fun keyguardLocked(context: Context): Boolean? =
        (context.getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked

    data class Outcome(
        val status: String,
        val preflight: String? = null,
        val errorClass: String? = null,
        val message: String? = null,
    )

    /**
     * Launches a built intent from `activity`, which the caller has established is LODNARB's
     * resumed activity. Every failure is translated, never thrown.
     */
    fun launch(activity: Activity, intent: Intent): Outcome {
        val preflight = try {
            if (intent.resolveActivity(activity.packageManager) != null) "resolvable" else "unknown"
        } catch (e: Exception) {
            "unknown"
        }
        return try {
            activity.startActivity(intent)
            Outcome("started", preflight)
        } catch (e: ActivityNotFoundException) {
            Outcome("activity_not_found", preflight, e.javaClass.name, e.message)
        } catch (e: SecurityException) {
            Outcome("security_exception", preflight, e.javaClass.name, e.message)
        } catch (e: Exception) {
            Outcome("launch_failed", preflight, e.javaClass.name, e.message)
        }
    }
}
