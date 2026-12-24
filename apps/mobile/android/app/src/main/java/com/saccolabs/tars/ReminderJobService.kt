package com.saccolabs.tars

import android.app.job.JobParameters
import android.app.job.JobService
import android.os.Handler
import android.os.Looper
import java.util.concurrent.Executors
import javax.net.ssl.SSLPeerUnverifiedException

class ReminderJobService : JobService() {
    private val worker = Executors.newSingleThreadExecutor()
    private val main = Handler(Looper.getMainLooper())
    private val running = mutableMapOf<Int, Attempt>()

    private class Attempt {
        @Volatile var stopped = false
        @Volatile var channel: CompanionTransport? = null
        fun stop() {
            stopped = true
            channel?.close()
        }
    }

    override fun onStartJob(params: JobParameters): Boolean {
        val attempt = Attempt()
        running.put(params.jobId, attempt)?.stop()
        worker.execute {
            try {
                if (!attempt.stopped) sync(attempt)
            } catch (_: Exception) {
                // No local alert from stale or unverifiable data; the next job can check again.
            } finally {
                attempt.channel?.close()
                main.post {
                    if (running[params.jobId] === attempt) {
                        running.remove(params.jobId)
                        jobFinished(params, false)
                    }
                }
            }
        }
        return true
    }

    private fun sync(attempt: Attempt) {
        val (saved, optIn) = DeviceReminders.snapshot(this) ?: return
        var session = saved
        var channel = CompanionTransport(session)
        attempt.channel = channel
        if (attempt.stopped) return
        try {
            check(channel.host.hello() == session.identity)
        } catch (_: SSLPeerUnverifiedException) {
            channel.close()
            session = renewedSession(saved)
            if (attempt.stopped) return
            SessionStore(this).renew(saved, session)
            channel = CompanionTransport(session)
            attempt.channel = channel
        }
        if (attempt.stopped) return
        try {
            // Both authenticated reads must succeed in this run. Never post from a local cache.
            val settings = channel.readReminder(ReminderRead.SETTINGS)
            val inbox = channel.readReminder(ReminderRead.INBOX)
            DeviceReminders.deliver(this, session, optIn, inbox, settings) { !attempt.stopped }
        } catch (_: PairingRejected) {
            if (!attempt.stopped) {
                DeviceReminders.pauseChecks(this, session)
                SessionStore(this).noteIssue(session, "REMINDERS")
            }
        }
    }

    override fun onStopJob(params: JobParameters): Boolean {
        running.remove(params.jobId)?.stop()
        return false // The periodic job remains eligible for its next cycle.
    }

    override fun onDestroy() {
        running.values.forEach { it.stop() }
        running.clear()
        worker.shutdownNow()
        super.onDestroy()
    }
}
