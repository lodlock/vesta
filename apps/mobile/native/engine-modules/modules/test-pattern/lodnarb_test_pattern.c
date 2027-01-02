/* SPDX-License-Identifier: MIT
 * H9: Tiny CPU test-pattern engine module for LODNARB ABI v2.1.
 * 100% own code, zero external dependencies.
 *
 * Build two versions:
 *   -DPATTERN_VERSION=1 : horizontal gradient + checkerboard ("1.0.0")
 *   -DPATTERN_VERSION=2 : diagonal stripes + crosshairs ("2.0.0")
 *
 * Output blob format matches lodnarb_sdcpp_module.c:
 *   16-byte header: "LRGB" + version(u32 LE=1) + width(u32 LE) + height(u32 LE)
 *   followed by width * height * 3 interleaved RGB8 bytes.
 *
 * Optional test-only fault injection (for proving worker crash isolation):
 *   "crash_mode": "segfault" | "abort" | "hang"
 */

#define _POSIX_C_SOURCE 200809L
#include "lodnarb_module_abi_v2.h"

#include <ctype.h>
#include <errno.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#ifndef PATTERN_VERSION
#define PATTERN_VERSION 1
#endif

#if PATTERN_VERSION == 1
#define MOD_VERSION_STR "1.0.0"
#define MOD_PATTERN_NAME "gradient_checker_v1"
#else
#define MOD_VERSION_STR "2.0.0"
#define MOD_PATTERN_NAME "diagonal_cross_v2"
#endif

#define MOD_ID_STR "lodnarb.test.pattern"
#define HEADER_BYTES 16u

static const lodnarb_host_api_v2 *g_host = NULL;

static void tp_atexit_boom(void) {
    abort();
}
static atomic_int g_initialized = 0;
static atomic_int g_cancel = 0;
static atomic_uint_fast64_t g_active_job = 0;
static atomic_uint_fast64_t g_used_bytes = 0;

static uint64_t now_us(void) {
    struct timespec ts;
    if (clock_gettime(CLOCK_MONOTONIC, &ts) != 0) return 0;
    return (uint64_t)ts.tv_sec * 1000000ULL + (uint64_t)(ts.tv_nsec / 1000L);
}

static void sleep_ms(uint32_t ms) {
    if (ms == 0) return;
    struct timespec ts;
    ts.tv_sec = ms / 1000u;
    ts.tv_nsec = (long)(ms % 1000u) * 1000000L;
    nanosleep(&ts, NULL);
}

static void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

