// JNI bridge around the Needle 3 engine, for the :router process only.
//
// Needle's own header states the constraint this whole spike is built around:
//
//   "One process-global, non-thread-safe model."
//
// There is no unload, free or destroy entry point. The weights bind to the
// process and stay bound, which is why LODNARB hosts them in a separate Android
// process (:router) and treats killing that process as the unload primitive.
// See docs/experiments/needle-router-service-spike.md.
//
// This file deliberately exposes the smallest surface the spike needs:
// load, init, complete, reset, last_error. needle_embed is NOT bound — the
// spike passes a null tool_index_path, so nothing here needs embeddings, and
// an unused binding would be an unmeasured claim.

#include <jni.h>
#include <android/log.h>

#include <cstdio>
#include <cstring>
#include <mutex>
#include <string>
#include <vector>

#include "needle.h"

#define LOG_TAG "LodnarbNeedle"
#define LOGI(...) __android_log_print(ANDROID_LOG_INFO, LOG_TAG, __VA_ARGS__)
#define LOGE(...) __android_log_print(ANDROID_LOG_ERROR, LOG_TAG, __VA_ARGS__)

namespace {

// Serialization is enforced HERE, not trusted to callers.
//
// LodnarbRouterService already funnels every operation through a single-threaded
// executor, so this mutex should never be contended. That is exactly why it is
// a try_lock rather than a lock: a blocking lock would hide a broken executor
// behind a slightly slower call, whereas kErrConcurrent surfaces it. If this
// code is ever returned, the Kotlin layer has a bug — it is an assertion, not
// a queueing strategy.
std::mutex g_needle_lock;

// Codes below Needle's own. Needle returns negative ints for its failures and
// we must not collide with them, so the bridge's own failures start at -1001.
constexpr jint kErrConcurrent = -1001;
constexpr jint kErrModelMissing = -1002;
constexpr jint kErrModelUnreadable = -1003;
constexpr jint kErrBridgeException = -1004;
constexpr jint kErrBadArgument = -1005;

// A scoped try_lock. Held for the whole native call INCLUDING the
// needle_last_error() read, because the header says that pointer is "valid
// until the next API call" — reading it after releasing the lock would be a
// race against the next request even though the executor makes that request
// impossible today.
class TryGuard {
 public:
  TryGuard() : locked_(g_needle_lock.try_lock()) {}
  ~TryGuard() {
    if (locked_) g_needle_lock.unlock();
  }
  bool locked() const { return locked_; }

  TryGuard(const TryGuard&) = delete;
  TryGuard& operator=(const TryGuard&) = delete;

 private:
  bool locked_;
};

// The engine's last error, copied while the lock is still held.
// needle_last_error() may return null when nothing has failed yet.
std::string CopyLastError() {
  const char* err = needle_last_error();
  return err ? std::string(err) : std::string();
}

std::string ToUtf8(JNIEnv* env, jstring value) {
  if (value == nullptr) return std::string();
  const char* chars = env->GetStringUTFChars(value, nullptr);
  if (chars == nullptr) return std::string();
  std::string out(chars);
  env->ReleaseStringUTFChars(value, chars);
  return out;
}

jstring FromUtf8(JNIEnv* env, const std::string& value) {
  return env->NewStringUTF(value.c_str());
}

// Writes rc into the caller's int[1]. The complete() binding has to return two
// things — a status and a payload — and a Java out-parameter is the least
// ceremony that does not involve constructing an object from C++.
void SetReturnCode(JNIEnv* env, jintArray out, jint code) {
  if (out == nullptr || env->GetArrayLength(out) < 1) return;
  jint value = code;
  env->SetIntArrayRegion(out, 0, 1, &value);
}

}  // namespace

