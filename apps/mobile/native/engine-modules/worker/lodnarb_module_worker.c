/* SPDX-License-Identifier: MIT
 * LODNARB bundled native engine module worker (ABI v2.1).
 *
 * Deployed strictly inside the APK's nativeLibraryDir (never executed from filesDir).
 * Loads ONE verified native module library from moduleDir via dlopen(), checks
 * ABI v2.x, and speaks LMIP binary framed IPC over stdin/stdout:
 *   - load, generate, progress, cancel, memory_info, unload, shutdown
 *   - raw binary output blobs (LMIP_MSG_RESULT_BLOB), zero JSON/base64 bloat
 *   - dedicated execution thread so cancel & memory_info stay responsive
 *   - parent PID watchdog so an orphaned worker exits promptly
 *
 * Never logs prompts, negative prompts, or image bytes.
 */

#define _GNU_SOURCE
#include "lodnarb_module_abi_v2.h"
#include "lodnarb_worker_ipc.h"

#include <ctype.h>
#include <dlfcn.h>
#include <errno.h>
#include <inttypes.h>
#include <limits.h>
#include <pthread.h>
#include <signal.h>
#include <stdatomic.h>
#include <stdbool.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>
#include <unistd.h>

/* ---- Binary frame I/O (thread-safe writes via mutex) ---- */

static pthread_mutex_t g_write_mu = PTHREAD_MUTEX_INITIALIZER;
static int g_in_fd = STDIN_FILENO;
static int g_out_fd = STDOUT_FILENO;

static void write_u16_le(uint8_t *p, uint16_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
}

static void write_u32_le(uint8_t *p, uint32_t v) {
    p[0] = (uint8_t)(v & 0xFFu);
    p[1] = (uint8_t)((v >> 8) & 0xFFu);
    p[2] = (uint8_t)((v >> 16) & 0xFFu);
    p[3] = (uint8_t)((v >> 24) & 0xFFu);
}

static uint16_t read_u16_le(const uint8_t *p) {
    return (uint16_t)p[0] | ((uint16_t)p[1] << 8);
}

static uint32_t read_u32_le(const uint8_t *p) {
    return (uint32_t)p[0] | ((uint32_t)p[1] << 8) | ((uint32_t)p[2] << 16) | ((uint32_t)p[3] << 24);
}

