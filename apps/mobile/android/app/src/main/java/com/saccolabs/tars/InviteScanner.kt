package com.saccolabs.tars

import android.animation.ValueAnimator
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.view.Gravity
import android.view.HapticFeedbackConstants
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.journeyapps.barcodescanner.CaptureActivity
import com.journeyapps.barcodescanner.DecoratedBarcodeView

// CaptureActivity owns permission requests, camera shutdown and one-shot QR decoding.
class InviteScanner : CaptureActivity() {
    private val orange = Color.rgb(255, 127, 24)
    private fun dp(n: Int) = (resources.displayMetrics.density * n).toInt()
    private lateinit var sweep: ValueAnimator

    override fun initializeContent(): DecoratedBarcodeView {
        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.rgb(8, 8, 9))
        }
        fun title(label: String, size: Float, color: Int) = TextView(this).apply {
            text = label
            textSize = size
            gravity = Gravity.CENTER
            setTextColor(color)
            setPadding(dp(12), dp(5), dp(12), dp(5))
        }
        root.addView(title("TARS   /   PAIR PHONE", 13f, orange).apply {
            typeface = Typeface.MONOSPACE
            letterSpacing = 0.13f
        })
        root.addView(title("Center the invite QR code", 19f, Color.WHITE))
        val camera = DecoratedBarcodeView(this)
        camera.statusView?.visibility = View.GONE
        camera.viewFinder.setLaserVisibility(false)
        camera.viewFinder.setMaskColor(0x99000000.toInt())
        val frame = object : View(this) {
            val pen = Paint(Paint.ANTI_ALIAS_FLAG).apply { color = orange }
            var progress = 0.5f
            override fun onDraw(canvas: Canvas) {
                val rect = camera.barcodeView.framingRect ?: return
                val length = minOf(dp(26), rect.width()/5, rect.height()/5).toFloat()
                pen.strokeWidth = dp(3).toFloat()
                pen.alpha = 255
                for (x in listOf(rect.left, rect.right)) {
                    for (y in listOf(rect.top, rect.bottom)) {
                        val a = x.toFloat()
                        val b = y.toFloat()
                        canvas.drawLine(a, b, a + (if (x == rect.left) length else -length), b, pen)
                        canvas.drawLine(a, b, a, b + (if (y == rect.top) length else -length), pen)
                    }
                }
                pen.alpha = 165
                pen.strokeWidth = dp(1).toFloat()
                val y = rect.top + rect.height() * (0.06f + progress * 0.88f)
                canvas.drawLine(rect.left.toFloat(), y, rect.right.toFloat(), y, pen)
            }
        }
        camera.barcodeView.addOnLayoutChangeListener { _, _, _, _, _, _, _, _, _ -> frame.invalidate() }
        sweep = ValueAnimator.ofFloat(0f, 1f).apply {
            duration = 1700
            repeatMode = ValueAnimator.REVERSE
            repeatCount = ValueAnimator.INFINITE
            addUpdateListener {
                frame.progress = it.animatedValue as Float
                frame.invalidate()
            }
        }
        root.addView(FrameLayout(this).apply {
            addView(camera)
            addView(frame)
        }, LinearLayout.LayoutParams(-1, 0, 1f))
        val controls = LinearLayout(this).apply {
            setPadding(dp(8), dp(8), dp(8), dp(8))
            gravity = Gravity.CENTER
        }
        fun action(label: String, tap: (Button) -> Unit): Button {
            val button = Button(this).apply {
                text = label
                isAllCaps = false
                textSize = 15f
                minHeight = dp(52)
                setTextColor(Color.WHITE)
                background = GradientDrawable().apply {
                    setColor(Color.rgb(32, 32, 35))
                    cornerRadius = dp(14).toFloat()
                }
                setOnClickListener {
                    performHapticFeedback(HapticFeedbackConstants.VIRTUAL_KEY)
                    tap(this)
                }
            }
            controls.addView(button, LinearLayout.LayoutParams(0, -2, 1f).apply {
                setMargins(dp(4), 0, dp(4), 0)
            })
            return button
        }
        action("Cancel") { finish() }
        if (packageManager.hasSystemFeature(PackageManager.FEATURE_CAMERA_FLASH)) {
            var lit = false
            val light = action("Light on") {
                if (lit) camera.setTorchOff() else camera.setTorchOn()
            }
            camera.setTorchListener(object : DecoratedBarcodeView.TorchListener {
                override fun onTorchOn() {
                    lit = true
                    light.text = "Light off"
                    light.setTextColor(orange)
                }
                override fun onTorchOff() {
                    lit = false
                    light.text = "Light on"
                    light.setTextColor(Color.WHITE)
                }
            })
        }
        action("Enter code") {
            setResult(RESULT_FIRST_USER)
            finish()
        }.setTextColor(orange)
        root.addView(controls)
        setContentView(root)
        applyContentInsets()
        return camera
    }

    override fun onResume() {
        super.onResume()
        if (ValueAnimator.areAnimatorsEnabled()) sweep.start()
    }

    override fun onPause() {
        sweep.cancel()
        super.onPause()
    }
}
