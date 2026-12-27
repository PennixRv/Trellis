import fs from "node:fs";
import path from "node:path";

import { GLOBAL_PROJECT_KEY } from "@pennixrv/trellis-core/teamwork";
import { projectDir } from "./store/paths.js";
import { acquireLock, releaseLock, type LockHandle } from "./store/lock.js";

export interface ProviderSessionGuard {
  file: string;
  handle: LockHandle;
}

function physicalDirectories(directory: string): void {
  const absolute = path.resolve(directory);
  let current = path.parse(absolute).root;
  for (const segment of absolute.slice(current.length).split(path.sep)) {
    current = path.join(current, segment);
    const stat = fs.lstatSync(current, { throwIfNoEntry: false });
    if (stat && (!stat.isDirectory() || stat.isSymbolicLink()))
      throw new Error("Provider session guard cannot traverse a storage alias");
  }
}

export function providerSessionGuardPath(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))
    throw new Error(
      "Provider session guard requires an exact native Codex thread",
    );
  const directory = path.join(
    projectDir(GLOBAL_PROJECT_KEY),
    ".provider-thread-locks",
  );
  physicalDirectories(directory);
  return path.join(directory, `codex.${sessionId}.lock`);
}

/** Native Trellis entrants share this owner-local guard; external writers do not. */
export async function acquireProviderSessionGuard(
  sessionId: string,
): Promise<ProviderSessionGuard> {
  const file = providerSessionGuardPath(sessionId);
  const handle = await acquireLock(file, { maxWaitMs: 0, recoverStale: false });
  const guard = { file, handle };
  try {
    assertProviderSessionGuard(guard);
    return guard;
  } catch (error) {
    fs.closeSync(handle.fd);
    handle.closed = true;
    throw error;
  }
}

export function assertProviderSessionGuard(guard: ProviderSessionGuard): void {
  if (guard.handle.closed)
    throw new Error("Provider session guard changed its physical owner");
  physicalDirectories(path.dirname(guard.file));
  const owned = fs.fstatSync(guard.handle.fd);
  const current = fs.lstatSync(guard.file);
  if (
    !current.isFile() ||
    current.nlink !== 1 ||
    current.dev !== owned.dev ||
    current.ino !== owned.ino
  )
    throw new Error("Provider session guard changed its physical owner");
}

/** Call only after this provider scope is confirmed exited. */
export function releaseProviderSessionGuard(guard: ProviderSessionGuard): void {
  if (guard.handle.closed) return;
  assertProviderSessionGuard(guard);
  releaseLock(guard.file, guard.handle);
}
