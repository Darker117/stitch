// JNI for device/text/LlamaNative.kt: llama.cpp chat on the phone, plus libmtmd for multimodal GGUFs.
// One Session = one loaded GGUF + its context (+ its projector, when the model has one: pictures and sound in, and for
// LFM3-Omni / LFM3-Audio speech out). Chat templates come from the GGUF (Jinja, through llama.cpp's common chat code).
// The KV cache is reused across requests: a new prompt only evaluates what differs from what's already in the cache, so
// a chat's history isn't reprocessed every turn. Models whose memory can't be cut back (recurrent / hybrid layers —
// LFM2/LFM3's convolutions —, sliding-window attention) keep a checkpoint of that state just before the last prompt
// token, so the next turn restarts from there instead of from the beginning. Text streams back as UTF-8 byte chunks
// (never split inside a character); speech as 16-bit PCM chunks. The Kotlin side handles stop strings and reasoning tags.
#include <android/log.h>
#include <jni.h>

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstring>
#include <stdexcept>
#include <string>
#include <vector>

#include "chat.h"
#include "common.h"
#include "llama.h"
#include "mtmd.h"
#include "mtmd-helper.h"
#include "stitch_backends.h"
#include <nlohmann/json.hpp>

#define TAG "StitchLlama"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, TAG, __VA_ARGS__)
#define LOGW(...) __android_log_print(ANDROID_LOG_WARN, TAG, __VA_ARGS__)

using json = nlohmann::ordered_json;

namespace {

/** A position no prompt can match (what a spoken reply left in the cache). */
constexpr llama_token NO_KEY = -1;

/** The partial state (recurrent / sliding-window layers) at `pos`, for memories that can't be cut back. */
struct Checkpoint {
    size_t pos = 0;
    std::vector<uint8_t> data;
    void clear() {
        pos = 0;
        data.clear();
        data.shrink_to_fit();
    }
};

/**
 * A sequence of the KV cache. Lane 0 holds the chat; lane 1 the side work (hearing a recording, speaking a line), so
 * it never costs the chat its cached history. `cached` = one key per position: a token, a media chunk's mark
 * (negative), or NO_KEY.
 */
struct Lane {
    std::vector<llama_token> cached;
    Checkpoint ckpt;
};

struct Session {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    const llama_vocab * vocab = nullptr;
    common_chat_templates_ptr tmpls;
    mtmd_context * mctx = nullptr;   // the projector, when loaded
    mtmd_helper::gen_audio gen;      // speech out (made on first use)
    Lane lanes[2];
    bool needs_ckpt = false;
    std::atomic<bool> abort{false};
    int n_ctx = 0;
    int n_batch = 512;
    bool gpu = false;
    std::string device;

    ~Session() {
        gen.ctx.reset();
        if (mctx) mtmd_free(mctx);
        if (ctx) llama_free(ctx);
        if (model) llama_model_free(model);
    }

    /** Drops a lane's sequence from the cache. */
    void forget(int seq) {
        llama_memory_seq_rm(llama_get_memory(ctx), seq, -1, -1);
        lanes[seq].cached.clear();
        lanes[seq].ckpt.clear();
    }
};

std::string g_lib_dir;

std::string jstr(JNIEnv * env, jstring s) {
    if (!s) return "";
    const char * c = env->GetStringUTFChars(s, nullptr);
    std::string out(c ? c : "");
    if (c) env->ReleaseStringUTFChars(s, c);
    return out;
}

/** Kotlin passes text as UTF-8 byte arrays: JNI strings are "modified UTF-8", which mangles emoji. */
std::string jbytes(JNIEnv * env, jbyteArray a) {
    if (!a) return "";
    jsize n = env->GetArrayLength(a);
    std::string out((size_t) n, '\0');
    env->GetByteArrayRegion(a, 0, n, reinterpret_cast<jbyte *>(out.data()));
    return out;
}

std::vector<std::string> jstrings(JNIEnv * env, jobjectArray a) {
    std::vector<std::string> out;
    if (!a) return out;
    jsize n = env->GetArrayLength(a);
    for (jsize i = 0; i < n; i++) {
        auto s = (jstring) env->GetObjectArrayElement(a, i);
        out.push_back(jstr(env, s));
        env->DeleteLocalRef(s);
    }
    return out;
}

/** JSON made pure ASCII (non-ASCII as \u escapes), so it's safe for NewStringUTF. */
jstring jjson(JNIEnv * env, const json & o) {
    return env->NewStringUTF(o.dump(-1, ' ', true, json::error_handler_t::replace).c_str());
}

void throw_java(JNIEnv * env, const std::string & msg) {
    jclass cls = env->FindClass("java/lang/RuntimeException");
    env->ThrowNew(cls, msg.c_str());
}

void log_cb(ggml_log_level level, const char * text, void *) {
    // Keep logcat quiet: warnings and errors only (CONT lines are the loader's progress dots).
    if (level < GGML_LOG_LEVEL_WARN || level == GGML_LOG_LEVEL_CONT) return;
    __android_log_print(level >= GGML_LOG_LEVEL_ERROR ? ANDROID_LOG_ERROR : ANDROID_LOG_WARN, TAG, "%s", text);
}

bool abort_cb(void * data) {
    return static_cast<Session *>(data)->abort.load();
}

/** Length of the longest prefix of `s` that doesn't end inside a UTF-8 sequence. */
size_t utf8_complete(const std::string & s) {
    size_t n = s.size();
    for (size_t back = 1; back <= 4 && back <= n; back++) {
        unsigned char c = (unsigned char) s[n - back];
        if ((c & 0xC0) == 0x80) continue;  // continuation byte: keep looking for the lead byte
        size_t need = (c & 0x80) == 0 ? 1 : (c & 0xE0) == 0xC0 ? 2 : (c & 0xF0) == 0xE0 ? 3 : (c & 0xF8) == 0xF0 ? 4 : 1;
        return back >= need ? n : n - back;
    }
    return n;
}

/** KV bytes per token for an f16 cache (rough: ignores SWA and hybrid layers, which only make it smaller). */
double kv_bytes_per_token(const llama_model * model) {
    int n_layer = llama_model_n_layer(model);
    int n_head = std::max(1, llama_model_n_head(model));
    int n_head_kv = std::max(1, llama_model_n_head_kv(model));
    int n_embd = llama_model_n_embd(model);
    double head_dim = (double) n_embd / n_head;
    return 2.0 /* K+V */ * n_layer * n_head_kv * head_dim * 2.0 /* f16 */;
}

/** A media chunk's mark in `cached`: the same picture / sound (its content hash) gives the same mark. */
llama_token media_key(const char * id) {
    uint32_t h = 2166136261u;
    for (const char * p = id ? id : ""; *p; p++) {
        h ^= (unsigned char) *p;
        h *= 16777619u;
    }
    return -2 - (llama_token) (h & 0x3fffffff);
}

// ─── Prompts: text, or text with pictures / sound (libmtmd chunks) ───────────────────────────────────────────────────

struct Prompt {
    mtmd::input_chunks_ptr chunks;   // with media
    std::vector<llama_token> tokens; // text only
    std::vector<llama_token> keys;   // one per position
    struct Span {
        size_t start, n, chunk;
        bool media;
    };
    std::vector<Span> spans;

