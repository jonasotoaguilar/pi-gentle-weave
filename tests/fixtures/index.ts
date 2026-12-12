/**
 * Reusable fixture builders for the deterministic part of the PRD section 13 matrix.
 *
 * Everything here creates state in the system temp directory only; the harness that most tests
 * use removes it again in teardown.
 */

export { headRevision, indexEntries, statusEntries, worktreePaths } from "./inspect.ts";
export {
  DEFAULT_ODD_FEATURES,
  ODD_FEATURES,
  type OddDocumentFixture,
  type OddSpecFixture,
  type OddTaskFixture,
  oddDocument,
  writeOddFeatures,
} from "./odd.ts";
export {
  createFixtureHarness,
  createFixtureRepository,
  DIRTY_CASES,
  type FixtureHarness,
  type FixtureLayout,
  type FixtureRepository,
  type FixtureRepositoryOptions,
  flatLayoutFiles,
  monorepoLayoutFiles,
} from "./repository.ts";
