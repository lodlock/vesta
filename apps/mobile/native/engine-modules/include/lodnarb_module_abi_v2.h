/* SPDX-License-Identifier: MIT
 * LODNARB Native Engine Module ABI v2.1 (modality-neutral, public C99 contract).
 *
 * Key v2.1 update (wire-protocol decoupling):
 *   Modules MUST NOT depend on Bestagon's internal `htp_opbatch_req` or raw
 *   `htp-ops.h` opcode integers as a permanent public ABI. Instead, modules
 *   negotiate a host-provided `lodnarb_htp_adapter_info_v2` and submit typed,
 *   protocol-neutral `lodnarb_htp_graph_v2` workloads. The host validates every
 *   buffer, tensor, stride, opcode, arity, shape, and resource limit BEFORE
 *   translating the graph internally into the pinned Bestagon backend protocol.
 *
 * Design rules:
 *   1. ZERO raw ggml/llama.cpp/sd.cpp/Bestagon internal structures cross this boundary.
 *   2. ABI v1 was an early experiment and is not
 *      part of this repository.
 *   3. Every extensible struct carries `struct_size` as its first field.
 *   4. Thread-safety: query_info pure/thread-safe; init/shutdown serialized;
 *      execute serialized per instance unless CONCURRENT flag set; cancel lock-free;
 *      memory_used_bytes relaxed atomic; progress_cb synchronized by host.
 *   5. String lifetimes: info strings valid until shutdown() returns (host copies
 *      before dlclose()); job/progress strings valid only during that call.
 *   6. Memory ownership: caller owns inputs; outputs use LODNARB_BLOB_FD (host
 *      closes) or LODNARB_BLOB_MEMORY (allocated via job->allocator, host frees).
 *   7. Security note: modules are TRUSTED EXECUTABLE CODE running in a dedicated
 *      worker process for fault/lifecycle/accelerator isolation — NOT a sandbox.
 */

#ifndef LODNARB_MODULE_ABI_V2_H
#define LODNARB_MODULE_ABI_V2_H

#include <stddef.h>
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LODNARB_ABI_V2_MAJOR 2u
#define LODNARB_ABI_V2_MINOR 1u
#define LODNARB_ABI_V2_PACK(maj, min) ((((uint32_t)(maj)) << 16) | ((uint32_t)(min) & 0xFFFFu))
#define LODNARB_ABI_V2_VERSION LODNARB_ABI_V2_PACK(LODNARB_ABI_V2_MAJOR, LODNARB_ABI_V2_MINOR)
#define LODNARB_ABI_MAJOR_OF(v) (((uint32_t)(v)) >> 16)
#define LODNARB_ABI_MINOR_OF(v) (((uint32_t)(v)) & 0xFFFFu)

#define LODNARB_MODULE_ENTRY_V2 "lodnarb_module_get_api_v2"

#define LODNARB_HTP_MAX_DIMS   4u
#define LODNARB_HTP_MAX_SRCS   8u
#define LODNARB_HTP_MAX_DSTS   2u
#define LODNARB_HTP_MAX_PARAMS 16u

/* Status codes */
enum lodnarb_v2_status {
    LODNARB_V2_OK                = 0,
    LODNARB_V2_ERR_ABI_MISMATCH  = 1,
    LODNARB_V2_ERR_INVALID_ARG   = 2,
    LODNARB_V2_ERR_UNSUPPORTED   = 3,
    LODNARB_V2_ERR_NOT_INIT      = 4,
    LODNARB_V2_ERR_BUSY          = 5,
    LODNARB_V2_ERR_CANCELLED     = 6,
    LODNARB_V2_ERR_OOM           = 7,
    LODNARB_V2_ERR_DEVICE_LOST   = 8,
    LODNARB_V2_ERR_IO            = 9,
    LODNARB_V2_ERR_BACKEND       = 10,
    LODNARB_V2_ERR_INTERNAL      = 11,
    LODNARB_V2_ERR_BOUNDS        = 12,
    LODNARB_V2_ERR_SHAPE         = 13,
    LODNARB_V2_ERR_LIMIT         = 14,
};

