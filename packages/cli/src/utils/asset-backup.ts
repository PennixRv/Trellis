import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { assertCurrentExecutionAsset } from "./retired-native-assets.js";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VERSION } from "../constants/version.js";
import {
  ALL_MANAGED_DIRS,
  getConfiguredPlatforms,
} from "../configurators/index.js";
import { getAllMigrations } from "../migrations/index.js";
import { computeHash, loadHashes, serializeHashes } from "./template-hash.js";
import { writeFileAtomic, publishPreparedFile } from "./atomic-write.js";
import {
  applyMigrationTask,
  findMigrationTask,
  migrationTaskPlanSchema,
  type MigrationTaskPlan,
} from "./migration-task.js";
import { publishPreparedTaskSkeleton } from "./task-skeleton.js";
import { assertSafeManagedPath } from "./managed-removal.js";
import {
  cleanupEmptyDirs,
  TRELLIS_BLOCK_START,
  TRELLIS_BLOCK_END,
  isProtectedAssetPath,
} from "./managed-paths.js";
import { managedBlock, readManagedMarkdown } from "./managed-markdown.js";
import {
  CODEX_CONFIG_PATH,
  ownedCodexConfig,
  readCodexConfig,
  splitCodexConfig,
  stripCodexConfigPrefix,
} from "./codex-config-ownership.js";
import {
  canonicalProjectRoot,
  projectKey,
  fingerprintPath,
  fingerprintsEqual,
  expectedFileFingerprint,
  getTransactionPaths,
  loadAblationTransaction,
  loadUninstallRecovery,
  withAblationProjectLock,
} from "./ablation-store.js";
import { validateManagedRelativePath } from "./managed-removal.js";

const fileSchema = z
  .object({
    kind: z.literal("file"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    size: z.number().int().nonnegative(),
    mode: z.number().int().min(0).max(0o7777),
  })
  .strict();
const fingerprintSchema = z.union([
  fileSchema,
  z.object({ kind: z.literal("absent") }).strict(),
]);
const objectSchema = z
  .object({ dev: z.string().regex(/^\d+$/), ino: z.string().regex(/^\d+$/) })
  .strict();
const directorySchema = z
  .object({
    kind: z.literal("directory"),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    mode: z.number().int().min(0).max(0o7777),
  })
  .strict();
const updateDirectorySchema = z
  .object({
    path: z.string(),
    stagedPath: z.string(),
    object: objectSchema.optional(),
    mode: z.number().int().min(0).max(0o7777),
    complete: z.literal(true).optional(),
  })
  .strict();
const updateStepSchema = z
  .object({
    path: z.string(),
    before: fingerprintSchema,
    after: fingerprintSchema,
    content: z.string().optional(),
    stagingName: z.string().optional(),
    codexPrefix: z.literal(true).optional(),
    cacheSource: z
      .object({
        path: z.string(),
        before: fingerprintSchema,
      })
      .strict()
      .optional(),
    intent: z
      .object({
        stagedPath: z.string(),
        stagedObject: objectSchema,
        beforeObject: objectSchema.optional(),
      })
      .strict()
      .optional(),
    complete: z.literal(true).optional(),
  })
  .strict();
const entrySchema = z
  .object({
    path: z.string(),
    before: fingerprintSchema,
    after: fingerprintSchema.optional(),
    afterBlock: z.string().optional(),
    codexPrefix: z.literal(true).optional(),
  })
  .strict();
const specObservationSchema = z
  .object({
    path: z.string(),
    before: fingerprintSchema,
  })
  .strict();
const journalRenameSchema = z
  .object({
    from: z.string(),
    to: z.string(),
    before: fileSchema,
    object: objectSchema,
    complete: z.literal(true).optional(),
  })
  .strict();
const migrationMoveSchema = z
  .object({
    from: z.string(),
    to: z.string().optional(),
    source: z.union([fileSchema, directorySchema]),
    object: objectSchema,
    target: z.union([fingerprintSchema, directorySchema]).optional(),
    retire: z.boolean(),
    staged: z.string().optional(),
    sidecar: z.string().optional(),
    sidecarObject: objectSchema.optional(),
    moved: z.literal(true).optional(),
    complete: z.literal(true).optional(),
  })
  .strict();
const migrationSchema = z
  .object({
    candidate: z.string(),
    options: z
      .object({
        force: z.boolean().optional(),
        skipAll: z.boolean().optional(),
        createNew: z.boolean().optional(),
        allowDowngrade: z.boolean().optional(),
        migrate: z.literal(true),
      })
      .strict(),
    moves: z.array(migrationMoveSchema),
    skipped: z.array(z.string()),
    inputs: z.array(
      z
        .object({
          from: z.string(),
          to: z.string().optional(),
          source: z.union([fileSchema, directorySchema]),
          target: z.union([fingerprintSchema, directorySchema]).optional(),
        })
        .strict(),
    ),
    receipt: fingerprintSchema,
    templateRevision: z.string(),
    otherInputs: z.string(),
  })
  .strict();
const manifestSchema = z
  .object({
    schema: z.literal(1),
    contract: z.literal("status-layout-v1/five-phases-v1"),
    id: z.string(),
    projectRoot: z.string(),
    projectKey: z.string(),
    createdAt: z.string().datetime(),
    version: z.string(),
    sourceVersion: z.string(),
    workflow: z.string(),
    platforms: z.array(z.string()),
    runtime: z.record(z.string(), fingerprintSchema),
    reason: z.enum(["manual", "update", "restore-recovery"]),
    update: z.enum(["pending", "succeeded", "restored", "not-applicable"]),
    entries: z.array(entrySchema),
    migration: migrationSchema.optional(),
    migrationDigest: z.string().optional(),
    settlement: z
      .object({ candidate: z.string(), payload: fileSchema })
      .strict()
      .optional(),
    updatePlan: z
      .object({
        schema: z.literal(1),
        candidate: z.string(),
        payload: fileSchema,
        payloadIntent: z
          .object({ name: z.string(), object: objectSchema })
          .strict()
          .optional(),
        steps: z.array(updateStepSchema),
        directories: z.array(updateDirectorySchema),
        sidecars: z.array(migrationMoveSchema).default([]),
        specObservations: z.array(specObservationSchema).default([]),
        journalRenames: z.array(journalRenameSchema).default([]),
        task: migrationTaskPlanSchema.optional(),
        taskStagingName: z.string().optional(),
        taskIntent: z
          .object({
            stagedPath: z.string(),
            object: objectSchema,
            fingerprint: directorySchema,
          })
          .strict()
          .optional(),
        taskComplete: z.literal(true).optional(),
      })
      .strict()
      .optional(),
    restore: z
      .object({
        status: z.enum(["restoring", "complete"]),
        review: z.string(),
        recovery: z.string(),
        entries: z.array(
          z
            .object({
              path: z.string(),
              current: fingerprintSchema,
              desired: fingerprintSchema,
            })
            .strict(),
        ),
      })
      .strict()
      .optional(),
  })
  .strict();
export type AssetBackup = z.infer<typeof manifestSchema>;
type Fingerprint = z.infer<typeof fingerprintSchema>;
export type AssetUpdateStep = z.infer<typeof updateStepSchema>;
export type AssetJournalRename = z.infer<typeof journalRenameSchema>;
export type MigrationMove = z.infer<typeof migrationMoveSchema>;
type ObjectIdentity = z.infer<typeof objectSchema>;
const BACKUP_ID = /^\.backup-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}$/;
const LEGACY_ID = /^\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?$/;
const META = [".trellis/.version", ".trellis/.template-hashes.json"];
const UPDATE_RECORD = ".runtime/update-pending";
const TEMPLATE_RECORD = ".runtime/template-pending";
const RUNTIME = [
  ".trellis/scripts/common/task_layout.py",
  ".trellis/scripts/common/task_workflow.py",
];

/** Asset aliases may not enter protected data; backup storage is never aliased. */
function safePath(root: string, relative: string, literal = false): string {
  validateManagedRelativePath(relative);
  root = canonicalProjectRoot(root);
  if (relative === "AGENTS.md") readManagedMarkdown(path.join(root, relative));
  if (
    relative === CODEX_CONFIG_PATH &&
    readCodexConfig(path.join(root, relative)) === undefined
  )
    throw new Error(`Unsafe shared configuration: ${relative}`);
  let cursor = root;
  const parts = relative.split("/");
  for (const [index, part] of parts.entries()) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
      if (literal && stat.isSymbolicLink())
        throw new Error(`Symlink in update staging: ${relative}`);
      if (
        stat.isSymbolicLink() &&
        (part.startsWith(".backup-") ||
          path.basename(root).startsWith(".backup-"))
      )
        throw new Error(`Symlink in backup storage: ${relative}`);
      let resolved: string;
      try {
        resolved = fs.realpathSync(cursor);
      } catch (error) {
        if (
          stat.isSymbolicLink() &&
          (error as NodeJS.ErrnoException).code === "ENOENT"
        )
          throw new Error(`Dangling asset symlink: ${relative}`);
        throw error;
      }
      const rel = path.relative(root, resolved);
      if (
        rel === ".." ||
        rel.startsWith(`..${path.sep}`) ||
        path.isAbsolute(rel)
      )
        throw new Error(`Asset path escapes project root: ${relative}`);
      if (stat.isSymbolicLink() && isProtectedAssetPath(rel))
        throw new Error(`Asset alias enters protected data: ${relative}`);
      const targetStat = stat.isSymbolicLink() ? fs.statSync(cursor) : stat;
      if (index < parts.length - 1 && !targetStat.isDirectory())
        throw new Error(`Invalid asset parent: ${relative}`);
      cursor = resolved;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  try {
    return fs.realpathSync(cursor);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return cursor;
  }
}

