import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { readJsonlTail } from "./jsonl-tail.js";

/** Parse the sidecar file content. Returns null on missing / non-integer. */
function parseSidecar(text: string): number | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  // Reject leading +/-/0x/whitespace permutations; require pure digits.
  if (!/^[0-9]+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

async function readSidecar(sidecarPath: string): Promise<number | null> {
  if (!fs.existsSync(sidecarPath)) return null;
  try {
    const text = await fsp.readFile(sidecarPath, "utf-8");
    return parseSidecar(text);
  } catch {
    return null;
  }
}

/** Read the newest recoverable sequence without loading the full history. */
async function readLastJsonlSeq(jsonlPath: string): Promise<number> {
  if (!fs.existsSync(jsonlPath)) return 0;
  let hasContent = false;
  for await (const { text } of readJsonlTail(jsonlPath)) {
    if (!text.trim()) continue;
    hasContent = true;
    try {
      const parsed = JSON.parse(text) as { seq?: number };
      if (Number.isSafeInteger(parsed?.seq) && (parsed.seq ?? 0) > 0)
        return parsed.seq as number;
    } catch {
      // A torn or damaged line is not a committed event.
    }
  }
  if (hasContent)
    throw new Error(
      `Unable to recover Teamwork Session sequence from ${jsonlPath}`,
    );
  return 0;
}

/**
 * Preserve complete JSON at EOF (also visible to readers), adding its delimiter.
 * Only an unparseable final record is truncated. Caller holds the session lock.
 */
export async function truncateIncompleteTail(jsonlPath: string): Promise<void> {
  if (!fs.existsSync(jsonlPath)) return;
  for await (const { text, start } of readJsonlTail(jsonlPath)) {
    // A trailing newline yields an empty first line.
    if (!text) return;
    try {
      JSON.parse(text);
    } catch {
      await fsp.truncate(jsonlPath, start);
      return;
    }
    await fsp.appendFile(jsonlPath, "\n", "utf8");
    return;
  }
}

/**
 * Compute the next seq to assign by reconciling the `.seq` sidecar with
 * the JSONL tail. Repairs the sidecar when it is missing, corrupted,
 * lower than the JSONL tail, or ahead of the JSONL tail (for example,
 * after manual corruption or a stale future reservation).
 *
 * Caller must hold the Teamwork Session lock when invoking this and the
 * subsequent JSONL append + sidecar write.
 */
export async function reconcileSeq(
  jsonlPath: string,
  sidecarPath: string,
): Promise<number> {
  const sidecar = await readSidecar(sidecarPath);
  const jsonlTail = await readLastJsonlSeq(jsonlPath);

  // Decision matrix:
  //   sidecar = N, jsonl = N      -> normal; next = N+1
  //   sidecar = N, jsonl = N+k    -> sidecar stale; repair forward to N+k
  //   sidecar = N, jsonl = N-k    -> sidecar ahead of JSONL;
  //                                   rewind to JSONL tail so we never
  //                                   leave a seq gap from a stale
  //                                   reservation
  //   sidecar = null, jsonl = M   -> lazy rebuild; use jsonl tail
  const last = jsonlTail;
  if (sidecar !== last) {
    await writeSidecar(sidecarPath, last);
  }
  return last;
}

export async function writeSidecar(
  sidecarPath: string,
  seq: number,
): Promise<void> {
  await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
  const tmp = `${sidecarPath}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmp, `${seq}\n`, "utf-8");
  await fsp.rename(tmp, sidecarPath);
}