/* Modalities bitmask */
enum lodnarb_v2_modality {
    LODNARB_MOD_TEXT      = 1u << 0,
    LODNARB_MOD_IMAGE     = 1u << 1,
    LODNARB_MOD_AUDIO     = 1u << 2,
    LODNARB_MOD_VIDEO     = 1u << 3,
    LODNARB_MOD_EMBEDDING = 1u << 4,
    LODNARB_MOD_CUSTOM    = 1u << 31,
};

/* Compute backends bitmask */
enum lodnarb_v2_backend {
    LODNARB_BE_CPU          = 1u << 0,
    LODNARB_BE_VULKAN       = 1u << 1,
    LODNARB_BE_OPENCL       = 1u << 2,
    LODNARB_BE_BESTAGON_HTP = 1u << 3,
};

/* Feature flags bitmask */
enum lodnarb_v2_flags {
    LODNARB_FLAG_STREAM_PROGRESS   = 1u << 0,
    LODNARB_FLAG_CANCEL            = 1u << 1,
    LODNARB_FLAG_FD_OUTPUT         = 1u << 2,
    LODNARB_FLAG_MEMINFO           = 1u << 3,
    LODNARB_FLAG_EXCLUSIVE_HTP     = 1u << 4,
    LODNARB_FLAG_CONCURRENT_EXEC   = 1u << 5,
};

enum lodnarb_v2_log_level {
    LODNARB_LOG_DEBUG = 0,
    LODNARB_LOG_INFO  = 1,
    LODNARB_LOG_WARN  = 2,
    LODNARB_LOG_ERROR = 3,
};

enum lodnarb_v2_blob_kind {
    LODNARB_BLOB_NONE   = 0,
    LODNARB_BLOB_MEMORY = 1,
    LODNARB_BLOB_FD     = 2,
};

/* Stable, backend-independent tensor data types (NOT tied to ggml_type numbers) */
enum lodnarb_dtype_v2 {
    LODNARB_DTYPE_INVALID = 0,
    LODNARB_DTYPE_F32     = 1,
    LODNARB_DTYPE_F16     = 2,
    LODNARB_DTYPE_BF16    = 3,
    LODNARB_DTYPE_I32     = 4,
    LODNARB_DTYPE_Q8_0    = 5,
    LODNARB_DTYPE_Q4_0    = 6,
    LODNARB_DTYPE_Q4_K    = 7,
    LODNARB_DTYPE_Q8_K    = 8,
};

/* Stable, backend-independent HTP opcodes (adapter translates to Bestagon internally) */
enum lodnarb_htp_opcode_v2 {
    LODNARB_OP_INVALID    = 0,
    LODNARB_OP_ADD        = 1,
    LODNARB_OP_SUB        = 2,
    LODNARB_OP_MUL        = 3,
    LODNARB_OP_DIV        = 4,
    LODNARB_OP_MATMUL     = 5,
    LODNARB_OP_RMS_NORM   = 6,
    LODNARB_OP_SILU       = 7,
    LODNARB_OP_GELU       = 8,
    LODNARB_OP_SOFTMAX    = 9,
    LODNARB_OP_ROPE       = 10,
    LODNARB_OP_FLASH_ATTN = 11,
    LODNARB_OP_CONV2D     = 12,
    LODNARB_OP_GROUP_NORM = 13,
    LODNARB_OP_MODULATE   = 14,
    LODNARB_OP_UPSCALE    = 15,
};

/* Bit helper for adapter supported_op_mask */
#define LODNARB_OP_BIT(op) (1ULL << (uint32_t)(op))

typedef struct lodnarb_allocator_v2 {
    uint32_t struct_size;
    uint32_t reserved;
    void *ctx;
    void *(*alloc)(void *ctx, size_t size, size_t alignment);
    void *(*realloc)(void *ctx, void *ptr, size_t new_size, size_t alignment);
    void  (*free)(void *ctx, void *ptr);
} lodnarb_allocator_v2;

