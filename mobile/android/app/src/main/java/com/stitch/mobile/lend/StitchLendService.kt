package com.stitch.mobile.lend

import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.ServiceConnection
import android.content.pm.ServiceInfo
import android.content.res.Configuration
import android.net.wifi.WifiManager
import android.os.BatteryManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import com.stitch.mobile.BuildConfig
import com.stitch.mobile.MainActivity
import com.stitch.mobile.device.CpuInfo
import com.stitch.mobile.device.DeviceProbe
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.BufferedReader
import java.io.File
import java.io.IOException
import java.io.InputStream
import java.io.InputStreamReader
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Lending this phone's memory to the PC's text engine (src/main/services/pool on the PC). A foreground service (type
 * specialUse, its own notification) speaks the Stitch Worker's protocol (resources/worker/stitch_worker.py):
 *  - one link to the PC — `GET /api/worker/link` upgraded with this phone's lending token (from `pool:phoneJoin`,
 *    asked over the phone's own pairing), JSON lines: hello / info every 10 s / svc / res / pipe-failed ⇄ req / config /
 *    open / ping;
 *  - `rpc.start` = llama.cpp's RPC server at the PC's build (`BuildConfig.LLAMA_RPC_TAG`) in the `:rpc` process
 *    (RpcService), on this phone's loopback; `rpc.stop` = that process ends;
 *  - nothing here listens on the network: for each connection the PC's llama.cpp opens, the PC sends `open` and this
 *    service connects back (`/api/worker/pipe?id=`) and splices it onto the local server.
 * It holds a partial wake lock and a low-latency Wi-Fi lock only while the server runs. Limits come from the PC
 * (`config` policy): no new work on battery while "only while charging", and the server stops by itself when Android
 * says the phone is overheating. Config lives in SharedPreferences `stitch_lend` (StitchLendPlugin); started again
 * after a reboot / update while it's on (StitchLendBoot).
 */
