package com.saccolabs.tars

import java.net.URI
import okhttp3.HttpUrl.Companion.toHttpUrl

/** Only hand an OAuth code request for this paired host to the system browser. */
internal fun isProviderAuthorization(input: String, origin: String): Boolean = runCatching {
    require(input.length <= 8192)
    val uri = URI(input)
    require(uri.scheme == "https" && uri.rawFragment == null && uri.rawUserInfo == null)
    require(uri.rawAuthority + uri.rawPath in setOf(
        "accounts.google.com/o/oauth2/v2/auth",
        "login.microsoftonline.com/consumers/oauth2/v2.0/authorize"
    ))
    val url = input.toHttpUrl()
    fun single(name: String) = url.queryParameterValues(name).singleOrNull()
    single("response_type") == "code" && single("redirect_uri") == "$origin/oauth-return" &&
        single("code_challenge_method") == "S256" && !single("code_challenge").isNullOrBlank() &&
        !single("state").isNullOrBlank() && !single("client_id").isNullOrBlank()
}.getOrDefault(false)
