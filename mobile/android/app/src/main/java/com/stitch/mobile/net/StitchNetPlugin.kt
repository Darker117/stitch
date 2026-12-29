package com.stitch.mobile.net

import android.content.Context
import android.net.ConnectivityManager
import android.net.LinkProperties
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.wifi.WifiNetworkSpecifier
import android.os.Build
import android.util.Log
import com.getcapacitor.JSArray
import com.getcapacitor.JSObject
import com.getcapacitor.Plugin
import com.getcapacitor.PluginCall
import com.getcapacitor.PluginMethod
import com.getcapacitor.annotation.CapacitorPlugin
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetAddress
import java.net.SocketTimeoutException
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicBoolean

/**
 * `StitchNet`: reaching the PC without the internet. Contract: src/bridge/net.ts.
 *  - `state`: the phone's networks — which one apps use by default, whether Wi-Fi has internet, what the app is bound to.
 *  - `bindWifi`: Wi-Fi without internet while mobile data is the default network — Android sends everything (the PC's
 *    LAN address included) over mobile data, so the app binds its traffic (WebView included) to the Wi-Fi.
 *  - `find`: UDP broadcast on the local networks for the paired PC (its address may have changed; `beacon.ts` on the PC).
 *  - `joinDirect` / `leaveDirect`: the PC's own Wi-Fi network (`direct.ts` on the PC), joined as a local-only network
 *    for this app (WifiNetworkSpecifier, Android 10+: the system asks the user once), and the app bound to it.
 */
@CapacitorPlugin(name = "StitchNet")
class StitchNetPlugin : Plugin() {
    private lateinit var cm: ConnectivityManager
    private val io = Executors.newCachedThreadPool()

    /** What the app's traffic is bound to: none (Android's default network), the Wi-Fi, or the PC's direct network. */
    @Volatile private var boundKind = "none"
    @Volatile private var bound: Network? = null
    @Volatile private var direct: Network? = null
    @Volatile private var directSsid: String? = null
    @Volatile private var directLinks: LinkProperties? = null
    private var directCallback: ConnectivityManager.NetworkCallback? = null

