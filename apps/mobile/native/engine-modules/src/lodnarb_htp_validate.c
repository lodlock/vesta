/* SPDX-License-Identifier: MIT */
#include "lodnarb_htp_validate.h"

#include <stdarg.h>
#include <stdio.h>

static int32_t fail(char *buf, size_t cap, int32_t code, const char *fmt, ...) {
    if (buf && cap > 0) {
        va_list ap;
        va_start(ap, fmt);
        vsnprintf(buf, cap, fmt, ap);
        va_end(ap);
    }
    return code;
}

/* Returns (block_bytes, block_elems) for supported dtypes; 0 if unsupported. */
static int dtype_geometry(uint32_t dtype, uint64_t *block_bytes, uint64_t *block_elems) {
    switch (dtype) {
        case LODNARB_DTYPE_F32:  *block_bytes = 4;  *block_elems = 1;  return 1;
        case LODNARB_DTYPE_F16:  *block_bytes = 2;  *block_elems = 1;  return 1;
        case LODNARB_DTYPE_BF16: *block_bytes = 2;  *block_elems = 1;  return 1;
        case LODNARB_DTYPE_I32:  *block_bytes = 4;  *block_elems = 1;  return 1;
        case LODNARB_DTYPE_Q8_0: *block_bytes = 34; *block_elems = 32; return 1;
        case LODNARB_DTYPE_Q4_0: *block_bytes = 18; *block_elems = 32; return 1;
        case LODNARB_DTYPE_Q4_K: *block_bytes = 144; *block_elems = 256; return 1;
        case LODNARB_DTYPE_Q8_K: *block_bytes = 292; *block_elems = 256; return 1;
        default: return 0;
    }
}

static int same_shape(const lodnarb_htp_tensor_v2 *a, const lodnarb_htp_tensor_v2 *b) {
    for (uint32_t d = 0; d < LODNARB_HTP_MAX_DIMS; d++) {
        if (a->ne[d] != b->ne[d]) return 0;
    }
    return 1;
}

