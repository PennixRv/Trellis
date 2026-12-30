import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { writeFileAtomic } from "../../utils/atomic-write.js";
import type { TeamworkPlan } from "./artifact.js";
import { assertSafeName } from "./store/paths.js";
import { projectPythonArgv } from "../../utils/python-command.js";

/** Publish the already serialized decision while the native phase/owner lock is held. */
export function publishTeamworkReview(
  taskRoot: string,
  plan: Pick<TeamworkPlan, "taskId" | "ownerGeneration">,
  staged: string,
  target: string,
): void {
  const root = teamworkTaskProject(taskRoot);
  if (!root) throw new Error("Teamwork review requires its owning project");
  const [executable, ...prefix] = projectPythonArgv(root);
  const result = spawnSync(
    executable,
    [
      ...prefix,
      fileURLToPath(
        new URL(
          "../../templates/trellis/scripts/teamwork_review.py",
          import.meta.url,
        ),
      ),
      path.relative(root, taskRoot),
      plan.taskId,
      String(plan.ownerGeneration ?? 0),
      staged,
      target,
    ],
    { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 65_536 },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `Teamwork review publication refused: ${result.error?.message ?? (result.stderr?.trim() || "native review publication failed")}`,
    );
}

/** Reuse the Task owner's accepted-byte and omission checks without a new candidate. */
export function verifyTeamworkTaskBasis(
  taskRoot: string,
  plan: Pick<
    TeamworkPlan,
    "taskId" | "phaseId" | "taskRouteRevision" | "inputRevision"
  >,
): void {
  const root = teamworkTaskProject(taskRoot);
  if (!root)
    throw new Error("Teamwork basis verification requires its owning project");
  const script = fileURLToPath(
    new URL("../../templates/trellis/scripts/task.py", import.meta.url),
  );
  const [executable, ...prefix] = projectPythonArgv(root);
  const result = spawnSync(
    executable,
    [...prefix, script, "phase", "verify", path.relative(root, taskRoot)],
    { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 65_536 },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `Teamwork task basis is not current: ${result.error?.message ?? (result.stderr?.trim() || "native basis verification failed")}`,
    );
  const value = JSON.parse(result.stdout) as Record<string, unknown>;
  if (
    value.status !== "ready" ||
    value.task_id !== plan.taskId ||
    value.current_phase_id !== plan.phaseId ||
    value.task_route_revision !== plan.taskRouteRevision ||
    value.input_revision !== plan.inputRevision
  )
    throw new Error(
      "Native basis verification returned another task phase or revision",
    );
}

export function teamworkTaskProject(taskRoot: string): string | undefined {
  const task = fs.realpathSync(taskRoot);
  for (
    let parent = path.dirname(task);
    parent !== path.dirname(parent);
    parent = path.dirname(parent)
  ) {
    if (
      path.basename(parent) === "tasks" &&
      path.basename(path.dirname(parent)) === ".trellis"
    )
      return path.dirname(path.dirname(parent));
  }
  return undefined;
}

/** Route only; the native layout lock verifies the terminal task before settlement. */
export function terminalTaskDirectory(taskRoot: string): boolean {
  const root = teamworkTaskProject(taskRoot);
  return (
    !!root &&
    /^(?:completed\/\d{4}-\d{2}|cancelled)\/[^/]+$/.test(
      path
        .relative(
          path.join(root, ".trellis", "tasks"),
          fs.realpathSync(taskRoot),
        )
        .split(path.sep)
        .join("/"),
    )
  );
}

/** Read the native ownership fence; the CLI does not interpret or write its records. */
export function teamworkOwnerGeneration(
  taskRoot: string,
  taskId: string,
): number {
  const root = teamworkTaskProject(taskRoot);
  if (!root) return 0;
  const runtime = path.join(root, ".trellis", ".runtime");
  if (
    !["task-ownership", "task-ownership-fences"].some((name) =>
      fs.lstatSync(path.join(runtime, name), { throwIfNoEntry: false }),
    )
  )
    return 0;
  const script = fileURLToPath(
    new URL("../../templates/trellis/scripts/task.py", import.meta.url),
  );
  const [executable, ...prefix] = projectPythonArgv(root);
  const result = spawnSync(
    executable,
    [
      ...prefix,
      script,
      "transfer",
      "status",
      "--require-current-owner",
      "--task-path",
      path.relative(root, fs.realpathSync(taskRoot)),
      "--task-id",
      taskId,
    ],
    { cwd: root, encoding: "utf8", timeout: 10_000, maxBuffer: 65_536 },
  );
  if (result.error || result.status !== 0)
    throw new Error(
      `Teamwork requires the current native task owner; check Task CLI transfer status: ${result.error?.message ?? (result.stderr?.trim() || "native owner check failed")}`,
    );
  const { generation } = JSON.parse(result.stdout);
  if (!Number.isSafeInteger(generation) || generation < 0)
    throw new Error("Cannot verify the native task owner generation");
  return generation;
}

