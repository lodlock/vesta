// The router-model lifecycle: install, verify, activate, roll back.
//
// One import surface, so a caller sees the operations and not the layering. The
// device wiring (`deviceRouterEnv`) is here too, and it is a FUNCTION rather than
// a constant on purpose: assembling it touches expo-file-system and the native
// router module, and a module-level constant would pull both into the import
// graph of anything that merely wanted a type.
//
// NOTHING IMPORTS THIS YET. The default router is unchanged, no Settings screen
// reaches it, and `lib/router-model/__tests__/not-wired.test.ts` asserts that the
// orchestrator, the LLM lane, the stores and the screens depend on neither this
// module nor the contract module it is built on.

import { deviceFilesRoot, deviceRouterArtifactStore } from "./device-artifacts";
import { deviceRouterEngineLoader, type DeviceLoaderConfig } from "./device-loader";
import { sqliteRouterSlotStore } from "./sqlite-store";
import type { RouterLifecycleEnv } from "./ports";

export {
  activateRouterModel,
  deleteRouterModel,
  describeEngineSlots,
  emptySlots,
  installRouterModel,
  rollbackRouterModel,
  routerLifecycleInventory,
  verifyInstalledModel,
  type ActivateRequest,
  type ActivationResult,
  type DeleteResult,
  type InstallRequest,
  type InstallResult,
  type RouterEngineSnapshot,
  type RouterModelSnapshot,
  type VerifyResult,
} from "./lifecycle";

export {
  describeReadiness,
  routerBackendReadiness,
  type RouterBackendReadiness,
  type RouterReadinessCode,
} from "./availability";

export {
  hostedRouterEngines,
  routerHostForThisBuild,
  type RouterHostInput,
} from "./host";

export {
  describeLifecycleFailure,
  explainLifecycle,
  failure,
  type RouterLifecycleCode,
  type RouterLifecycleDetail,
  type RouterLifecycleFailure,
} from "./codes";

export {
  routerDownloadsDir,
  routerModelPaths,
  routerModelsDir,
  type RouterModelPaths,
} from "./paths";

export type {
  EngineStepResult,
  RouterArtifactStore,
  RouterEngineLoader,
  RouterLifecycleEnv,
  RouterSlotStore,
} from "./ports";

export { deviceFilesRoot, deviceRouterArtifactStore } from "./device-artifacts";
export { deviceRouterEngineLoader } from "./device-loader";
export {
  ROUTER_TOOL_SURFACE_LANGUAGE,
  canonicalRouterToolSurface,
  toolSchemaV2Json,
} from "./tool-surface";
export { sqliteRouterSlotStore } from "./sqlite-store";

/**
 * The lifecycle wired to this device.
 *
 * `loader` takes no argument in production: the engine's canonical system
 * instruction comes from `lib/router/registry.ts`, which is the same table
 * `routerHostForThisBuild` digests. See `device-loader.ts` for why an explicit
 * prompt is an override rather than the normal input.
 */
export function deviceRouterEnv(loader: DeviceLoaderConfig = {}): RouterLifecycleEnv {
  return {
    artifacts: deviceRouterArtifactStore,
    store: sqliteRouterSlotStore,
    loader: deviceRouterEngineLoader(loader),
    filesRoot: deviceFilesRoot(),
    now: () => new Date().toISOString(),
  };
}
