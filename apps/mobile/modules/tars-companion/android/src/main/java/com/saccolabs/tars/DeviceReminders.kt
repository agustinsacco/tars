package com.saccolabs.tars

import android.Manifest
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobScheduler
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.PersistableBundle
import java.time.Instant
import java.util.UUID
import org.json.JSONObject

internal object DeviceReminders {
    private const val CHANNEL = "tars-reminders"
    private const val PERIODIC = 845
    private const val REFRESH = 846
    private const val CALENDAR = 847
    private const val QUIET_END = 848
    private const val NOTICE = 1

    private fun manager(context: Context) = checkNotNull(context.getSystemService(NotificationManager::class.java))
    private fun jobs(context: Context) = checkNotNull(context.getSystemService(JobScheduler::class.java))
    private fun allowed(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= 33 &&
            context.checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) return false
        val manager = manager(context)
        return manager.areNotificationsEnabled() &&
            manager.getNotificationChannel(CHANNEL)?.importance != NotificationManager.IMPORTANCE_NONE
    }

    fun status(context: Context): String = synchronized(SessionStore.lock) {
        val store = SessionStore(context)
        if (store.reminders().optIn == null) "off"
        else if (store.suspended()) "paused"
        else if (allowed(context)) "on" else "blocked"
    }

    fun setEnabled(context: Context, enabled: Boolean): String = synchronized(SessionStore.lock) {
        val store = SessionStore(context)
        val state = store.reminders()
        if (!enabled) {
            try {
                if (state.optIn != null) store.saveReminders(state.copy(optIn = null))
            } finally {
                cancel(context)
            }
            return@synchronized "off"
        }
        checkNotNull(store.load())
        check(!store.suspended())
        manager(context).createNotificationChannel(NotificationChannel(CHANNEL, "Reminders",
            NotificationManager.IMPORTANCE_DEFAULT).apply { lockscreenVisibility = Notification.VISIBILITY_SECRET })
        if (!allowed(context)) return@synchronized "blocked"
        ensurePeriodic(context)
        if (state.optIn == null) {
            try {
                store.saveReminders(state.enable(UUID.randomUUID().toString(), Instant.now()))
            } catch (error: Exception) {
                cancel(context)
                throw error
            }
        }
        schedule(context, REFRESH, Instant.now(), keepEarlier = true)
        "on"
    }

    fun clearPairing(context: Context, expected: Session? = null) = synchronized(SessionStore.lock) {
        val store = SessionStore(context)
        if (expected == null || expected.matches(store.load())) {
            try { store.clear() } finally { cancel(context) }
        }
    }

    fun pauseChecks(context: Context, session: Session) = synchronized(SessionStore.lock) {
        val store = SessionStore(context)
        if (session.matches(store.load())) {
            try { store.suspendReminders(true) } finally { cancel(context) }
        }
    }

    fun onOpen(context: Context, session: Session) = synchronized(SessionStore.lock) {
        val store = SessionStore(context)
        if (!session.matches(store.load())) return@synchronized
        store.suspendReminders(false)
        if (ready(context, session)) {
            ensurePeriodic(context)
            schedule(context, REFRESH, Instant.now(), keepEarlier = true)
        }
    }

    fun onCalendar(context: Context, session: Session, bytes: ByteArray) = synchronized(SessionStore.lock) {
        if (!ready(context, session)) return@synchronized
        // Reuse the web view's successful GET rather than causing additional provider calendar reads.
        val next = nextCalendarCheck(JSONObject(bytes.toString(Charsets.UTF_8)), Instant.now())
        if (next != null) schedule(context, CALENDAR, next)
        else jobs(context).cancel(CALENDAR)
    }

    fun snapshot(context: Context): Pair<Session, String>? = synchronized(SessionStore.lock) {
        if (!allowed(context)) return@synchronized null
        val store = SessionStore(context)
        if (store.suspended()) return@synchronized null
        val optIn = store.reminders().optIn ?: return@synchronized null
        val session = store.load() ?: return@synchronized null
        session to optIn
    }

    fun deliver(context: Context, session: Session, optIn: String, inbox: JSONObject,
                settings: JSONObject, active: () -> Boolean) {
        val items = inboxReminders(inbox)
        synchronized(SessionStore.lock) {
            val store = SessionStore(context)
            if (!active() || store.suspended() || !allowed(context) || !session.matches(store.load())) return
            val state = store.reminders()
            if (state.optIn != optIn) return
            val now = Instant.now()
            val trimmed = state.prune(now)
            val pending = trimmed.pending(items, now)
            val until = quietUntil(settings, now)
            if (pending.isNotEmpty() && until != null) schedule(context, QUIET_END, until)
            val posting = if (until == null) pending else emptyList()
            // Disk first: an interrupted OS post may be missed, but must not ring twice on retry.
            val next = trimmed.copy(seen = trimmed.seen + posting.associate { it.id to it.at })
            if (next != state) store.saveReminders(next)
            posting.forEach { post(context, it.id) }
        }
    }

    private fun ready(context: Context, session: Session): Boolean {
        val store = SessionStore(context)
        return !store.suspended() && allowed(context) && store.reminders().optIn != null && session.matches(store.load())
    }

    private fun job(context: Context, id: Int) = JobInfo.Builder(id, ComponentName(context, ReminderJobService::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY).setPersisted(true)

    private fun ensurePeriodic(context: Context) {
        val jobs = jobs(context)
        if (jobs.getPendingJob(PERIODIC) == null) {
            check(jobs.schedule(job(context, PERIODIC).setPeriodic(JobInfo.getMinPeriodMillis()).build()) == JobScheduler.RESULT_SUCCESS)
        }
    }

    private fun schedule(context: Context, id: Int, at: Instant, keepEarlier: Boolean = false) {
        val jobs = jobs(context)
        val ms = at.toEpochMilli()
        val existing = jobs.getPendingJob(id)?.extras?.getLong("at")
        if (existing == ms || (keepEarlier && existing != null && existing <= ms)) return
        val extras = PersistableBundle().apply { putLong("at", ms) }
        jobs.schedule(job(context, id).setMinimumLatency((ms - System.currentTimeMillis()).coerceAtLeast(0))
            .setExtras(extras).build())
    }

    private fun post(context: Context, id: String) {
        val intent = Intent(context, CompanionActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or
            Intent.FLAG_ACTIVITY_CLEAR_TOP or Intent.FLAG_ACTIVITY_SINGLE_TOP)
        val open = PendingIntent.getActivity(context, 0, intent, PendingIntent.FLAG_IMMUTABLE)
        val notification = Notification.Builder(context, CHANNEL).setSmallIcon(android.R.drawable.ic_popup_reminder)
            .setContentTitle("Tars reminder").setContentText("Open Tars to view your Inbox.")
            .setVisibility(Notification.VISIBILITY_SECRET).setShowWhen(false).setAutoCancel(true)
            .setOnlyAlertOnce(true).setContentIntent(open).build()
        manager(context).notify(id, NOTICE, notification)
    }

    private fun cancel(context: Context) {
        listOf(PERIODIC, REFRESH, CALENDAR, QUIET_END).forEach { jobs(context).cancel(it) }
        // Include notifications already enqueued by Android but not yet visible.
        manager(context).cancelAll()
    }
}
