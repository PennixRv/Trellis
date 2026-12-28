import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";

import { z } from "zod";

import { writeFileAtomic } from "../../utils/atomic-write.js";
import { assertSafeName } from "./store/paths.js";
import { readProcessIdentity } from "./process-identity.js";

const schema = z
  .object({
    schemaVersion: z.literal(1),
    sessionId: z.string().min(1),
    batchId: z.string().min(1),
    planHash: z.string().regex(/^[a-f0-9]{64}$/),
    capacity: z.number().int().min(1).max(32),
    ownerPid: z.number().int().positive(),
    ownerIdentity: z
      .string()
      .regex(/^\d+:[a-f0-9-]+:\d+$/)
      .optional(),
    remaining: z.number().int().min(0).max(32).optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.remaining === undefined || value.remaining <= value.capacity,
  );
export type BatchReservation = z.infer<typeof schema>;

export function batchOwnerState(
  reservation: BatchReservation,
): "alive" | "exited" | "unknown" {
  try {
    process.kill(reservation.ownerPid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH"
      ? "exited"
      : "unknown";
  }
  const current = readProcessIdentity(reservation.ownerPid);
  if (!reservation.ownerIdentity || !current) return "unknown";
  return current === reservation.ownerIdentity ? "alive" : "exited";
}

export function batchReservationPath(
  bucket: string,
  sessionId: string,
  batchId: string,
): string {
  assertSafeName(sessionId);
  assertSafeName(batchId, "batch");
  const key = createHash("sha256")
    .update(JSON.stringify([sessionId, batchId]))
    .digest("hex");
  return path.join(bucket, `.${key}.batch-reservation.json`);
}

function legacyPath(
  bucket: string,
  sessionId: string,
  batchId: string,
): string {
  return path.join(bucket, `.${sessionId}.${batchId}.batch-reservation.json`);
}

function readReservation(
  bucket: string,
  file: string,
  legacyProbe = false,
): BatchReservation | undefined {
  try {
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > 4096)
      throw new Error(`invalid batch capacity reservation: ${file}`);
    const value = schema.parse(JSON.parse(fs.readFileSync(file, "utf8")));
    if (
      batchReservationPath(bucket, value.sessionId, value.batchId) !== file &&
      legacyPath(bucket, value.sessionId, value.batchId) !== file
    )
      throw new Error(`batch capacity reservation identity mismatch: ${file}`);
    return value;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || (legacyProbe && code === "ENAMETOOLONG")) {
      return undefined;
    }
    throw error;
  }
}

export function findBatchReservation(
  bucket: string,
  sessionId: string,
  batchId: string,
): { file: string; value: BatchReservation } | undefined {
  const files = [
    batchReservationPath(bucket, sessionId, batchId),
    legacyPath(bucket, sessionId, batchId),
  ];
  const matches = files.flatMap((file, index) => {
    const value = readReservation(bucket, file, index === 1);
    return value?.sessionId === sessionId && value.batchId === batchId
      ? [{ file, value }]
      : [];
  });
  if (matches.length > 1)
    throw new Error("Duplicate batch capacity reservation");
  return matches[0];
}

/** Dead coordinators do not prove that their provider processes stopped. */
export function readBatchReservations(
  bucket: string,
  onInvalid?: () => void,
): BatchReservation[] {
  if (!fs.existsSync(bucket)) return [];
  const seen = new Set<string>();
  return fs
    .readdirSync(bucket)
    .filter((name) => name.endsWith(".batch-reservation.json"))
    .flatMap((name) => {
      const file = path.join(bucket, name);
      let value: BatchReservation | undefined;
      try {
        value = readReservation(bucket, file);
      } catch (error) {
        if (!onInvalid) throw error;
        onInvalid();
        return [];
      }
      if (!value) return [];
      const key = batchReservationPath(bucket, value.sessionId, value.batchId);
      if (seen.has(key) && onInvalid) {
        onInvalid();
        return [];
      }
      if (seen.has(key))
        throw new Error("Duplicate batch capacity reservation");
      seen.add(key);
      return [value];
    });
}

export function writeBatchReservation(
  bucket: string,
  reservation: BatchReservation,
): void {
  const value = schema.parse(reservation);
  writeFileAtomic(
    findBatchReservation(bucket, value.sessionId, value.batchId)?.file ??
      batchReservationPath(bucket, value.sessionId, value.batchId),
    JSON.stringify(value),
  );
}
