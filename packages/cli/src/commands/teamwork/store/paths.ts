/** Core owns cwd identity and bucket resolution for both SDK and CLI callers. */
export {
  teamworkRoot,
  projectKey,
  currentProjectKey,
  currentProjectBuckets,
  isTeamworkSessionInProject,
  projectDir,
  isSafeName,
  assertSafeName,
  sessionDir,
  eventsPath,
  lockPath,
  workerFile,
  workerLockPath,
  ensureBucketMarker,
  listProjects,
  resolveTeamworkSessionProjectForCreate,
  resolveExistingTeamworkSession,
  selectExistingTeamworkSessionProject,
} from "@pennixrv/trellis-core/teamwork";

import type { ResolveTeamworkSessionOptions as CoreResolveOptions } from "@pennixrv/trellis-core/teamwork";

export type ResolveTeamworkSessionOptions = Pick<
  CoreResolveOptions,
  "scope" | "cwd"
>;