int32_t lodnarb_validate_htp_graph(
    const lodnarb_htp_adapter_info_v2 *adapter,
    const lodnarb_htp_graph_v2 *graph,
    char *err_buf,
    size_t err_cap) {
    if (!adapter || adapter->struct_size < sizeof(*adapter) ||
        !graph || graph->struct_size < sizeof(*graph)) {
        return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG, "null or undersized descriptor");
    }
    if (graph->adapter_version != adapter->adapter_version) {
        return fail(err_buf, err_cap, LODNARB_V2_ERR_ABI_MISMATCH,
                    "adapter version mismatch graph=%u host=%u",
                    graph->adapter_version, adapter->adapter_version);
    }
    if (graph->n_bufs == 0 || graph->n_tensors == 0 || graph->n_ops == 0 ||
        !graph->bufs || !graph->tensors || !graph->ops) {
        return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG, "empty graph arrays");
    }
    if (graph->n_bufs > adapter->max_bufs ||
        graph->n_tensors > adapter->max_tensors ||
        graph->n_ops > adapter->max_ops) {
        return fail(err_buf, err_cap, LODNARB_V2_ERR_LIMIT,
                    "graph exceeds adapter limits (bufs=%u tensors=%u ops=%u)",
                    graph->n_bufs, graph->n_tensors, graph->n_ops);
    }

    /* 1. Validate buffers and total memory limit (overflow-safe) */
    uint64_t total_bytes = 0;
    for (uint32_t i = 0; i < graph->n_bufs; i++) {
        const lodnarb_htp_buf_v2 *b = &graph->bufs[i];
        if (b->struct_size < sizeof(*b) || b->size == 0 || b->fd < 0) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG, "invalid buffer[%u]", i);
        }
        if (b->size > adapter->max_buffer_bytes) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_LIMIT,
                        "buffer[%u] size %llu exceeds max_buffer_bytes %llu",
                        i, (unsigned long long)b->size, (unsigned long long)adapter->max_buffer_bytes);
        }
        if (total_bytes > UINT64_MAX - b->size) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_LIMIT, "total buffer size overflow");
        }
        total_bytes += b->size;
        if (total_bytes > adapter->max_total_bytes) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_LIMIT,
                        "total graph bytes %llu exceed host budget %llu",
                        (unsigned long long)total_bytes, (unsigned long long)adapter->max_total_bytes);
        }
    }

    /* 2. Validate tensors, dtypes, bounds, and strides */
    for (uint32_t i = 0; i < graph->n_tensors; i++) {
        const lodnarb_htp_tensor_v2 *t = &graph->tensors[i];
        if (t->struct_size < sizeof(*t)) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG, "undersized tensor[%u]", i);
        }
        if (t->buf_index >= graph->n_bufs) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                        "tensor[%u] buf_index %u >= %u", i, t->buf_index, graph->n_bufs);
        }
        uint64_t bb = 0, be = 0;
        if (!dtype_geometry(t->dtype, &bb, &be) ||
            ((adapter->supported_dtype_mask & (1u << t->dtype)) == 0)) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_UNSUPPORTED,
                        "tensor[%u] unsupported dtype %u", i, t->dtype);
        }
        for (uint32_t d = 0; d < LODNARB_HTP_MAX_DIMS; d++) {
            if (t->ne[d] == 0) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                            "tensor[%u] zero dim ne[%u]", i, d);
            }
        }
        if ((t->ne[0] % be) != 0) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                        "tensor[%u] ne[0]=%u not divisible by quant block %llu",
                        i, t->ne[0], (unsigned long long)be);
        }
        uint64_t row_bytes = ((uint64_t)t->ne[0] / be) * bb;
        if (t->nb[0] < bb) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                        "tensor[%u] nb[0]=%llu < block_bytes=%llu",
                        i, (unsigned long long)t->nb[0], (unsigned long long)bb);
        }
        if (t->ne[1] > 1 && t->nb[1] < row_bytes) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                        "tensor[%u] nb[1]=%llu < row_bytes=%llu",
                        i, (unsigned long long)t->nb[1], (unsigned long long)row_bytes);
        }
        if (t->size < row_bytes) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                        "tensor[%u] size=%llu < row_bytes=%llu",
                        i, (unsigned long long)t->size, (unsigned long long)row_bytes);
        }
        const lodnarb_htp_buf_v2 *b = &graph->bufs[t->buf_index];
        if (t->offset > b->size || t->size > b->size - t->offset) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                        "tensor[%u] [%llu +%llu] out of buffer[%u] size %llu",
                        i, (unsigned long long)t->offset, (unsigned long long)t->size,
                        t->buf_index, (unsigned long long)b->size);
        }
        /* Overflow-safe minimum span check across all 4 dimensions */
        uint64_t min_span = row_bytes;
        for (uint32_t d = 1; d < LODNARB_HTP_MAX_DIMS; d++) {
            if (t->ne[d] > 1) {
                uint64_t count_minus1 = (uint64_t)(t->ne[d] - 1);
                if (t->nb[d] > 0 && count_minus1 > (UINT64_MAX - min_span) / t->nb[d]) {
                    return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                                "tensor[%u] span overflow dim %u", i, d);
                }
                min_span += count_minus1 * t->nb[d];
            }
        }
        if (t->size < min_span) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                        "tensor[%u] size=%llu < min_span=%llu",
                        i, (unsigned long long)t->size, (unsigned long long)min_span);
        }
    }

    /* 3. Validate operations, supported op mask, indices, arity, and shapes */
    for (uint32_t i = 0; i < graph->n_ops; i++) {
        const lodnarb_htp_op_v2 *op = &graph->ops[i];
        if (op->struct_size < sizeof(*op)) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG, "undersized op[%u]", i);
        }
        if (op->opcode == LODNARB_OP_INVALID || op->opcode >= 64u ||
            ((adapter->supported_op_mask & LODNARB_OP_BIT(op->opcode)) == 0)) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_UNSUPPORTED,
                        "op[%u] unsupported opcode %u", i, op->opcode);
        }
        if (op->n_srcs > LODNARB_HTP_MAX_SRCS || op->n_dsts == 0 || op->n_dsts > LODNARB_HTP_MAX_DSTS) {
            return fail(err_buf, err_cap, LODNARB_V2_ERR_INVALID_ARG,
                        "op[%u] invalid arity srcs=%u dsts=%u", i, op->n_srcs, op->n_dsts);
        }
        for (uint32_t s = 0; s < op->n_srcs; s++) {
            if (op->src[s] >= graph->n_tensors) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                            "op[%u] src[%u]=%u >= %u", i, s, op->src[s], graph->n_tensors);
            }
        }
        for (uint32_t d = 0; d < op->n_dsts; d++) {
            if (op->dst[d] >= graph->n_tensors) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_BOUNDS,
                            "op[%u] dst[%u]=%u >= %u", i, d, op->dst[d], graph->n_tensors);
            }
        }

        const lodnarb_htp_tensor_v2 *dst0 = &graph->tensors[op->dst[0]];
        if (op->opcode == LODNARB_OP_ADD || op->opcode == LODNARB_OP_SUB ||
            op->opcode == LODNARB_OP_MUL || op->opcode == LODNARB_OP_DIV) {
            if (op->n_srcs < 2) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE, "op[%u] binary needs >=2 srcs", i);
            }
            const lodnarb_htp_tensor_v2 *s0 = &graph->tensors[op->src[0]];
            const lodnarb_htp_tensor_v2 *s1 = &graph->tensors[op->src[1]];
            if (!same_shape(s0, dst0) || !same_shape(s0, s1)) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                            "op[%u] binary shape mismatch", i);
            }
        } else if (op->opcode == LODNARB_OP_MATMUL) {
            if (op->n_srcs < 2) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE, "op[%u] matmul needs >=2 srcs", i);
            }
            const lodnarb_htp_tensor_v2 *s0 = &graph->tensors[op->src[0]]; /* [K, N] */
            const lodnarb_htp_tensor_v2 *s1 = &graph->tensors[op->src[1]]; /* [K, M] */
            if (s0->ne[0] != s1->ne[0] || dst0->ne[0] != s0->ne[1] || dst0->ne[1] != s1->ne[1]) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE,
                            "op[%u] matmul shape mismatch s0=[%u,%u] s1=[%u,%u] dst=[%u,%u]",
                            i, s0->ne[0], s0->ne[1], s1->ne[0], s1->ne[1], dst0->ne[0], dst0->ne[1]);
            }
        } else if (op->opcode == LODNARB_OP_RMS_NORM || op->opcode == LODNARB_OP_SILU ||
                   op->opcode == LODNARB_OP_GELU || op->opcode == LODNARB_OP_SOFTMAX) {
            if (op->n_srcs < 1) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE, "op[%u] unary needs >=1 src", i);
            }
            if (!same_shape(&graph->tensors[op->src[0]], dst0)) {
                return fail(err_buf, err_cap, LODNARB_V2_ERR_SHAPE, "op[%u] unary shape mismatch", i);
            }
        }
    }

    return LODNARB_V2_OK;
}
