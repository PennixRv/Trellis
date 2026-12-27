/**
 * Teamwork event local module.
 *
 * Canonical types, reducers, and seq-allocating append come from
 * `@pennixrv/trellis-core`. Supervisor / spawn / kill still import
 * `appendEvent` from here so their call sites stay stable; the
 * implementation and unfiltered event integrity checks are Core-owned.
 */

import {
  readTeamworkEvents as readCoreEvents,
  reduceTeamworkSessionMetadata,
  type TeamworkEvent,
  type TeamworkSessionMetadata,
} from "@pennixrv/trellis-core/teamwork";

import { currentProjectKey } from "./paths.js";

export {
  TEAMWORK_EVENT_KINDS,
  parseTeamworkEventKind,
  parseTeamworkEventKinds,
  isCreateEvent,
  isThreadEvent,
  isContextEvent,
  isTeamworkMetadataEvent,
  reduceTeamworkSessionMetadata,
  appendEvent,
  readLastSeq,
  TeamworkEventLogError,
  parseTeamworkEvents,
} from "@pennixrv/trellis-core/teamwork";

export type {
  TeamworkEvent,
  TeamworkEventKind,
  CreateTeamworkEvent,
  MessageTeamworkEvent,
  ThreadTeamworkEvent,
  ContextTeamworkEvent,
  TeamworkMetadataEvent,
  SpawnedTeamworkEvent,
  KilledTeamworkEvent,
  DoneTeamworkEvent,
  ErrorTeamworkEvent,
  ProgressTeamworkEvent,
  SupervisorWarningTeamworkEvent,
  AppendablePartial,
} from "@pennixrv/trellis-core/teamwork";

export async function readTeamworkEvents(
  name: string,
  project?: string,
): Promise<TeamworkEvent[]> {
  return readCoreEvents({
    sessionId: name,
    projectKey: project ?? currentProjectKey(),
  });
}

/**
 * Read Teamwork Session metadata from disk. Delegates to the core
 * reducer so list / messages / forum commands share projection
 * semantics with downstream consumers.
 */
export async function readTeamworkSessionMetadata(
  name: string,
  project?: string,
): Promise<TeamworkSessionMetadata> {
  return reduceTeamworkSessionMetadata(await readTeamworkEvents(name, project));
}