static int write_all(int fd, const void *buf, size_t len) {
    const uint8_t *p = (const uint8_t *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = write(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return -1;
        off += (size_t)n;
    }
    return 0;
}

static int read_all(int fd, void *buf, size_t len) {
    uint8_t *p = (uint8_t *)buf;
    size_t off = 0;
    while (off < len) {
        ssize_t n = read(fd, p + off, len - off);
        if (n < 0) {
            if (errno == EINTR) continue;
            return -1;
        }
        if (n == 0) return 1; /* EOF */
        off += (size_t)n;
    }
    return 0;
}

static int send_frame(uint16_t type, uint16_t flags, const void *payload, uint32_t len) {
    uint8_t hdr[LMIP_HEADER_BYTES];
    hdr[0] = 'L'; hdr[1] = 'M'; hdr[2] = 'I'; hdr[3] = 'P';
    write_u16_le(hdr + 4, type);
    write_u16_le(hdr + 6, flags);
    write_u32_le(hdr + 8, len);

    pthread_mutex_lock(&g_write_mu);
    int rc = write_all(g_out_fd, hdr, sizeof(hdr));
    if (rc == 0 && len > 0 && payload != NULL) {
        rc = write_all(g_out_fd, payload, len);
    }
    pthread_mutex_unlock(&g_write_mu);
    return rc;
}

static int send_json(uint16_t type, const char *json) {
    size_t len = json ? strlen(json) : 0;
    if (len > LMIP_MAX_CONTROL_BYTES) return -1;
    return send_frame(type, 0, json, (uint32_t)len);
}

/* ---- Minimal JSON escaping & parsing (zero external deps) ---- */

static size_t json_escape(const char *src, char *dst, size_t cap) {
    if (!dst || cap == 0) return 0;
    if (!src) { dst[0] = '\0'; return 0; }
    size_t o = 0;
    for (size_t i = 0; src[i] != '\0'; i++) {
        unsigned char c = (unsigned char)src[i];
        const char *esc = NULL;
        char ubuf[8];
        if (c == '"') esc = "\\\"";
        else if (c == '\\') esc = "\\\\";
        else if (c == '\b') esc = "\\b";
        else if (c == '\f') esc = "\\f";
        else if (c == '\n') esc = "\\n";
        else if (c == '\r') esc = "\\r";
        else if (c == '\t') esc = "\\t";
        else if (c < 0x20) {
            snprintf(ubuf, sizeof(ubuf), "\\u%04x", c);
            esc = ubuf;
        }
        if (esc) {
            size_t elen = strlen(esc);
            if (o + elen + 1 >= cap) break;
            memcpy(dst + o, esc, elen);
            o += elen;
        } else {
            if (o + 2 >= cap) break;
            dst[o++] = (char)c;
        }
    }
    dst[o] = '\0';
    return o;
}

static const char *find_json_key(const char *json, const char *key) {
    if (!json || !key) return NULL;
    size_t klen = strlen(key);
    const char *p = json;
    int depth = 0;
    while (*p) {
        if (*p == '{' || *p == '[') { depth++; p++; continue; }
        if (*p == '}' || *p == ']') { depth--; p++; continue; }
        if (*p == '"') {
            p++;
            const char *start = p;
            while (*p && *p != '"') {
                if (*p == '\\' && p[1]) p += 2;
                else p++;
            }
            size_t len = (size_t)(p - start);
            if (*p == '"') p++;
            if (depth == 1 && len == klen && memcmp(start, key, klen) == 0) {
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

static bool json_get_string_alloc(const char *json, const char *key, char **out) {
    *out = NULL;
    const char *p = find_json_key(json, key);
    if (!p || *p != '"') return false;
    p++;
    size_t cap = 64;
    size_t len = 0;
    char *buf = (char *)malloc(cap);
    if (!buf) return false;
    while (*p && *p != '"') {
        char ch = *p++;
        if (ch == '\\') {
            if (!*p) { free(buf); return false; }
            char e = *p++;
            switch (e) {
                case '"':  ch = '"'; break;
                case '\\': ch = '\\'; break;
                case '/':  ch = '/'; break;
                case 'b':  ch = '\b'; break;
                case 'f':  ch = '\f'; break;
                case 'n':  ch = '\n'; break;
                case 'r':  ch = '\r'; break;
                case 't':  ch = '\t'; break;
                case 'u': {
                    unsigned int code = 0;
                    if (sscanf(p, "%4x", &code) == 1 && code < 0x80) {
                        ch = (char)code;
                        p += 4;
                    } else {
                        ch = '?';
                        for (int i = 0; i < 4 && *p; i++) p++;
                    }
                    break;
                }
                default: ch = e; break;
            }
        }
        if (len + 2 >= cap) {
            cap *= 2;
            char *next = (char *)realloc(buf, cap);
            if (!next) { free(buf); return false; }
            buf = next;
        }
        buf[len++] = ch;
    }
    if (*p != '"') { free(buf); return false; }
    buf[len] = '\0';
    *out = buf;
    return true;
}

static bool json_get_u64(const char *json, const char *key, uint64_t *out) {
    const char *p = find_json_key(json, key);
    if (!p || !isdigit((unsigned char)*p)) return false;
    char *end = NULL;
    errno = 0;
    unsigned long long v = strtoull(p, &end, 10);
    if (errno != 0 || end == p) return false;
    *out = (uint64_t)v;
    return true;
}

static bool json_get_string_array(const char *json, const char *key, char ***out_items, size_t *out_count) {
    *out_items = NULL;
    *out_count = 0;
    const char *p = find_json_key(json, key);
    if (!p || *p != '[') return false;
    p++;
    size_t cap = 4, count = 0;
    char **items = (char **)calloc(cap, sizeof(char *));
    if (!items) return false;
    while (*p) {
        while (*p && (isspace((unsigned char)*p) || *p == ',')) p++;
        if (*p == ']') {
            *out_items = items;
            *out_count = count;
            return true;
        }
        if (*p != '"') break;
        p++;
        size_t scap = 64, slen = 0;
        char *s = (char *)malloc(scap);
        if (!s) break;
        while (*p && *p != '"') {
            char ch = *p++;
            if (ch == '\\' && *p) {
                char e = *p++;
                ch = (e == 'n') ? '\n' : (e == 't') ? '\t' : (e == 'r') ? '\r' : e;
            }
            if (slen + 2 >= scap) {
                scap *= 2;
                char *ns = (char *)realloc(s, scap);
                if (!ns) { free(s); s = NULL; break; }
                s = ns;
            }
            s[slen++] = ch;
        }
        if (!s || *p != '"') { free(s); break; }
        s[slen] = '\0';
        p++;
        if (count == cap) {
            cap *= 2;
            char **ni = (char **)realloc(items, cap * sizeof(char *));
            if (!ni) { free(s); break; }
            items = ni;
        }
        items[count++] = s;
    }
    for (size_t i = 0; i < count; i++) free(items[i]);
    free(items);
    return false;
}

static void free_string_array(char **items, size_t count) {
    if (!items) return;
    for (size_t i = 0; i < count; i++) free(items[i]);
    free(items);
}

/* ---- Path containment helper ---- */

static bool is_safe_rel_path(const char *rel) {
    if (!rel || !rel[0] || rel[0] == '/' || strchr(rel, '\\') || strchr(rel, ':')) return false;
    const char *p = rel;
    while (*p) {
        const char *slash = strchr(p, '/');
        size_t seg_len = slash ? (size_t)(slash - p) : strlen(p);
        if (seg_len == 0) return false;
        if ((seg_len == 1 && p[0] == '.') || (seg_len == 2 && p[0] == '.' && p[1] == '.')) return false;
        if (!slash) break;
        p = slash + 1;
    }
    return true;
}

static bool resolve_contained_path(const char *base_dir, const char *rel, char *out, size_t cap) {
    if (!base_dir || !is_safe_rel_path(rel)) return false;
    char base_real[PATH_MAX];
    if (!realpath(base_dir, base_real)) return false;
    char joined[PATH_MAX];
    int n = snprintf(joined, sizeof(joined), "%s/%s", base_real, rel);
    if (n <= 0 || (size_t)n >= sizeof(joined)) return false;
    char target_real[PATH_MAX];
    if (!realpath(joined, target_real)) return false;
    size_t blen = strlen(base_real);
    if (strncmp(target_real, base_real, blen) != 0) return false;
    if (target_real[blen] != '/' && target_real[blen] != '\0') return false;
    if (strlen(target_real) + 1 > cap) return false;
    strcpy(out, target_real);
    return true;
}

/* ---- Memory helpers ---- */

static uint64_t read_meminfo_bytes(const char *key) {
    FILE *f = fopen("/proc/meminfo", "r");
    if (!f) return 0;
    char line[256];
    size_t klen = strlen(key);
    uint64_t bytes = 0;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, key, klen) == 0 && line[klen] == ':') {
            uint64_t kb = strtoull(line + klen + 1, NULL, 10);
            bytes = kb * 1024ULL;
            break;
        }
    }
    fclose(f);
    return bytes;
}

static uint64_t read_rss_bytes(void) {
    FILE *f = fopen("/proc/self/status", "r");
    if (!f) return 0;
    char line[256];
    uint64_t bytes = 0;
    while (fgets(line, sizeof(line), f)) {
        if (strncmp(line, "VmRSS:", 6) == 0) {
            uint64_t kb = strtoull(line + 6, NULL, 10);
            bytes = kb * 1024ULL;
            break;
        }
    }
    fclose(f);
    return bytes;
}

/* ---- Host API passed to loaded module ---- */

static void host_log_cb(void *ctx, int32_t level, const char *utf8_msg) {
    (void)ctx;
    char esc[1024];
    json_escape(utf8_msg ? utf8_msg : "", esc, sizeof(esc));
    char buf[1200];
    snprintf(buf, sizeof(buf), "{\"level\":%d,\"message\":\"%s\"}", (int)level, esc);
    send_json(LMIP_MSG_LOG, buf);
}

static uint64_t host_mem_available_bytes(void *ctx) {
    (void)ctx;
    return read_meminfo_bytes("MemAvailable");
}

static uint64_t host_mem_budget_bytes(void *ctx) {
    (void)ctx;
    uint64_t total = read_meminfo_bytes("MemTotal");
    return total > 0 ? total : 0;
}

static pthread_mutex_t g_alloc_mu = PTHREAD_MUTEX_INITIALIZER;
struct alloc_rec {
    uintptr_t addr;
    size_t size;
    struct alloc_rec *next;
};
static struct alloc_rec *g_alloc_head = NULL;

static void alloc_track_add_locked(void *ptr, size_t size) {
    if (!ptr) return;
    struct alloc_rec *r = (struct alloc_rec *)malloc(sizeof(struct alloc_rec));
    if (!r) return;
    r->addr = (uintptr_t)ptr;
    r->size = size;
    r->next = g_alloc_head;
    g_alloc_head = r;
}

static void alloc_track_update_locked(uintptr_t old_addr, void *new_ptr, size_t new_size) {
    struct alloc_rec **pp = &g_alloc_head;
    while (*pp) {
        if ((*pp)->addr == old_addr) {
            if (!new_ptr || new_size == 0) {
                struct alloc_rec *dead = *pp;
                *pp = dead->next;
                free(dead);
            } else {
                (*pp)->addr = (uintptr_t)new_ptr;
                (*pp)->size = new_size;
            }
            return;
        }
        pp = &((*pp)->next);
    }
    if (new_ptr && new_size > 0) alloc_track_add_locked(new_ptr, new_size);
}

static void alloc_track_remove_locked(void *ptr) {
    if (!ptr) return;
    uintptr_t addr = (uintptr_t)ptr;
    struct alloc_rec **pp = &g_alloc_head;
    while (*pp) {
        if ((*pp)->addr == addr) {
            struct alloc_rec *dead = *pp;
            *pp = dead->next;
            free(dead);
            break;
        }
        pp = &((*pp)->next);
    }
}

/* M3: Returns true and sets *out_size if ptr is an active allocation from g_allocator. */
static bool alloc_lookup_size(const void *ptr, size_t *out_size) {
    if (!ptr) return false;
    uintptr_t addr = (uintptr_t)ptr;
    bool found = false;
    pthread_mutex_lock(&g_alloc_mu);
    for (struct alloc_rec *r = g_alloc_head; r; r = r->next) {
        if (r->addr == addr) {
            if (out_size) *out_size = r->size;
            found = true;
            break;
        }
    }
    pthread_mutex_unlock(&g_alloc_mu);
    return found;
}

static void *mod_alloc(void *ctx, size_t size, size_t alignment) {
    (void)ctx;
    if (size == 0) return NULL;
    void *ptr = NULL;
    pthread_mutex_lock(&g_alloc_mu);
    if (alignment <= sizeof(void *)) {
        ptr = malloc(size);
    } else if (posix_memalign(&ptr, alignment < sizeof(void *) ? sizeof(void *) : alignment, size) != 0) {
        pthread_mutex_unlock(&g_alloc_mu);
        return NULL;
    }
    if (ptr) alloc_track_add_locked(ptr, size);
    pthread_mutex_unlock(&g_alloc_mu);
    return ptr;
}

static void *mod_realloc(void *ctx, void *ptr, size_t new_size, size_t alignment) {
    (void)ctx; (void)alignment;
    if (!ptr) return mod_alloc(ctx, new_size, alignment);
    /* Hold g_alloc_mu over realloc and list update together so no other thread
     * can allocate the freed old address before the tracking record is updated. */
    pthread_mutex_lock(&g_alloc_mu);
    if (new_size == 0) {
        alloc_track_remove_locked(ptr);
        free(ptr);
        pthread_mutex_unlock(&g_alloc_mu);
        return NULL;
    }
    uintptr_t old_addr = (uintptr_t)ptr;
    void *np = realloc(ptr, new_size);
    if (np) alloc_track_update_locked(old_addr, np, new_size);
    pthread_mutex_unlock(&g_alloc_mu);
    return np;
}

static void mod_free(void *ctx, void *ptr) {
    (void)ctx;
    pthread_mutex_lock(&g_alloc_mu);
    alloc_track_remove_locked(ptr);
    free(ptr);
    pthread_mutex_unlock(&g_alloc_mu);
}

static const lodnarb_allocator_v2 g_allocator = {
    .struct_size = sizeof(lodnarb_allocator_v2),
    .reserved = 0,
    .ctx = NULL,
    .alloc = mod_alloc,
    .realloc = mod_realloc,
    .free = mod_free,
};

static const lodnarb_host_api_v2 g_host_api = {
    .struct_size = sizeof(lodnarb_host_api_v2),
    .abi_version = LODNARB_ABI_V2_VERSION,
    .host_ctx = NULL,
    .log = host_log_cb,
    .mem_available_bytes = host_mem_available_bytes,
    .mem_budget_bytes = host_mem_budget_bytes,
    .htp_open_session = NULL,
    .htp_get_hwinfo = NULL,
    .htp_get_adapter_info = NULL,
    .htp_submit_graph = NULL,
    .htp_close_session = NULL,
};

/* ---- Loaded module state & active job ---- */

static void **g_dep_handles = NULL;
static size_t g_dep_count = 0;
static void *g_entry_handle = NULL;
static const lodnarb_module_api_v2 *g_mod_api = NULL;
static bool g_initialized = false;

static pthread_t g_job_thread;
static atomic_int g_job_running = 0;
static atomic_uint_fast64_t g_active_job_id = 0;
static atomic_int g_cancel_flag = 0;
static atomic_int g_cancel_latched = 0;
static atomic_int g_shutdown = 0;
static pthread_mutex_t g_mod_mu = PTHREAD_MUTEX_INITIALIZER;

static void send_error(int32_t status, const char *msg) {
    char esc[512];
    json_escape(msg ? msg : "unknown error", esc, sizeof(esc));
    char buf[768];
    snprintf(buf, sizeof(buf), "{\"status\":%d,\"error\":\"%s\"}", (int)status, esc);
    send_json(LMIP_MSG_ERROR, buf);
}

static void unload_module_locked(void) {
    if (g_mod_api && g_initialized && g_mod_api->shutdown) {
        g_mod_api->shutdown();
    }
    g_initialized = false;
    g_mod_api = NULL;
    if (g_entry_handle) {
        dlclose(g_entry_handle);
        g_entry_handle = NULL;
    }
    if (g_dep_handles) {
        for (size_t i = g_dep_count; i > 0; i--) {
            if (g_dep_handles[i - 1]) dlclose(g_dep_handles[i - 1]);
        }
        free(g_dep_handles);
        g_dep_handles = NULL;
        g_dep_count = 0;
    }
}

static void handle_load(const char *payload) {
    char *module_dir = NULL;
    char *entry_lib = NULL;
    char *config_json = NULL;
    char *dsp_dir = NULL;
    char **load_order = NULL;
    size_t load_count = 0;
    uint64_t expected_major = LODNARB_ABI_V2_MAJOR;

    if (!json_get_string_alloc(payload, "moduleDir", &module_dir) ||
        !json_get_string_alloc(payload, "entryLibrary", &entry_lib)) {
        send_error(LODNARB_V2_ERR_INVALID_ARG, "LOAD missing moduleDir or entryLibrary");
        goto cleanup;
    }
    json_get_string_alloc(payload, "configJson", &config_json);
    json_get_string_alloc(payload, "dspLibraryDir", &dsp_dir);
    json_get_string_array(payload, "loadOrder", &load_order, &load_count);
    json_get_u64(payload, "expectedAbiMajor", &expected_major);

    if (atomic_load(&g_job_running)) {
        send_error(LODNARB_V2_ERR_BUSY, "Cannot load module while a job is running");
        goto cleanup;
    }

    if (dsp_dir && dsp_dir[0]) {
        char safe_dsp[PATH_MAX];
        if (!resolve_contained_path(module_dir, dsp_dir, safe_dsp, sizeof(safe_dsp))) {
            send_error(LODNARB_V2_ERR_INVALID_ARG, "Unsafe dspLibraryDir");
            goto cleanup;
        }
        setenv("ADSP_LIBRARY_PATH", safe_dsp, 1);
    }

    pthread_mutex_lock(&g_mod_mu);
    unload_module_locked();

    if (load_count > 0) {
        g_dep_handles = (void **)calloc(load_count, sizeof(void *));
        if (!g_dep_handles) {
            pthread_mutex_unlock(&g_mod_mu);
            send_error(LODNARB_V2_ERR_OOM, "Out of memory allocating dependency handles");
            goto cleanup;
        }
        g_dep_count = load_count;
        for (size_t i = 0; i < load_count; i++) {
            char dep_path[PATH_MAX];
            if (!resolve_contained_path(module_dir, load_order[i], dep_path, sizeof(dep_path))) {
                unload_module_locked();
                pthread_mutex_unlock(&g_mod_mu);
                send_error(LODNARB_V2_ERR_INVALID_ARG, "Unsafe loadOrder library path");
                goto cleanup;
            }
            dlerror();
            void *h = dlopen(dep_path, RTLD_NOW | RTLD_GLOBAL);
            if (!h) {
                const char *err = dlerror();
                char msg[512];
                snprintf(msg, sizeof(msg), "dlopen dep failed: %s", err ? err : "unknown");
                unload_module_locked();
                pthread_mutex_unlock(&g_mod_mu);
                send_error(LODNARB_V2_ERR_IO, msg);
                goto cleanup;
            }
            g_dep_handles[i] = h;
        }
    }

    char entry_path[PATH_MAX];
    if (!resolve_contained_path(module_dir, entry_lib, entry_path, sizeof(entry_path))) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(LODNARB_V2_ERR_INVALID_ARG, "Unsafe entryLibrary path");
        goto cleanup;
    }

    dlerror();
    g_entry_handle = dlopen(entry_path, RTLD_NOW | RTLD_LOCAL);
    if (!g_entry_handle) {
        const char *err = dlerror();
        char msg[512];
        snprintf(msg, sizeof(msg), "dlopen entry failed: %s", err ? err : "unknown");
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(LODNARB_V2_ERR_IO, msg);
        goto cleanup;
    }

    dlerror();
    lodnarb_module_get_api_v2_fn get_api =
        (lodnarb_module_get_api_v2_fn)dlsym(g_entry_handle, LODNARB_MODULE_ENTRY_V2);
    if (!get_api) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(LODNARB_V2_ERR_ABI_MISMATCH, "Missing lodnarb_module_get_api_v2 symbol");
        goto cleanup;
    }

    const lodnarb_module_api_v2 *api = get_api(LODNARB_ABI_V2_VERSION);
    if (!api || api->struct_size < sizeof(lodnarb_module_api_v2) ||
        LODNARB_ABI_MAJOR_OF(api->abi_version) != (uint32_t)expected_major) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(LODNARB_V2_ERR_ABI_MISMATCH, "Module ABI major mismatch");
        goto cleanup;
    }
    if (!api->query_info || !api->init || !api->execute || !api->shutdown) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(LODNARB_V2_ERR_ABI_MISMATCH, "Module missing required ABI v2 function pointer");
        goto cleanup;
    }

    lodnarb_module_info_v2 info;
    memset(&info, 0, sizeof(info));
    info.struct_size = sizeof(info);
    info.resources.struct_size = sizeof(info.resources);
    int32_t rc = api->query_info(&info);
    if (rc != LODNARB_V2_OK || LODNARB_ABI_MAJOR_OF(info.abi_version) != (uint32_t)expected_major) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(rc != LODNARB_V2_OK ? rc : LODNARB_V2_ERR_ABI_MISMATCH, "query_info failed or ABI mismatch");
        goto cleanup;
    }

    char init_err[512] = {0};
    rc = api->init(&g_host_api, config_json ? config_json : "{}", init_err, sizeof(init_err));
    if (rc != LODNARB_V2_OK) {
        unload_module_locked();
        pthread_mutex_unlock(&g_mod_mu);
        send_error(rc, init_err[0] ? init_err : "module init failed");
        goto cleanup;
    }

    g_mod_api = api;
    g_initialized = true;

    char id_esc[128], ver_esc[64], lic_esc[64], commit_esc[96], dsp_esc[96];
    json_escape(info.id ? info.id : "", id_esc, sizeof(id_esc));
    json_escape(info.version ? info.version : "", ver_esc, sizeof(ver_esc));
    json_escape(info.license_spdx ? info.license_spdx : "", lic_esc, sizeof(lic_esc));
    json_escape(info.source_commit ? info.source_commit : "", commit_esc, sizeof(commit_esc));
    json_escape(info.dsp_interface_sha ? info.dsp_interface_sha : "", dsp_esc, sizeof(dsp_esc));

    char resp[2048];
    snprintf(resp, sizeof(resp),
             "{\"ok\":true,\"status\":0,\"id\":\"%s\",\"version\":\"%s\","
             "\"abiMajor\":%u,\"abiMinor\":%u,\"modalities\":%u,\"backends\":%u,\"flags\":%u,"
             "\"licenseSpdx\":\"%s\",\"sourceCommit\":\"%s\",\"dspInterfaceSha\":\"%s\","
             "\"minRamBytes\":%" PRIu64 ",\"estPeakRamBytes\":%" PRIu64 ","
             "\"estDeviceMemBytes\":%" PRIu64 ",\"requiresExclusiveHtp\":%s,"
             "\"minHexagonArch\":%u}",
             id_esc, ver_esc,
             LODNARB_ABI_MAJOR_OF(info.abi_version),
             LODNARB_ABI_MINOR_OF(info.abi_version),
             info.modalities, info.backends, info.flags,
             lic_esc, commit_esc, dsp_esc,
             info.resources.min_ram_bytes,
             info.resources.est_peak_ram_bytes,
             info.resources.est_device_mem_bytes,
             info.resources.requires_exclusive_htp ? "true" : "false",
             info.resources.min_hexagon_arch);
    pthread_mutex_unlock(&g_mod_mu);
    send_json(LMIP_MSG_LOADED, resp);

