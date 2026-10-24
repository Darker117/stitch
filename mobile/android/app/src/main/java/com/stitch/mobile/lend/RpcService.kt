package com.stitch.mobile.lend

import android.app.Service
import android.content.Intent
import android.os.Binder
import android.os.IBinder
import android.os.Process
import android.util.Log

/**
 * The RPC server in a process of its own (`:rpc`): what the PC puts on this phone lives here, the server can't be
 * stopped any other way than by ending the process, and a crash or Android reclaiming the memory never takes the app
 * with it. StitchLendService binds it (BIND_IMPORTANT, so it ranks like the foreground service) and unbinds it to stop.
 */
class RpcService : Service() {
    private val binder = Binder()
    @Volatile private var started = false

    override fun onBind(intent: Intent): IBinder {
        start(intent)
        return binder
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        intent?.let { start(it) }
        return START_NOT_STICKY
    }

    private fun start(intent: Intent) {
        synchronized(this) {
            if (started) return
            started = true
        }
        val port = intent.getIntExtra(EXTRA_PORT, 0)
        val threads = intent.getIntExtra(EXTRA_THREADS, 4)
        val cache = intent.getStringExtra(EXTRA_CACHE)
        Thread({
            val r = try {
                RpcNative.serve("127.0.0.1:$port", cache, threads)
            } catch (t: Throwable) {
                Log.e(TAG, "rpc-server", t)
                -3
            }
            Log.w(TAG, "rpc-server stopped ($r)")
            Process.killProcess(Process.myPid())
        }, "stitch-rpc").start()
    }

    override fun onDestroy() {
        super.onDestroy()
        // Nothing else frees what the PC put here.
        Process.killProcess(Process.myPid())
    }

    companion object {
        private const val TAG = "StitchRpc"
        const val EXTRA_PORT = "port"
        const val EXTRA_THREADS = "threads"
        const val EXTRA_CACHE = "cache"
    }
}
