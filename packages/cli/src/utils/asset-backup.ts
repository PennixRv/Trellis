import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import { assertCurrentExecutionAsset } from "./retired-native-assets.js";
import path from "node:path";
import { z } from "zod";
import { VERSION } from "../constants/version.js";
import {
  ALL_MANAGED_DIRS,
  getConfiguredPlatforms,
} from "../configurators/index.js";
import { getAllMigrations } from "../migrations/index.js";
import { computeHash, loadHashes, serializeHashes } from "./template-hash.js";
import { writeFileAtomic } from "./atomic-write.js";
import {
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
const entrySchema = z
  .object({
    path: z.string(),
    before: fingerprintSchema,
    after: fingerprintSchema.optional(),
    afterBlock: z.string().optional(),
    codexPrefix: z.literal(true).optional(),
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
const BACKUP_ID = /^\.backup-\d{4}-\d{2}-\d{2}T[\d-]+Z-[a-f0-9-]{36}$/;
const LEGACY_ID = /^\.backup-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(?:-\d{3}Z)?$/;
const META = [".trellis/.version", ".trellis/.template-hashes.json"];
const RUNTIME = [
  ".trellis/scripts/common/task_layout.py",
  ".trellis/scripts/common/task_workflow.py",
];

/** Asset aliases may not enter protected data; backup storage is never aliased. */
function safePath(root: string, relative: string): string {
  validateManagedRelativePath(relative);
  root = canonicalProjectRoot(root);
  if (relative === "AGENTS.md") readManagedMarkdown(path.join(root, relative));
  if (
    relative === CODEX_CONFIG_PATH &&
    readCodexConfig(path.join(root, relative)) === undefined
  )
    throw new Error(`Unsafe shared configuration: ${relative}`);
  let cursor = root;
  for (const part of relative.split("/")) {
    cursor = path.join(cursor, part);
    try {
      const stat = fs.lstatSync(cursor);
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
      if (cursor !== path.join(root, relative) && !targetStat.isDirectory())
        throw new Error(`Invalid asset parent: ${relative}`);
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
  if (!BACKUP_ID.test(id)) throw new Error(`Invalid asset backup id: ${id}`);
  return safePath(root, `.trellis/${id}`);
}

function save(root: string, backup: AssetBackup): void {
  const dir = backupDir(root, backup.id);
  const file = safePath(dir, "manifest.json");
  writeFileAtomic(
    file,
    `${JSON.stringify(manifestSchema.parse(backup), null, 2)}\n`,
    0o600,
  );
}

function readAssetManifest(root: string, id: string): AssetBackup {
  root = canonicalProjectRoot(root);
  const dir = backupDir(root, id);
  const result = manifestSchema.parse(
    JSON.parse(fs.readFileSync(safePath(dir, "manifest.json"), "utf-8")),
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
  const result = readAssetManifest(root, id);
  const dir = backupDir(root, id);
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
    for (const entry of result.restore.entries)
      if (!paths.delete(entry.path)) throw new Error("Invalid restore path.");
  }
  if (
    treeSize(dir).files !==
    1 + result.entries.filter((entry) => entry.before.kind === "file").length
  )
    throw new Error(
      "Unexpected files in asset backup; retained for inspection.",
    );
  return result;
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
  const versionFile = safePath(root, ".trellis/.version");
  const workflowFile = safePath(root, ".trellis/workflow.md");
  const backup: AssetBackup = {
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
  fs.writeFileSync(
    path.join(staging, "manifest.json"),
    `${JSON.stringify(manifestSchema.parse(backup), null, 2)}\n`,
    { mode: 0o600, flag: "wx" },
  );
  fs.renameSync(staging, dir);
  return loadAssetBackup(root, id);
}

export function bindAssetUpdate(root: string, id: string): void {
  const backup = loadAssetBackup(root, id);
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

export function assertNoAssetRecovery(root: string): void {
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

export function withAssetMaintenance<T>(
  root: string,
  operation: () => T,
  readOnly = false,
): T {
  if (readOnly) return operation();
  return withAblationProjectLock(getTransactionPaths(root), () => {
    if (loadAblationTransaction(root))
      throw new Error(
        "An ablation transaction exists; use trellis restore first.",
      );
    assertNoAssetRecovery(root);
    return operation();
  });
}

function remainingCreatedSidecars(root: string, id: string): string[] {
  return loadAssetBackup(root, id)
    .entries.filter(
      (entry) =>
        entry.path.endsWith(".backup") &&
        entry.before.kind === "absent" &&
        entry.after?.kind === "file" &&
        fs.lstatSync(safePath(root, entry.path), { throwIfNoEntry: false }),
    )
    .map((entry) => entry.path);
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
      const dependencies = remainingCreatedSidecars(root, item.id);
      if (dependencies.every((relative) => selectedPaths.has(relative)))
        return true;
      item.problem =
        "Retained backup: its created sidecars are outside the cleanup selection.";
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
        remainingCreatedSidecars(root, item.id).length
      ) {
        throw new Error("Retained backup: a created sidecar was not deleted.");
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
  const entries = backup.entries.map((entry) => {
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
        current: actual,
        desired: actual,
        action: "keep" as const,
      };
    const data = desiredContent(root, backup, entry.path);
    if (data !== undefined)
      assertCurrentExecutionAsset(entry.path, data.toString("utf8"));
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
    const action: AssetRestorePlan["entries"][number]["action"] =
      unsafeMixedRestore
        ? "conflict"
        : same
          ? "keep"
          : safe || (replaceModified && !resumed)
            ? desired.kind === "absent"
              ? "delete"
              : "write"
            : "conflict";
    return { path: entry.path, current: actual, desired, action };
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
    if (!fingerprintsEqual(current(root, entry.path), entry.current))
      throw new Error(`Asset changed during restore: ${entry.path}`);
    if (entry.action === "delete") fs.unlinkSync(target);
    else {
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
