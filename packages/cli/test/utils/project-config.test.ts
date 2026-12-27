import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  parseProjectConfig,
  patchProjectConfigScalar,
  readProjectConfig,
  writeProjectConfigScalar,
} from "../../src/utils/project-config.js";

describe("project YAML field ownership", () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-project-config-"));
    fs.mkdirSync(path.join(root, ".trellis"));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it("patches only the selected scalar, retaining comments, CRLF and unknown text", () => {
    const before =
      '# 用户\r\npython_command: "old" # selected\r\nregistry:\r\n  spec:\r\n    source: "gh:user/source"\r\nunknown: [one, "two"]\r\n';
    const after = patchProjectConfigScalar(before, "python_command", "py -3");
    expect(after).toBe(before.replace('"old"', "py -3"));
    expect(parseProjectConfig(after).get("python_command")).toBe("py -3");
    expect(patchProjectConfigScalar(after, "python_command", "py -3")).toBe(
      after,
    );
  });

  it.each(["", "# comments only\r\n", "---\nunknown: keep\n...\n# tail\n"])(
    "adds a missing root scalar without dropping text: %j",
    (before) => {
      const after = patchProjectConfigScalar(
        before,
        "python_command",
        "python3",
      );
      expect(parseProjectConfig(after).get("python_command")).toBe("python3");
      expect(after.replace(/python_command: python3\r?\n/, "")).toBe(before);
    },
  );

  it.each([
    'python_command: "unterminated\n',
    "python_command: one\npython_command: two\n",
    "- list\n",
    "---\nkey: one\n---\nkey: two\n",
  ])("rejects malformed or ambiguous config %j", (content) => {
    expect(() => parseProjectConfig(content)).toThrow(/config.yaml/);
  });

  it("refuses collection or anchored replacements without modifying their neighbors", () => {
    for (const before of [
      "python_command: [one]\n",
      "python_command: &cmd old\nuser: *cmd\n",
    ]) {
      expect(() =>
        patchProjectConfigScalar(before, "python_command", "python3"),
      ).toThrow(/safely replace/);
    }
  });

  it("writes through the same parser and preserves mode and unrelated bytes", () => {
    const file = path.join(root, ".trellis/config.yaml");
    fs.writeFileSync(
      file,
      "python_command: python3 # keep\r\nunknown: keep\r\n",
      { mode: 0o640 },
    );
    writeProjectConfigScalar(root, "python_command", "py -3");
    expect(readProjectConfig(root).content).toBe(
      "python_command: py -3 # keep\r\nunknown: keep\r\n",
    );
    if (process.platform !== "win32")
      expect(fs.statSync(file).mode & 0o777).toBe(0o640);
  });

  it("refuses a configuration symlink without changing its target", () => {
    const target = path.join(root, "user.yaml");
    fs.writeFileSync(target, "user: keep\n");
    fs.symlinkSync(target, path.join(root, ".trellis/config.yaml"));
    expect(() =>
      writeProjectConfigScalar(root, "python_command", "python3"),
    ).toThrow(/regular file/);
    expect(fs.readFileSync(target, "utf8")).toBe("user: keep\n");
  });
});
