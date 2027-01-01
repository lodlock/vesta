/* SPDX-License-Identifier: MIT
 * LODNARB Native Engine Module ABI v2.1 wrapper for MIT stable-diffusion.cpp.
 *
 * Targets upstream leejet/stable-diffusion.cpp@400a5305 opaque C API:
 *   sd_ctx_opt_create / sd_img_gen_opt_create / sd_ctx_create /
 *   sd_generate_image / sd_cancel_generation / sd_ctx_set_progress_callback.
 *
 * Output blob format (zero JSON/base64 copy):
 *   16-byte header: "LRGB" + version(u32 LE=1) + width(u32 LE) + height(u32 LE).
 *   Channel count (always 3 for interleaved RGB U8) is recorded in meta_json.
 *   Written directly to job->output_fd (LODNARB_BLOB_FD) when >= 0, otherwise
 *   allocated through job->allocator (LODNARB_BLOB_MEMORY).
 *
 * Zero ggml internals cross the public ABI v2.1 boundary.
 * Zero QAIRT/QNN/GenieX dependencies.
 */

#include "lodnarb_module_abi_v2.h"
#include "stable-diffusion.h"

#include <ctype.h>
#include <errno.h>
#include <pthread.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

#define SDCPP_MODULE_ID            "lodnarb.image.sdcpp"
#define SDCPP_MODULE_VERSION       "0.1.0"
#define SDCPP_SOURCE_COMMIT        "400a53052b71177602590abfb33f8a39829d7d0a"
#define SDCPP_OUTPUT_MIME          "application/x-lodnarb-rgb8"
#define SDCPP_HEADER_MAGIC_BYTES   4u
#define SDCPP_HEADER_BYTES         16u

static const lodnarb_host_api_v2 *g_host = NULL;
static pthread_mutex_t g_ctx_mu = PTHREAD_MUTEX_INITIALIZER;
static sd_ctx_t *g_ctx = NULL;
static char g_loaded_model_path[1024];
static char g_loaded_backend[64];
static char g_loaded_max_vram[64];
static int64_t g_loaded_threads = 0;
static bool g_loaded_vae_tiling = false;
static bool g_loaded_run_once = false;

static atomic_int g_initialized = 0;
static atomic_uint_fast64_t g_active_job_id = 0;
static atomic_int g_cancel_requested = 0;
static atomic_uint_fast64_t g_peak_rss_bytes = 0;

struct progress_bridge_ctx {
    const lodnarb_job_v2 *job;
    uint64_t start_us;
};

static uint64_t now_monotonic_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000L);
}

static uint64_t read_rss_bytes(void) {
    FILE *f = fopen("/proc/self/status", "r");
    if (!f) return 0;
    char line[256];
    uint64_t kb = 0;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "VmRSS:", 6) == 0) {
            kb = strtoull(line + 6, NULL, 10);
            break;
        }
    }
    fclose(f);
    uint64_t bytes = kb * 1024ULL;
    uint64_t prev = atomic_load_explicit(&g_peak_rss_bytes, memory_order_relaxed);
    while (bytes > prev &&
           !atomic_compare_exchange_weak_explicit(
               &g_peak_rss_bytes, &prev, bytes,
               memory_order_relaxed, memory_order_relaxed)) {
    }
    return bytes;
}

static void host_log(int32_t level, const char *msg) {
    if (g_host && g_host->log && msg) {
        g_host->log(g_host->host_ctx, level, msg);
    }
}

static void set_err(char *buf, size_t cap, const char *msg) {
    if (buf && cap > 0) {
        snprintf(buf, cap, "%s", msg ? msg : "unknown error");
    }
}

static int32_t map_sd_status(sd_status_t st) {
    switch (st) {
        case SD_STATUS_OK:                return LODNARB_V2_OK;
        case SD_STATUS_INVALID_ARGUMENT:
        case SD_STATUS_UNKNOWN_KEY:
        case SD_STATUS_TYPE_MISMATCH:
        case SD_STATUS_OUT_OF_RANGE:      return LODNARB_V2_ERR_INVALID_ARG;
        case SD_STATUS_UNSUPPORTED:       return LODNARB_V2_ERR_UNSUPPORTED;
        case SD_STATUS_OUT_OF_MEMORY:     return LODNARB_V2_ERR_OOM;
        case SD_STATUS_LOAD_FAILED:       return LODNARB_V2_ERR_IO;
        case SD_STATUS_GENERATION_FAILED: return LODNARB_V2_ERR_BACKEND;
        case SD_STATUS_BUSY:              return LODNARB_V2_ERR_BUSY;
        case SD_STATUS_CANCELLED:         return LODNARB_V2_ERR_CANCELLED;
        default:                          return LODNARB_V2_ERR_INTERNAL;
    }
}

