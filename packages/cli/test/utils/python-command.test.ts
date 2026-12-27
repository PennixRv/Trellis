import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, execSync } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  persistPythonCommand,
  projectPythonArgv,
  projectPythonCommand,
  resolveSupportedPython,
} from "../../src/utils/python-command.js";
import {
  resetResolvedPythonCommand,
  resolvePlaceholders,
} from "../../src/configurators/shared.js";

vi.mock("node:child_process", () => ({
  execFileSync: vi.fn(),
  execSync: vi.fn(),
}));

describe("project Python selection", () => {
  let root: string;
  let file: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-python-command-"));
    fs.mkdirSync(path.join(root, ".trellis"));
    file = path.join(root, ".trellis/config.yaml");
    vi.mocked(execFileSync).mockReset();
    vi.mocked(execSync).mockReset();
    vi.stubEnv("TRELLIS_PYTHON_CMD", "");
    vi.stubEnv("TRELLIS_SKIP_PYTHON_CHECK", "");
    resetResolvedPythonCommand();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    resetResolvedPythonCommand();
    fs.rmSync(root, { recursive: true, force: true });
  });

  it("loads the project choice on a fresh invocation and probes it as argv", () => {
    fs.writeFileSync(file, "python_command: py -3 # Windows launcher\n");
    vi.mocked(execFileSync).mockReturnValue("Python 3.12.0");
    expect(resolveSupportedPython(root)).toEqual({
      command: "py -3",
      version: "Python 3.12.0",
    });
    expect(execFileSync).toHaveBeenCalledWith("py", ["-3", "--version"], {
      encoding: "utf-8",
      stdio: "pipe",
    });
    expect(execSync).not.toHaveBeenCalled();
    resetResolvedPythonCommand();
    expect(projectPythonArgv(root)).toEqual(["py", "-3"]);
  });

  it("never falls back after the selected project executable fails", () => {
    fs.writeFileSync(file, "python_command: /missing/python3\n");
    vi.mocked(execFileSync).mockImplementation(() => {
      throw new Error("missing");
    });
    expect(() => resolveSupportedPython(root)).toThrow(
      /python_command is unavailable; no fallback/,
    );
    expect(execSync).not.toHaveBeenCalled();
  });

  it("keeps Windows argv intact while rendering JSON-safe executable paths", () => {
    const platform = process.platform;
    Object.defineProperty(process, "platform", { value: "win32" });
    try {
      fs.writeFileSync(file, "python_command: C:\\Python\\python.exe\n");
      vi.mocked(execFileSync).mockReturnValue("Python 3.12.0");
      expect(resolveSupportedPython(root).command).toBe(
        "C:\\Python\\python.exe",
      );
      expect(projectPythonArgv(root)).toEqual(["C:\\Python\\python.exe"]);
      expect(
        JSON.parse(
          resolvePlaceholders('{"command":"{{PYTHON_CMD}} script.py"}'),
        ).command,
      ).toBe("C:/Python/python.exe script.py");
    } finally {
      Object.defineProperty(process, "platform", { value: platform });
    }
  });

  it.each([
    "python_command: []\n",
    "python_command: true\n",
    "python_command: ''\n",
    "python_command: python3 -c unsafe\n",
    "python_command: 'python3; printf unsafe'\n",
    "python_command: &cmd python3\n",
  ])("rejects invalid project data without spawning: %j", (content) => {
    fs.writeFileSync(file, content);
    expect(() => resolveSupportedPython(root)).toThrow(/python_command/);
    expect(execFileSync).not.toHaveBeenCalled();
    expect(execSync).not.toHaveBeenCalled();
  });

  it("keeps a trusted environment override invocation-local", () => {
    const before = "python_command: python3\nunknown: keep\n";
    fs.writeFileSync(file, before);
    vi.stubEnv("TRELLIS_PYTHON_CMD", "py -3.12");
    expect(resolveSupportedPython(root).command).toBe("py -3.12");
    persistPythonCommand(root, "py -3.12");
    expect(fs.readFileSync(file, "utf8")).toBe(before);
    expect(execFileSync).not.toHaveBeenCalled();
    vi.stubEnv("TRELLIS_PYTHON_CMD", "");
    expect(projectPythonCommand(root)).toBe("python3");
  });

  it("persists a first choice without mutating unknown fields or later drift", () => {
    fs.writeFileSync(file, "unknown: keep\r\n");
    persistPythonCommand(root, "python3");
    expect(fs.readFileSync(file, "utf8")).toBe(
      "unknown: keep\r\npython_command: python3\r\n",
    );
    expect(() => persistPythonCommand(root, "python")).toThrow(
      /changed during initialization/,
    );
    expect(projectPythonCommand(root)).toBe("python3");
  });

  it("does not borrow the previous project's module cache when no choice exists", () => {
    fs.writeFileSync(file, "python_command: py -3\n");
    vi.stubEnv("TRELLIS_SKIP_PYTHON_CHECK", "1");
    resolveSupportedPython(root);
    fs.writeFileSync(file, "unknown: keep\n");
    expect(projectPythonArgv(root)).toEqual([
      process.platform === "win32" ? "python" : "python3",
    ]);
  });
});
