package com.saccolabs.tars

import android.app.Activity
import android.app.AlertDialog
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import java.security.MessageDigest
import java.util.concurrent.TimeUnit
import okhttp3.OkHttpClient
import okhttp3.Request
import org.json.JSONArray
import org.json.JSONObject

private const val REPO = "agustinsacco/tars"
private const val PAGE_SIZE = 25

internal data class AndroidUpdate(val build: Int, val notes: String) {
    // Do not open a URL supplied by the host, a web message or the release body.
    val download get() = "https://github.com/$REPO/releases/download/android-$build/tars.apk"
}

internal fun androidUpdate(releases: List<JSONObject>, installed: Int, signer: String): AndroidUpdate? {
    val pattern = Regex("android-([1-9][0-9]{0,9})")
    val (build, release) = releases.mapNotNull { release ->
        if (release.getBoolean("draft") || release.getBoolean("prerelease")) return@mapNotNull null
        val match = pattern.matchEntire(release.getString("tag_name")) ?: return@mapNotNull null
        match.groupValues[1].toInt() to release
    }.maxByOrNull { it.first } ?: error("No stable release found")
    if (build <= installed) return null
    val body = release.getString("body").replace("\r\n", "\n")
    require(body.substringBefore('\n') == "Android signer SHA-256: $signer")
    val update = AndroidUpdate(build, body.substringAfter('\n', "").trim().take(2000))
    val assets = release.getJSONArray("assets")
    check((0 until assets.length()).any {
        val asset = assets.getJSONObject(it)
        asset.getString("name") == "tars.apk" && asset.getString("state") == "uploaded" &&
            asset.getString("browser_download_url") == update.download
    })
    return update
}

internal object AndroidUpdates {
    private val client = OkHttpClient.Builder().followRedirects(false).followSslRedirects(false)
        .callTimeout(12, TimeUnit.SECONDS).build()
    private var dialog = java.lang.ref.WeakReference<AlertDialog>(null)

    // Show a native prompt before any public request, even if triggered by the pinned page.
    @Suppress("DEPRECATION")
    fun show(activity: Activity) {
        if (activity.isFinishing || activity.isDestroyed || dialog.get()?.isShowing == true) return
        if (activity.packageName != "com.saccolabs.tars") return
        val pm = activity.packageManager
        val info = pm.getPackageInfo(activity.packageName, if (Build.VERSION.SDK_INT >= 28)
            PackageManager.GET_SIGNING_CERTIFICATES else PackageManager.GET_SIGNATURES)
        val installed = info.versionCode
        val prompt = AlertDialog.Builder(activity).setTitle("TARS Android · build $installed")
            .setMessage("Check GitHub for an update? Your pairing and conversation stay private.")
            .setNegativeButton("Cancel", null).setPositiveButton("Check", null).create()
        dialog = java.lang.ref.WeakReference(prompt)
        prompt.setOnDismissListener { if (dialog.get() === prompt) dialog.clear() }
        prompt.show()
        val button = prompt.getButton(AlertDialog.BUTTON_POSITIVE)
        button.setOnClickListener {
            button.isEnabled = false
            prompt.setMessage("Checking GitHub…")
            val task = Thread {
                val result = runCatching {
                    val signatures = if (Build.VERSION.SDK_INT >= 28) info.signingInfo?.apkContentsSigners else info.signatures
                    val signer = MessageDigest.getInstance("SHA-256").digest(checkNotNull(signatures).single().toByteArray())
                        .joinToString("") { "%02x".format(it) }
                    val releases = mutableListOf<JSONObject>()
                    for (page in 1..3) {
                        if (Thread.currentThread().isInterrupted) return@Thread
                        val request = Request.Builder()
                            .url("https://api.github.com/repos/$REPO/releases?per_page=$PAGE_SIZE&page=$page")
                            .header("User-Agent", "Tars-Android").build()
                        val entries = client.newCall(request).execute().use {
                            check(it.isSuccessful)
                            JSONArray(checkNotNull(it.body).readLimited(2 * 1024 * 1024L).toString(Charsets.UTF_8))
                        }
                        for (i in 0 until entries.length()) releases.add(entries.getJSONObject(i))
                        if (entries.length() < PAGE_SIZE || releases.any {
                            it.optString("tag_name").startsWith("android-") && !it.optBoolean("prerelease") && !it.optBoolean("draft")
                        }) break
                    }
                    androidUpdate(releases, installed, signer)
                }
                activity.runOnUiThread {
                    if (activity.isDestroyed || activity.isFinishing || !prompt.isShowing) return@runOnUiThread
                    prompt.getButton(AlertDialog.BUTTON_NEGATIVE).text = "Close"
                    val update = result.getOrNull()
                    if (update == null) {
                        button.visibility = android.view.View.GONE
                        prompt.setMessage(if (result.isSuccess) "You're up to date." else
                            "Could not verify an Android release. Keep this app installed and try again later.")
                    } else {
                        prompt.setTitle("Update to build ${update.build}")
                        prompt.setMessage("${update.notes}\n\nDownload the APK in your browser, then open it and choose Update. Do not uninstall TARS.")
                        button.text = "Download update"
                        button.isEnabled = true
                        button.setOnClickListener {
                            try {
                                activity.startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(update.download)))
                                prompt.dismiss()
                            } catch (_: Exception) {
                                prompt.setMessage("No browser could open the download.")
                            }
                        }
                    }
                }
            }
            prompt.setOnDismissListener { task.interrupt(); if (dialog.get() === prompt) dialog.clear() }
            task.start()
        }
    }
}