typedef struct lodnarb_resource_req_v2 {
    uint32_t struct_size;
    uint32_t min_hexagon_arch;
    uint64_t min_ram_bytes;
    uint64_t est_peak_ram_bytes;
    uint64_t est_device_mem_bytes;
    uint32_t requires_exclusive_htp;
    uint32_t min_page_alignment;
} lodnarb_resource_req_v2;

typedef struct lodnarb_module_info_v2 {
    uint32_t struct_size;
    uint32_t abi_version;
    uint32_t modalities;
    uint32_t backends;
    uint32_t flags;
    uint32_t reserved;
    const char *id;
    const char *version;
    const char *license_spdx;
    const char *source_commit;
    const char *dsp_interface_sha;
    lodnarb_resource_req_v2 resources;
} lodnarb_module_info_v2;

typedef struct lodnarb_htp_hwinfo_v2 {
    uint32_t struct_size;
    uint32_t arch;
    uint32_t n_threads;
    uint32_t n_hvx;
    uint32_t n_hmx;
    uint32_t reserved;
    uint64_t vtcm_bytes;
} lodnarb_htp_hwinfo_v2;

/* Adapter capabilities negotiated before submitting any HTP graph */
typedef struct lodnarb_htp_adapter_info_v2 {
    uint32_t struct_size;
    uint32_t adapter_version;      /* e.g. 1 */
    uint32_t max_bufs;
    uint32_t max_tensors;
    uint32_t max_ops;
    uint32_t reserved;
    uint64_t max_buffer_bytes;     /* e.g. 2 GiB HAP_mmap limit */
    uint64_t max_total_bytes;      /* host memory budget */
    uint64_t vtcm_bytes;
    uint64_t supported_op_mask;    /* bitmask of LODNARB_OP_BIT(op) */
    uint32_t supported_dtype_mask; /* bitmask of (1u << lodnarb_dtype_v2) */
    uint32_t reserved2;
    char     adapter_id[64];       /* e.g. "bestagon-ggml-v1" */
} lodnarb_htp_adapter_info_v2;

/* Protocol-neutral buffer, tensor, op, and graph descriptors */
typedef struct lodnarb_htp_buf_v2 {
    uint32_t struct_size;
    uint32_t flags;                /* 0 = read/write, 1 = read-only weights */
    int32_t  fd;                   /* shared DMA-buf/mem FD owned by caller */
    uint32_t reserved;
    void    *host_ptr;             /* optional host mapping (NULL if fd-only) */
    uint64_t size;                 /* total buffer size in bytes */
} lodnarb_htp_buf_v2;

typedef struct lodnarb_htp_tensor_v2 {
    uint32_t struct_size;
    uint32_t dtype;                /* lodnarb_dtype_v2 */
    uint32_t buf_index;            /* index into graph.bufs[] */
    uint32_t flags;
    uint64_t offset;               /* byte offset within buf */
    uint64_t size;                 /* byte size of tensor payload */
    uint32_t ne[LODNARB_HTP_MAX_DIMS];
    uint64_t nb[LODNARB_HTP_MAX_DIMS];
} lodnarb_htp_tensor_v2;

typedef struct lodnarb_htp_op_v2 {
    uint32_t struct_size;
    uint32_t opcode;               /* enum lodnarb_htp_opcode_v2 */
    uint32_t n_srcs;
    uint32_t n_dsts;
    uint32_t src[LODNARB_HTP_MAX_SRCS];
    uint32_t dst[LODNARB_HTP_MAX_DSTS];
    int32_t  params[LODNARB_HTP_MAX_PARAMS];
} lodnarb_htp_op_v2;

typedef struct lodnarb_htp_graph_v2 {
    uint32_t struct_size;
    uint32_t adapter_version;
    uint32_t n_bufs;
    uint32_t n_tensors;
    uint32_t n_ops;
    uint32_t reserved;
    const lodnarb_htp_buf_v2    *bufs;
    const lodnarb_htp_tensor_v2 *tensors;
    const lodnarb_htp_op_v2     *ops;
} lodnarb_htp_graph_v2;