function assetPath(relative: string): boolean {
  validateManagedRelativePath(relative);
  return (
    !isProtectedAssetPath(relative) &&
    (relative === "AGENTS.md" ||
      relative === ".gitattributes" ||
      ALL_MANAGED_DIRS.some(
        (entry) => relative === entry || relative.startsWith(`${entry}/`),
      ))
  );
}

function current(root: string, relative: string): Fingerprint {
  const fp = fingerprintPath(safePath(root, relative));
  if (fp.kind !== "file" && fp.kind !== "absent")
    throw new Error(`Asset must be a regular file: ${relative}`);
  return fp;
}

function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function block(content: string): string | undefined {
  return (
    managedBlock(content, TRELLIS_BLOCK_START, TRELLIS_BLOCK_END) ?? undefined
  );
}

function backupDir(root: string, id: string): string {
  if (id === UPDATE_RECORD || id === TEMPLATE_RECORD)
    return safePath(root, `.trellis/${id}`, true);
  if (!BACKUP_ID.test(id)) throw new Error(`Invalid asset backup id: ${id}`);
  return safePath(root, `.trellis/${id}`);
}

function save(root: string, backup: AssetBackup): void {
  const dir = backupDir(root, backup.id);
  const file = safePath(dir, "manifest.json", backup.id === UPDATE_RECORD);
  writeFileAtomic(
    file,
    `${JSON.stringify(
      manifestSchema.parse({
        ...backup,
        migrationDigest: backup.migration
          ? digest(migrationSchema.parse(backup.migration))
          : undefined,
        updatePlan: backup.updatePlan && {
          ...backup.updatePlan,
          steps: backup.updatePlan.steps.map((step) => ({
            ...step,
            content: undefined,
          })),
        },
      }),
      null,
      2,
    )}\n`,
    0o600,
  );
}

function readAssetManifest(root: string, id: string): AssetBackup {
  root = canonicalProjectRoot(root);
  const dir = backupDir(root, id);
  const result = manifestSchema.parse(
    JSON.parse(
      fs.readFileSync(
        safePath(dir, "manifest.json", id === UPDATE_RECORD),
        "utf-8",
      ),
    ),
  );
  if (
    result.id !== id ||
    result.projectRoot !== root ||
    result.projectKey !== projectKey(root)
  )
    throw new Error("Asset backup belongs to a different project.");
  if (result.restore && !BACKUP_ID.test(result.restore.recovery)) {
    throw new Error("Invalid asset recovery dependency.");
  }
  return result;
}

export function loadAssetBackup(root: string, id: string): AssetBackup {
  if (!BACKUP_ID.test(id)) throw new Error(`Invalid asset backup id: ${id}`);
  return loadUpdateRecord(root, id);
}

function loadUpdateRecord(root: string, id: string): AssetBackup {
  const result = readAssetManifest(root, id);
  const dir = backupDir(root, id);
  if (result.settlement) {
    if (
      id !== UPDATE_RECORD ||
      result.update !== "succeeded" ||
      result.reason !== "update" ||
      result.restore ||
      result.entries.length ||
      result.migration ||
      result.updatePlan
    )
      throw new Error("Invalid update settlement record.");
    const payload = fingerprintPath(safePath(dir, "update-plan.json", true));
    if (
      payload.kind !== "absent" &&
      !fingerprintsEqual(payload, result.settlement.payload)
    )
      throw new Error("Update settlement payload changed.");
    if (treeSize(dir).files !== (payload.kind === "absent" ? 1 : 2))
      throw new Error("Unexpected files in update settlement.");
    return result;
  }
  if (
    id === UPDATE_RECORD &&
    (result.reason !== "update" ||
      result.restore ||
      result.entries.length ||
      !!result.updatePlan === !!result.migration ||
      result.update !== "pending")
  )
    throw new Error("Invalid pending update record.");
  if (result.migration && id !== UPDATE_RECORD)
    throw new Error("Unexpected migration record in asset backup.");
  if (
    result.migrationDigest !==
    (result.migration ? digest(result.migration) : undefined)
  )
    throw new Error(
      "Migration record integrity failure; preserve the original.",
    );
  const paths = new Set<string>();
  for (const entry of result.entries) {
    if (!assetPath(entry.path) || paths.has(entry.path))
      throw new Error(`Invalid or duplicate asset scope: ${entry.path}`);
    if (entry.codexPrefix && entry.path !== CODEX_CONFIG_PATH)
      throw new Error(`Invalid scoped backup: ${entry.path}`);
    paths.add(entry.path);
    const stored = current(dir, `files/${entry.path}`);
    if (!fingerprintsEqual(stored, entry.before))
      throw new Error(`Asset backup integrity failure: ${entry.path}`);
  }
  if (result.restore) {
    if (result.restore.entries.length !== result.entries.length)
      throw new Error("Invalid restore scope.");
    const restorePaths = new Set(paths);
    for (const entry of result.restore.entries)
      if (!restorePaths.delete(entry.path))
        throw new Error("Invalid restore path.");
  }
  if (result.updatePlan) {
    const forwardPending = result.update === "pending" && !result.restore;
    if (result.reason !== "update")
      throw new Error("Invalid forward update recovery.");
    let payloadPath = safePath(dir, "update-plan.json", id === UPDATE_RECORD);
    const intent = result.updatePlan.payloadIntent;
    if (intent) {
      if (
        id !== UPDATE_RECORD ||
        !/^\.update-plan\.json\.[\d]+\.[\da-f-]{36}\.tmp$/.test(intent.name)
      )
        throw new Error("Invalid update plan publication intent.");
      const staged = safePath(dir, intent.name, true);
      if (!fs.lstatSync(payloadPath, { throwIfNoEntry: false }))
        payloadPath = staged;
      if (
        !sameObject(objectIdentity(payloadPath), intent.object) ||
        (fs.lstatSync(staged, { throwIfNoEntry: false }) &&
          !sameObject(objectIdentity(staged), intent.object))
      )
        throw new Error("Update plan publication object changed.");
    }
    if (
      !fingerprintsEqual(
        fingerprintPath(payloadPath),
        result.updatePlan.payload,
      )
    )
      throw new Error(
        "Frozen update plan integrity failure; retain the original record.",
      );
    const frozen = z
      .object({
        schema: z.literal(1),
        candidate: z.string(),
        steps: z.array(updateStepSchema),
        directories: z.array(updateDirectorySchema),
        sidecars: z.array(migrationMoveSchema).default([]),
        specObservations: z.array(specObservationSchema).default([]),
        journalRenames: z.array(journalRenameSchema).default([]),
        task: migrationTaskPlanSchema.optional(),
        taskStagingName: z.string().optional(),
      })
      .strict()
      .parse(JSON.parse(fs.readFileSync(payloadPath, "utf8")));
    if (
      frozen.candidate !== result.updatePlan.candidate ||
      frozen.steps.length !== result.updatePlan.steps.length ||
      frozen.directories.length !== result.updatePlan.directories.length ||
      JSON.stringify(frozen.sidecars) !==
        JSON.stringify(result.updatePlan.sidecars) ||
      JSON.stringify(frozen.specObservations) !==
        JSON.stringify(result.updatePlan.specObservations) ||
      frozen.journalRenames.length !==
        result.updatePlan.journalRenames.length ||
      JSON.stringify(frozen.task) !== JSON.stringify(result.updatePlan.task) ||
      frozen.taskStagingName !== result.updatePlan.taskStagingName
    )
      throw new Error(
        "Frozen update plan does not match its recovery control.",
      );
    let pendingJournal = false;
    if (forwardPending) {
      for (const move of frozen.sidecars) verifyMigrationSidecar(root, move);
    }
    const journalPaths = new Set<string>();
    for (const [index, move] of result.updatePlan.journalRenames.entries()) {
      const original = frozen.journalRenames[index];
      validateManagedRelativePath(move.from);
      validateManagedRelativePath(move.to);
      const parts = move.from.split("/");
      if (
        !original ||
        original.complete ||
        JSON.stringify({ ...move, complete: undefined }) !==
          JSON.stringify(original) ||
        (pendingJournal && move.complete) ||
        parts.length !== 4 ||
        parts[0] !== ".trellis" ||
        parts[1] !== "workspace" ||
        !/^traces-.*\.md$/.test(parts[3] ?? "") ||
        move.to !==
          `${path.posix.dirname(move.from)}/${path.posix.basename(move.from).replace("traces-", "journal-")}` ||
        journalPaths.has(move.from) ||
        journalPaths.has(move.to)
      )
        throw new Error(`Invalid workspace journal rename: ${move.from}`);
      journalPaths.add(move.from);
      journalPaths.add(move.to);
      if (!move.complete) pendingJournal = true;
    }
    const directoryPaths = new Set<string>();
    const observedSpecs = new Set<string>();
    for (const observation of result.updatePlan.specObservations) {
      validateManagedRelativePath(observation.path);
      if (
        !observation.path.startsWith(".trellis/spec/") ||
        observedSpecs.has(observation.path)
      )
        throw new Error(`Invalid spec observation: ${observation.path}`);
      observedSpecs.add(observation.path);
    }
    let directoryPending = false;
    for (const [index, directory] of result.updatePlan.directories.entries()) {
      const original = frozen.directories[index];
      if (
        !original ||
        original.complete ||
        (directory.complete && !directory.object) ||
        JSON.stringify({
          ...directory,
          object: original.object,
          complete: undefined,
        }) !== JSON.stringify(original) ||
        directoryPaths.has(directory.path) ||
        (directoryPending && directory.complete)
      )
        throw new Error(`Invalid update directory intent: ${directory.path}`);
      directoryPaths.add(directory.path);
      if (!directory.complete) directoryPending = true;
      validateManagedRelativePath(directory.path);
      validateManagedRelativePath(directory.stagedPath);
      const target = forwardPending
        ? assertSafeManagedPath(root, directory.path)
        : path.join(root, directory.path);
      const staged = forwardPending
        ? safePath(root, directory.stagedPath, true)
        : path.join(root, directory.stagedPath);
      if (
        !path.basename(staged).startsWith(`.${path.basename(target)}.update-`)
      )
        throw new Error(
          `Invalid update directory staging object: ${directory.path}`,
        );
    }
    if (
      (directoryPending || pendingJournal) &&
      (result.updatePlan.steps.some((step) => step.intent) ||
        result.updatePlan.taskIntent)
    )
      throw new Error(
        "Update writes precede their directory publication facts.",
      );
    if (
      directoryPending &&
      result.updatePlan.journalRenames.some((move) => move.complete)
    )
      throw new Error(
        "Workspace journal publication precedes its directory facts.",
      );
    const steps = new Set<string>();
    let incomplete = false;
    for (const [index, step] of result.updatePlan.steps.entries()) {
      validateManagedRelativePath(step.path);
      if (
        step.stagingName &&
        (path.basename(step.stagingName) !== step.stagingName ||
          step.stagingName.includes("\\") ||
          !step.stagingName.startsWith(`.${path.posix.basename(step.path)}.`))
      )
        throw new Error(`Invalid frozen publication temporary: ${step.path}`);
      const original = frozen.steps[index];
      if (
        !original ||
        original.intent ||
        original.complete ||
        step.content !== undefined ||
        JSON.stringify({ ...step, intent: undefined, complete: undefined }) !==
          JSON.stringify({ ...original, content: undefined }) ||
        (incomplete && step.intent)
      )
        throw new Error(
          `Frozen update step differs from its original input: ${step.path}`,
        );
      step.content = original.content;
      if (
        step.cacheSource &&
        (step.after.kind !== "absent" || !assetPath(step.cacheSource.path))
      )
        throw new Error(`Invalid retired-script witness: ${step.path}`);
      if (
        (!(id === UPDATE_RECORD
          ? assetPath(step.path)
          : paths.has(step.path)) &&
          !step.path.startsWith(".trellis/spec/")) ||
        steps.has(step.path) ||
        (step.codexPrefix && step.path !== CODEX_CONFIG_PATH) ||
        (step.after.kind === "file") !== (step.content !== undefined) ||
        (step.complete && (!step.intent || incomplete))
      )
        throw new Error(`Invalid forward update step: ${step.path}`);
      if (!step.complete) incomplete = true;
      steps.add(step.path);
      if (step.intent) {
        validateManagedRelativePath(step.intent.stagedPath);
        const target = forwardPending
          ? safePath(root, step.path)
          : path.join(root, step.path);
        const staged = forwardPending
          ? safePath(root, step.intent.stagedPath, true)
          : path.join(root, step.intent.stagedPath);
        const retiredParent =
          step.complete &&
          step.after.kind === "absent" &&
          !fs.existsSync(path.dirname(target)) &&
          !fs.existsSync(staged);
        if (
          (forwardPending &&
            !retiredParent &&
            fs.realpathSync(path.dirname(target)) !== path.dirname(staged)) ||
          (step.stagingName && path.basename(staged) !== step.stagingName) ||
          !path.basename(staged).startsWith(`.${path.basename(target)}.`)
        )
          throw new Error(`Invalid update publication intent: ${step.path}`);
      }
    }
    const { task, taskIntent, taskComplete, taskStagingName } =
      result.updatePlan;
    if (
      taskStagingName &&
      (task?.kind !== "new" ||
        path.basename(taskStagingName) !== taskStagingName ||
        taskStagingName.includes("\\") ||
        !taskStagingName.startsWith(
          `.${path.posix.basename(task.relativePath)}.preparing-`,
        ))
    )
      throw new Error("Invalid frozen native task staging name.");
    if (
      ((taskIntent || taskComplete) && task?.kind !== "new") ||
      (taskComplete && !taskIntent)
    )
      throw new Error("Invalid migration task publication state.");
    if (
      task?.kind === "new" &&
      (task.identity !== `migrate-to-${result.version}` ||
        task.record.id !== task.identity ||
        task.record.name !== task.identity ||
        task.record.status !== "planning" ||
        !/^\d{2}-\d{2}$/.test(
          path.posix.basename(task.relativePath).slice(0, 5),
        ) ||
        task.relativePath !==
          `.trellis/tasks/planning/${path.posix.basename(task.relativePath).slice(0, 5)}-${task.identity}`)
    )
      throw new Error("Invalid native migration task plan.");
    if (task?.kind === "new" && taskIntent) {
      validateManagedRelativePath(taskIntent.stagedPath);
      const target = forwardPending
        ? assertSafeManagedPath(root, task.relativePath)
        : path.join(root, task.relativePath);
      const staged = forwardPending
        ? safePath(root, taskIntent.stagedPath, true)
        : path.join(root, taskIntent.stagedPath);
      if (forwardPending && !fs.existsSync(path.dirname(target)))
        throw new Error(
          `Migration task publication parent disappeared: ${task.relativePath}`,
        );
      if (
        (forwardPending &&
          fs.realpathSync(path.dirname(target)) !== path.dirname(staged)) ||
        (taskStagingName && path.basename(staged) !== taskStagingName) ||
        !path
          .basename(staged)
          .startsWith(`.${path.basename(target)}.preparing-`)
      )
        throw new Error("Invalid migration task staging intent.");
    }
  }
  if (
    treeSize(dir).files !==
    1 +
      (result.updatePlan ? 1 : 0) +
      (result.updatePlan?.payloadIntent &&
      fs.existsSync(path.join(dir, "update-plan.json")) &&
      fs.existsSync(path.join(dir, result.updatePlan.payloadIntent.name))
        ? 1
        : 0) +
      result.entries.filter((entry) => entry.before.kind === "file").length
  )
    throw new Error(
      "Unexpected files in asset backup; retained for inspection.",
    );
  return result;
}

