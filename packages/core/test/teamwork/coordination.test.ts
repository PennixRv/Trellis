import { describe, expect, it } from "vitest";

import {
  assertCoordinationTransition,
  canTransition,
  reduceCoordinationState,
  type TeamworkEvent,
} from "../../src/teamwork/index.js";

function event(seq: number, extra: Record<string, unknown>): TeamworkEvent {
  return {
    seq,
    ts: `2026-10-24T00:00:${String(seq).padStart(2, "0")}.000Z`,
    kind: "coordination",
    by: "main",
    ...extra,
  } as TeamworkEvent;
}

describe("coordination projection", () => {
  it.each(["attempt", "teammate"] as const)(
    "requires terminal delivery evidence for a fast %s report",
    (entity) => {
      const assigned = event(1, {
        entity,
        batchId: "batch",
        action: "state_transition",
        state: "ASSIGNED",
        assignmentId: "work",
        attemptId: "attempt",
        teammateId: "teammate",
      });
      const report = event(2, {
        entity,
        batchId: "batch",
        action: "state_transition",
        state: "REPORT_SUBMITTED",
        assignmentId: "work",
        attemptId: "attempt",
        teammateId: "teammate",
        terminal: true,
        payload: { reportSha256: "a".repeat(64) },
      });
      expect(reduceCoordinationState([assigned, report]).issues).toEqual([]);
      expect(
        reduceCoordinationState([
          assigned,
          { ...report, terminal: false } as TeamworkEvent,
        ]).issues,
      ).toEqual(["2: fast report lacks terminal delivery evidence"]);
      expect(
        reduceCoordinationState([
          assigned,
          { ...report, payload: {} } as TeamworkEvent,
        ]).issues,
      ).toEqual(["2: fast report lacks terminal delivery evidence"]);
    },
  );

  it("keeps the batch unresolved when only one attempt exit is confirmed", () => {
    const events = [
      event(1, {
        batchId: "batch",
        entity: "batch",
        action: "state_transition",
        state: "PREPARED",
      }),
      event(2, {
        batchId: "batch",
        entity: "batch",
        action: "reconciliation_required",
        reason: "Two unresolved attempts",
      }),
      event(3, {
        batchId: "batch",
        entity: "attempt",
        action: "reconciliation_resolved",
        attemptId: "attempt",
        reason: "Operator evidence for this attempt only",
        payload: { confirmedUnknownProcessExit: true, processStartSeq: null },
      }),
    ];
    expect(reduceCoordinationState(events).unresolvedBatchIds).toEqual([
      "batch",
    ]);
    expect(
      reduceCoordinationState([
        ...events,
        event(4, {
          batchId: "batch",
          entity: "batch",
          action: "reconciliation_resolved",
          reason: "Entire batch settled",
        }),
      ]).unresolvedBatchIds,
    ).toEqual([]);
  });

  it("allows matching review receipts without hiding an earlier conflicting review", () => {
    const accepted = [
      "QUEUED",
      "ASSIGNED",
      "EXECUTING",
      "REPORT_PENDING",
      "VALIDATING",
      "AWAITING_REVIEW",
      "ACCEPTED",
    ].map((state, index) =>
      event(index + 1, {
        action: "state_transition",
        entity: "assignment",
        batchId: "batch",
        assignmentId: "work",
        attemptId: "attempt",
        teammateId: "teammate",
        state,
        ...(state === "ACCEPTED"
          ? { payload: { reportSha256: "a".repeat(64) } }
          : {}),
      }),
    );
    const repeat = event(8, {
      action: "state_transition",
      entity: "assignment",
      batchId: "batch",
      assignmentId: "work",
      attemptId: "attempt",
      teammateId: "teammate",
      state: "ACCEPTED",
      payload: {
        reportSha256: "a".repeat(64),
        reason: "Repeated matching receipt",
      },
    });
    expect(reduceCoordinationState([...accepted, repeat]).issues).toEqual([]);
    const conflict = {
      ...repeat,
      seq: 9,
      payload: { reportSha256: "b".repeat(64) },
    } as TeamworkEvent;
    const state = reduceCoordinationState([
      ...accepted,
      conflict,
      { ...repeat, seq: 10 },
    ]);
    expect(state.invalidHistory).toEqual([
      expect.stringContaining("conflicting review identity"),
    ]);
    expect(state.assignments[0].state).toBe("ACCEPTED");
    expect(state.assignments[0].lastSeq).toBe(7);
    expect(
      reduceCoordinationState([
        ...accepted,
        {
          ...repeat,
          attemptId: "other-attempt",
          teammateId: "other-teammate",
        } as TeamworkEvent,
      ]).issues,
    ).toContain("8: invalid assignment transition ACCEPTED -> ACCEPTED");
  });

  it("preserves omitted immutable fields and rejects a conflicting identity without replacing it", () => {
    const state = reduceCoordinationState([
      event(1, {
        action: "state_transition",
        entity: "attempt",
        batchId: "batch",
        state: "ASSIGNED",
        attemptId: "attempt",
        assignmentId: "work",
        teammateId: "teammate",
        providerSessionId: "native",
        retryCount: 1,
      }),
      event(2, {
        action: "state_transition",
        entity: "attempt",
        batchId: "batch",
        state: "RUNNING",
        attemptId: "attempt",
      }),
      event(3, {
        action: "terminal_observed",
        entity: "attempt",
        batchId: "batch",
        attemptId: "attempt",
        teammateId: "other",
        terminal: true,
      }),
    ]);
    expect(state.attempts).toEqual([
      expect.objectContaining({
        attemptId: "attempt",
        assignmentId: "work",
        teammateId: "teammate",
        providerSessionId: "native",
        retryCount: 1,
        state: "RUNNING",
        lastSeq: 2,
      }),
    ]);
    expect(state.attempts[0]).not.toHaveProperty("terminal");
    expect(state.invalidHistory).toEqual([
      expect.stringMatching(/conflicting attempt identity/),
    ]);
  });

  it("accepts the approved batch, work, attempt and teammate paths", () => {
    const state = reduceCoordinationState([
      event(1, {
        action: "state_transition",
        entity: "batch",
        batchId: "b1",
        state: "PREPARED",
        planHash: "p1",
      }),
      event(2, {
        action: "state_transition",
        entity: "batch",
        batchId: "b1",
        state: "VALIDATING_PLAN",
      }),
      event(3, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "QUEUED",
      }),
      event(4, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "ASSIGNED",
        attemptId: "a1",
        teammateId: "t1",
        slot: 0,
      }),
      event(5, {
        action: "state_transition",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        state: "ASSIGNED",
        teammateId: "t1",
      }),
      event(6, {
        action: "state_transition",
        entity: "teammate",
        batchId: "b1",
        attemptId: "a1",
        teammateId: "t1",
        state: "ASSIGNED",
      }),
      event(7, {
        action: "lease_acquired",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        leaseId: "lease-1",
        protected: true,
      }),
    ]);

    expect(state.batches[0]).toMatchObject({
      batchId: "b1",
      state: "VALIDATING_PLAN",
      planHash: "p1",
    });
    expect(state.assignments[0]).toMatchObject({
      assignmentId: "w1",
      state: "ASSIGNED",
      slot: 0,
      attemptId: "a1",
      teammateId: "t1",
    });
    expect(state.attempts[0].state).toBe("ASSIGNED");
    expect(state.teammates[0].state).toBe("ASSIGNED");
    expect(state.leases[0]).toMatchObject({
      leaseId: "lease-1",
      protected: true,
    });
    expect(state.issues).toEqual([]);
  });

  it("settles queued assignments that stop before dispatch", () => {
    const state = reduceCoordinationState([
      event(1, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "QUEUED",
      }),
      event(2, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "FINAL_FAILED",
        payload: { reason: "batch cancelled", dispatched: false },
      }),
    ]);

    expect(canTransition("assignment", "QUEUED", "FINAL_FAILED")).toBe(true);
    expect(state.assignments[0]).toMatchObject({
      assignmentId: "w1",
      state: "FINAL_FAILED",
    });
    expect(state.issues).toEqual([]);
  });

  it("records invalid and late transitions without corrupting the projection", () => {
    const state = reduceCoordinationState([
      event(1, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "QUEUED",
      }),
      event(2, {
        action: "state_transition",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        state: "ACCEPTED",
      }),
      event(3, {
        action: "claim_created",
        entity: "assignment",
        batchId: "b1",
        assignmentId: "w1",
        claimId: "claim-1",
      }),
      event(4, {
        action: "command_issued",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        commandId: "cmd-1",
      }),
    ]);

    expect(state.assignments[0].state).toBe("QUEUED");
    expect(state.claims).toEqual(["claim-1"]);
    expect(state.commands).toEqual(["cmd-1"]);
    expect(state.issues).toHaveLength(1);
  });

  it("scopes projected work, attempts, teammates and leases to their batch", () => {
    const state = reduceCoordinationState([
      ...["b1", "b2"].flatMap((batchId, index) => {
        const seq = index * 10;
        return [
          event(seq + 1, {
            action: "state_transition",
            entity: "assignment",
            batchId,
            assignmentId: "w1",
            state: "QUEUED",
          }),
          event(seq + 2, {
            action: "state_transition",
            entity: "attempt",
            batchId,
            assignmentId: "w1",
            attemptId: "a1",
            teammateId: "t1",
            state: "ASSIGNED",
          }),
          event(seq + 3, {
            action: "state_transition",
            entity: "teammate",
            batchId,
            attemptId: "a1",
            teammateId: "t1",
            state: "ASSIGNED",
          }),
          event(seq + 4, {
            action: "lease_acquired",
            entity: "attempt",
            batchId,
            attemptId: "a1",
            leaseId: "lease-1",
            protected: true,
          }),
          ...(batchId === "b1"
            ? [
                event(seq + 5, {
                  action: "terminal_observed",
                  entity: "attempt",
                  batchId,
                  assignmentId: "w1",
                  attemptId: "a1",
                  teammateId: "t1",
                  terminal: true,
                }),
                event(seq + 6, {
                  action: "lease_released",
                  entity: "attempt",
                  batchId,
                  attemptId: "a1",
                  leaseId: "lease-1",
                }),
              ]
            : []),
        ];
      }),
    ]);

    expect(state.assignments).toHaveLength(2);
    expect(state.attempts).toHaveLength(2);
    expect(state.teammates).toHaveLength(2);
    expect(state.leases).toEqual([
      expect.objectContaining({
        batchId: "b2",
        leaseId: "lease-1",
        protected: true,
      }),
    ]);
    expect(
      state.attempts.find((attempt) => attempt.batchId === "b1")?.terminal,
    ).toBe(true);
    expect(
      state.attempts.find((attempt) => attempt.batchId === "b2")?.terminal,
    ).toBeUndefined();
    expect(
      state.teammates.find((teammate) => teammate.batchId === "b1")?.terminal,
    ).toBe(true);
    expect(
      state.teammates.find((teammate) => teammate.batchId === "b2")?.terminal,
    ).toBeUndefined();
    expect(state.issues).toEqual([]);
  });

  it("requires explicit retry and timeout paths", () => {
    expect(
      canTransition("attempt", "TIMEOUT_YIELDED", "WAITING_FOR_MAIN_COMMAND"),
    ).toBe(true);
    expect(canTransition("attempt", "TIMEOUT_YIELDED", "ASSIGNED")).toBe(false);
    expect(canTransition("assignment", "VALIDATING", "ASSIGNED")).toBe(true);
    expect(() =>
      assertCoordinationTransition("teammate", "FAILED", "RUNNING"),
    ).toThrow("invalid teammate transition");
  });

  it("deduplicates durable facts, preserves terminal separation, and carries host facts", () => {
    const state = reduceCoordinationState([
      event(1, {
        action: "state_transition",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        teammateId: "t1",
        state: "ASSIGNED",
        providerSessionId: "session-1",
      }),
      event(2, {
        action: "state_transition",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        teammateId: "t1",
        state: "RUNNING",
        providerSessionId: "session-1",
      }),
      event(3, {
        action: "state_transition",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        teammateId: "t1",
        state: "REPORT_SUBMITTED",
        providerSessionId: "session-1",
        terminal: true,
      }),
      event(4, {
        action: "state_transition",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        state: "RUNNING",
      }),
      event(5, {
        action: "claim_created",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        claimId: "claim-1",
      }),
      event(6, {
        action: "claim_created",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        claimId: "claim-1",
      }),
      event(7, {
        action: "command_issued",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        commandId: "command-1",
      }),
      event(8, {
        action: "command_issued",
        entity: "attempt",
        batchId: "b1",
        attemptId: "a1",
        commandId: "command-1",
      }),
      event(9, {
        action: "receipt_recorded",
        entity: "batch",
        batchId: "b1",
        receiptId: "receipt-1",
      }),
      event(10, {
        action: "receipt_recorded",
        entity: "batch",
        batchId: "b1",
        receiptId: "receipt-1",
      }),
      event(11, {
        action: "terminal_observed",
        entity: "attempt",
        batchId: "b1",
        assignmentId: "w1",
        attemptId: "a1",
        teammateId: "t1",
        providerSessionId: "session-1",
        terminal: true,
      }),
    ]);

    expect(state.attempts[0]).toMatchObject({
      state: "REPORT_SUBMITTED",
      providerSessionId: "session-1",
      terminal: true,
    });
    expect(state.issues).toContain(
      "4: invalid attempt transition REPORT_SUBMITTED -> RUNNING",
    );
    expect(state.claims).toEqual(["claim-1"]);
    expect(state.commands).toEqual(["command-1"]);
    expect(state.receipts).toEqual(["receipt-1"]);
  });
});
