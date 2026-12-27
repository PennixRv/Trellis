import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

// Control giget's downloadTemplate per-test: it either writes template files
// into the requested dir (success) or throws (download failure).
const downloadTemplateMock = vi.fn();
vi.mock("giget", () => ({
  downloadTemplate: (source: string, opts: { dir: string }) =>
    downloadTemplateMock(source, opts),
}));

import { downloadWithStrategy } from "../../src/utils/template-fetcher.js";

describe("downloadWithStrategy overwrite: temp-first swap", () => {
  let cwd: string;
  let destDir: string;

  beforeEach(() => {
    cwd = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-overwrite-"));
    destDir = path.join(cwd, ".trellis", "spec");
    fs.mkdirSync(destDir, { recursive: true });
    // Pre-existing user-authored spec.
    fs.writeFileSync(path.join(destDir, "user.md"), "MY OWN SPEC");
    downloadTemplateMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(cwd, { recursive: true, force: true });
  });

  it("replaces the dir when the download succeeds", async () => {
    downloadTemplateMock.mockImplementation(async (_src, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      fs.writeFileSync(path.join(opts.dir, "template.md"), "FROM TEMPLATE");
    });

    const result = await downloadWithStrategy(
      "some/path",
      destDir,
      "overwrite",
      "gh:example/specs",
    );

    expect(result).toBe(true);
    expect(fs.readFileSync(path.join(destDir, "template.md"), "utf-8")).toBe(
      "FROM TEMPLATE",
    );
    // Overwrite replaces: the old user file is gone (that is the asked-for op).
    expect(fs.existsSync(path.join(destDir, "user.md"))).toBe(false);
  });

  it("preserves the existing dir when the download fails", async () => {
    downloadTemplateMock.mockRejectedValue(
      new Error("Template download timed out"),
    );

    await expect(
      downloadWithStrategy(
        "some/path",
        destDir,
        "overwrite",
        "gh:example/specs",
      ),
    ).rejects.toThrow(/timed out/);

    // The user's spec must survive a failed overwrite — the operation they
    // asked for never completed.
    expect(fs.existsSync(destDir)).toBe(true);
    expect(fs.readFileSync(path.join(destDir, "user.md"), "utf-8")).toBe(
      "MY OWN SPEC",
    );
    // No stray temp dir left in os.tmpdir() for this run is not asserted here
    // (shared dir), but destDir must contain only the original file.
    expect(fs.readdirSync(destDir)).toEqual(["user.md"]);
  });

  it("restores the original when candidate publication fails", async () => {
    downloadTemplateMock.mockImplementation(async (_src, opts) => {
      expect(path.dirname(path.dirname(opts.dir))).toBe(path.dirname(destDir));
      fs.mkdirSync(opts.dir, { recursive: true });
      fs.writeFileSync(path.join(opts.dir, "template.md"), "FROM TEMPLATE");
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (path.basename(String(from)) === "candidate")
        throw new Error("publish failed");
      return rename(from, to);
    });
    await expect(
      downloadWithStrategy("some/path", destDir, "overwrite", null),
    ).rejects.toThrow("publish failed");
    expect(fs.readFileSync(path.join(destDir, "user.md"), "utf-8")).toBe(
      "MY OWN SPEC",
    );
    expect(fs.readdirSync(path.dirname(destDir))).toEqual(["spec"]);
  });

  it("does not replace a destination edited while the candidate is prepared", async () => {
    downloadTemplateMock.mockImplementation(async (_src, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      fs.writeFileSync(path.join(opts.dir, "template.md"), "FROM TEMPLATE");
      fs.writeFileSync(path.join(destDir, "user.md"), "concurrent user edit");
    });
    await expect(
      downloadWithStrategy("some/path", destDir, "overwrite", null),
    ).rejects.toThrow(/destination changed during preparation/);
    expect(fs.readFileSync(path.join(destDir, "user.md"), "utf8")).toBe(
      "concurrent user edit",
    );
  });

  it("retains the exact original and its location when rollback also fails", async () => {
    downloadTemplateMock.mockImplementation(async (_src, opts) => {
      fs.mkdirSync(opts.dir, { recursive: true });
      fs.writeFileSync(path.join(opts.dir, "template.md"), "FROM TEMPLATE");
    });
    const rename = fs.renameSync;
    vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
      if (["candidate", "previous"].includes(path.basename(String(from)))) {
        throw new Error("rename failed");
      }
      return rename(from, to);
    });
    await expect(
      downloadWithStrategy("some/path", destDir, "overwrite", null),
    ).rejects.toThrow(/original retained at/);
    const [staging] = fs.readdirSync(path.dirname(destDir));
    expect(
      fs.readFileSync(
        path.join(path.dirname(destDir), staging, "previous/user.md"),
        "utf-8",
      ),
    ).toBe("MY OWN SPEC");
  });

  it.each(["empty", "symlink"])(
    "rejects an incomplete %s candidate before moving the original",
    async (kind) => {
      downloadTemplateMock.mockImplementation(async (_src, opts) => {
        fs.mkdirSync(opts.dir, { recursive: true });
        if (kind === "symlink")
          fs.symlinkSync(
            path.join(destDir, "user.md"),
            path.join(opts.dir, "linked.md"),
          );
      });
      await expect(
        downloadWithStrategy("some/path", destDir, "overwrite", null),
      ).rejects.toThrow(/no files|Unsupported template object/);
      expect(fs.readFileSync(path.join(destDir, "user.md"), "utf-8")).toBe(
        "MY OWN SPEC",
      );
    },
  );
});
