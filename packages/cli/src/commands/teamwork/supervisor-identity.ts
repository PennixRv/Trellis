import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { readProcessIdentity } from "./process-identity.js";
import { readContextBytes } from "./context-loader.js";
import { workerFile } from "./store/paths.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";

export const supervisorIdentitySuffix = "supervisor-identity";
const launchIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

export function readSupervisorIdentity(
  sessionId: string,
  worker: string,
  project?: string,
):
  | {
      pid: number;
      configPath: string;
      launchId?: string;
      processIdentity?: string;
    }
  | undefined {
  const file = workerFile(sessionId, worker, supervisorIdentitySuffix, project);
  if (!fs.lstatSync(file, { throwIfNoEntry: false })) return undefined;
  const value: unknown = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(
      readContextBytes(file, path.dirname(file), [], 256 * 1024),
    ),
  );
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Cannot verify original supervisor identity");
  const proof = value as Record<string, unknown>;
  if (
    proof.schemaVersion !== 1 ||
    typeof proof.pid !== "number" ||
    !Number.isSafeInteger(proof.pid) ||
    proof.pid <= 0 ||
    proof.configPath !== workerFile(sessionId, worker, "config", project) ||
    (proof.launchId !== undefined &&
      (typeof proof.launchId !== "string" ||
        !launchIdPattern.test(proof.launchId))) ||
    (proof.processIdentity !== undefined &&
      (typeof proof.processIdentity !== "string" || !proof.processIdentity)) ||
    (proof.processIdentity === undefined && proof.launchId === undefined)
  )
    throw new Error("Cannot verify original supervisor identity");
  return proof as {
    pid: number;
    configPath: string;
    launchId?: string;
    processIdentity?: string;
  };
}

export function writeSupervisorIdentity(
  sessionId: string,
  worker: string,
  input: {
    pid: number;
    configPath: string;
    launchId?: string;
    project?: string;
  },
): void {
  if (!Number.isSafeInteger(input.pid) || input.pid <= 0)
    throw new Error("Invalid original supervisor PID");
  if (input.launchId !== undefined && !launchIdPattern.test(input.launchId))
    throw new Error("Invalid original supervisor launch identity");
  const processIdentity = readProcessIdentity(input.pid);
  writeFileAtomic(
    workerFile(sessionId, worker, supervisorIdentitySuffix, input.project),
    JSON.stringify({
      schemaVersion: 1,
      pid: input.pid,
      configPath: path.resolve(input.configPath),
      ...(input.launchId ? { launchId: input.launchId } : {}),
      ...(processIdentity ? { processIdentity } : {}),
    }),
    0o600,
  );
}

export function verifySupervisorProcess(
  pid: number,
  sessionId: string,
  worker: string,
  project?: string,
): boolean {
  if (process.platform === "win32" || !Number.isSafeInteger(pid) || pid <= 0)
    return false;
  try {
    const proof = readSupervisorIdentity(sessionId, worker, project);
    const config = workerFile(sessionId, worker, "config", project);
    if (
      proof?.pid !== pid ||
      (proof.processIdentity !== undefined &&
        readProcessIdentity(pid) !== proof.processIdentity)
    )
      return false;
    const command = execFileSync(
      "ps",
      ["-ww", "-p", String(pid), "-o", "command="],
      {
        encoding: "utf8",
        timeout: 1000,
        stdio: ["ignore", "pipe", "ignore"],
      },
    ).trim();
    const escaped = (text: string): string =>
      text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(
      `(?:^|\\s)teamwork\\s+__supervisor\\s+${escaped(sessionId)}\\s+${escaped(worker)}\\s+${escaped(config)}` +
        (typeof proof.launchId === "string"
          ? `\\s+${escaped(proof.launchId)}`
          : "") +
        "(?:\\s|$)",
    ).test(command);
  } catch {
    return false;
  }
}
