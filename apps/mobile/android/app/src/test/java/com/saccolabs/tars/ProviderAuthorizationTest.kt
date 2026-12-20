package com.saccolabs.tars

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ProviderAuthorizationTest {
    private val origin = "https://studio.example.ts.net:7820"
    private val query = "?state=test&response_type=code&client_id=id&code_challenge=test&code_challenge_method=S256&redirect_uri=https%3A%2F%2Fstudio.example.ts.net%3A7820%2Foauth-return"
    private val google = "https://accounts.google.com/o/oauth2/v2/auth"

    @Test fun authorizationIsBoundToThePairedHost() {
        assertTrue(isProviderAuthorization(google + query, origin))
        assertTrue(isProviderAuthorization("https://login.microsoftonline.com/consumers/oauth2/v2.0/authorize" + query, origin))
        for (bad in listOf(
            google.replace("https:", "http:") + query,
            google.replace("google.com", "google.com.example") + query,
            google.replace("accounts.", "user@accounts.") + query,
            google + query + "&redirect_uri=https://different.test",
            google + query + "#fragment",
            google + query.replace("7820", "7821"),
            google + query.replace("S256", "plain"),
            google + query.replace("state=test", "other=test"),
            google + "/other" + query
        )) assertFalse(isProviderAuthorization(bad, origin))
    }
}
