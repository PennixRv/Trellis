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
  beforePublish?: (staging: string) => void,
  stagingName?: string,
): void {
  let staging: string | undefined;
  let stagingCreated = false;
  let retainedByUpdate = false;
  try {
    fs.mkdirSync(path.dirname(directory), { recursive: true });
    if (
      stagingName &&
      (path.basename(stagingName) !== stagingName ||
        stagingName.includes("\\") ||
        !stagingName.startsWith(`.${path.basename(directory)}.preparing-`))
    )
      throw new Error(`Invalid native task staging name: ${stagingName}`);
    staging = stagingName
      ? path.join(path.dirname(directory), stagingName)
      : fs.mkdtempSync(
          path.join(
            path.dirname(directory),
            `.${path.basename(directory)}.preparing-`,
          ),
        );
    if (stagingName) fs.mkdirSync(staging, { mode: 0o700 });
    stagingCreated = true;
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
    publishPreparedTaskSkeleton(
      staging,
      directory,
      task.id,
      beforePublish &&
        ((prepared) => {
          retainedByUpdate = true;
          beforePublish(prepared);
        }),
    );
  } finally {
    if (
      stagingCreated &&
      !retainedByUpdate &&
      staging &&
      fs.existsSync(staging)
    )
      fs.rmSync(staging, { recursive: true, force: true });
  }
}

/** The update owner may resume only its already-proven native staging object. */
export function publishPreparedTaskSkeleton(
  staging: string,
  directory: string,
  identity: string,
  beforePublish?: (staging: string) => void,
): void {
  if (
    fs.realpathSync(path.dirname(staging)) !==
      fs.realpathSync(path.dirname(directory)) ||
    !path
      .basename(staging)
      .startsWith(`.${path.basename(directory)}.preparing-`)
  )
    throw new Error(`Invalid native task staging path: ${staging}`);
  assertCompleteTaskSkeleton(staging, identity);
  if (fs.lstatSync(directory, { throwIfNoEntry: false }))
    throw new Error(`Task appeared before skeleton publication: ${directory}`);
  beforePublish?.(staging);
  if (fs.lstatSync(directory, { throwIfNoEntry: false }))
    throw new Error(`Task appeared before skeleton publication: ${directory}`);
  fs.renameSync(staging, directory);
  assertCompleteTaskSkeleton(directory, identity);
}