cleanup:
    free(module_dir);
    free(entry_lib);
    free(config_json);
    free(dsp_dir);
    free_string_array(load_order, load_count);
}

struct job_args {
    uint64_t job_id;
    char *request_json;
    char *model_dir;
};

static int32_t job_progress_cb(void *cb_ctx, const lodnarb_progress_event_v2 *ev) {
    (void)cb_ctx;
    if (atomic_load_explicit(&g_cancel_flag, memory_order_relaxed) != 0) {
        return 1;
    }
    if (!ev) return 0;
    char stage_esc[128], msg_esc[256];
    json_escape(ev->stage_utf8 ? ev->stage_utf8 : "", stage_esc, sizeof(stage_esc));
    json_escape(ev->message_utf8 ? ev->message_utf8 : "", msg_esc, sizeof(msg_esc));
    char buf[768];
    snprintf(buf, sizeof(buf),
             "{\"jobId\":%" PRIu64 ",\"stageCode\":%u,\"step\":%u,\"totalSteps\":%u,"
             "\"fraction\":%.6f,\"elapsedUs\":%" PRIu64 ",\"stage\":\"%s\",\"message\":\"%s\"}",
             ev->job_id, ev->stage_code, ev->step, ev->total_steps,
             (double)ev->fraction, ev->elapsed_us, stage_esc, msg_esc);
    send_json(LMIP_MSG_PROGRESS, buf);
    return atomic_load_explicit(&g_cancel_flag, memory_order_relaxed) != 0 ? 1 : 0;
}

