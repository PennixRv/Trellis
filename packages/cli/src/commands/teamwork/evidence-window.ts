import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import {
  getTransactionPaths,
  loadAblationTransaction,
  loadUninstallRecovery,
  withAblationProjectLock,
} from "../../utils/ablation-store.js";
import { projectPythonArgv } from "../../utils/python-command.js";
import { safePath } from "./artifact.js";

/** Native locks coordinate known writers; the operator's agreement covers other writers. */
export async function withEvidenceWindow<T>(
  cwd: string,
  agreement: string,
  run: (assertHeld: () => void) => Promise<T>,
): Promise<T> {
  if (!agreement.trim() || agreement.length > 2048)
    throw new Error(
      "An explicit, current exclusive evidence-writer agreement is required",
    );
  return withAblationProjectLock(getTransactionPaths(cwd), async () => {
    if (loadAblationTransaction(cwd) || loadUninstallRecovery(cwd))
      throw new Error(
        "Project maintenance recovery is unresolved; finish its native recovery before evidence cleanup",
      );
    const trellis = path.join(cwd, ".trellis");
    const directory = fs.lstatSync(trellis, { throwIfNoEntry: false });
    if (directory && (!directory.isDirectory() || directory.isSymbolicLink()))
      throw new Error("Exclusive cleanup requires an original Task directory");
    const taskEntrypoints = [
      path.join(trellis, "tasks"),
      path.join(trellis, "scripts/task.py"),
    ];
    if (
      !taskEntrypoints.some((file) =>
        fs.lstatSync(file, { throwIfNoEntry: false }),
      )
    ) {
      const assertHeld = (): void => {
        const current = fs.lstatSync(trellis, { throwIfNoEntry: false });
        if (current && (!current.isDirectory() || current.isSymbolicLink()))
          throw new Error(
            "Native cleanup runtime was redirected during its exclusive window",
          );
        if (
          taskEntrypoints.some((file) =>
            fs.lstatSync(file, { throwIfNoEntry: false }),
          )
        )
          throw new Error(
            "A native Task entrypoint appeared during exclusive cleanup",
          );
      };
      const result = await run(assertHeld);
      assertHeld();
      return result;
    }
    safePath(cwd, ".trellis/.runtime/task-layout.lock");
    const [executable, ...prefix] = projectPythonArgv(cwd);
    const child = spawn(
      executable,
      [
        ...prefix,
        fileURLToPath(
          new URL(
            "../../templates/trellis/scripts/teamwork_cleanup_window.py",
            import.meta.url,
          ),
        ),
        cwd,
      ],
      { cwd, stdio: ["pipe", "pipe", "pipe"] },
    );
    let diagnostic = "";
    child.stderr.on("data", (data: Buffer) => {
      diagnostic = (diagnostic + data.toString("utf8")).slice(-8192);
    });
    let failure: Error | undefined;
    child.stdin.on("error", (error) => {
      failure = error;
    });
    const exited = new Promise<void>((resolve) => {
      child.once("error", (error) => {
        failure = error;
        resolve();
      });
      child.once("exit", (code) => {
        if (code !== 0)
          failure = new Error(
            diagnostic.trim() || "Native Task layout lock exited unexpectedly",
          );
        resolve();
      });
    });
    const lines = createInterface({ input: child.stdout });
    const ready = new Promise<boolean>((resolve) => {
      lines.once("line", (line) => resolve(line === "locked"));
      void exited.then(() => resolve(false));
    });
    const assertHeld = (): void => {
      if (failure || child.exitCode !== null || child.signalCode !== null)
        throw (
          failure ??
          new Error("Exclusive cleanup lost its native Task layout lock")
        );
    };
    let result: T;
    try {
      if (!(await ready))
        throw (
          failure ?? new Error("Cannot acquire the native Task layout lock")
        );
      assertHeld();
      result = await run(assertHeld);
      assertHeld();
    } finally {
      lines.close();
      child.stdin.end();
      await exited;
    }
    if (failure) throw failure;
    return result;
  });
}
