// llama.cpp chat on the iPhone — see stitch_native.h. Mirrors android/app/src/main/cpp/llama_jni.cpp (keep the two in
// step): Metal instead of Vulkan, statically linked backends instead of loadable ones, a C API instead of JNI.
#include "stitch_native.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <mutex>
#include <stdexcept>
#include <string>
#include <vector>

#include "chat.h"
#include "common.h"
#include "llama.h"
#include <nlohmann/json.hpp>

using json = nlohmann::ordered_json;

struct stitch_llama {
    llama_model * model = nullptr;
    llama_context * ctx = nullptr;
    const llama_vocab * vocab = nullptr;
    common_chat_templates_ptr tmpls;
    std::vector<llama_token> cached;  // tokens currently in the KV cache (sequence 0)
    std::atomic<bool> abort{false};
    int n_ctx = 0;
    int n_batch = 512;
    bool gpu = false;
    std::string device;

    ~stitch_llama() {
        if (ctx) llama_free(ctx);
        if (model) llama_model_free(model);
    }
};

namespace {

std::once_flag g_init;

void log_cb(ggml_log_level level, const char * text, void *) {
    if (level < GGML_LOG_LEVEL_WARN || level == GGML_LOG_LEVEL_CONT) return;
    fprintf(stderr, "[StitchLlama] %s", text);
}

void init_once() {
    std::call_once(g_init, [] {
        llama_log_set(log_cb, nullptr);
        llama_backend_init();
    });
}

void set_err(char * err, size_t len, const std::string & msg) {
    if (!err || len == 0) return;
    size_t n = std::min(len - 1, msg.size());
    memcpy(err, msg.data(), n);
    err[n] = '\0';
}

char * dup(const std::string & s) {
    char * out = static_cast<char *>(malloc(s.size() + 1));
    if (!out) return nullptr;
    memcpy(out, s.data(), s.size());
    out[s.size()] = '\0';
    return out;
}

char * dup_json(const json & o) {
    return dup(o.dump(-1, ' ', false, json::error_handler_t::replace));
}

bool abort_cb(void * data) {
    return static_cast<stitch_llama *>(data)->abort.load();
}

/** Length of the longest prefix of `s` that doesn't end inside a UTF-8 sequence. */
size_t utf8_complete(const std::string & s) {
    size_t n = s.size();
    for (size_t back = 1; back <= 4 && back <= n; back++) {
        unsigned char c = (unsigned char) s[n - back];
        if ((c & 0xC0) == 0x80) continue;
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
    return 2.0 * n_layer * n_head_kv * head_dim * 2.0;
}

}  // namespace

extern "C" {

stitch_llama * stitch_llama_load(const char * path, bool gpu, int32_t n_ctx, int32_t n_threads, int32_t n_batch, char * err, size_t err_len) {
    init_once();
    auto * s = new stitch_llama();
    try {
        std::string p = path ? path : "";
        llama_model_params mp = llama_model_default_params();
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
            if (!devices[0]) throw std::runtime_error("No Metal device for llama.cpp on this iPhone");
            mp.n_gpu_layers = 999;
        } else {
            mp.n_gpu_layers = 0;
            s->device = "CPU";
        }
        mp.devices = devices;
        s->model = llama_model_load_from_file(p.c_str(), mp);
        if (!s->model) throw std::runtime_error("llama.cpp couldn't load " + p.substr(p.find_last_of('/') + 1) +
                                                " (unsupported architecture, a damaged file, or not enough memory)");
        s->vocab = llama_model_get_vocab(s->model);
        s->gpu = gpu;

        int train = llama_model_n_ctx_train(s->model);
        int ctx_len = n_ctx > 0 ? n_ctx : 4096;
        if (train > 0) ctx_len = std::min(ctx_len, train);
        // iOS ends apps far below the phone's RAM: keep the KV cache within ~0.75 GB.
        double per_tok = kv_bytes_per_token(s->model);
        if (per_tok > 0) ctx_len = std::min(ctx_len, (int) std::max(1024.0, 0.75e9 / per_tok));
        ctx_len = std::max(512, ctx_len);

        llama_context_params cp = llama_context_default_params();
        cp.n_ctx = ctx_len;
        cp.n_batch = n_batch > 0 ? n_batch : 512;
        cp.n_ubatch = cp.n_batch;
        cp.n_threads = n_threads > 0 ? n_threads : 4;
        cp.n_threads_batch = cp.n_threads;
        cp.flash_attn_type = LLAMA_FLASH_ATTN_TYPE_AUTO;
        cp.no_perf = true;
        s->ctx = llama_init_from_model(s->model, cp);
        if (!s->ctx) throw std::runtime_error("llama.cpp couldn't create a context of " + std::to_string(ctx_len) + " tokens (not enough memory?)");
        llama_set_abort_callback(s->ctx, abort_cb, s);
        s->n_ctx = (int) llama_n_ctx(s->ctx);
        s->n_batch = (int) cp.n_batch;
        try {
            s->tmpls = common_chat_templates_init(s->model, "");
        } catch (const std::exception &) {
            s->tmpls = common_chat_templates_init(s->model, "chatml");
        }
        return s;
    } catch (const std::exception & e) {
        set_err(err, err_len, e.what());
    } catch (...) {
        set_err(err, err_len, "llama.cpp failed to load the model");
    }
    delete s;
    return nullptr;
}

void stitch_llama_free(stitch_llama * s) {
    delete s;
}

char * stitch_llama_describe(stitch_llama * s) {
    if (!s) return nullptr;
    char desc[256] = {0};
    llama_model_desc(s->model, desc, sizeof(desc));
    json o = {{"desc", desc}, {"nCtx", s->n_ctx}, {"nCtxTrain", llama_model_n_ctx_train(s->model)}, {"device", s->device},
              {"sizeBytes", llama_model_size(s->model)}, {"params", llama_model_n_params(s->model)},
              {"template", common_chat_templates_source(s->tmpls.get()).size() > 0}};
    return dup_json(o);
}

char * stitch_llama_render(stitch_llama * s, const char * messages_json, bool enable_thinking, char * err, size_t err_len) {
    if (!s) return nullptr;
    try {
        json arr = json::parse(messages_json ? messages_json : "[]");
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
        } catch (const std::exception &) {
            in.use_jinja = false;
            p = common_chat_templates_apply(s->tmpls.get(), in);
        }
        json o = {{"prompt", p.prompt},
                  {"generationPrompt", p.generation_prompt},
                  {"supportsThinking", p.supports_thinking},
                  {"thinkingStart", p.thinking_start_tag},
                  {"thinkingEnds", p.thinking_end_tags},
                  {"stops", p.additional_stops},
                  {"format", common_chat_format_name(p.format)}};
        return dup_json(o);
    } catch (const std::exception & e) {
        set_err(err, err_len, std::string("Chat template failed: ") + e.what());
    }
    return nullptr;
}

