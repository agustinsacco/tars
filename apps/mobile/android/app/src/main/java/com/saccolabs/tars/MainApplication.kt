package com.saccolabs.tars

import android.app.Activity
import android.app.Application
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
        loadReactNative(this)
    }
}

class MainActivity : ReactActivity() {
    override fun getMainComponentName() = "Tars"
    override fun createReactActivityDelegate() =
        DefaultReactActivityDelegate(this, mainComponentName, fabricEnabled)

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        privateWindow()
    }
}

internal fun Activity.privateWindow() {
    window.addFlags(WindowManager.LayoutParams.FLAG_SECURE)
    WindowCompat.setDecorFitsSystemWindows(window, false)
    val content = checkNotNull(findViewById<View>(android.R.id.content))
    ViewCompat.setOnApplyWindowInsetsListener(content) { view, insets ->
        val padding = insets.getInsets(WindowInsetsCompat.Type.systemBars() or
            WindowInsetsCompat.Type.displayCutout() or WindowInsetsCompat.Type.ime())
        view.setPadding(padding.left, padding.top, padding.right, padding.bottom)
        insets
    }
}
