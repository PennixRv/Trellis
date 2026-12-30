import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import type { TeamworkPlan } from "./artifact.js";

export const MAX_FOREGROUND_WAIT_BYTES = 65_536;

/** A host guard projection, never a second scheduler or proof of process exit. */
export function foregroundWaitFile(
  cwd: string,
  plan: TeamworkPlan,
): string | undefined {
  const session = process.env.CODEX_THREAD_ID;
  if (!session) return undefined;
  return path.join(waitRoot(cwd), digest(session), waitName(plan));
}

function digest(value: string): string {
  return crypto.createHash("sha256").update(value).digest("hex");
}

function waitRoot(cwd: string): string {
  return path.join(cwd, ".trellis", ".runtime", "teamwork-waits");
}

function waitName(plan: TeamworkPlan): string {
  return `${digest(`${plan.sessionId}:${plan.batchId}`)}.json`;
}

/** A matching locator remains outstanding until the protected cleanup removes it. */
export function hasForegroundWait(cwd: string, plan: TeamworkPlan): boolean {
  const root = waitRoot(cwd);
  if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) return false;
  return fs
    .readdirSync(root, { withFileTypes: true })
    .some(
      (entry) =>
        entry.isDirectory() &&
        /^[a-f0-9]{64}$/.test(entry.name) &&
        fs.existsSync(path.join(root, entry.name, waitName(plan))),
    );
}

export function recordForegroundWait(
  cwd: string,
  plan: TeamworkPlan,
  location?: { planPath: string; taskRoot: string },
): void {
  const file = foregroundWaitFile(cwd, plan);
  if (!file) return;
  const payload = JSON.stringify({
    schemaVersion: 1,
    sessionId: plan.sessionId,
    batchId: plan.batchId,
    planHash: plan.planHash,
    ownerPid: process.pid,
    state: "waiting",
    ...(location
      ? {
          planPath: path.resolve(location.planPath),
          taskRoot: path.resolve(location.taskRoot),
          deadline: plan.deadline,
        }
      : {}),
  });
  if (Buffer.byteLength(payload, "utf8") > MAX_FOREGROUND_WAIT_BYTES)
    throw new Error(
      `Foreground wait locator exceeds ${MAX_FOREGROUND_WAIT_BYTES} bytes; no teammate input was dispatched`,
    );
  const relative = path.relative(cwd, path.dirname(file));
  let directory = cwd;
  for (const part of relative.split(path.sep)) {
    directory = path.join(directory, part);
    fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
    if (fs.lstatSync(directory).isSymbolicLink())
      throw new Error("Foreground wait projection must not traverse symlinks");
  }
  if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink())
    throw new Error("Invalid foreground wait projection");
  writeFileAtomic(file, payload);
}

export function clearForegroundWait(
  cwd: string,
  plan: TeamworkPlan,
  allowDamagedLocator = false,
): void {
  const root = waitRoot(cwd);
  if (!fs.existsSync(root) || fs.lstatSync(root).isSymbolicLink()) return;
  for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !/^[a-f0-9]{64}$/.test(entry.name)) continue;
    const directory = path.join(root, entry.name);
    for (const name of fs.readdirSync(directory)) {
      if (name !== waitName(plan)) continue;
      const file = path.join(directory, name);
      const stat = fs.lstatSync(file);
      if (
        !stat.isFile() ||
        stat.isSymbolicLink() ||
        stat.size > MAX_FOREGROUND_WAIT_BYTES
      )
        continue;
      let value: Record<string, unknown> | null;
      try {
        value = JSON.parse(fs.readFileSync(file, "utf8")) as Record<
          string,
          unknown
        > | null;
      } catch {
        if (allowDamagedLocator) fs.unlinkSync(file);
        continue;
      }
      const hasIdentity =
        value &&
        typeof value.sessionId === "string" &&
        typeof value.batchId === "string" &&
        typeof value.planHash === "string" &&
        /^[a-f0-9]{64}$/.test(value.planHash);
      if (
        (!hasIdentity && allowDamagedLocator) ||
        (value?.sessionId === plan.sessionId &&
          value.batchId === plan.batchId &&
          value.planHash === plan.planHash)
      )
        fs.unlinkSync(file);
    }
    try {
      fs.rmdirSync(directory);
    } catch (error) {
      if (
        !["ENOTEMPTY", "ENOENT", "EEXIST"].includes(
          (error as NodeJS.ErrnoException).code ?? "",
        )
      )
        throw error;
    }
  }
  if (hasForegroundWait(cwd, plan))
    throw new Error(
      "Foreground wait cleanup is incomplete; preserve the original plan and inspect its conflicting or unreadable locator before retrying native reconcile",
    );
}