static void *run_job_thread(void *arg) {
    struct job_args *ja = (struct job_args *)arg;
    const lodnarb_module_api_v2 *api = NULL;

    pthread_mutex_lock(&g_mod_mu);
    if (g_initialized && g_mod_api) api = g_mod_api;
    pthread_mutex_unlock(&g_mod_mu);

    lodnarb_job_v2 job;
    memset(&job, 0, sizeof(job));
    job.struct_size = sizeof(job);
    job.job_id = ja->job_id;
    job.request_json = ja->request_json;
    job.model_dir = ja->model_dir;
    job.output_fd = -1;
    job.allocator = &g_allocator;
    job.progress_cb = job_progress_cb;
    job.progress_ctx = NULL;

    lodnarb_job_result_v2 res;
    memset(&res, 0, sizeof(res));
    res.struct_size = sizeof(res);
    res.output.struct_size = sizeof(res.output);

    int32_t rc = api ? api->execute(&job, &res) : LODNARB_V2_ERR_NOT_INIT;
    if (res.status == 0 && rc != 0) res.status = rc;

    uint64_t blob_bytes = 0;
    const uint8_t *blob_ptr = NULL;
    if (rc == LODNARB_V2_OK && res.output.kind == LODNARB_BLOB_MEMORY &&
        res.output.data != NULL && res.output.length > 0 && res.output.length <= LMIP_MAX_FRAME_BYTES) {
        /* M3: Verify offset + length stay strictly within the allocator's recorded size. */
        size_t alloc_size = 0;
        if (!alloc_lookup_size(res.output.data, &alloc_size) ||
            res.output.offset > (uint64_t)alloc_size ||
            res.output.length > (uint64_t)alloc_size - res.output.offset) {
            res.status = LODNARB_V2_ERR_INVALID_ARG;
            snprintf(res.error_utf8, sizeof(res.error_utf8), "Output blob range exceeds allocation");
            blob_ptr = NULL;
            blob_bytes = 0;
        } else {
            blob_ptr = (const uint8_t *)res.output.data + res.output.offset;
            blob_bytes = res.output.length;
        }
    }

    char mime_esc[128], meta_esc[1024], err_esc[1024];
    json_escape(res.output.mime_type, mime_esc, sizeof(mime_esc));
    json_escape(res.output.meta_json, meta_esc, sizeof(meta_esc));
    json_escape(res.error_utf8, err_esc, sizeof(err_esc));

    char hdr_json[3072];
    snprintf(hdr_json, sizeof(hdr_json),
             "{\"jobId\":%" PRIu64 ",\"status\":%d,\"durationUs\":%" PRIu64 ","
             "\"peakRamBytes\":%" PRIu64 ",\"peakDeviceBytes\":%" PRIu64 ","
             "\"mimeType\":\"%s\",\"metaJson\":\"%s\",\"blobBytes\":%" PRIu64 ",\"error\":\"%s\"}",
             ja->job_id, (int)res.status, res.duration_us,
             res.peak_ram_bytes, res.peak_device_bytes,
             mime_esc, meta_esc, blob_bytes, err_esc);
    send_json(LMIP_MSG_RESULT_HEADER, hdr_json);

    if (blob_ptr && blob_bytes > 0) {
        uint64_t off = 0;
        while (off < blob_bytes) {
            uint64_t rem = blob_bytes - off;
            uint32_t chunk = (rem > LMIP_BLOB_CHUNK_BYTES) ? LMIP_BLOB_CHUNK_BYTES : (uint32_t)rem;
            if (send_frame(LMIP_MSG_RESULT_BLOB, 0, blob_ptr + off, chunk) != 0) break;
            off += chunk;
        }
    }

    if (res.output.kind == LODNARB_BLOB_MEMORY && res.output.data) {
        g_allocator.free(g_allocator.ctx, res.output.data);
    }

    free(ja->request_json);
    free(ja->model_dir);
    free(ja);
    atomic_store_explicit(&g_active_job_id, 0, memory_order_release);
    atomic_store_explicit(&g_job_running, 0, memory_order_release);
    return NULL;
}

