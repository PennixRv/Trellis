import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";
import { withEvidenceWindow } from "../../src/commands/teamwork/evidence-window.js";
import {
  getTransactionPaths,
  withAblationProjectLock,
} from "../../src/utils/ablation-store.js";
import { projectPythonArgv } from "../../src/utils/python-command.js";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-evidence-window-"));
  fs.mkdirSync(path.join(root, ".trellis"));
  fs.mkdirSync(path.join(root, ".trellis/tasks"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it("requires the operator's current external-writer agreement before opening a window", async () => {
  let called = false;
  await expect(
    withEvidenceWindow(root, " ", async () => {
      called = true;
    }),
  ).rejects.toThrow("explicit, current");
  expect(called).toBe(false);
});

it("holds the existing project-maintenance owner throughout asynchronous cleanup and releases it on failure", async () => {
  await expect(
    withEvidenceWindow(root, "fixture exclusive window", async (assertHeld) => {
      await Promise.resolve();
      assertHeld();
      expect(() =>
        withAblationProjectLock(getTransactionPaths(root), () => undefined),
      ).toThrow("already in progress");
      throw new Error("cleanup failed");
    }),
  ).rejects.toThrow("cleanup failed");
  expect(
    withAblationProjectLock(getTransactionPaths(root), () => "released"),
  ).toBe("released");
});

it.skipIf(process.platform === "win32")(
  "holds and releases the same OS lock as native Task writers",
  async () => {
    const [python, ...prefix] = projectPythonArgv(root);
    const probe = (): number | null =>
      spawnSync(
        python,
        [
          ...prefix,
          "-c",
          [
            "import fcntl,sys",
            "handle=open(sys.argv[1],'a+b')",
            "try:",
            " fcntl.flock(handle,fcntl.LOCK_EX|fcntl.LOCK_NB)",
            "except BlockingIOError:",
            " sys.exit(2)",
          ].join("\n"),
          path.join(root, ".trellis/.runtime/task-layout.lock"),
        ],
        { encoding: "utf8" },
      ).status;
    await withEvidenceWindow(
      root,
      "fixture exclusive window",
      async (assertHeld) => {
        assertHeld();
        expect(probe()).toBe(2);
      },
    );
    expect(probe()).toBe(0);
  },
);
