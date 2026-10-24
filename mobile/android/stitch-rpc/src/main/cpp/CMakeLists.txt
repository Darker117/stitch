# libstitch_rpc.so: llama.cpp's RPC server on the phone's CPU, for lending its memory to the PC's text engine.
# ggml comes from the PC's exact llama.cpp build (RPC only works between the same builds), static and hidden, so it can
# never meet the app's own (older) ggml — and it's only loaded in the `:rpc` process anyway.
cmake_minimum_required(VERSION 3.22)

# ggml is unusably slow unoptimised, so this is always a Release build (debug APKs included).
set(CMAKE_BUILD_TYPE Release CACHE STRING "" FORCE)

project(stitch_rpc C CXX)

set(CMAKE_C_STANDARD 11)
set(CMAKE_CXX_STANDARD 17)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)
set(CMAKE_C_VISIBILITY_PRESET hidden)
set(CMAKE_CXX_VISIBILITY_PRESET hidden)
set(CMAKE_VISIBILITY_INLINES_HIDDEN ON)

set(STITCH_RPC_GGML "" CACHE PATH "ggml at the PC's llama.cpp build (android/.native/src/llama-rpc/ggml)")
if (NOT EXISTS "${STITCH_RPC_GGML}/CMakeLists.txt")
    message(FATAL_ERROR "ggml for lending isn't staged: run `node scripts/native.mjs` in mobile/ (npm run apk does it).")
endif()

# One CPU build for every phone that can lend: ARMv8.2 with dot products and fp16 (every 64-bit phone core since
# 2018); RpcService checks /proc/cpuinfo before loading this. The tensors keep ggml's default name length, which is
# part of the RPC wire format the PC expects (the app's own runtime uses longer names).
set(BUILD_SHARED_LIBS      OFF CACHE BOOL "" FORCE)
set(GGML_BACKEND_DL        OFF CACHE BOOL "" FORCE)
set(GGML_NATIVE            OFF CACHE BOOL "" FORCE)
set(GGML_CPU_ARM_ARCH      "armv8.2-a+dotprod+fp16" CACHE STRING "" FORCE)
set(GGML_RPC               ON  CACHE BOOL "" FORCE)
set(GGML_OPENMP            OFF CACHE BOOL "" FORCE)
set(GGML_CPU_KLEIDIAI      OFF CACHE BOOL "" FORCE)
set(GGML_VULKAN            OFF CACHE BOOL "" FORCE)
set(GGML_CCACHE            OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_TESTS       OFF CACHE BOOL "" FORCE)
set(GGML_BUILD_EXAMPLES    OFF CACHE BOOL "" FORCE)
add_subdirectory(${STITCH_RPC_GGML} ggml)

find_library(log-lib log)
add_library(stitch_rpc SHARED rpc_jni.cpp)
target_include_directories(stitch_rpc PRIVATE ${STITCH_RPC_GGML}/include)
target_link_libraries(stitch_rpc PRIVATE ggml ggml-base ${log-lib})
# Only the JNI entry point is exported; nothing of this ggml leaks out of the library.
target_link_options(stitch_rpc PRIVATE "-Wl,--exclude-libs,ALL" "-Wl,--gc-sections")