    override fun load() {
        cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val changed = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = changed()
            override fun onLost(network: Network) {
                if (network == bound && boundKind == "wifi") unbind()
                changed()
            }
            override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = changed()
        }
        try {
            cm.registerNetworkCallback(NetworkRequest.Builder().addTransportType(NetworkCapabilities.TRANSPORT_WIFI).build(), changed)
            cm.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) = changed()
                override fun onLost(network: Network) = changed()
            })
        } catch (e: Exception) {
            Log.w(TAG, "network callbacks", e)
        }
    }

    private var lastSent = ""

    /** Tell the web side (the link retries at once), only when something it can see changed. */
    private fun changed() {
        val s = stateJson()
        val sig = s.toString()
        if (sig == lastSent) return
        lastSent = sig
        notifyListeners("netChanged", s)
    }

    private fun caps(n: Network?): NetworkCapabilities? = try {
        n?.let { cm.getNetworkCapabilities(it) }
    } catch (_: Exception) {
        null
    }

    @Suppress("DEPRECATION")
    private fun wifiNetwork(): Network? = cm.allNetworks.firstOrNull { n -> n != direct && caps(n)?.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) == true }

    private fun transport(c: NetworkCapabilities?): String = when {
        c == null -> "none"
        c.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) -> "wifi"
        c.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) -> "cellular"
        c.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET) -> "ethernet"
        c.hasTransport(NetworkCapabilities.TRANSPORT_VPN) -> "vpn"
        else -> "other"
    }

    /** The gateway of a network (the PC itself on its direct network), else its DHCP server. */
    private fun gatewayOf(lp: LinkProperties?): String? {
        if (lp == null) return null
        val gw = lp.routes.firstOrNull { it.isDefaultRoute && it.gateway is Inet4Address && !it.gateway!!.isAnyLocalAddress }?.gateway
            ?: lp.routes.firstOrNull { it.gateway is Inet4Address && !it.gateway!!.isAnyLocalAddress }?.gateway
        if (gw != null) return gw.hostAddress
        if (Build.VERSION.SDK_INT >= 30) lp.dhcpServerAddress?.let { return it.hostAddress }
        return null
    }

    private fun stateJson(): JSObject {
        val out = JSObject()
        val def = caps(cm.activeNetwork)
        out.put("defaultTransport", transport(def))
        out.put("validated", def?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
        val wifi = wifiNetwork()
        if (wifi != null) {
            val c = caps(wifi)
            val w = JSObject()
            w.put("connected", true)
            w.put("validated", c?.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED) == true)
            w.put("internet", c?.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET) == true)
            gatewayOf(cm.getLinkProperties(wifi))?.let { w.put("gateway", it) }
            out.put("wifi", w)
        } else out.put("wifi", JSONObject.NULL)
        out.put("bound", boundKind)
        val d = JSObject()
        d.put("joined", direct != null)
        directSsid?.let { d.put("ssid", it) }
        gatewayOf(directLinks ?: direct?.let { cm.getLinkProperties(it) })?.let { d.put("gateway", it) }
        out.put("direct", d)
        return out
    }

    @PluginMethod
    fun state(call: PluginCall) = call.resolve(stateJson())

    private fun unbind() {
        cm.bindProcessToNetwork(null)
        bound = null
        boundKind = "none"
    }

    @PluginMethod
    fun bindWifi(call: PluginCall) {
        val on = call.getBoolean("on", true) ?: true
        if (on) {
            val n = wifiNetwork() ?: return call.reject("This phone isn't on Wi-Fi")
            if (cm.bindProcessToNetwork(n)) {
                bound = n
                boundKind = "wifi"
            }
        } else if (boundKind == "wifi") unbind()
        call.resolve(stateJson())
        changed()
    }

    /** Broadcast "where is <pc>?" on every local network this phone has and gather the answers. */
    @PluginMethod
    fun find(call: PluginCall) {
        val pcId = call.getString("pcId") ?: ""
        val timeout = (call.getInt("timeoutMs") ?: 1500).coerceIn(300, 8000)
        val nets = listOfNotNull(direct, wifiNetwork()).distinct()
        io.execute {
            val found = JSArray()
            val seen = HashSet<String>()
            for (n in nets) {
                try {
                    DatagramSocket().use { sock ->
                        n.bindSocket(sock)
                        sock.broadcast = true
                        sock.soTimeout = 250
                        val msg = JSONObject().put("app", "stitch").put("t", "where").put("id", pcId).toString().toByteArray()
                        val targets = mutableListOf<InetAddress>(InetAddress.getByName("255.255.255.255"))
                        cm.getLinkProperties(n)?.linkAddresses?.forEach { la ->
                            val a = la.address
                            if (a is Inet4Address) {
                                val bits = la.prefixLength
                                val ip = a.address.fold(0L) { acc, b -> (acc shl 8) or (b.toLong() and 0xff) }
                                val mask = if (bits == 0) 0L else (0xffffffffL shl (32 - bits)) and 0xffffffffL
                                val bc = (ip and mask) or (mask.inv() and 0xffffffffL)
                                targets += InetAddress.getByAddress(byteArrayOf((bc shr 24).toByte(), (bc shr 16).toByte(), (bc shr 8).toByte(), bc.toByte()))
                            }
                        }
                        gatewayOf(cm.getLinkProperties(n))?.let { targets += InetAddress.getByName(it) }
                        val until = System.currentTimeMillis() + timeout
                        var nextSend = 0L
                        val buf = ByteArray(2048)
                        while (System.currentTimeMillis() < until) {
                            if (System.currentTimeMillis() >= nextSend) {
                                for (t in targets.distinct()) try {
                                    sock.send(DatagramPacket(msg, msg.size, t, PORT))
                                } catch (_: Exception) {}
                                nextSend = System.currentTimeMillis() + 500
                            }
                            try {
                                val p = DatagramPacket(buf, buf.size)
                                sock.receive(p)
                                val j = JSONObject(String(p.data, 0, p.length))
                                if (j.optString("app") != "stitch" || j.optString("t") != "pc") continue
                                if (pcId.isNotEmpty() && j.optString("id") != pcId) continue
                                val addr = p.address.hostAddress ?: continue
                                if (!seen.add(addr)) continue
                                val o = JSObject()
                                o.put("address", addr)
                                o.put("port", j.optInt("port", 47847))
                                o.put("name", j.optString("name"))
                                o.put("id", j.optString("id"))
                                o.put("direct", n == direct)
                                found.put(o)
                            } catch (_: SocketTimeoutException) {
                            } catch (_: Exception) {
                            }
                        }
                    }
                } catch (e: Exception) {
                    Log.w(TAG, "find on $n", e)
                }
            }
            val out = JSObject()
            out.put("found", found)
            call.resolve(out)
        }
    }

    /** Join the PC's own Wi-Fi network for this app only and bind the app to it. */
    @PluginMethod
    fun joinDirect(call: PluginCall) {
        if (Build.VERSION.SDK_INT < 29) return call.reject("Joining your PC's Wi-Fi from the app needs Android 10 or newer — join it in Android's Wi-Fi settings instead.")
        val ssid = call.getString("ssid") ?: return call.reject("No network name")
        val pass = call.getString("pass") ?: return call.reject("No password")
        val timeout = (call.getInt("timeoutMs") ?: 45_000).coerceIn(5_000, 120_000)
        // Already on it.
        if (direct != null && directSsid == ssid) {
            if (boundKind != "direct" && cm.bindProcessToNetwork(direct)) {
                bound = direct
                boundKind = "direct"
            }
            return call.resolve(stateJson())
        }
        releaseDirect()
        val spec = WifiNetworkSpecifier.Builder().setSsid(ssid).setWpa2Passphrase(pass).build()
        val request = NetworkRequest.Builder()
            .addTransportType(NetworkCapabilities.TRANSPORT_WIFI)
            .removeCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
            .setNetworkSpecifier(spec)
            .build()
        val answered = AtomicBoolean(false)
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) {
                direct = network
                directSsid = ssid
                if (cm.bindProcessToNetwork(network)) {
                    bound = network
                    boundKind = "direct"
                }
                // The address arrives with the link properties; answer once it has a gateway (or after a short wait).
                io.execute {
                    for (i in 0 until 20) {
                        if (gatewayOf(directLinks ?: cm.getLinkProperties(network)) != null) break
                        Thread.sleep(150)
                    }
                    if (answered.compareAndSet(false, true)) call.resolve(stateJson())
                    changed()
                }
            }

            override fun onLinkPropertiesChanged(network: Network, lp: LinkProperties) {
                if (network == direct) directLinks = lp
            }

            override fun onUnavailable() {
                if (answered.compareAndSet(false, true)) call.reject("Couldn't join $ssid — is Stitch on the PC hosting it, and is the PC nearby?")
                releaseDirect()
            }

            override fun onLost(network: Network) {
                if (network == direct) {
                    // Let go of the request as well. Left registered, Android joined the network again by itself a few
                    // seconds later and the app was bound to it once more — a phone at home never got back to its
                    // router. Whether to join again is the web side's call (connection.ts `considerDirect`).
                    releaseDirect()
                    changed()
                }
            }
        }
        directCallback = cb
        try {
            cm.requestNetwork(request, cb, timeout)
        } catch (e: Exception) {
            directCallback = null
            call.reject(e.message ?: "Couldn't ask Android to join $ssid")
        }
    }

    private fun releaseDirect() {
        directCallback?.let {
            try {
                cm.unregisterNetworkCallback(it)
            } catch (_: Exception) {
            }
        }
        directCallback = null
        if (boundKind == "direct") unbind()
        direct = null
        directSsid = null
        directLinks = null
    }

    @PluginMethod
    fun leaveDirect(call: PluginCall) {
        releaseDirect()
        call.resolve(stateJson())
        changed()
    }

    override fun handleOnDestroy() {
        releaseDirect()
        if (boundKind != "none") unbind()
        super.handleOnDestroy()
    }

    companion object {
        private const val TAG = "StitchNet"
        const val PORT = 47846
    }
}
