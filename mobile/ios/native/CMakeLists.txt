# The iPhone app's native runtime: llama.cpp (ggml with Metal + Accelerate, llama, common) and the C API in
# stitch_llama.cpp, all static, for arm64 iOS devices. Configured and built by mobile/scripts/native-ios.mjs, which then
# merges the libraries into StitchNative.xcframework. Same llama.cpp pin as the Android build (scripts/native.mjs).
cmake_minimum_required(VERSION 3.22)

set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)
project(stitch_native_ios C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)

set(STITCH_LLAMA_DIR "" CACHE PATH "llama.cpp sources (mobile/ios/.native/src/llama.cpp)")
if (NOT EXISTS "${STITCH_LLAMA_DIR}/CMakeLists.txt")
    message(FATAL_ERROR "llama.cpp isn't staged: run `node scripts/native-ios.mjs` in mobile/.")
endif()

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

add_library(stitch_native STATIC stitch_llama.cpp)
target_include_directories(stitch_native PRIVATE ${STITCH_LLAMA_DIR}/common ${STITCH_LLAMA_DIR}/include ${STITCH_LLAMA_DIR}/ggml/include ${STITCH_LLAMA_DIR}/vendor)
target_link_libraries(stitch_native PRIVATE llama llama-common ggml ggml-base)
