import fsp from "node:fs/promises";
import path from "node:path";

/**
 * Delimit a fully validated EOF event. Caller holds the session lock.
 * Never erase an unknown tail to make a later append appear successful.
 */
export async function delimitCompleteTail(jsonlPath: string): Promise<void> {
  let handle;
  try {
    handle = await fsp.open(jsonlPath, "r");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  try {
    const { size } = await handle.stat();
    if (!size) return;
    const byte = Buffer.alloc(1);
    const { bytesRead } = await handle.read(byte, 0, 1, size - 1);
    if (bytesRead !== 1)
      throw new Error("event log changed before EOF delimiter");
    if (byte[0] !== 0x0a) await fsp.appendFile(jsonlPath, "\n", "utf8");
  } finally {
    await handle.close();
  }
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