export function objectIdentity(
  file: string,
  directory = false,
): ObjectIdentity | undefined {
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!(directory ? stat.isDirectory() : stat.isFile()))
    throw new Error(`Update object has an unexpected type: ${file}`);
  return { dev: stat.dev.toString(), ino: stat.ino.toString() };
}

export function sameObject(
  actual: ObjectIdentity | undefined,
  expected: ObjectIdentity | undefined,
): boolean {
  return actual?.dev === expected?.dev && actual?.ino === expected?.ino;
}

function createUpdateDirectory(root: string): void {
  const dir = backupDir(root, UPDATE_RECORD);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
}

export function beginMigration(
  root: string,
  migration: z.infer<typeof migrationSchema>,
): AssetBackup {
  root = canonicalProjectRoot(root);
  const record = assetManifest(root, UPDATE_RECORD, "update", []);
  record.migration = migration;
  createUpdateDirectory(root);
  save(root, record);
  return record;
}

export function recordMigration(root: string, record: AssetBackup): void {
  if (record.id !== UPDATE_RECORD || !record.migration)
    throw new Error("Not a pending migration.");
  save(root, record);
}

export function verifyMigrationSidecar(
  root: string,
  move: MigrationMove,
): void {
  if (!move.sidecar) return;
  const file = safePath(root, move.sidecar, true);
  if (
    move.sidecar !== `${move.to ?? move.from}.backup` ||
    !move.sidecarObject ||
    !sameObject(objectIdentity(file), move.sidecarObject) ||
    !fingerprintsEqual(fingerprintPath(file), move.source)
  )
    throw new Error(`Migration sidecar changed: ${move.sidecar}`);
}

