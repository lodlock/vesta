package com.postcog.lodnarb

import com.postcog.lodnarb.AssistInvocationCore.Arrival
import com.postcog.lodnarb.AssistInvocationCore.Dismissal
import com.postcog.lodnarb.AssistInvocationCore.FinishOutcome
import com.postcog.lodnarb.AssistInvocationCore.InvocationState
import com.postcog.lodnarb.AssistInvocationCore.LaunchState
import com.postcog.lodnarb.AssistInvocationCore.TransferOutcome
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Test

/**
 * The ownership state machine, driven by the same event sequences MainActivity produces.
 * Pure JVM: these are mocked lifecycles, NOT physical Android acceptance.
 */
class AssistInvocationCoreTest {

    private var n = 0
    private fun core(max: Int = 16) = AssistInvocationCore({ "tok-${++n}" }, max)

    private val A = 1
    private val B = 2

    // ── Issue and propagation ───────────────────────────────────────────────────────────────

    @Test
    fun issueMintsUniqueTokensAndMonotonicIds() {
        // A colliding generator still never reuses a token.
        val generated = ArrayDeque(listOf("dup", "dup", "fresh"))
        val c = AssistInvocationCore({ generated.removeFirst() })
        val a = c.issue()
        val b = c.issue()
        assertNotEquals(a.token, b.token)
        assertEquals(a.id + 1, b.id)
        assertEquals(InvocationState.SUPERSEDED, c.stateOf(a.token))
        assertEquals(InvocationState.OFFERED, c.stateOf(b.token))
    }

    // ── Cold start: a new instance ──────────────────────────────────────────────────────────

