package com.saccolabs.tars

import org.junit.Assert.*
import org.junit.Test

class CompanionLifecycleTest {
    private fun connected(allowScreenshots: Boolean = false) = CompanionLifecycle(allowScreenshots).apply {
        resume()
        assertTrue(verify(generation))
        rendered()
        assertTrue(visible)
    }

    @Test fun screenshotsRequireExplicitConsentAndAVisibleVerifiedDocument() {
        assertTrue(connected().secure)
        val page = CompanionLifecycle(allowScreenshots = true)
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

    @Test fun connectedPageOptInRequiresAVisibleVerifiedDocumentAndSurvivesWarmReturn() {
        val page = CompanionLifecycle()
        assertFalse(page.allowScreenshots())
        page.resume()
        page.verify(page.generation)
        assertFalse(page.allowScreenshots())
        assertTrue(page.secure)
        page.rendered()
        assertTrue(page.allowScreenshots())
        assertFalse(page.secure)
        page.confirmInterrupt(page.pause())
        assertTrue(page.secure)
        assertTrue(page.stop(externalPicker = false, micPending = false))
        page.resume()
        assertTrue(page.secure)
        assertTrue(page.verify(page.generation))
        assertFalse(page.secure)
        page.discard()
        assertTrue(page.secure)
    }

    @Test fun warmReturnRequiresFreshVerificationEvenForAnInterruptedPicker() {
        for (picker in listOf(true, false)) {
            val page = connected(allowScreenshots = true)
            val prior = page.generation
            val pause = page.pause()
            if (!picker) page.confirmInterrupt(pause)
            assertTrue(page.stop(externalPicker = picker, micPending = false))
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
        val page = connected(allowScreenshots = true)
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
