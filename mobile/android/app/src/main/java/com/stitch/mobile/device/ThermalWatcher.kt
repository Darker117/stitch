package com.stitch.mobile.device

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.appcompat.app.AppCompatActivity
import com.getcapacitor.JSObject

/**
 * How warm the phone is, as Android reports it: the thermal status (0 none … 6 shutdown, Android 10+) and the
 * thermal headroom forecast for the next 10 s (1.0 = it starts throttling there, Android 11+). The page cools itself
 * down from these (`src/device/thermal.ts`): ambient motion rests, the glass blurs less, frames drop to 60 Hz.
 */
class ThermalWatcher(private val context: Context, private val onChange: (JSObject) -> Unit) {
    private val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
    private val main = Handler(Looper.getMainLooper())
    private var listener: PowerManager.OnThermalStatusChangedListener? = null
    @Volatile private var last: JSObject? = null
    private var polling = false

    fun status(): JSObject {
        val o = JSObject()
        o.put("status", if (Build.VERSION.SDK_INT >= 29) pm.currentThermalStatus else 0)
        if (Build.VERSION.SDK_INT >= 30) {
            val h = pm.getThermalHeadroom(10)
            if (!h.isNaN()) o.put("headroom", h.toDouble())
        }
        o.put("powerSave", pm.isPowerSaveMode)
        return o
    }

    /** Status changes as they come, and the headroom every 20 s while the app is on screen. */
    fun start() {
        if (Build.VERSION.SDK_INT >= 29 && listener == null) {
            val l = PowerManager.OnThermalStatusChangedListener { report() }
            pm.addThermalStatusListener(context.mainExecutor, l)
            listener = l
        }
        if (!polling) {
            polling = true
            main.post(tick)
        }
    }

    fun stop() {
        polling = false
        main.removeCallbacks(tick)
    }

    private val tick: Runnable = object : Runnable {
        override fun run() {
            if (!polling) return
            report()
            main.postDelayed(this, 20_000)
        }
    }

    private fun report() {
        val s = try { status() } catch (_: Throwable) { return }
        val prev = last
        // Only what changes something: the status, power saving, or headroom moving by a tenth.
        val changed = prev == null || prev.optInt("status") != s.optInt("status") || prev.optBoolean("powerSave") != s.optBoolean("powerSave") ||
            Math.abs(prev.optDouble("headroom", 0.0) - s.optDouble("headroom", 0.0)) >= 0.1
        if (!changed) return
        last = s
        onChange(s)
    }

    /** Ask for a refresh rate (60 to cool down; 0 = the system's own choice). Call on the main thread. */
    fun frameRate(activity: AppCompatActivity, fps: Float) {
        val w = activity.window
        val attrs = w.attributes
        attrs.preferredRefreshRate = fps
        if (Build.VERSION.SDK_INT >= 23) {
            val display = if (Build.VERSION.SDK_INT >= 30) activity.display else @Suppress("DEPRECATION") activity.windowManager.defaultDisplay
            val modes = display?.supportedModes ?: emptyArray()
            val cur = display?.mode
            attrs.preferredDisplayModeId = if (fps <= 0f || cur == null) 0 else
                modes.filter { it.physicalWidth == cur.physicalWidth && it.physicalHeight == cur.physicalHeight }.minByOrNull { Math.abs(it.refreshRate - fps) }?.modeId ?: 0
        }
        w.attributes = attrs
    }
}