/** Freeze only the proposed writes, not a copy of the installed assets. */
export function prepareAssetUpdate(
  root: string,
  id: string | undefined,
  candidate: string,
  steps: AssetUpdateStep[],
  task?: MigrationTaskPlan,
  specObservations: { path: string; before: Fingerprint }[] = [],
  journalRenames: AssetJournalRename[] = [],
): AssetBackup {
  root = canonicalProjectRoot(root);
  const backup = id
    ? loadUpdateRecord(root, id)
    : assetManifest(root, UPDATE_RECORD, "update", []);
  if (backup.migration?.moves.some((move) => !move.complete))
    throw new Error("Migration is not fully settled.");
  if (backup.migration && backup.migration.candidate !== candidate)
    throw new Error("Migration candidate changed.");
  const continuingMigration = !!backup.migration;
  const sidecars = backup.migration?.moves.filter((move) => move.sidecar) ?? [];
  for (const move of sidecars) verifyMigrationSidecar(root, move);
  delete backup.migration;
  id = backup.id;
  if (backup.update !== "pending" || backup.updatePlan)
    throw new Error("The original asset update plan cannot be replaced.");
  for (const step of steps) {
    const entry = backup.entries.find((item) => item.path === step.path);
    if (
      (!(id === UPDATE_RECORD ? assetPath(step.path) : entry) &&
        !step.path.startsWith(".trellis/spec/")) ||
      step.intent ||
      step.complete ||
      !fingerprintsEqual(current(root, step.path), step.before) ||
      (entry &&
        !entry.codexPrefix &&
        !fingerprintsEqual(entry.before, step.before))
    )
      throw new Error(`Update changed before plan publication: ${step.path}`);
    if (
      step.cacheSource &&
      !fingerprintsEqual(
        current(root, step.cacheSource.path),
        step.cacheSource.before,
      )
    )
      throw new Error(
        `Retired script changed before cache deletion: ${step.cacheSource.path}`,
      );
    if (step.after.kind === "file")
      step.stagingName = `.${path.posix.basename(step.path)}.${process.pid}.${randomUUID()}.tmp`;
  }
  for (const observation of specObservations) {
    validateManagedRelativePath(observation.path);
    if (!observation.path.startsWith(".trellis/spec/"))
      throw new Error(`Invalid spec observation: ${observation.path}`);
    if (!fingerprintsEqual(current(root, observation.path), observation.before))
      throw new Error(
        `Spec changed before plan publication: ${observation.path}`,
      );
  }
  for (const move of journalRenames) {
    const source = safePath(root, move.from, true);
    const target = safePath(root, move.to, true);
    if (
      move.complete ||
      !fingerprintsEqual(fingerprintPath(source), move.before) ||
      !sameObject(objectIdentity(source), move.object) ||
      fs.lstatSync(target, { throwIfNoEntry: false })
    )
      throw new Error(
        `Workspace journal changed before plan publication: ${move.from}`,
      );
  }
  const missing = new Set<string>();
  for (const relative of [
    ...steps.map((step) => step.path),
    ...(task?.kind === "new" ? [task.relativePath] : []),
  ]) {
    let parent = path.posix.dirname(relative);
    while (parent !== ".") {
      const absolute = assertSafeManagedPath(root, parent);
      const stat = fs.lstatSync(absolute, { throwIfNoEntry: false });
      if (stat) {
        if (!fs.statSync(absolute).isDirectory())
          throw new Error(`Invalid update parent directory: ${parent}`);
        break;
      }
      missing.add(parent);
      parent = path.posix.dirname(parent);
    }
  }
  const directories: z.infer<typeof updateDirectorySchema>[] = [];
  for (const relative of [...missing].sort(
    (a, b) => a.split("/").length - b.split("/").length,
  )) {
    const target = assertSafeManagedPath(root, relative);
    let parent = path.dirname(target);
    while (!fs.existsSync(parent)) parent = path.dirname(parent);
    parent = fs.realpathSync(parent);
    const staged = path.join(
      parent,
      `.${path.basename(target)}.update-${randomUUID()}`,
    );
    const mode = process.platform === "win32" ? 0 : 0o777 & ~process.umask();
    directories.push({
      path: relative,
      stagedPath: path.relative(root, staged).split(path.sep).join("/"),
      mode,
    });
  }
  const taskStagingName =
    task?.kind === "new"
      ? `.${path.posix.basename(task.relativePath)}.preparing-${randomUUID()}`
      : undefined;
  const payload = `${JSON.stringify({ schema: 1, candidate, steps, directories, sidecars, task, taskStagingName, specObservations, journalRenames })}\n`;
  const dir = backupDir(root, id);
  if (id === UPDATE_RECORD && !continuingMigration) createUpdateDirectory(root);
  const payloadPath = safePath(dir, "update-plan.json", true);
  const plan: NonNullable<AssetBackup["updatePlan"]> = {
    schema: 1,
    candidate,
    steps,
    directories,
    sidecars,
    task,
    taskStagingName,
    specObservations,
    journalRenames,
    payload: expectedFileFingerprint(
      payload,
      process.platform === "win32" ? 0 : 0o600,
    ),
  };
  backup.updatePlan = plan;
  writeFileAtomic(
    payloadPath,
    payload,
    0o600,
    true,
    id === UPDATE_RECORD
      ? (staged) => {
          const object = objectIdentity(staged);
          if (
            !object ||
            !fingerprintsEqual(fingerprintPath(staged), plan.payload)
          )
            throw new Error(
              "Frozen update plan failed publication verification.",
            );
          plan.payloadIntent = { name: path.basename(staged), object };
          save(root, backup);
        }
      : undefined,
  );
  delete plan.payloadIntent;
  save(root, backup);
  return loadUpdateRecord(root, id);
}

