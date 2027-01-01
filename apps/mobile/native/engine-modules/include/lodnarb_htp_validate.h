/* SPDX-License-Identifier: MIT
 * Strict pre-submission validator for protocol-neutral LODNARB HTP graphs.
 * Must run in the host worker BEFORE translating to Bestagon or calling FastRPC. */
#ifndef LODNARB_HTP_VALIDATE_H
#define LODNARB_HTP_VALIDATE_H

#include "lodnarb_module_abi_v2.h"
#include <stddef.h>

#ifdef __cplusplus
extern "C" {
#endif

/* Returns LODNARB_V2_OK if the entire graph (buffers, tensors, strides, opcodes,
 * arity, shapes, and total resource limits) is valid for `adapter`. Otherwise
 * returns a specific LODNARB_V2_ERR_* code and writes a concise diagnostic. */
int32_t lodnarb_validate_htp_graph(
    const lodnarb_htp_adapter_info_v2 *adapter,
    const lodnarb_htp_graph_v2 *graph,
    char *err_buf,
    size_t err_cap);

#ifdef __cplusplus
}
#endif

#endif /* LODNARB_HTP_VALIDATE_H */
