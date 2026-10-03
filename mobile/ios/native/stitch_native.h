// C API of the iPhone app's native runtimes (StitchNative.xcframework, built by mobile/scripts/native-ios.mjs).
// llama.cpp chat for GGUF models — the same logic as the Android app's android/app/src/main/cpp/llama_jni.cpp:
// one session = one loaded model + its context, the GGUF's own Jinja chat template, the KV cache reused across
// requests, text streamed as UTF-8 pieces that never split a character. Strings returned by the library are
// malloc'd JSON: free them with stitch_free. Errors go into `err` (NUL-terminated, at most err_len bytes).
#pragma once

#include <stdbool.h>
#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

typedef struct stitch_llama stitch_llama;

/** Called with each piece of the reply; return false to stop. */
typedef bool (*stitch_sink)(const char * bytes, size_t len, void * user);

/** Loads a GGUF on Metal (`gpu`) or the CPU. n_ctx is capped by what the model was trained on and the KV budget. */
stitch_llama * stitch_llama_load(const char * path, bool gpu, int32_t n_ctx, int32_t n_threads, int32_t n_batch, char * err, size_t err_len);

void stitch_llama_free(stitch_llama * s);

/** {"desc","nCtx","nCtxTrain","device","sizeBytes","params","template"} */
char * stitch_llama_describe(stitch_llama * s);

/**
 * Applies the model's chat template to `messages_json` (an array of {role, content}). Returns
 * {"prompt","generationPrompt","supportsThinking","thinkingStart","thinkingEnds","stops","format"}, or NULL.
 */
char * stitch_llama_render(stitch_llama * s, const char * messages_json, bool enable_thinking, char * err, size_t err_len);

/**
 * Generates a reply to `prompt` (already templated), streaming pieces to `sink`. Returns
 * {"stop": "eog"|"length"|"abort"|"sink", "promptTokens", "reusedTokens", "genTokens", "promptMs", "genMs"}, or NULL.
 */
char * stitch_llama_generate(stitch_llama * s, const char * prompt, int32_t max_tokens, float temperature, float top_p, int32_t top_k,
                             float min_p, float repeat_penalty, uint32_t seed, stitch_sink sink, void * user, char * err, size_t err_len);

/** Stops a generate in progress (from any thread). */
void stitch_llama_abort(stitch_llama * s);

void stitch_free(void * p);

#ifdef __cplusplus
}
#endif
