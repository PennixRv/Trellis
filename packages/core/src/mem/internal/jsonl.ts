/**
 * Streaming JSONL / JSON readers for the persisted-session adapters.
 *
 * The reader validates the record boundary; platform adapters check the
 * fields they consume. Never treat a visitor failure as malformed JSON.
 */

import * as fs from "node:fs";
import { StringDecoder } from "node:string_decoder";
import type { MemWarning } from "../types.js";

const CHUNK = 256 * 1024;
export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function validBlocks(blocks: unknown): boolean {
  return Array.isArray(blocks) && blocks.every(block => isRecord(block) &&
    typeof block.type === "string" && (block.text === undefined || typeof block.text === "string"));
}

export function validContent(content: unknown): boolean {
  return typeof content === "string" || validBlocks(content);
}

export function validTimestamp(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

export function sourceWarning(warnings: MemWarning[] | undefined, file: string, error: unknown): void {
  const message = `Cannot read ${file}: ${String(error)}`;
  if (warnings && !warnings.some(w => w.message === message)) {
    warnings.push({ code: "mem-source-unreadable", message });
  }
}

/**
 * Walk a JSONL file line-by-line, invoking `onLine` with each parsed object.
 * Bad JSON lines are skipped. Returning the literal `"stop"` from `onLine`
 * halts iteration.
 *
 * Chunked sync streaming: 256 KB read window, leftover preserved across chunks
 * for split-line reassembly — bounded heap on multi-MB session files and a
 * `"stop"` short-circuit that avoids reading the whole file when only the head
 * is needed.
 *
 */
export function readJsonl<T>(
  file: string,
  onLine: (obj: T) => unknown,
  warnings?: MemWarning[],
  valid?: (obj: T) => boolean,
): void {
  let fd: number;
  try {
    fd = fs.openSync(file, "r");
  } catch (error) {
    sourceWarning(warnings, file, error);
    return;
  }
  let lineNumber = 0;
  const visit = (line: string, tail: boolean): boolean => {
    lineNumber++;
    if (!line.trim()) return false;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      raw = undefined;
    }
    if (!isRecord(raw) || (valid && !valid(raw as T))) {
      const incomplete = tail && raw === undefined;
      const code = incomplete ? "mem-jsonl-incomplete-tail" : "mem-jsonl-invalid";
      const message = `${file}:${lineNumber}: ${incomplete ? "incomplete final record" : "invalid JSONL record"}`;
      if (warnings && !warnings.some(w => w.message === message)) warnings.push({ code, message });
      return false;
    }
    return onLine(raw as T) === "stop";
  };
  const buf = Buffer.alloc(CHUNK);
  const decoder = new StringDecoder("utf8");
  let leftover = "";
  try {
    let stop = false;
    while (!stop) {
      let n: number;
      try {
        n = fs.readSync(fd, buf, 0, CHUNK, null);
      } catch (error) {
        sourceWarning(warnings, file, error);
        return;
      }
      if (n === 0) break;
      const chunk = leftover + decoder.write(buf.subarray(0, n));
      let from = 0;
      while (true) {
        const nl = chunk.indexOf("\n", from);
        if (nl === -1) {
          leftover = chunk.slice(from);
          break;
        }
        const line = chunk.slice(from, nl);
        from = nl + 1;
        if (visit(line, false)) {
          stop = true;
          break;
        }
      }
    }
    if (!stop) leftover += decoder.end();
    if (!stop && leftover) visit(leftover, true);
  } finally {
    fs.closeSync(fd);
  }
}

/** Read just the first parseable JSONL object (stops after one line). */
export function readJsonlFirst<T>(file: string, warnings?: MemWarning[], valid?: (obj: T) => boolean): T | undefined {
  let result: T | undefined;
  readJsonl<T>(file, (obj) => {
    result = obj;
    return "stop";
  }, warnings, valid);
  return result;
}

/** Find the first JSONL object satisfying `predicate`, scanning at most
 * `maxLines` lines. */
export function findInJsonl<T>(
  file: string,
  predicate: (obj: T) => boolean,
  maxLines = 200,
  warnings?: MemWarning[],
  valid?: (obj: T) => boolean,
): T | undefined {
  let count = 0;
  let hit: T | undefined;
  readJsonl<T>(file, (obj) => {
    count++;
    if (predicate(obj)) {
      hit = obj;
      return "stop";
    }
    if (count >= maxLines) return "stop";
  }, warnings, valid);
  return hit;
}

/** Read and JSON-parse a whole file; returns `undefined` on read / parse
 * failure. The caller is responsible for shape-checking the result. */
export function readJsonFile<T>(file: string, warnings?: MemWarning[]): T | undefined {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(file, "utf8"));
    if (!isRecord(raw)) throw new Error("expected a JSON object");
    return raw as T;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") sourceWarning(warnings, file, error);
    return undefined;
  }
}
