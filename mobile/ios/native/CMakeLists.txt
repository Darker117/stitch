# The iPhone app's native runtime: llama.cpp (ggml with Metal + Accelerate, llama, common), stable-diffusion.cpp on the
# same ggml, and the C API in stitch_llama.cpp / stitch_sd.cpp, all static, for arm64 iOS devices. Configured and built by mobile/scripts/native-ios.mjs, which then
# merges the libraries into StitchNative.xcframework. Same llama.cpp pin as the Android build (scripts/native.mjs).
cmake_minimum_required(VERSION 3.22)

set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
project(stitch_native_ios C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(STITCH_LLAMA_DIR "" CACHE PATH "llama.cpp sources (mobile/ios/.native/src/llama.cpp)")
set(STITCH_SDCPP_DIR "" CACHE PATH "stable-diffusion.cpp sources (mobile/ios/.native/src/stable-diffusion.cpp)")
set(STITCH_SHERPA_DIR "" CACHE PATH "sherpa-onnx sources (its c-api header; the library is built separately by native-ios.mjs)")
if (NOT EXISTS "${STITCH_LLAMA_DIR}/CMakeLists.txt" OR NOT EXISTS "${STITCH_SDCPP_DIR}/include/stable-diffusion.h")
    message(FATAL_ERROR "The native runtimes aren't staged: run `node scripts/native-ios.mjs` in mobile/.")
endif()

# stable-diffusion.cpp needs longer tensor names than ggml's default 64 bytes; ggml_tensor's layout must match in every
# library that shares it, so the whole build uses 160 (as the Android build does).
add_compile_definitions(GGML_MAX_NAME=160)

set(BUILD_SHARED_LIBS          OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE                OFF CACHE BOOL "" FORCE)
set(GGML_BACKEND_DL            OFF CACHE BOOL "" FORCE)
set(GGML_METAL                 ON  CACHE BOOL "" FORCE)
# The shaders go inside the library (compiled by Metal at first use), so the app needs no bundle resources.
set(GGML_METAL_EMBED_LIBRARY   ON  CACHE BOOL "" FORCE)
set(GGML_METAL_USE_BF16        ON  CACHE BOOL "" FORCE)
# Metal does the heavy lifting; the CPU path uses Accelerate inside ggml-cpu (no separate BLAS backend).
set(GGML_BLAS                  OFF CACHE BOOL "" FORCE)
set(GGML_ACCELERATE            ON  CACHE BOOL "" FORCE)
set(GGML_OPENMP                OFF CACHE BOOL "" FORCE)
set(GGML_CPU_KLEIDIAI          OFF CACHE BOOL "" FORCE)
set(GGML_CCACHE                OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_COMMON         ON  CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TESTS          OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_TOOLS          OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_EXAMPLES       OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_SERVER         OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_APP            OFF CACHE BOOL "" FORCE)
set(LLAMA_BUILD_UI             OFF CACHE BOOL "" FORCE)
set(LLAMA_CURL                 OFF CACHE BOOL "" FORCE)
set(LLAMA_OPENSSL              OFF CACHE BOOL "" FORCE)
set(LLAMA_SUBPROCESS           OFF CACHE BOOL "" FORCE)
add_subdirectory(${STITCH_LLAMA_DIR} llama.cpp)

# --- stable-diffusion.cpp (against llama.cpp's ggml; only CLIP's tokenizer, like the Android build) ----------------
set(SD ${STITCH_SDCPP_DIR})
set(SD_WEBP OFF CACHE BOOL "" FORCE)
set(SD_WEBM OFF CACHE BOOL "" FORCE)
add_subdirectory(${SD}/thirdparty sd-thirdparty)
file(GLOB SD_SOURCES CONFIGURE_DEPENDS
    ${SD}/src/*.cpp
    ${SD}/src/conditioning/*.cpp
    ${SD}/src/core/*.cpp
    ${SD}/src/extensions/*.cpp
    ${SD}/src/model/*/*.cpp
    ${SD}/src/pipeline/*.cpp
    ${SD}/src/runtime/*.cpp
    ${SD}/src/model_io/*.cpp
    ${SD}/src/tokenizers/*.cpp)
add_library(stable-diffusion STATIC ${SD_SOURCES} ${CMAKE_CURRENT_SOURCE_DIR}/../../android/app/src/main/cpp/sd_vocab.cpp $<TARGET_OBJECTS:zip>)
target_compile_definitions(stable-diffusion PUBLIC SD_USE_UPSTREAM_GGML)
set_property(SOURCE ${SD}/src/version.cpp APPEND PROPERTY COMPILE_DEFINITIONS SDCPP_BUILD_COMMIT=stitch SDCPP_BUILD_VERSION=stitch)
target_include_directories(stable-diffusion
    PUBLIC ${SD} ${SD}/src ${SD}/include ${SD}/thirdparty
    PRIVATE ${SD}/src/core ${SD}/src/tokenizers/vocab ${STITCH_LLAMA_DIR}/ggml/src)
target_link_libraries(stable-diffusion PUBLIC ggml ggml-base PRIVATE onig sd-utf8proc)

add_library(stitch_native STATIC stitch_llama.cpp stitch_sd.cpp stitch_tts.cpp)
target_include_directories(stitch_native PRIVATE ${STITCH_LLAMA_DIR}/common ${STITCH_LLAMA_DIR}/include ${STITCH_LLAMA_DIR}/ggml/include ${STITCH_LLAMA_DIR}/vendor ${SD}/include ${STITCH_SHERPA_DIR})
target_link_libraries(stitch_native PRIVATE llama llama-common stable-diffusion ggml ggml-base)
