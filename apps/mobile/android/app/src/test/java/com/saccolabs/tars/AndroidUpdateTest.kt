package com.saccolabs.tars

import org.json.JSONArray
import org.json.JSONObject
import org.junit.Assert.*
import org.junit.Test

class AndroidUpdateTest {
    private val signer = "a".repeat(64)
    private fun release(n: Int) = JSONObject()
        .put("tag_name", "android-$n").put("draft", false).put("prerelease", false)
        .put("body", "Android signer SHA-256: $signer\r\n\r\nBetter camera")
        .put("assets", JSONArray().put(JSONObject().put("name", "tars.apk").put("state", "uploaded")
            .put("browser_download_url", "https://github.com/agustinsacco/tars/releases/download/android-$n/tars.apk")))

    @Test fun newerStableOnly() {
        val releases = listOf(release(9), release(10), release(11).put("draft", true),
            release(12).put("prerelease", true), release(13).put("tag_name", "v1.55.0"))
        assertEquals(AndroidUpdate(10, "Better camera"), androidUpdate(releases, 9, signer))
        assertNull(androidUpdate(releases, 10, signer))
        assertNull(androidUpdate(releases, 11, signer))
    }

    @Test fun refusesChangedIdentityOrMissingRelease() {
        assertThrows(Exception::class.java) { androidUpdate(listOf(release(11)), 10, "b".repeat(64)) }
        assertThrows(Exception::class.java) { androidUpdate(emptyList(), 10, signer) }
    }

    @Test fun neverUsesArbitraryAssetUrlsOrOlderFallbacks() {
        val newer = release(12)
        newer.getJSONArray("assets").getJSONObject(0).put("browser_download_url", "https://example.org/tars.apk")
        assertThrows(Exception::class.java) { androidUpdate(listOf(release(11), newer), 10, signer) }
    }
}
