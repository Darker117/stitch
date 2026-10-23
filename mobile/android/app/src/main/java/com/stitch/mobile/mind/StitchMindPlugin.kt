package com.stitch.mobile.mind

import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.PowerManager
import android.provider.Settings
import androidx.core.app.NotificationManagerCompat
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONArray

/**
 * `StitchMind`: the connection service that brings Stitch's thoughts to the phone with the app closed
 * (`StitchMindService`). Contract: src/mind/native.ts.
 *  - `configure({ enabled, endpoints, token, lastAt, name })`: saves what the service needs and starts / stops it.
 *  - `seen({ at })`: a thought the app showed itself (the service won't show it again).
 *  - `status()`: running, its state (connected / waiting / unpaired / stopped), the address it's on, whether Android
 *    may cut it (battery optimisation) and whether notifications are allowed.
 *  - `allowAlways()`: Android's own dialog to let Stitch run unrestricted, so a deep sleep doesn't cut the connection.
 *  - events `state` (the service's state) and `open` ({ path } — a tapped thought; kept until the app listens).
 */
@CapacitorPlugin(name = "StitchMind")
class StitchMindPlugin : Plugin() {
    override fun load() {
        StitchMindService.listener = { s, base -> notifyListeners("state", JSObject().put("state", s).put("base", base)) }
        opened(activity?.intent)
    }

    override fun handleOnNewIntent(intent: Intent) {
        super.handleOnNewIntent(intent)
        opened(intent)
    }

    override fun handleOnResume() {
        super.handleOnResume()
        StitchMindService.appVisible = true
    }

    override fun handleOnPause() {
        super.handleOnPause()
        StitchMindService.appVisible = false
    }

    private fun opened(intent: Intent?) {
        val path = intent?.getStringExtra(StitchMindService.EXTRA_OPEN) ?: return
        intent.removeExtra(StitchMindService.EXTRA_OPEN)
        notifyListeners("open", JSObject().put("path", path), true)
    }

    @PluginMethod
    fun configure(call: PluginCall) {
        val prefs = StitchMindService.prefs(context).edit()
        val enabled = call.getBoolean("enabled", false) == true
        prefs.putBoolean("enabled", enabled)
        call.getArray("endpoints")?.let { prefs.putString("endpoints", JSONArray(it.toList<String>()).toString()) }
        call.getString("token")?.let { prefs.putString("token", it) }
        call.getString("name")?.let { prefs.putString("name", it) }
        val at = call.getLong("lastAt") ?: 0L
        val cur = StitchMindService.prefs(context).getLong("lastAt", 0L)
        if (at > cur) prefs.putLong("lastAt", at)
        prefs.apply()
        val started = if (enabled) StitchMindService.start(context) else { StitchMindService.stop(context); false }
        call.resolve(status().put("started", started))
    }

    @PluginMethod
    fun seen(call: PluginCall) {
        val at = call.getLong("at") ?: 0L
        val prefs = StitchMindService.prefs(context)
        if (at > prefs.getLong("lastAt", 0L)) prefs.edit().putLong("lastAt", at).apply()
        call.resolve()
    }

    @PluginMethod
    fun status(call: PluginCall) = call.resolve(status())

    private fun status(): JSObject {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        return JSObject()
            .put("enabled", StitchMindService.enabled(context))
            .put("state", StitchMindService.lastState)
            .put("base", StitchMindService.lastBase)
            .put("unrestricted", pm.isIgnoringBatteryOptimizations(context.packageName))
            .put("notifications", NotificationManagerCompat.from(context).areNotificationsEnabled())
            .put("lastAt", StitchMindService.prefs(context).getLong("lastAt", 0L))
    }

    @SuppressLint("BatteryLife")
    @PluginMethod
    fun allowAlways(call: PluginCall) {
        val pm = context.getSystemService(Context.POWER_SERVICE) as PowerManager
        if (pm.isIgnoringBatteryOptimizations(context.packageName)) return call.resolve(status())
        try {
            val i = Intent(Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS, Uri.parse("package:${context.packageName}"))
            i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            context.startActivity(i)
        } catch (_: Exception) {
            try {
                context.startActivity(Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
            } catch (_: Exception) {}
        }
        call.resolve(status())
    }
}
