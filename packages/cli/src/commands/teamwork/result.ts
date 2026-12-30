import { z } from "zod";
import type { TeamworkEvent } from "./store/events.js";

export const teammateContentSchema = z
  .object({
    schema_version: z.literal(2),
    status: z.enum(["complete", "blocked", "incomplete", "error"]),
    answer: z.string().trim().min(1).max(65536),
    evidence: z
      .array(
        z
          .object({
            id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/),
            locator: z.string().trim().min(1).max(4096),
            summary: z.string().trim().min(1).max(4096),
          })
          .strict(),
      )
      .min(1)
      .max(256),
    limitations: z.array(z.string().trim().min(1).max(4096)).max(128),
    unresolved: z.array(z.string().trim().min(1).max(4096)).max(128),
    deviations: z.array(z.string().trim().min(1).max(4096)).max(128),
  })
  .strict();

export type TeammateContent = z.infer<typeof teammateContentSchema>;

export interface TeamworkResult {
  schemaVersion: 1;
  kind: "trellis_result";
  mode: "interactive" | "batch";
  association: Record<string, string | number>;
  execution: {
    status: "completed" | "error" | "timeout" | "cancelled" | "uncertain";
    provider?: string;
    requestedModel?: string;
    reason?: string;
    stopped: boolean;
  };
  reports: {
    association: Record<string, string | number>;
    report: TeammateContent | null;
    validation: "passed" | "failed" | "legacy" | "not_run";
    error?: string;
    artifact?: { path: string; sha256: string };
    worklogPath?: string;
    disposition?:
      | "pending"
      | "accepted"
      | "rejected"
      | "execution_failed"
      | "unconfirmed"
      | "historical_retained";
  }[];
  attempts?: TeamworkResult["reports"];
  semanticValidation: "not_run" | "partial" | "passed" | "failed";
  disposition: string;
  diagnosticsPath?: string;
}

export function parseTeammateContent(text: string): TeammateContent {
  return teammateContentSchema.parse(JSON.parse(text) as unknown);
}

export function failedTeamworkResult(
  mode: TeamworkResult["mode"],
  association: TeamworkResult["association"],
  error: unknown,
  stopped = false,
): TeamworkResult {
  return {
    schemaVersion: 1,
    kind: "trellis_result",
    mode,
    association,
    execution: {
      status: "error",
      stopped,
      reason: error instanceof Error ? error.message : String(error),
    },
    reports: [],
    semanticValidation: "not_run",
    disposition: "unknown",
  };
}

/** Bound a persistent reply to its completed input, never another turn's text. */
export function buildInteractiveResult(
  sessionId: string,
  worker: string,
  terminal: TeamworkEvent,
  events: TeamworkEvent[],
): TeamworkResult {
  const result: TeamworkResult = {
    schemaVersion: 1,
    kind: "trellis_result",
    mode: "interactive",
    association: { sessionId, worker },
    execution: { status: "error", stopped: false },
    reports: [],
    semanticValidation: "not_run",
    disposition: "not_applicable",
  };
  if (typeof terminal.inputSeq === "number")
    result.association.inputSeq = terminal.inputSeq;
  if (typeof terminal.turnId === "string")
    result.association.turnId = terminal.turnId;
  if (
    terminal.kind !== "turn_finished" ||
    terminal.outcome !== "done" ||
    typeof terminal.inputSeq !== "number" ||
    typeof terminal.turnId !== "string"
  ) {
    result.execution.stopped =
      terminal.processExit === true || terminal.notStarted === true;
    result.execution.reason =
      terminal.kind === "error"
        ? terminal.message
        : terminal.kind === "killed"
          ? terminal.reason
          : terminal.kind === "interrupted"
            ? `Control request outcome: ${terminal.outcome}`
            : terminal.kind === "done" && terminal.processExit
              ? "Worker exited before turn completion"
              : "Turn did not finish successfully";
    if (terminal.kind === "killed")
      result.execution.status =
        terminal.processExit === false ? "uncertain" : "cancelled";
    return result;
  }
  result.execution.status = "completed";
  const { inputSeq, turnId } = terminal;
  result.association.inputSeq = inputSeq;
  result.association.turnId = turnId;
  const item: TeamworkResult["reports"][number] = {
    association: { worker, inputSeq, turnId },
    report: null,
    validation: "failed",
  };
  result.reports.push(item);
  const start = events.find(
    (event) =>
      event.kind === "turn_started" &&
      event.by === worker &&
      event.inputSeq === inputSeq &&
      event.turnId === turnId &&
      event.seq > inputSeq &&
      event.seq < terminal.seq,
  );
  const legacyStart =
    start &&
    start.spawnSeq === undefined &&
    terminal.spawnSeq === undefined &&
    !events.some(
      (other) =>
        other.kind === "message" &&
        other.by === worker &&
        other.seq > start.seq &&
        other.seq < terminal.seq &&
        (other.inputSeq !== undefined || other.turnId !== undefined),
    ) &&
    !events.some(
      (other) =>
        other.kind === "turn_started" &&
        other.by === worker &&
        other.seq > start.seq &&
        other.seq < terminal.seq,
    )
      ? start.seq
      : undefined;
  const message = events
    .filter(
      (event) =>
        event.kind === "message" &&
        event.by === worker &&
        event.to === undefined &&
        event.origin !== "cli" &&
        event.origin !== "api" &&
        (terminal.spawnSeq === undefined ||
          event.spawnSeq === terminal.spawnSeq) &&
        event.seq > inputSeq &&
        event.seq < terminal.seq &&
        ((event.turnId === turnId && event.inputSeq === inputSeq) ||
          (event.turnId === undefined &&
            legacyStart !== undefined &&
            event.seq > legacyStart)),
    )
    .pop();
  try {
    if (message?.kind !== "message")
      throw new Error("Completed turn has no matching reply");
    item.report = parseTeammateContent(message.text ?? "");
    item.validation = "passed";
  } catch (error) {
    item.error = error instanceof Error ? error.message : String(error);
  }
  return result;
}