/** Resume only publications backed by the original intent and physical object. */
export function executeAssetUpdate(
  root: string,
  backup: AssetBackup,
  candidate: string,
  verify: () => void,
  readOnly = false,
): void {
  root = canonicalProjectRoot(root);
  backup = loadUpdateRecord(root, backup.id);
  const plan = backup.updatePlan;
  if (
    plan?.candidate !== candidate ||
    backup.version !== VERSION ||
    backup.update !== "pending"
  )
    throw new Error(
      `Original update candidate unavailable: ${backup.id}; use its original CLI and frozen plan, or inspect the protected backup.`,
    );
  const drift = (relative: string): never => {
    throw new Error(
      `Pending update object changed or publication is unproven: ${relative}; preserve the original intent and both objects before recovery.`,
    );
  };
  const matches = (
    file: string,
    fingerprint: Fingerprint,
    object: ObjectIdentity | undefined,
  ): boolean =>
    fingerprintsEqual(fingerprintPath(file), fingerprint) &&
    sameObject(objectIdentity(file), object);
  const publicationMatches = (step: AssetUpdateStep): boolean => {
    if (!step.intent) return false;
    const target = safePath(root, step.path);
    return step.after.kind === "file"
      ? matches(target, step.after, step.intent.stagedObject)
      : fingerprintPath(target).kind === "absent" &&
          matches(
            safePath(root, step.intent.stagedPath, true),
            step.before,
            step.intent.stagedObject,
          );
  };
  const journalPublished = (move: AssetJournalRename): boolean =>
    fingerprintPath(safePath(root, move.from, true)).kind === "absent" &&
    matches(safePath(root, move.to, true), move.before, move.object);
  const journalLinked = (move: AssetJournalRename): boolean =>
    matches(safePath(root, move.from, true), move.before, move.object) &&
    matches(safePath(root, move.to, true), move.before, move.object);
  const verifyJournals = (): void => {
    for (const move of plan.journalRenames) {
      if (journalPublished(move)) continue;
      if (!move.complete && journalLinked(move)) continue;
      if (
        move.complete ||
        !matches(safePath(root, move.from, true), move.before, move.object) ||
        fs.lstatSync(safePath(root, move.to, true), { throwIfNoEntry: false })
      )
        drift(move.from);
    }
  };
  verifyJournals();
  const verifyCacheSource = (step: AssetUpdateStep): void => {
    const source = step.cacheSource;
    if (!source) return;
    const earlier = plan.steps
      .slice(0, plan.steps.indexOf(step))
      .find((entry) => entry.path === source.path);
    const expected =
      earlier && (earlier.complete || publicationMatches(earlier))
        ? earlier.after
        : source.before;
    if (!fingerprintsEqual(current(root, source.path), expected))
      throw new Error(
        `Retired script changed before cache deletion: ${source.path}`,
      );
  };
  const taskMatches = (directory: string): boolean => {
    const intent = plan.taskIntent;
    return (
      !!intent &&
      sameObject(objectIdentity(directory, true), intent.object) &&
      fingerprintsEqual(fingerprintPath(directory), intent.fingerprint)
    );
  };
  const inspectTask = (): void => {
    const task = plan.task;
    if (!task) return;
    const existing = findMigrationTask(root, task.identity);
    if (task.kind === "existing") {
      if (!existing)
        throw new Error(
          `Required migration task disappeared: ${task.identity}`,
        );
      return;
    }
    const target = assertSafeManagedPath(root, task.relativePath);
    if (!plan.taskIntent) {
      if (existing || fs.lstatSync(target, { throwIfNoEntry: false }))
        throw new Error(
          `Migration task appeared after preview: ${task.identity}; preserve it and review the update`,
        );
      if (plan.taskStagingName) {
        const staged = assertSafeManagedPath(
          root,
          `${path.posix.dirname(task.relativePath)}/${plan.taskStagingName}`,
        );
        if (fs.lstatSync(staged, { throwIfNoEntry: false })) drift(staged);
      }
      return;
    }
    if (existing === target && taskMatches(target)) return;
    const staged = safePath(root, plan.taskIntent.stagedPath, true);
    if (
      !plan.taskComplete &&
      !existing &&
      !fs.lstatSync(target, { throwIfNoEntry: false }) &&
      taskMatches(staged)
    )
      return;
    drift(task.relativePath);
  };
  const publishTask = (): void => {
    const task = plan.task;
    if (!task) return;
    inspectTask();
    if (task.kind === "existing" || plan.taskComplete) return;
    const target = assertSafeManagedPath(root, task.relativePath);
    if (plan.taskIntent) {
      if (!taskMatches(target)) {
        const staged = safePath(root, plan.taskIntent.stagedPath, true);
        publishPreparedTaskSkeleton(staged, target, task.identity, () => {
          if (!taskMatches(staged)) drift(task.relativePath);
        });
      }
    } else {
      applyMigrationTask(
        root,
        task,
        (staged) => {
          const object = objectIdentity(staged, true);
          const fingerprint = fingerprintPath(staged);
          if (!object || fingerprint.kind !== "directory")
            return drift(task.relativePath);
          plan.taskIntent = {
            stagedPath: path
              .relative(root, fs.realpathSync(staged))
              .split(path.sep)
              .join("/"),
            object,
            fingerprint,
          };
          save(root, backup);
          if (!taskMatches(staged)) drift(task.relativePath);
        },
        plan.taskStagingName,
      );
    }
    if (
      findMigrationTask(root, task.identity) !== target ||
      !taskMatches(target)
    )
      drift(task.relativePath);
    plan.taskComplete = true;
    save(root, backup);
  };
  inspectTask();
  const directoryMatches = (
    file: string,
    directory: z.infer<typeof updateDirectorySchema>,
  ): boolean => {
    const actual = fs.lstatSync(file, { throwIfNoEntry: false });
    return (
      !!actual?.isDirectory() &&
      sameObject(objectIdentity(file, true), directory.object) &&
      (process.platform === "win32" ? 0 : actual.mode & 0o7777) ===
        directory.mode
    );
  };
  for (const directory of plan.directories) {
    const target = assertSafeManagedPath(root, directory.path);
    const staged = safePath(root, directory.stagedPath, true);
    if (!directory.object) {
      if (
        fs.lstatSync(target, { throwIfNoEntry: false }) ||
        fs.lstatSync(staged, { throwIfNoEntry: false })
      )
        drift(directory.path);
      continue;
    }
    if (directoryMatches(target, directory)) continue;
    if (
      directory.complete ||
      fs.lstatSync(target, { throwIfNoEntry: false }) ||
      !directoryMatches(staged, directory) ||
      fs.readdirSync(staged).length !== 0
    )
      drift(directory.path);
  }
  const changedPaths = new Set(plan.steps.map((step) => step.path));
  const verifyUnchanged = (): void => {
    for (const observation of plan.specObservations) {
      if (
        !changedPaths.has(observation.path) &&
        !fingerprintsEqual(current(root, observation.path), observation.before)
      )
        drift(observation.path);
    }
    for (const entry of backup.entries) {
      if (changedPaths.has(entry.path)) continue;
      let actual = current(root, entry.path);
      if (entry.codexPrefix && actual.kind === "file") {
        const content = readCodexConfig(path.join(root, entry.path));
        const prefix =
          typeof content === "string" && splitCodexConfig(content)?.prefix;
        if (typeof prefix !== "string") return drift(entry.path);
        actual = expectedFileFingerprint(prefix, actual.mode);
      }
      if (!fingerprintsEqual(actual, entry.before)) drift(entry.path);
    }
  };
  verifyUnchanged();
  const cleanStaging = (step: AssetUpdateStep): void => {
    if (!step.intent) return;
    const staged = safePath(root, step.intent.stagedPath, true);
    if (!fs.lstatSync(staged, { throwIfNoEntry: false })) return;
    if (
      !matches(
        staged,
        step.after.kind === "absent" ? step.before : step.after,
        step.intent.stagedObject,
      )
    )
      drift(step.path);
    fs.unlinkSync(staged);
  };
  // Validate the whole frozen frontier before resuming any remaining write.
  for (const step of plan.steps) {
    const target = safePath(root, step.path);
    verifyCacheSource(step);
    if (step.complete) {
      if (
        !step.intent ||
        !matches(
          target,
          step.after,
          step.after.kind === "absent" ? undefined : step.intent.stagedObject,
        )
      )
        drift(step.path);
    } else if (!step.intent) {
      if (!fingerprintsEqual(fingerprintPath(target), step.before))
        drift(step.path);
      if (
        step.stagingName &&
        fs.lstatSync(path.join(path.dirname(target), step.stagingName), {
          throwIfNoEntry: false,
        })
      )
        drift(step.path);
    } else {
      const staged = safePath(root, step.intent.stagedPath, true);
      const published = publicationMatches(step);
      if (!published && !matches(target, step.before, step.intent.beforeObject))
        drift(step.path);
      if (
        !published &&
        step.after.kind === "file" &&
        !fs.lstatSync(staged, { throwIfNoEntry: false })
      )
        drift(step.intent.stagedPath);
      if (
        !published &&
        fs.lstatSync(staged, { throwIfNoEntry: false }) &&
        (step.after.kind !== "file" ||
          !matches(staged, step.after, step.intent.stagedObject))
      )
        drift(step.intent.stagedPath);
    }
  }
  if (readOnly) return;
  if (plan.payloadIntent) {
    const dir = backupDir(root, backup.id);
    const staged = safePath(dir, plan.payloadIntent.name, true);
    const target = safePath(dir, "update-plan.json", true);
    if (!fs.lstatSync(target, { throwIfNoEntry: false }))
      publishPreparedFile(staged, target, true);
    else if (fs.lstatSync(staged, { throwIfNoEntry: false }))
      fs.unlinkSync(staged);
    delete plan.payloadIntent;
    save(root, backup);
  }
  for (const directory of plan.directories) {
    if (directory.complete) continue;
    const target = assertSafeManagedPath(root, directory.path);
    const staged = safePath(root, directory.stagedPath, true);
    if (!directory.object) {
      fs.mkdirSync(staged, { mode: directory.mode });
      directory.object = objectIdentity(staged, true);
      if (!directory.object) drift(directory.path);
      save(root, backup);
    }
    if (!directoryMatches(target, directory)) {
      if (
        fs.lstatSync(target, { throwIfNoEntry: false }) ||
        !directoryMatches(staged, directory) ||
        fs.readdirSync(staged).length !== 0
      )
        drift(directory.path);
      fs.renameSync(staged, target);
      if (!directoryMatches(target, directory)) drift(directory.path);
    }
    directory.complete = true;
    save(root, backup);
  }
  for (const move of plan.journalRenames) {
    if (move.complete) continue;
    verifyJournals();
    if (!journalPublished(move)) {
      const source = safePath(root, move.from, true);
      const target = safePath(root, move.to, true);
      if (journalLinked(move)) fs.unlinkSync(source);
      else publishPreparedFile(source, target, true);
      if (!journalPublished(move)) drift(move.from);
    }
    move.complete = true;
    save(root, backup);
  }
  for (const step of plan.steps) {
    const target = safePath(root, step.path);
    verifyCacheSource(step);
    if (step.complete) {
      cleanStaging(step);
      continue;
    }
    if (step.path === ".trellis/.version") {
      publishTask();
      verify();
    }
    if (step.intent) {
      const staged = safePath(root, step.intent.stagedPath, true);
      const published = publicationMatches(step);
      if (published) {
        step.complete = true;
        save(root, backup);
        cleanStaging(step);
        continue;
      }
      if (!matches(target, step.before, step.intent.beforeObject))
        drift(step.path);
      if (fs.lstatSync(staged, { throwIfNoEntry: false })) {
        if (
          step.after.kind !== "file" ||
          !matches(staged, step.after, step.intent.stagedObject)
        )
          drift(step.intent.stagedPath);
        publishPreparedFile(staged, target, step.before.kind === "absent");
        if (!matches(target, step.after, step.intent.stagedObject))
          drift(step.path);
        step.complete = true;
        save(root, backup);
        cleanStaging(step);
        continue;
      }
    } else if (!fingerprintsEqual(fingerprintPath(target), step.before)) {
      drift(step.path);
    }
    const beforeObject = objectIdentity(target);
    if (step.after.kind === "absent") {
      if (step.before.kind !== "file" || !beforeObject) return drift(step.path);
      const staged = path.join(
        path.dirname(target),
        `.${path.basename(target)}.update-${randomUUID()}.removed`,
      );
      step.intent = {
        stagedPath: path.relative(root, staged).split(path.sep).join("/"),
        stagedObject: beforeObject,
        beforeObject,
      };
      save(root, backup);
      if (!matches(target, step.before, beforeObject)) drift(step.path);
      fs.renameSync(target, staged);
      if (
        fingerprintPath(target).kind !== "absent" ||
        !matches(staged, step.before, beforeObject)
      )
        drift(step.path);
    } else {
      let content = step.content;
      if (content === undefined) return drift(step.path);
      if (step.codexPrefix) {
        const existing = readCodexConfig(target);
        const suffix =
          typeof existing === "string"
            ? splitCodexConfig(existing)?.suffix
            : "";
        if (suffix === undefined) return drift(step.path);
        content += suffix;
      }
      if (
        !fingerprintsEqual(
          expectedFileFingerprint(content, step.after.mode),
          step.after,
        )
      )
        drift(step.path);
      writeFileAtomic(
        target,
        content,
        step.after.mode,
        step.before.kind === "absent",
        (staged) => {
          const stagedObject = objectIdentity(staged);
          if (!stagedObject || !matches(target, step.before, beforeObject))
            return drift(step.path);
          step.intent = {
            stagedPath: path
              .relative(root, fs.realpathSync(staged))
              .split(path.sep)
              .join("/"),
            stagedObject,
            ...(beforeObject ? { beforeObject } : {}),
          };
          save(root, backup);
        },
        step.stagingName,
      );
      if (
        !step.intent ||
        !matches(target, step.after, step.intent.stagedObject)
      )
        drift(step.path);
    }
    step.complete = true;
    save(root, backup);
    cleanStaging(step);
  }
  publishTask();
  verify();
  inspectTask();
  verifyUnchanged();
  verifyJournals();
  for (const move of plan.sidecars) verifyMigrationSidecar(root, move);
  for (const directory of plan.directories)
    if (
      !directoryMatches(assertSafeManagedPath(root, directory.path), directory)
    )
      drift(directory.path);
  for (const step of plan.steps) {
    verifyCacheSource(step);
    if (
      !step.complete ||
      !step.intent ||
      !matches(
        safePath(root, step.path),
        step.after,
        step.after.kind === "absent" ? undefined : step.intent.stagedObject,
      )
    )
      drift(step.path);
  }
  for (const step of plan.steps) {
    if (step.after.kind === "absent")
      cleanupEmptyDirs(
        root,
        path.posix.dirname(step.path),
        (_relative, error) => {
          throw error;
        },
      );
  }
  bindAssetUpdate(root, backup.id);
}

export function assetBackupScope(
  root: string,
  extra: Iterable<string> = [],
): string[] {
  return [...new Set([...Object.keys(loadHashes(root)), ...META, ...extra])]
    .filter((relative) => {
      if (!assetPath(relative)) return false;
      if (relative !== CODEX_CONFIG_PATH) return true;
      const content = readCodexConfig(path.join(root, relative));
      return (
        content === null ||
        (typeof content === "string" &&
          !!ownedCodexConfig(content, loadHashes(root)[relative]))
      );
    })
    .sort();
}

