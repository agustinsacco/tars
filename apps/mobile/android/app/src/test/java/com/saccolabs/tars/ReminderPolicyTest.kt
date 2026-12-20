package com.saccolabs.tars

import java.time.Instant
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class ReminderPolicyTest {
    private val now = Instant.parse("2026-09-23T21:00:00Z")
    private fun id(digit: Char) = "task:${digit.toString().repeat(64)}"

    @Test fun inboxRequiresExplicitMarkerAndSettledNoticeState() {
        val inbox = JSONObject("""{"items":[
            {"id":"${id('a')}","kind":"notice","state":"delivered","reminder":true,"at":"$now","title":"private","detail":"private"},
            {"id":"${id('b')}","kind":"notice","state":"delivery-failed","reminder":true,"at":"$now"},
            {"id":"${id('c')}","kind":"notice","state":"delivery-unknown","reminder":true,"at":"$now"},
            {"id":"${id('d')}","kind":"notice","state":"dismissed","reminder":true,"at":"$now"},
            {"id":"${id('e')}","kind":"notice","state":"delivered","at":"$now"},
            {"id":"${id('f')}","kind":"notice","state":"delivered","reminder":"true","at":"$now"},
            {"id":"${id('0')}","kind":"notice","state":"delivered","reminder":true,"at":"tomorrow"},
            {"id":"${id('1')}","kind":"approval","state":"needs-approval","reminder":true,"at":"$now"},
            {"id":"memory-proposal","kind":"approval","state":"pending","at":"$now"}
        ]}""")
        assertEquals(listOf('a', 'b', 'c').map { ReminderOccurrence(id(it), now) }, inboxReminders(inbox))
    }

    @Test fun optInAndDurableDedupAcrossReloadsAndRecurrence() {
        val first = ReminderOccurrence(id('a'), now.minusSeconds(1))
        val repeat = ReminderOccurrence(id('b'), now)
        val history = ReminderOccurrence(id('c'), now.minusSeconds(3600))
        val future = ReminderOccurrence(id('d'), now.plusSeconds(1))
        val items = listOf(history, first, first, repeat, future)
        val off = ReminderState()
        val enabled = off.enable("initial", now.minusSeconds(2))
        assertTrue(off.pending(items, now).isEmpty())
        assertEquals(listOf(first, repeat), enabled.pending(items, now))

        val reserved = enabled.copy(seen = mapOf(first.id to first.at))
        val reloaded = ReminderState.decode(JSONObject(reserved.encode().toString()))
        assertEquals(reserved, reloaded)
        assertEquals(listOf(repeat), reloaded.pending(items, now))
        val disabled = reloaded.copy(optIn = null)
        assertTrue(disabled.pending(items, now).isEmpty())
        assertEquals(listOf(future), disabled.enable("new", now).pending(items, future.at))
    }

    @Test fun catchUpCutoffDoesNotResurrectPrunedOccurrencesIfClockMovesBack() {
        val earlier = now.minusSeconds(25 * 3600)
        val old = ReminderOccurrence(id('a'), earlier)
        val recent = ReminderOccurrence(id('b'), now.minusSeconds(3600))
        val state = ReminderState("enabled", earlier.minusSeconds(1), mapOf(old.id to old.at)).prune(now)
        assertTrue(state.seen.isEmpty())
        assertEquals(listOf(recent), state.pending(listOf(old, recent), now))
        assertTrue(state.prune(earlier).pending(listOf(old), earlier).isEmpty())
    }

    @Test fun calendarOnlyHintsForUpcomingEnabledNotifyReminders() {
        val calendar = JSONObject("""{"sources":[],"events":[{"start":"$now"}],"tasks":[
            {"id":"0","kind":"reminder","mode":"notify","enabled":true,"nextRun":"$now"},
            {"id":"1","kind":"agent","mode":"notify","enabled":true,"nextRun":"${now.plusSeconds(1)}"},
            {"id":"2","kind":"reminder","mode":"silent","enabled":true,"nextRun":"${now.plusSeconds(2)}"},
            {"id":"3","kind":"reminder","mode":"notify","enabled":false,"nextRun":"${now.plusSeconds(3)}"},
            {"id":"4","kind":"reminder","mode":"notify","enabled":true,"nextRun":"${now.plusSeconds(6)}"},
            {"id":"5","kind":"reminder","mode":"notify","enabled":true,"nextRun":"${now.plusSeconds(4)}"}
        ]}""")
        assertEquals(now.plusSeconds(69), nextCalendarCheck(calendar, now))
        assertNull(nextCalendarCheck(calendar, now.plusSeconds(6)))
    }

    @Test fun quietUsesHostZoneAcrossMidnightAndDaylightSaving() {
        val settings = JSONObject("""{"quiet":true,"zone":"America/New_York"}""")
        val evening = Instant.parse("2026-03-08T03:00:00Z") // 22:00 the previous night EST
        val morning = Instant.parse("2026-03-08T11:00:00Z") // 07:00 EDT
        assertEquals(morning, quietUntil(settings, evening))
        assertEquals(morning, quietUntil(settings, morning.minusSeconds(1)))
        assertNull(quietUntil(settings, morning))
        assertNull(quietUntil(settings.put("quiet", false), evening))
    }
}
