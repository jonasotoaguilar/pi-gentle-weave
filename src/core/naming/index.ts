export type { LayoutConfig } from "./layout.ts";
export { childPath, identifiedPath, provisionalPath } from "./layout.ts";
export type {
  CurrentWorkspaceName,
  NamingSource,
  OddIdentity,
  ResolvedWorkspaceName,
  ResolveWorkspaceNameInput,
} from "./name.ts";
export { resolveWorkspaceName } from "./name.ts";
export {
  NamingError,
  provisionalBranch,
  provisionalName,
  sanitizeBranchName,
  slugify,
  uniqueSlug,
} from "./slug.ts";