static void handle_generate(const char *payload) {
    if (atomic_load_explicit(&g_job_running, memory_order_acquire) != 0) {
        send_error(LODNARB_V2_ERR_BUSY, "Another job is already running");
        return;
    }
    if (!g_initialized || !g_mod_api) {
        send_error(LODNARB_V2_ERR_NOT_INIT, "No module loaded");
        return;
    }
    uint64_t job_id = 0;
    char *request_json = NULL;
    char *model_dir = NULL;
    if (!json_get_u64(payload, "jobId", &job_id) ||
        !json_get_string_alloc(payload, "requestJson", &request_json)) {
        free(request_json);
        send_error(LODNARB_V2_ERR_INVALID_ARG, "GENERATE missing jobId or requestJson");
        return;
    }
    json_get_string_alloc(payload, "modelDir", &model_dir);

    struct job_args *ja = (struct job_args *)calloc(1, sizeof(*ja));
    if (!ja) {
        free(request_json);
        free(model_dir);
        send_error(LODNARB_V2_ERR_OOM, "Out of memory");
        return;
    }
    ja->job_id = job_id;
    ja->request_json = request_json;
    ja->model_dir = model_dir;

    atomic_store_explicit(&g_cancel_flag, atomic_exchange_explicit(&g_cancel_latched, 0, memory_order_acq_rel), memory_order_relaxed);
    atomic_store_explicit(&g_active_job_id, job_id, memory_order_release);
    atomic_store_explicit(&g_job_running, 1, memory_order_release);

    if (pthread_create(&g_job_thread, NULL, run_job_thread, ja) != 0) {
        atomic_store_explicit(&g_active_job_id, 0, memory_order_release);
        atomic_store_explicit(&g_job_running, 0, memory_order_release);
        free(ja->request_json);
        free(ja->model_dir);
        free(ja);
        send_error(LODNARB_V2_ERR_INTERNAL, "Failed to start job thread");
    }
}

