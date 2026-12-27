import { isScalar } from "yaml";
import { execFileSync, execSync } from "node:child_process";
import chalk from "chalk";
import {
  getPythonCommandForPlatform,
  setResolvedPythonCommand,
} from "../configurators/shared.js";
import {
  readProjectConfig,
  writeProjectConfigScalar,
} from "./project-config.js";

/** The native launcher accepts one executable, plus the Windows py -3 form. */
export function pythonArgv(command: string): [string, ...string[]] {
  if (command === "py -3") return ["py", "-3"];
  if (!command || command.includes("\0") || /[\r\n]/.test(command)) {
    throw new Error(
      "Python command must be a nonempty executable name or path",
    );
  }
  return [command];
}

export function projectPythonCommand(cwd: string): string | undefined {
  const { document } = readProjectConfig(cwd);
  const node = document.get("python_command", true);
  if (node === undefined) return undefined;
  if (
    !isScalar(node) ||
    typeof node.value !== "string" ||
    !node.value.trim() ||
    node.anchor ||
    node.tag
  ) {
    throw new Error(
      ".trellis/config.yaml python_command must be a nonempty string",
    );
  }
  const command = node.value;
  pythonArgv(command);
  if (
    command !== "py -3" &&
    (!/^[\p{L}\p{N}_./\\:-]+$/u.test(command) ||
      (process.platform !== "win32" && command.includes("\\")))
  ) {
    throw new Error(
      ".trellis/config.yaml python_command must be one executable name/path without spaces or shell syntax, or exactly py -3",
    );
  }
  return command;
}

export function projectPythonArgv(cwd: string): [string, ...string[]] {
  const override = process.env.TRELLIS_PYTHON_CMD?.trim();
  if (override) return pythonArgv(override);
  const command =
    projectPythonCommand(cwd) ?? getPythonCommandForPlatform(process.platform);
  return pythonArgv(command);
}

export function persistPythonCommand(cwd: string, command: string): void {
  if (process.env.TRELLIS_PYTHON_CMD?.trim()) return;
  const selected = projectPythonCommand(cwd);
  if (selected !== undefined) {
    if (selected !== command) {
      throw new Error(
        ".trellis/config.yaml python_command changed during initialization",
      );
    }
    return;
  }
  writeProjectConfigScalar(cwd, "python_command", command, true);
}

export function isSupportedPythonVersion(versionOutput: string): boolean {
  const match = /Python (\d+)\.(\d+)/.exec(versionOutput);
  if (!match) return false;
  const major = Number(match[1]);
  return major > 3 || (major === 3 && Number(match[2]) >= 9);
}

// Only fixed first-install candidates use the historical shell probe. Project
// values always become executable/argv data, never shell source.
function detectPythonVersion(
  command: string,
  projectValue = false,
): string | null | "sandbox-restricted" {
  try {
    if (projectValue) {
      const [executable, ...prefix] = pythonArgv(command);
      return execFileSync(executable, [...prefix, "--version"], {
        encoding: "utf-8",
        stdio: "pipe",
      }).trim();
    }
    return execSync(`${command} --version`, {
      encoding: "utf-8",
      stdio: "pipe",
    }).trim();
  } catch (error) {
    if (projectValue) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    return code === "EPERM" || code === "EACCES" ? "sandbox-restricted" : null;
  }
}

function sandboxNotice(command: string): string {
  console.warn(
    chalk.yellow(
      `⚠ Python version check skipped — sandboxed environment blocked ` +
        `child_process spawn (EPERM/EACCES). Assuming "${command}" is on ` +
        `PATH. If init fails later, re-run on the host or set ` +
        `TRELLIS_SKIP_PYTHON_CHECK=1.`,
    ),
  );
  return "version unknown (sandbox-restricted)";
}

export function requireSupportedPython(
  command: string,
  projectValue = false,
): string {
  if (process.env.TRELLIS_SKIP_PYTHON_CHECK === "1") {
    return "version check skipped (TRELLIS_SKIP_PYTHON_CHECK=1)";
  }
  const version = detectPythonVersion(command, projectValue);
  if (version === "sandbox-restricted") return sandboxNotice(command);
  if (!version) {
    throw new Error(
      `Python command "${command}" not found. Trellis init requires Python ≥ 3.9.`,
    );
  }
  if (!isSupportedPythonVersion(version)) {
    throw new Error(
      `${version} detected via "${command}", but Trellis init requires Python ≥ 3.9.`,
    );
  }
  return version;
}

/** Environment override > selected project value > original first-install probe. */
export function resolveSupportedPython(cwd = process.cwd()): {
  command: string;
  version: string;
} {
  const override = process.env.TRELLIS_PYTHON_CMD?.trim();
  if (override) {
    setResolvedPythonCommand(override);
    return { command: override, version: "set via TRELLIS_PYTHON_CMD" };
  }
  const project = projectPythonCommand(cwd);
  if (project !== undefined) {
    let version: string;
    try {
      version = requireSupportedPython(project, true);
    } catch (error) {
      throw new Error(
        `Selected .trellis/config.yaml python_command is unavailable; no fallback was attempted: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    // Forward slashes keep a Windows executable path valid inside JSON templates.
    setResolvedPythonCommand(
      process.platform === "win32" ? project.replaceAll("\\", "/") : project,
    );
    return { command: project, version };
  }
  if (process.env.TRELLIS_SKIP_PYTHON_CHECK === "1") {
    const command = getPythonCommandForPlatform(process.platform);
    setResolvedPythonCommand(command);
    return {
      command,
      version: "version check skipped (TRELLIS_SKIP_PYTHON_CHECK=1)",
    };
  }
  const candidates =
    process.platform === "win32"
      ? ["python", "python3", "py -3"]
      : ["python3", "python"];
  const failures: string[] = [];
  for (const command of candidates) {
    const probe = detectPythonVersion(command);
    if (probe === "sandbox-restricted") {
      setResolvedPythonCommand(command);
      return { command, version: sandboxNotice(command) };
    }
    if (!probe || !isSupportedPythonVersion(probe)) {
      failures.push(`${command}: ${probe ? `${probe} (< 3.9)` : "not found"}`);
      continue;
    }
    setResolvedPythonCommand(command);
    return { command, version: probe };
  }
  const installHint =
    process.platform === "win32"
      ? `Install Python ≥ 3.9 from https://www.python.org/downloads/windows/ — make sure ` +
        `"Add Python to PATH" is checked in the installer. Or, if Python is ` +
        `installed under a different name, set TRELLIS_PYTHON_CMD=<your-cmd> ` +
        `before re-running init (e.g. \`set TRELLIS_PYTHON_CMD=py -3\`).`
      : `Install Python ≥ 3.9 from https://www.python.org/downloads/ or via your ` +
        `package manager. Or set TRELLIS_PYTHON_CMD=<your-cmd> before re-running.`;
  throw new Error(
    `No supported Python command found. Tried: ${candidates.join(", ")}.\n` +
      `Probe results:\n  ${failures.join("\n  ")}\n\n` +
      `Trellis init requires Python ≥ 3.9. ${installHint}\n` +
      `Last-resort escape hatch: set TRELLIS_SKIP_PYTHON_CHECK=1 to skip the probe entirely.`,
  );
}
