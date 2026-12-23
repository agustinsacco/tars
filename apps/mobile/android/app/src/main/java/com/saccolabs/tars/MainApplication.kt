package com.saccolabs.tars

import android.app.Activity
import android.app.Application
import android.content.Intent
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import com.facebook.react.PackageList
import com.facebook.react.ReactActivity
import com.facebook.react.ReactApplication
import com.facebook.react.ReactHost
import com.facebook.react.ReactNativeApplicationEntryPoint.loadReactNative
import com.facebook.react.defaults.DefaultNewArchitectureEntryPoint.fabricEnabled
import com.facebook.react.defaults.DefaultReactActivityDelegate
import com.facebook.react.defaults.DefaultReactHost.getDefaultReactHost

class MainApplication : Application(), ReactApplication {
    override val reactHost: ReactHost by lazy {
        getDefaultReactHost(this, PackageList(this).packages.apply { add(PairingPackage()) })
    }

    override fun onCreate() {
        super.onCreate()
        // Protect every activity, including the QR scanner. Only the verified companion clears this flag on reveal.
        registerActivityLifecycleCallbacks(object : Application.ActivityLifecycleCallbacks {
            override fun onActivityCreated(activity: Activity, state: Bundle?) {
                activity.window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
            }
            override fun onActivityStarted(activity: Activity) {}
            override fun onActivityResumed(activity: Activity) {}
            override fun onActivityPaused(activity: Activity) {}
            override fun onActivityStopped(activity: Activity) {}
            override fun onActivitySaveInstanceState(activity: Activity, state: Bundle) {}
            override fun onActivityDestroyed(activity: Activity) {}
        })
        loadReactNative(this)
    }
}

class MainActivity : ReactActivity() {
    override fun getMainComponentName() = "Tars"
    override fun createReactActivityDelegate() =
        DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        // A launcher tap should bring the existing task forward, not put another pairing UI on top.
        if (!isTaskRoot && intent.action == Intent.ACTION_MAIN && intent.hasCategory(Intent.CATEGORY_LAUNCHER)) {
            finish()
            return
        }
        applyContentInsets()
    }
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
