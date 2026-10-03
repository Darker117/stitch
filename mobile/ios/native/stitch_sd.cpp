// stable-diffusion.cpp on the iPhone — see stitch_native.h. Mirrors android/app/src/main/cpp/sd_jni.cpp (keep the two
// in step): Metal ("MTL0") instead of Vulkan, a C API with callbacks instead of JNI.
#include "stitch_native.h"

#include <cstdlib>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "stable-diffusion.h"

struct stitch_sd {
    sd_ctx_t * ctx = nullptr;
    ~stitch_sd() {
        if (ctx) free_sd_ctx(ctx);
    }
};

namespace {

std::once_flag g_init;
std::mutex g_err_mutex;
std::string g_last_error;

struct Callbacks {
    stitch_sd_progress progress = nullptr;
    stitch_sd_preview preview = nullptr;
    void * user = nullptr;
};
Callbacks g_cb;  // the image engine runs one job at a time

void log_cb(sd_log_level_t level, const char * text, void *) {
    if (level >= SD_LOG_ERROR) {
        std::lock_guard<std::mutex> lock(g_err_mutex);
        g_last_error = text ? text : "";
        while (!g_last_error.empty() && (g_last_error.back() == '\n' || g_last_error.back() == ' ')) g_last_error.pop_back();
    }
}

std::string take_error(const std::string & fallback) {
    std::lock_guard<std::mutex> lock(g_err_mutex);
    std::string e = g_last_error.empty() ? fallback : g_last_error;
    g_last_error.clear();
    return e;
}

void set_err(char * err, size_t len, const std::string & msg) {
    if (!err || len == 0) return;
    size_t n = std::min(len - 1, msg.size());
    memcpy(err, msg.data(), n);
    err[n] = '\0';
}

void progress_cb(int step, int steps, float, void *) {
    if (g_cb.progress) g_cb.progress(step, steps, g_cb.user);
}

void preview_cb(int step, int frame_count, sd_image_t * frames, bool, void *) {
    if (!g_cb.preview || frame_count < 1 || !frames || !frames[0].data) return;
    const sd_image_t & img = frames[0];
    g_cb.preview(step, img.data, (int) img.width, (int) img.height, (int) img.channel, g_cb.user);
}

const char * opt(const char * s) { return s && *s ? s : nullptr; }

}  // namespace

extern "C" {

stitch_sd * stitch_sd_load(const char * model, const char * vae, const char * taesd, bool gpu, int32_t n_threads, bool flash_attn, char * err, size_t err_len) {
    std::call_once(g_init, [] { sd_set_log_callback(log_cb, nullptr); });
    sd_ctx_params_t p;
    sd_ctx_params_init(&p);
    p.model_path = model;
    p.vae_path = opt(vae);
    p.taesd_path = opt(taesd);
    p.n_threads = n_threads > 0 ? n_threads : 4;
    p.enable_mmap = true;
    p.diffusion_flash_attn = flash_attn;
    p.vae_conv_direct = false;
    p.rng_type = CPU_RNG;  // same image for a seed on CPU and GPU
    p.backend = gpu ? "MTL0" : "cpu";
    p.conditioning_cache_size = 2;
    take_error("");
    sd_ctx_t * ctx = nullptr;
    try {
        ctx = new_sd_ctx(&p);
    } catch (const std::exception & e) {
        set_err(err, err_len, e.what());
        return nullptr;
    }
    if (!ctx) {
        set_err(err, err_len, take_error("stable-diffusion.cpp couldn't load this checkpoint (unsupported model or not enough memory)"));
        return nullptr;
    }
    auto * s = new stitch_sd();
    s->ctx = ctx;
    return s;
}

void stitch_sd_free(stitch_sd * s) {
    delete s;
}

const char * stitch_sd_version(stitch_sd * s) {
    return s ? sd_get_model_version_name(s->ctx) : "";
}

void stitch_sd_cancel(stitch_sd * s) {
    if (s) sd_cancel_generation(s->ctx, SD_CANCEL_ALL);
}

uint8_t * stitch_sd_generate(stitch_sd * s, const char * prompt, const char * negative, int32_t width, int32_t height, int32_t steps, float cfg,
                             int64_t seed, const char * sampler, const char * scheduler, int32_t clip_skip, const char * const * lora_paths,
                             const float * lora_scales, int32_t lora_count, bool previews, stitch_sd_progress progress, stitch_sd_preview preview,
                             void * user, int32_t * out_width, int32_t * out_height, char * err, size_t err_len) {
    if (!s) return nullptr;
    std::vector<sd_lora_t> loras;
    for (int32_t i = 0; i < lora_count; i++) loras.push_back(sd_lora_t{false, lora_scales ? lora_scales[i] : 1.0f, lora_paths[i]});

    sd_img_gen_params_t g;
    sd_img_gen_params_init(&g);
    g.prompt = prompt ? prompt : "";
    g.negative_prompt = negative ? negative : "";
    g.width = width;
    g.height = height;
    g.seed = seed;
    g.batch_count = 1;
    g.clip_skip = clip_skip;
    g.loras = loras.empty() ? nullptr : loras.data();
    g.lora_count = (uint32_t) loras.size();
    g.sample_params.sample_steps = steps;
    g.sample_params.guidance.txt_cfg = cfg;
    if (sampler && *sampler) {
        auto m = str_to_sample_method(sampler);
        if (m != SAMPLE_METHOD_COUNT) g.sample_params.sample_method = m;
    }
    if (scheduler && *scheduler) {
        auto sc = str_to_scheduler(scheduler);
        if (sc != SCHEDULER_COUNT) g.sample_params.scheduler = sc;
    }

    g_cb = Callbacks{progress, previews ? preview : nullptr, user};
    sd_set_progress_callback(progress_cb, nullptr);
    sd_set_preview_callback(previews ? preview_cb : nullptr, previews ? PREVIEW_PROJ : PREVIEW_NONE, 1, true, false, nullptr);

    sd_image_t * images = nullptr;
    int count = 0;
    bool ok = false;
    take_error("");
    try {
        sd_cancel_generation(s->ctx, SD_CANCEL_RESET);
        ok = generate_image(s->ctx, &g, &images, &count);
    } catch (const std::exception & e) {
        std::lock_guard<std::mutex> lock(g_err_mutex);
        g_last_error = e.what();
        ok = false;
    }
    sd_set_progress_callback(nullptr, nullptr);
    sd_set_preview_callback(nullptr, PREVIEW_NONE, 1, true, false, nullptr);
    g_cb = Callbacks{};

    if (!ok || count < 1 || !images || !images[0].data) {
        if (images) free_sd_images(images, count);
        set_err(err, err_len, take_error("Image generation failed"));
        return nullptr;
    }
    const sd_image_t & img = images[0];
    size_t n = (size_t) img.width * img.height;
    auto * out = static_cast<uint8_t *>(malloc(n * 3));
    if (out) {
        for (size_t i = 0; i < n; i++) {
            const uint8_t * px = img.data + i * img.channel;
            uint8_t * o = out + i * 3;
            o[0] = px[0];
            o[1] = img.channel > 1 ? px[1] : px[0];
            o[2] = img.channel > 2 ? px[2] : px[0];
        }
    }
    *out_width = (int32_t) img.width;
    *out_height = (int32_t) img.height;
    free_sd_images(images, count);
    if (!out) set_err(err, err_len, "Out of memory");
    return out;
}

}  // extern "C"
