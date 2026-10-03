// sherpa-onnx text-to-speech on the iPhone — see stitch_native.h. The engine config arrives as JSON with absolute paths
// (built by VoiceEngine.swift from the catalog `config`, like Android's VoiceEngine.kt) so the Swift side never has to
// keep C strings alive inside sherpa-onnx's structs.
#include "stitch_native.h"

#include <cstdlib>
#include <cstring>
#include <string>

#include <nlohmann/json.hpp>

#include "sherpa-onnx/c-api/c-api.h"

using json = nlohmann::json;

struct stitch_tts {
    const SherpaOnnxOfflineTts * tts = nullptr;
    ~stitch_tts() {
        if (tts) SherpaOnnxDestroyOfflineTts(tts);
    }
};

namespace {

void set_err(char * err, size_t len, const std::string & msg) {
    if (!err || len == 0) return;
    size_t n = std::min(len - 1, msg.size());
    memcpy(err, msg.data(), n);
    err[n] = '\0';
}

}  // namespace

extern "C" {

stitch_tts * stitch_tts_create(const char * config_json, char * err, size_t err_len) {
    try {
        json c = json::parse(config_json ? config_json : "{}");
        // Every string lives in `c` for the duration of SherpaOnnxCreateOfflineTts (it copies what it keeps).
        auto s = [&](const char * k) -> const char * {
            auto it = c.find(k);
            return it != c.end() && it->is_string() ? it->get_ref<const std::string &>().c_str() : "";
        };
        auto f = [&](const char * k, float def) { return c.contains(k) && c[k].is_number() ? c[k].get<float>() : def; };
        std::string engine = c.value("engine", "vits");

        SherpaOnnxOfflineTtsConfig cfg;
        memset(&cfg, 0, sizeof(cfg));
        cfg.model.num_threads = c.value("numThreads", 2);
        cfg.model.provider = "cpu";
        if (engine == "kokoro") {
            cfg.model.kokoro.model = s("model");
            cfg.model.kokoro.voices = s("voices");
            cfg.model.kokoro.tokens = s("tokens");
            cfg.model.kokoro.data_dir = s("dataDir");
            cfg.model.kokoro.lexicon = s("lexicon");
            cfg.model.kokoro.lang = s("lang");
            cfg.model.kokoro.length_scale = f("lengthScale", 1.0f);
        } else if (engine == "kitten") {
            cfg.model.kitten.model = s("model");
            cfg.model.kitten.voices = s("voices");
            cfg.model.kitten.tokens = s("tokens");
            cfg.model.kitten.data_dir = s("dataDir");
            cfg.model.kitten.length_scale = f("lengthScale", 1.0f);
        } else if (engine == "matcha") {
            cfg.model.matcha.acoustic_model = s("model");
            cfg.model.matcha.vocoder = s("vocoder");
            cfg.model.matcha.lexicon = s("lexicon");
            cfg.model.matcha.tokens = s("tokens");
            cfg.model.matcha.data_dir = s("dataDir");
            cfg.model.matcha.noise_scale = f("noiseScale", 1.0f);
            cfg.model.matcha.length_scale = f("lengthScale", 1.0f);
        } else {
            cfg.model.vits.model = s("model");
            cfg.model.vits.lexicon = s("lexicon");
            cfg.model.vits.tokens = s("tokens");
            cfg.model.vits.data_dir = s("dataDir");
            cfg.model.vits.noise_scale = f("noiseScale", 0.667f);
            cfg.model.vits.noise_scale_w = f("noiseScaleW", 0.8f);
            cfg.model.vits.length_scale = f("lengthScale", 1.0f);
        }
        cfg.rule_fsts = s("ruleFsts");
        cfg.max_num_sentences = 1;
        cfg.silence_scale = f("silenceScale", 0.2f);
        const SherpaOnnxOfflineTts * tts = SherpaOnnxCreateOfflineTts(&cfg);
        if (!tts) {
            set_err(err, err_len, "The voice model failed to load (a damaged or unsupported file?)");
            return nullptr;
        }
        auto * out = new stitch_tts();
        out->tts = tts;
        return out;
    } catch (const std::exception & e) {
        set_err(err, err_len, e.what());
    }
    return nullptr;
}

void stitch_tts_free(stitch_tts * t) {
    delete t;
}

int32_t stitch_tts_sample_rate(stitch_tts * t) {
    return t ? SherpaOnnxOfflineTtsSampleRate(t->tts) : 0;
}

float * stitch_tts_generate(stitch_tts * t, const char * text, int32_t sid, float speed, const char * lang, int32_t * out_count, int32_t * out_rate,
                            char * err, size_t err_len) {
    if (!t) return nullptr;
    SherpaOnnxGenerationConfig g;
    memset(&g, 0, sizeof(g));
    g.sid = sid;
    g.speed = speed;
    g.silence_scale = 0.2f;
    std::string extra;
    if (lang && *lang) {
        extra = json({{"lang", lang}}).dump();
        g.extra = extra.c_str();
    }
    const SherpaOnnxGeneratedAudio * audio = SherpaOnnxOfflineTtsGenerateWithConfig(t->tts, text ? text : "", &g, nullptr, nullptr);
    if (!audio || audio->n <= 0 || !audio->samples) {
        if (audio) SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
        set_err(err, err_len, "The voice model produced no audio for this text.");
        return nullptr;
    }
    auto * out = static_cast<float *>(malloc(sizeof(float) * (size_t) audio->n));
    if (out) memcpy(out, audio->samples, sizeof(float) * (size_t) audio->n);
    *out_count = audio->n;
    *out_rate = audio->sample_rate;
    SherpaOnnxDestroyOfflineTtsGeneratedAudio(audio);
    if (!out) set_err(err, err_len, "Out of memory");
    return out;
}

}  // extern "C"
