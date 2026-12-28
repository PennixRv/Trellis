import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  createEvidenceWalk,
  readEvidenceWalkPage,
  type EvidenceWalkState,
} from "../../src/commands/teamwork/evidence-walk.js";

let root: string;
beforeEach(() => {
  root = fs.realpathSync(
    fs.mkdtempSync(path.join(os.tmpdir(), "trellis-evidence-walk-")),
  );
  fs.mkdirSync(path.join(root, ".trellis", "tasks"), { recursive: true });
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function wideDirectory(): void {
  for (let index = 0; index < 10_050; index++)
    fs.writeFileSync(
      path.join(
        root,
        ".trellis",
        "tasks",
        `${String(index).padStart(5, "0")}.md`,
      ),
      "evidence\n",
    );
}

it("resumes a directory wider than a page without truncation, duplicate documents or a live directory handle", () => {
  wideDirectory();
  fs.writeFileSync(path.join(root, "README.md"), "root reference\n");
  let state = createEvidenceWalk();
  const first = readEvidenceWalkPage(root, state);
  expect(first.complete).toBe(false);
  expect(first.documents.length).toBeLessThan(10_050);
  state = JSON.parse(JSON.stringify(state)) as EvidenceWalkState;
  const second = readEvidenceWalkPage(root, state);
  expect(second.complete).toBe(true);
  const documents = [...first.documents, ...second.documents];
  expect(documents).toHaveLength(10_051);
  expect(new Set(documents).size).toBe(documents.length);
  expect(state.entries).toBeGreaterThan(10_000);
  expect(state.issues).toEqual([]);
  expect(
    state.inventory.some(
      (item) => item.path === "docs" && item.kind === "absent",
    ),
  ).toBe(true);
});

it.each(["added-member", "redirected-directory"])(
  "retains uncertainty when a prior page's directory changes: %s",
  (condition) => {
    wideDirectory();
    const state = createEvidenceWalk();
    expect(readEvidenceWalkPage(root, state).complete).toBe(false);
    const directory = path.join(root, ".trellis", "tasks");
    if (condition === "added-member")
      fs.writeFileSync(
        path.join(directory, "new-reference.md"),
        "new evidence",
      );
    else {
      fs.renameSync(directory, directory + ".original");
      const outside = path.join(root, "other");
      fs.mkdirSync(outside);
      fs.writeFileSync(path.join(outside, "must-not-read.md"), "outside");
      fs.symlinkSync(outside, directory, "dir");
    }
    const page = readEvidenceWalkPage(root, state);
    expect(page.complete).toBe(true);
    expect(
      state.issues.some((issue) => issue.includes("changed between pages")),
    ).toBe(true);
    expect(page.documents.some((file) => file.includes("must-not-read"))).toBe(
      false,
    );
  },
);

it("keeps depth and redirected-scope failures distinct while inspecting the other roots", () => {
  let nested = path.join(root, ".trellis", "tasks");
  for (let depth = 0; depth < 18; depth++) {
    nested = path.join(nested, "child");
    fs.mkdirSync(nested);
  }
  fs.mkdirSync(path.join(root, ".trellis", "spec"));
  fs.writeFileSync(
    path.join(root, ".trellis", "spec", "guide.md"),
    "native source\n",
  );
  fs.symlinkSync(
    path.join(root, ".trellis", "spec"),
    path.join(root, "docs"),
    "dir",
  );
  const state = createEvidenceWalk();
  const page = readEvidenceWalkPage(root, state);
  expect(page.complete).toBe(true);
  expect(page.documents).toContain(path.join(".trellis", "spec", "guide.md"));
  expect(state.issues.some((issue) => issue.includes("depth limit"))).toBe(
    true,
  );
  expect(
    state.issues.some((issue) =>
      issue.includes("non-directory evidence scope: docs"),
    ),
  ).toBe(true);
});

it("does not reinterpret a discovered directory disappearing during traversal as an optional absent root", () => {
  const child = path.join(root, ".trellis/tasks/child");
  fs.mkdirSync(child);
  const lstat = fs.lstatSync;
  let reads = 0;
  vi.spyOn(fs, "lstatSync").mockImplementation(((
    file: fs.PathLike,
    options?: fs.StatOptions,
  ) => {
    if (String(file) === child && ++reads === 2) fs.rmdirSync(child);
    return lstat(file, options);
  }) as typeof fs.lstatSync);
  const state = createEvidenceWalk();
  expect(readEvidenceWalkPage(root, state).complete).toBe(true);
  expect(state.issues.join(" ")).toContain(
    "Cannot inspect evidence scope .trellis/tasks/child",
  );
  expect(
    state.inventory.some(
      (item) => item.path.endsWith("child") && item.kind === "absent",
    ),
  ).toBe(false);
});
