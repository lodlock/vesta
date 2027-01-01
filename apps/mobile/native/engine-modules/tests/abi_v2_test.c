/* SPDX-License-Identifier: MIT
 * Strict C99 compile & contract test for LODNARB ABI v2.1 and HTP graph validator.
 * Zero ggml/Bestagon/FastRPC headers included. */
#include "lodnarb_htp_validate.h"
#include "lodnarb_module_abi_v2.h"

#include <assert.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static void *test_alloc(void *ctx, size_t size, size_t align) { (void)ctx; (void)align; return malloc(size); }
static void *test_realloc(void *ctx, void *ptr, size_t size, size_t align) { (void)ctx; (void)align; return realloc(ptr, size); }
static void test_free(void *ctx, void *ptr) { (void)ctx; free(ptr); }

static int32_t cancel_on_step2(void *ctx, const lodnarb_progress_event_v2 *ev) {
    int *calls = (int *)ctx;
    (*calls)++;
    return (ev->step >= 2) ? 1 : 0;
}

static lodnarb_htp_adapter_info_v2 make_adapter(void) {
    lodnarb_htp_adapter_info_v2 a;
    memset(&a, 0, sizeof(a));
    a.struct_size = sizeof(a);
    a.adapter_version = 1;
    a.max_bufs = 16;
    a.max_tensors = 64;
    a.max_ops = 32;
    a.max_buffer_bytes = 2ULL * 1024 * 1024 * 1024;
    a.max_total_bytes = 512ULL * 1024 * 1024;
    a.vtcm_bytes = 8ULL * 1024 * 1024;
    a.supported_op_mask = LODNARB_OP_BIT(LODNARB_OP_ADD) |
                          LODNARB_OP_BIT(LODNARB_OP_MUL) |
                          LODNARB_OP_BIT(LODNARB_OP_MATMUL) |
                          LODNARB_OP_BIT(LODNARB_OP_RMS_NORM) |
                          LODNARB_OP_BIT(LODNARB_OP_SILU);
    a.supported_dtype_mask = (1u << LODNARB_DTYPE_F32) |
                             (1u << LODNARB_DTYPE_F16) |
                             (1u << LODNARB_DTYPE_Q8_0) |
                             (1u << LODNARB_DTYPE_Q4_0);
    snprintf(a.adapter_id, sizeof(a.adapter_id), "bestagon-ggml-v1");
    return a;
}

static lodnarb_htp_tensor_v2 make_t2d(uint32_t dtype, uint32_t bi, uint64_t off,
                                      uint32_t ne0, uint32_t ne1, uint64_t bb, uint64_t be) {
    lodnarb_htp_tensor_v2 t;
    memset(&t, 0, sizeof(t));
    t.struct_size = sizeof(t);
    t.dtype = dtype;
    t.buf_index = bi;
    t.offset = off;
    uint64_t row = ((uint64_t)ne0 / be) * bb;
    t.ne[0] = ne0; t.ne[1] = ne1; t.ne[2] = 1; t.ne[3] = 1;
    t.nb[0] = bb;
    t.nb[1] = row;
    t.nb[2] = row * ne1;
    t.nb[3] = row * ne1;
    t.size = row * ne1;
    return t;
}

