import {
  watchTeamworkEvents,
  type TeamworkEvent,
  type WatchFilter,
} from "@pennixrv/trellis-core/teamwork";
import { currentProjectKey } from "./paths.js";

export type { WatchFilter };

/** Preserve CLI bucket defaults while sharing Core's incremental reader. */
export function watchEvents(
  sessionId: string,
  filter: WatchFilter,
  opts: {
    signal?: AbortSignal;
    fromStart?: boolean;
    sinceSeq?: number;
    project?: string;
  } = {},
): AsyncGenerator<TeamworkEvent, void, unknown> {
  return watchTeamworkEvents({
    sessionId,
    projectKey: opts.project ?? currentProjectKey(),
    filter,
    signal: opts.signal,
    fromStart: opts.fromStart,
    sinceSeq: opts.sinceSeq,
  });
}