    const llama_token * text_of(const Span & sp) const {
        if (!chunks) return tokens.data() + sp.start;
        size_t n = 0;
        return mtmd_input_chunk_get_tokens_text(mtmd_input_chunks_get(chunks.get(), sp.chunk), &n);
    }

    /** `r` moved back to the start of a media chunk it falls inside (a chunk is evaluated whole). */
    size_t align(size_t r) const {
        for (const auto & sp : spans)
            if (sp.media && r > sp.start && r < sp.start + sp.n) return sp.start;
        return r;
    }
};

std::string base_name(const std::string & p) {
    size_t i = p.find_last_of('/');
    return i == std::string::npos ? p : p.substr(i + 1);
}

/** `media` = files in the order of the prompt's media markers (mtmd_default_marker()). */
Prompt build_prompt(Session * s, const std::string & text, const std::vector<std::string> & media) {
    Prompt p;
    if (media.empty()) {
        p.tokens = common_tokenize(s->vocab, text, true, true);
        p.keys = p.tokens;
        p.spans.push_back({0, p.tokens.size(), 0, false});
        return p;
    }
    if (!s->mctx) throw std::runtime_error("This model has no projector loaded, so it can't take pictures or sound.");
    std::vector<mtmd::bitmap_ptr> bitmaps;
    std::vector<const mtmd_bitmap *> raw;
    for (const auto & path : media) {
        auto w = mtmd_helper_bitmap_init_from_file(s->mctx, path.c_str(), false, mtmd_helper_init_opt_default());
        if (w.video_ctx) mtmd_helper_video_free(w.video_ctx);
        if (!w.bitmap) throw std::runtime_error("Couldn't read " + base_name(path) + " (pictures: JPEG, PNG, BMP, GIF; sound: WAV, MP3, FLAC).");
        const bool audio = mtmd_bitmap_is_audio(w.bitmap);
        if (audio ? !mtmd_support_audio(s->mctx) : !mtmd_support_vision(s->mctx)) {
            mtmd_bitmap_free(w.bitmap);
            throw std::runtime_error(std::string("This model can't take ") + (audio ? "sound." : "pictures."));
        }
        bitmaps.emplace_back(w.bitmap);
        raw.push_back(w.bitmap);
    }
    mtmd_input_text in{};
    in.text = text.c_str();
    in.text_len = text.size();
    in.add_special = true;
    in.parse_special = true;
    p.chunks.reset(mtmd_input_chunks_init());
    int32_t rc = mtmd_tokenize(s->mctx, p.chunks.get(), &in, raw.data(), raw.size());
    if (rc == 1) throw std::runtime_error("The prompt's pictures and sounds don't match their places in it.");
    if (rc != 0) throw std::runtime_error("Couldn't prepare the picture or sound for the model.");
    for (size_t i = 0; i < mtmd_input_chunks_size(p.chunks.get()); i++) {
        const mtmd_input_chunk * c = mtmd_input_chunks_get(p.chunks.get(), i);
        if (mtmd_input_chunk_get_type(c) == MTMD_INPUT_CHUNK_TYPE_TEXT) {
            size_t n = 0;
            const llama_token * toks = mtmd_input_chunk_get_tokens_text(c, &n);
            p.spans.push_back({p.keys.size(), n, i, false});
            p.keys.insert(p.keys.end(), toks, toks + n);
        } else {
            size_t n = (size_t) mtmd_input_chunk_get_n_pos(c);
            p.spans.push_back({p.keys.size(), n, i, true});
            p.keys.insert(p.keys.end(), n, media_key(mtmd_input_chunk_get_id(c)));
        }
    }
    return p;
}

bool decode_text(Session * s, int seq, const llama_token * toks, size_t n, llama_pos pos0, bool logits_last) {
    for (size_t i = 0; i < n; i += (size_t) s->n_batch) {
        int m = (int) std::min<size_t>(s->n_batch, n - i);
        llama_batch b = llama_batch_init(m, 0, 1);
        for (int j = 0; j < m; j++) {
            b.token[j] = toks[i + j];
            b.pos[j] = pos0 + (llama_pos) (i + j);
            b.n_seq_id[j] = 1;
            b.seq_id[j][0] = seq;
            b.logits[j] = logits_last && i + j == n - 1;
        }
        b.n_tokens = m;
        int rc = llama_decode(s->ctx, b);
        llama_batch_free(b);
        if (rc != 0) return false;
    }
    return true;
}

/** Positions [a, b) of the prompt (a at a chunk boundary or inside text), logits for b-1 when asked. */
bool eval_range(Session * s, int seq, const Prompt & p, size_t a, size_t b, bool logits_last) {
    for (const auto & sp : p.spans) {
        size_t s0 = sp.start, s1 = sp.start + sp.n;
        if (s1 <= a || s0 >= b) continue;
        if (sp.media) {
            const mtmd_input_chunk * c = mtmd_input_chunks_get(p.chunks.get(), sp.chunk);
            llama_pos np = (llama_pos) s0;
            if (mtmd_helper_eval_chunk_single(s->mctx, s->ctx, c, (llama_pos) s0, seq, s->n_batch, false, &np) != 0) return false;
        } else {
            size_t from = std::max(a, s0), to = std::min(b, s1);
            if (!decode_text(s, seq, p.text_of(sp) + (from - s0), to - from, (llama_pos) from, logits_last && to == b)) return false;
        }
        if (s->abort) return false;
    }
    return true;
}

struct EvalStats {
    size_t total = 0, reused = 0;
    long long ms = 0;
    bool aborted = false;
};

/**
 * Brings the KV cache to the prompt, reusing what's there: cuts it back to the common prefix (or restores the
 * checkpoint when the memory can't be cut), evaluates the rest and leaves the logits of the last position.
 */
EvalStats eval_prompt(Session * s, int seq, const Prompt & p) {
    using clock = std::chrono::steady_clock;
    EvalStats st;
    Lane & lane = s->lanes[seq];
    size_t total = p.keys.size();
    st.total = total;
    if (total == 0) throw std::runtime_error("Empty prompt");
    if ((int) total >= s->n_ctx - 8) {
        throw std::runtime_error("The conversation is " + std::to_string(total) + " tokens but this model's context on the phone is " +
                                 std::to_string(s->n_ctx) + ". Start a new chat or shorten the history.");
    }
    if (p.spans.back().media) throw std::runtime_error("A prompt can't end with a picture or sound.");

    size_t reuse = 0;
    while (reuse < lane.cached.size() && reuse < total && lane.cached[reuse] == p.keys[reuse]) reuse++;
    if (reuse >= total) reuse = total - 1;  // always evaluate the last position, for its logits
    reuse = p.align(reuse);

    llama_memory_t mem = llama_get_memory(s->ctx);
    if (reuse < lane.cached.size() && !llama_memory_seq_rm(mem, seq, (llama_pos) reuse, -1)) {
        const Checkpoint & ck = lane.ckpt;
        bool restored = !ck.data.empty() && ck.pos > 0 && ck.pos <= reuse && p.align(ck.pos) == ck.pos &&
                        llama_state_seq_set_data_ext(s->ctx, ck.data.data(), ck.data.size(), seq, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY) == ck.data.size() &&
                        llama_memory_seq_rm(mem, seq, (llama_pos) ck.pos, -1);
        if (restored) {
            reuse = ck.pos;
        } else {
            llama_memory_seq_rm(mem, seq, -1, -1);
            reuse = 0;
        }
    }
    lane.cached.resize(reuse);
    if (reuse < lane.ckpt.pos) lane.ckpt.clear();
    st.reused = reuse;

    auto t0 = clock::now();
    auto fail = [&](const char * what) {
        s->forget(seq);
        if (s->abort) {
            st.aborted = true;
            return;
        }
        throw std::runtime_error(what);
    };
    // A checkpoint just before the last position: the next turn usually shares everything up to there.
    size_t cut = total - 1;
    if (s->needs_ckpt && cut > reuse && p.align(cut) == cut) {
        if (!eval_range(s, seq, p, reuse, cut, false)) {
            fail("llama.cpp couldn't read the prompt");
            return st;
        }
        size_t n = llama_state_seq_get_size_ext(s->ctx, seq, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY);
        lane.ckpt.data.resize(n);
        if (n > 0 && llama_state_seq_get_data_ext(s->ctx, lane.ckpt.data.data(), n, seq, LLAMA_STATE_SEQ_FLAGS_PARTIAL_ONLY) == n) lane.ckpt.pos = cut;
        else lane.ckpt.clear();
        if (!eval_range(s, seq, p, cut, total, true)) {
            fail("llama.cpp couldn't read the prompt");
            return st;
        }
    } else if (!eval_range(s, seq, p, reuse, total, true)) {
        fail("llama.cpp couldn't read the prompt");
        return st;
    }
    lane.cached.assign(p.keys.begin(), p.keys.end());
    st.ms = std::chrono::duration_cast<std::chrono::milliseconds>(clock::now() - t0).count();
    return st;
}

llama_sampler * make_sampler(float temperature, float top_p, int top_k, float min_p, float repeat_penalty, int seed,
                             const std::vector<llama_logit_bias> & bias, int n_vocab) {
    auto cp = llama_sampler_chain_default_params();
    llama_sampler * smpl = llama_sampler_chain_init(cp);
    if (!bias.empty()) llama_sampler_chain_add(smpl, llama_sampler_init_logit_bias(n_vocab, (int32_t) bias.size(), bias.data()));
    if (repeat_penalty > 0 && repeat_penalty != 1.0f) llama_sampler_chain_add(smpl, llama_sampler_init_penalties(0, 64, repeat_penalty, 0.0f, 0.0f));
    if (temperature <= 0) {
        llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
    } else {
        if (top_k > 0) llama_sampler_chain_add(smpl, llama_sampler_init_top_k(top_k));
        if (top_p > 0 && top_p < 1) llama_sampler_chain_add(smpl, llama_sampler_init_top_p(top_p, 1));
        if (min_p > 0) llama_sampler_chain_add(smpl, llama_sampler_init_min_p(min_p, 1));
        llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
        llama_sampler_chain_add(smpl, llama_sampler_init_dist((uint32_t) seed));
    }
    return smpl;
}

/** Streams text to `sink.onBytes(byte[]): Boolean` and speech to `sink.onAudio(byte[] pcm16, int rate): Boolean`. */
struct Sink {
    JNIEnv * env;
    jobject obj;
    jmethodID on_bytes = nullptr;
    jmethodID on_audio = nullptr;
    std::string pending;