static void test_validator(void) {
    lodnarb_htp_adapter_info_v2 a = make_adapter();
    char err[256] = {0};

    /* Valid multi-op graph: Q8_0 weight [64, 32] x F32 act [64, 8] -> [32, 8] -> SILU */
    lodnarb_htp_buf_v2 bufs[1] = {{ sizeof(lodnarb_htp_buf_v2), 0, 3, 0, NULL, 65536 }};
    lodnarb_htp_tensor_v2 tens[3] = {
        make_t2d(LODNARB_DTYPE_Q8_0, 0, 0,    64, 32, 34, 32), /* 2*34*32 = 2176 */
        make_t2d(LODNARB_DTYPE_F32,  0, 4096, 64, 8,  4,  1),  /* 2048 */
        make_t2d(LODNARB_DTYPE_F32,  0, 8192, 32, 8,  4,  1),  /* 1024 */
    };
    lodnarb_htp_op_v2 ops[2];
    memset(ops, 0, sizeof(ops));
    ops[0].struct_size = sizeof(ops[0]);
    ops[0].opcode = LODNARB_OP_MATMUL;
    ops[0].n_srcs = 2; ops[0].n_dsts = 1;
    ops[0].src[0] = 0; ops[0].src[1] = 1; ops[0].dst[0] = 2;
    ops[1].struct_size = sizeof(ops[1]);
    ops[1].opcode = LODNARB_OP_SILU;
    ops[1].n_srcs = 1; ops[1].n_dsts = 1;
    ops[1].src[0] = 2; ops[1].dst[0] = 2;

    lodnarb_htp_graph_v2 g = { sizeof(g), 1, 1, 3, 2, 0, bufs, tens, ops };
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_OK);

    /* Reject adapter version mismatch */
    g.adapter_version = 99;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_ABI_MISMATCH);
    g.adapter_version = 1;

    /* Reject buffer > 2 GiB */
    bufs[0].size = (2ULL * 1024 * 1024 * 1024) + 1;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_LIMIT);
    bufs[0].size = 65536;

    /* Reject tensor OOB offset + size (including overflow) */
    tens[2].offset = UINT64_MAX - 16;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_BOUNDS);
    tens[2].offset = 65000;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_BOUNDS);
    tens[2].offset = 8192;

    /* Reject bad buf_index */
    tens[0].buf_index = 5;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_BOUNDS);
    tens[0].buf_index = 0;

    /* Reject quant block misalignment (Q8_0 needs ne[0] % 32 == 0) */
    tens[0].ne[0] = 33;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_SHAPE);
    tens[0].ne[0] = 64;

    /* Reject unsupported opcode (GROUP_NORM not in mask) */
    ops[1].opcode = LODNARB_OP_GROUP_NORM;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_UNSUPPORTED);
    ops[1].opcode = LODNARB_OP_SILU;

    /* Reject matmul K-dim mismatch */
    tens[1].ne[0] = 32;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_SHAPE);
    tens[1].ne[0] = 64;

    /* Reject unsupported dtype */
    tens[2].dtype = LODNARB_DTYPE_Q4_K;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_UNSUPPORTED);
    tens[2].dtype = LODNARB_DTYPE_F32;

    /* Reject invalid src tensor index */
    ops[0].src[1] = 77;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_BOUNDS);
    ops[0].src[1] = 1;

    /* Reject invalid arity (0 dsts) */
    ops[0].n_dsts = 0;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_INVALID_ARG);
    ops[0].n_dsts = 1;

    /* Reject 3D/4D span exceeding tensor size */
    tens[2].ne[2] = 2;
    tens[2].nb[2] = 2048;
    assert(lodnarb_validate_htp_graph(&a, &g, err, sizeof(err)) == LODNARB_V2_ERR_BOUNDS);
    tens[2].ne[2] = 1;
    tens[2].nb[2] = 1024;

    /* Valid FP16 elementwise ADD */
    lodnarb_htp_tensor_v2 f16[3] = {
        make_t2d(LODNARB_DTYPE_F16, 0, 0,    128, 4, 2, 1),
        make_t2d(LODNARB_DTYPE_F16, 0, 2048, 128, 4, 2, 1),
        make_t2d(LODNARB_DTYPE_F16, 0, 4096, 128, 4, 2, 1),
    };
    lodnarb_htp_op_v2 add_op;
    memset(&add_op, 0, sizeof(add_op));
    add_op.struct_size = sizeof(add_op);
    add_op.opcode = LODNARB_OP_ADD;
    add_op.n_srcs = 2; add_op.n_dsts = 1;
    add_op.src[0] = 0; add_op.src[1] = 1; add_op.dst[0] = 2;
    lodnarb_htp_graph_v2 g16 = { sizeof(g16), 1, 1, 3, 1, 0, bufs, f16, &add_op };
    assert(lodnarb_validate_htp_graph(&a, &g16, err, sizeof(err)) == LODNARB_V2_OK);
}