typedef struct lodnarb_htp_graph_stats_v2 {
    uint32_t struct_size;
    int32_t  backend_status;
    uint64_t dsp_cycles;
    uint32_t dsp_usecs;
    uint32_t reserved;
} lodnarb_htp_graph_stats_v2;

typedef uint64_t lodnarb_htp_session_t;

typedef struct lodnarb_host_api_v2 {
    uint32_t struct_size;
    uint32_t abi_version;
    void *host_ctx;

    void     (*log)(void *host_ctx, int32_t level, const char *utf8_msg);
    uint64_t (*mem_available_bytes)(void *host_ctx);
    uint64_t (*mem_budget_bytes)(void *host_ctx);

    /* Shared Bestagon host services behind a versioned adapter boundary.
     * Bestagon's internal wire format never leaks into the public module ABI. */
    int32_t (*htp_open_session)(void *host_ctx, const char *expected_interface_sha256,
                                lodnarb_htp_session_t *out_session);
    int32_t (*htp_get_hwinfo)(void *host_ctx, lodnarb_htp_session_t session,
                              lodnarb_htp_hwinfo_v2 *out_info);
    int32_t (*htp_get_adapter_info)(void *host_ctx, lodnarb_htp_session_t session,
                                    lodnarb_htp_adapter_info_v2 *out_adapter);
    int32_t (*htp_submit_graph)(void *host_ctx, lodnarb_htp_session_t session,
                                const lodnarb_htp_graph_v2 *graph,
                                lodnarb_htp_graph_stats_v2 *out_stats);
    int32_t (*htp_close_session)(void *host_ctx, lodnarb_htp_session_t session);
} lodnarb_host_api_v2;

typedef struct lodnarb_progress_event_v2 {
    uint32_t struct_size;
    uint32_t stage_code;
    uint64_t job_id;
    uint32_t step;
    uint32_t total_steps;
    float    fraction;
    uint32_t reserved;
    uint64_t elapsed_us;
    const char *stage_utf8;
    const char *message_utf8;
} lodnarb_progress_event_v2;

typedef int32_t (*lodnarb_progress_cb_v2)(void *cb_ctx, const lodnarb_progress_event_v2 *event);

typedef struct lodnarb_output_blob_v2 {
    uint32_t struct_size;
    uint32_t kind;
    int32_t  fd;
    uint32_t reserved;
    void    *data;
    uint64_t offset;
    uint64_t length;
    char     mime_type[64];
    char     meta_json[512];
} lodnarb_output_blob_v2;

typedef struct lodnarb_job_v2 {
    uint32_t struct_size;
    uint32_t reserved;
    uint64_t job_id;
    const char *request_json;
    const char *model_dir;
    int32_t  output_fd;
    uint32_t reserved2;
    const lodnarb_allocator_v2 *allocator;
    lodnarb_progress_cb_v2 progress_cb;
    void *progress_ctx;
} lodnarb_job_v2;

typedef struct lodnarb_job_result_v2 {
    uint32_t struct_size;
    int32_t  status;
    uint64_t duration_us;
    uint64_t peak_ram_bytes;
    uint64_t peak_device_bytes;
    lodnarb_output_blob_v2 output;
    char     error_utf8[512];
} lodnarb_job_result_v2;

typedef struct lodnarb_module_api_v2 {
    uint32_t struct_size;
    uint32_t abi_version;
    int32_t  (*query_info)(lodnarb_module_info_v2 *out_info);
    int32_t  (*init)(const lodnarb_host_api_v2 *host, const char *config_json,
                     char *err_buf, size_t err_cap);
    int32_t  (*execute)(const lodnarb_job_v2 *job, lodnarb_job_result_v2 *out_result);
    int32_t  (*cancel)(uint64_t job_id);
    uint64_t (*memory_used_bytes)(void);
    void     (*shutdown)(void);
} lodnarb_module_api_v2;

typedef const lodnarb_module_api_v2 *(*lodnarb_module_get_api_v2_fn)(uint32_t requested_abi);

#ifdef __cplusplus
}
#endif

#endif /* LODNARB_MODULE_ABI_V2_H */
