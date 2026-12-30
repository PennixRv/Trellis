import { parseTeamworkEventKinds, readTeamworkEvents } from "./store/events.js";
import { buildInteractiveResult } from "./result.js";
import { resolveExistingTeamworkSession } from "./store/paths.js";
import {
  normalizeThreadKey,
  parseCsv,
  parseTeamworkSessionScope,
  parseThreadAction,
} from "./store/schema.js";
import { watchEvents, type WatchFilter } from "./store/watch.js";

export interface WaitOptions {
  as: string;
  timeoutMs?: number;
  from?: string;
  kind?: string;
  to?: string;
  scope?: string;
  thread?: string;
  action?: string;
  includeProgress?: boolean;
  inputSeq?: number;
  /** Wait until every agent in --from has produced a matching event. */
  all?: boolean;
  /** One normalized final result, including content validation and input identity. */
  json?: boolean;
}

const TIMEOUT_EXIT_CODE = 124;

export async function teamworkSessionWait(
  sessionId: string,
  opts: WaitOptions,
): Promise<void> {
  const ref = resolveExistingTeamworkSession(sessionId, {
    scope: parseTeamworkSessionScope(opts.scope),
  });
  const fromList = parseCsv(opts.from);
  const resultWorker = fromList?.[0];
  if (
    opts.inputSeq !== undefined &&
    (!opts.json || opts.inputSeq < 1 || !Number.isSafeInteger(opts.inputSeq))
  )
    throw new Error(
      "--input-seq requires --json and an exact positive input sequence",
    );
  if (
    opts.json &&
    (fromList?.length !== 1 ||
      opts.all ||
      opts.kind ||
      opts.thread ||
      opts.action ||
      opts.includeProgress)
  )
    throw new Error(
      "--json requires exactly one --from worker and no event-kind, thread, action, progress or --all filter",
    );

  if (opts.all && (!fromList || fromList.length === 0)) {
    throw new Error("--all requires --from <a,b,...>");
  }
  let expectedSpawnSeq: number | undefined;
  let expectedTurn: string | undefined;
  let interruptReplacement = false;
  if (opts.inputSeq !== undefined) {
    const initial = await readTeamworkEvents(sessionId, ref.project);
    const input = initial.find((event) => event.seq === opts.inputSeq);
    if (input?.kind !== "message" && input?.kind !== "interrupt_requested")
      throw new Error(
        "--input-seq must identify an original message or interrupt request",
      );
    if (
      input.kind === "message" &&
      input.to !== undefined &&
      !(Array.isArray(input.to) ? input.to : [input.to]).includes(
        resultWorker ?? "",
      )
    )
      throw new Error("--input-seq does not target this worker");
    expectedSpawnSeq =
      input.kind === "message"
        ? input.workerGenerations?.find(
            (target) => target.workerId === resultWorker,
          )?.spawnSeq
        : input.worker === resultWorker
          ? input.spawnSeq
          : undefined;
    if (input.kind === "interrupt_requested") {
      if (input.worker !== resultWorker)
        throw new Error("--input-seq does not target this worker");
      interruptReplacement = Boolean(input.message?.trim());
    }
    if (
      input.kind === "message" &&
      input.workerGenerations &&
      expectedSpawnSeq === undefined
    )
      throw new Error("--input-seq does not target this worker generation");
  }

  const filter: WatchFilter = {
    self: opts.as,
    from: opts.json ? undefined : fromList,
    kind: opts.json
      ? [
          "turn_started",
          "turn_finished",
          "interrupted",
          "done",
          "error",
          "killed",
        ]
      : parseTeamworkEventKinds(opts.kind),
    to: opts.to ?? opts.as, // default: broadcasts to me + explicit-to-me
    thread: opts.thread ? normalizeThreadKey(opts.thread) : undefined,
    action: opts.action ? parseThreadAction(opts.action) : undefined,
    includeProgress: opts.includeProgress,
  };

  const abort = new AbortController();
  const timer = opts.timeoutMs
    ? setTimeout(() => abort.abort(), opts.timeoutMs)
    : undefined;

  // --all: wait for one matching event from EACH named agent before returning.
  // Without --all: return on the first matching event (legacy semantics).
  const pending = opts.all ? new Set(fromList) : null;

  try {
    for await (const ev of watchEvents(sessionId, filter, {
      signal: abort.signal,
      project: ref.project,
      ...(opts.inputSeq !== undefined ? { sinceSeq: opts.inputSeq } : {}),
    })) {
      if (opts.json) {
        if (!resultWorker) throw new Error("Missing result worker");
        const worker = resultWorker;
        if (
          ev.by !== worker &&
          ev.by !== `supervisor:${worker}` &&
          ev.worker !== worker
        )
          continue;
        if (ev.kind === "turn_started") {
          if (
            ev.inputSeq === opts.inputSeq &&
            (expectedSpawnSeq === undefined || expectedSpawnSeq === ev.spawnSeq)
          ) {
            expectedSpawnSeq ??= ev.spawnSeq;
            expectedTurn = ev.turnId;
          }
          continue;
        }
        if (ev.kind === "done" && ev.processExit !== true) continue;
        if (
          opts.inputSeq !== undefined &&
          expectedSpawnSeq === undefined &&
          ev.processExit === true &&
          typeof ev.spawnSeq === "number"
        ) {
          const history = await readTeamworkEvents(sessionId, ref.project);
          const consumer = history.find(
            (event) =>
              event.kind === "turn_started" &&
              event.worker === worker &&
              event.inputSeq === opts.inputSeq,
          );
          const latest = [...history]
            .reverse()
            .find((event) => event.kind === "spawned" && event.as === worker);
          if (consumer?.kind === "turn_started") {
            expectedSpawnSeq = consumer.spawnSeq;
            expectedTurn = consumer.turnId;
          } else if (latest?.seq === ev.spawnSeq) {
            // Failure ends this observation, not the retained append-only backlog.
            expectedSpawnSeq = ev.spawnSeq;
          }
        }
        if (
          ev.kind === "interrupted" &&
          (opts.inputSeq === undefined ||
            ev.inputSeq !== opts.inputSeq ||
            (interruptReplacement &&
              (ev.outcome === "interrupted" || ev.outcome === "queued")))
        )
          continue;
        if (
          opts.inputSeq !== undefined &&
          ((ev.kind === "turn_finished" &&
            expectedTurn !== undefined &&
            ev.turnId !== expectedTurn) ||
            (ev.spawnSeq !== undefined &&
              expectedSpawnSeq !== undefined &&
              ev.spawnSeq !== expectedSpawnSeq) ||
            (ev.kind === "killed" && ev.processExit === false) ||
            (ev.inputSeq !== opts.inputSeq &&
              !(
                (ev.processExit === true || ev.notStarted === true) &&
                ((expectedSpawnSeq !== undefined &&
                  ev.spawnSeq === expectedSpawnSeq) ||
                  (expectedSpawnSeq === undefined &&
                    expectedTurn === undefined &&
                    ev.notStarted === true))
              )))
        )
          continue;
        const result = buildInteractiveResult(
          sessionId,
          worker,
          ev,
          await readTeamworkEvents(sessionId, ref.project),
        );
        if (opts.inputSeq !== undefined)
          result.association.inputSeq = opts.inputSeq;
        if (expectedTurn) result.association.turnId = expectedTurn;
        console.log(JSON.stringify(result));
        if (
          result.execution.status !== "completed" ||
          result.reports.some(
            (item) =>
              item.validation !== "passed" ||
              item.report?.status !== "complete",
          )
        )
          process.exitCode = 1;
        return;
      }
      console.log(JSON.stringify(ev));
      if (!pending) return;
      pending.delete(ev.by);
      if (pending.size === 0) return;
    }
    // Iterator ended without satisfying — timeout
    if (pending && pending.size > 0) {
      process.stderr.write(
        `timeout: still waiting on ${[...pending].join(",")}\n`,
      );
    }
    process.exitCode = TIMEOUT_EXIT_CODE;
    if (opts.json)
      console.log(
        JSON.stringify({
          schemaVersion: 1,
          kind: "trellis_result",
          mode: "interactive",
          association: {
            sessionId,
            worker: resultWorker,
            ...(opts.inputSeq !== undefined ? { inputSeq: opts.inputSeq } : {}),
          },
          execution: {
            status: "timeout",
            stopped: false,
            reason:
              "Wait deadline elapsed; the persistent worker remains owned by the session",
          },
          reports: [],
          semanticValidation: "not_run",
          disposition: "not_applicable",
        }),
      );
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** Parse a duration like "30s", "2m", "1h" into milliseconds. */
export function parseDuration(s: string | undefined): number | undefined {
  if (!s) return undefined;
  const m = /^(\d+)(ms|s|m|h)?$/.exec(s.trim());
  if (!m) {
    throw new Error(`Invalid duration: ${s} (use Ns / Nm / Nh / Nms)`);
  }
  const n = Number(m[1]);
  switch (m[2] ?? "s") {
    case "ms":
      return n;
    case "s":
      return n * 1000;
    case "m":
      return n * 60_000;
    case "h":
      return n * 3_600_000;
    default:
      return n * 1000;
  }
}
