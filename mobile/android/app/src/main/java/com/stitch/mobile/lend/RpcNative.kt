package com.stitch.mobile.lend

/**
 * libstitch_rpc.so (android/stitch-rpc): llama.cpp's RPC server at the PC's exact build, on this phone's CPU. Loaded
 * only in the `:rpc` process (RpcService) — the app's own runtimes have an older ggml.
 */
object RpcNative {
    init {
        System.loadLibrary("stitch_rpc")
    }

    /** Serves on `endpoint` (127.0.0.1:<port>) until the process ends; returns only when it couldn't start. */
    @JvmStatic external fun serve(endpoint: String, cacheDir: String?, threads: Int): Int
}
