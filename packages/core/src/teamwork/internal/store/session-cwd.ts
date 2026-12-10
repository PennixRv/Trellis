import fs from "node:fs";

/** Read the creation identity, not the rest of a potentially large event log. */
export function readSessionCwd(file: string): string | undefined {
  const fd = fs.openSync(file, "r");
  try {
    const chunks: Buffer[] = [];
    while (true) {
      const chunk = Buffer.alloc(4096);
      const count = fs.readSync(fd, chunk);
      const newline = chunk.subarray(0, count).indexOf(0x0a);
      chunks.push(chunk.subarray(0, newline < 0 ? count : newline));
      if (newline < 0 && count > 0) continue;
      let event: unknown;
      try {
        event = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        return undefined;
      }
      if (!event || typeof event !== "object") return undefined;
      const created = event as { kind?: unknown; cwd?: unknown };
      return created.kind === "create" && typeof created.cwd === "string"
        ? created.cwd
        : undefined;
    }
  } finally {
    fs.closeSync(fd);
  }
}