/* ---- Minimal bounds-checked JSON value extractors (zero external deps) ---- */

static const char *find_json_key(const char *json, const char *key) {
    if (!json || !key) return NULL;
    size_t klen = strlen(key);
    const char *p = json;
    while (*p) {
        if (*p == '"') {
            p++;
            const char *start = p;
            while (*p && *p != '"') {
                if (*p == '\\' && p[1]) p += 2;
                else p++;
            }
            size_t len = (size_t)(p - start);
            if (*p == '"') p++;
            if (len == klen && memcmp(start, key, klen) == 0) {
                while (*p && isspace((unsigned char)*p)) p++;
                if (*p == ':') {
                    p++;
                    while (*p && isspace((unsigned char)*p)) p++;
                    return p;
                }
            }
        } else {
            p++;
        }
    }
    return NULL;
}

static bool json_get_string(const char *json, const char *key, char *out, size_t out_cap) {
    if (!out || out_cap == 0) return false;
    const char *p = find_json_key(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t n = 0;
    while (*p && *p != '"') {
        char ch = *p++;
        if (ch == '\\') {
            if (!*p) return false;
            char esc = *p++;
            switch (esc) {
                case '"':  ch = '"'; break;
                case '\\': ch = '\\'; break;
                case '/':  ch = '/'; break;
                case 'n':  ch = '\n'; break;
                case 'r':  ch = '\r'; break;
                case 't':  ch = '\t'; break;
                default:   ch = esc; break;
            }
        }
        if (n + 1 >= out_cap) return false;
        out[n++] = ch;
    }
    if (*p != '"') return false;
    out[n] = '\0';
    return true;
}

static bool json_get_i64(const char *json, const char *key, int64_t *out) {
    const char *p = find_json_key(json, key);
    if (!p || (!isdigit((unsigned char)*p) && *p != '-')) return false;
    char *end = NULL;
    errno = 0;
    long long v = strtoll(p, &end, 10);
    if (errno != 0 || end == p) return false;
    *out = (int64_t)v;
    return true;
}

static bool json_get_f64(const char *json, const char *key, double *out) {
    const char *p = find_json_key(json, key);
    if (!p || (!isdigit((unsigned char)*p) && *p != '-' && *p != '.')) return false;
    char *end = NULL;
    errno = 0;
    double v = strtod(p, &end);
    if (errno != 0 || end == p) return false;
    *out = v;
    return true;
}

static bool json_get_bool(const char *json, const char *key, bool *out) {
    const char *p = find_json_key(json, key);
    if (!p) return false;
    if (strncmp(p, "true", 4) == 0)  { *out = true;  return true; }
    if (strncmp(p, "false", 5) == 0) { *out = false; return true; }
    return false;
}

/* ---- Progress + cooperative cancellation bridge ---- */

static void on_sd_progress(const sd_generation_progress_t *p, void *userdata) {
    struct progress_bridge_ctx *b = (struct progress_bridge_ctx *)userdata;
    if (!b || !b->job) return;
    if (atomic_load_explicit(&g_cancel_requested, memory_order_relaxed) != 0) {
        if (g_ctx) sd_cancel_generation(g_ctx, SD_CANCEL_ALL);
        return;
    }
    if (!b->job->progress_cb || !p) return;

    lodnarb_progress_event_v2 ev;
    memset(&ev, 0, sizeof(ev));
    ev.struct_size = sizeof(ev);
    ev.job_id = b->job->job_id;
    ev.step = (p->completed >= 0) ? (uint32_t)p->completed : 0u;
    ev.total_steps = (p->total >= 0) ? (uint32_t)p->total : 0u;
    ev.fraction = (p->total > 0) ? ((float)p->completed / (float)p->total) : 0.0f;
    ev.elapsed_us = now_monotonic_us() - b->start_us;
    ev.stage_utf8 = p->stage ? p->stage : "working";
    ev.message_utf8 = p->detail ? p->detail : "";

    int32_t cb_rc = b->job->progress_cb(b->job->progress_ctx, &ev);
    if (cb_rc != 0) {
        atomic_store_explicit(&g_cancel_requested, 1, memory_order_relaxed);
        if (g_ctx) sd_cancel_generation(g_ctx, SD_CANCEL_ALL);
    }
}

static bool write_all_fd(int fd, const uint8_t *buf, size_t len) {
    size_t off = 0;
    while (off < len) {
        ssize_t w = write(fd, buf + off, len - off);
        if (w < 0) {
            if (errno == EINTR) continue;
            return false;
        }
        off += (size_t)w;
    }
    return true;
}

static void encode_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

/* ---- Context lifecycle ---- */

static int32_t ensure_context(
    const char *model_path,
    const char *backend,
    int64_t n_threads,
    bool vae_tiling,
    bool run_once,
    const char *max_vram,
    char *err_buf,
    size_t err_cap) {
    const char *mv = (max_vram && max_vram[0]) ? max_vram : "";
    bool matches = g_ctx != NULL &&
                   strcmp(g_loaded_model_path, model_path) == 0 &&
                   strcmp(g_loaded_backend, backend) == 0 &&
                   strcmp(g_loaded_max_vram, mv) == 0 &&
                   g_loaded_threads == n_threads &&
                   g_loaded_vae_tiling == vae_tiling &&
                   g_loaded_run_once == run_once;
    if (matches) return LODNARB_V2_OK;

    if (g_ctx) {
        pthread_mutex_lock(&g_ctx_mu);
        sd_ctx_t *old_ctx = g_ctx;
        g_ctx = NULL;
        pthread_mutex_unlock(&g_ctx_mu);
        sd_ctx_free(old_ctx);
    }

    sd_ctx_opt_t *opt = sd_ctx_opt_create();
    if (!opt) {
        set_err(err_buf, err_cap, "sd_ctx_opt_create failed");
        return LODNARB_V2_ERR_OOM;
    }

    sd_status_t st = sd_opt_set_string(opt, "model_path", model_path);
    if (st == SD_STATUS_OK) st = sd_opt_set_string(opt, "backend", backend);
    if (st == SD_STATUS_OK && n_threads > 0) st = sd_opt_set_int(opt, "n_threads", n_threads);
    if (st == SD_STATUS_OK) st = sd_opt_set_bool(opt, "enable_mmap", true);
    if (st == SD_STATUS_OK) st = sd_opt_set_bool(opt, "run_once", run_once);
    if (st == SD_STATUS_OK) st = sd_opt_set_string(opt, "segmented_compute", "auto");
    if (st == SD_STATUS_OK && max_vram && max_vram[0]) {
        st = sd_opt_set_string(opt, "max_vram", max_vram);
    }

    sd_ctx_t *next_ctx = NULL;
    if (st == SD_STATUS_OK) {
        st = sd_ctx_create(opt, &next_ctx);
    }
    sd_opt_free(opt);

    if (st != SD_STATUS_OK || !next_ctx) {
        set_err(err_buf, err_cap, sd_get_last_error());
        return map_sd_status(st != SD_STATUS_OK ? st : SD_STATUS_LOAD_FAILED);
    }

    pthread_mutex_lock(&g_ctx_mu);
    g_ctx = next_ctx;
    pthread_mutex_unlock(&g_ctx_mu);
    snprintf(g_loaded_model_path, sizeof(g_loaded_model_path), "%s", model_path);
    snprintf(g_loaded_backend, sizeof(g_loaded_backend), "%s", backend);
    snprintf(g_loaded_max_vram, sizeof(g_loaded_max_vram), "%s", mv);
    g_loaded_threads = n_threads;
    g_loaded_vae_tiling = vae_tiling;
    g_loaded_run_once = run_once;
    host_log(LODNARB_LOG_INFO, "sd.cpp context created");
    return LODNARB_V2_OK;
}

/* ---- ABI v2.1 entry points ---- */

static int32_t sdcpp_query_info(lodnarb_module_info_v2 *out) {
    if (!out || out->struct_size < sizeof(*out)) return LODNARB_V2_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    out->struct_size = sizeof(*out);
    out->abi_version = LODNARB_ABI_V2_VERSION;
    out->modalities = LODNARB_MOD_IMAGE;
    out->backends = LODNARB_BE_VULKAN | LODNARB_BE_CPU;
    out->flags = LODNARB_FLAG_STREAM_PROGRESS |
                 LODNARB_FLAG_CANCEL |
                 LODNARB_FLAG_FD_OUTPUT |
                 LODNARB_FLAG_MEMINFO;
    out->id = SDCPP_MODULE_ID;
    out->version = SDCPP_MODULE_VERSION;
    out->license_spdx = "MIT";
    out->source_commit = SDCPP_SOURCE_COMMIT;
    out->dsp_interface_sha = NULL;
    out->resources.struct_size = sizeof(out->resources);
    out->resources.min_hexagon_arch = 0u;
    out->resources.min_ram_bytes = 2ULL * 1024 * 1024 * 1024;
    out->resources.est_peak_ram_bytes = 4ULL * 1024 * 1024 * 1024;
    out->resources.est_device_mem_bytes = 0u;
    out->resources.requires_exclusive_htp = 0u; /* Vulkan/CPU path does not acquire HTP */
    out->resources.min_page_alignment = 16384u;
    return LODNARB_V2_OK;
}

static int32_t sdcpp_init(
    const lodnarb_host_api_v2 *host,
    const char *config_json,
    char *err_buf,
    size_t err_cap) {
    (void)config_json;
    if (!host || host->struct_size < sizeof(*host)) {
        set_err(err_buf, err_cap, "invalid host api struct");
        return LODNARB_V2_ERR_INVALID_ARG;
    }
    if (LODNARB_ABI_MAJOR_OF(host->abi_version) != LODNARB_ABI_V2_MAJOR) {
        set_err(err_buf, err_cap, "ABI major version mismatch");
        return LODNARB_V2_ERR_ABI_MISMATCH;
    }
    g_host = host;
    g_ctx = NULL;
    g_loaded_model_path[0] = '\0';
    g_loaded_backend[0] = '\0';
    atomic_store_explicit(&g_peak_rss_bytes, read_rss_bytes(), memory_order_relaxed);
    atomic_store_explicit(&g_cancel_requested, 0, memory_order_relaxed);
    atomic_store_explicit(&g_active_job_id, 0, memory_order_relaxed);
    atomic_store_explicit(&g_initialized, 1, memory_order_release);
    host_log(LODNARB_LOG_INFO, "lodnarb.image.sdcpp initialized (ABI v2.1)");
    return LODNARB_V2_OK;
}

static int32_t sdcpp_execute(const lodnarb_job_v2 *job, lodnarb_job_result_v2 *out_result) {
    if (!atomic_load_explicit(&g_initialized, memory_order_acquire)) {
        return LODNARB_V2_ERR_NOT_INIT;
    }
    if (!job || job->struct_size < sizeof(*job) ||
        !out_result || out_result->struct_size < sizeof(*out_result) ||
        !job->request_json) {
        return LODNARB_V2_ERR_INVALID_ARG;
    }

    uint64_t t0 = now_monotonic_us();
    memset(out_result, 0, sizeof(*out_result));
    out_result->struct_size = sizeof(*out_result);
    out_result->output.struct_size = sizeof(out_result->output);

    char model_path[1024] = {0};
    char prompt[2048] = {0};
    char neg_prompt[1024] = {0};
    char sampler[64] = "euler";
    char backend[64] = "vulkan";
    char max_vram[64] = {0};
    int64_t width = 512, height = 512, steps = 20, seed = 42, n_threads = 4;
    double cfg_scale = 7.0;
    bool vae_tiling = false;
    bool run_once = false;

    if (!json_get_string(job->request_json, "model_path", model_path, sizeof(model_path))) {
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "missing model_path");
        out_result->status = LODNARB_V2_ERR_INVALID_ARG;
        return out_result->status;
    }
    if (!json_get_string(job->request_json, "prompt", prompt, sizeof(prompt))) {
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "missing prompt");
        out_result->status = LODNARB_V2_ERR_INVALID_ARG;
        return out_result->status;
    }
    json_get_string(job->request_json, "negative_prompt", neg_prompt, sizeof(neg_prompt));
    json_get_string(job->request_json, "sampler", sampler, sizeof(sampler));
    json_get_string(job->request_json, "backend", backend, sizeof(backend));
    json_get_string(job->request_json, "max_vram", max_vram, sizeof(max_vram));
    json_get_i64(job->request_json, "width", &width);
    json_get_i64(job->request_json, "height", &height);
    json_get_i64(job->request_json, "steps", &steps);
    json_get_i64(job->request_json, "seed", &seed);
    json_get_i64(job->request_json, "n_threads", &n_threads);
    json_get_f64(job->request_json, "cfg_scale", &cfg_scale);
    json_get_bool(job->request_json, "vae_tiling", &vae_tiling);
    json_get_bool(job->request_json, "run_once", &run_once);

    if (width <= 0 || height <= 0 || steps <= 0 || width > 4096 || height > 4096) {
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "invalid image dimensions or steps");
        out_result->status = LODNARB_V2_ERR_INVALID_ARG;
        return out_result->status;
    }

    int32_t rc = ensure_context(model_path, backend, n_threads, vae_tiling, run_once,
                                max_vram, out_result->error_utf8, sizeof(out_result->error_utf8));
    if (rc != LODNARB_V2_OK) {
        out_result->status = rc;
        out_result->duration_us = now_monotonic_us() - t0;
        out_result->peak_ram_bytes = atomic_load_explicit(&g_peak_rss_bytes, memory_order_relaxed);
        return rc;
    }

    atomic_store_explicit(&g_cancel_requested, 0, memory_order_relaxed);
    atomic_store_explicit(&g_active_job_id, job->job_id, memory_order_release);
    sd_cancel_generation(g_ctx, SD_CANCEL_RESET);

    struct progress_bridge_ctx pb = { .job = job, .start_us = t0 };
    sd_progress_options_t popts;
    memset(&popts, 0, sizeof(popts));
    popts.console_progress = false;
    sd_ctx_set_progress_callback(g_ctx, on_sd_progress, &pb, &popts);

    sd_img_gen_opt_t *img_opt = sd_img_gen_opt_create();
    sd_result_t *sd_res = NULL;
    if (!img_opt) {
        rc = LODNARB_V2_ERR_OOM;
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "sd_img_gen_opt_create failed");
        goto cleanup;
    }

    sd_status_t st = sd_opt_set_string(img_opt, "prompt", prompt);
    if (st == SD_STATUS_OK && neg_prompt[0]) st = sd_opt_set_string(img_opt, "negative_prompt", neg_prompt);
    if (st == SD_STATUS_OK) st = sd_opt_set_int(img_opt, "width", width);
    if (st == SD_STATUS_OK) st = sd_opt_set_int(img_opt, "height", height);
    if (st == SD_STATUS_OK) st = sd_opt_set_int(img_opt, "seed", seed);
    if (st == SD_STATUS_OK) st = sd_opt_set_int(img_opt, "sample.steps", steps);
    if (st == SD_STATUS_OK) st = sd_opt_set_float(img_opt, "sample.guidance.txt_cfg", cfg_scale);
    if (st == SD_STATUS_OK) st = sd_opt_set_string(img_opt, "sample.method", sampler);
    if (st == SD_STATUS_OK && vae_tiling) st = sd_opt_set_bool(img_opt, "vae_tiling.enabled", true);
    if (st == SD_STATUS_OK) {
        st = sd_generate_image(g_ctx, img_opt, &sd_res);
    }

    if (st != SD_STATUS_OK || !sd_res) {
        rc = map_sd_status(st != SD_STATUS_OK ? st : SD_STATUS_GENERATION_FAILED);
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), sd_get_last_error());
        goto cleanup;
    }

    if (sd_result_get_image_count(sd_res) < 1) {
        rc = LODNARB_V2_ERR_BACKEND;
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "sd.cpp produced zero images");
        goto cleanup;
    }

    const sd_tensor_t *img = sd_result_get_image(sd_res, 0);
    if (!img || sd_tensor_type(img) != SD_TENSOR_U8 || sd_tensor_rank(img) != 3) {
        rc = LODNARB_V2_ERR_BACKEND;
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "unexpected image tensor layout");
        goto cleanup;
    }
    uint32_t ch = (uint32_t)sd_tensor_dim(img, 0);
    uint32_t w  = (uint32_t)sd_tensor_dim(img, 1);
    uint32_t h  = (uint32_t)sd_tensor_dim(img, 2);
    size_t pix_bytes = sd_tensor_byte_size(img);
    const uint8_t *pix = (const uint8_t *)sd_tensor_data(img);

    uint8_t hdr[SDCPP_HEADER_BYTES];
    memcpy(hdr, "LRGB", SDCPP_HEADER_MAGIC_BYTES);
    encode_u32_le(hdr + 4, 1u); /* format version */
    encode_u32_le(hdr + 8, w);
    encode_u32_le(hdr + 12, h);

    uint64_t total_len = (uint64_t)SDCPP_HEADER_BYTES + (uint64_t)pix_bytes;
    if (job->output_fd >= 0) {
        if (!write_all_fd(job->output_fd, hdr, sizeof(hdr)) ||
            !write_all_fd(job->output_fd, pix, pix_bytes)) {
            rc = LODNARB_V2_ERR_IO;
            set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "failed writing output fd");
            goto cleanup;
        }
        out_result->output.kind = LODNARB_BLOB_FD;
        out_result->output.fd = job->output_fd;
        out_result->output.length = total_len;
    } else if (job->allocator && job->allocator->alloc) {
        uint8_t *buf = (uint8_t *)job->allocator->alloc(job->allocator->ctx, (size_t)total_len, 16u);
        if (!buf) {
            rc = LODNARB_V2_ERR_OOM;
            set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "output allocation failed");
            goto cleanup;
        }
        memcpy(buf, hdr, sizeof(hdr));
        memcpy(buf + sizeof(hdr), pix, pix_bytes);
        out_result->output.kind = LODNARB_BLOB_MEMORY;
        out_result->output.data = buf;
        out_result->output.length = total_len;
    } else {
        rc = LODNARB_V2_ERR_INVALID_ARG;
        set_err(out_result->error_utf8, sizeof(out_result->error_utf8), "no output fd or allocator");
        goto cleanup;
    }

    snprintf(out_result->output.mime_type, sizeof(out_result->output.mime_type), "%s", SDCPP_OUTPUT_MIME);
    snprintf(out_result->output.meta_json, sizeof(out_result->output.meta_json),
             "{\"width\":%u,\"height\":%u,\"channels\":%u,\"backend\":\"%s\"}",
             w, h, ch, backend);
    rc = LODNARB_V2_OK;

