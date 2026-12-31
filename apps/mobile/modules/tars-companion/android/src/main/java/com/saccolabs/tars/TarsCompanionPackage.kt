package com.saccolabs.tars

import android.app.Activity
import android.app.Application
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.ReactActivity
import expo.modules.core.interfaces.ApplicationLifecycleListener
import expo.modules.core.interfaces.Package

/** Expo finds this class by its name and runs the listener before the first activity opens. */
class TarsCompanionPackage : Package {
    override fun createApplicationLifecycleListeners(context: Context): List<ApplicationLifecycleListener> =
        listOf(object : ApplicationLifecycleListener {
            override fun onCreate(application: Application) =
                application.registerActivityLifecycleCallbacks(ActivityRules)
        })
}

private object ActivityRules : Application.ActivityLifecycleCallbacks {
    override fun onActivityCreated(activity: Activity, state: Bundle?) {
        // Protect every activity, including the QR scanner. Only the verified companion clears this flag on reveal.
        activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
        // A launcher tap should bring the existing task forward, not put another pairing UI on top.
        val intent = activity.intent
        if (activity is ReactActivity && !activity.isTaskRoot && intent?.action == Intent.ACTION_MAIN &&
            intent.hasCategory(Intent.CATEGORY_LAUNCHER)) activity.finish()
    }
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityResumed(activity: Activity) {}
    override fun onActivityPaused(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}
}

internal fun Activity.applyContentInsets() {
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val content = checkNotNull(findViewById<View>(android.R.id.content))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
        val padding = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
            WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
        view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
        // The viewport already excludes these edges. Do not apply them again in WebView CSS.
        WindowInsetsCompat.CONSUMED
    }
}
