import fs from "node:fs";
import {
  appendEvent,
  readTeamworkEvents,
  type AppendablePartial,
  type CoordinationAction,
  type CoordinationTeamworkEvent,
  type CoordinationEntity,
  type CoordinationState,
  type TeamworkEvent,
} from "../internal/store/events.js";
import {
  reduceCoordinationState,
  type CoordinationProjection,
} from "../internal/store/coordination.js";
import { resolveTeamworkSession } from "./resolve.js";
import type { TeamworkSessionScope } from "../internal/store/schema.js";
import {
  currentProjectKey,
  eventsPath,
  listProjects,
  projectKey,
} from "../internal/store/paths.js";

/** Locate an existing batch by its frozen identity, not the caller's checkout. */
export async function resolveTeamworkBatchSession(input: {
  sessionId: string;
  batchId: string;
  planHash: string;
  cwd?: string;
}): Promise<ReturnType<typeof resolveTeamworkSession>> {
  const projects = new Set([
    ...listProjects(),
    currentProjectKey(),
    ...(input.cwd ? [projectKey(input.cwd)] : []),
  ]);
  const matches: string[] = [];
  for (const project of projects) {
    if (!fs.existsSync(eventsPath(input.sessionId, project))) continue;
    const events = await readTeamworkEvents(input.sessionId, project);
    const batch = reduceCoordinationState(events).batches.find(
      (entry) => entry.batchId === input.batchId,
    );
    if (!batch) continue;
    if (batch.planHash === input.planHash) matches.push(project);
  }
  if (matches.length > 1)
    throw new Error(
      `Batch '${input.batchId}' exists in multiple project buckets`,
    );
  if (matches.length === 1)
    return resolveTeamworkSession({
      sessionId: input.sessionId,
      projectKey: matches[0],
    });
  return resolveTeamworkSession({ sessionId: input.sessionId, cwd: input.cwd, forCreate: true });
}

export interface RecordCoordinationEventInput {
  sessionId: string;
  scope?: TeamworkSessionScope;
  projectKey?: string;
  cwd?: string;
  by: string;
  batchId: string;
  entity: CoordinationEntity;
  action: CoordinationAction;
  state?: CoordinationState;
  assignmentId?: string;
  attemptId?: string;
  teammateId?: string;
  slot?: number;
  retryCount?: number;
  planHash?: string;
  commandId?: string;
  claimId?: string;
  receiptId?: string;
  leaseId?: string;
  protected?: boolean;
  providerSessionId?: string;
  terminal?: boolean;
  reason?: string;
  outcome?: string;
  payload?: Record<string, unknown>;
  idempotencyKey?: string;
}

export async function recordCoordinationEvent(
  input: RecordCoordinationEventInput,
): Promise<CoordinationTeamworkEvent> {
  const ref = resolveTeamworkSession({
    sessionId: input.sessionId,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });
  const partial: AppendablePartial = {
    kind: "coordination",
    by: input.by,
    ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
    entity: input.entity,
    action: input.action,
    batchId: input.batchId,
    ...(input.state ? { state: input.state } : {}),
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.attemptId ? { attemptId: input.attemptId } : {}),
    ...(input.teammateId ? { teammateId: input.teammateId } : {}),
    ...(input.slot !== undefined ? { slot: input.slot } : {}),
    ...(input.retryCount !== undefined ? { retryCount: input.retryCount } : {}),
    ...(input.planHash ? { planHash: input.planHash } : {}),
    ...(input.commandId ? { commandId: input.commandId } : {}),
    ...(input.claimId ? { claimId: input.claimId } : {}),
    ...(input.receiptId ? { receiptId: input.receiptId } : {}),
    ...(input.leaseId ? { leaseId: input.leaseId } : {}),
    ...(input.protected !== undefined ? { protected: input.protected } : {}),
    ...(input.providerSessionId
      ? { providerSessionId: input.providerSessionId }
      : {}),
    ...(input.terminal !== undefined ? { terminal: input.terminal } : {}),
    ...(input.reason ? { reason: input.reason } : {}),
    ...(input.outcome ? { outcome: input.outcome } : {}),
    ...(input.payload ? { payload: input.payload } : {}),
  };
  const check = (events: readonly TeamworkEvent[]): void => {
    const projection = reduceCoordinationState(events);
    if (
      input.action === "historical_capacity_retired" &&
      (projection.invalidHistory.length || projection.lastSeq !== input.payload?.baseSeq)
    )
      throw new Error("Historical capacity preview changed before append");
    const proposed = {
      ...partial,
      seq: projection.lastSeq + 1,
      ts: new Date().toISOString(),
    } as CoordinationTeamworkEvent;
    const next = reduceCoordinationState([...events, proposed]);
    if (next.invalidHistory.length > projection.invalidHistory.length)
      throw new Error(
        `Coordination mutation rejected: ${next.invalidHistory.slice(projection.invalidHistory.length).join("; ")}`,
      );
  };
  return (await appendEvent(input.sessionId, partial, ref.project, check)) as CoordinationTeamworkEvent;
}

export interface ReadCoordinationStateInput {
  sessionId: string;
  batchId?: string;
  throughSeq?: number;
  scope?: TeamworkSessionScope;
  projectKey?: string;
  cwd?: string;
}

export async function readCoordinationState(
  input: ReadCoordinationStateInput,
): Promise<CoordinationProjection> {
  const ref = resolveTeamworkSession({
    sessionId: input.sessionId,
    ...(input.scope !== undefined ? { scope: input.scope } : {}),
    ...(input.projectKey !== undefined ? { projectKey: input.projectKey } : {}),
    ...(input.cwd !== undefined ? { cwd: input.cwd } : {}),
  });
  const events = await readTeamworkEvents(input.sessionId, ref.project);
  return reduceCoordinationState(events.filter(event =>
    (input.batchId === undefined || event.kind === "coordination" && event.batchId === input.batchId) &&
    (input.throughSeq === undefined || event.seq <= input.throughSeq)));
}
