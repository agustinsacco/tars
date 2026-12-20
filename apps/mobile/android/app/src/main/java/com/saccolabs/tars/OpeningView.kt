package com.saccolabs.tars

import android.animation.ObjectAnimator
import android.animation.ValueAnimator
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import kotlin.math.roundToInt

/** Opaque until the pinned document has rendered. No prior host, draft or conversation snapshot. */
internal class OpeningView(context: Context) : LinearLayout(context) {
    private fun dp(value: Int) = (resources.displayMetrics.density * value).roundToInt()
    private val pulse: ObjectAnimator
    init {
        setBackgroundColor(Color.rgb(5, 5, 5))
        orientation = VERTICAL
        gravity = Gravity.CENTER
        contentDescription = "Opening Tars"
        isClickable = true
        addView(ImageView(context).apply {
            setImageResource(resources.getIdentifier("tars", "drawable", context.packageName))
        }, dp(96), dp(96))
        addView(TextView(context).apply {
            text = "TARS"
            textSize = 17f
            setTextColor(Color.rgb(228, 228, 231))
            typeface = Typeface.DEFAULT_BOLD
            letterSpacing = 0.27f
            setPadding(dp(5), dp(16), 0, dp(22))
        })
        val bar = FrameLayout(context).apply { setBackgroundColor(Color.rgb(41, 41, 44)) }
        val accent = View(context).apply { setBackgroundColor(Color.rgb(251, 146, 60)) }
        bar.addView(accent, dp(40), dp(2))
        addView(bar, dp(88), dp(2))
        pulse = ObjectAnimator.ofFloat(accent, View.TRANSLATION_X, 0f, dp(48).toFloat()).apply {
            duration = 1250
            repeatCount = ValueAnimator.INFINITE
            repeatMode = ValueAnimator.REVERSE
        }
    }
    override fun onAttachedToWindow() {
        super.onAttachedToWindow()
        if (ValueAnimator.areAnimatorsEnabled()) pulse.start()
    }
    override fun onDetachedFromWindow() {
        pulse.cancel()
        super.onDetachedFromWindow()
    }
}
