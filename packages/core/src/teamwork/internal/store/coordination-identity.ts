import { isDeepStrictEqual } from "node:util";

import type { TeamworkEvent } from "./events.js";

interface Identity {
  [field: string]: string | number | undefined;
  assignmentId?: string;
  attemptId?: string;
  teammateId?: string;
  providerSessionId?: string;
  planHash?: string;
  retryCount?: number;
}

function factBody(event: TeamworkEvent): Record<string, unknown> {
  const { seq: _seq, ts: _ts, idempotencyKey: _key, ...body } = event;
  return body;
}

/** Immutable domain identities survive omitted fields and different transport keys. */
export function createCoordinationIdentityGuard(): (
  event: TeamworkEvent,
) => TeamworkEvent | undefined {
  const identities = new Map<string, Identity>();
  const facts = new Map<string, TeamworkEvent>();
  return (event) => {
    if (
      event.kind !== "coordination" &&
      !(event.kind === "session_bound" && event.batchId !== undefined)
    )
      return undefined;
    const batchId = event.batchId;
    if (batchId === undefined) return undefined;
    const key = (kind: string, id: string): string =>
      JSON.stringify([batchId, kind, id]);
    let attemptId = event.attemptId;
    let teammateId =
      event.kind === "coordination" ? event.teammateId : event.worker;
    let providerSessionId =
      event.kind === "coordination" ? event.providerSessionId : event.sessionId;
    if (teammateId)
      attemptId ??= identities.get(key("teammate", teammateId))?.attemptId;
    if (attemptId)
      teammateId ??= identities.get(key("attempt", attemptId))?.teammateId;
    providerSessionId ??=
      (teammateId
        ? identities.get(key("teammate", teammateId))?.providerSessionId
        : undefined) ??
      (attemptId
        ? identities.get(key("attempt", attemptId))?.providerSessionId
        : undefined);
    if (
      event.kind === "coordination" &&
      (event.action === "provider_turn_intent" ||
        event.action === "provider_turn_started" ||
        event.action === "provider_turn_completed") &&
      typeof event.payload?.threadId === "string"
    ) {
      if (
        providerSessionId !== undefined &&
        providerSessionId !== event.payload.threadId
      )
        throw new Error(
          "provider turn conflicts with its attempt's native session identity",
        );
      providerSessionId = event.payload.threadId;
    }

    const pending = new Map<string, Identity>();
    const bind = (kind: string, id: string, fields: Identity): void => {
      const address = key(kind, id);
      const prior = identities.get(address) ?? {};
      const next = { ...prior };
      for (const field of Object.keys(fields)) {
        const value = fields[field];
        if (value === undefined) continue;
        if (prior[field] !== undefined && prior[field] !== value)
          throw new Error(`conflicting ${kind} identity ${id}: ${field}`);
        next[field] = value;
      }
      pending.set(address, next);
    };
    if (event.kind === "coordination")
      bind("batch", batchId, { planHash: event.planHash });
    if (attemptId)
      bind("attempt", attemptId, {
        assignmentId:
          event.kind === "coordination" ? event.assignmentId : undefined,
        teammateId,
        providerSessionId,
        retryCount:
          event.kind === "coordination" ? event.retryCount : undefined,
      });
    if (teammateId)
      bind("teammate", teammateId, { attemptId, providerSessionId });
    if (
      event.kind === "coordination" &&
      attemptId &&
      (event.action === "provider_turn_intent" ||
        event.action === "provider_turn_started" ||
        event.action === "provider_turn_completed")
    ) {
      const fields: Identity = {};
      for (const field of [
        "connectionId",
        "threadId",
        "turnId",
        "requestId",
        "inputSha256",
        "providerGuardToken",
        "configurationSha256",
        "executableIdentity",
        "previousAssignmentId",
        "previousAttemptId",
        "previousTeammateId",
        "previousTurnId",
      ] as const) {
        const value = event.payload?.[field];
        if (typeof value === "string" || typeof value === "number")
          fields[field] = value;
      }
      bind("provider-turn", attemptId, fields);
    }
    if (
      event.kind === "coordination" &&
      event.entity === "assignment" &&
      event.action === "state_transition" &&
      (event.state === "ACCEPTED" || event.state === "FINAL_FAILED") &&
      event.assignmentId &&
      attemptId &&
      typeof event.payload?.reportSha256 === "string"
    )
      bind("review", attemptId, {
        assignmentId: event.assignmentId,
        teammateId,
        state: event.state,
        reportSha256: event.payload.reportSha256,
        planHash:
          typeof event.payload.planHash === "string"
            ? event.payload.planHash
            : undefined,
        acceptance:
          event.payload.acceptance === undefined
            ? undefined
            : JSON.stringify(event.payload.acceptance),
      });

    let factKey: string | undefined;
    if (event.kind === "coordination") {
      const id =
        event.action === "claim_created"
          ? event.claimId
          : event.action === "command_issued"
            ? event.commandId
            : event.action === "receipt_recorded"
              ? event.receiptId
              : event.action === "process_started" ||
                  event.action === "process_exited" ||
                  event.action === "provider_turn_intent" ||
                  event.action === "provider_turn_started" ||
                  event.action === "provider_turn_completed" ||
                  event.action === "execution_started" ||
                  (event.action === "reconciliation_resolved" &&
                    event.entity === "attempt" &&
                    event.payload?.confirmedUnknownProcessExit === true)
                ? event.attemptId
                : undefined;
      if (id) factKey = key(event.action, id);
    }
    const previous = factKey === undefined ? undefined : facts.get(factKey);
    if (previous && !isDeepStrictEqual(factBody(previous), factBody(event)))
      throw new Error(`conflicting coordination fact identity ${factKey}`);
    for (const [address, identity] of pending)
      identities.set(address, identity);
    if (factKey && !previous) facts.set(factKey, event);
    return previous;
  };
}
