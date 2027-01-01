/* SPDX-License-Identifier: MIT
 * LODNARB Native Module Worker binary framed IPC protocol (LMIP v1).
 *
 * All multi-byte integers are little-endian.
 * Wire header (12 bytes):
 *   bytes 0..3 : magic "LMIP"
 *   bytes 4..5 : uint16 type
 *   bytes 6..7 : uint16 flags (reserved, 0)
 *   bytes 8..11: uint32 payload_len
 *
 * Control messages carry compact UTF-8 JSON.
 * Large outputs (images, audio, etc.) are sent as raw binary LMIP_MSG_RESULT_BLOB
 * frames immediately following LMIP_MSG_RESULT_HEADER — never base64/JSON.
 */

#ifndef LODNARB_WORKER_IPC_H
#define LODNARB_WORKER_IPC_H

#include <stdint.h>

#ifdef __cplusplus
extern "C" {
#endif

#define LMIP_HEADER_BYTES        12u
#define LMIP_MAX_CONTROL_BYTES   (1u * 1024u * 1024u)      /* 1 MiB */
#define LMIP_MAX_FRAME_BYTES     (128u * 1024u * 1024u)    /* 128 MiB */
#define LMIP_BLOB_CHUNK_BYTES    (4u * 1024u * 1024u)      /* 4 MiB */

/* Host -> Worker */
enum lmip_host_msg_type {
    LMIP_MSG_LOAD        = 0x0001u,
    LMIP_MSG_GENERATE    = 0x0002u,
    LMIP_MSG_CANCEL      = 0x0003u,
    LMIP_MSG_MEMORY_INFO = 0x0004u,
    LMIP_MSG_UNLOAD      = 0x0005u,
    LMIP_MSG_SHUTDOWN    = 0x0006u,
};

/* Worker -> Host */
enum lmip_worker_msg_type {
    LMIP_MSG_LOADED           = 0x0081u,
    LMIP_MSG_PROGRESS         = 0x0082u,
    LMIP_MSG_RESULT_HEADER    = 0x0083u,
    LMIP_MSG_RESULT_BLOB      = 0x0084u,
    LMIP_MSG_MEMORY_INFO_RESP = 0x0085u,
    LMIP_MSG_UNLOADED         = 0x0086u,
    LMIP_MSG_LOG              = 0x0087u,
    LMIP_MSG_ERROR            = 0x0088u,
};

#ifdef __cplusplus
}
#endif

#endif /* LODNARB_WORKER_IPC_H */
