package com.postcog.lodnarb

import android.Manifest
import android.app.Activity
import android.app.KeyguardManager
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.speech.RecognizerIntent
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import org.json.JSONObject
import java.util.Locale

/**
 * Transparent activity that runs one round of speech input. It is the entry
 * point for BOTH ways LODNARB is spoken to:
 *
 *  - the widget's mic button (no action set), which pre-fills the chat input
 *    over a `lodnarb://chat?voice_text=...` deep link, and
 *  - the system assistant button/gesture (ACTION_ASSIST / ACTION_VOICE_COMMAND),
 *    which hands the transcript to the scheduling fast path to be ACTED ON.
 *
 * The two differ only in what happens to the transcript, and they must: the
 * deep link is a BROWSABLE URI that any app or web page can fire, so it only
 * ever pre-fills. The assistant path executes, so its transcript travels
 * through LodnarbAssistBridge — an in-process static nothing outside this app can
 * write — rather than through an Intent extra.
 *
 * Deliberately the SYSTEM recognizer (RecognizerIntent.ACTION_RECOGNIZE_SPEECH),
 * not a bundled engine: whatever the user has set as their recognizer handles
 * the audio, so an offline one such as FUTO Voice Input works unchanged and
 * LODNARB never ships its own STT. Do not replace this with Whisper or route it
 * through a service — offline-first is the point, and the system recognizer is
 * already warm when the user taps. There is no hotword and no background
 * capture anywhere in this path: the microphone opens only inside the
 * recognizer the user explicitly invoked.
 *
 * LOCK SCREEN. The system delivers ACTION_ASSIST while the keyguard is showing,
 * and the recognizer can display over it, but MainActivity cannot and must not:
 * it is the whole app, chats and settings included. So for an ASSISTANT
 * invocation this activity is allowed over the keyguard, and after recognition:
 *
 *   keyguard not showing → hand the transcript over, as always;
 *   keyguard showing     → the LOCK-SCREEN SURFACE: a small panel of this
 *                          activity's own, and nothing else of LODNARB. The
 *                          transcript goes to LODNARB's ordinary pipeline as a
 *                          headless JS turn (LodnarbLockAssist), which applies
 *                          the lock policy at dispatch and sends back what the
 *                          panel may show:
 *                            result / withheld / confirm / deferred — shown here;
 *                            require_unlock → the user's own unlock, then the
 *                              transcript goes to the app as an unlocked
 *                              invocation; a cancelled unlock runs nothing.
 *
 * The panel shows only the recognized utterance, a short status or result and
 * its buttons. It has no navigation: the app is opened only from a callback of
 * a SUCCESSFUL keyguard dismissal.
 *
 * OPEN CHAT. When JS marks an outcome `continuable`, the panel offers Open chat:
 * the user's own unlock first (cancelled → the panel stays, nothing is written),
 * then JS writes the turn AS IT ALREADY RAN into a new conversation (no model
 * call, no second dispatch; a pending provider request moves with it) and
 * answers `opened`; only then is the app brought up, and it shows that
 * conversation. The conversation id stays in JS — nothing in the Intent. If JS does not acknowledge the turn in time
 * (no runtime, an older bundle), the panel falls back to require_unlock — the
 * stricter behaviour — rather than waiting forever.
 *
 * No turnScreenOn: the assist gesture has already woken the screen, and this
 * activity must never be what wakes it.
 */
class LodnarbVoiceActivity : Activity() {

    companion object {
        private const val REQUEST_SPEECH = 1001
        private const val REQUEST_MIC_PERMISSION = 1002

        // How long JS may take to acknowledge a lock-screen turn (cold runtime included)
        // before the panel falls back to asking for the unlock.
        private const val ACK_DEADLINE_MS = 15_000L

        // How long a finished, successful result stays up unattended.
        private const val RESULT_LINGER_MS = 8_000L
        private const val SHORT_RESULT_CHARS = 160
    }

    // True when the system assistant invoked us, rather than the widget.
    private val fromAssistant: Boolean
        get() = intent?.action == Intent.ACTION_ASSIST ||
            intent?.action == "android.intent.action.VOICE_COMMAND"

    // The transcript of a lock-screen turn. In memory only; redelivered to the app
    // only after a successful keyguard dismissal (require_unlock).
    private var heldTranscript: String? = null

