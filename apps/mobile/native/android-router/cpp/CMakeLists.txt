# The Android app module's CMake entry point, for a LODNARB_ENABLE_ROUTER=1 build.
#
# READ THIS BEFORE CHANGING ANYTHING HERE.
#
# This file is not "the Needle build". It is THE APP BUILD, and it is only ours
# because React Native hands the slot over to whoever asks for it first.
#
# React Native's Gradle plugin configures the app's native build like this
# (@react-native/gradle-plugin, NdkConfiguratorUtils.configureReactNativeNdk,
# inside AGP's finalizeDsl):
#
#     if (ext.externalNativeBuild.cmake.path == null) {
#       ext.externalNativeBuild.cmake.path =
#           File(reactNativeDir, "ReactAndroid/cmake-utils/default-app-setup/CMakeLists.txt")
#     }
#
# An app module has exactly ONE cmake path. The moment our Gradle block set it,
# that `== null` guard failed and React Native silently stopped installing its
# own — so libappmodules.so was never built. libappmodules.so is what carries
# OnLoad.cpp, the generated autolinking sources and the app-level codegen that
# defines REACT_NATIVE_APP_MODULE_PROVIDER: the New Architecture TurboModule
# provider.
#
# The failure was invisible at build time and fatal at runtime, because
# DefaultSoLoader swallows it:
#
#     try { SoLoader.loadLibrary("appmodules") } catch (e: UnsatisfiedLinkError) { }
#
# So the app started, had no app module provider, and died on the first
# TurboModuleRegistry.getEnforcing("PlatformConstants") with an invariant
# violation and a SIGABRT — in the MAIN process, before the router was ever
# reached. That was a real regression on a real device and this comment is the
# reason it will not happen twice.
#
# Taking the slot is the supported path; React Native's own
# default-app-setup/CMakeLists.txt documents it ("If you wish to customize it
# because you want to manually link a C++ library..."). The obligation that
# comes with it is the two lines below: be called `appmodules`, and include
# React Native's application CMake. Everything ours is ADDITIVE, after that.

cmake_minimum_required(VERSION 3.13)

# The name is load-bearing, not cosmetic: DefaultSoLoader does
# SoLoader.loadLibrary("appmodules"), and ReactNative-application.cmake names
# the library it creates after CMAKE_PROJECT_NAME.
project(appmodules)

# Creates libappmodules.so from OnLoad.cpp + generated autolinking + app codegen,
# and links JSI/fbjni/reactnative via prefab. REACT_ANDROID_DIR is supplied by
# React Native's own Gradle plugin, which still adds its cmake arguments even
# when we own the path — they are appended additively, guarded per-argument.
include(${REACT_ANDROID_DIR}/cmake-utils/ReactNative-application.cmake)

# ---------------------------------------------------------------------------
# Everything below is the Needle router spike. Additive only.
# ---------------------------------------------------------------------------
#
# needle_jni.cpp lives in a needle/ SUBDIRECTORY, and that placement is
# required rather than tidy. ReactNative-application.cmake does:
#
#     file(GLOB override_cpp_SRC CONFIGURE_DEPENDS *.cpp)
#
# in this directory, and treats anything it finds as a CUSTOM OnLoad.cpp,
# compiling it into libappmodules.so INSTEAD of React Native's default. A
# needle_jni.cpp sitting next to this file would therefore be mistaken for the
# New Architecture entry point and would break registration all over again, in
# a way that looks nothing like its cause. Keeping this directory free of
# *.cpp is what makes RN fall back to default-app-setup/OnLoad.cpp.

if(NOT DEFINED NEEDLE_VENDOR_DIR)
  message(FATAL_ERROR "NEEDLE_VENDOR_DIR was not passed to CMake")
endif()

set(NEEDLE_ARCHIVE "${NEEDLE_VENDOR_DIR}/libneedle.a")
set(NEEDLE_HEADER "${NEEDLE_VENDOR_DIR}/needle.h")

# Only arm64 is vendored. Needle publishes android-armv7 and android-riscv64
# too, but the spike targets the arm64 test device and the repo's own
# reactNativeArchitectures is already arm64-v8a.
#
# A SKIP rather than an error, deliberately: this file is now the whole app's
# build, so failing here on an unexpected ABI would take React Native down with
# it. Skipping leaves liblodnarb_needle_jni.so absent for that ABI, which
# NeedleNative already handles — System.loadLibrary fails, the failure is
# captured, and the router reports ERR_NATIVE_LIBRARY instead of pretending.
if(NOT ANDROID_ABI STREQUAL "arm64-v8a")
  message(WARNING
    "Needle router spike: no vendored engine for ${ANDROID_ABI}; "
    "skipping liblodnarb_needle_jni.so for this ABI.")
  return()
endif()

# Fail loudly for the ABI we DO build, rather than shipping a router build with
# no router in it. The config plugin warns about this at prebuild too.
if(NOT EXISTS "${NEEDLE_ARCHIVE}" OR NOT EXISTS "${NEEDLE_HEADER}")
  message(FATAL_ERROR
    "Needle vendor drop missing under ${NEEDLE_VENDOR_DIR}.\n"
    "Run: python scripts/needle/fetch-needle-android.py\n"
    "Or build without LODNARB_ENABLE_ROUTER to skip the router spike entirely.")
endif()

add_library(needle STATIC IMPORTED)
set_target_properties(needle PROPERTIES IMPORTED_LOCATION "${NEEDLE_ARCHIVE}")

add_library(lodnarb_needle_jni SHARED needle/needle_jni.cpp)

target_include_directories(lodnarb_needle_jni PRIVATE "${NEEDLE_VENDOR_DIR}")

# Per-target, NOT global. React Native compiles its own targets with -std=c++20
# (ReactCommon/cmake-utils/react-native-flags.cmake); a global CMAKE_CXX_STANDARD
# or a defaultConfig cppFlags '-std=c++17' would reach across into RN's build,
# which is the same class of mistake as taking its cmake path.
target_compile_features(lodnarb_needle_jni PRIVATE cxx_std_17)

# The bridge catches every exception at the JNI boundary, so exceptions have to
# actually be enabled for it rather than assumed from a toolchain default.
target_compile_options(lodnarb_needle_jni PRIVATE -fexceptions)

# log: __android_log_print in the bridge.
# libneedle.a's remaining externals are the NDK libc++ __ndk1 inline namespace
# (verified with llvm-nm against NDK 27's own libc++_shared.so) plus libm/libc
# from the sysroot. Nothing else was needed; no library was added speculatively.
target_link_libraries(lodnarb_needle_jni needle log)
