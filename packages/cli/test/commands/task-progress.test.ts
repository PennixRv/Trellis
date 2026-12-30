import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Command } from "commander";
import { execFileSync } from "node:child_process";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  getTaskProgress,
  registerTaskProgressCommand,
} from "../../src/commands/task-progress.js";

vi.mock("node:child_process", { spy: true });

const temporaryDirectories: string[] = [];

afterEach(() => {
  for (const directory of temporaryDirectories.splice(0)) {
    fs.rmSync(directory, { recursive: true, force: true });
  }
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

function makeProject(): string {
  const directory = fs.mkdtempSync(
    path.join(os.tmpdir(), "trellis-task-progress-"),
  );
  temporaryDirectories.push(directory);
  fs.mkdirSync(path.join(directory, ".trellis", "tasks"), { recursive: true });
  return directory;
}

function writeTask(directory: string, status: string): void {
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(
    path.join(directory, "task.json"),
    JSON.stringify({ status }),
  );
  fs.writeFileSync(path.join(directory, "prd.md"), "# Task\n");
}

describe("task progress", () => {
  it("forwards activity history pages to the native Task owner", async () => {
    const project = makeProject();
    vi.spyOn(process, "cwd").mockReturnValue(project);
    vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.mocked(execFileSync).mockReturnValue('{"version":2,"rows":[]}');
    const program = new Command();
    registerTaskProgressCommand(program);
    await program.parseAsync([
      "node",
      "trellis",
      "task",
      "delegation",
      "--thread",
      "controller",
      "--server-id",
      "daemon",
      "--activity",
      "--history-page",
      "2",
    ]);
    expect(vi.mocked(execFileSync).mock.calls[0]?.[1]).toEqual(
      expect.arrayContaining(["--view-version", "2", "--history-page", "2"]),
    );
  });

  it.each(["0", "10001", "1.2", "unknown"])(
    "rejects invalid history page %s before native execution",
    async (page) => {
      const program = new Command();
      registerTaskProgressCommand(program);
      await expect(
        program.parseAsync([
          "node",
          "trellis",
          "task",
          "delegation",
          "--thread",
          "controller",
          "--server-id",
          "daemon",
          "--activity",
          "--history-page",
          page,
        ]),
      ).rejects.toThrow("--history-page requires");
      expect(execFileSync).not.toHaveBeenCalled();
    },
  );

  it.each([
    ["--task", "child"],
    ["--archive", "attempt"],
    ["--task", "child", "--archive", "attempt"],
  ])(
    "rejects retired archive inputs without a native side effect: %j",
    async (...retired) => {
      const project = makeProject();
      vi.spyOn(process, "cwd").mockReturnValue(project);
      const program = new Command();
      registerTaskProgressCommand(program);
      await expect(
        program.parseAsync([
          "node",
          "trellis",
          "task",
          "delegation",
          "--thread",
          "controller",
          "--server-id",
          "daemon",
          ...retired,
        ]),
      ).rejects.toThrow("Archive input is retired");
      expect(execFileSync).not.toHaveBeenCalled();
    },
  );

  it("does not present an inaccessible controller directory as complete empty activity", async () => {
    const project = makeProject();
    vi.spyOn(process, "cwd").mockReturnValue(project);
    vi.spyOn(fs, "statSync").mockImplementation(() => {
      throw Object.assign(new Error("access denied"), { code: "EACCES" });
    });
    const program = new Command();
    registerTaskProgressCommand(program);
    await expect(
      program.parseAsync([
        "node",
        "trellis",
        "task",
        "delegation",
        "--thread",
        "controller",
        "--server-id",
        "daemon",
        "--activity",
      ]),
    ).rejects.toThrow("access denied");
    expect(execFileSync).not.toHaveBeenCalled();
  });

  it("uses the saved project launcher for the native delegation call", async () => {
    const project = makeProject();
    fs.writeFileSync(
      path.join(project, ".trellis/config.yaml"),
      "python_command: py -3\n",
    );
    vi.spyOn(process, "cwd").mockReturnValue(project);
    const output = vi.spyOn(process.stdout, "write").mockReturnValue(true);
    vi.mocked(execFileSync).mockReturnValue('{"version":1,"rows":[]}');
    const program = new Command();
    registerTaskProgressCommand(program);
    await program.parseAsync([
      "node",
      "trellis",
      "task",
      "delegation",
      "--thread",
      "controller",
      "--server-id",
      "daemon",
    ]);
    expect(execFileSync).toHaveBeenCalledWith(
      "py",
      [
        "-3",
        expect.stringMatching(/task\.py$/),
        "delegate-capsule",
        "--thread",
        "controller",
        "--server-id",
        "daemon",
      ],
      { encoding: "utf8", timeout: 3000, maxBuffer: 256 * 1024 },
    );
    expect(output).toHaveBeenCalledWith('{"version":1,"rows":[]}');
  });

  it("counts all four lifecycle statuses across their prescribed directories", () => {
    const project = makeProject();
    writeTask(
      path.join(project, ".trellis", "tasks", "planning", "planned"),
      "planning",
    );
    writeTask(
      path.join(project, ".trellis", "tasks", "in_progress", "active"),
      "in_progress",
    );
    writeTask(
      path.join(project, ".trellis", "tasks", "cancelled", "withdrawn"),
      "cancelled",
    );
    writeTask(
      path.join(project, ".trellis", "tasks", "completed", "2026-10", "old"),
      "completed",
    );

    expect(getTaskProgress(project)).toEqual({
      planning: 1,
      in_progress: 1,
      completed: 1,
      cancelled: 1,
      partial: false,
    });
  });

  it("marks malformed and unknown task statuses partial without guessing", () => {
    const project = makeProject();
    const malformed = path.join(
      project,
      ".trellis",
      "tasks",
      "planning",
      "malformed",
    );
    fs.mkdirSync(malformed, { recursive: true });
    fs.writeFileSync(path.join(malformed, "task.json"), "{");
    writeTask(
      path.join(project, ".trellis", "tasks", "planning", "unknown"),
      "done",
    );

    expect(getTaskProgress(project)).toEqual({
      planning: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
      partial: true,
    });
  });

  it("marks a task directory without task.json as partial", () => {
    const project = makeProject();
    fs.mkdirSync(
      path.join(project, ".trellis", "tasks", "planning", "incomplete"),
      { recursive: true },
    );

    expect(getTaskProgress(project)).toEqual({
      planning: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
      partial: true,
    });
  });

  it("does not report a task.json-only skeleton as complete", () => {
    const project = makeProject();
    const task = path.join(project, ".trellis/tasks/planning/partial");
    writeTask(task, "planning");
    fs.unlinkSync(path.join(task, "prd.md"));
    expect(getTaskProgress(project).partial).toBe(true);
  });

  it("returns an empty count when the task directory does not exist", () => {
    const project = fs.mkdtempSync(
      path.join(os.tmpdir(), "trellis-task-progress-"),
    );
    temporaryDirectories.push(project);

    expect(getTaskProgress(project)).toEqual({
      planning: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
      partial: false,
    });
  });

  it("registers task progress with compact and JSON output", async () => {
    const project = makeProject();
    writeTask(
      path.join(project, ".trellis", "tasks", "in_progress", "active"),
      "in_progress",
    );
    vi.spyOn(process, "cwd").mockReturnValue(project);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const jsonProgram = new Command();
    registerTaskProgressCommand(jsonProgram);

    await jsonProgram.parseAsync([
      "node",
      "trellis",
      "task",
      "progress",
      "--json",
    ]);
    expect(JSON.parse(String(log.mock.calls[0][0]))).toEqual({
      planning: 0,
      in_progress: 1,
      completed: 0,
      cancelled: 0,
      partial: false,
    });

    log.mockClear();
    const textProgram = new Command();
    registerTaskProgressCommand(textProgram);
    await textProgram.parseAsync(["node", "trellis", "task", "progress"]);
    expect(log).toHaveBeenCalledWith("0:1:0:0");
  });

  it("reports legacy layouts and status mismatches as partial", () => {
    const project = makeProject();
    writeTask(
      path.join(project, ".trellis", "tasks", "archive", "2026-10", "old"),
      "completed",
    );
    writeTask(
      path.join(project, ".trellis", "tasks", "planning", "mismatch"),
      "cancelled",
    );
    expect(getTaskProgress(project)).toEqual({
      planning: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 1,
      partial: true,
    });
  });

  it("withholds counts while a layout transaction needs recovery", () => {
    const project = makeProject();
    writeTask(
      path.join(project, ".trellis", "tasks", "in_progress", "active"),
      "in_progress",
    );
    fs.mkdirSync(path.join(project, ".trellis", ".runtime"), {
      recursive: true,
    });
    fs.writeFileSync(
      path.join(
        project,
        ".trellis",
        ".runtime",
        "task-layout-transaction.json",
      ),
      "{}",
    );
    expect(getTaskProgress(project)).toEqual({
      planning: 0,
      in_progress: 0,
      completed: 0,
      cancelled: 0,
      partial: true,
    });
  });
});
