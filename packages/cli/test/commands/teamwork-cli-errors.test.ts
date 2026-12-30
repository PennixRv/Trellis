import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { afterEach, beforeEach, expect, it } from "vitest";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-cli-error-"));
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it.each([{ args: [] }, { args: ["--reason", "   "] }])(
  "reports the missing reconciliation reason before reading a plan, without a raw stack (%#)",
  ({ args }) => {
    const result = spawnSync(
      process.execPath,
      [
        path.resolve(__dirname, "../../bin/trellis.js"),
        "teamwork",
        "reconcile",
        "missing.json",
        "--task",
        "missing",
        "--execute",
        ...args,
      ],
      {
        cwd: root,
        encoding: "utf8",
        env: { ...process.env, DEBUG: "", TRELLIS_DEBUG: "" },
      },
    );
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("--execute requires --reason <text>");
    expect(result.stderr).not.toMatch(
      /file:\/\/|at teamworkReconcile|UnhandledPromiseRejection|ENOENT/,
    );
    expect(result.stdout).toBe("");
  },
);
