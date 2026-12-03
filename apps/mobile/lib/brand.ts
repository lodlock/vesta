/**
 * Product identity, and the assistant's default name: two separate facts.
 *
 * PLATFORM is what this build IS: the product, its publisher and its Android
 * identity. It is fixed per build and must agree with app.json (`expo.name`,
 * `expo.scheme`, `expo.android.package`); lib/__tests__/brand.test.ts checks that.
 * Code that names the app (diagnostics, OAuth client names, the MCP server
 * name, "open LODNARB to continue") uses PLATFORM.
 *
 * DEFAULT_ASSISTANT_NAME is what the assistant calls itself in the system
 * prompt. It is the same word today, but a user-configurable assistant name is
 * PLANNED, and when it lands it replaces this default, never PLATFORM. The
 * system prompt must stay static across turns (CLAUDE.md §7), so whatever name
 * it carries is a constant for a whole conversation.
 */
export const PLATFORM = {
  productName: "LODNARB",
  publisher: "PostCog",
  publisherDomain: "postcog.com",
  applicationId: "com.postcog.lodnarb",
  scheme: "lodnarb",
} as const;

export const DEFAULT_ASSISTANT_NAME = "LODNARB";