static void wait_active_job(void) {
    if (atomic_load_explicit(&g_active_job_id, memory_order_acquire) != 0 ||
        atomic_load_explicit(&g_job_running, memory_order_acquire) != 0) {
        pthread_join(g_job_thread, NULL);
    } else if (g_job_thread) {
        pthread_join(g_job_thread, NULL);
    }
    g_job_thread = 0;
}

static void handle_cancel(const char *payload) {
    uint64_t job_id = 0;
    json_get_u64(payload, "jobId", &job_id);
    uint64_t active = atomic_load_explicit(&g_active_job_id, memory_order_acquire);
    if (atomic_load_explicit(&g_job_running, memory_order_acquire) == 0 && (job_id == 0 || active == 0)) {
        atomic_store_explicit(&g_cancel_latched, 1, memory_order_release);
        return;
    }
    if (job_id == 0 || job_id == active) {
        atomic_store_explicit(&g_cancel_flag, 1, memory_order_relaxed);
        pthread_mutex_lock(&g_mod_mu);
        if (g_mod_api && g_mod_api->cancel) {
            g_mod_api->cancel(active);
        }
        pthread_mutex_unlock(&g_mod_mu);
    }
}

static void handle_memory_info(void) {
    uint64_t used = 0;
    pthread_mutex_lock(&g_mod_mu);
    if (g_mod_api && g_mod_api->memory_used_bytes) {
        used = g_mod_api->memory_used_bytes();
    }
    pthread_mutex_unlock(&g_mod_mu);
    uint64_t rss = read_rss_bytes();
    uint64_t avail = read_meminfo_bytes("MemAvailable");
    char buf[256];
    snprintf(buf, sizeof(buf),
             "{\"usedBytes\":%" PRIu64 ",\"rssBytes\":%" PRIu64 ",\"availableBytes\":%" PRIu64 "}",
             used, rss, avail);
    send_json(LMIP_MSG_MEMORY_INFO_RESP, buf);
}