    // The lock-screen invocation this surface belongs to, or 0.
    private var lockInvocation = 0L
    // The last outcome kind JS sent ("working", "result", ...).
    private var lockKind = ""
    private var dismissSent = false
    private var revealRequested = false
    // Open chat was asked for and unlocked: the app comes up only on JS's "opened".
    private var openingChat = false

    private val handler = Handler(Looper.getMainLooper())
    private var statusView: TextView? = null
    private var statusScroll: ScrollView? = null
    private var buttonRow: LinearLayout? = null

    // An unlock while a deferred handoff is on screen continues it, as Unlock now would.
    private var unlockReceiver: BroadcastReceiver? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // Only the assistant path may appear over the keyguard; the widget is
        // only reachable from an unlocked home screen anyway.
        if (fromAssistant && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O_MR1) {
            setShowWhenLocked(true)
        }

        // Check mic permission
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO)
            != PackageManager.PERMISSION_GRANTED
        ) {
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.RECORD_AUDIO),
                REQUEST_MIC_PERMISSION
            )
        } else {
            startSpeechRecognition()
        }
    }

    override fun onRequestPermissionsResult(
        requestCode: Int,
        permissions: Array<out String>,
        grantResults: IntArray
    ) {
        super.onRequestPermissionsResult(requestCode, permissions, grantResults)
        if (requestCode == REQUEST_MIC_PERMISSION) {
            if (grantResults.isNotEmpty() && grantResults[0] == PackageManager.PERMISSION_GRANTED) {
                startSpeechRecognition()
            } else {
                Toast.makeText(this, "Microphone permission required for voice input", Toast.LENGTH_SHORT).show()
                finish()
            }
        }
    }

    private fun startSpeechRecognition() {
        val intent = Intent(RecognizerIntent.ACTION_RECOGNIZE_SPEECH).apply {
            putExtra(RecognizerIntent.EXTRA_LANGUAGE_MODEL, RecognizerIntent.LANGUAGE_MODEL_FREE_FORM)
            // EXTRA_LANGUAGE is read with getStringExtra: it must be an IETF
            // language tag ("en-US"), not a Locale. Passing the Locale object
            // stored a Serializable that every recognizer read back as null and
            // silently fell back to its own default language.
            putExtra(RecognizerIntent.EXTRA_LANGUAGE, Locale.getDefault().toLanguageTag())
            putExtra(RecognizerIntent.EXTRA_PROMPT, "Talk to LODNARB...")
            putExtra(RecognizerIntent.EXTRA_MAX_RESULTS, 1)
            // Scheduling commands are short: stop listening promptly after the
            // user stops talking instead of waiting out the recognizer's
            // default silence window. Both are hints — a recognizer that
            // ignores them (FUTO does) behaves exactly as before.
            putExtra(RecognizerIntent.EXTRA_SPEECH_INPUT_COMPLETE_SILENCE_LENGTH_MILLIS, 1000L)
            putExtra(
                RecognizerIntent.EXTRA_SPEECH_INPUT_POSSIBLY_COMPLETE_SILENCE_LENGTH_MILLIS,
                1000L,
            )
        }

        try {
            startActivityForResult(intent, REQUEST_SPEECH)
        } catch (e: Exception) {
            Toast.makeText(this, "Speech recognition not available", Toast.LENGTH_SHORT).show()
            finish()
        }
    }

    @Deprecated("Using deprecated API for broad compatibility")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)

        if (requestCode == REQUEST_SPEECH) {
            if (resultCode == RESULT_OK && data != null) {
                val results = data.getStringArrayListExtra(RecognizerIntent.EXTRA_RESULTS)
                val spokenText = results?.firstOrNull()

                if (!spokenText.isNullOrBlank()) {
                    if (fromAssistant) {
                        if (keyguardShowing()) {
                            // The lock-screen surface; the app itself is not started.
                            startLockedTurn(spokenText)
                            return
                        }
                        deliverToApp(spokenText)
                    } else {
                        // Widget: pre-fill the chat input, never auto-send. `req` names THIS
                        // request, so JS can tell a re-read of the same launch intent (Linking
                        // reads the activity's intent live; onNewIntent never replaces it) from a
                        // new request with the same words. See lib/navigation/widget-link.ts.
                        val launchIntent = Intent(this, MainActivity::class.java).apply {
                            action = Intent.ACTION_VIEW
                            this.data = Uri.parse("lodnarb://chat?voice_text=${Uri.encode(spokenText)}&req=${java.util.UUID.randomUUID()}")
                            addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
                        }
                        startActivity(launchIntent)
                    }
                }
            }
            finish()
        }
    }

    private fun keyguardShowing(): Boolean =
        (getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager)?.isKeyguardLocked ?: false

    /**
     * Assistant invocation: hand the transcript over in-process and bring the
     * app up. JS reads it back through SystemActionsModule.consumeAssistRequest()
     * — the same call for a cold start and for a warm one, so there is one code
     * path and the text is consumed once.
     */
    private fun deliverToApp(text: String) {
        val token = LodnarbAssistBridge.offer(text)
        // The token binds the instance that receives this intent (a new one, or the singleTask
        // instance through onNewIntent) to this invocation. See LodnarbAssistInvocations.
        startActivity(
            Intent(this, MainActivity::class.java)
                .putExtra(LodnarbAssistInvocations.EXTRA_TOKEN, token)
                .addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP)
        )
    }

    // ── The lock-screen surface ──────────────────────────────────────────────

    private fun startLockedTurn(text: String) {
        heldTranscript = text
        lockInvocation = LodnarbLockAssist.begin(this)
        buildPanel(text)
        setStatus("…")
        setButtons(listOf("Cancel" to { dismissAndFinish() }))
        val started = LodnarbLockAssist.startTurn(application, lockInvocation, text)
        if (!started) {
            requireUnlock("Unlock to continue.")
            return
        }
        val id = lockInvocation
        handler.postDelayed({
            if (lockInvocation == id && !isFinishing && LodnarbLockAssist.abandonUnclaimed(id)) {
                requireUnlock("Unlock to continue.")
            }
        }, ACK_DEADLINE_MS)
    }

    /** From LodnarbLockAssist, on the UI thread: what JS says the panel may show now. */
    fun onLockedOutcome(invocationId: Long, json: String) {
        if (invocationId != lockInvocation || isFinishing) return
        val o = try { JSONObject(json) } catch (e: Exception) { return }
        handler.removeCallbacksAndMessages(null)
        val kind = o.optString("kind")
        val text = o.optString("text")
        lockKind = kind
        // Any answer but "opened" ends an Open chat attempt (written nowhere, or still locked).
        if (kind != "opened") openingChat = false
        when (kind) {
            "working" -> {
                setStatus(text.ifBlank { "…" })
                setButtons(listOf("Cancel" to { dismissAndFinish() }))
            }
            "result" -> {
                setStatus(text)
                setButtons(withOpenChat(o, listOf("Done" to { dismissAndFinish() })))
                // A short confirmation goes by itself. An answer that needs reading — one the
                // user unlocked to see, or a long one — stays until Done.
                if (!o.optBoolean("failed") && !revealRequested && text.length <= SHORT_RESULT_CHARS) {
                    handler.postDelayed({ if (lockKind == "result") dismissAndFinish() }, RESULT_LINGER_MS)
                }
            }
            "withheld" -> {
                setStatus(text)
                setButtons(withOpenChat(o, listOf(
                    "Unlock to read" to {
                        unlockThen {
                            revealRequested = true
                            sendAction("reveal")
                        }
                    },
                    "Done" to { dismissAndFinish() },
                )))
            }
            "confirm" -> {
                setStatus(text)
                setButtons(withOpenChat(o, listOf(
                    "Confirm" to { sendAction("confirm") },
                    "Cancel" to { sendAction("cancel") },
                )))
            }
            "deferred" -> {
                setStatus(text)
                setButtons(withOpenChat(o, listOf(
                    "Unlock now" to { unlockThen { continueInApp() } },
                    "Done" to { dismissAndFinish() },
                    "Cancel request" to { sendAction("cancel") },
                )))
                watchForUnlock()
            }
            "opened" -> openChatInApp()
            "require_unlock" -> requireUnlock(text)
            else -> dismissAndFinish() // "closed", or anything this build does not know
        }
    }

    /** Adds Open chat first when JS says this turn can be continued in a conversation. */
    private fun withOpenChat(o: JSONObject, buttons: List<Pair<String, () -> Unit>>): List<Pair<String, () -> Unit>> =
        if (o.optBoolean("continuable")) listOf<Pair<String, () -> Unit>>("Open chat" to { requestOpenChat() }) + buttons
        else buttons

    /**
     * Open chat: the user's own unlock, then JS writes the turn (it re-reads the keyguard
     * itself). A cancelled unlock leaves the panel as it was and writes nothing.
     */
    private fun requestOpenChat() {
        if (openingChat || isFinishing) return
        // Set at the tap, not after the unlock: the unlock broadcast for a held request can
        // arrive before the dismiss callback, and must not open the app plainly instead.
        openingChat = true
        // A short result's linger must not close the panel under the unlock prompt.
        handler.removeCallbacksAndMessages(null)
        unlockThen(onCancelled = { openingChat = false }) {
            if (isFinishing) return@unlockThen
            setStatus("…")
            setButtons(emptyList())
            sendAction("open_chat")
            // JS answers "opened" or a failure; if it never does, say so rather than hang.
            handler.postDelayed({
                if (openingChat && !isFinishing) {
                    openingChat = false
                    setStatus("Couldn't open the chat.")
                    setButtons(listOf("Done" to { dismissAndFinish() }))
                }
            }, ACK_DEADLINE_MS)
        }
    }

    /** JS wrote the conversation and will show it: bring the app up, plainly. */
    private fun openChatInApp() {
        if (isFinishing) return
        heldTranscript = null
        dismissSent = true // the JS turn is already over; nothing to end
        startActivity(
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        finish()
    }

    /**
     * Nothing ran. The user's own unlock, then the transcript goes to the app as an
     * ordinary unlocked invocation and is processed from the start. Cancelled: discarded.
     */
    private fun requireUnlock(text: String) {
        lockKind = "require_unlock"
        handler.removeCallbacksAndMessages(null)
        setStatus(text)
        setButtons(listOf("Cancel" to { dismissAndFinish() }))
        unlockThen(onCancelled = { dismissAndFinish() }) {
            val t = heldTranscript
            heldTranscript = null
            sendDismiss()
            if (t != null) deliverToApp(t)
            finish()
        }
    }

    /**
     * A held provider handoff continues on LODNARB's own foreground after unlock: the app is
     * brought up plainly (no transcript), and the handoff executor re-reads the keyguard,
     * catalog, policy and freshness before it launches anything — exactly once.
     */
    private fun continueInApp() {
        // Unlock now and the unlock broadcast can both arrive; Open chat opens the app itself.
        if (isFinishing || openingChat) return
        sendDismiss()
        startActivity(
            Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        )
        finish()
    }

    /** The user's own credential/biometric prompt; `then` runs only if it succeeded. */
    private fun unlockThen(onCancelled: () -> Unit = {}, then: () -> Unit) {
        val km = getSystemService(Context.KEYGUARD_SERVICE) as? KeyguardManager
        if (km == null || Build.VERSION.SDK_INT < Build.VERSION_CODES.O) {
            onCancelled()
            return
        }
        if (!km.isKeyguardLocked) {
            then()
            return
        }
        km.requestDismissKeyguard(this, object : KeyguardManager.KeyguardDismissCallback() {
            override fun onDismissSucceeded() = then()

            override fun onDismissCancelled() = onCancelled()

            override fun onDismissError() = onCancelled()
        })
    }

    /** A deferred handoff on screen and the user unlocks some other way: continue it. */
    private fun watchForUnlock() {
        if (unlockReceiver != null) return
        val r = object : BroadcastReceiver() {
            override fun onReceive(context: Context, intent: Intent) {
                if (lockKind == "deferred" && !openingChat && !keyguardShowing() && !isFinishing) continueInApp()
            }
        }
        unlockReceiver = r
        // A hint only (continueInApp re-checks nothing itself; the handoff executor re-reads
        // the keyguard). A protected system broadcast, which a not-exported receiver still gets.
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
                registerReceiver(r, IntentFilter(Intent.ACTION_USER_PRESENT), Context.RECEIVER_NOT_EXPORTED)
            } else {
                registerReceiver(r, IntentFilter(Intent.ACTION_USER_PRESENT))
            }
        } catch (e: Exception) {
            unlockReceiver = null // Unlock now still works.
        }
    }

    /** A button press for this surface's own invocation. */
    private fun sendAction(action: String) {
        LodnarbLockAssist.sendAction(application, lockInvocation, action)
    }

    /** Ends the JS turn once. A held handoff stays held (Done is "later", not "no"). */
    private fun sendDismiss() {
        if (dismissSent || lockInvocation == 0L) return
        dismissSent = true
        sendAction("dismiss")
    }

    private fun dismissAndFinish() {
        heldTranscript = null
        sendDismiss()
        finish()
    }

    @Deprecated("Using deprecated API for broad compatibility")
    override fun onBackPressed() {
        if (lockInvocation != 0L) dismissAndFinish() else super.onBackPressed()
    }

    override fun onDestroy() {
        handler.removeCallbacksAndMessages(null)
        unlockReceiver?.let {
            try {
                unregisterReceiver(it)
            } catch (e: Exception) {
                // Never registered; nothing to undo.
            }
        }
        unlockReceiver = null
        if (lockInvocation != 0L) {
            sendDismiss()
            LodnarbLockAssist.end(this)
        }
        heldTranscript = null
        super.onDestroy()
    }

    // ── Panel views: the utterance, one status line, buttons. Nothing else. ──

    private fun dp(v: Int): Int =
        TypedValue.applyDimension(TypedValue.COMPLEX_UNIT_DIP, v.toFloat(), resources.displayMetrics).toInt()

    private fun buildPanel(utterance: String) {
        val root = FrameLayout(this).apply { setBackgroundColor(Color.argb(160, 0, 0, 0)) }
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(20), dp(20), dp(16))
            background = GradientDrawable().apply {
                setColor(Color.rgb(28, 28, 32))
                cornerRadius = dp(20).toFloat()
            }
        }
        card.addView(TextView(this).apply {
            text = "LODNARB"
            setTextColor(Color.rgb(170, 170, 180))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
            typeface = Typeface.DEFAULT_BOLD
        })
        card.addView(TextView(this).apply {
            text = "“$utterance”"
            setTextColor(Color.rgb(200, 200, 210))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setPadding(0, dp(8), 0, dp(8))
        })
        val status = TextView(this).apply {
            setTextColor(Color.WHITE)
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 18f)
        }
        statusView = status
        val scroll = ScrollView(this).apply { addView(status) }
        statusScroll = scroll
        card.addView(scroll, LinearLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT))
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.END
            setPadding(0, dp(12), 0, 0)
        }
        buttonRow = row
        card.addView(row)
        root.addView(card, FrameLayout.LayoutParams(
            ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM
        ).apply { setMargins(dp(16), dp(16), dp(16), dp(32)) })
        setContentView(root)
    }

    private fun setStatus(text: String) {
        val status = statusView ?: return
        val scroll = statusScroll ?: return
        status.text = text
        // A long answer scrolls inside the card instead of pushing the buttons off screen.
        val max = (resources.displayMetrics.heightPixels * 0.45).toInt()
        val width = resources.displayMetrics.widthPixels - dp(72)
        status.measure(
            View.MeasureSpec.makeMeasureSpec(width, View.MeasureSpec.EXACTLY),
            View.MeasureSpec.makeMeasureSpec(0, View.MeasureSpec.UNSPECIFIED),
        )
        scroll.layoutParams = scroll.layoutParams.apply {
            height = if (status.measuredHeight > max) max else ViewGroup.LayoutParams.WRAP_CONTENT
        }
    }

    private fun setButtons(buttons: List<Pair<String, () -> Unit>>) {
        val row = buttonRow ?: return
        row.removeAllViews()
        // Four buttons do not fit one row on a phone: stack them instead.
        row.orientation = if (buttons.size > 3) LinearLayout.VERTICAL else LinearLayout.HORIZONTAL
        row.gravity = if (buttons.size > 3) Gravity.END or Gravity.CENTER_VERTICAL else Gravity.END
        for ((label, action) in buttons) {
            row.addView(Button(this).apply {
                text = label
                isAllCaps = false
                setOnClickListener { action() }
            })
        }
    }
}
