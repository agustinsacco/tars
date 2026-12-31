package com.saccolabs.tars

import org.junit.Assert.*
import org.junit.Test

class CompanionLifecycleTest {
    private fun connected() = CompanionLifecycle().apply {
        resume()
        assertTrue(verify(generation))
        rendered()
        assertTrue(visible)
    }

    @Test fun screenshotsAreAutomaticOnlyWhileResumedVerifiedAndRendered() {
        val page = CompanionLifecycle()
        assertTrue(page.secure)
        page.resume()
        assertTrue(page.secure)
        page.verify(page.generation)
        assertTrue(page.secure)
        page.rendered()
        assertFalse(page.secure)
        page.pause()
        assertTrue(page.secure)
        page.resume()
        assertFalse(page.secure)
        page.discard()
        assertTrue(page.secure)
    }

    @Test fun finishingALoadWhilePausedKeepsScreenshotsBlockedUntilResume() {
        val page = CompanionLifecycle()
        page.resume()
        page.pause()
        assertTrue(page.verify(page.generation))
        page.rendered()
        assertTrue(page.secure)
        page.resume()
        assertFalse(page.secure)
    }

    @Test fun warmReturnRequiresFreshVerificationEvenForAnInterruptedPicker() {
        for (picker in listOf(true, false)) {
            val page = connected()
            val prior = page.generation
            val pause = page.pause()
            if (!picker) page.confirmInterrupt(pause)
            assertTrue(page.stop(externalPicker = picker, micPending = false))
            assertTrue(page.secure)
            page.resume()
            assertFalse(page.verify(prior))
            assertFalse(page.visible)
            assertTrue(page.secure)
            assertTrue(page.verify(page.generation))
            assertTrue(page.visible)
            assertFalse(page.secure)
        }
    }

    @Test fun staleInterruptOrOutstandingMicrophoneForcesColdReopen() {
        val page = connected()
        val first = page.pause()
        page.resume()
        page.pause()
        page.confirmInterrupt(first)
        assertFalse(page.stop(externalPicker = false, micPending = false))
        assertFalse(page.ready)

        val permission = connected()
        permission.confirmInterrupt(permission.pause())
        assertFalse(permission.stop(externalPicker = false, micPending = true))
        assertFalse(permission.ready)
    }

    @Test fun rendererLossAndIncompleteLoadsCannotBeRevealedByLateCallbacks() {
        val page = connected()
        val attempt = page.generation
        page.discard()
        page.rendered()
        assertFalse(page.verify(attempt))
        assertFalse(page.visible)
        assertTrue(page.secure)
        page.verify(page.generation)
        page.confirmInterrupt(page.pause())
        assertFalse(page.stop(externalPicker = false, micPending = false))
    }
}