static void handle_unload(void) {
    if (atomic_load_explicit(&g_job_running, memory_order_acquire) != 0) {
        atomic_store_explicit(&g_cancel_flag, 1, memory_order_relaxed);
        pthread_mutex_lock(&g_mod_mu);
        if (g_mod_api && g_mod_api->cancel) {
            g_mod_api->cancel(atomic_load_explicit(&g_active_job_id, memory_order_relaxed));
        }
        pthread_mutex_unlock(&g_mod_mu);
    }
    wait_active_job();
    pthread_mutex_lock(&g_mod_mu);
    unload_module_locked();
    pthread_mutex_unlock(&g_mod_mu);
    send_json(LMIP_MSG_UNLOADED, "{\"ok\":true}");
}

/* ---- Parent PID watchdog ---- */

static pid_t g_parent_pid = 0;

static void *parent_watchdog(void *arg) {
    (void)arg;
    while (!atomic_load_explicit(&g_shutdown, memory_order_relaxed)) {
        if (g_parent_pid > 1 && kill(g_parent_pid, 0) != 0 && errno == ESRCH) {
            _exit(2);
        }
        struct timespec ts = { .tv_sec = 0, .tv_nsec = 250000000L };
        nanosleep(&ts, NULL);
    }
    return NULL;
}