    @Test
    fun coldStartBindsTheNewInstanceAndDoneFinishesIt() {
        val c = core()
        val i = c.issue()
        assertEquals(Arrival.ShowAssistant, c.onCreate(A, i.token, false, null))
        assertEquals(LaunchState.ASSISTANT, c.launch().state)
        assertEquals(i.token, c.launch().token)
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.FINISHED, d.outcome)
        assertEquals(A, d.hostKey)
        assertEquals(Dismissal.FINISH, d.how)
        assertEquals(LaunchState.ENDED, c.launch().state)
    }

    @Test
    fun finishBeforeTheInstanceArrivesIsDeferredAndTheArrivalIsDismissedUnshown() {
        val c = core()
        val i = c.issue()
        assertEquals(FinishOutcome.DEFERRED, c.finish(i.token).outcome)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(A, i.token, false, null))
        assertEquals(LaunchState.ENDED, c.launch().state)
    }

    // ── Warm start: singleTask onNewIntent ──────────────────────────────────────────────────

    @Test
    fun warmReuseOfTheUsersAppInstanceMovesTheTaskBackInsteadOfDestroyingIt() {
        val c = core()
        assertEquals(Arrival.ShowApp, c.onCreate(A, null, false, null)) // launcher
        val i = c.issue()
        assertEquals(Arrival.ShowAssistant, c.onNewIntent(A, i.token, false, false))
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.MOVED_BACK, d.outcome)
        assertEquals(Dismissal.MOVE_TASK_BACK, d.how)
        // Still the user's app for a later return.
        assertEquals(LaunchState.APP, c.launch().state)
    }

    @Test
    fun warmReuseOfAnAssistantOnlyInstanceStillFinishesIt() {
        val c = core()
        val first = c.issue()
        c.onCreate(A, first.token, false, null)
        val second = c.issue()
        assertEquals(Arrival.ShowAssistant, c.onNewIntent(A, second.token, false, false))
        assertEquals(Dismissal.FINISH, c.finish(second.token).how)
    }

    @Test
    fun aLateIntentForAnEndedInvocationNeverBringsTheAppForward() {
        val c = core()
        c.onCreate(A, null, false, null)
        val i = c.issue()
        assertEquals(FinishOutcome.DEFERRED, c.finish(i.token).outcome) // ended before arrival
        assertEquals(Arrival.Dismiss(Dismissal.MOVE_TASK_BACK), c.onNewIntent(A, i.token, false, false))
    }

    @Test
    fun aFinishingInstanceIsNotRebound() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val j = c.issue()
        assertEquals(Arrival.Ignore, c.onNewIntent(A, j.token, false, finishing = true))
        assertEquals(InvocationState.OFFERED, c.stateOf(j.token))
    }

    // ── Overlap and late callbacks ──────────────────────────────────────────────────────────

    @Test
    fun aDelayedFinishFromAnEarlierInvocationCannotCloseTheNewerOne() {
        val c = core()
        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null)
        val n2 = c.issue()
        c.onNewIntent(A, n2.token, false, false)
        // N's auto-finish lands late.
        assertEquals(FinishOutcome.STALE, c.finish(n1.token).outcome)
        assertEquals(LaunchState.ASSISTANT, c.launch().state)
        assertEquals(n2.token, c.launch().token)
        assertEquals(FinishOutcome.FINISHED, c.finish(n2.token).outcome)
    }

    @Test
    fun theNextInvocationArrivingInANewInstanceWhileTheOldOneFinishesIsShown() {
        // The cold-start gap: N finished, its instance still finishing, N+1 creates instance B.
        val c = core()
        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null)
        assertEquals(FinishOutcome.FINISHED, c.finish(n1.token).outcome)
        val n2 = c.issue()
        assertEquals(Arrival.ShowAssistant, c.onCreate(B, n2.token, false, null))
        assertEquals(n2.token, c.launch().token)
        c.onDestroy(A) // the old instance goes afterwards
        assertEquals(LaunchState.ASSISTANT, c.launch().state)
        val d = c.finish(n2.token)
        assertEquals(B, d.hostKey)
        assertEquals(Dismissal.FINISH, d.how)
    }

    @Test
    fun aLateIntentForASupersededInvocationLeavesTheLiveCardAlone() {
        val c = core()
        val n1 = c.issue()
        val n2 = c.issue()
        c.onCreate(A, n2.token, false, null)
        assertEquals(Arrival.Ignore, c.onNewIntent(A, n1.token, false, false))
        assertEquals(n2.token, c.launch().token)
    }

    @Test
    fun finishIsIdempotent() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        assertEquals(FinishOutcome.FINISHED, c.finish(i.token).outcome)
        assertEquals(FinishOutcome.STALE, c.finish(i.token).outcome)
    }

    // ── Open chat versus dismissal ──────────────────────────────────────────────────────────

    @Test
    fun openChatTransfersAndAPendingDismissalThenClosesNothing() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        assertEquals(TransferOutcome.TRANSFERRED, c.transfer(i.token))
        assertEquals(TransferOutcome.TRANSFERRED, c.transfer(i.token)) // a second tap
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.STALE, d.outcome)
        assertNull(d.how)
        assertEquals(LaunchState.APP, c.launch().state)
        assertEquals(AssistInvocationCore.SAVED_APP, c.saved(A, false).mode)
        // A later assistant invocation reusing it then only moves the task back.
        val j = c.issue()
        c.onNewIntent(A, j.token, false, false)
        assertEquals(Dismissal.MOVE_TASK_BACK, c.finish(j.token).how)
    }

    @Test
    fun openChatOnAnEndedInvocationFailsClosed() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        c.finish(i.token)
        assertEquals(TransferOutcome.STALE, c.transfer(i.token))
        assertEquals(TransferOutcome.UNKNOWN, c.transfer("never-issued"))
    }

    // ── Normal launcher entry ───────────────────────────────────────────────────────────────

    @Test
    fun aLauncherEntryOverALiveCardIsNotClosedByThatInvocationsDone() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        assertEquals(Arrival.ShowApp, c.onNewIntent(A, null, false, false)) // launcher icon
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.NOT_OWNER, d.outcome)
        assertNull(d.how)
        assertEquals(LaunchState.APP, c.launch().state)
    }

    @Test
    fun aLauncherColdStartWithStaleStateShowsTheApp() {
        val c = core()
        val i = c.issue() // never delivered
        assertEquals(Arrival.ShowApp, c.onCreate(A, null, false, null))
        assertEquals(LaunchState.APP, c.launch().state)
        assertEquals(FinishOutcome.DEFERRED, c.finish(i.token).outcome)
    }

    @Test
    fun recentsRelaunchOfAnEndedAssistantTaskIsTheUsersOwnLaunch() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        c.finish(i.token)
        c.onDestroy(A)
        assertEquals(Arrival.ShowApp, c.onCreate(B, i.token, fromHistory = true, saved = null))
    }

    // ── Recreation and process loss ─────────────────────────────────────────────────────────

    @Test
    fun recreationAfterTheInvocationFinishedIsDismissed() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val saved = c.saved(A, false)
        c.onDestroy(A) // e.g. "Don't keep activities"
        assertEquals(FinishOutcome.DEFERRED, c.finish(i.token).outcome)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, i.token, false, saved))
    }

    @Test
    fun recreationWhileTheInvocationIsLiveRebindsIt() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val saved = c.saved(A, false)
        c.onDestroy(A)
        assertEquals(Arrival.ShowAssistant, c.onCreate(B, i.token, false, saved))
        assertEquals(B, c.finish(i.token).hostKey)
    }

    @Test
    fun processLossFailsClosedUnlessTheInstanceWasTheFullApp() {
        val before = core()
        val i = before.issue()
        before.onCreate(A, i.token, false, null)
        val assistantSaved = before.saved(A, false)
        before.transfer(i.token)
        val appSaved = before.saved(A, false)

        val after = core() // a new process knows no tokens
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), after.onCreate(A, i.token, false, assistantSaved))
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), after.onCreate(B, i.token, false, null))
        assertEquals(Arrival.ShowApp, after.onCreate(3, i.token, false, appSaved))
    }

    @Test
    fun aForgedTokenOnTheExportedActivityBindsNothing() {
        val c = core()
        val live = c.issue()
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(A, "forged", false, null))
        assertEquals(InvocationState.OFFERED, c.stateOf(live.token))
        assertEquals(LaunchState.ENDED, c.launch().state)
    }

    // ── User departure ──────────────────────────────────────────────────────────────────────

    @Test
    fun userLeaveHintNamesOnlyTheLiveBoundInvocation() {
        val c = core()
        assertNull(c.onUserLeaveHint(A))
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        assertEquals(i.token, c.onUserLeaveHint(A))
        c.finish(i.token)
        assertNull(c.onUserLeaveHint(A))
        // The full app, after Open chat, is not the assistant: no hint for it.
        val j = c.issue()
        c.onCreate(B, j.token, false, null)
        c.transfer(j.token)
        assertNull(c.onUserLeaveHint(B))
    }

    // ── Bookkeeping ─────────────────────────────────────────────────────────────────────────

    @Test
    fun trimmedRecordsFailClosedAsUnknown() {
        val c = core(max = 2)
        val first = c.issue()
        c.issue()
        c.issue()
        assertNull(c.stateOf(first.token))
        assertEquals(FinishOutcome.UNKNOWN, c.finish(first.token).outcome)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(A, first.token, false, null))
    }

    // ── F1: recreation restores the instance's own identity ─────────────────────────────────

    private val C = 3

    private fun saved(
        token: String?,
        hostedApp: Boolean,
        mode: String = AssistInvocationCore.SAVED_ASSISTANT,
        fromHistory: Boolean = false,
    ) = AssistInvocationCore.Saved(mode, token, hostedApp, fromHistory)

    @Test
    fun aCardDeliveredByOnNewIntentSurvivesRecreationOfTheLauncherInstance() {
        // The F1 symptom: launcher-rooted instance, card by onNewIntent, config change.
        val c = core()
        c.onCreate(A, null, false, null) // launcher; its intent carries no token
        val i = c.issue()
        c.onNewIntent(A, i.token, false, false)
        val s = c.saved(A, false)
        assertEquals(i.token, s.token)
        assertEquals(true, s.hostedApp)
        c.onDestroy(A)
        // The recreation's intent is still the launcher's (RN never calls setIntent).
        assertEquals(Arrival.ShowAssistant, c.onCreate(B, null, false, s))
        assertEquals(LaunchState.ASSISTANT, c.launch().state)
        assertEquals(i.token, c.launch().token)
        // It hosted the user's app before the card: Done moves the task back, never shows it.
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.MOVED_BACK, d.outcome)
        assertEquals(B, d.hostKey)
    }

    @Test
    fun anOriginalIntentWithAStaleTokenIsOverriddenBySavedState() {
        val c = core()
        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null) // assistant-created for N
        val n2 = c.issue()
        c.onNewIntent(A, n2.token, false, false) // N+1 reuses it
        val s = c.saved(A, false)
        c.onDestroy(A)
        // The intent still names N (superseded); the saved identity is N+1, which is live.
        assertEquals(Arrival.ShowAssistant, c.onCreate(B, n1.token, false, s))
        assertEquals(n2.token, c.launch().token)
        assertEquals(FinishOutcome.STALE, c.finish(n1.token).outcome)
        val d = c.finish(n2.token)
        assertEquals(Dismissal.FINISH, d.how) // never hosted the app
        assertEquals(B, d.hostKey)
    }

    @Test
    fun savedStateWithASupersededTokenIsDismissedAndLeavesTheNewerInvocationAlone() {
        val c = core()
        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null)
        val s = c.saved(A, false) // saved while N was live
        c.onDestroy(A)
        val n2 = c.issue() // N+1 offered before the recreation
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, n1.token, false, s))
        assertEquals(InvocationState.OFFERED, c.stateOf(n2.token))
        val launch = c.launch()
        assertEquals(LaunchState.ENDED, launch.state)
        assertEquals(n2.token, launch.awaiting)
        // N+1 then arrives normally.
        assertEquals(Arrival.ShowAssistant, c.onCreate(C, n2.token, false, null))
    }

    @Test
    fun savedStateWithAnEndedTokenOnAnAppInstanceMovesBackAndIsNoAppEntry() {
        val c = core()
        c.onCreate(A, null, false, null)
        val i = c.issue()
        c.onNewIntent(A, i.token, false, false)
        val s = c.saved(A, false)
        c.onDestroy(A) // "Don't keep activities": the Clock app is on top
        assertEquals(FinishOutcome.DEFERRED, c.finish(i.token).outcome)
        // Back from Clock recreates it: the card is over, and the app is not revealed.
        assertEquals(Arrival.Dismiss(Dismissal.MOVE_TASK_BACK), c.onCreate(B, null, false, s))
        assertEquals(LaunchState.ENDED, c.launch().state)
        // A later launcher tap is the user's own entry.
        assertEquals(Arrival.ShowApp, c.onNewIntent(B, null, false, false))
        assertEquals(LaunchState.APP, c.launch().state)
    }

    @Test
    fun aSavedTokenStillHeldByAnotherLiveInstanceIsNotStolen() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val s = c.saved(A, false)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, null, false, s))
        assertEquals(A, c.finish(i.token).hostKey)
    }

    @Test
    fun processDeathRestoresNoCardAndManufacturesNoInvocation() {
        val before = core()
        before.onCreate(A, null, false, null)
        val i = before.issue()
        before.onNewIntent(A, i.token, false, false)
        val appWithCard = before.saved(A, false)
        val j = before.issue()
        before.onCreate(B, j.token, false, null)
        val assistantOnly = before.saved(B, false)

        val after = core() // a new process: the registry is gone
        assertEquals(Arrival.Dismiss(Dismissal.MOVE_TASK_BACK), after.onCreate(A, null, false, appWithCard))
        assertEquals(LaunchState.ENDED, after.launch().state)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), after.onCreate(B, j.token, false, assistantOnly))
        assertNull(after.stateOf(i.token))
        assertNull(after.stateOf(j.token))
        assertEquals(TransferOutcome.UNKNOWN, after.transfer(i.token))
        assertEquals(FinishOutcome.UNKNOWN, after.finish(j.token).outcome)
        assertNull(after.onUserLeaveHint(A))
    }

    @Test
    fun missingSavedStateFallsBackToTheIntentAndFailsClosed() {
        // onSaveInstanceState is not guaranteed. The intent names N, superseded by N+1.
        val c = core()
        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null)
        val n2 = c.issue()
        c.onNewIntent(A, n2.token, false, false)
        c.onDestroy(A)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, n1.token, false, null))
        assertEquals(InvocationState.BOUND, c.stateOf(n2.token)) // nothing ended it; JS still owns it
        assertEquals(FinishOutcome.DEFERRED, c.finish(n2.token).outcome) // its instance is gone
        // With a still-live intent token, missing state simply rebinds it.
        val n3 = c.issue()
        c.onCreate(C, n3.token, false, null)
        c.onDestroy(C)
        assertEquals(Arrival.ShowAssistant, c.onCreate(4, n3.token, false, null))
    }

    // ── F2: the launch state distinguishes app, assistant, pending, ended, unknown ──────────

    @Test
    fun noneOnlyBeforeAnyArrival() {
        val c = core()
        assertEquals(LaunchState.NONE, c.launch().state)
        c.onCreate(A, null, false, null)
        c.onDestroy(A)
        assertEquals(LaunchState.UNKNOWN, c.launch().state)
    }

    @Test
    fun aDestroyedDismissedInstanceReportsEndedNotAnOrdinaryLaunch() {
        // The F2 race: a root mounting on an instance dismissed in onCreate, after it is gone,
        // while invocation N+1 is consumed but has not arrived.
        val c = core()
        val n1 = c.issue()
        c.finish(n1.token) // deferred
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(A, n1.token, false, null))
        val n2 = c.issue()
        c.onDestroy(A)
        val launch = c.launch()
        assertEquals(LaunchState.ENDED, launch.state)
        assertEquals(n2.token, launch.awaiting)
        assertEquals(InvocationState.OFFERED, c.stateOf(n2.token))
    }

    @Test
    fun aDestroyedLiveInstanceReportsUnknownAndItsCallbacksCannotTouchTheNextInvocation() {
        val c = core()
        val n0 = c.issue()
        c.onCreate(9, n0.token, false, null)
        c.onDestroy(9) // a live card's instance goes (recreation in progress): nothing established
        assertEquals(LaunchState.UNKNOWN, c.launch().state)
        assertEquals(n0.token, c.launch().awaiting)

        val n1 = c.issue()
        c.onCreate(A, n1.token, false, null)
        val n2 = c.issue()
        c.onDestroy(A) // N's instance goes while N+1 is pending; N itself is over
        assertEquals(LaunchState.ENDED, c.launch().state)
        assertEquals(n2.token, c.launch().awaiting)
        assertEquals(Arrival.ShowAssistant, c.onCreate(B, n2.token, false, null))
        // Late callbacks for N or its old instance.
        assertNull(c.onUserLeaveHint(A))
        c.onDestroy(A)
        assertEquals(FinishOutcome.STALE, c.finish(n1.token).outcome)
        assertEquals(TransferOutcome.STALE, c.transfer(n1.token))
        assertEquals(LaunchState.ASSISTANT, c.launch().state)
        assertEquals(n2.token, c.launch().token)
        assertNull(c.launch().awaiting)
        assertEquals(n2.token, c.onUserLeaveHint(B))
    }

    @Test
    fun aBoundInvocationStillUnreadInTheBridgeIsPending() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        assertEquals(LaunchState.PENDING, c.launch(pendingToken = i.token).state)
        assertEquals(i.token, c.launch(pendingToken = i.token).token)
        assertEquals(LaunchState.ASSISTANT, c.launch(pendingToken = null).state)
        // A different unread invocation does not make this one pending.
        assertEquals(LaunchState.ASSISTANT, c.launch(pendingToken = "other").state)
    }

    @Test
    fun aLauncherEntryAfterAnInvocationEndedIsAVerifiedAppLaunch() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        c.finish(i.token)
        c.onDestroy(A)
        assertEquals(Arrival.ShowApp, c.onCreate(B, null, false, null))
        assertEquals(LaunchState.APP, c.launch().state)
        assertNull(c.launch().awaiting)
    }

    // ── Launcher and Recents restoration ────────────────────────────────────────────────────

    @Test
    fun recreationOfTheFullAppRestoresTheApp() {
        val c = core()
        c.onCreate(A, null, false, null)
        val s = c.saved(A, false)
        assertEquals(AssistInvocationCore.SAVED_APP, s.mode)
        assertNull(s.token)
        c.onDestroy(A)
        assertEquals(Arrival.ShowApp, c.onCreate(B, null, false, s))
        assertEquals(LaunchState.APP, c.launch().state)
        // Also after process death: no registry is needed to restore the user's own app.
        assertEquals(Arrival.ShowApp, core().onCreate(A, null, false, s))
    }

    @Test
    fun aFreshRecentsReopenShowsTheAppButAnInheritedHistoryFlagDoesNot() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val fresh = c.saved(A, fromHistory = false)
        val inherited = c.saved(A, fromHistory = true)
        c.onDestroy(A)
        c.finish(i.token)
        // The user reopens it from Recents now: their own choice.
        assertEquals(Arrival.ShowApp, c.onCreate(B, i.token, true, fresh))
        // The flag was already on the intent when it saved: it says nothing about now.
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(C, i.token, true, inherited))
    }

    @Test
    fun aDismissedInstanceSavesNoIdentityToRestore() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        c.finish(i.token)
        val s = c.saved(A, false)
        assertEquals(AssistInvocationCore.SAVED_DISMISSED, s.mode)
        assertNull(s.token)
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, null, false, s))
    }

    @Test
    fun anOlderBuildsModeOnlyStateRestoresAsBefore() {
        val c = core()
        assertEquals(Arrival.ShowApp, c.onCreate(A, "gone", false, saved(null, true, AssistInvocationCore.SAVED_APP)))
        assertEquals(Arrival.Dismiss(Dismissal.FINISH), c.onCreate(B, "gone", false, saved(null, false)))
    }

    // ── Completion, transfer and late callbacks across recreation ───────────────────────────

    @Test
    fun aCompletedInvocationIgnoresLateCallbacksFromItsOldInstance() {
        val c = core()
        c.onCreate(A, null, false, null)
        val i = c.issue()
        c.onNewIntent(A, i.token, false, false)
        val stale = c.saved(A, false) // saved while the card was up
        assertEquals(FinishOutcome.MOVED_BACK, c.finish(i.token).outcome)
        // Late: a duplicate finish, a user-leave hint, a re-delivered intent, a restore.
        assertEquals(FinishOutcome.STALE, c.finish(i.token).outcome)
        assertNull(c.onUserLeaveHint(A))
        assertEquals(Arrival.Dismiss(Dismissal.MOVE_TASK_BACK), c.onNewIntent(A, i.token, false, false))
        c.onDestroy(A)
        assertEquals(Arrival.Dismiss(Dismissal.MOVE_TASK_BACK), c.onCreate(B, null, false, stale))
        assertEquals(InvocationState.ENDED, c.stateOf(i.token))
    }

    @Test
    fun openChatThenRecreationRestoresTheAppAndDoneAfterwardsClosesNothing() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val beforeTransfer = c.saved(A, false)
        assertEquals(TransferOutcome.TRANSFERRED, c.transfer(i.token))
        val afterTransfer = c.saved(A, false)
        assertEquals(AssistInvocationCore.SAVED_APP, afterTransfer.mode)
        c.onDestroy(A)
        assertEquals(Arrival.ShowApp, c.onCreate(B, i.token, false, afterTransfer))
        assertEquals(LaunchState.APP, c.launch().state)
        assertEquals(FinishOutcome.STALE, c.finish(i.token).outcome)
        // A state saved before the transfer names a transferred token: the app, not a card.
        assertEquals(Arrival.ShowApp, c.onCreate(C, i.token, false, beforeTransfer))
    }

    @Test
    fun doneAfterARestoredCardDismissesOnlyThatCard() {
        val c = core()
        val i = c.issue()
        c.onCreate(A, i.token, false, null)
        val s = c.saved(A, false)
        c.onDestroy(A)
        c.onCreate(B, null, false, s)
        val d = c.finish(i.token)
        assertEquals(FinishOutcome.FINISHED, d.outcome)
        assertEquals(B, d.hostKey)
        assertEquals(LaunchState.ENDED, c.launch().state)
        assertEquals(TransferOutcome.STALE, c.transfer(i.token))
    }
}
