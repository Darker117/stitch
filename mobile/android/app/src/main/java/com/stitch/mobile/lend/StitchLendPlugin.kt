package com.stitch.mobile.lend

import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import com.stitch.mobile.BuildConfig
import org.json.JSONArray

/**
 * `StitchLend`: lending this phone's memory to the PC's text engine (StitchLendService). Contract: src/lend/native.ts.
 *  - `configure({ enabled, urls, token, id, pcName, name })`: saves what the service needs and starts / stops it.
 *  - `status()`: supported (the processor can run the lending build), enabled, the link's state (linked / waiting /
 *    unpaired / stopped), the PC address, the llama.cpp build it lends with.
 *  - event `state`.
 */
@CapacitorPlugin(name = "StitchLend")
class StitchLendPlugin : Plugin() {
    override fun load() {
        StitchLendService.listener = { s, base -> notifyListeners("state", JSObject().put("state", s).put("base", base)) }
    }

    @PluginMethod
    fun configure(call: PluginCall) {
        val enabled = call.getBoolean("enabled", false) == true
        val p = StitchLendService.prefs(context).edit()
        p.putBoolean("enabled", enabled)
        call.getArray("urls")?.let { p.putString("urls", JSONArray(it.toList<String>()).toString()) }
        call.getString("token")?.let { p.putString("token", it) }
        call.getString("id")?.let { p.putString("id", it) }
        call.getString("pcName")?.let { p.putString("pcName", it) }
        call.getString("name")?.let { p.putString("name", it) }
        p.apply()
        val started = if (enabled && StitchLendService.supported()) StitchLendService.start(context) else { StitchLendService.stop(context); false }
        call.resolve(status().put("started", started))
    }

    @PluginMethod
    fun status(call: PluginCall) = call.resolve(status())

    private fun status(): JSObject {
        val prefs = StitchLendService.prefs(context)
        return JSObject()
            .put("supported", StitchLendService.supported())
            .put("enabled", StitchLendService.enabled(context))
            .put("state", StitchLendService.lastState)
            .put("base", StitchLendService.lastBase)
            .put("id", prefs.getString("id", null))
            .put("pcName", prefs.getString("pcName", null))
            .put("build", BuildConfig.LLAMA_RPC_TAG)
    }
}
