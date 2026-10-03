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

// stable-diffusion.cpp (SD 1.x / 2.x / SDXL / Turbo checkpoints as .safetensors / .ckpt / .gguf) — the same logic as the
// Android app's sd_jni.cpp: one context = one loaded checkpoint (+ optional VAE / TAESD), LoRAs per image.

typedef struct stitch_sd stitch_sd;
typedef void (*stitch_sd_progress)(int step, int steps, void * user);
/** A step preview: `channels`-per-pixel bytes of width × height. */
typedef void (*stitch_sd_preview)(int step, const uint8_t * pixels, int width, int height, int channels, void * user);

stitch_sd * stitch_sd_load(const char * model, const char * vae, const char * taesd, bool gpu, int32_t n_threads, bool flash_attn, char * err, size_t err_len);
void stitch_sd_free(stitch_sd * s);
const char * stitch_sd_version(stitch_sd * s);
/** Stops a generate in progress (from any thread). */
void stitch_sd_cancel(stitch_sd * s);
/**
 * One image as RGB bytes (malloc'd, free with stitch_free); its size in out_width / out_height. `sampler` / `scheduler`
 * are stable-diffusion.cpp names or "" for the model's default.
 */
uint8_t * stitch_sd_generate(stitch_sd * s, const char * prompt, const char * negative, int32_t width, int32_t height, int32_t steps, float cfg,
                             int64_t seed, const char * sampler, const char * scheduler, int32_t clip_skip, const char * const * lora_paths,
                             const float * lora_scales, int32_t lora_count, bool previews, stitch_sd_progress progress, stitch_sd_preview preview,
                             void * user, int32_t * out_width, int32_t * out_height, char * err, size_t err_len);

// sherpa-onnx text-to-speech (Kokoro, Kitten, Matcha, VITS / Piper) — the Android app's VoiceEngine.kt, on the CPU.

typedef struct stitch_tts stitch_tts;

/** `config_json`: {"engine","model","voices","tokens","dataDir","lexicon","lang","vocoder","ruleFsts", "numThreads", "lengthScale",
 *  "noiseScale","noiseScaleW","silenceScale"} with absolute paths ("" = unused). */
stitch_tts * stitch_tts_create(const char * config_json, char * err, size_t err_len);
void stitch_tts_free(stitch_tts * t);
int32_t stitch_tts_sample_rate(stitch_tts * t);
/** Mono samples in [-1, 1] (malloc'd, free with stitch_free). `lang` may be NULL. */
float * stitch_tts_generate(stitch_tts * t, const char * text, int32_t sid, float speed, const char * lang, int32_t * out_count, int32_t * out_rate,
                            char * err, size_t err_len);

#ifdef __cplusplus
}
#endif
