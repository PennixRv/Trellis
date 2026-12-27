/**
 * File-based advisory lock primitive.
 *
 * Uses `open(path, "wx")` (O_EXCL) for atomic creation across processes —
 * works correctly on local POSIX filesystems and macOS APFS / Linux ext4.
 * NFS is not a supported target (`~/.trellis/teamwork` stores the event logs).
 *
 * Each lockfile stores the holder's pid for forensic + stale-lock recovery.
 * If a lock file exists but the owning pid is no longer alive, the next
 * `acquireLock` will steal it (log a warning).
 *
 * Usage:
 *   await withLock(lockPath, async () => { ... critical section ... });
 */

import fs from "node:fs";
import path from "node:path";

const DEFAULT_RETRY_INTERVAL_MS = 25;
const DEFAULT_MAX_WAIT_MS = 5000;

interface AcquireOptions {
  retryIntervalMs?: number;
  maxWaitMs?: number;
  /** Process exit alone cannot retire a provider thread's unknown execution. */
  recoverStale?: boolean;
  holder?: string;
}

export interface LockHandle {
  readonly fd: number;
  readonly holder: string;
  closed: boolean;
}

export async function acquireLock(
  lockFile: string,
  opts: AcquireOptions = {},
): Promise<LockHandle> {
  const interval = opts.retryIntervalMs ?? DEFAULT_RETRY_INTERVAL_MS;
  const deadline = Date.now() + (opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS);

  // Ensure dir exists
  fs.mkdirSync(path.dirname(lockFile), { recursive: true });

  while (true) {
    let fd: number | undefined;
    try {
      fd = fs.openSync(lockFile, "wx+", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
    }
    if (fd !== undefined) {
      try {
        const holder = opts.holder ?? String(process.pid);
        if (fs.writeSync(fd, holder) !== Buffer.byteLength(holder))
          throw new Error(
            `Incomplete Teamwork lock holder publication: ${lockFile}`,
          );
        if (!ownedLockFile(lockFile, fd))
          throw new Error(
            `Teamwork lock identity changed during acquisition: ${lockFile}`,
          );
      } catch (error) {
        try {
          unlinkOwnedLock(lockFile, fd);
        } finally {
          fs.closeSync(fd);
        }
        throw error;
      }
      return { fd, holder: opts.holder ?? String(process.pid), closed: false };
    }

    // Lock held — check liveness of the holding pid.
    if (opts.recoverStale !== false && (await checkAndStealStale(lockFile)))
      continue;

    if (Date.now() >= deadline) {
      throw new Error(
        `Failed to acquire lock ${lockFile} within ${opts.maxWaitMs ?? DEFAULT_MAX_WAIT_MS}ms`,
      );
    }
    await sleep(interval);
  }
}

export function releaseLock(lockFile: string, handle: LockHandle): void {
  if (handle.closed) return;
  handle.closed = true;
  try {
    const stat = fs.fstatSync(handle.fd);
    const bytes = Buffer.alloc(Buffer.byteLength(handle.holder));
    const count = fs.readSync(handle.fd, bytes, 0, bytes.length, 0);
    if (
      stat.size > bytes.length ||
      bytes.subarray(0, count).toString("utf8") !== handle.holder
    )
      throw new Error(`Teamwork lock identity changed; preserved ${lockFile}`);
    unlinkOwnedLock(lockFile, handle.fd);
  } finally {
    fs.closeSync(handle.fd);
  }
}

function unlinkOwnedLock(lockFile: string, fd: number): void {
  if (ownedLockFile(lockFile, fd)) fs.unlinkSync(lockFile);
}

function ownedLockFile(lockFile: string, fd: number): fs.Stats | undefined {
  const current = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (!current) return undefined;
  const owned = fs.fstatSync(fd);
  if (
    !current.isFile() ||
    current.nlink !== 1 ||
    current.dev !== owned.dev ||
    current.ino !== owned.ino
  )
    throw new Error(`Teamwork lock identity changed; preserved ${lockFile}`);
  return current;
}

export async function withLock<T>(
  lockFile: string,
  fn: () => Promise<T> | T,
  opts?: AcquireOptions,
): Promise<T> {
  const handle = await acquireLock(lockFile, opts);
  try {
    return await fn();
  } finally {
    releaseLock(lockFile, handle);
  }
}

async function checkAndStealStale(lockFile: string): Promise<boolean> {
  const recoveryFile = `${lockFile}.recovery`;
  let recoveryFd: number;
  try {
    recoveryFd = fs.openSync(recoveryFile, "wx");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "EEXIST") return false;
    throw error;
  }
  // Serialize stale recovery so a second reaper cannot unlink a new holder.
  try {
    return stealVerifiedDeadLock(lockFile);
  } finally {
    try {
      unlinkOwnedLock(recoveryFile, recoveryFd);
    } finally {
      fs.closeSync(recoveryFd);
    }
  }
}

function stealVerifiedDeadLock(lockFile: string): boolean {
  const prior = fs.lstatSync(lockFile, { throwIfNoEntry: false });
  if (!prior?.isFile() || prior.nlink !== 1 || prior.size > 64) return false;
  let fd: number;
  try {
    fd = fs.openSync(
      lockFile,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch {
    return false;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 64) return false;
    const content = fs.readFileSync(fd, "utf-8").trim();
    // An empty file may belong to a live holder between creation and PID write.
    if (!/^[1-9][0-9]*$/.test(content)) return false;
    const holderPid = Number(content);
    if (Number.isSafeInteger(holderPid) && !pidAlive(holderPid)) {
      const current = fs.fstatSync(fd);
      if (
        stat.size !== current.size ||
        stat.mtimeMs !== current.mtimeMs ||
        stat.ctimeMs !== current.ctimeMs
      )
        return false;
      unlinkOwnedLock(lockFile, fd);
      process.stderr.write(
        `[Teamwork Session lock] stale lock from dead pid ${holderPid} stolen at ${lockFile}\n`,
      );
      return true;
    }
  } catch {
    return false;
  } finally {
    fs.closeSync(fd);
  }
  return false;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