/** Caller holds the shared maintenance lock through the associated asset writes. */
export function createAssetBackup(
  root: string,
  reason: AssetBackup["reason"] = "manual",
  paths = assetBackupScope(root),
): AssetBackup {
  root = canonicalProjectRoot(root);
  const id = `.backup-${new Date().toISOString().replace(/[:.]/g, "-")}-${randomUUID()}`;
  const dir = backupDir(root, id);
  const staging = safePath(root, `.trellis/.backup-preparing-${randomUUID()}`);
  const scope = [...new Set(paths)].sort();
  const codexFile = path.join(root, CODEX_CONFIG_PATH);
  const codexBefore = scope.includes(CODEX_CONFIG_PATH)
    ? readCodexConfig(codexFile)
    : null;
  const codexPrefix =
    typeof codexBefore === "string"
      ? ownedCodexConfig(codexBefore, loadHashes(root)[CODEX_CONFIG_PATH])
          ?.prefix
      : undefined;
  const entries: AssetBackup["entries"] = scope.map((relative) => {
    if (!assetPath(relative))
      throw new Error(`Protected or unmanaged asset: ${relative}`);
    if (relative === CODEX_CONFIG_PATH && codexBefore !== null) {
      if (codexPrefix === undefined)
        throw new Error(
          `Shared config ownership changed before backup: ${relative}`,
        );
      return {
        path: relative,
        codexPrefix: true,
        before: {
          kind: "file",
          sha256: createHash("sha256").update(codexPrefix).digest("hex"),
          size: Buffer.byteLength(codexPrefix),
          mode: fs.statSync(codexFile).mode & 0o7777,
        },
      };
    }
    if (relative === CODEX_CONFIG_PATH)
      return { path: relative, codexPrefix: true, before: { kind: "absent" } };
    return { path: relative, before: current(root, relative) };
  });
  fs.mkdirSync(staging, { mode: 0o700 });
  for (const entry of entries) {
    if (entry.before.kind === "absent") continue;
    const source = safePath(root, entry.path);
    const target = safePath(staging, `files/${entry.path}`);
    fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
    if (entry.codexPrefix && codexPrefix !== undefined)
      fs.writeFileSync(target, codexPrefix, {
        flag: "wx",
        mode: entry.before.mode,
      });
    else fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") fs.chmodSync(target, entry.before.mode);
    if (
      !fingerprintsEqual(
        current(staging, `files/${entry.path}`),
        entry.before,
      ) ||
      (entry.codexPrefix
        ? readCodexConfig(codexFile) !== codexBefore
        : !fingerprintsEqual(current(root, entry.path), entry.before))
    )
      throw new Error(`Asset changed during backup: ${entry.path}`);
  }
  const backup = assetManifest(root, id, reason, entries);
  fs.writeFileSync(
    path.join(staging, "manifest.json"),
    `${JSON.stringify(manifestSchema.parse(backup), null, 2)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  fs.renameSync(staging, dir);
  return loadAssetBackup(root, id);
}

function assetManifest(
  root: string,
  id: string,
  reason: AssetBackup["reason"],
  entries: AssetBackup["entries"],
): AssetBackup {
  const versionFile = safePath(root, ".trellis/.version");
  const workflowFile = safePath(root, ".trellis/workflow.md");
  return {
    schema: 1,
    contract: "status-layout-v1/five-phases-v1",
    id,
    projectRoot: root,
    projectKey: projectKey(root),
    createdAt: new Date().toISOString(),
    version: VERSION,
    sourceVersion: fs.existsSync(versionFile)
      ? fs.readFileSync(versionFile, "utf-8").trim()
      : "unknown",
    workflow: fs.existsSync(workflowFile)
      ? digest(fs.readFileSync(workflowFile))
      : "absent",
    runtime: Object.fromEntries(
      RUNTIME.map((relative) => [relative, current(root, relative)]),
    ),
    platforms: [...getConfiguredPlatforms(root)],
    reason,
    update: reason === "update" ? "pending" : "not-applicable",
    entries,
  };
}

export function bindAssetUpdate(root: string, id: string): void {
  const backup = loadUpdateRecord(root, id);
  if (
    backup.updatePlan &&
    (backup.updatePlan.directories.some((entry) => !entry.complete) ||
      backup.updatePlan.steps.some((step) => !step.complete) ||
      backup.updatePlan.journalRenames.some((move) => !move.complete) ||
      (backup.updatePlan.task?.kind === "new" &&
        !backup.updatePlan.taskComplete))
  )
    throw new Error("Frozen update publications are not fully settled.");
  if (id === UPDATE_RECORD) {
    if (!backup.updatePlan)
      throw new Error("Missing completed publication plan.");
    backup.settlement = {
      candidate: backup.updatePlan.candidate,
      payload: backup.updatePlan.payload,
    };
    delete backup.updatePlan;
    backup.update = "succeeded";
    save(root, backup);
    retireUpdateRecord(root);
    return;
  }
  for (const entry of backup.entries) {
    entry.after = current(root, entry.path);
    if (entry.path === "AGENTS.md" && entry.after.kind === "file") {
      const managed = block(
        readManagedMarkdown(safePath(root, entry.path)) ?? "",
      );
      if (managed !== undefined) entry.afterBlock = digest(managed);
    }
    if (entry.codexPrefix && entry.after.kind === "file") {
      const text = readCodexConfig(path.join(root, entry.path));
      const managed =
        typeof text === "string" ? splitCodexConfig(text)?.prefix : undefined;
      if (managed !== undefined) entry.afterBlock = digest(managed);
    }
  }
  backup.update = "succeeded";
  save(root, backup);
}

function retireUpdateRecord(root: string): void {
  const record = loadUpdateRecord(root, UPDATE_RECORD);
  if (!record.settlement) throw new Error("Cannot retire a pending update.");
  const dir = backupDir(root, UPDATE_RECORD);
  const payload = safePath(dir, "update-plan.json", true);
  if (fs.lstatSync(payload, { throwIfNoEntry: false })) fs.unlinkSync(payload);
  fs.unlinkSync(safePath(dir, "manifest.json", true));
  fs.rmdirSync(dir);
}

export interface BackupInventoryItem {
  id: string;
  path: string;
  kind: "complete" | "legacy" | "sidecar" | "protected";
  bytes: number;
  files: number;
  fingerprint: string;
  unresolved?: boolean;
  problem?: string;
}

function treeSize(root: string): { bytes: number; files: number } {
  const stat = fs.lstatSync(root);
  if (stat.isSymbolicLink()) throw new Error("Symlink in backup storage.");
  if (stat.isFile()) return { bytes: stat.size, files: 1 };
  if (!stat.isDirectory())
    throw new Error("Unsupported backup storage object.");
  const total = { bytes: 0, files: 0 };
  for (const name of fs.readdirSync(root)) {
    const size = treeSize(path.join(root, name));
    total.bytes += size.bytes;
    total.files += size.files;
  }
  return total;
}

function verifyLegacyBackup(root: string): void {
  const version = fs
    .readFileSync(path.join(root, ".backup-complete"), "utf-8")
    .trim();
  if (!/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))
    throw new Error("Unknown legacy completion marker.");
  const hashes = loadHashes(root);
  if (!Object.keys(hashes).length)
    throw new Error("Legacy backup ownership cannot be verified; retained.");
  const visit = (relative: string): void => {
    const absolute = path.join(root, relative);
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink())
      throw new Error("Symlink in legacy backup storage.");
    if (relative === ".backup-complete" || META.includes(relative)) {
      if (!stat.isFile()) throw new Error("Invalid legacy metadata.");
      return;
    }
    if (
      relative &&
      !assetPath(relative) &&
      !(
        stat.isDirectory() &&
        !isProtectedAssetPath(relative) &&
        ALL_MANAGED_DIRS.some((entry) => entry.startsWith(`${relative}/`))
      )
    )
      throw new Error(`Protected or unknown legacy scope: ${relative}`);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(absolute))
        visit(relative ? `${relative}/${name}` : name);
    } else if (
      !stat.isFile() ||
      hashes[relative] !== computeHash(fs.readFileSync(absolute, "utf-8"))
    )
      throw new Error(`Legacy backup ownership mismatch: ${relative}`);
  };
  visit("");
}

export function listAssetBackups(root: string): BackupInventoryItem[] {
  const workflow = safePath(root, ".trellis");
  if (!fs.existsSync(workflow)) return [];
  const result: BackupInventoryItem[] = [];
  const activeRecovery = new Set<string>();
  let dependenciesUnknown = false;
  const createdSidecars = new Map<string, Fingerprint>();
  for (const id of fs
    .readdirSync(workflow)
    .filter((name) => name.startsWith(".backup-"))
    .sort()) {
    const relative = `.trellis/${id}`;
    const item: BackupInventoryItem = {
      id,
      path: relative,
      kind: "protected",
      bytes: 0,
      files: 0,
      fingerprint: "",
      unresolved: BACKUP_ID.test(id),
    };
    let manifestVerified = false;
    try {
      const location = safePath(root, relative);
      if (BACKUP_ID.test(id)) {
        // Control/dependency evidence remains relevant when payload verification fails.
        const state = readAssetManifest(root, id);
        manifestVerified = true;
        item.unresolved =
          state.update === "pending" || state.restore?.status === "restoring";
        if (state.restore?.status === "restoring")
          activeRecovery.add(state.restore.recovery);
      }
      Object.assign(item, treeSize(location));
      item.fingerprint = digest(fingerprintPath(location));
      if (BACKUP_ID.test(id)) {
        const backup = loadAssetBackup(root, id);
        if (item.unresolved)
          item.problem = `Unresolved update or restore; inspect before cleanup. To recover explicitly: trellis backup restore ${id} --replace-modified`;
        else {
          item.kind = "complete";
          for (const entry of backup.entries)
            if (
              entry.path.endsWith(".backup") &&
              entry.before.kind === "absent" &&
              entry.after?.kind === "file"
            )
              createdSidecars.set(entry.path, entry.after);
        }
      } else if (LEGACY_ID.test(id)) {
        verifyLegacyBackup(location);
        item.kind = "legacy";
      } else item.problem = "Unknown or incomplete backup; retained.";
    } catch (error) {
      if (BACKUP_ID.test(id) && !manifestVerified) dependenciesUnknown = true;
      item.problem = error instanceof Error ? error.message : String(error);
    }
    result.push(item);
  }
  for (const item of result) {
    if (
      activeRecovery.has(item.id) ||
      (dependenciesUnknown && BACKUP_ID.test(item.id))
    ) {
      item.kind = "protected";
      const dependencyProblem = dependenciesUnknown
        ? "Asset recovery dependencies cannot be verified; snapshot retained."
        : "Unresolved restore depends on this recovery snapshot.";
      item.problem = item.problem
        ? `${item.problem} ${dependencyProblem}`
        : dependencyProblem;
    }
  }
  const hashes = loadHashes(root);
  const migrations = getAllMigrations();
  const owned = new Set([
    ...Object.keys(hashes),
    ...migrations.flatMap((item) => [item.from, ...(item.to ? [item.to] : [])]),
    ...[...createdSidecars.keys()].map((relative) =>
      relative.slice(0, -".backup".length),
    ),
  ]);
  for (const original of owned) {
    if (!assetPath(original)) continue;
    const relative = `${original}.backup`;
    try {
      const location = safePath(root, relative);
      if (!fs.existsSync(location)) continue;
      if (!fs.lstatSync(path.join(root, relative)).isFile())
        throw new Error("Migration sidecar is not a regular file; retained.");
      const size = treeSize(location);
      const creation = createdSidecars.get(relative);
      const known = [
        hashes[original],
        ...migrations
          .filter((entry) => entry.from === original || entry.to === original)
          .flatMap((entry) => entry.allowed_hashes ?? []),
      ];
      if (
        !(creation && fingerprintsEqual(current(root, relative), creation)) &&
        !known.includes(computeHash(fs.readFileSync(location, "utf-8")))
      )
        throw new Error("Migration sidecar ownership is unverified; retained.");
      result.push({
        id: relative,
        path: relative,
        kind: "sidecar",
        ...size,
        fingerprint: digest(fingerprintPath(location)),
      });
    } catch (error) {
      result.push({
        id: relative,
        path: relative,
        kind: "protected",
        bytes: 0,
        files: 0,
        fingerprint: "",
        problem: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return result;
}

export function assertNoAssetRecovery(
  root: string,
  resumeTemplates = false,
): void {
  assertNoPendingUpdate(root);
  if (!resumeTemplates) assertNoTemplateRecovery(root);
  if (loadUninstallRecovery(root)) {
    throw new Error(
      "An unfinished uninstall exists; rerun trellis uninstall to finish its exact remaining scope.",
    );
  }
  const active = listAssetBackups(root).filter((item) => item.unresolved);
  if (active.length)
    throw new Error(
      `Unresolved asset recovery: ${active.map((item) => item.id).join(", ")}. Inspect the backup before changing assets.`,
    );
}

function assertNoTemplateRecovery(root: string): void {
  if (fs.lstatSync(backupDir(root, TEMPLATE_RECORD), { throwIfNoEntry: false }))
    throw new Error(
      "Unresolved package template publication: rerun trellis init to recover it.",
    );
}

function assertNoPendingUpdate(root: string): void {
  if (fs.lstatSync(backupDir(root, UPDATE_RECORD), { throwIfNoEntry: false }))
    throw new Error(
      "Unresolved asset recovery: rerun trellis update with the original CLI.",
    );
}

export function withAssetMaintenance<T>(
  root: string,
  operation: () => T,
  readOnly = false,
  pendingUpdate?: {
    candidate: string;
    resume: (backup: AssetBackup) => T;
  },
  resumeTemplates = false,
): T {
  const run = (): T => {
    if (!readOnly && loadAblationTransaction(root))
      throw new Error(
        "An ablation transaction exists; use trellis restore first.",
      );
    if (pendingUpdate && !loadUninstallRecovery(root)) {
      if (!readOnly) assertNoTemplateRecovery(root);
      const active = listAssetBackups(root)
        .filter((item) => item.unresolved)
        .map((item) => item.id);
      const dir = backupDir(root, UPDATE_RECORD);
      if (fs.lstatSync(dir, { throwIfNoEntry: false })) {
        if (active.length)
          throw new Error(
            "Multiple unresolved asset recoveries; preserve both records.",
          );
        if (fs.readdirSync(dir).length) active.push(UPDATE_RECORD);
        else if (!readOnly) fs.rmdirSync(dir);
      }
      if (active.length === 1) {
        const backup = loadUpdateRecord(root, active[0]);
        if (backup.settlement) {
          if (
            backup.version !== VERSION ||
            backup.settlement.candidate !== pendingUpdate.candidate
          )
            throw new Error(
              "Use the original CLI to finish update settlement.",
            );
          if (!readOnly) retireUpdateRecord(root);
          return pendingUpdate.resume(backup);
        }
        if (backup.update === "pending" && !backup.restore) {
          if (!backup.updatePlan && !backup.migration)
            throw new Error(
              `Unresolved asset recovery: ${backup.id}. No frozen publication plan exists, so forward recovery cannot prove the original writes. Preserve the snapshot and inspect trellis backup list --json; restore remains subject to runtime compatibility.`,
            );
          if (
            backup.version !== VERSION ||
            (backup.updatePlan ?? backup.migration)?.candidate !==
              pendingUpdate.candidate
          )
            throw new Error(
              `Unresolved asset recovery: ${backup.id}. Original update candidate unavailable; use the original CLI ${backup.version} and its frozen update-plan.json, not a replacement snapshot.`,
            );
          return pendingUpdate.resume(backup);
        }
      }
    }
    if (!readOnly) assertNoAssetRecovery(root, resumeTemplates);
    return operation();
  };
  if (readOnly) return pendingUpdate ? run() : operation();
  return withAblationProjectLock(getTransactionPaths(root), run);
}

function remainingCreatedArtifacts(root: string, id: string): string[] {
  const backup = loadAssetBackup(root, id);
  const sidecars = backup.entries
    .filter(
      (entry) =>
        entry.path.endsWith(".backup") &&
        entry.before.kind === "absent" &&
        entry.after?.kind === "file" &&
        fs.lstatSync(safePath(root, entry.path), { throwIfNoEntry: false }),
    )
    .map((entry) => entry.path);
  const plan = backup.updatePlan;
  const staging = plan
    ? [
        ...plan.directories.map((entry) => entry.stagedPath),
        ...plan.steps.flatMap((step) =>
          step.intent ? [step.intent.stagedPath] : [],
        ),
        ...plan.steps.flatMap((step) =>
          step.stagingName
            ? [`${path.posix.dirname(step.path)}/${step.stagingName}`]
            : [],
        ),
        ...(plan.taskIntent ? [plan.taskIntent.stagedPath] : []),
        ...(plan.task?.kind === "new" && plan.taskStagingName
          ? [
              `${path.posix.dirname(plan.task.relativePath)}/${plan.taskStagingName}`,
            ]
          : []),
      ].filter((relative) =>
        fs.lstatSync(assertSafeManagedPath(root, relative), {
          throwIfNoEntry: false,
        }),
      )
    : [];
  return [...new Set([...sidecars, ...staging])];
}

export function pruneAssetBackups(
  root: string,
  options: {
    all?: boolean;
    includeLegacy?: boolean;
    yes?: boolean;
    keep?: number;
  } = {},
): {
  selected: BackupInventoryItem[];
  protected: BackupInventoryItem[];
  deleted: string[];
  failed: { path: string; error: string }[];
} {
  if (options.yes) {
    assertNoPendingUpdate(root);
    assertNoTemplateRecovery(root);
  }
  if (options.yes && loadUninstallRecovery(root)) {
    throw new Error(
      "An unfinished uninstall exists; rerun trellis uninstall before pruning.",
    );
  }
  const inventory = listAssetBackups(root);
  const keep = options.keep ?? 3;
  if (!Number.isSafeInteger(keep) || keep < 3)
    throw new Error(
      "Daily retention requires at least three complete backups; use explicit --all for full cleanup.",
    );
  if (options.includeLegacy && !options.all)
    throw new Error("Legacy cleanup requires --all --include-legacy.");
  const eligible = inventory.filter((item) => item.kind === "complete");
  const candidates = options.all
    ? inventory.filter(
        (item) =>
          item.kind === "complete" ||
          (options.includeLegacy &&
            (item.kind === "legacy" || item.kind === "sidecar")),
      )
    : eligible.slice(0, Math.max(0, eligible.length - keep));
  const selectedPaths = new Set(candidates.map((item) => item.path));
  const selected = candidates.filter((item) => {
    if (item.kind !== "complete") return true;
    try {
      const dependencies = remainingCreatedArtifacts(root, item.id);
      if (dependencies.every((relative) => selectedPaths.has(relative)))
        return true;
      item.problem =
        "Retained backup: its created sidecars or update staging are outside the cleanup selection.";
    } catch (error) {
      item.problem = error instanceof Error ? error.message : String(error);
    }
    item.kind = "protected";
    return false;
  });
  // Sidecars must be checked while their native creation record still exists.
  selected.sort(
    (left, right) =>
      Number(right.kind === "sidecar") - Number(left.kind === "sidecar"),
  );
  const report = {
    selected,
    protected: inventory.filter((item) => !selected.includes(item)),
    deleted: [] as string[],
    failed: [] as { path: string; error: string }[],
  };
  if (!options.yes) return report;
  if (loadAblationTransaction(root))
    throw new Error("An ablation transaction exists; cleanup is blocked.");
  for (const item of selected) {
    try {
      const latest = listAssetBackups(root).find(
        (candidate) => candidate.path === item.path,
      );
      if (latest?.kind !== item.kind || latest.fingerprint !== item.fingerprint)
        throw new Error("Backup changed since cleanup preflight.");
      if (
        item.kind === "complete" &&
        remainingCreatedArtifacts(root, item.id).length
      ) {
        throw new Error(
          "Retained backup: a created sidecar or update staging was not deleted.",
        );
      }
      const location = safePath(root, item.path);
      treeSize(location);
      fs.rmSync(location, { recursive: true });
      report.deleted.push(item.path);
    } catch (error) {
      report.failed.push({
        path: item.path,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return report;
}

export interface AssetRestorePlan {
  id: string;
  review: string;
  entries: {
    path: string;
    physical: string;
    action: "write" | "delete" | "keep" | "conflict";
    current: Fingerprint;
    desired: Fingerprint;
  }[];
}

function desiredContent(
  root: string,
  backup: AssetBackup,
  relative: string,
): Buffer | undefined {
  const entry = backup.entries.find((item) => item.path === relative);
  if (!entry) return undefined;
  if (relative === ".trellis/.template-hashes.json") {
    const restored = new Set(backup.entries.map((item) => item.path));
    const stored = loadHashes(path.join(backupDir(root, backup.id), "files"));
    const active = loadHashes(root);
    const hashes = Object.fromEntries([
      ...Object.entries(stored).filter(([key]) => restored.has(key)),
      ...Object.entries(active).filter(([key]) => !restored.has(key)),
    ]);
    if (entry.before.kind === "absent" && Object.keys(hashes).length === 0)
      return undefined;
    const activePath = safePath(root, relative);
    if (isDeepStrictEqual(hashes, active) && fs.existsSync(activePath))
      return fs.readFileSync(activePath);
    return Buffer.from(serializeHashes(hashes));
  }
  if (entry.codexPrefix) {
    const active = readCodexConfig(path.join(root, relative));
    const suffix =
      typeof active === "string"
        ? (splitCodexConfig(active)?.suffix ?? "")
        : "";
    if (entry.before.kind === "absent") {
      const retained = stripCodexConfigPrefix(suffix);
      return retained ? Buffer.from(retained) : undefined;
    }
    const stored = fs.readFileSync(
      safePath(backupDir(root, backup.id), `files/${relative}`),
    );
    if (splitCodexConfig(stored.toString("utf8"))?.suffix !== "")
      throw new Error(`Invalid scoped Codex backup: ${relative}`);
    return Buffer.concat([stored, Buffer.from(suffix)]);
  }
  if (entry.before.kind === "absent") return undefined;
  const stored = fs.readFileSync(
    safePath(backupDir(root, backup.id), `files/${relative}`),
  );
  if (relative !== "AGENTS.md" || current(root, relative).kind === "absent")
    return stored;
  const previous = block(
    readManagedMarkdown(
      safePath(backupDir(root, backup.id), `files/${relative}`),
    ) ?? "",
  );
  const now = readManagedMarkdown(safePath(root, relative)) ?? "";
  const active = block(now);
  const offset = now.indexOf(TRELLIS_BLOCK_START);
  return previous && active
    ? Buffer.from(
        now.slice(0, offset) + previous + now.slice(offset + active.length),
      )
    : stored;
}

export function planAssetRestore(
  root: string,
  id: string,
  replaceModified = false,
): AssetRestorePlan {
  assertNoPendingUpdate(root);
  assertNoTemplateRecovery(root);
  const backup = loadAssetBackup(root, id);
  // Asset rollback cannot roll back task data; require the exact task runtime.
  if (
    Object.keys(backup.runtime).length !== RUNTIME.length ||
    RUNTIME.some((relative) => {
      const recorded = backup.runtime[relative];
      return (
        recorded?.kind !== "file" ||
        !fingerprintsEqual(recorded, current(root, relative))
      );
    })
  )
    throw new Error(
      "Task layout/phase runtime compatibility cannot be verified; assets were not changed.",
    );
  if (backup.restore?.status === "restoring") {
    const recovery = loadAssetBackup(root, backup.restore.recovery);
    if (
      recovery.reason !== "restore-recovery" ||
      recovery.entries.length !== backup.restore.entries.length ||
      !backup.restore.entries.every((entry) => {
        const saved = recovery.entries.find((item) => item.path === entry.path);
        return (
          saved &&
          (saved.codexPrefix
            ? entry.current.kind === saved.before.kind
            : fingerprintsEqual(entry.current, saved.before))
        );
      })
    )
      throw new Error("Invalid asset restore recovery.");
  }
  const targets = new Set<string>();
  const restoredHashes = loadHashes(
    path.join(backupDir(root, backup.id), "files"),
  );
  const entries = backup.entries.map((entry) => {
    const physical = safePath(root, entry.path);
    if (targets.has(physical))
      throw new Error(`Overlapping asset restore target: ${entry.path}`);
    targets.add(physical);
    const actual = current(root, entry.path);
    const resumed =
      backup.restore?.status === "restoring"
        ? backup.restore.entries.find((item) => item.path === entry.path)
        : undefined;
    if (
      entry.codexPrefix &&
      resumed &&
      fingerprintsEqual(actual, resumed.desired)
    )
      return {
        path: entry.path,
        physical,
        current: actual,
        desired: actual,
        action: "keep" as const,
      };
    const data = desiredContent(root, backup, entry.path);
    if (data !== undefined)
      assertCurrentExecutionAsset(
        entry.path,
        data.toString("utf8"),
        Object.hasOwn(restoredHashes, entry.path),
      );
    const desired: Fingerprint =
      data === undefined
        ? { kind: "absent" }
        : {
            kind: "file",
            sha256: createHash("sha256").update(data).digest("hex"),
            size: data.length,
            mode:
              entry.codexPrefix && actual.kind === "file"
                ? actual.mode
                : entry.before.kind === "file"
                  ? entry.before.mode
                  : 0o644,
          };
    const codexText = entry.codexPrefix
      ? readCodexConfig(path.join(root, entry.path))
      : undefined;
    const codexActive =
      typeof codexText === "string" ? splitCodexConfig(codexText) : undefined;
    const mixedMatch = entry.codexPrefix
      ? codexActive !== undefined &&
        digest(codexActive.prefix) === entry.afterBlock
      : entry.path === "AGENTS.md" &&
        entry.before.kind === "file" &&
        block(
          readManagedMarkdown(
            safePath(backupDir(root, id), `files/${entry.path}`),
          ) ?? "",
        ) !== undefined &&
        entry.afterBlock !== undefined &&
        actual.kind === "file" &&
        digest(block(readManagedMarkdown(safePath(root, entry.path)) ?? "")) ===
          entry.afterBlock;
    const safe = resumed
      ? fingerprintsEqual(actual, resumed.current) ||
        fingerprintsEqual(actual, resumed.desired)
      : entry.after !== undefined &&
        (fingerprintsEqual(actual, entry.after) || mixedMatch);
    const same = fingerprintsEqual(actual, desired);
    // Explicit manual replacement is scoped to two structurally valid blocks.
    const manualMixedRestore =
      backup.reason === "manual" &&
      replaceModified &&
      entry.after === undefined &&
      entry.before.kind === "file" &&
      actual.kind === "file" &&
      (entry.codexPrefix
        ? typeof codexText === "string" &&
          ownedCodexConfig(codexText, loadHashes(root)[entry.path]) !==
            undefined
        : entry.path === "AGENTS.md" &&
          block(readManagedMarkdown(safePath(root, entry.path)) ?? "") !==
            undefined &&
          block(
            readManagedMarkdown(
              safePath(backupDir(root, id), `files/${entry.path}`),
            ) ?? "",
          ) !== undefined);
    const unsafeMixedRestore =
      !same &&
      !manualMixedRestore &&
      ((entry.path === "AGENTS.md" && !resumed && !safe) ||
        (entry.path === CODEX_CONFIG_PATH &&
          (!entry.codexPrefix ||
            !safe ||
            (actual.kind === "file" && !codexActive))));
    const aliasedDeletion =
      desired.kind === "absent" &&
      actual.kind !== "absent" &&
      physical !== path.join(canonicalProjectRoot(root), entry.path);
    const action: AssetRestorePlan["entries"][number]["action"] =
      unsafeMixedRestore || aliasedDeletion
        ? "conflict"
        : same
          ? "keep"
          : safe || (replaceModified && !resumed)
            ? desired.kind === "absent"
              ? "delete"
              : "write"
            : "conflict";
    return { path: entry.path, current: actual, desired, action, physical };
  });
  return { id, review: digest({ id, replaceModified, entries }), entries };
}

export function restoreAssetBackup(
  root: string,
  id: string,
  options: { review?: string; replaceModified?: boolean; yes?: boolean } = {},
): AssetRestorePlan {
  const plan = planAssetRestore(root, id, options.replaceModified);
  if (!options.yes) return plan;
  if (options.review !== plan.review)
    throw new Error(
      "Restore requires the current preview --review digest; preview again after any change.",
    );
  if (plan.entries.some((entry) => entry.action === "conflict"))
    throw new Error("Restore conflicts remain; no assets changed.");
  const backup = loadAssetBackup(root, id);
  if (!backup.restore || backup.restore.status === "complete") {
    const recovery = createAssetBackup(
      root,
      "restore-recovery",
      backup.entries.map((entry) => entry.path),
    );
    backup.restore = {
      status: "restoring",
      review: plan.review,
      recovery: recovery.id,
      entries: plan.entries.map(
        ({ path: relative, current: actual, desired }) => ({
          path: relative,
          current: actual,
          desired,
        }),
      ),
    };
    save(root, backup);
  }
  for (const entry of plan.entries) {
    if (entry.action === "keep") continue;
    const target = safePath(root, entry.path);
    if (
      target !== entry.physical ||
      !fingerprintsEqual(current(root, entry.path), entry.current)
    )
      throw new Error(`Asset changed during restore: ${entry.path}`);
    if (entry.action === "delete") {
      const literal = path.join(canonicalProjectRoot(root), entry.path);
      if (target !== literal)
        throw new Error(`Aliased deletion: ${entry.path}`);
      fs.unlinkSync(literal);
    } else {
      const data = desiredContent(root, backup, entry.path);
      if (data === undefined || entry.desired.kind !== "file")
        throw new Error("Missing restore payload.");
      fs.mkdirSync(path.dirname(target), { recursive: true });
      writeFileAtomic(target, data, entry.desired.mode);
    }
    if (!fingerprintsEqual(current(root, entry.path), entry.desired))
      throw new Error(`Restore verification failed: ${entry.path}`);
  }
  if (!backup.restore) throw new Error("Missing restore transaction.");
  backup.restore.status = "complete";
  if (backup.update === "pending") backup.update = "restored";
  save(root, backup);
  return plan;
}