    Sink(JNIEnv * e, jobject o, bool audio) : env(e), obj(o) {
        jclass cls = env->GetObjectClass(obj);
        on_bytes = env->GetMethodID(cls, "onBytes", "([B)Z");
        if (audio && on_bytes) on_audio = env->GetMethodID(cls, "onAudio", "([BI)Z");
    }

    /** False = stop (the sink said so, or a Java exception is pending). */
    bool text(const std::string & piece, bool flush = false) {
        pending += piece;
        size_t ready = flush ? pending.size() : utf8_complete(pending);
        if (ready == 0) return true;
        jbyteArray bytes = env->NewByteArray((jsize) ready);
        env->SetByteArrayRegion(bytes, 0, (jsize) ready, reinterpret_cast<const jbyte *>(pending.data()));
        jboolean more = env->CallBooleanMethod(obj, on_bytes, bytes);
        env->DeleteLocalRef(bytes);
        pending.erase(0, ready);
        return !env->ExceptionCheck() && more;
    }

    bool audio(const float * pcm, size_t n, int rate) {
        if (!on_audio || n == 0) return true;
        std::vector<int16_t> s16(n);
        for (size_t i = 0; i < n; i++) s16[i] = (int16_t) std::max(-32768.0f, std::min(32767.0f, pcm[i] * 32767.0f));
        jbyteArray bytes = env->NewByteArray((jsize) (n * 2));
        env->SetByteArrayRegion(bytes, 0, (jsize) (n * 2), reinterpret_cast<const jbyte *>(s16.data()));
        jboolean more = env->CallBooleanMethod(obj, on_audio, bytes, (jint) rate);
        env->DeleteLocalRef(bytes);
        return !env->ExceptionCheck() && more;
    }
};

/** A text piece of a reply: control tokens stay out. */
std::string piece_of(Session * s, llama_token t) {
    return llama_vocab_is_control(s->vocab, t) ? "" : common_token_to_piece(s->ctx, t, false);
}

/**
 * Speech out (LFM3-Omni / LFM3-Audio): `prompt` is spoken on its own (n_past 0) or continues the sequence of `n_past`
 * positions (a reply in a conversation, `mode`: 0 the model picks, 1 text, 2 speech, 3 text and speech interleaved).
 */
json run_speech(Session * s, int seq, Sink & sink, const std::string & prompt, int32_t n_past, int mode, const std::string & lang,
                const std::string & voice, int max_steps, float temperature, float top_p, int top_k, float min_p,
                float repeat_penalty, int seed) {
    using clock = std::chrono::steady_clock;
    if (!s->mctx || mtmd_gen_audio_get_info(s->mctx).type == MTMD_GEN_AUDIO_TYPE_NONE)
        throw std::runtime_error("This model can't speak (no speech decoder in its projector).");
    if (!s->gen.valid()) s->gen.init(s->ctx, s->mctx);
    if (!s->gen.valid()) throw std::runtime_error("Couldn't start this model's speech decoder.");
    llama_set_embeddings(s->ctx, true);
    struct Restore {
        llama_context * ctx;
        ~Restore() { llama_set_embeddings(ctx, false); }
    } restore{s->ctx};

    s->gen.reset();
    mtmd_helper::gen_audio::inp inp;
    inp.set_prompt(prompt);
    inp.set_lang(lang);
    inp.set_voice(voice);
    inp.data.seq_id = seq;
    inp.data.n_past = n_past;
    inp.data.stream = true;
    inp.data.out_type = MTMD_HELPER_GEN_AUDIO_OUTTYPE_PCM;
    inp.data.out_mode = (mtmd_helper_gen_audio_out_mode) std::max(0, std::min(3, mode));
    if (seed > 0) inp.data.seed = (uint32_t) seed;
    if (s->gen.set_input(inp.get()) != 0) throw std::runtime_error("The speech decoder refused the prompt.");

    auto t0 = clock::now();
    int32_t ret;
    while ((ret = s->gen.step_prompt(s->n_batch)) > 0) {
        if (s->abort) break;
    }
    if (ret < 0) throw std::runtime_error("The speech decoder couldn't read the prompt.");
    auto t1 = clock::now();

    const int n_embd = llama_model_n_embd(s->model);
    std::vector<float> h_state;
    if (const float * h = llama_get_embeddings_ith(s->ctx, -1)) h_state.assign(h, h + n_embd);
    llama_sampler * smpl = make_sampler(temperature, top_p, top_k, min_p, repeat_penalty, seed, s->gen.logit_bias(), llama_vocab_n_tokens(s->vocab));
    struct Free {
        llama_sampler * p;
        ~Free() { llama_sampler_free(p); }
    } free_smpl{smpl};

    auto sample_next = [&]() -> llama_token {
        if (!s->gen.next_is_text()) return LLAMA_TOKEN_NULL;
        llama_token t = llama_sampler_sample(smpl, s->ctx, -1);
        llama_sampler_accept(smpl, t);
        return t;
    };

    llama_memory_t mem = llama_get_memory(s->ctx);
    std::string stop = "length";
    int steps = 0, n_text = 0, frames = 0;
    int64_t samples = 0;
    int rate = mtmd_gen_audio_get_info(s->mctx).sample_rate;
    llama_token sampled = sample_next();
    while (true) {
        bool end = false;
        const float * h_next = nullptr;
        if (s->gen.step_gen(sampled, h_state.empty() ? nullptr : h_state.data(), &h_next, &end) != 0) throw std::runtime_error("Speech generation failed.");
        std::string text;
        if (sampled != LLAMA_TOKEN_NULL && !end) {
            text = piece_of(s, sampled);
            n_text++;
        }
        if (h_next) {
            h_state.assign(h_next, h_next + n_embd);
            frames++;
        }
        steps++;
        bool full = llama_memory_seq_pos_max(mem, seq) + 2 >= s->n_ctx;
        bool done = end || s->abort || full || (max_steps > 0 && steps >= max_steps);
        if (end) stop = "eog";
        if (s->abort) stop = "abort";
        if (!done) sampled = sample_next();
        if (done) s->gen.flush();
        int32_t sr = 0;
        const char * data = nullptr;
        size_t len = 0;
        bool more = true;
        if (s->gen.get_output(&sr, &data, &len) == 0 && len > 0) {
            if (sr > 0) rate = sr;
            samples += (int64_t) (len / sizeof(float));
            more = sink.audio(reinterpret_cast<const float *>(data), len / sizeof(float), rate);
        }
        if (!text.empty()) more = sink.text(text) && more;
        if (!more && !done) {
            stop = "sink";
            done = true;
        }
        if (done) break;
    }
    sink.text("", true);
    auto t2 = clock::now();
    using ms = std::chrono::milliseconds;
    return {{"stop", stop},
            {"textTokens", n_text},
            {"frames", frames},
            {"samples", samples},
            {"sampleRate", rate},
            {"promptMs", std::chrono::duration_cast<ms>(t1 - t0).count()},
            {"genMs", std::chrono::duration_cast<ms>(t2 - t1).count()}};
}

}  // namespace