/* Minimal JSON helpers */
static const char *find_key(const char *json, const char *key) {
    if (!json || !key) return NULL;
    size_t klen = strlen(key);
    const char *p = json;
    while (*p) {
        if (*p == '"') {
            p++;
            const char *s = p;
            while (*p && *p != '"') {
                if (*p == '\\' && p[1]) p += 2;
                else p++;
            }
            size_t len = (size_t)(p - s);
            if (*p == '"') p++;
            if (len == klen && memcmp(s, key, klen) == 0) {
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

static bool get_i64(const char *json, const char *key, int64_t *out) {
    const char *p = find_key(json, key);
    if (!p || (!isdigit((unsigned char)*p) && *p != '-')) return false;
    char *end = NULL;
    errno = 0;
    long long v = strtoll(p, &end, 10);
    if (errno != 0 || end == p) return false;
    *out = (int64_t)v;
    return true;
}

static bool get_str(const char *json, const char *key, char *out, size_t cap) {
    const char *p = find_key(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t n = 0;
    while (*p && *p != '"') {
        char c = *p++;
        if (c == '\\' && *p) c = *p++;
        if (n + 1 >= cap) return false;
        out[n++] = c;
    }
    if (*p != '"') return false;
    out[n] = '\0';
    return true;
}

static int32_t tp_query_info(lodnarb_module_info_v2 *out) {
    if (!out || out->struct_size < sizeof(*out)) return LODNARB_V2_ERR_INVALID_ARG;
    memset(out, 0, sizeof(*out));
    out->struct_size = sizeof(*out);
    out->abi_version = LODNARB_ABI_V2_VERSION;
    out->modalities = LODNARB_MOD_IMAGE;
    out->backends = LODNARB_BE_CPU;
    out->flags = LODNARB_FLAG_STREAM_PROGRESS | LODNARB_FLAG_CANCEL | LODNARB_FLAG_MEMINFO;
    out->id = MOD_ID_STR;
    out->version = MOD_VERSION_STR;
    out->license_spdx = "MIT";
    out->source_commit = "in-tree";
    out->resources.struct_size = sizeof(out->resources);
    out->resources.min_hexagon_arch = 0u;
    out->resources.min_ram_bytes = 16ULL * 1024u * 1024u;
    out->resources.est_peak_ram_bytes = 32ULL * 1024u * 1024u;
    out->resources.est_device_mem_bytes = 0u;
    out->resources.requires_exclusive_htp = 0u;
    out->resources.min_page_alignment = 16384u;
    return LODNARB_V2_OK;
}

static int32_t tp_init(const lodnarb_host_api_v2 *host, const char *cfg, char *err, size_t err_cap) {
    (void)cfg;
    if (!host || host->struct_size < sizeof(*host)) {
        if (err && err_cap) snprintf(err, err_cap, "invalid host api");
        return LODNARB_V2_ERR_INVALID_ARG;
    }
    if (LODNARB_ABI_MAJOR_OF(host->abi_version) != LODNARB_ABI_V2_MAJOR) {
        if (err && err_cap) snprintf(err, err_cap, "abi mismatch");
        return LODNARB_V2_ERR_ABI_MISMATCH;
    }
    g_host = host;
    atomic_store_explicit(&g_cancel, 0, memory_order_relaxed);
    atomic_store_explicit(&g_active_job, 0, memory_order_relaxed);
    atomic_store_explicit(&g_used_bytes, 1024u * 1024u, memory_order_relaxed);
    atomic_store_explicit(&g_initialized, 1, memory_order_release);
    if (g_host->log) {
        g_host->log(g_host->host_ctx, LODNARB_LOG_INFO, "test-pattern module ready (" MOD_PATTERN_NAME ")");
    }
    return LODNARB_V2_OK;
}

static int32_t tp_execute(const lodnarb_job_v2 *job, lodnarb_job_result_v2 *out) {
    if (!atomic_load_explicit(&g_initialized, memory_order_acquire)) return LODNARB_V2_ERR_NOT_INIT;
    if (!job || !out || !job->request_json || !job->allocator) return LODNARB_V2_ERR_INVALID_ARG;

    uint64_t t0 = now_us();
    memset(out, 0, sizeof(*out));
    out->struct_size = sizeof(*out);
    out->output.struct_size = sizeof(out->output);

    char crash_mode[32] = {0};
    get_str(job->request_json, "crash_mode", crash_mode, sizeof(crash_mode));
    if (strcmp(crash_mode, "segfault") == 0) {
        volatile int *p = NULL;
        *p = 42;
    } else if (strcmp(crash_mode, "abort") == 0) {
        abort();
    } else if (strcmp(crash_mode, "hang") == 0) {
        for (;;) sleep_ms(1000);
    }

    if (strstr(job->request_json, "\"print_noise\": true") != NULL ||
        strstr(job->request_json, "\"print_noise\":true") != NULL) {
        printf("MODULE_STDOUT_NOISE from test-pattern\n");
        fflush(stdout);
    }

    if (strstr(job->request_json, "\"register_atexit_crash\": true") != NULL ||
        strstr(job->request_json, "\"register_atexit_crash\":true") != NULL) {
        atexit(tp_atexit_boom);
    }

    int trigger_oob_blob = (strstr(job->request_json, "\"trigger_oob_blob\": true") != NULL ||
                            strstr(job->request_json, "\"trigger_oob_blob\":true") != NULL);

    int64_t width = 256, height = 256, steps = 8, seed = 42, delay_ms = 20;
    get_i64(job->request_json, "width", &width);
    get_i64(job->request_json, "height", &height);
    get_i64(job->request_json, "steps", &steps);
    get_i64(job->request_json, "seed", &seed);
    get_i64(job->request_json, "step_delay_ms", &delay_ms);

    if (width < 4 || height < 4 || width > 2048 || height > 2048 || steps < 1 || steps > 200) {
        snprintf(out->error_utf8, sizeof(out->error_utf8), "invalid dimensions or steps");
        out->status = LODNARB_V2_ERR_INVALID_ARG;
        return out->status;
    }
    if (delay_ms < 0) delay_ms = 0;
    if (delay_ms > 2000) delay_ms = 2000;

    atomic_store_explicit(&g_cancel, 0, memory_order_relaxed);
    atomic_store_explicit(&g_active_job, job->job_id, memory_order_release);

    size_t pixel_bytes = (size_t)width * (size_t)height * 3u;
    size_t total_bytes = HEADER_BYTES + pixel_bytes;
    uint8_t *buf = (uint8_t *)job->allocator->alloc(job->allocator->ctx, total_bytes, 16);
    if (!buf) {
        out->status = LODNARB_V2_ERR_OOM;
        snprintf(out->error_utf8, sizeof(out->error_utf8), "allocation failed");
        atomic_store_explicit(&g_active_job, 0, memory_order_release);
        return out->status;
    }
    atomic_store_explicit(&g_used_bytes, (uint64_t)total_bytes + 1024u * 1024u, memory_order_relaxed);

    buf[0] = 'L'; buf[1] = 'R'; buf[2] = 'G'; buf[3] = 'B';
    write_u32_le(buf + 4, 1u);
    write_u32_le(buf + 8, (uint32_t)width);
    write_u32_le(buf + 12, (uint32_t)height);
    uint8_t *pixels = buf + HEADER_BYTES;

    uint32_t seed_mix = (uint32_t)(seed & 0xFF);
    for (int64_t s = 0; s < steps; s++) {
        if (atomic_load_explicit(&g_cancel, memory_order_relaxed) != 0) {
            job->allocator->free(job->allocator->ctx, buf);
            out->status = LODNARB_V2_ERR_CANCELLED;
            out->duration_us = now_us() - t0;
            snprintf(out->error_utf8, sizeof(out->error_utf8), "cancelled");
            atomic_store_explicit(&g_active_job, 0, memory_order_release);
            return out->status;
        }
        int64_t y0 = (s * height) / steps;
        int64_t y1 = ((s + 1) * height) / steps;
        for (int64_t y = y0; y < y1; y++) {
            for (int64_t x = 0; x < width; x++) {
                size_t idx = ((size_t)y * (size_t)width + (size_t)x) * 3u;
#if PATTERN_VERSION == 1
                /* v1: horizontal teal/amber gradient + checkerboard */
                int checker = (((x / 16) + (y / 16)) & 1);
                uint8_t r = (uint8_t)(((x * 255) / width + seed_mix) & 0xFF);
                uint8_t g = (uint8_t)(checker ? 200u : 60u);
                uint8_t b = (uint8_t)(((y * 255) / height) & 0xFF);
#else
                /* v2: diagonal stripes + bright crosshairs */
                int stripe = (((x + y) / 12) & 1);
                int cross = (x == width / 2 || y == height / 2 || x == width / 2 - 1 || y == height / 2 - 1);
                uint8_t r = (uint8_t)(cross ? 255u : (stripe ? 230u : 30u));
                uint8_t g = (uint8_t)(cross ? 255u : ((((x + y) * 255) / (width + height) + seed_mix) & 0xFF));
                uint8_t b = (uint8_t)(cross ? 64u  : (stripe ? 220u : 120u));
#endif
                pixels[idx + 0] = r;
                pixels[idx + 1] = g;
                pixels[idx + 2] = b;
            }
        }
        sleep_ms((uint32_t)delay_ms);
        if (job->progress_cb) {
            lodnarb_progress_event_v2 ev;
            memset(&ev, 0, sizeof(ev));
            ev.struct_size = sizeof(ev);
            ev.stage_code = 2u;
            ev.job_id = job->job_id;
            ev.step = (uint32_t)(s + 1);
            ev.total_steps = (uint32_t)steps;
            ev.fraction = (float)(s + 1) / (float)steps;
            ev.elapsed_us = now_us() - t0;
            ev.stage_utf8 = "render";
            ev.message_utf8 = MOD_PATTERN_NAME;
            if (job->progress_cb(job->progress_ctx, &ev) != 0) {
                atomic_store_explicit(&g_cancel, 1, memory_order_relaxed);
            }
        }
    }

    if (atomic_load_explicit(&g_cancel, memory_order_relaxed) != 0) {
        job->allocator->free(job->allocator->ctx, buf);
        out->status = LODNARB_V2_ERR_CANCELLED;
        out->duration_us = now_us() - t0;
        snprintf(out->error_utf8, sizeof(out->error_utf8), "cancelled");
        atomic_store_explicit(&g_active_job, 0, memory_order_release);
        return out->status;
    }

    out->status = LODNARB_V2_OK;
    out->duration_us = now_us() - t0;
    out->peak_ram_bytes = (uint64_t)total_bytes + 1024u * 1024u;
    out->peak_device_bytes = 0;
    out->output.kind = LODNARB_BLOB_MEMORY;
    out->output.fd = -1;
    out->output.data = buf;
    out->output.offset = trigger_oob_blob ? 16u : 0u;
    out->output.length = (uint64_t)total_bytes;
    snprintf(out->output.mime_type, sizeof(out->output.mime_type), "application/x-lodnarb-rgb8");
    snprintf(out->output.meta_json, sizeof(out->output.meta_json),
             "{\"width\":%lld,\"height\":%lld,\"channels\":3,\"pattern\":\"%s\",\"version\":\"%s\"}",
             (long long)width, (long long)height, MOD_PATTERN_NAME, MOD_VERSION_STR);

    atomic_store_explicit(&g_active_job, 0, memory_order_release);
    return LODNARB_V2_OK;
}

static int32_t tp_cancel(uint64_t job_id) {
    uint64_t active = atomic_load_explicit(&g_active_job, memory_order_acquire);
    if (job_id == 0 || job_id == active) {
        atomic_store_explicit(&g_cancel, 1, memory_order_relaxed);
    }
    return LODNARB_V2_OK;
}

static uint64_t tp_memory_used(void) {
    return atomic_load_explicit(&g_used_bytes, memory_order_relaxed);
}

static void tp_shutdown(void) {
    atomic_store_explicit(&g_cancel, 1, memory_order_relaxed);
    atomic_store_explicit(&g_initialized, 0, memory_order_release);
    atomic_store_explicit(&g_used_bytes, 0, memory_order_relaxed);
    g_host = NULL;
}

static const lodnarb_module_api_v2 g_api = {
    .struct_size = sizeof(lodnarb_module_api_v2),
    .abi_version = LODNARB_ABI_V2_VERSION,
    .query_info = tp_query_info,
    .init = tp_init,
    .execute = tp_execute,
    .cancel = tp_cancel,
    .memory_used_bytes = tp_memory_used,
    .shutdown = tp_shutdown,
};

#if defined(__GNUC__) || defined(__clang__)
__attribute__((visibility("default")))
#endif
const lodnarb_module_api_v2 *lodnarb_module_get_api_v2(uint32_t requested_abi) {
    if (LODNARB_ABI_MAJOR_OF(requested_abi) != LODNARB_ABI_V2_MAJOR) {
        return NULL;
    }
    return &g_api;
}
