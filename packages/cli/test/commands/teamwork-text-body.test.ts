import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveTeamworkSessionTextBody } from "../../src/commands/teamwork/text-body.js";

const options = {
  required: true,
  missingMessage: "missing",
  emptyMessage: "empty",
};

describe("Teamwork UTF-8 text bodies", () => {
  afterEach(() => vi.restoreAllMocks());

  it("returns identical inline, file and streamed stdin text at a 64KiB boundary", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-text-body-"));
    const text = "a".repeat(65535) + "中文理由🙂";
    const file = path.join(root, "body.txt");
    const stdin = new PassThrough();
    vi.spyOn(process, "stdin", "get").mockReturnValue(
      stdin as unknown as typeof process.stdin,
    );
    try {
      fs.writeFileSync(file, text);
      expect(await resolveTeamworkSessionTextBody({ text }, options)).toBe(
        text,
      );
      expect(
        await resolveTeamworkSessionTextBody({ textFile: file }, options),
      ).toBe(text);
      const pending = resolveTeamworkSessionTextBody({ stdin: true }, options);
      const bytes = Buffer.from(text);
      stdin.write(bytes.subarray(0, 65536));
      for (const byte of bytes.subarray(65536))
        stdin.write(Buffer.from([byte]));
      stdin.end();
      expect(await pending).toBe(text);
      expect(stdin.listenerCount("data")).toBe(0);
      expect(stdin.listenerCount("error")).toBe(0);
    } finally {
      stdin.destroy();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
