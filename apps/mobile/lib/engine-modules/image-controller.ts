// H6: Single-owner NPU coordinator around image module execution.
//
// Sequence:
//   1. Refuse cleanly while a music song is running.
//   2. Check coordinator admission (low memory only WARNS; only held accelerator or
//      Bestagon's own NPU limit hard-refuses).
//   3. Suspend the active chat model via existing chat-suspender.ts.
//   4. Start foreground keepAlive, run the isolated module worker, stream progress.
//   5. In EVERY outcome (ok, cancel, error, worker crash): stop the worker, probe HTP
//      if used, release the lease, stop keepAlive, and restore the chat model.

import { ChatRestoreError, type ChatSuspendToken } from "../music/chat-suspender";
import {
  EngineResourceCoordinator,
  type AdmissionWarning,
  type SharedMemorySnapshot,
} from "./coordinator";
import type { HardwareProbeResult } from "./lease";
import { sanitizeImageMessage } from "./image-privacy";
import { t } from "../strings";

export interface ImageJobRequest {
  readonly jobId: string;
  readonly moduleId: string;
  readonly moduleVersion: string;
  readonly moduleDir: string;
  readonly entryLibrary: string;
  readonly loadOrder: readonly string[];
  readonly dspLibraryDir?: string;
  readonly modelDir?: string;
  readonly models?: Readonly<Record<string, string>>;
  readonly missingModels?: readonly string[];
  readonly usesHtp: boolean;
  readonly estimatedBytes: number;
  readonly prompt: string;
  readonly width: 512 | 768 | 1024;
  readonly height: 512 | 768 | 1024;
  readonly steps: number;
  readonly seed: number;
  readonly stepDelayMs?: number;
}

export interface ImageJobProgress {
  readonly phase: string;
  readonly step: number;
  readonly totalSteps: number;
  readonly fraction: number;
}

export interface ImageWorkerRunResult {
  readonly status: "ok" | "cancelled" | "failed";
  readonly durationMs: number;
  readonly peakRamBytes: number;
  readonly mimeType: string;
  readonly metaJson: string;
  readonly blob: Uint8Array;
  readonly errorCode?: string;
  readonly errorMessage?: string;
}

export interface ImageJobPorts {
  isMusicRunning(): boolean;
  suspendChat(jobId: string): Promise<ChatSuspendToken>;
  restoreChat(token: ChatSuspendToken): Promise<void>;
  readMemory(): SharedMemorySnapshot;
  setKeepAlive(active: boolean, status: string, progress: number, canCancel: boolean): Promise<void>;
  probeHtpAvailable(): Promise<HardwareProbeResult>;
  isWorkerAlive(): boolean;
  runModuleJob(
    req: ImageJobRequest,
    onProgress: (p: ImageJobProgress) => void,
  ): Promise<ImageWorkerRunResult>;
  stopWorker(): Promise<void>;
  isCancelRequested?(): boolean;
  /** Called once, before the work starts, when the picture is allowed but something deserves a warning. */
  onWarnings?(warnings: readonly AdmissionWarning[]): void;
  onChatSuspended?(req: ImageJobRequest, token: ChatSuspendToken): Promise<void>;
  onImageFinished?(req: ImageJobRequest, token: ChatSuspendToken, result: ImageWorkerRunResult): Promise<void>;
  onChatRestored?(
    req: ImageJobRequest,
    info: { restored: boolean; errorKind: string | null; imageFinished: boolean },
  ): Promise<void>;
}

export type ImageJobOutcome =
  | {
      readonly ok: true;
      readonly warnings: readonly AdmissionWarning[];
      readonly durationMs: number;
      readonly peakRamBytes: number;
      readonly mimeType: string;
      readonly metaJson: string;
      readonly blob: Uint8Array;
    }
  | {
      readonly ok: false;
      readonly reason: "music_running" | "models_missing" | "accelerator_held" | "cancelled" | "failed";
      readonly message: string;
      readonly errorCode?: string;
      readonly warnings: readonly AdmissionWarning[];
      readonly durationMs: number;
      readonly peakRamBytes: number;
    };

export class ImageJobController {
  private readonly coordinator: EngineResourceCoordinator;

  constructor(
    private readonly ports: ImageJobPorts,
    coordinator?: EngineResourceCoordinator,
  ) {
    this.coordinator = coordinator ?? new EngineResourceCoordinator();
  }