int main(int argc, char **argv) {
    signal(SIGPIPE, SIG_IGN);

    /* R5: Duplicate real stdout for the LMIP binary protocol BEFORE loading any
     * module, then redirect fd 1 to stderr so stray printf() calls inside a
     * module or ggml can never corrupt the framed IPC stream. */
    int proto_out = dup(STDOUT_FILENO);
    if (proto_out >= 0) {
        g_out_fd = proto_out;
        (void)dup2(STDERR_FILENO, STDOUT_FILENO);
    }

    for (int i = 1; i < argc; i++) {
        if (strcmp(argv[i], "--parent-pid") == 0 && i + 1 < argc) {
            g_parent_pid = (pid_t)strtol(argv[++i], NULL, 10);
        }
    }
    if (g_parent_pid <= 0) {
        const char *env_ppid = getenv("LODNARB_PARENT_PID");
        if (env_ppid && env_ppid[0]) {
            g_parent_pid = (pid_t)strtol(env_ppid, NULL, 10);
        }
    }

    if (g_parent_pid > 1) {
        pthread_t wd;
        if (pthread_create(&wd, NULL, parent_watchdog, NULL) == 0) {
            pthread_detach(wd);
        }
    }

    for (;;) {
        uint8_t hdr[LMIP_HEADER_BYTES];
        int r = read_all(g_in_fd, hdr, sizeof(hdr));
        /* V3: Unexpected EOF or broken pipe means the host is gone — never
         * disable the watchdog or wait for a hung job; exit immediately. */
        if (r != 0) _exit(3);
        if (hdr[0] != 'L' || hdr[1] != 'M' || hdr[2] != 'I' || hdr[3] != 'P') {
            send_error(LODNARB_V2_ERR_INVALID_ARG, "Invalid LMIP magic");
            _exit(3);
        }
        uint16_t type = read_u16_le(hdr + 4);
        uint32_t len = read_u32_le(hdr + 8);
        if (len > LMIP_MAX_CONTROL_BYTES) {
            send_error(LODNARB_V2_ERR_LIMIT, "Control frame exceeds limit");
            _exit(3);
        }
        char *payload = (char *)malloc((size_t)len + 1u);
        if (!payload) {
            send_error(LODNARB_V2_ERR_OOM, "Out of memory");
            _exit(3);
        }
        if (len > 0) {
            r = read_all(g_in_fd, payload, len);
            if (r != 0) { free(payload); _exit(3); }
        }
        payload[len] = '\0';

        switch (type) {
            case LMIP_MSG_LOAD:
                handle_load(payload);
                break;
            case LMIP_MSG_GENERATE:
                handle_generate(payload);
                break;
            case LMIP_MSG_CANCEL:
                handle_cancel(payload);
                break;
            case LMIP_MSG_MEMORY_INFO:
                handle_memory_info();
                break;
            case LMIP_MSG_UNLOAD:
                handle_unload();
                break;
            case LMIP_MSG_SHUTDOWN:
                free(payload);
                goto shutdown;
            default:
                send_error(LODNARB_V2_ERR_UNSUPPORTED, "Unknown LMIP message type");
                break;
        }
        free(payload);
    }

shutdown:
    atomic_store_explicit(&g_shutdown, 1, memory_order_relaxed);
    if (atomic_load_explicit(&g_job_running, memory_order_acquire) != 0) {
        atomic_store_explicit(&g_cancel_flag, 1, memory_order_relaxed);
        pthread_mutex_lock(&g_mod_mu);
        if (g_mod_api && g_mod_api->cancel) {
            g_mod_api->cancel(atomic_load_explicit(&g_active_job_id, memory_order_relaxed));
        }
        pthread_mutex_unlock(&g_mod_mu);
    }
    wait_active_job();
    pthread_mutex_lock(&g_mod_mu);
    if (g_mod_api && g_initialized && g_mod_api->shutdown) {
        g_mod_api->shutdown();
    }
    g_initialized = false;
    g_mod_api = NULL;
    pthread_mutex_unlock(&g_mod_mu);
    /* X2: Flush stdio and terminate with _exit(0) WITHOUT dlclose() so
     * atexit()/__cxa_finalize handlers registered by the module cannot crash
     * an orderly shutdown (the kernel reclaims all mappings and FDs on exit). */
    fflush(NULL);
    _exit(0);
}
