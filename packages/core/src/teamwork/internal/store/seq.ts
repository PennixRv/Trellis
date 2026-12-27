import fsp from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";

export async function writeSidecar(
  sidecarPath: string,
  seq: number,
): Promise<void> {
  await fsp.mkdir(path.dirname(sidecarPath), { recursive: true });
  const tmp = `${sidecarPath}.${randomUUID()}.tmp`;
  const handle = await fsp.open(tmp, "wx", 0o600);
  try {
    try {
      await handle.writeFile(`${seq}\n`, "utf-8");
    } finally {
      await handle.close();
    }
    await fsp.rename(tmp, sidecarPath);
  } finally {
    await fsp.rm(tmp, { force: true });
  }
}