cleanup:
    if (g_ctx) sd_ctx_set_progress_callback(g_ctx, NULL, NULL, NULL);
    atomic_store_explicit(&g_active_job_id, 0, memory_order_release);
    if (sd_res) sd_result_free(sd_res);
    if (img_opt) sd_opt_free(img_opt);

    (void)read_rss_bytes();
    out_result->status = rc;
    out_result->duration_us = now_monotonic_us() - t0;
    out_result->peak_ram_bytes = atomic_load_explicit(&g_peak_rss_bytes, memory_order_relaxed);
    return rc;
}

static int32_t sdcpp_cancel(uint64_t job_id) {
    uint64_t active = atomic_load_explicit(&g_active_job_id, memory_order_acquire);
    if (active == 0 || (job_id != 0 && active != job_id)) {
        return LODNARB_V2_OK;
    }
    atomic_store_explicit(&g_cancel_requested, 1, memory_order_relaxed);
    pthread_mutex_lock(&g_ctx_mu);
    if (g_ctx) {
        sd_cancel_generation(g_ctx, SD_CANCEL_ALL);
    }
    pthread_mutex_unlock(&g_ctx_mu);
    return LODNARB_V2_OK;
}

static uint64_t sdcpp_memory_used_bytes(void) {
    return read_rss_bytes();
}