extern "C" {

JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_init(JNIEnv * env, jclass, jstring lib_dir) {
    g_lib_dir = jstr(env, lib_dir);
    llama_log_set(log_cb, nullptr);
    mtmd_helper_log_set(log_cb, nullptr);
    std::string cpu = stitch::load_cpu_backend(g_lib_dir);
    if (cpu.empty()) {
        throw_java(env, "llama.cpp couldn't load a CPU backend for this phone");
        return nullptr;
    }
    llama_backend_init();
    return env->NewStringUTF(stitch::backends_json().c_str());
}

JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_loadGpu(JNIEnv * env, jclass) {
    return env->NewStringUTF(stitch::load_gpu_backend(g_lib_dir).c_str());
}

JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_systemInfo(JNIEnv * env, jclass) {
    return env->NewStringUTF(llama_print_system_info());
}

JNIEXPORT jlong JNICALL Java_com_stitch_mobile_device_text_LlamaNative_load(
        JNIEnv * env, jclass, jstring jpath, jboolean gpu, jint n_ctx, jint n_threads, jint n_batch) {
    std::string path = jstr(env, jpath);
    auto * s = new Session();
    try {
        llama_model_params mp = llama_model_default_params();
        mp.load_mode = LLAMA_LOAD_MODE_MMAP;
        ggml_backend_dev_t devices[2] = {nullptr, nullptr};
        if (gpu) {
            for (size_t i = 0; i < ggml_backend_dev_count(); i++) {
                ggml_backend_dev_t dev = ggml_backend_dev_get(i);
                auto type = ggml_backend_dev_type(dev);
                if (type == GGML_BACKEND_DEVICE_TYPE_GPU || type == GGML_BACKEND_DEVICE_TYPE_IGPU) {
                    devices[0] = dev;
                    s->device = ggml_backend_dev_description(dev);
                    break;
                }
            }
            if (!devices[0]) throw std::runtime_error("No GPU device for llama.cpp on this phone");
            mp.n_gpu_layers = 999;
        } else {
            mp.n_gpu_layers = 0;
            s->device = "CPU";
        }
        mp.devices = devices;  // NULL-terminated; empty = CPU only
        s->model = llama_model_load_from_file(path.c_str(), mp);
        if (!s->model) throw std::runtime_error("llama.cpp couldn't load " + base_name(path) +
                                                " (unsupported architecture, a damaged file, or not enough memory)");
        s->vocab = llama_model_get_vocab(s->model);
        s->gpu = gpu;
        s->needs_ckpt = llama_model_is_recurrent(s->model) || llama_model_is_hybrid(s->model) || llama_model_n_swa(s->model) > 0;

        int train = llama_model_n_ctx_train(s->model);
        int ctx_len = n_ctx > 0 ? n_ctx : 4096;
        if (train > 0) ctx_len = std::min(ctx_len, train);
        // Keep the KV cache within ~1.5 GB on the phone.
        double per_tok = kv_bytes_per_token(s->model);
        if (per_tok > 0) ctx_len = std::min(ctx_len, (int) std::max(1024.0, 1.5e9 / per_tok));
        ctx_len = std::max(512, ctx_len);

        llama_context_params cp = llama_context_default_params();
        cp.n_ctx = ctx_len;
        cp.n_batch = n_batch > 0 ? n_batch : 512;
        cp.n_ubatch = cp.n_batch;
        cp.n_threads = n_threads > 0 ? n_threads : 4;
        cp.n_threads_batch = cp.n_threads;
        cp.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_AUTO;
        cp.op_offload = gpu;
        cp.no_perf = true;
        // Two lanes (the chat + side work) sharing one cache, so the chat keeps the whole context.
        cp.n_seq_max = 2;
        cp.kv_unified = true;
        s->ctx = llama_init_from_model(s->model, cp);
        if (!s->ctx) throw std::runtime_error("llama.cpp couldn't create a context of " + std::to_string(ctx_len) + " tokens (not enough memory?)");
        llama_set_abort_callback(s->ctx, abort_cb, s);
        s->n_ctx = (int) llama_n_ctx(s->ctx);
        s->n_batch = (int) cp.n_batch;
        try {
            s->tmpls = common_chat_templates_init(s->model, "");
        } catch (const std::exception & e) {
            LOGW("chat template failed to parse (%s); using chatml", e.what());
            s->tmpls = common_chat_templates_init(s->model, "chatml");
        }
        char desc[256] = {0};
        llama_model_desc(s->model, desc, sizeof(desc));
        LOGI("loaded %s on %s: n_ctx %d (trained %d), %d threads%s", desc, s->device.c_str(), s->n_ctx, train, cp.n_threads,
             s->needs_ckpt ? ", checkpoints" : "");
        return reinterpret_cast<jlong>(s);
    } catch (const std::exception & e) {
        delete s;
        throw_java(env, e.what());
    } catch (...) {
        delete s;
        throw_java(env, "llama.cpp failed to load the model");
    }
    return 0;
}

/**
 * Loads the model's projector (mmproj): pictures / sound in, and speech out for models that have a speech decoder.
 * Returns JSON {vision, audio, speech, audioRate, speechRate}.
 */
JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_loadProjector(
        JNIEnv * env, jclass, jlong handle, jstring jpath, jboolean gpu, jint n_threads) {
    auto * s = reinterpret_cast<Session *>(handle);
    std::string path = jstr(env, jpath);
    try {
        s->gen.ctx.reset();
        if (s->mctx) {
            mtmd_free(s->mctx);
            s->mctx = nullptr;
        }
        mtmd_context_params mp = mtmd_context_params_default();
        mp.use_gpu = gpu;
        mp.n_threads = n_threads > 0 ? n_threads : 4;
        mp.print_timings = false;
        mp.warmup = false;
        mp.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_AUTO;
        // A picture in at most ~320 tokens on a phone (models with dynamic resolution; the default read ~1000 for a
        // square picture: 28 s of prompt on a Pixel 8a CPU).
        mp.image_max_tokens = 320;
        s->mctx = mtmd_init_from_file(path.c_str(), s->model, mp);
        if (!s->mctx) throw std::runtime_error("llama.cpp couldn't load the projector " + base_name(path) + " (does it belong to this model?)");
        mtmd_helper_cap caps = mtmd_helper_get_capabilities(s->model, s->mctx);
        json o = {{"vision", caps.vision},
                  {"audio", caps.audio},
                  {"speech", caps.audio_gen},
                  {"audioRate", caps.audio ? mtmd_get_audio_sample_rate(s->mctx) : 0},
                  {"speechRate", caps.audio_gen ? mtmd_gen_audio_get_info(s->mctx).sample_rate : 0},
                  {"marker", mtmd_default_marker()}};
        LOGI("projector %s: vision %d, audio %d, speech %d", base_name(path).c_str(), caps.vision, caps.audio, caps.audio_gen);
        return jjson(env, o);
    } catch (const std::exception & e) {
        throw_java(env, e.what());
    }
    return nullptr;
}

JNIEXPORT void JNICALL Java_com_stitch_mobile_device_text_LlamaNative_free(JNIEnv *, jclass, jlong handle) {
    delete reinterpret_cast<Session *>(handle);
}

JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_describe(JNIEnv * env, jclass, jlong handle) {
    auto * s = reinterpret_cast<Session *>(handle);
    char desc[256] = {0};
    llama_model_desc(s->model, desc, sizeof(desc));
    json o = {{"desc", desc}, {"nCtx", s->n_ctx}, {"nCtxTrain", llama_model_n_ctx_train(s->model)}, {"device", s->device},
              {"sizeBytes", llama_model_size(s->model)}, {"params", llama_model_n_params(s->model)},
              {"template", common_chat_templates_source(s->tmpls.get()).size() > 0}, {"checkpoints", s->needs_ckpt}};
    if (s->mctx) {
        mtmd_helper_cap caps = mtmd_helper_get_capabilities(s->model, s->mctx);
        o["vision"] = caps.vision;
        o["audio"] = caps.audio;
        o["speech"] = caps.audio_gen;
    }
    return jjson(env, o);
}

/**
 * Applies the model's chat template. `messages` is a JSON array of {role, content} (a content may hold media markers,
 * one per picture / sound passed to generate). Returns JSON with the prompt, the same chat without the generation
 * prompt (`context`, for spoken replies) and what the template says about reasoning: its start/end tags and the
 * generation prompt (which may already open a reasoning block, e.g. Qwen3 "Thinking" models, so the reply starts
 * mid-thought).
 */
JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_render(
        JNIEnv * env, jclass, jlong handle, jbyteArray jmessages, jboolean enable_thinking) {
    auto * s = reinterpret_cast<Session *>(handle);
    try {
        json arr = json::parse(jbytes(env, jmessages));
        common_chat_templates_inputs in;
        for (auto & m : arr) {
            common_chat_msg msg;
            msg.role = m.value("role", "user");
            msg.content = m.value("content", "");
            in.messages.push_back(std::move(msg));
        }
        in.add_generation_prompt = true;
        in.use_jinja = true;
        in.enable_thinking = enable_thinking;
        in.add_bos = llama_vocab_get_add_bos(s->vocab);
        in.add_eos = llama_vocab_get_add_eos(s->vocab);
        common_chat_params p;
        try {
            p = common_chat_templates_apply(s->tmpls.get(), in);
        } catch (const std::exception & e) {
            LOGW("jinja template failed (%s); retrying with the legacy template engine", e.what());
            in.use_jinja = false;
            p = common_chat_templates_apply(s->tmpls.get(), in);
        }
        std::string context;
        try {
            common_chat_templates_inputs ctx_in = in;
            ctx_in.add_generation_prompt = false;
            context = common_chat_templates_apply(s->tmpls.get(), ctx_in).prompt.str();
        } catch (const std::exception &) {
            context.clear();
        }
        json o = {{"prompt", p.prompt.str()},
                  {"context", context},
                  {"generationPrompt", p.generation_prompt},
                  {"supportsThinking", p.supports_thinking},
                  {"thinkingStart", p.thinking_start_tag},
                  {"thinkingEnds", p.thinking_end_tags},
                  {"stops", p.additional_stops},
                  {"format", common_chat_format_name(p.format)}};
        return jjson(env, o);
    } catch (const std::exception & e) {
        throw_java(env, std::string("Chat template failed: ") + e.what());
    }
    return nullptr;
}

/**
 * Generates a reply to `prompt` (already templated; `media` = files for its media markers, or null) on `lane` (0 =
 * the chat, 1 = side work: hearing a recording, a one-off question — the chat's cache stays). Pieces go to
 * `sink.onBytes(byte[]): Boolean` (false = stop).
 * Returns JSON: {stop: "eog"|"length"|"abort"|"sink", promptTokens, reusedTokens, genTokens, promptMs, genMs}.
 */
JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_generate(
        JNIEnv * env, jclass, jlong handle, jint lane, jbyteArray jprompt, jobjectArray jmedia, jint max_tokens, jfloat temperature,
        jfloat top_p, jint top_k, jfloat min_p, jfloat repeat_penalty, jint seed, jobject sink) {
    auto * s = reinterpret_cast<Session *>(handle);
    s->abort = false;
    Sink out(env, sink, false);
    if (!out.on_bytes) return nullptr;  // NoSuchMethodError pending
    const int seq = lane == 1 ? 1 : 0;
    Lane & ln = s->lanes[seq];

    llama_sampler * smpl = nullptr;
    try {
        using clock = std::chrono::steady_clock;
        Prompt p = build_prompt(s, jbytes(env, jprompt), jstrings(env, jmedia));
        EvalStats st = eval_prompt(s, seq, p);
        if (st.aborted) return jjson(env, {{"stop", "abort"}, {"promptTokens", st.total}, {"reusedTokens", st.reused}, {"genTokens", 0}, {"promptMs", 0}, {"genMs", 0}});
        auto t1 = clock::now();

        smpl = make_sampler(temperature, top_p, top_k, min_p, repeat_penalty, seed, {}, 0);
        std::string stop = "length";
        int gen = 0;
        int limit = max_tokens > 0 ? max_tokens : s->n_ctx;
        while (gen < limit) {
            if (s->abort) { stop = "abort"; break; }
            if ((int) ln.cached.size() >= s->n_ctx - 1) { stop = "length"; break; }
            llama_token t = llama_sampler_sample(smpl, s->ctx, -1);
            if (llama_vocab_is_eog(s->vocab, t)) { stop = "eog"; break; }
            gen++;
            if (!out.text(common_token_to_piece(s->ctx, t, true))) {
                stop = env->ExceptionCheck() ? "abort" : "sink";
                break;
            }
            llama_token one = t;
            if (!decode_text(s, seq, &one, 1, (llama_pos) ln.cached.size(), true)) {
                if (s->abort) { stop = "abort"; break; }
                throw std::runtime_error("llama_decode failed while generating");
            }
            ln.cached.push_back(t);
        }
        if (!env->ExceptionCheck()) out.text("", true);
        auto t2 = clock::now();
        llama_sampler_free(smpl);
        smpl = nullptr;
        // An aborted decode can leave a partial batch in the cache: start clean next time.
        if (stop == "abort") s->forget(seq);
        using ms = std::chrono::milliseconds;
        json o = {{"stop", stop},
                  {"promptTokens", st.total},
                  {"reusedTokens", st.reused},
                  {"genTokens", gen},
                  {"promptMs", st.ms},
                  {"genMs", std::chrono::duration_cast<ms>(t2 - t1).count()}};
        return jjson(env, o);
    } catch (const std::exception & e) {
        if (smpl) llama_sampler_free(smpl);
        if (!env->ExceptionCheck()) throw_java(env, e.what());
    }
    return nullptr;
}

/**
 * Speaks `text` (a model with a speech decoder: LFM3-Omni / LFM3-Audio) in `lang` ("en"…) with `voice` ("female" /
 * "male"; "" = the model's default). Speech goes to `sink.onAudio(byte[] pcm16, int rate)`. It runs on the side lane,
 * cleared before and after (the decoder evaluates its own prompt from the start); the chat's cache stays.
 * Returns JSON: {stop, frames, samples, sampleRate, promptMs, genMs}.
 */
JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_speak(
        JNIEnv * env, jclass, jlong handle, jbyteArray jtext, jstring jlang, jstring jvoice, jint seed, jint max_frames, jobject sink) {
    auto * s = reinterpret_cast<Session *>(handle);
    s->abort = false;
    Sink out(env, sink, true);
    if (!out.on_bytes || !out.on_audio) return nullptr;
    try {
        std::string text = jbytes(env, jtext), lang = jstr(env, jlang), voice = jstr(env, jvoice);
        std::string prompt = common_chat_get_tts_prompt(s->tmpls.get(), text, lang, voice);
        if (prompt.empty()) prompt = text;
        s->forget(1);
        json r;
        try {
            r = run_speech(s, 1, out, prompt, 0, 2, lang, voice, max_frames > 0 ? max_frames : 1500, 0.0f, 1.0f, 0, 0.0f, 1.0f, seed);
        } catch (...) {
            s->forget(1);
            throw;
        }
        s->forget(1);
        return jjson(env, r);
    } catch (const std::exception & e) {
        if (!env->ExceptionCheck()) throw_java(env, e.what());
    }
    return nullptr;
}

/**
 * A spoken reply in a conversation: `context` (the chat so far, templated without the generation prompt; `media` =
 * files for its markers, e.g. the user's recorded turn) is brought into the cache like a prompt, then the reply opens
 * with `header` (the template's generation prompt) and goes on as `mode` says (0 the model picks, 1 text, 2 speech,
 * 3 text and speech interleaved). Text → onBytes, speech → onAudio. The cache keeps the context for the next turn.
 * Returns JSON: {stop, promptTokens, reusedTokens, textTokens, frames, samples, sampleRate, promptMs, genMs}.
 */
JNIEXPORT jstring JNICALL Java_com_stitch_mobile_device_text_LlamaNative_converse(
        JNIEnv * env, jclass, jlong handle, jbyteArray jcontext, jobjectArray jmedia, jbyteArray jheader, jint mode, jint max_tokens,
        jfloat temperature, jfloat top_p, jint top_k, jfloat min_p, jfloat repeat_penalty, jint seed, jobject sink) {
    auto * s = reinterpret_cast<Session *>(handle);
    s->abort = false;
    Sink out(env, sink, true);
    if (!out.on_bytes || !out.on_audio) return nullptr;
    try {
        Prompt p = build_prompt(s, jbytes(env, jcontext), jstrings(env, jmedia));
        EvalStats st = eval_prompt(s, 0, p);
        if (st.aborted) return jjson(env, {{"stop", "abort"}, {"promptTokens", st.total}, {"reusedTokens", st.reused}});
        const int32_t n_past = (int32_t) s->lanes[0].cached.size();
        json r;
        try {
            r = run_speech(s, 0, out, jbytes(env, jheader), n_past, mode, "", "", max_tokens > 0 ? max_tokens : 1500, temperature, top_p, top_k,
                           min_p, repeat_penalty, seed);
        } catch (...) {
            s->forget(0);
            throw;
        }
        // The reply went into the cache after the context: no later prompt matches it (it's spoken), the context stays.
        llama_pos end = llama_memory_seq_pos_max(llama_get_memory(s->ctx), 0) + 1;
        if (r.value("stop", "") == "abort") s->forget(0);
        else if (end > n_past) s->lanes[0].cached.resize((size_t) end, NO_KEY);
        r["promptTokens"] = st.total;
        r["reusedTokens"] = st.reused;
        r["promptMs"] = (long long) r.value("promptMs", 0LL) + st.ms;
        return jjson(env, r);
    } catch (const std::exception & e) {
        if (!env->ExceptionCheck()) throw_java(env, e.what());
    }
    return nullptr;
}

JNIEXPORT void JNICALL Java_com_stitch_mobile_device_text_LlamaNative_abort(JNIEnv *, jclass, jlong handle) {
    if (handle) reinterpret_cast<Session *>(handle)->abort = true;
}

}  // extern "C"
