package com.saccolabs.tars

import java.time.Duration
import java.time.Instant
import java.time.LocalTime
import java.time.ZoneId
import org.json.JSONObject

private val occurrenceId = Regex("task:[a-f0-9]{64}")
private val nativeStates = setOf("delivered", "delivery-failed", "delivery-unknown")
private val catchUp = Duration.ofHours(24)

internal data class ReminderOccurrence(val id: String, val at: Instant)

internal data class ReminderState(
    val optIn: String? = null,
    val floor: Instant = Instant.EPOCH,
    val seen: Map<String, Instant> = emptyMap()
) {
    fun enable(id: String, now: Instant) = copy(optIn = id, floor = maxOf(floor, now))
    fun prune(now: Instant): ReminderState {
        val cutoff = maxOf(floor, now.minus(catchUp))
        return copy(floor = cutoff, seen = seen.filterValues { it > cutoff })
    }

    fun pending(items: List<ReminderOccurrence>, now: Instant) = if (optIn == null) emptyList()
        else items.filter { it.at > floor && it.at <= now && it.id !in seen }.distinctBy { it.id }

    fun encode() = JSONObject().put("optIn", optIn ?: JSONObject.NULL).put("floor", floor.toString())
        .put("seen", JSONObject().apply { seen.forEach { (id, at) -> put(id, at.toString()) } })

    companion object {
        fun decode(data: JSONObject): ReminderState {
            val seen = data.getJSONObject("seen")
            return ReminderState(if (data.isNull("optIn")) null else data.getString("optIn"),
                Instant.parse(data.getString("floor")),
                seen.keys().asSequence().associateWith { Instant.parse(seen.getString(it)) })
        }
    }
}

/** Only the host's explicit marker establishes that a settled Inbox item is a notify reminder. */
internal fun inboxReminders(inbox: JSONObject): List<ReminderOccurrence> {
    val items = inbox.getJSONArray("items")
    return (0 until items.length()).mapNotNull { index ->
        val item = items.optJSONObject(index) ?: return@mapNotNull null
        val id = item.optString("id")
        if (item.opt("reminder") != true || item.optString("state") !in nativeStates || !occurrenceId.matches(id)) {
            return@mapNotNull null
        }
        instant(item.optString("at"))?.let { ReminderOccurrence(id, it) }
    }
}

/** Calendar is a wake-up hint only; its tasks never directly cause a notification. */
internal fun nextCalendarCheck(calendar: JSONObject, now: Instant): Instant? {
    val tasks = calendar.getJSONArray("tasks")
    return (0 until tasks.length()).mapNotNull { index ->
        val task = tasks.optJSONObject(index) ?: return@mapNotNull null
        if (task.opt("enabled") != true || task.optString("kind") != "reminder" ||
            task.optString("mode") != "notify") return@mapNotNull null
        instant(task.optString("nextRun"))?.takeIf { it > now }?.plusSeconds(65)
    }.minOrNull()
}

internal fun quietUntil(settings: JSONObject, now: Instant): Instant? {
    if (!(settings.get("quiet") as Boolean)) return null
    val local = now.atZone(ZoneId.of(settings.getString("zone")))
    val morning = LocalTime.of(7, 0)
    val date = when {
        local.toLocalTime() >= LocalTime.of(22, 0) -> local.toLocalDate().plusDays(1)
        local.toLocalTime() < morning -> local.toLocalDate()
        else -> return null
    }
    return date.atTime(morning).atZone(local.zone).toInstant()
}

private fun instant(value: String): Instant? = runCatching { Instant.parse(value) }.getOrNull()