class StitchLendService : Service() {
    private val running = AtomicBoolean(false)
    private var worker: Thread? = null
    @Volatile private var sock: Socket? = null
    @Volatile private var out: OutputStream? = null
    @Volatile private var base: String? = null
    @Volatile private var policy = JSONObject()
    private val sendLock = Object()
    private val wake = Object()
    private val rpc = Rpc()
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent?.action == ACTION_STOP) {
            prefs(this).edit().putBoolean("enabled", false).apply()
            stopSelf()
            return START_NOT_STICKY
        }
        if (!enabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        try {
            ServiceCompat.startForeground(this, ONGOING_ID, notification("Ready to lend"), if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE else 0)
        } catch (e: Exception) {
            Log.w(TAG, "startForeground refused", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (running.compareAndSet(false, true)) worker = Thread({ loop() }, "stitch-lend-link").also { it.isDaemon = true; it.start() }
        else poke()
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        poke()
        try { sock?.close() } catch (_: Exception) {}
        rpc.stop()
        state("stopped", null)
        super.onDestroy()
    }

    private fun poke() = synchronized(wake) { wake.notifyAll() }
    private fun pause(ms: Long) = synchronized(wake) { try { wake.wait(ms) } catch (_: InterruptedException) {} }

    // ─── The link ────────────────────────────────────────────────────────────

    private class Refused(val status: Int) : IOException("the PC answered $status")

    private fun loop() {
        var backoff = 2_000L
        var good: String? = null
        while (running.get() && enabled(this)) {
            val token = prefs(this).getString("token", "") ?: ""
            val urls = (listOfNotNull(good) + urls(this)).distinct()
            if (token.isEmpty() || urls.isEmpty()) { pause(60_000); continue }
            var linked = false
            for (u in urls) {
                if (!running.get()) break
                try {
                    session(u, token)
                    linked = true
                    good = u
                    break
                } catch (e: Refused) {
                    if (e.status == 401) {
                        // The PC forgot this phone (removed, or a newer lending token replaced this one).
                        Log.w(TAG, "the PC refused this phone's lending token")
                        state("unpaired", u)
                        forget()
                        return
                    }
                } catch (e: Exception) {
                    Log.i(TAG, "can't reach $u: ${e.message}")
                }
            }
            // The PC went away: nothing runs for it until it's back.
            rpc.stop()
            if (!running.get()) break
            if (linked) {
                backoff = 2_000L
                state("waiting", null)
                pause(1_000)
            } else {
                good = null
                state("waiting", null)
                pause(backoff)
                backoff = (backoff * 2).coerceAtMost(60_000L)
            }
        }
        running.set(false)
        stopSelf()
    }

    private fun session(url: String, token: String) {
        val (s, input) = upgrade(url, "/api/worker/link", token, "stitch-worker")
        s.soTimeout = 45_000
        sock = s
        out = s.getOutputStream()
        base = url
        state("linked", url)
        send(JSONObject().put("t", "hello").put("info", info()).put("services", JSONObject().put("rpc", rpc.view()).put("llm", JSONObject().put("state", "off"))))
        val reporter = Thread({
            while (sock === s) {
                try { Thread.sleep(10_000) } catch (_: InterruptedException) { break }
                if (sock !== s) break
                guard()
                send(JSONObject().put("t", "info").put("info", info()))
            }
        }, "stitch-lend-info").also { it.isDaemon = true; it.start() }
        try {
            val reader = BufferedReader(InputStreamReader(input, Charsets.UTF_8))
            while (running.get()) {
                val line = reader.readLine() ?: break
                if (line.isBlank()) continue
                try { handle(JSONObject(line)) } catch (e: Exception) { Log.w(TAG, "bad line", e) }
            }
        } finally {
            sock = null
            out = null
            reporter.interrupt()
            try { s.close() } catch (_: Exception) {}
        }
    }

    private fun send(msg: JSONObject) {
        val o = out ?: return
        val bytes = (msg.toString() + "\n").toByteArray(Charsets.UTF_8)
        synchronized(sendLock) {
            try { o.write(bytes); o.flush() } catch (_: IOException) {}
        }
    }

    private fun svc() = send(JSONObject().put("t", "svc").put("kind", "rpc").put("svc", rpc.view()))

    private fun handle(m: JSONObject) {
        when (m.optString("t")) {
            "ping" -> send(JSONObject().put("t", "pong"))
            "config" -> m.optJSONObject("policy")?.let { policy = it }
            "open" -> Thread({ openPipe(m.optString("pipe"), m.optString("to")) }, "stitch-lend-pipe").also { it.isDaemon = true; it.start() }
            "req" -> Thread({ request(m) }, "stitch-lend-req").also { it.isDaemon = true; it.start() }
        }
    }

    private fun request(m: JSONObject) {
        val id = m.opt("id")
        val op = m.optString("op")
        val args = m.optJSONObject("args") ?: JSONObject()
        try {
            val data = when (op) {
                "rpc.start" -> {
                    val tag = args.optString("tag")
                    if (tag.isNotEmpty() && tag != BuildConfig.LLAMA_RPC_TAG) throw IllegalStateException("This phone lends with llama.cpp ${BuildConfig.LLAMA_RPC_TAG}, and the PC asked for $tag")
                    refusal()?.let { throw IllegalStateException("This phone is $it") }
                    rpc.start()
                }
                "rpc.stop" -> { rpc.stop(); JSONObject() }
                "llm.stop" -> JSONObject()
                "info" -> info()
                "unpair" -> {
                    send(JSONObject().put("t", "res").put("id", id).put("ok", true).put("data", JSONObject()))
                    Log.i(TAG, "removed on the PC — forgetting it")
                    forget()
                    return
                }
                else -> throw IllegalStateException("unknown request $op")
            }
            send(JSONObject().put("t", "res").put("id", id).put("ok", true).put("data", data))
        } catch (e: Exception) {
            Log.w(TAG, "$op failed: ${e.message}")
            send(JSONObject().put("t", "res").put("id", id).put("error", e.message ?: "failed"))
        }
    }

    /** Forget the PC (removed there, or its token refused): lending switches off. */
    private fun forget() {
        prefs(this).edit().putBoolean("enabled", false).remove("token").apply()
        running.set(false)
        rpc.stop()
        try { sock?.close() } catch (_: Exception) {}
        stopSelf()
    }

    // ─── Pipes back to the PC ────────────────────────────────────────────────

    private fun openPipe(pipe: String, to: String) {
        val token = prefs(this).getString("token", "") ?: ""
        val b = base
        val port = rpc.port
        if (to != "rpc" || rpc.state != "running" || b == null) {
            send(JSONObject().put("t", "pipe-failed").put("pipe", pipe).put("error", if (to != "rpc") "nothing called $to on this phone" else "its RPC server isn't running"))
            return
        }
        val local = try {
            Socket().apply { connect(InetSocketAddress("127.0.0.1", port), 5_000); tcpNoDelay = true }
        } catch (e: Exception) {
            send(JSONObject().put("t", "pipe-failed").put("pipe", pipe).put("error", e.message ?: "couldn't reach its RPC server"))
            return
        }
        val (remote, rin) = try {
            upgrade(b, "/api/worker/pipe?id=" + URLEncoder.encode(pipe, "UTF-8"), token, "stitch-pipe")
        } catch (e: Exception) {
            Log.w(TAG, "pipe: ${e.message}")
            try { local.close() } catch (_: Exception) {}
            return
        }
        splice(local, local.getInputStream(), remote, rin)
    }

    /** Bytes both ways until either side closes; then both close. */
    private fun splice(a: Socket, ain: InputStream, b: Socket, bin: InputStream) {
        val done = AtomicBoolean(false)
        fun close() {
            if (!done.compareAndSet(false, true)) return
            try { a.close() } catch (_: Exception) {}
            try { b.close() } catch (_: Exception) {}
        }
        fun pump(src: InputStream, dst: OutputStream) {
            val buf = ByteArray(256 * 1024)
            try {
                while (true) {
                    val n = src.read(buf)
                    if (n < 0) break
                    dst.write(buf, 0, n)
                }
            } catch (_: IOException) {
            } finally {
                close()
            }
        }
        a.soTimeout = 0
        b.soTimeout = 0
        Thread({ pump(ain, b.getOutputStream()) }, "stitch-lend-up").also { it.isDaemon = true; it.start() }
        pump(bin, a.getOutputStream())
    }

    /** An HTTP upgrade to the PC, then the socket as a byte stream (the reader holds what came with the answer). */
    private fun upgrade(base: String, path: String, token: String, proto: String): Pair<Socket, InputStream> {
        val u = URL(base)
        val port = if (u.port > 0) u.port else 80
        val s = Socket()
        s.connect(InetSocketAddress(u.host, port), 8_000)
        s.tcpNoDelay = true
        s.keepAlive = true
        s.soTimeout = 15_000
        val host = if (u.port > 0) "${u.host}:${u.port}" else u.host
        val req = "GET $path HTTP/1.1\r\nHost: $host\r\nAuthorization: Bearer $token\r\nConnection: Upgrade\r\nUpgrade: $proto\r\nUser-Agent: Stitch-Phone/${BuildConfig.VERSION_NAME}\r\n\r\n"
        s.getOutputStream().write(req.toByteArray(Charsets.ISO_8859_1))
        val input = BufferedInputStream(s.getInputStream(), 64 * 1024)
        val head = StringBuilder()
        while (!head.endsWith("\r\n\r\n")) {
            val c = input.read()
            if (c < 0) { s.close(); throw IOException("the PC closed the connection") }
            head.append(c.toChar())
            if (head.length > 16_384) { s.close(); throw IOException("bad answer from the PC") }
        }
        val status = head.lineSequence().first().split(' ').getOrNull(1)?.toIntOrNull() ?: 0
        if (status != 101) {
            s.close()
            throw Refused(status)
        }
        s.soTimeout = 0
        return s to input
    }

    // ─── This phone ──────────────────────────────────────────────────────────

    private fun battery(): Triple<Double, Boolean, Double>? {
        val i = registerReceiver(null, IntentFilter(Intent.ACTION_BATTERY_CHANGED)) ?: return null
        val level = i.getIntExtra(BatteryManager.EXTRA_LEVEL, -1)
        val scale = i.getIntExtra(BatteryManager.EXTRA_SCALE, 100)
        if (level < 0 || scale <= 0) return null
        val plugged = i.getIntExtra(BatteryManager.EXTRA_PLUGGED, 0) != 0
        val temp = i.getIntExtra(BatteryManager.EXTRA_TEMPERATURE, -1) / 10.0
        return Triple(level.toDouble() / scale, plugged, temp)
    }

    private fun thermal(): Int = if (Build.VERSION.SDK_INT >= 29) (getSystemService(Context.POWER_SERVICE) as PowerManager).currentThermalStatus else 0

    private fun info(): JSONObject {
        val am = getSystemService(Context.ACTIVITY_SERVICE) as ActivityManager
        val mi = ActivityManager.MemoryInfo().also { am.getMemoryInfo(it) }
        val soc = try { DeviceProbe(this).soc() } catch (_: Throwable) { null }
        val tablet = resources.configuration.smallestScreenWidthDp >= 600 || (resources.configuration.screenLayout and Configuration.SCREENLAYOUT_SIZE_MASK) >= Configuration.SCREENLAYOUT_SIZE_LARGE
        val maker = (Build.MANUFACTURER ?: "").replaceFirstChar { it.uppercase() }
        val model = listOf(maker, Build.MODEL ?: "").filter { it.isNotBlank() }.joinToString(" ") + if (tablet) " (tablet)" else ""
        val o = JSONObject()
            .put("name", prefs(this).getString("name", null) ?: Build.MODEL ?: "Phone")
            .put("platform", "android")
            .put("arch", System.getProperty("os.arch") ?: "aarch64")
            .put("model", model)
            .put("cpu", JSONObject().put("name", soc?.name ?: Build.HARDWARE ?: "CPU").put("cores", Runtime.getRuntime().availableProcessors()))
            .put("ram", JSONObject().put("total", mi.totalMem).put("free", mi.availMem))
            .put("worker", "app ${BuildConfig.VERSION_NAME}")
            .put("builds", JSONArray().put(BuildConfig.LLAMA_RPC_TAG))
            .put("fixedBuild", BuildConfig.LLAMA_RPC_TAG)
            .put("ownBuild", true)
            .put("thermal", THERMAL.getOrElse(thermal()) { "shutdown" })
        battery()?.let { (level, charging, temp) ->
            o.put("battery", JSONObject().put("level", level).put("charging", charging))
            if (temp > 0) o.put("tempC", temp)
        }
        return o
    }

    /** Why it shouldn't take new work now (the PC's limits for it), else null. */
    private fun refusal(): String? {
        val b = battery()
        if (policy.optBoolean("onlyCharging", true) && b != null && !b.second) return "on battery (${Math.round(b.first * 100)}%) — it lends only while charging"
        if (thermal() >= PowerManager.THERMAL_STATUS_SEVERE) return "too warm (Android says ${THERMAL.getOrElse(thermal()) { "hot" }})"
        val t = b?.third ?: 0.0
        if (t >= policy.optDouble("maxTempC", 75.0)) return "too warm (${Math.round(t)} °C)"
        return null
    }

    /** Every 10 s: when Android says the phone is overheating, the server stops at once (the PC reloads without it). */
    private fun guard() {
        if (rpc.state == "running" && thermal() >= PowerManager.THERMAL_STATUS_SEVERE) {
            Log.w(TAG, "overheating — stopping the RPC server")
            rpc.stop("stopped: the phone got too warm")
        }
    }

    // ─── The RPC server (`:rpc` process) ─────────────────────────────────────

    private inner class Rpc {
        @Volatile var port = 0
        @Volatile var state = "off"
        @Volatile var error: String? = null
        private var conn: ServiceConnection? = null

        fun view(): JSONObject = JSONObject().put("state", state).put("tag", BuildConfig.LLAMA_RPC_TAG).also { o -> error?.let { o.put("error", it) } }

        @Synchronized
        fun start(): JSONObject {
            if (state == "running" && open(port)) return JSONObject().put("port", port)
            unbind()
            if (!supported()) throw IllegalStateException("This phone's processor can't run the lending build (it needs ARMv8.2 dot products)")
            state = "starting"
            error = null
            svc()
            port = ServerSocket(0).use { it.localPort }
            val cache = File(cacheDir, "rpc-cache").also { it.mkdirs(); prune(it) }
            val intent = Intent(this@StitchLendService, RpcService::class.java)
                .putExtra(RpcService.EXTRA_PORT, port)
                .putExtra(RpcService.EXTRA_THREADS, CpuInfo.ggmlThreads())
                .putExtra(RpcService.EXTRA_CACHE, cache.absolutePath)
            val c = object : ServiceConnection {
                override fun onServiceConnected(name: ComponentName?, service: IBinder?) {}
                override fun onServiceDisconnected(name: ComponentName?) {
                    // Its process ended while it was meant to run (Android reclaimed the memory, or it crashed).
                    if (state == "running" || state == "starting") {
                        state = "error"
                        error = "The phone ended its RPC server (low on memory?)"
                        locks(false)
                        svc()
                        notify(error!!)
                    }
                }
            }
            if (!bindService(intent, c, Context.BIND_AUTO_CREATE or Context.BIND_IMPORTANT)) throw IllegalStateException("Android didn't start the RPC server")
            conn = c
            val end = System.currentTimeMillis() + 30_000
            while (System.currentTimeMillis() < end) {
                if (open(port)) {
                    state = "running"
                    locks(true)
                    svc()
                    notify("Holding part of your PC's text model")
                    return JSONObject().put("port", port)
                }
                Thread.sleep(300)
            }
            unbind()
            state = "error"
            error = "Its RPC server didn't start"
            svc()
            throw IllegalStateException(error)
        }

        @Synchronized
        fun stop(why: String? = null) {
            val was = state
            unbind()
            state = if (why != null) "error" else "off"
            error = why
            locks(false)
            if (was != "off" || why != null) {
                svc()
                notify(why ?: "Ready to lend")
            }
        }

        private fun unbind() {
            conn?.let { try { unbindService(it) } catch (_: Exception) {} }
            conn = null
        }

        private fun open(p: Int): Boolean = p > 0 && try { Socket().use { it.connect(InetSocketAddress("127.0.0.1", p), 400) }; true } catch (_: Exception) { false }
    }

    /** The server's tensor cache (a model's layers come from it instead of over Wi-Fi next time), kept under 6 GB. */
    private fun prune(dir: File) {
        val files = dir.listFiles()?.filter { it.isFile }?.sortedByDescending { it.lastModified() } ?: return
        var kept = 0L
        val limit = 6L * 1024 * 1024 * 1024
        for (f in files) {
            kept += f.length()
            if (kept > limit) f.delete()
        }
    }

    private fun locks(on: Boolean) {
        try {
            if (on) {
                if (wakeLock == null) wakeLock = (getSystemService(Context.POWER_SERVICE) as PowerManager).newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "stitch:lend").also { it.setReferenceCounted(false); it.acquire() }
                if (wifiLock == null) {
                    val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                    @Suppress("DEPRECATION")
                    val mode = if (Build.VERSION.SDK_INT >= 29) WifiManager.WIFI_MODE_FULL_LOW_LATENCY else WifiManager.WIFI_MODE_FULL_HIGH_PERF
                    wifiLock = wm.createWifiLock(mode, "stitch:lend").also { it.setReferenceCounted(false); it.acquire() }
                }
            } else {
                wakeLock?.let { if (it.isHeld) it.release() }
                wakeLock = null
                wifiLock?.let { if (it.isHeld) it.release() }
                wifiLock = null
            }
        } catch (e: Exception) {
            Log.w(TAG, "locks", e)
        }
    }

    // ─── Notification and state ──────────────────────────────────────────────

    private fun notification(text: String): Notification {
        val pc = prefs(this).getString("pcName", null) ?: "your PC"
        val stop = PendingIntent.getService(this, 1, Intent(this, StitchLendService::class.java).setAction(ACTION_STOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        val open = PendingIntent.getActivity(this, 2, Intent(this, MainActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP), PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
        return NotificationCompat.Builder(this, CHANNEL)
            .setSmallIcon(icon(this))
            .setContentTitle("Lending this phone to $pc")
            .setContentText(text)
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_LOW)
            .setContentIntent(open)
            .addAction(0, "Stop lending", stop)
            .build()
    }

    private fun notify(text: String) {
        try { (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).notify(ONGOING_ID, notification(text)) } catch (_: Exception) {}
    }

    private fun state(s: String, url: String?) {
        lastState = s
        lastBase = url
        listener?.invoke(s, url)
        if (s == "waiting") notify("Can't reach your PC — trying again")
        else if (s == "linked" && rpc.state == "off") notify("Ready to lend")
    }

    companion object {
        private const val TAG = "StitchLend"
        const val CHANNEL = "stitch-lend"
        private const val ONGOING_ID = 4712
        const val ACTION_STOP = "com.stitch.mobile.lend.STOP"
        private val THERMAL = listOf("none", "light", "moderate", "severe", "critical", "emergency", "shutdown")

        @Volatile var lastState = "stopped"
        @Volatile var lastBase: String? = null
        @Volatile var listener: ((String, String?) -> Unit)? = null

        fun prefs(ctx: Context) = ctx.getSharedPreferences("stitch_lend", Context.MODE_PRIVATE)
        fun enabled(ctx: Context) = prefs(ctx).getBoolean("enabled", false) && !prefs(ctx).getString("token", "").isNullOrEmpty()

        fun urls(ctx: Context): List<String> = try {
            val a = JSONArray(prefs(ctx).getString("urls", "[]") ?: "[]")
            (0 until a.length()).mapNotNull { a.optString(it).ifBlank { null } }
        } catch (_: Exception) { emptyList() }

        /** The lending build needs ARMv8.2 dot products + fp16 (every 64-bit phone core since 2018). */
        fun supported(): Boolean {
            val f = CpuInfo.features
            return Build.SUPPORTED_64_BIT_ABIS.contains("arm64-v8a") && "asimddp" in f && ("asimdhp" in f || "fphp" in f)
        }

        fun icon(ctx: Context): Int {
            val id = ctx.resources.getIdentifier("ic_stat_stitch", "drawable", ctx.packageName)
            return if (id != 0) id else ctx.applicationInfo.icon
        }

        fun channels(ctx: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            ctx.getSystemService(NotificationManager::class.java).createNotificationChannel(
                NotificationChannel(CHANNEL, "Lending to your PC", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "Shows while this phone lends its memory to your PC's text model"
                    setShowBadge(false)
                }
            )
        }

        fun start(ctx: Context): Boolean = try {
            val i = Intent(ctx, StitchLendService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
            true
        } catch (e: Exception) {
            Log.w(TAG, "start refused", e)
            false
        }

        fun stop(ctx: Context) {
            try { ctx.stopService(Intent(ctx, StitchLendService::class.java)) } catch (_: Exception) {}
        }
    }
}
