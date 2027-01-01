// Adapted from PostCog-Template-Engine/examples/hosted-module-demo/src/HostedPage.tsx.
// Adds componentRegistry, localization, scrollMode="host", and controlled state support
// while keeping host-managed confirmation dialogs (avoiding PTE-F5..F7).

import React, { useCallback, useEffect, useMemo, useState } from "react";
import type { PostCogHostContextData, PostCogThemeDefinition } from "@postcog/schemas";
import {
  createActionRegistry,
  createDispatchGuard,
  createHostedContext,
  dispatchDeclarativeAction,
  validateUiDefinition,
  type ActionHandler,
  type AppStateMap,
  type ConfirmationRequest,
  type LocalizationOptions,
  type PteDiagnostic,
} from "@postcog/core";
import type { ComponentRegistry } from "@postcog/components-react-native";
import { PteRenderer, type PteRendererProps } from "@postcog/renderer-react-native";

export interface HostedPageProblemContext {
  actionId?: string;
  sourceNodeId?: string;
}

export interface HostedPageProps {
  /** The module's postcog.ui.json definition. Keep the same object between renders. */
  definition: unknown;
  hostId: string;
  profileId: string;
  appearance: "light" | "dark";
  theme: PostCogThemeDefinition;
  capabilities?: PostCogHostContextData["capabilities"];
  /** Namespaces this module may use, e.g. ["music"]. Everything else is refused. */
  actionPrefixes: string[];
  /** Host code for each action. Keep the same object between renders. */
  handlers: Record<string, ActionHandler>;
  /** Values the host sets, such as status text and progress. They win over typed values. */
  hostState?: AppStateMap;
  /** Optional controlled form state when the host persists every change immediately. */
  controlledState?: AppStateMap;
  onControlledStateChange?: PteRendererProps["onStateChange"];
  externalFieldErrors?: Record<string, string>;
  externalRevealNodeIds?: string[];
  onTogglePanelCollapse?: PteRendererProps["onTogglePanelCollapse"];
  activeScreenId?: string;
  onSelectScreen?: (screenId: string) => void;
  componentRegistry?: ComponentRegistry;
  localization?: LocalizationOptions;
  scrollMode?: "renderer" | "host";
  confirm: (request: ConfirmationRequest) => Promise<boolean>;
  onProblem: (problems: PteDiagnostic[], context?: HostedPageProblemContext) => void;
  contentInsets?: PteRendererProps["contentInsets"];
}

export const HostedPage: React.FC<HostedPageProps> = (props) => {
  const {
    definition,
    hostId,
    profileId,
    appearance,
    theme,
    capabilities,
    actionPrefixes,
    handlers,
    hostState,
    controlledState,
    onControlledStateChange,
    externalFieldErrors,
    externalRevealNodeIds,
    onTogglePanelCollapse,
    activeScreenId,
    onSelectScreen,
    componentRegistry,
    localization,
    scrollMode,
    onProblem,
  } = props;

  const checked = useMemo(() => validateUiDefinition(definition), [definition]);
  const ui = checked.valid ? checked.value : undefined;

  const [typed, setTyped] = useState<AppStateMap>(() => ({ ...(ui?.defaults?.stateDefaults ?? {}) }));
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [revealNodeIds, setRevealNodeIds] = useState<string[]>();
  const [screenId, setScreenId] = useState<string>();

  const state = useMemo(
    () => ({ ...(controlledState ?? typed), ...hostState }),
    [controlledState, typed, hostState],
  );
  const mergedFieldErrors = useMemo(
    () => (externalFieldErrors ? { ...fieldErrors, ...externalFieldErrors } : fieldErrors),
    [fieldErrors, externalFieldErrors],
  );
  const mergedRevealNodeIds = useMemo(() => {
    const internal = revealNodeIds ?? [];
    const external = externalRevealNodeIds ?? [];
    if (internal.length === 0 && external.length === 0) return undefined;
    return Array.from(new Set([...internal, ...external]));
  }, [revealNodeIds, externalRevealNodeIds]);

  const prefixKey = actionPrefixes.join("|");
  const hostContext = useMemo(
    () =>
      createHostedContext({
        hostId,
        profileId,
        appearance,
        capabilities,
        policy: { allowedActionPrefixes: prefixKey.split("|") },
      }),
    [hostId, profileId, appearance, capabilities, prefixKey],
  );
  const registry = useMemo(() => createActionRegistry(handlers), [handlers]);
  const guard = useMemo(() => createDispatchGuard(), []);

  const onStateChange = useCallback<PteRendererProps["onStateChange"]>(
    (key, value) => {
      if (onControlledStateChange) {
        onControlledStateChange(key, value);
      } else {
        setTyped((previous) => ({ ...previous, [key]: value }));
      }
      setFieldErrors(({ [key]: _fixed, ...others }) => others);
    },
    [onControlledStateChange],
  );

  useEffect(() => {
    if (!checked.valid) onProblem(checked.diagnostics);
  }, [checked, onProblem]);

  if (!ui) return null;

  const onDispatchAction: PteRendererProps["onDispatchAction"] = async (
    binding,
    sourceNodeId,
    resolvedTree,
    meta,
  ) => {
    const outcome = await dispatchDeclarativeAction({
      ui,
      hostContext,
      resolvedTree,
      registry,
      binding,
      sourceNodeId,
      screenId: resolvedTree.activeScreenId,
      state,
      confirmed: meta.confirmed,
      guard,
    });
    const errors = outcome.validationErrors ?? [];
    setFieldErrors(Object.fromEntries(errors.map((e) => [e.stateKey, e.message])));
    setRevealNodeIds(errors[0]?.recovery?.revealNodeIds);
    if (!outcome.dispatched) {
      onProblem(outcome.diagnostics, { actionId: binding.actionId, sourceNodeId });
    }
  };

  return (
    <PteRenderer
      ui={ui}
      hostContext={hostContext}
      hostTheme={theme}
      state={state}
      activeScreenId={activeScreenId ?? screenId}
      onSelectScreen={onSelectScreen ?? setScreenId}
      fieldErrors={mergedFieldErrors}
      revealNodeIds={mergedRevealNodeIds}
      componentRegistry={componentRegistry}
      localization={localization}
      scrollMode={scrollMode}
      contentInsets={props.contentInsets}
      onStateChange={onStateChange}
      onDispatchAction={onDispatchAction}
      onConfirmAction={props.confirm}
      onTogglePanelCollapse={onTogglePanelCollapse}
    />
  );
};
