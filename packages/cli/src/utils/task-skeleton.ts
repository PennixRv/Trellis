import fs from "node:fs";
import path from "node:path";
import { FILE_NAMES } from "../constants/paths.js";
import { readManagedMarkdown } from "./managed-markdown.js";
import type { TaskJson } from "./task-json.js";

export function assertCompleteTaskSkeleton(
  directory: string,
  identity: string,
): void {
  try {
    const json = path.join(directory, FILE_NAMES.TASK_JSON);
    const prd = path.join(directory, FILE_NAMES.PRD);
    if (
      !fs.lstatSync(directory).isDirectory() ||
      !fs.lstatSync(json).isFile() ||
      !fs.lstatSync(prd).isFile()
    ) {
      throw new Error("Task skeleton must contain regular files");
    }
    const record = JSON.parse(readManagedMarkdown(json) ?? "") as TaskJson;
    if (
      record.id !== identity ||
      record.name !== identity ||
      !["planning", "in_progress", "completed", "cancelled"].includes(
        record.status,
      ) ||
      (readManagedMarkdown(prd) ?? "").trim().length === 0
    ) {
      throw new Error("Task skeleton identity or PRD is invalid");
    }
  } catch (error) {
    throw new Error(
      `Incomplete or invalid task skeleton: ${directory}; restore task.json/prd.md before retrying`,
      { cause: error },
    );
  }
}

/** Publish both native skeleton files together; never replace an existing task. */
export function publishTaskSkeleton(
  directory: string,
  task: TaskJson,
  prd: string,
): void {
  let staging: string | undefined;
  try {
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    staging = fs.mkdtempSync(
      path.join(
        path.dirname(directory),
        `.${path.basename(directory)}.preparing-`,
      ),
    );
    const json = JSON.stringify(task, null, 2);
    fs.writeFileSync(path.join(staging, FILE_NAMES.TASK_JSON), json, {
      encoding: "utf8",
      flag: "wx",
    });
    fs.writeFileSync(path.join(staging, FILE_NAMES.PRD), prd, {
      encoding: "utf8",
      flag: "wx",
    });
    if (
      fs.readFileSync(path.join(staging, FILE_NAMES.TASK_JSON), "utf8") !==
        json ||
      fs.readFileSync(path.join(staging, FILE_NAMES.PRD), "utf8") !== prd
    ) {
      throw new Error(`Task skeleton failed verification: ${task.id}`);
    }
    assertCompleteTaskSkeleton(staging, task.id);
    if (fs.lstatSync(directory, { throwIfNoEntry: false })) {
      throw new Error(
        `Task appeared before skeleton publication: ${directory}`,
      );
    }
    fs.renameSync(staging, directory);
    assertCompleteTaskSkeleton(directory, task.id);
  } finally {
    if (staging && fs.existsSync(staging))
      fs.rmSync(staging, { recursive: true, force: true });
  }
}
