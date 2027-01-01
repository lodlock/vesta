/* SPDX-License-Identifier: MIT
 * Host-side translation layer between protocol-neutral LODNARB ABI v2.1 graphs
 * and Bestagon's internal opcode/dtype numbering. Keeps Bestagon's wire format
 * out of the public module ABI so Bestagon can evolve independently. */
#ifndef LODNARB_BESTAGON_ADAPTER_H
#define LODNARB_BESTAGON_ADAPTER_H

#include "lodnarb_module_abi_v2.h"
#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LODNARB_BESTAGON_ADAPTER_ID      "bestagon-ggml-v1"
#define LODNARB_BESTAGON_ADAPTER_VERSION 1u
#define LODNARB_BESTAGON_MAX_MMAP_BYTES  (2ULL * 1024 * 1024 * 1024) /* HAP_mmap 32-bit limit */

void lodnarb_bestagon_fill_adapter_info(
    lodnarb_htp_adapter_info_v2 *out,
    uint64_t vtcm_bytes,
    uint64_t host_budget_bytes);

/* Returns -1 if unsupported; otherwise returns Bestagon HTP_TYPE_* integer. */
int32_t lodnarb_bestagon_map_dtype(uint32_t lodnarb_dtype);

/* Returns -1 if unsupported; otherwise returns Bestagon HTP_OP_* integer. */
int32_t lodnarb_bestagon_map_opcode(uint32_t lodnarb_op);

#ifdef __cplusplus
}
#endif

#endif /* LODNARB_BESTAGON_ADAPTER_H */