export async function withHistoricalTeamworkOwner<T>(
  taskRoot: string,
  plan: TeamworkPlan,
  run: (
    generation: number,
    terminal?: { status: string; taskDigest: string },
    session?: string,
  ) => Promise<T>,
): Promise<T> {
  const root = teamworkTaskProject(taskRoot);
  if (!root || process.platform === "win32")
    throw new Error(
      "Historical settlement requires a native task and POSIX task layout locking",
    );
  const fd = fs.openSync(
    path.join(root, ".trellis", ".runtime", "task-layout.lock"),
    fs.constants.O_CREAT | fs.constants.O_RDWR | fs.constants.O_NOFOLLOW,
    0o600,
  );
  try {
    const [executable, ...prefix] = projectPythonArgv(root);
    const result = spawnSync(
      executable,
      [
        ...prefix,
        fileURLToPath(
          new URL(
            "../../templates/trellis/scripts/teamwork_historical_owner.py",
            import.meta.url,
          ),
        ),
        path.relative(root, fs.realpathSync(taskRoot)),
        plan.taskId,
        String(plan.ownerGeneration ?? 0),
      ],
      {
        cwd: root,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe", fd],
        timeout: 10_000,
        maxBuffer: 65_536,
      },
    );
    if (result.error || result.status !== 0)
      throw new Error(
        result.error?.message ??
          (result.stderr?.trim() ||
            "Cannot lock and verify the current native task owner"),
      );
    const { generation, terminal, session } = JSON.parse(result.stdout);
    if (terminalTaskDirectory(taskRoot)) {
      if (
        !terminal ||
        !["completed", "cancelled"].includes(terminal.status) ||
        !/^[a-f0-9]{64}$/.test(terminal.taskDigest) ||
        !session
      )
        throw new Error(
          "Cannot verify the terminal task for historical settlement",
        );
      return await run(plan.ownerGeneration ?? 0, terminal, session);
    }
    if (
      !Number.isSafeInteger(generation) ||
      generation <= (plan.ownerGeneration ?? 0)
    )
      throw new Error(
        "Cannot verify the historical settlement owner generation",
      );
    return await run(generation);
  } finally {
    fs.closeSync(fd);
  }
}

function taskHoldLocation(
  taskRoot: string,
  plan: TeamworkPlan,
):
  | {
      runtime: string;
      directory: string;
      name: string;
      taskRoot: string;
    }
  | undefined {
  const task = path.resolve(taskRoot);
  for (
    let parent = path.dirname(task);
    parent !== path.dirname(parent);
    parent = path.dirname(parent)
  ) {
    if (
      path.basename(parent) !== "tasks" ||
      path.basename(path.dirname(parent)) !== ".trellis"
    )
      continue;
    const runtime = path.join(path.dirname(parent), ".runtime");
    assertSafeName(plan.sessionId);
    assertSafeName(plan.batchId, "batch");
    return {
      runtime,
      directory: path.join(runtime, "teamwork-task-holds", plan.sessionId),
      name: `${plan.batchId}.json`,
      taskRoot: path.join(fs.realpathSync(parent), path.relative(parent, task)),
    };
  }
  return undefined;
}

/** A task-local dependency on durable batch settlement, not a PID or capacity lease. */
export function holdTaskRelocation(taskRoot: string, plan: TeamworkPlan): void {
  const location = taskHoldLocation(taskRoot, plan);
  if (!location) return;
  const { runtime, directory, name } = location;
  for (const folder of [runtime, path.dirname(directory), directory]) {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(folder).isSymbolicLink())
      throw new Error("Teamwork task hold must not traverse symlinks");
  }
  const file = path.join(directory, name);
  const payload = JSON.stringify({
    schemaVersion: 1,
    taskRoot: location.taskRoot,
    planHash: plan.planHash,
  });
  let created = false;
  try {
    writeFileAtomic(file, payload, 0o600, true);
    created = true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = fs.lstatSync(file);
    if (
      !stat.isFile() ||
      stat.size > 4096 ||
      fs.readFileSync(file, "utf8") !== payload
    )
      throw new Error("Teamwork task hold does not match the frozen plan");
  }
  // Relocation publishes the journal before rechecking holds. At least one
  // side sees the other before it moves the directory or starts work.
  if (fs.existsSync(path.join(runtime, "task-layout-transaction.json"))) {
    if (created) fs.unlinkSync(file);
    throw new Error(
      "Task relocation requires recovery before the Teamwork batch can start",
    );
  }
}

export function releaseTaskRelocation(
  taskRoot: string,
  plan: TeamworkPlan,
): void {
  const file = matchingTaskRelocationHold(taskRoot, plan);
  if (file) fs.unlinkSync(file);
}

export function matchingTaskRelocationHold(
  taskRoot: string,
  plan: TeamworkPlan,
): string | undefined {
  const location = taskHoldLocation(taskRoot, plan);
  if (!location) return;
  const file = path.join(location.directory, location.name);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return;
  for (const folder of [
    location.runtime,
    path.dirname(location.directory),
    location.directory,
  ]) {
    if (fs.lstatSync(folder).isSymbolicLink())
      throw new Error("Teamwork task hold must not traverse symlinks");
  }
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.size > 4096)
    throw new Error("Invalid Teamwork task hold");
  const expected = JSON.stringify({
    schemaVersion: 1,
    taskRoot: location.taskRoot,
    planHash: plan.planHash,
  });
  if (fs.readFileSync(file, "utf8") !== expected)
    throw new Error("Teamwork task hold does not match the frozen plan");
  return file;
}
