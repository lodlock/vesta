// Plain-sentence error messages for PTE theme import diagnostics.
// Never includes raw file contents, scripts, or stack traces.

import type { PteDiagnostic } from "@postcog/core";
import { t, type StringId } from "../strings";

const CODE_TO_STRING_ID: Partial<Record<PteDiagnostic["code"], StringId>> = {
  INVALID_JSON: "addonTheme.error.invalidJson",
  INPUT_TOO_LARGE: "addonTheme.error.tooLarge",
  MAX_DEPTH_EXCEEDED: "addonTheme.error.tooComplex",
  NODE_BUDGET_EXCEEDED: "addonTheme.error.tooComplex",
  ARRAY_TOO_LONG: "addonTheme.error.tooComplex",
  UNSAFE_PROPERTY_NAME: "addonTheme.error.unsafeContent",
  EXECUTABLE_CONTENT_FORBIDDEN: "addonTheme.error.unsafeContent",
  REMOTE_RESOURCE_FORBIDDEN: "addonTheme.error.remoteResource",
  PATH_TRAVERSAL_FORBIDDEN: "addonTheme.error.unsafeContent",
  UNSUPPORTED_SCHEMA_VERSION: "addonTheme.error.unsupportedVersion",
  SCHEMA_VALIDATION_ERROR: "addonTheme.error.invalidFormat",
  INVALID_COLOR_VALUE: "addonTheme.error.invalidColor",
  INVALID_TOKEN_REFERENCE: "addonTheme.error.invalidFormat",
  TOKEN_ALIAS_CYCLE: "addonTheme.error.invalidFormat",
  THEME_INHERITANCE_CYCLE: "addonTheme.error.invalidFormat",
  THEME_EXTENDS_NOT_FOUND: "addonTheme.error.invalidFormat",
  THEME_ID_RESERVED: "addonTheme.error.reservedId",
  THEME_CATALOG_FULL: "addonTheme.error.catalogFull",
};

export function formatThemeDiagnosticsError(diagnostics: readonly PteDiagnostic[]): string {
  const firstError = diagnostics.find((d) => d.severity === "error") ?? diagnostics[0];
  if (!firstError) return t("addonTheme.error.invalidFormat");
  const stringId = CODE_TO_STRING_ID[firstError.code];
  if (stringId) return t(stringId);
  return t("addonTheme.error.invalidFormat");
}
