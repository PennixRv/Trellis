import fs from "node:fs";
import path from "node:path";
import { z } from "zod";
import { taskRecordSchema } from "@pennixrv/trellis-core/task";
import { PATHS } from "../constants/paths.js";
import { getMigrationMetadata } from "../migrations/index.js";
import { assertSafeManagedPath, lstatIfPresent } from "./managed-removal.js";
import { readManagedMarkdown } from "./managed-markdown.js";
import { emptyTaskJson } from "./task-json.js";
import {
  assertCompleteTaskSkeleton,
  publishTaskSkeleton,
} from "./task-skeleton.js";

export const migrationTaskPlanSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("existing"), identity: z.string() }).strict(),
  z
    .object({
      kind: z.literal("new"),
      identity: z.string(),
      relativePath: z.string(),
      record: z.unknown().transform((value) => taskRecordSchema.parse(value)),
      prd: z.string(),
    })
    .strict(),
]);
export type MigrationTaskPlan = z.infer<typeof migrationTaskPlanSchema>;

export function findMigrationTask(
  cwd: string,
  identity: string,
): string | undefined {
  if (
    lstatIfPresent(
      assertSafeManagedPath(
        cwd,
        ".trellis/.runtime/task-layout-transaction.json",
      ),
    )
  ) {
    throw new Error(
      "Task relocation requires recovery before migration task inspection",
    );
  }
  const containers = [
    PATHS.TASKS,
    ...["planning", "in_progress", "cancelled"].map(
      (status) => `${PATHS.TASKS}/${status}`,
    ),
  ];
  for (const status of ["completed", "archive"]) {
    const relative = `${PATHS.TASKS}/${status}`;
    // Validate the container as a parent before enumerating child task records.
    assertSafeManagedPath(cwd, `${relative}/task.json`);
    const directory = path.join(cwd, relative);
    if (!lstatIfPresent(directory)) continue;
    for (const month of fs.readdirSync(directory, { withFileTypes: true })) {
      if (
        (month.isDirectory() || month.isSymbolicLink()) &&
        /^\d{4}-(0[1-9]|1[0-2])$/.test(month.name)
      ) {
        containers.push(`${relative}/${month.name}`);
      }
    }
  }
  const candidates: string[] = [];
  for (const relative of containers) {
    assertSafeManagedPath(cwd, `${relative}/task.json`);
    const directory = path.join(cwd, relative);
    if (!lstatIfPresent(directory)) continue;
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (
        entry.name !== identity &&
        !(/^\d{2}-\d{2}-/.test(entry.name) && entry.name.slice(6) === identity)
      )
        continue;
      const candidate = assertSafeManagedPath(cwd, `${relative}/${entry.name}`);
      assertCompleteTaskSkeleton(candidate, identity);
      candidates.push(candidate);
    }
  }
  if (candidates.length > 1)
    throw new Error(`Ambiguous migration task identity: ${identity}`);
  return candidates[0];
}

/** Freeze the native identifier, date and complete payload before asset writes. */
export function prepareMigrationTask(
  cwd: string,
  fromVersion: string,
  toVersion: string,
): MigrationTaskPlan | undefined {
  const metadata = getMigrationMetadata(fromVersion, toVersion);
  if (!metadata.breaking || metadata.migrationGuides.length === 0)
    return undefined;
  const identity = `migrate-to-${toVersion}`;
  if (findMigrationTask(cwd, identity)) return { kind: "existing", identity };
  const today = new Date();
  const monthDay = `${String(today.getMonth() + 1).padStart(2, "0")}-${String(today.getDate()).padStart(2, "0")}`;
  const relativePath = `${PATHS.TASKS}/planning/${monthDay}-${identity}`;
  const developer = readManagedMarkdown(
    assertSafeManagedPath(cwd, ".trellis/.developer"),
  );
  const assignee =
    developer?.match(/^\s*name\s*=\s*(.+?)\s*$/m)?.[1] ?? "unknown";
  const createdAt = today.toISOString().split("T")[0];
  const record = emptyTaskJson({
    id: identity,
    name: identity,
    title: `Migrate to v${toVersion}`,
    description: `Breaking change migration from v${fromVersion} to v${toVersion}`,
    status: "planning",
    scope: "migration",
    priority: "P1",
    creator: "trellis-update",
    assignee,
    createdAt,
  });
  let prd = `# Migration Task: Upgrade to v${toVersion}\n\n`;
  prd += `**Created**: ${createdAt}\n`;
  prd += `**From Version**: ${fromVersion}\n`;
  prd += `**To Version**: ${toVersion}\n`;
  prd += `**Assignee**: ${assignee}\n\n`;
  prd += `## Status\n\n- [ ] Review migration guide\n- [ ] Update custom files\n- [ ] Run \`trellis update --migrate\`\n- [ ] Test workflows\n\n`;
  for (const { version, guide, aiInstructions } of metadata.migrationGuides) {
    prd += `---\n\n## v${version} Migration Guide\n\n${guide}\n\n`;
    if (aiInstructions) {
      prd += `### AI Assistant Instructions\n\nWhen helping with this migration:\n\n${aiInstructions}\n\n`;
    }
  }
  return { kind: "new", identity, relativePath, record, prd };
}

export function applyMigrationTask(
  cwd: string,
  plan: MigrationTaskPlan,
  beforePublish?: (staging: string) => void,
  stagingName?: string,
): string {
  const existing = findMigrationTask(cwd, plan.identity);
  if (plan.kind === "existing") {
    if (!existing)
      throw new Error(`Required migration task disappeared: ${plan.identity}`);
    return existing;
  }
  if (existing)
    throw new Error(
      `Migration task appeared after preview: ${plan.identity}; preserve it and review the update`,
    );
  const directory = assertSafeManagedPath(cwd, plan.relativePath);
  publishTaskSkeleton(
    directory,
    plan.record,
    plan.prd,
    beforePublish,
    stagingName,
  );
  return directory;
}