char * stitch_llama_generate(stitch_llama * s, const char * prompt, int32_t max_tokens, float temperature, float top_p, int32_t top_k,
                             float min_p, float repeat_penalty, uint32_t seed, stitch_sink sink, void * user, char * err, size_t err_len) {
    if (!s) return nullptr;
    s->abort = false;
    llama_sampler * smpl = nullptr;
    try {
        using clock = std::chrono::steady_clock;
        std::vector<llama_token> tokens = common_tokenize(s->vocab, prompt ? prompt : "", true, true);
        if (tokens.empty()) throw std::runtime_error("Empty prompt");
        if ((int) tokens.size() >= s->n_ctx - 8) {
            throw std::runtime_error("The conversation is " + std::to_string(tokens.size()) + " tokens but this model's context on the phone is " +
                                     std::to_string(s->n_ctx) + ". Start a new chat or shorten the history.");
        }

        // Reuse the cached prefix; always evaluate at least the last prompt token (for its logits).
        size_t reuse = 0;
        while (reuse < s->cached.size() && reuse < tokens.size() && s->cached[reuse] == tokens[reuse]) reuse++;
        if (reuse == tokens.size()) reuse--;
        llama_memory_t mem = llama_get_memory(s->ctx);
        if (!llama_memory_seq_rm(mem, 0, (llama_pos) reuse, -1)) {
            llama_memory_clear(mem, false);
            reuse = 0;
        }
        s->cached.resize(reuse);

        auto t0 = clock::now();
        for (size_t i = reuse; i < tokens.size(); i += s->n_batch) {
            int n = (int) std::min<size_t>(s->n_batch, tokens.size() - i);
            int rc = llama_decode(s->ctx, llama_batch_get_one(tokens.data() + i, n));
            if (rc != 0) {
                llama_memory_clear(mem, false);
                s->cached.clear();
                if (s->abort) return dup_json({{"stop", "abort"}, {"promptTokens", tokens.size()}, {"reusedTokens", reuse}, {"genTokens", 0}, {"promptMs", 0}, {"genMs", 0}});
                throw std::runtime_error("llama_decode failed on the prompt (" + std::to_string(rc) + ")");
            }
            s->cached.insert(s->cached.end(), tokens.begin() + i, tokens.begin() + i + n);
        }
        auto t1 = clock::now();

        auto cp = llama_sampler_chain_default_params();
        smpl = llama_sampler_chain_init(cp);
        if (repeat_penalty > 0 && repeat_penalty != 1.0f) llama_sampler_chain_add(smpl, llama_sampler_init_penalties(0, 64, repeat_penalty, 0.0f, 0.0f));
        if (temperature <= 0) {
            llama_sampler_chain_add(smpl, llama_sampler_init_greedy());
        } else {
            if (top_k > 0) llama_sampler_chain_add(smpl, llama_sampler_init_top_k(top_k));
            if (top_p > 0 && top_p < 1) llama_sampler_chain_add(smpl, llama_sampler_init_top_p(top_p, 1));
            if (min_p > 0) llama_sampler_chain_add(smpl, llama_sampler_init_min_p(min_p, 1));
            llama_sampler_chain_add(smpl, llama_sampler_init_temp(temperature));
            llama_sampler_chain_add(smpl, llama_sampler_init_dist(seed));
        }

        std::string pending;
        std::string stop = "length";
        int gen = 0;
        int limit = max_tokens > 0 ? max_tokens : s->n_ctx;
        while (gen < limit) {
            if (s->abort) { stop = "abort"; break; }
            if ((int) s->cached.size() >= s->n_ctx - 1) { stop = "length"; break; }
            llama_token t = llama_sampler_sample(smpl, s->ctx, -1);
            if (llama_vocab_is_eog(s->vocab, t)) { stop = "eog"; break; }
            gen++;
            pending += common_token_to_piece(s->ctx, t, true);
            size_t ready = utf8_complete(pending);
            if (ready > 0) {
                bool more = sink ? sink(pending.data(), ready, user) : true;
                pending.erase(0, ready);
                if (!more) { stop = "sink"; break; }
            }
            int rc = llama_decode(s->ctx, llama_batch_get_one(&t, 1));
            if (rc != 0) {
                if (s->abort) { stop = "abort"; break; }
                throw std::runtime_error("llama_decode failed while generating (" + std::to_string(rc) + ")");
            }
            s->cached.push_back(t);
        }
        if (!pending.empty() && sink) sink(pending.data(), pending.size(), user);
        auto t2 = clock::now();
        llama_sampler_free(smpl);
        smpl = nullptr;
        if (stop == "abort") {
            // An aborted decode can leave a partial batch in the cache: start clean next time.
            llama_memory_clear(mem, false);
            s->cached.clear();
        }
        using ms = std::chrono::milliseconds;
        json o = {{"stop", stop},
                  {"promptTokens", tokens.size()},
                  {"reusedTokens", reuse},
                  {"genTokens", gen},
                  {"promptMs", std::chrono::duration_cast<ms>(t1 - t0).count()},
                  {"genMs", std::chrono::duration_cast<ms>(t2 - t1).count()}};
        return dup_json(o);
    } catch (const std::exception & e) {
        if (smpl) llama_sampler_free(smpl);
        set_err(err, err_len, e.what());
    }
    return nullptr;
}

void stitch_llama_abort(stitch_llama * s) {
    if (s) s->abort = true;
}

void stitch_free(void * p) {
    free(p);
}

}  // extern "C"
