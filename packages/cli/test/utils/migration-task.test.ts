import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { VERSION } from "../../src/constants/version.js";
import {
  applyMigrationTask,
  prepareMigrationTask,
} from "../../src/utils/migration-task.js";
import { publishTaskSkeleton } from "../../src/utils/task-skeleton.js";

describe("migration task publication", () => {
  let root: string;
  const fromVersion = "0.7.1-beta.5";
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), "trellis-migration-task-"));
    fs.mkdirSync(path.join(root, ".trellis"));
    fs.writeFileSync(
      path.join(root, ".trellis/.developer"),
      "name=penn\ninitialized_at=previous\n",
    );
    vi.useFakeTimers();
    vi.setSystemTime(new Date(2026, 11, 27, 12));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
    fs.rmSync(root, { recursive: true, force: true });
  });

  function newPlan() {
    const plan = prepareMigrationTask(root, fromVersion, VERSION);
    if (plan?.kind !== "new") throw new Error("Expected a new migration task");
    return plan;
  }

  it("freezes the original identifier, date, assignee and payload across midnight", () => {
    const plan = newPlan();
    vi.setSystemTime(new Date(2026, 11, 28, 12));
    const directory = applyMigrationTask(root, plan);
    expect(directory).toBe(path.join(root, plan.relativePath));
    expect(path.basename(directory)).toBe(`12-27-migrate-to-${VERSION}`);
    expect(fs.readFileSync(path.join(directory, "prd.md"), "utf8")).toBe(
      plan.prd,
    );
    expect(
      JSON.parse(fs.readFileSync(path.join(directory, "task.json"), "utf8")),
    ).toEqual(plan.record);
    expect(plan.record.assignee).toBe("penn");
    expect(prepareMigrationTask(root, fromVersion, VERSION)).toEqual({
      kind: "existing",
      identity: plan.identity,
    });
    expect(fs.readdirSync(path.dirname(directory))).toEqual([
      path.basename(directory),
    ]);
  });

  it("does not publish or leave a half-built task after PRD write failure", () => {
    const plan = newPlan();
    const write = fs.writeFileSync;
    vi.spyOn(fs, "writeFileSync").mockImplementation((...args) => {
      if (String(args[0]).endsWith("prd.md"))
        throw new Error("PRD publication failed");
      return Reflect.apply(write, fs, args);
    });
    expect(() => applyMigrationTask(root, plan)).toThrow(
      /PRD publication failed/,
    );
    expect(fs.existsSync(path.join(root, plan.relativePath))).toBe(false);
    expect(
      fs.readdirSync(path.dirname(path.join(root, plan.relativePath))),
    ).toEqual([]);
  });

  it.each(["missing-prd", "wrong-identity"])(
    "refuses an incomplete or foreign same-name task: %s",
    (kind) => {
      const plan = newPlan();
      const directory = path.join(root, plan.relativePath);
      fs.mkdirSync(directory, { recursive: true });
      const record =
        kind === "wrong-identity"
          ? { ...plan.record, id: "foreign" }
          : plan.record;
      fs.writeFileSync(
        path.join(directory, "task.json"),
        JSON.stringify(record),
      );
      if (kind !== "missing-prd")
        fs.writeFileSync(path.join(directory, "prd.md"), "user content\n");
      expect(() => prepareMigrationTask(root, fromVersion, VERSION)).toThrow(
        /Incomplete or invalid task skeleton/,
      );
      expect(
        JSON.parse(fs.readFileSync(path.join(directory, "task.json"), "utf8")),
      ).toEqual(record);
    },
  );

  it("refuses duplicate identities instead of choosing one lifecycle directory", () => {
    const plan = newPlan();
    applyMigrationTask(root, plan);
    const other = path.join(
      root,
      `.trellis/tasks/completed/2026-12/12-26-${plan.identity}`,
    );
    publishTaskSkeleton(
      other,
      { ...plan.record, status: "completed" },
      "completed migration\n",
    );
    expect(() => prepareMigrationTask(root, fromVersion, VERSION)).toThrow(
      /Ambiguous migration task identity/,
    );
  });

  it("preserves a native task that appears after preview instead of claiming the write", () => {
    const plan = newPlan();
    const other = path.join(
      root,
      `.trellis/tasks/planning/12-26-${plan.identity}`,
    );
    publishTaskSkeleton(other, plan.record, "created independently\n");
    expect(() => applyMigrationTask(root, plan)).toThrow(
      /appeared after preview/,
    );
    expect(fs.existsSync(path.join(root, plan.relativePath))).toBe(false);
    expect(fs.readFileSync(path.join(other, "prd.md"), "utf8")).toBe(
      "created independently\n",
    );
  });

  it("does not remove an existing planned staging directory after exclusive creation fails", () => {
    const plan = newPlan();
    const target = path.join(root, plan.relativePath);
    const name = `.${path.basename(target)}.preparing-fixture`;
    const staged = path.join(path.dirname(target), name);
    fs.mkdirSync(staged, { recursive: true });
    fs.writeFileSync(path.join(staged, "owner.txt"), "unproven prepared data");
    expect(() =>
      publishTaskSkeleton(target, plan.record, plan.prd, undefined, name),
    ).toThrow();
    expect(fs.readFileSync(path.join(staged, "owner.txt"), "utf8")).toBe(
      "unproven prepared data",
    );
    expect(fs.existsSync(target)).toBe(false);
  });
});
