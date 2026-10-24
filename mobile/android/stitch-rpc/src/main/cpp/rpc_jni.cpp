// RpcNative.serve: llama.cpp's RPC server on this phone's CPU, for the PC's text engine. It listens on the phone's
// loopback only; the PC reaches it through connections the app opens back to it (lend/StitchLendService.kt). The call
// blocks for as long as the server runs — it's stopped by ending the `:rpc` process it runs in (lend/RpcService.kt).
#include <jni.h>
#include <android/log.h>
#include <string>

#include "ggml.h"
#include "ggml-backend.h"
#include "ggml-rpc.h"

static void to_logcat(enum ggml_log_level level, const char * text, void *) {
    int prio = level == GGML_LOG_LEVEL_ERROR ? ANDROID_LOG_ERROR : level == GGML_LOG_LEVEL_WARN ? ANDROID_LOG_WARN : level == GGML_LOG_LEVEL_DEBUG ? ANDROID_LOG_DEBUG : ANDROID_LOG_INFO;
    __android_log_write(prio, "StitchRpc", text);
}

extern "C" JNIEXPORT jint JNICALL
Java_com_stitch_mobile_lend_RpcNative_serve(JNIEnv * env, jclass, jstring jendpoint, jstring jcache, jint threads) {
    ggml_log_set(to_logcat, nullptr);
    const char * e = env->GetStringUTFChars(jendpoint, nullptr);
    std::string endpoint(e ? e : "");
    if (e) env->ReleaseStringUTFChars(jendpoint, e);
    std::string cache;
    if (jcache) {
        const char * c = env->GetStringUTFChars(jcache, nullptr);
        if (c) {
            cache = c;
            env->ReleaseStringUTFChars(jcache, c);
        }
    }
    ggml_backend_dev_t dev = ggml_backend_dev_by_type(GGML_BACKEND_DEVICE_TYPE_CPU);
    if (!dev) {
        __android_log_write(ANDROID_LOG_ERROR, "StitchRpc", "no CPU backend");
        return -1;
    }
    ggml_backend_rpc_start_server(endpoint.c_str(), cache.empty() ? nullptr : cache.c_str(), (size_t) (threads > 0 ? threads : 4), 1, &dev);
    // Only returns when it couldn't start (or accept another connection).
    return -2;
}
