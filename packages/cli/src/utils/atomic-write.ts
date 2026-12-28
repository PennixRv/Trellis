import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

/**
 * Write a file atomically: stream into a temp file in the same directory,
 * then rename it over the target. A crash, Ctrl-C, or ENOSPC mid-write
 * leaves the original file intact (or absent) — never truncated or
 * half-written. The temp file shares the target's directory so the rename
 * stays on one filesystem and is therefore atomic.
 *
 * Recovery callers retain the prepared object once their publication callback
 * may have recorded it. Other failures clean only this call's temporary.
 */
export function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
  mode?: number,
  createOnly = false,
  beforePublish?: (stagedPath: string) => void,
  temporaryName?: string,
): void {
  const dir = path.dirname(filePath);
  if (
    temporaryName &&
    (path.basename(temporaryName) !== temporaryName ||
      temporaryName.includes("\\") ||
      !temporaryName.startsWith(`.${path.basename(filePath)}.`))
  )
    throw new Error(`Invalid atomic publication temporary: ${temporaryName}`);
  const tmp = path.join(
    dir,
    temporaryName ??
      `.${path.basename(filePath)}.${process.pid}.${randomUUID()}.tmp`,
  );
  let preparedByCall = false;
  let retainedByRecovery = false;
  try {
    fs.writeFileSync(tmp, data, { flag: "wx", mode });
    preparedByCall = true;
    if (mode !== undefined && process.platform !== "win32")
      fs.chmodSync(tmp, mode);
    if (beforePublish) {
      retainedByRecovery = true;
      beforePublish(tmp);
    }
    publishPreparedFile(tmp, filePath, createOnly);
  } catch (err) {
    if (
      !retainedByRecovery &&
      (preparedByCall || (err as NodeJS.ErrnoException).code !== "EEXIST")
    ) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // best-effort cleanup; surface the original write error
      }
    }
    throw err;
  }
}

/** Keep exclusive new-file publication identical on the first call and resume. */
export function publishPreparedFile(
  staged: string,
  filePath: string,
  createOnly = false,
): void {
  if (
    fs.realpathSync(path.dirname(staged)) !==
    fs.realpathSync(path.dirname(filePath))
  )
    throw new Error("Atomic publication must stay in the target directory");
  if (createOnly) {
    fs.linkSync(staged, filePath);
    fs.unlinkSync(staged);
  } else fs.renameSync(staged, filePath);
}
