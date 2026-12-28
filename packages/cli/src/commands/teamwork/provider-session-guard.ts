import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { isDeepStrictEqual } from "node:util";

import { GLOBAL_PROJECT_KEY } from "@pennixrv/trellis-core/teamwork";
import { projectDir } from "./store/paths.js";
import {
  acquireLock,
  releaseLock,
  withLock,
  type LockHandle,
} from "./store/lock.js";
import { processBirthGone, readProcessIdentity } from "./process-identity.js";

const text = z.string().min(1).max(4096);
const ownerSchema = z
  .object({
    kind: z.enum(["managed", "interactive"]),
    project: text,
    sessionId: text,
    workerId: text,
    batchId: text.optional(),
    attemptId: text.optional(),
    planHash: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    claimSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict()
  .refine(
    (owner) =>
      owner.kind !== "managed" ||
      !!(
        owner.batchId &&
        owner.attemptId &&
        owner.planHash &&
        owner.claimSha256
      ),
    "Managed provider guard requires its original attempt and claim",
  );
export type ProviderSessionOwner = z.infer<typeof ownerSchema>;
const recordSchema = z
  .object({
    schemaVersion: z.literal(1),
    token: z.uuid(),
    threadId: text,
    ownerPid: z.number().int().positive(),
    ownerIdentity: z
      .string()
      .regex(/^\d+:[a-f0-9-]{36}:\d+$/)
      .optional(),
    owner: ownerSchema,
  })
  .strict()
  .refine(
    (record) =>
      record.ownerIdentity === undefined ||
      record.ownerIdentity.startsWith(`${record.ownerPid}:`),
    "Provider guard birth identity does not match its owner PID",
  );

export interface ProviderSessionGuard {
  file: string;
  handle: LockHandle;
  record: z.infer<typeof recordSchema>;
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

function providerSessionGuardDirectory(): string {
  const directory = path.join(
    projectDir(GLOBAL_PROJECT_KEY),
    ".provider-thread-locks",
  );
  physicalDirectories(directory);
  return directory;
}

export function providerSessionGuardPath(sessionId: string): string {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId))
    throw new Error(
      "Provider session guard requires an exact native Codex thread",
    );
  const directory = providerSessionGuardDirectory();
  return path.join(directory, `codex.${sessionId}.lock`);
}

/** Native Trellis entrants share this owner-local guard; external writers do not. */
export async function acquireProviderSessionGuard(
  sessionId: string,
  owner: ProviderSessionOwner,
  token: string,
): Promise<ProviderSessionGuard> {
  const file = providerSessionGuardPath(sessionId);
  const ownerIdentity = readProcessIdentity(process.pid);
  const record = recordSchema.parse({
    schemaVersion: 1,
    token,
    threadId: sessionId,
    ownerPid: process.pid,
    owner,
    ...(ownerIdentity ? { ownerIdentity } : {}),
  });
  const holder = JSON.stringify(record) + "\n";
  if (Buffer.byteLength(holder) > 8192)
    throw new Error("Provider session guard exceeds 8192 bytes");
  const handle = await acquireLock(file, {
    maxWaitMs: 0,
    recoverStale: false,
    holder,
  });
  const guard = { file, handle, record };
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
    current.ino !== owned.ino ||
    owned.size !== Buffer.byteLength(guard.handle.holder)
  )
    throw new Error("Provider session guard changed its physical owner");
  const bytes = Buffer.alloc(owned.size);
  const read = fs.readSync(guard.handle.fd, bytes, 0, bytes.length, 0);
  if (read !== bytes.length || bytes.toString("utf8") !== guard.handle.holder)
    throw new Error(
      "Provider session guard changed its original attempt owner",
    );
}

/** Call only after this provider scope is confirmed exited. */
export function releaseProviderSessionGuard(guard: ProviderSessionGuard): void {
  if (guard.handle.closed) return;
  assertProviderSessionGuard(guard);
  releaseLock(guard.file, guard.handle);
}

