/* SPDX-License-Identifier: MIT
 * Host unit test for lodnarb_bestagon_adapter mapping + validator integration. */
#include "lodnarb_bestagon_adapter.h"
#include "lodnarb_htp_validate.h"

#include <assert.h>
#include <stdio.h>
#include <string.h>

int main(void) {
    lodnarb_htp_adapter_info_v2 info;
    lodnarb_bestagon_fill_adapter_info(&info, 8ULL * 1024 * 1024, 512ULL * 1024 * 1024);

    assert(strcmp(info.adapter_id, "bestagon-ggml-v1") == 0);
    assert(info.adapter_version == 1u);
    assert(info.max_buffer_bytes == (2ULL * 1024 * 1024 * 1024));

    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_MUL) == 0);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_ADD) == 1);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_MATMUL) == 4);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_RMS_NORM) == 9);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_SILU) == 13);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_CONV2D) == 58);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_UPSCALE) == 78);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_GROUP_NORM) == -1);
    assert(lodnarb_bestagon_map_opcode(LODNARB_OP_MODULATE) == -1);

    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_F32) == 0);
    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_F16) == 1);
    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_Q4_0) == 2);
    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_Q8_0) == 8);
    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_Q4_K) == 12);
    assert(lodnarb_bestagon_map_dtype(LODNARB_DTYPE_Q8_K) == -1);

    /* Ensure validator rejects GROUP_NORM against Bestagon v1 adapter */
    lodnarb_htp_buf_v2 b = { sizeof(b), 0, 3, 0, NULL, 4096 };
    lodnarb_htp_tensor_v2 t = { sizeof(t), LODNARB_DTYPE_F32, 0, 0, 0, 256, {64, 1, 1, 1}, {4, 256, 256, 256} };
    lodnarb_htp_op_v2 op;
    memset(&op, 0, sizeof(op));
    op.struct_size = sizeof(op);
    op.opcode = LODNARB_OP_GROUP_NORM;
    op.n_srcs = 1; op.n_dsts = 1;
    op.src[0] = 0; op.dst[0] = 0;
    lodnarb_htp_graph_v2 g = { sizeof(g), 1, 1, 1, 1, 0, &b, &t, &op };
    char err[128] = {0};
    assert(lodnarb_validate_htp_graph(&info, &g, err, sizeof(err)) == LODNARB_V2_ERR_UNSUPPORTED);

    printf("BESTAGON_ADAPTER_TEST_PASS\n");
    return 0;
}
