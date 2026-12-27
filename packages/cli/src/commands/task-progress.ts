import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import type { Command } from "commander";
import { projectPythonArgv } from "../utils/python-command.js";

export interface TaskProgress {
  planning: number;
  in_progress: number;
  completed: number;
  cancelled: number;
  partial: boolean;
}

export function getTaskProgress(cwd = process.cwd()): TaskProgress {
  const progress: TaskProgress = {
    planning: 0,
    in_progress: 0,
    completed: 0,
    cancelled: 0,
    partial: false,
  };
  const tasksRoot = path.join(cwd, ".trellis", "tasks");

  if (
    fs.existsSync(
      path.join(cwd, ".trellis/.runtime/task-layout-transaction.json"),
    )
  ) {
    progress.partial = true;
    return progress;
  }

  const readEntries = (directory: string): fs.Dirent[] => {
    try {
      return fs.readdirSync(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT")
        progress.partial = true;
      return [];
    }
  };
  const names = new Set<string>();
  const countTask = (directory: string, expected: string): void => {
    const name = path.basename(directory);
    if (names.has(name)) progress.partial = true;
    names.add(name);
    try {
      const task: unknown = JSON.parse(
        fs.readFileSync(path.join(directory, "task.json"), "utf8"),
      );
      const status =
        typeof task === "object" && task !== null && !Array.isArray(task)
          ? (task as { status?: unknown }).status
          : undefined;
      if (status !== expected) progress.partial = true;
      if (status === "planning" || status === "in_progress") {
        const prd = path.join(directory, "prd.md");
        if (
          !fs.lstatSync(prd).isFile() ||
          fs.readFileSync(prd, "utf8").trim().length === 0
        ) {
          progress.partial = true;
        }
      }
      if (
        status === "planning" ||
        status === "in_progress" ||
        status === "completed" ||
        status === "cancelled"
      ) {
        progress[status] += 1;
      } else progress.partial = true;
    } catch {
      progress.partial = true;
    }
  };

  for (const status of readEntries(tasksRoot)) {
    if (status.isSymbolicLink()) {
      progress.partial = true;
      continue;
    }
    if (!status.isDirectory()) continue;
    if (
      !["planning", "in_progress", "completed", "cancelled"].includes(
        status.name,
      )
    ) {
      progress.partial = true;
      continue;
    }
    const statusDir = path.join(tasksRoot, status.name);
    for (const entry of readEntries(statusDir)) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) {
        progress.partial = true;
        continue;
      }
      if (status.name === "completed") {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(entry.name)) {
          progress.partial = true;
          continue;
        }
        const monthDir = path.join(statusDir, entry.name);
        for (const task of readEntries(monthDir)) {
          if (task.isDirectory() && !task.isSymbolicLink())
            countTask(path.join(monthDir, task.name), status.name);
          else progress.partial = true;
        }
      } else countTask(path.join(statusDir, entry.name), status.name);
    }
  }

  return progress;
}

export function taskProgress(options: { json?: boolean } = {}): void {
  const progress = getTaskProgress();
  if (options.json) {
    console.log(JSON.stringify(progress));
    return;
  }
  console.log(
    `${progress.planning}:${progress.in_progress}:${progress.completed}:${progress.cancelled}${progress.partial ? "?" : ""}`,
  );
}

export function registerTaskProgressCommand(program: Command): void {
  const task = program
    .command("task")
    .description("Trellis task status and delegation view");
  task
    .command("progress")
    .description("Summarize all four Trellis task lifecycle statuses")
    .option("--json", "output machine-readable JSON")
    .action(taskProgress);
  task
    .command("delegation")
    .description(
      "Read the current controller's delegation view, or explicitly archive a closed attempt",
    )
    .requiredOption("--thread <thread>", "Codex controller thread")
    .requiredOption("--server-id <id>", "Paseo daemon identity")
    .option("--activity", "read the version 2 controller activity projection")
    .option("--task <id>", "Exact child task for archive")
    .option("--archive <attempt>", "Exact accepted attempt to archive")
    .action(
      (opts: {
        thread: string;
        serverId: string;
        activity?: boolean;
        task?: string;
        archive?: string;
      }) => {
        if (Boolean(opts.task) !== Boolean(opts.archive))
          throw new Error("--task and --archive must be supplied together");
        if (opts.activity && opts.archive)
          throw new Error("--activity is read-only");
        if (!fs.existsSync(path.join(process.cwd(), ".trellis", "tasks"))) {
          if (opts.archive) throw new Error("No Trellis controller");
          console.log(
            JSON.stringify(
              opts.activity
                ? {
                    version: 2,
                    owner: opts.thread,
                    serverId: opts.serverId,
                    controller: null,
                    observedAt: Date.now(),
                    coverage: "complete",
                    more: false,
                    rows: [],
                  }
                : { version: 1, rows: [] },
            ),
          );
          return;
        }
        const entry = fileURLToPath(
          new URL("../templates/trellis/scripts/task.py", import.meta.url),
        );
        try {
          const [executable, ...prefix] = projectPythonArgv(process.cwd());
          const out = execFileSync(
            executable,
            [
              ...prefix,
              entry,
              "delegate-capsule",
              "--thread",
              opts.thread,
              "--server-id",
              opts.serverId,
              ...(opts.activity ? ["--view-version", "2"] : []),
              ...(opts.archive && opts.task
                ? ["--task", opts.task, "--archive", opts.archive]
                : []),
            ],
            {
              encoding: "utf8",
              timeout: opts.archive ? 125_000 : 3_000,
              maxBuffer: 256 * 1024,
            },
          );
          process.stdout.write(out);
        } catch (error) {
          process.stderr.write(
            `Trellis delegation view or archive unavailable; refresh before retrying: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          process.exitCode = 1;
        }
      },
    );
}
