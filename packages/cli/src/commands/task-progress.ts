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
      "Read the controller's delegation view; archive sessions in the native Paseo menu",
    )
    .requiredOption("--thread <thread>", "Codex controller thread")
    .requiredOption("--server-id <id>", "Paseo daemon identity")
    .option("--activity", "read the version 2 controller activity projection")
    .option("--history-page <number>", "read one activity history page")
    .option("--task <id>", "retired archive input; use the native Paseo menu")
    .option("--archive <attempt>", "retired input; no archive will be sent")
    .action(
      (opts: {
        thread: string;
        serverId: string;
        activity?: boolean;
        task?: string;
        archive?: string;
        historyPage?: string;
      }) => {
        if (opts.task || opts.archive)
          throw new Error(
            "Archive input is retired; use the native Paseo menu. No archive was sent.",
          );
        const historyPage =
          opts.historyPage === undefined ? undefined : Number(opts.historyPage);
        if (
          historyPage !== undefined &&
          (!opts.activity ||
            !Number.isSafeInteger(historyPage) ||
            historyPage < 1 ||
            historyPage > 10_000)
        )
          throw new Error(
            "--history-page requires --activity and a page from 1 to 10000",
          );
        try {
          if (
            !fs
              .statSync(path.join(process.cwd(), ".trellis", "tasks"))
              .isDirectory()
          )
            throw new Error("Trellis tasks path is not a directory");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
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
                    activeCoverage: "complete",
                    historyCoverage: "complete",
                    currentMore: false,
                    historyMore: false,
                    ...(historyPage === undefined ? {} : { historyPage }),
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
              ...(historyPage === undefined
                ? []
                : ["--history-page", String(historyPage)]),
            ],
            {
              encoding: "utf8",
              timeout: 3_000,
              maxBuffer: 256 * 1024,
            },
          );
          process.stdout.write(out);
        } catch (error) {
          process.stderr.write(
            `Trellis delegation view unavailable; refresh before retrying: ${error instanceof Error ? error.message : String(error)}\n`,
          );
          process.exitCode = 1;
        }
      },
    );
}
