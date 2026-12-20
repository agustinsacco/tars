package com.saccolabs.tars

/** UI-thread state. WebView and host verification workers only read the volatile gates. */
internal class CompanionLifecycle(allowScreenshots: Boolean = false) {
    private var screenshots = allowScreenshots
    @Volatile var verified = false
        private set
    var resumed = false
        private set
    var ready = false
        private set
    @Volatile var generation = 0
        private set
    private var pauseId = 0
    private var interrupted = false

    val visible get() = resumed && verified && ready
    val secure get() = !screenshots || !visible

    // A warned opt-in from the connected page lasts until this Activity finishes, like the launcher's.
    fun allowScreenshots(): Boolean {
        if (!visible) return false
        screenshots = true
        return true
    }

    fun verify(attempt: Int): Boolean {
        if (attempt != generation) return false
        verified = true
        return true
    }

    fun rendered() {
        if (verified) ready = true
    }

    fun resume() {
        resumed = true
        interrupted = false
    }

    fun pause(): Int {
        resumed = false
        return ++pauseId
    }

    fun confirmInterrupt(id: Int) {
        if (!resumed && id == pauseId) interrupted = true
    }

    // An external picker already waited for a successful interrupt before launching.
    fun stop(externalPicker: Boolean, micPending: Boolean): Boolean {
        val retain = ready && !micPending && (interrupted || externalPicker)
        discard()
        ready = retain
        return retain
    }

    fun discard() {
        generation++
        verified = false
        resumed = false
        ready = false
        interrupted = false
        pauseId++
    }
}
