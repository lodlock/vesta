package com.postcog.lodnarb

import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.text.format.DateUtils
import android.util.Log
import expo.modules.notifications.notifications.model.Notification
import expo.modules.notifications.notifications.model.NotificationContent
import expo.modules.notifications.notifications.model.NotificationRequest
import expo.modules.notifications.notifications.triggers.DateTrigger
import expo.modules.notifications.service.NotificationsService
import expo.modules.notifications.service.delegates.SharedPreferencesNotificationsStore
import kotlin.concurrent.thread

/**
 * Restores reminders after a restart or an app update, and shows the ones that came due meanwhile.
 *
 * Android forgets alarms on a restart and starts an app only after the first unlock.
 * expo-notifications then sets the stored notifications again, but silently drops every one-time
 * reminder whose time has passed (docs/BUGS.md #146). So this receiver takes over the library's
 * restore broadcasts (`plugins/with-system-actions.js`): first it shows each missed reminder,
 * marked as late, and removes it from the store; then the library's own restore runs unchanged.
 *
 * A shown reminder has left the store, so nothing shows it twice. One that fired or was cancelled
 * was never in it.
 */
class ReminderRestoreReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent?) {
        if (intent == null || !NotificationsService.SETUP_ACTIONS.contains(intent.action)) return
        val pending = goAsync()
        thread {
            try {
                showMissed(context)
            } catch (e: Exception) {
                Log.w(TAG, "missed reminders could not be read: ${e.javaClass.simpleName}")
            }
            try {
                NotificationsService().handleIntent(context, intent)
            } finally {
                pending.finish()
            }
        }
    }

    private fun showMissed(context: Context) {
        val store = SharedPreferencesNotificationsStore(context)
        val now = System.currentTimeMillis()
        val missed = store.allNotificationRequests
            .mapNotNull { request -> (request.trigger as? DateTrigger)?.let { request to it } }
            .filter { (_, trigger) -> MissedReminders.isMissed(trigger.channelId, trigger.timestamp, now) }
            .sortedBy { (_, trigger) -> trigger.timestamp }
        for ((request, trigger) in missed) {
            try {
                NotificationsService.present(context, Notification(late(context, request, trigger)))
                store.removeNotificationRequest(request.identifier)
            } catch (e: Exception) {
                // The others are still shown.
                Log.w(TAG, "a missed reminder could not be shown: ${e.javaClass.simpleName}")
            }
        }
    }

    /** The same reminder and id, with a title that says it is late and when it was due. */
    private fun late(context: Context, request: NotificationRequest, trigger: DateTrigger): NotificationRequest {
        val due = DateUtils.formatDateTime(
            context,
            trigger.timestamp,
            DateUtils.FORMAT_SHOW_TIME or DateUtils.FORMAT_SHOW_DATE or
                DateUtils.FORMAT_SHOW_WEEKDAY or DateUtils.FORMAT_ABBREV_ALL,
        )
        val content = NotificationContent.Builder()
            .setTitle(context.getString(R.string.reminder_late_title, due))
            .setText(request.content.text)
            .setAutoDismiss(true)
            .useDefaultSound()
            .build()
        return NotificationRequest(request.identifier, content, trigger)
    }

    private companion object {
        const val TAG = "LodnarbReminders"
    }
}
