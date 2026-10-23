package com.stitch.mobile.mind

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.ConnectivityManager
import android.net.Network
import android.os.Build
import android.os.IBinder
import android.util.Log
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.app.ServiceCompat
import com.stitch.mobile.MainActivity
import org.json.JSONArray
import org.json.JSONObject
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean

/**
 * Stitch's mind → the phone, the moment it shares a thought, with the app closed. A foreground service (type
 * remoteMessaging, its own quiet notification) holds one request open to the PC — `GET <endpoint>/api/mind/wait`,
 * which answers as soon as a thought is shared (or empty after ~4 minutes, then it asks again). Android's scheduled
 * background work ran the old 15-minute check hours late on a Pixel 8a, so notifications only came when the app
 * was opened. Config (endpoints, token, the last thought shown) lives in SharedPreferences `stitch_mind`, written by
 * `StitchMindPlugin` and read again on every round, so the app can change it while this runs. Restarted after a
 * reboot or an app update (`StitchMindBoot`) while it's enabled.
 */
class StitchMindService : Service() {
    private val running = AtomicBoolean(false)
    private var worker: Thread? = null
    private val wake = Object()
    private var netCallback: ConnectivityManager.NetworkCallback? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        channels(this)
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (!enabled(this)) {
            stopSelf()
            return START_NOT_STICKY
        }
        val ongoing = NotificationCompat.Builder(this, CHANNEL_LINK)
            .setSmallIcon(icon(this))
            .setContentTitle("Stitch can text you")
            .setContentText("Connected to your PC for its thoughts")
            .setOngoing(true)
            .setSilent(true)
            .setPriority(NotificationCompat.PRIORITY_MIN)
            .setContentIntent(openApp(this, null, 0))
            .build()
        try {
            ServiceCompat.startForeground(
                this, ONGOING_ID, ongoing,
                if (Build.VERSION.SDK_INT >= 34) ServiceInfo.FOREGROUND_SERVICE_TYPE_REMOTE_MESSAGING else 0
            )
        } catch (e: Exception) {
            // Android refused a foreground service right now (started from the background): the scheduled check stays.
            Log.w(TAG, "startForeground refused", e)
            stopSelf()
            return START_NOT_STICKY
        }
        if (running.compareAndSet(false, true)) {
            watchNetwork()
            worker = Thread({ loop() }, "stitch-mind-link").also { it.isDaemon = true; it.start() }
        } else {
            poke()
        }
        return START_STICKY
    }

    override fun onDestroy() {
        running.set(false)
        poke()
        worker?.interrupt()
        netCallback?.let {
            try { (getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager).unregisterNetworkCallback(it) } catch (_: Exception) {}
        }
        state(this, "stopped", null)
        super.onDestroy()
    }

    /** A network coming back ends the wait between attempts at once. */
    private fun watchNetwork() {
        val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
        val cb = object : ConnectivityManager.NetworkCallback() {
            override fun onAvailable(network: Network) = poke()
        }
        try {
            cm.registerDefaultNetworkCallback(cb)
            netCallback = cb
        } catch (e: Exception) {
            Log.w(TAG, "network callback", e)
        }
    }

    private fun poke() = synchronized(wake) { wake.notifyAll() }

    private fun pause(ms: Long) = synchronized(wake) {
        try { wake.wait(ms) } catch (_: InterruptedException) {}
    }

    private fun loop() {
        var backoff = 5_000L
        var good: String? = null
        while (running.get()) {
            if (!enabled(this)) break
            val prefs = prefs(this)
            val token = prefs.getString("token", "") ?: ""
            val endpoints = endpoints(this)
            if (token.isEmpty() || endpoints.isEmpty()) { pause(60_000); continue }
            // The address that answered last goes first.
            val order = (listOfNotNull(good) + endpoints).distinct()
            var answered = false
            for (base in order) {
                if (!running.get()) break
                val since = prefs.getLong("lastAt", 0L)
                val r = ask(base, token, since)
                if (r == null) continue
                answered = true
                good = base
                state(this, "connected", base)
                show(r)
                break
            }
            if (answered) {
                backoff = 5_000L
            } else {
                good = null
                state(this, "waiting", null)
                pause(backoff)
                backoff = (backoff * 2).coerceAtMost(5 * 60_000L)
            }
        }
        running.set(false)
        stopSelf()
    }

    /** One held request: the thoughts after `since`, or an empty list after the PC's wait; null when it can't be reached. */
    private fun ask(base: String, token: String, since: Long): JSONArray? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (URL("${base.trimEnd('/')}/api/mind/wait?since=$since&wait=240").openConnection() as HttpURLConnection).apply {
                connectTimeout = 8_000
                readTimeout = 280_000
                setRequestProperty("x-stitch-token", token)
                useCaches = false
            }
            if (conn.responseCode == 401) {
                state(this, "unpaired", base)
                pause(10 * 60_000L)
                return null
            }
            if (conn.responseCode != 200) return null
            // The PC answers its headers at once and holds the body: from here this phone is connected.
            state(this, "connected", base)
            val body = conn.inputStream.bufferedReader().use { it.readText() }
            JSONObject(body).optJSONArray("thoughts") ?: JSONArray()
        } catch (e: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    /** New thoughts as notifications — unless the app is on screen (it shows them itself). */
    private fun show(list: JSONArray) {
        val prefs = prefs(this)
        val since = prefs.getLong("lastAt", 0L)
        var last = since
        val fresh = mutableListOf<JSONObject>()
        for (i in 0 until list.length()) {
            val t = list.optJSONObject(i) ?: continue
            val at = t.optLong("at", 0L)
            if (at > since) fresh.add(t)
            if (at > last) last = at
        }
        if (last > since) prefs.edit().putLong("lastAt", last).apply()
        if (fresh.isEmpty() || appVisible) return
        val nm = NotificationManagerCompat.from(this)
        if (!nm.areNotificationsEnabled()) return
        for (t in fresh.takeLast(3)) {
            val text = t.optString("text")
            if (text.isBlank()) continue
            val at = t.optLong("at")
            val id = (at % 2_000_000_000L).toInt()
            val chatId = t.optString("chatId").ifBlank { null }
            val n = NotificationCompat.Builder(this, CHANNEL_THOUGHTS)
                .setSmallIcon(icon(this))
                .setColor(0xFFE8875A.toInt())
                .setContentTitle(prefs.getString("name", "Stitch") ?: "Stitch")
                .setContentText(text)
                .setStyle(NotificationCompat.BigTextStyle().bigText(text))
                .setWhen(at)
                .setShowWhen(true)
                .setAutoCancel(true)
                .setOnlyAlertOnce(true)
                .setCategory(NotificationCompat.CATEGORY_MESSAGE)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setContentIntent(openApp(this, chatId, id))
                .build()
            try { nm.notify(id, n) } catch (e: SecurityException) { Log.w(TAG, "notify", e) }
        }
    }

    companion object {
        private const val TAG = "StitchMind"
        const val CHANNEL_THOUGHTS = "stitch-thoughts"
        const val CHANNEL_LINK = "stitch-link"
        private const val ONGOING_ID = 4711
        const val EXTRA_OPEN = "stitchOpen"

        /** Whether the app's window is on screen (set by the plugin), so a thought isn't shown twice. */
        @Volatile var appVisible = false
        @Volatile var lastState = "stopped"
        @Volatile var lastBase: String? = null
        @Volatile var listener: ((String, String?) -> Unit)? = null

        fun prefs(ctx: Context) = ctx.getSharedPreferences("stitch_mind", Context.MODE_PRIVATE)
        fun enabled(ctx: Context) = prefs(ctx).getBoolean("enabled", false)

        fun endpoints(ctx: Context): List<String> {
            val raw = prefs(ctx).getString("endpoints", "[]") ?: "[]"
            return try {
                val a = JSONArray(raw)
                (0 until a.length()).mapNotNull { a.optString(it).ifBlank { null } }
            } catch (_: Exception) { emptyList() }
        }

        private fun state(ctx: Context, s: String, base: String?) {
            if (s == lastState && base == lastBase) return
            lastState = s
            lastBase = base
            listener?.invoke(s, base)
        }

        fun icon(ctx: Context): Int {
            val id = ctx.resources.getIdentifier("ic_stat_stitch", "drawable", ctx.packageName)
            return if (id != 0) id else ctx.applicationInfo.icon
        }

        fun channels(ctx: Context) {
            if (Build.VERSION.SDK_INT < 26) return
            val nm = ctx.getSystemService(NotificationManager::class.java)
            nm.createNotificationChannel(NotificationChannel(CHANNEL_THOUGHTS, "Stitch's thoughts", NotificationManager.IMPORTANCE_HIGH).apply {
                description = "What Stitch's mind wants to tell you"
            })
            nm.createNotificationChannel(NotificationChannel(CHANNEL_LINK, "Connection to your PC", NotificationManager.IMPORTANCE_MIN).apply {
                description = "Keeps Stitch able to text you. You can hide this one."
                setShowBadge(false)
            })
        }

        fun openApp(ctx: Context, chatId: String?, code: Int): PendingIntent {
            val intent = Intent(ctx, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
                putExtra(EXTRA_OPEN, if (chatId != null) "/chat/$chatId" else "/mind")
            }
            return PendingIntent.getActivity(ctx, code, intent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)
        }

        fun start(ctx: Context): Boolean = try {
            val i = Intent(ctx, StitchMindService::class.java)
            if (Build.VERSION.SDK_INT >= 26) ctx.startForegroundService(i) else ctx.startService(i)
            true
        } catch (e: Exception) {
            Log.w(TAG, "start refused", e)
            false
        }

        fun stop(ctx: Context) {
            try { ctx.stopService(Intent(ctx, StitchMindService::class.java)) } catch (_: Exception) {}
        }
    }
}
