import fsp from "node:fs/promises";

/** Read backwards in bounded chunks, retaining at most one unfinished record. */
export async function* readJsonlTail(
  file: string,
): AsyncGenerator<{ text: string; start: number }> {
  const handle = await fsp.open(file, "r");
  try {
    let offset = (await handle.stat()).size;
    let carry = Buffer.alloc(0);
    while (offset > 0) {
      const start = Math.max(0, offset - 64 * 1024);
      const chunk = Buffer.alloc(offset - start);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
      const buffer = Buffer.concat([chunk.subarray(0, bytesRead), carry]);
      let end = buffer.length;
      for (let i = buffer.length - 1; i >= 0; i--) {
        if (buffer[i] !== 0x0a) continue;
        yield {
          text: buffer.subarray(i + 1, end).toString("utf8"),
          start: start + i + 1,
        };
        end = i;
      }
      carry = buffer.subarray(0, end);
      offset = start;
    }
    if (carry.length) yield { text: carry.toString("utf8"), start: 0 };
  } finally {
    await handle.close();
  }
}