static int32_t fake_query(lodnarb_module_info_v2 *out) {
    if (!out || out->struct_size < sizeof(*out)) return LODNARB_V2_ERR_INVALID_ARG;
    out->abi_version = LODNARB_ABI_V2_VERSION;
    out->modalities = LODNARB_MOD_IMAGE;
    out->backends = LODNARB_BE_VULKAN | LODNARB_BE_CPU;
    out->flags = LODNARB_FLAG_STREAM_PROGRESS | LODNARB_FLAG_CANCEL | LODNARB_FLAG_FD_OUTPUT | LODNARB_FLAG_MEMINFO;
    out->id = "test.abi.v2";
    out->version = "0.1.0";
    out->license_spdx = "MIT";
    out->resources.struct_size = sizeof(out->resources);
    out->resources.min_page_alignment = 16384u;
    return LODNARB_V2_OK;
}

static int32_t fake_init(const lodnarb_host_api_v2 *host, const char *cfg, char *err, size_t err_cap) {
    (void)cfg; (void)err; (void)err_cap;
    if (!host || host->struct_size < sizeof(*host) ||
        LODNARB_ABI_MAJOR_OF(host->abi_version) != LODNARB_ABI_V2_MAJOR) {
        return LODNARB_V2_ERR_ABI_MISMATCH;
    }
    return LODNARB_V2_OK;
}

static int32_t fake_exec(const lodnarb_job_v2 *job, lodnarb_job_result_v2 *res) {
    if (!job || !res || !job->allocator) return LODNARB_V2_ERR_INVALID_ARG;
    memset(res, 0, sizeof(*res));
    res->struct_size = sizeof(*res);

    lodnarb_progress_event_v2 ev;
    memset(&ev, 0, sizeof(ev));
    ev.struct_size = sizeof(ev);
    ev.job_id = job->job_id;
    ev.total_steps = 4;
    for (uint32_t s = 1; s <= 4; s++) {
        ev.step = s;
        ev.fraction = (float)s / 4.0f;
        ev.stage_utf8 = "denoise";
        if (job->progress_cb && job->progress_cb(job->progress_ctx, &ev) != 0) {
            res->status = LODNARB_V2_ERR_CANCELLED;
            return res->status;
        }
    }
    uint8_t *buf = (uint8_t *)job->allocator->alloc(job->allocator->ctx, 16, 16);
    if (!buf) return LODNARB_V2_ERR_OOM;
    memset(buf, 0x5A, 16);
    res->output.struct_size = sizeof(res->output);
    res->output.kind = LODNARB_BLOB_MEMORY;
    res->output.data = buf;
    res->output.length = 16;
    snprintf(res->output.mime_type, sizeof(res->output.mime_type), "application/octet-stream");
    res->status = LODNARB_V2_OK;
    return LODNARB_V2_OK;
}

int main(void) {
    test_validator();

    lodnarb_module_info_v2 info;
    memset(&info, 0, sizeof(info));
    info.struct_size = sizeof(info);
    assert(fake_query(&info) == LODNARB_V2_OK);
    assert(info.abi_version == LODNARB_ABI_V2_VERSION);

    lodnarb_host_api_v2 host;
    memset(&host, 0, sizeof(host));
    host.struct_size = sizeof(host);
    host.abi_version = LODNARB_ABI_V2_PACK(1, 0);
    assert(fake_init(&host, "{}", NULL, 0) == LODNARB_V2_ERR_ABI_MISMATCH);
    host.abi_version = LODNARB_ABI_V2_VERSION;
    assert(fake_init(&host, "{}", NULL, 0) == LODNARB_V2_OK);

    lodnarb_allocator_v2 alloc = { sizeof(alloc), 0, NULL, test_alloc, test_realloc, test_free };
    lodnarb_job_v2 job;
    memset(&job, 0, sizeof(job));
    job.struct_size = sizeof(job);
    job.job_id = 42;
    job.allocator = &alloc;

    lodnarb_job_result_v2 res;
    assert(fake_exec(&job, &res) == LODNARB_V2_OK);
    alloc.free(alloc.ctx, res.output.data);

    int cb_calls = 0;
    job.progress_cb = cancel_on_step2;
    job.progress_ctx = &cb_calls;
    assert(fake_exec(&job, &res) == LODNARB_V2_ERR_CANCELLED);
    assert(cb_calls == 2);

    printf("ABI_V2_1_AND_VALIDATOR_PASS\n");
    return 0;
}
