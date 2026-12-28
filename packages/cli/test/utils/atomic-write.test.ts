import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { writeFileAtomic } from "../../src/utils/atomic-write.js";

describe("writeFileAtomic", () => {
  let dir: string;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-atomic-"));
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("writes new content", () => {
    const f = path.join(dir, "a.json");
    writeFileAtomic(f, '{"x":1}');
    expect(fs.readFileSync(f, "utf-8")).toBe('{"x":1}');
  });

  it("applies the requested mode before publishing the new content", () => {
    const f = path.join(dir, "private.json");
    writeFileAtomic(f, "private", 0o600);
    if (process.platform !== "win32")
      expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  it("overwrites and leaves no temp file behind", () => {
    const f = path.join(dir, "a.json");
    writeFileAtomic(f, "old");
    writeFileAtomic(f, "new");
    expect(fs.readFileSync(f, "utf-8")).toBe("new");
    expect(fs.readdirSync(dir)).toEqual(["a.json"]);
  });

  it("records the staged object before publishing and preserves the target when recording fails", () => {
    const target = path.join(dir, "record.json");
    writeFileAtomic(target, "before");
    let staged: fs.BigIntStats | undefined;
    writeFileAtomic(target, "after", 0o600, false, (temporary) => {
      expect(fs.readFileSync(target, "utf8")).toBe("before");
      staged = fs.lstatSync(temporary, { bigint: true });
    });
    expect(fs.lstatSync(target, { bigint: true }).ino).toBe(staged?.ino);
    let retained = "";
    expect(() =>
      writeFileAtomic(target, "unpublished", undefined, false, (temporary) => {
        retained = temporary;
        throw new Error("intent was not saved");
      }),
    ).toThrow("intent was not saved");
    expect(fs.readFileSync(target, "utf8")).toBe("after");
    expect(fs.readFileSync(retained, "utf8")).toBe("unpublished");
  });

  it("does not remove an existing planned temporary when exclusive creation fails", () => {
    const target = path.join(dir, "record.json");
    const temporary = ".record.json.planned.tmp";
    writeFileAtomic(target, "original");
    fs.writeFileSync(path.join(dir, temporary), "unproven object");
    expect(() =>
      writeFileAtomic(target, "new", undefined, false, undefined, temporary),
    ).toThrow();
    expect(fs.readFileSync(path.join(dir, temporary), "utf8")).toBe(
      "unproven object",
    );
    expect(fs.readFileSync(target, "utf8")).toBe("original");
  });

  it("cleans its own temporary when legacy exclusive target publication fails", () => {
    const target = path.join(dir, "existing.json");
    writeFileAtomic(target, "original");
    expect(() =>
      writeFileAtomic(target, "unpublished", undefined, true),
    ).toThrow();
    expect(fs.readdirSync(dir)).toEqual(["existing.json"]);
    expect(fs.readFileSync(target, "utf8")).toBe("original");
  });

  it("preserves the original file when the write fails", () => {
    const f = path.join(dir, "keep.json");
    writeFileAtomic(f, "original");
    // A directory in place of the temp target's parent is not the failure we
    // model; instead force a rename failure by pointing at an unwritable dir.
    const roDir = path.join(dir, "ro");
    fs.mkdirSync(roDir);
    const target = path.join(roDir, "x.json");
    writeFileAtomic(target, "first");
    fs.chmodSync(roDir, 0o500); // read+execute only, no write
    try {
      expect(() => writeFileAtomic(target, "second")).toThrow();
      // Original survives; no half-written temp left in the dir.
      expect(fs.readFileSync(target, "utf-8")).toBe("first");
      expect(fs.readdirSync(roDir)).toEqual(["x.json"]);
    } finally {
      fs.chmodSync(roDir, 0o700);
    }
  });
});
