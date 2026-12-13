export type { LayoutConfig } from "./layout.ts";
export { childPath, identifiedPath } from "./layout.ts";
export type {
  CurrentWorkspaceName,
  NamingSource,
  OddIdentity,
  ResolvedWorkspaceName,
  ResolveWorkspaceNameInput,
} from "./name.ts";
export { resolveWorkspaceName } from "./name.ts";
export { NamingError, sanitizeBranchName, slugify, uniqueSlug } from "./slug.ts";
