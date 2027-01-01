/* SPDX-License-Identifier: MIT
 * Mapping pinned to Helldez/llama.cpp@2cde9986 (Bestagon v0.2.0-rc.1) htp-ops.h.
 * Update ONLY here (and bump LODNARB_BESTAGON_ADAPTER_VERSION if breaking) when
 * Bestagon upgrades; public module ABI v2.1 stays completely unchanged. */
#include "lodnarb_bestagon_adapter.h"

#include <stdio.h>
#include <string.h>

void lodnarb_bestagon_fill_adapter_info(
    lodnarb_htp_adapter_info_v2 *out,
    uint64_t vtcm_bytes,
    uint64_t host_budget_bytes) {
    if (!out) return;
    memset(out, 0, sizeof(*out));
    out->struct_size = sizeof(*out);
    out->adapter_version = LODNARB_BESTAGON_ADAPTER_VERSION;
    out->max_bufs = 64u;
    out->max_tensors = 65534u;
    out->max_ops = 4096u;
    out->max_buffer_bytes = LODNARB_BESTAGON_MAX_MMAP_BYTES;
    out->max_total_bytes = host_budget_bytes;
    out->vtcm_bytes = vtcm_bytes;
    out->supported_op_mask =
        LODNARB_OP_BIT(LODNARB_OP_ADD) |
        LODNARB_OP_BIT(LODNARB_OP_SUB) |
        LODNARB_OP_BIT(LODNARB_OP_MUL) |
        LODNARB_OP_BIT(LODNARB_OP_DIV) |
        LODNARB_OP_BIT(LODNARB_OP_MATMUL) |
        LODNARB_OP_BIT(LODNARB_OP_RMS_NORM) |
        LODNARB_OP_BIT(LODNARB_OP_SILU) |
        LODNARB_OP_BIT(LODNARB_OP_GELU) |
        LODNARB_OP_BIT(LODNARB_OP_SOFTMAX) |
        LODNARB_OP_BIT(LODNARB_OP_ROPE) |
        LODNARB_OP_BIT(LODNARB_OP_FLASH_ATTN) |
        LODNARB_OP_BIT(LODNARB_OP_CONV2D) |
        LODNARB_OP_BIT(LODNARB_OP_UPSCALE);
    /* GROUP_NORM and MODULATE intentionally absent until Bestagon Phase 4 port lands */
    out->supported_dtype_mask =
        (1u << LODNARB_DTYPE_F32) |
        (1u << LODNARB_DTYPE_F16) |
        (1u << LODNARB_DTYPE_BF16) |
        (1u << LODNARB_DTYPE_I32) |
        (1u << LODNARB_DTYPE_Q8_0) |
        (1u << LODNARB_DTYPE_Q4_0) |
        (1u << LODNARB_DTYPE_Q4_K);
    snprintf(out->adapter_id, sizeof(out->adapter_id), "%s", LODNARB_BESTAGON_ADAPTER_ID);
}

int32_t lodnarb_bestagon_map_dtype(uint32_t dt) {
    /* Exact Bestagon HTP_TYPE_* values from Helldez/llama.cpp@2cde9986 htp-ops.h */
    switch (dt) {
        case LODNARB_DTYPE_F32:  return 0;  /* HTP_TYPE_F32 */
        case LODNARB_DTYPE_F16:  return 1;  /* HTP_TYPE_F16 */
        case LODNARB_DTYPE_Q4_0: return 2;  /* HTP_TYPE_Q4_0 */
        case LODNARB_DTYPE_Q8_0: return 8;  /* HTP_TYPE_Q8_0 */
        case LODNARB_DTYPE_Q4_K: return 12; /* HTP_TYPE_Q4_K */
        case LODNARB_DTYPE_I32:  return 26; /* HTP_TYPE_I32 */
        case LODNARB_DTYPE_BF16: return 30; /* HTP_TYPE_BF16 */
        default: return -1;
    }
}

int32_t lodnarb_bestagon_map_opcode(uint32_t op) {
    /* Exact Bestagon HTP_OP_* values from Helldez/llama.cpp@2cde9986 htp-ops.h */
    switch (op) {
        case LODNARB_OP_MUL:        return 0;  /* HTP_OP_MUL */
        case LODNARB_OP_ADD:        return 1;  /* HTP_OP_ADD */
        case LODNARB_OP_SUB:        return 2;  /* HTP_OP_SUB */
        case LODNARB_OP_DIV:        return 3;  /* HTP_OP_DIV */
        case LODNARB_OP_MATMUL:     return 4;  /* HTP_OP_MUL_MAT */
        case LODNARB_OP_RMS_NORM:   return 9;  /* HTP_OP_RMS_NORM */
        case LODNARB_OP_SILU:       return 13; /* HTP_OP_UNARY_SILU */
        case LODNARB_OP_GELU:       return 14; /* HTP_OP_UNARY_GELU */
        case LODNARB_OP_SOFTMAX:    return 28; /* HTP_OP_SOFTMAX */
        case LODNARB_OP_ROPE:       return 30; /* HTP_OP_ROPE */
        case LODNARB_OP_FLASH_ATTN: return 31; /* HTP_OP_FLASH_ATTN_EXT */
        case LODNARB_OP_CONV2D:     return 58; /* HTP_OP_CONV_2D */
        case LODNARB_OP_UPSCALE:    return 78; /* HTP_OP_UPSCALE */
        default: return -1;
    }
}