export function readProviderSessionGuard(
  threadId: string,
): ProviderSessionGuard["record"] | undefined {
  const file = providerSessionGuardPath(threadId);
  let fd: number;
  try {
    fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 8192)
      throw new Error("Provider session guard is not a bounded original file");
    const bytes = Buffer.alloc(stat.size + 1);
    const count = fs.readSync(fd, bytes, 0, bytes.length, 0);
    const held = fs.fstatSync(fd);
    physicalDirectories(path.dirname(file));
    const current = fs.lstatSync(file);
    if (
      count !== stat.size ||
      !current.isFile() ||
      current.nlink !== 1 ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino ||
      held.size !== stat.size ||
      held.mtimeMs !== stat.mtimeMs ||
      held.ctimeMs !== stat.ctimeMs
    )
      throw new Error("Provider session guard changed during inspection");
    const record = recordSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, count),
        ),
      ),
    );
    if (record.threadId !== threadId)
      throw new Error("Provider session guard thread identity changed");
    return record;
  } finally {
    fs.closeSync(fd);
  }
}

/** A retained lease still needs its original session evidence, even after its owner died. */
export function providerSessionLeasesFor(
  project: string,
  sessionId: string,
): string[] {
  const directory = providerSessionGuardDirectory();
  let entries: fs.Dir;
  try {
    entries = fs.opendirSync(directory);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  const threads: string[] = [];
  let count = 0;
  try {
    for (let entry = entries.readSync(); entry; entry = entries.readSync()) {
      if (++count > 4096)
        throw new Error(
          "Native provider lease inventory exceeds 4096 entries; preserve session evidence",
        );
      if (/^codex\.[A-Za-z0-9_-]{1,128}\.lock\.recovery$/.test(entry.name))
        continue;
      const match = entry.name.match(/^codex\.([A-Za-z0-9_-]{1,128})\.lock$/);
      if (!match || !entry.isFile() || entry.isSymbolicLink())
        throw new Error(`Unknown native provider lease entry: ${entry.name}`);
      const record = readProviderSessionGuard(match[1]);
      if (
        record?.owner.project === project &&
        record.owner.sessionId === sessionId
      )
        threads.push(record.threadId);
    }
  } finally {
    entries.closeSync();
  }
  return threads.sort();
}

/** Caller must first verify the original scope exit; this retires only that exact lease. */
export async function retireProviderSessionGuard(input: {
  threadId: string;
  token: string;
  owner: ProviderSessionOwner;
  execute?: boolean;
}): Promise<"missing" | "ready" | "removed"> {
  const file = providerSessionGuardPath(input.threadId);
  return withLock(`${file}.recovery`, () => {
    const current = fs.lstatSync(file, { throwIfNoEntry: false });
    if (!current) return "missing";
    const fd = fs.openSync(
      file,
      fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
    );
    try {
      const stat = fs.fstatSync(fd);
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.size > 8192 ||
        current.dev !== stat.dev ||
        current.ino !== stat.ino
      )
        throw new Error(
          "Provider session recovery cannot verify the original physical guard",
        );
      const raw = Buffer.alloc(stat.size + 1);
      const count = fs.readSync(fd, raw, 0, raw.length, 0);
      const afterRead = fs.fstatSync(fd);
      if (
        count !== stat.size ||
        afterRead.size !== stat.size ||
        afterRead.mtimeMs !== stat.mtimeMs ||
        afterRead.ctimeMs !== stat.ctimeMs
      )
        throw new Error("Provider session guard changed during exact recovery");
      const record = recordSchema.parse(
        JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(
            raw.subarray(0, count),
          ),
        ),
      );
      if (
        record.threadId !== input.threadId ||
        record.token !== input.token ||
        !isDeepStrictEqual(record.owner, ownerSchema.parse(input.owner))
      )
        throw new Error(
          "Provider session guard belongs to another original attempt",
        );
      if (
        !record.ownerIdentity ||
        !processBirthGone(record.ownerPid, record.ownerIdentity)
      )
        throw new Error(
          "Provider session guard owner is still alive or unverified",
        );
      if (!input.execute) return "ready";
      physicalDirectories(path.dirname(file));
      const latest = fs.lstatSync(file);
      const held = fs.fstatSync(fd);
      if (
        !latest.isFile() ||
        latest.nlink !== 1 ||
        latest.dev !== stat.dev ||
        latest.ino !== stat.ino ||
        latest.size !== stat.size ||
        latest.mtimeMs !== stat.mtimeMs ||
        latest.ctimeMs !== stat.ctimeMs ||
        held.size !== stat.size ||
        held.mtimeMs !== stat.mtimeMs ||
        held.ctimeMs !== stat.ctimeMs
      )
        throw new Error("Provider session guard changed during exact recovery");
      fs.unlinkSync(file);
      return "removed";
    } finally {
      fs.closeSync(fd);
    }
  });
}
