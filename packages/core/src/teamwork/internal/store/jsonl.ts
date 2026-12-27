import fsp from "node:fs/promises";

const utf8 = new TextDecoder("utf-8", { fatal: true });

function takeLine(fragments: Buffer[]): string {
  const line = fragments.length === 1 ? fragments[0] : Buffer.concat(fragments);
  const text = utf8.decode(line);
  fragments.length = 0;
  return text;
}

/** Snapshot read in file order; closing the iterator stops further reads. */
export async function* readJsonlForward(file: string): AsyncGenerator<string> {
  const handle = await fsp.open(file, "r");
  try {
    const size = (await handle.stat()).size;
    const fragments: Buffer[] = [];
    let offset = 0;
    while (offset < size) {
      const chunk = Buffer.alloc(Math.min(64 * 1024, size - offset));
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, offset);
      if (bytesRead === 0)
        throw new Error("JSONL snapshot was truncated while reading");
      offset += bytesRead;
      let start = 0;
      const data = chunk.subarray(0, bytesRead);
      for (
        let end = data.indexOf(0x0a, start);
        end !== -1;
        end = data.indexOf(0x0a, start)
      ) {
        fragments.push(data.subarray(start, end));
        yield takeLine(fragments);
        start = end + 1;
      }
      if (start < bytesRead) fragments.push(data.subarray(start));
    }
    if (fragments.length) yield takeLine(fragments);
  } finally {
    await handle.close();
  }
}

/** Read backwards in bounded chunks, retaining at most one unfinished record. */
export async function* readJsonlTail(
  file: string,
): AsyncGenerator<{ text: string; start: number }> {
  const handle = await fsp.open(file, "r");
  try {
    let offset = (await handle.stat()).size;
    const fragments: Buffer[] = [];
    while (offset > 0) {
      const start = Math.max(0, offset - 64 * 1024);
      const chunk = Buffer.alloc(offset - start);
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, start);
      if (bytesRead !== chunk.length)
        throw new Error("JSONL snapshot was truncated while reading");
      let end = bytesRead;
      for (let i = bytesRead - 1; i >= 0; i--) {
        if (chunk[i] !== 0x0a) continue;
        fragments.push(chunk.subarray(i + 1, end));
        fragments.reverse();
        yield {
          text: takeLine(fragments),
          start: start + i + 1,
        };
        end = i;
      }
      if (end > 0) fragments.push(chunk.subarray(0, end));
      offset = start;
    }
    if (fragments.length) {
      fragments.reverse();
      yield { text: takeLine(fragments), start: 0 };
    }
  } finally {
    await handle.close();
  }
}