static void sdcpp_shutdown(void) {
    pthread_mutex_lock(&g_ctx_mu);
    sd_ctx_t *old_ctx = g_ctx;
    g_ctx = NULL;
    pthread_mutex_unlock(&g_ctx_mu);
    if (old_ctx) {
        sd_ctx_free(old_ctx);
    }
    g_loaded_model_path[0] = '\0';
    g_loaded_backend[0] = '\0';
    g_loaded_max_vram[0] = '\0';
    atomic_store_explicit(&g_active_job_id, 0, memory_order_release);
    atomic_store_explicit(&g_cancel_requested, 0, memory_order_relaxed);
    atomic_store_explicit(&g_initialized, 0, memory_order_release);
    g_host = NULL;
}

static const lodnarb_module_api_v2 MODULE_API = {
    .struct_size = sizeof(lodnarb_module_api_v2),
    .abi_version = LODNARB_ABI_V2_VERSION,
    .query_info = sdcpp_query_info,
    .init = sdcpp_init,
    .execute = sdcpp_execute,
    .cancel = sdcpp_cancel,
    .memory_used_bytes = sdcpp_memory_used_bytes,
    .shutdown = sdcpp_shutdown,
};

__attribute__((visibility("default")))
const lodnarb_module_api_v2 *lodnarb_module_get_api_v2(uint32_t requested_abi) {
    if (LODNARB_ABI_MAJOR_OF(requested_abi) != LODNARB_ABI_V2_MAJOR) {
        return NULL;
    }
    return &MODULE_API;
}