extern "C" {

/*
 * Reads a .cact archive off disk and hands its bytes to needle_load.
 *
 * The buffer is freed as soon as needle_load returns. That mirrors the
 * reference implementation exactly (cactus-needle's Python binding lets the
 * bytes object fall out of scope on the next line), which is the only evidence
 * available that the runtime copies rather than aliasing the caller's memory —
 * Needle publishes no statement either way. Keeping a permanent 34 MB copy
 * alive "just in case" would inflate the very footprint this spike exists to
 * measure, so the reference behaviour is matched and the reasoning recorded.
 */
JNIEXPORT jint JNICALL
Java_com_postcog_lodnarb_NeedleNative_nativeLoad(JNIEnv* env, jclass, jstring jPath) {
  TryGuard guard;
  if (!guard.locked()) return kErrConcurrent;

  try {
    const std::string path = ToUtf8(env, jPath);
    if (path.empty()) return kErrBadArgument;

    FILE* file = std::fopen(path.c_str(), "rb");
    if (file == nullptr) {
      LOGE("model not found: %s", path.c_str());
      return kErrModelMissing;
    }

    if (std::fseek(file, 0, SEEK_END) != 0) {
      std::fclose(file);
      return kErrModelUnreadable;
    }
    const long size = std::ftell(file);
    if (size <= 0) {
      std::fclose(file);
      return kErrModelUnreadable;
    }
    std::rewind(file);

    std::vector<unsigned char> bytes(static_cast<size_t>(size));
    const size_t read = std::fread(bytes.data(), 1, bytes.size(), file);
    std::fclose(file);
    if (read != bytes.size()) {
      LOGE("short read: %zu of %zu bytes", read, bytes.size());
      return kErrModelUnreadable;
    }

    LOGI("needle_load: %zu bytes from %s", bytes.size(), path.c_str());
    return static_cast<jint>(
        needle_load(bytes.data(), static_cast<unsigned long long>(bytes.size())));
  } catch (const std::exception& e) {
    LOGE("nativeLoad threw: %s", e.what());
    return kErrBridgeException;
  } catch (...) {
    LOGE("nativeLoad threw a non-std exception");
    return kErrBridgeException;
  }
}

/*
 * needle_init returns the tokenized static-prefix length on success, so a
 * non-negative return is BOTH "initialized" and a useful number: it says how
 * much of the model's context the system prompt and tool schemas consumed
 * before any user text arrives.
 */
JNIEXPORT jint JNICALL
Java_com_postcog_lodnarb_NeedleNative_nativeInit(JNIEnv* env, jclass, jstring jSystem,
                                               jstring jTools, jstring jToolIndexPath) {
  TryGuard guard;
  if (!guard.locked()) return kErrConcurrent;

  try {
    const std::string system = ToUtf8(env, jSystem);
    const std::string tools = ToUtf8(env, jTools);
    if (tools.empty()) return kErrBadArgument;

    // A null tool_index_path is meaningful (no retrieval index), so the null
    // has to survive the round trip rather than becoming an empty string.
    if (jToolIndexPath == nullptr) {
      return static_cast<jint>(needle_init(system.c_str(), tools.c_str(), nullptr));
    }
    const std::string index = ToUtf8(env, jToolIndexPath);
    return static_cast<jint>(needle_init(system.c_str(), tools.c_str(), index.c_str()));
  } catch (const std::exception& e) {
    LOGE("nativeInit threw: %s", e.what());
    return kErrBridgeException;
  } catch (...) {
    return kErrBridgeException;
  }
}

/*
 * Returns the engine's raw output buffer as a String and writes the return
 * code into rcOut[0].
 *
 * On failure Needle writes a detail message into the same output buffer (the
 * reference binding reads it there), so the payload is returned in both cases
 * and the Kotlin layer decides what it means. Nothing is parsed here — the
 * spike wants to see exactly what the engine produced, including output that
 * is not valid JSON.
 */
JNIEXPORT jstring JNICALL
Java_com_postcog_lodnarb_NeedleNative_nativeComplete(JNIEnv* env, jclass, jstring jInput,
                                                   jint maxNewTokens, jint bufferCapacity,
                                                   jintArray rcOut) {
  TryGuard guard;
  if (!guard.locked()) {
    SetReturnCode(env, rcOut, kErrConcurrent);
    return FromUtf8(env, "");
  }

  try {
    const std::string input = ToUtf8(env, jInput);
    const jint capacity = bufferCapacity > 0 ? bufferCapacity : 65536;

    // +1 so a full-capacity write still leaves room for the terminator we rely
    // on when reading the buffer back as a C string.
    std::vector<char> buffer(static_cast<size_t>(capacity) + 1, '\0');

    const int rc = needle_complete(input.c_str(), static_cast<int>(maxNewTokens),
                                   buffer.data(), static_cast<int>(capacity));
    buffer[buffer.size() - 1] = '\0';
    SetReturnCode(env, rcOut, static_cast<jint>(rc));
    return FromUtf8(env, std::string(buffer.data()));
  } catch (const std::exception& e) {
    LOGE("nativeComplete threw: %s", e.what());
    SetReturnCode(env, rcOut, kErrBridgeException);
    return FromUtf8(env, e.what());
  } catch (...) {
    SetReturnCode(env, rcOut, kErrBridgeException);
    return FromUtf8(env, "");
  }
}

/* Clears the engine's turn state. Does NOT unload weights — nothing can. */
JNIEXPORT jint JNICALL
Java_com_postcog_lodnarb_NeedleNative_nativeReset(JNIEnv*, jclass) {
  TryGuard guard;
  if (!guard.locked()) return kErrConcurrent;
  try {
    needle_reset();
    return 0;
  } catch (...) {
    return kErrBridgeException;
  }
}

JNIEXPORT jstring JNICALL
Java_com_postcog_lodnarb_NeedleNative_nativeLastError(JNIEnv* env, jclass) {
  TryGuard guard;
  if (!guard.locked()) return FromUtf8(env, "concurrent native call in flight");
  try {
    return FromUtf8(env, CopyLastError());
  } catch (...) {
    return FromUtf8(env, "");
  }
}

}  // extern "C"