  async run(
    req: ImageJobRequest,
    onProgress: (p: ImageJobProgress) => void,
  ): Promise<ImageJobOutcome> {
    if (this.ports.isMusicRunning()) {
      return {
        ok: false,
        reason: "music_running",
        message: t("images.status.musicRunning"),
        warnings: [],
        durationMs: 0,
        peakRamBytes: 0,
      };
    }

    if (req.missingModels && req.missingModels.length > 0) {
      return {
        ok: false,
        reason: "models_missing",
        message: t("images.status.modelsMissing", { models: req.missingModels.join(", ") }),
        warnings: [],
        durationMs: 0,
        peakRamBytes: 0,
      };
    }

    const slotId = `module:${req.moduleId}`;
    this.coordinator.register({
      id: slotId,
      accelerator: req.usesHtp ? "htp" : "vulkan",
      capabilities: {
        checkpoint: false,
        residentWithoutAccelerator: false,
        serialize: false,
        acceleratorTiedToProcess: true,
        isLargeEngine: true,
      },
    });

    const mem = this.ports.readMemory();
    const admission = this.coordinator.canAdmit(slotId, req.estimatedBytes, mem);
    if (!admission.allowed) {
      return {
        ok: false,
        reason: "accelerator_held",
        message: admission.detail,
        warnings: [],
        durationMs: 0,
        peakRamBytes: 0,
      };
    }

    const warnings = admission.warnings;
    if (warnings.length > 0) this.ports.onWarnings?.(warnings);
    let suspendToken: ChatSuspendToken | null = null;
    let workerStarted = false;
    let imageFinished = false;
    let startedAt = Date.now();
    let leasePid = 0;

    try {
      suspendToken = await this.ports.suspendChat(req.jobId);
      // Brief 089 (1): Persist the shared marker right after suspend (before any cancel check or job work).
      await this.ports.onChatSuspended?.(req, suspendToken);
      // S3: If the user cancelled while the chat was being suspended, stop cleanly now.
      if (this.ports.isCancelRequested?.()) {
        return {
          ok: false,
          reason: "cancelled",
          message: t("images.status.cancelled"),
          warnings,
          durationMs: 0,
          peakRamBytes: 0,
        };
      }
      await this.ports.setKeepAlive(true, "Starting image module…", -1, true);
      startedAt = Date.now();

      if (req.usesHtp) {
        leasePid = Math.max(1, startedAt & 0x7fffffff);
        this.coordinator.leases.acquire("htp", slotId, leasePid, startedAt);
      }

      workerStarted = true;
      const result = await this.ports.runModuleJob(req, (p) => {
        onProgress(p);
        const pct = Math.max(0, Math.min(100, Math.round(p.fraction * 100)));
        void this.ports
          .setKeepAlive(true, `${p.phase} (${p.step}/${p.totalSteps})`, pct, true)
          .catch(() => undefined);
      });

      if (result.status === "cancelled") {
        return {
          ok: false,
          reason: "cancelled",
          message: t("images.status.cancelled"),
          warnings,
          durationMs: result.durationMs,
          peakRamBytes: result.peakRamBytes,
        };
      }
      if (result.status !== "ok") {
        return {
          ok: false,
          reason: "failed",
          errorCode: result.errorCode ?? "MODULE_GENERATE_FAILED",
          message: sanitizeImageMessage(result.errorMessage ?? t("images.status.genericFailed"), {
            prompt: req.prompt,
          }),
          warnings,
          durationMs: result.durationMs,
          peakRamBytes: result.peakRamBytes,
        };
      }
      imageFinished = true;
      if (suspendToken) {
        await this.ports.onImageFinished?.(req, suspendToken, result);
      }
      return {
        ok: true,
        warnings,
        durationMs: result.durationMs,
        peakRamBytes: result.peakRamBytes,
        mimeType: result.mimeType,
        metaJson: result.metaJson,
        blob: result.blob,
      };
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      // S3: A job cancelled or killed after a cancel request ends as "cancelled", not "failed".
      if (this.ports.isCancelRequested?.() || raw.includes("MODULE_CANCELLED")) {
        return {
          ok: false,
          reason: "cancelled",
          message: t("images.status.cancelled"),
          warnings,
          durationMs: Math.max(0, Date.now() - startedAt),
          peakRamBytes: 0,
        };
      }
      return {
        ok: false,
        reason: "failed",
        errorCode: "MODULE_WORKER_CRASHED",
        message: sanitizeImageMessage(raw, { prompt: req.prompt }),
        warnings,
        durationMs: Math.max(0, Date.now() - startedAt),
        peakRamBytes: 0,
      };
    } finally {
      if (workerStarted) {
        await this.ports.stopWorker().catch(() => undefined);
      }
      if (req.usesHtp && leasePid > 0) {
        this.coordinator.leases.confirmProcessExited("htp", leasePid, () => this.ports.isWorkerAlive());
        await this.coordinator.leases
          .confirmHardwareAvailable("htp", () => this.ports.probeHtpAvailable())
          .catch(() => false);
      }
      await this.ports.setKeepAlive(false, "", -1, false).catch(() => undefined);
      if (suspendToken) {
        let restored = false;
        let errorKind: string | null = null;
        try {
          await this.ports.restoreChat(suspendToken);
          restored = true;
        } catch (err) {
          errorKind = err instanceof ChatRestoreError ? err.kind : "failed";
        }
        await this.ports.onChatRestored?.(req, { restored, errorKind, imageFinished });
      }
    }
  }
}
