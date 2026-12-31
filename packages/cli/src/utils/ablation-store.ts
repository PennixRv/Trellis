/**
 * External, versioned recovery storage for reversible full Trellis ablation.
 *
 * The store intentionally contains only manifest-owned project paths and the
 * exact `.trellis/` tree. User-authored task/spec/workspace files may contain
 * sensitive text, so the state root is private and retained only until a
 * verified restore. Unrelated application files and global host state are
 * never copied.
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import {
  CODEX_CONFIG_PATH,
  readCodexConfig,
  splitCodexConfig,
  stripCodexConfigPrefix,
} from "./codex-config-ownership.js";
import { assertCurrentExecutionAsset } from "./retired-native-assets.js";
import { loadHashes } from "./template-hash.js";
import os from "node:os";
import path from "node:path";
import { z } from "zod";

import { VERSION } from "../constants/version.js";
import { writeFileAtomic } from "./atomic-write.js";
import {
  assertSafeManagedPath,
  lstatIfPresent,
  validateManagedRelativePath,
} from "./managed-removal.js";

export const ABLATION_SCHEMA_VERSION = 1;
export const FULL_ABLATION_CAPABILITY = "trellis.full" as const;
export const ABLATION_STATE_ROOT_ENV = "TRELLIS_ABLATION_STATE_ROOT";

export type AblationStatus = "preparing" | "applied" | "restoring" | "conflict";

export interface AbsentFingerprint {
  kind: "absent";
}

export interface FileFingerprint {
  kind: "file";
  sha256: string;
  size: number;
  mode: number;
}

export interface DirectoryFingerprint {
  kind: "directory";
  sha256: string;
  mode: number;
}

export interface SymlinkFingerprint {
  kind: "symlink";
  target: string;
  mode: number;
}

export type PathFingerprint =
  | AbsentFingerprint
  | FileFingerprint
  | DirectoryFingerprint
  | SymlinkFingerprint;

export interface AblationEntry {
  relativePath: string;
  pre: PathFingerprint;
  expectedAblated: PathFingerprint;
  backupPath?: string;
}

export interface AblationStateV1 {
  schemaVersion: 1;
  status: AblationStatus;
  projectRoot: string;
  projectKey: string;
  trellisVersion: string;
  capabilities: [typeof FULL_ABLATION_CAPABILITY];
  createdAt: string;
  configuredPlatforms: string[];
  manifest: Record<string, string>;
  entries: AblationEntry[];
}

export interface TransactionPaths {
  stateRoot: string;
  transactionDir: string;
  stateFile: string;
  backupDir: string;
  lockFile: string;
}

export interface StagedAblationInput {
  projectRoot: string;
  configuredPlatforms: readonly string[];
  manifest: Record<string, string>;
  entries: AblationEntry[];
}

export interface StageAblationOptions {
  /** The caller already holds this project's ablation-operation lock. */
  lockHeld?: boolean;
}

export interface LoadedAblationTransaction {
  paths: TransactionPaths;
  state: AblationStateV1;
}

export interface RestoreAblationOptions {
  /** Only preflight; do not transition state or restore/delete any path. */
  dryRun?: boolean;
  /** Delete the external transaction after verified restoration. */
  deleteAfterRestore?: boolean;
}

export interface AblationConflict {
  relativePath: string;
  expected: PathFingerprint;
  actual: PathFingerprint;
}

export class AblationConflictError extends Error {
  public readonly conflicts: AblationConflict[];

  public constructor(conflicts: AblationConflict[]) {
    super(
      `Restore refused because ${conflicts.length} Trellis-managed path(s) changed while ablated:\n` +
        conflicts.map((entry) => `  ${entry.relativePath}`).join("\n") +
        "\nPreserve these edits separately, return the paths to their ablated state, then retry trellis restore.",
    );
    this.name = "AblationConflictError";
    this.conflicts = conflicts;
  }
}

const fingerprintSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("absent") }).strict(),
  z
    .object({
      kind: z.literal("file"),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      size: z.number().int().nonnegative(),
      mode: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("directory"),
      sha256: z.string().regex(/^[a-f0-9]{64}$/),
      mode: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("symlink"),
      target: z.string(),
      mode: z.number().int().nonnegative(),
    })
    .strict(),
]);

const ablationEntrySchema = z
  .object({
    relativePath: z.string().min(1),
    pre: fingerprintSchema,
    expectedAblated: fingerprintSchema,
    backupPath: z.string().min(1).optional(),
  })
  .strict();

const ablationStateSchema = z
  .object({
    schemaVersion: z.literal(ABLATION_SCHEMA_VERSION),
    status: z.enum(["preparing", "applied", "restoring", "conflict"]),
    projectRoot: z.string().min(1),
    projectKey: z.string().regex(/^[a-f0-9]{64}$/),
    trellisVersion: z.string().min(1),
    capabilities: z.tuple([z.literal(FULL_ABLATION_CAPABILITY)]),
    createdAt: z.iso.datetime(),
    configuredPlatforms: z.array(z.string()),
    manifest: z.record(z.string(), z.string()),
    entries: z.array(ablationEntrySchema).min(1),
  })
  .strict();

function modeBits(stat: fs.Stats): number {
  return process.platform === "win32" ? 0 : stat.mode & 0o7777;
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function hashDirectory(absPath: string): string {
  const hash = createHash("sha256");
  const entries = fs
    .readdirSync(absPath)
    .sort((left, right) => left.localeCompare(right));

  for (const name of entries) {
    const child = path.join(absPath, name);
    const fingerprint = fingerprintPath(child);
    hash.update(name, "utf-8");
    hash.update("\0", "utf-8");
    hash.update(JSON.stringify(fingerprint), "utf-8");
    hash.update("\0", "utf-8");
  }

  return hash.digest("hex");
}

/** Fingerprint one path without dereferencing a symlink leaf. */
export function fingerprintPath(absPath: string): PathFingerprint {
  const stat = lstatIfPresent(absPath);
  if (!stat) return { kind: "absent" };

  if (stat.isSymbolicLink()) {
    return {
      kind: "symlink",
      target: fs.readlinkSync(absPath),
      mode: modeBits(stat),
    };
  }
  if (stat.isFile()) {
    const content = fs.readFileSync(absPath);
    return {
      kind: "file",
      sha256: sha256(content),
      size: content.byteLength,
      mode: modeBits(stat),
    };
  }
  if (stat.isDirectory()) {
    return {
      kind: "directory",
      sha256: hashDirectory(absPath),
      mode: modeBits(stat),
    };
  }

  throw new Error(
    `Unsupported filesystem object in ablation scope: ${absPath}`,
  );
}

export function expectedFileFingerprint(
  content: string | Uint8Array,
  mode: number,
): FileFingerprint {
  const bytes = typeof content === "string" ? Buffer.from(content) : content;
  return {
    kind: "file",
    sha256: sha256(bytes),
    size: bytes.byteLength,
    mode,
  };
}

export function fingerprintsEqual(
  left: PathFingerprint,
  right: PathFingerprint,
): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "absent" && right.kind === "absent") return true;
  if (left.kind === "symlink" && right.kind === "symlink") {
    return left.target === right.target && left.mode === right.mode;
  }
  if (left.kind === "file" && right.kind === "file") {
    return (
      left.sha256 === right.sha256 &&
      left.size === right.size &&
      left.mode === right.mode
    );
  }
  return (
    left.kind === "directory" &&
    right.kind === "directory" &&
    left.sha256 === right.sha256 &&
    left.mode === right.mode
  );
}

export function canonicalProjectRoot(cwd: string): string {
  return fs.realpathSync(cwd);
}

export function projectKey(projectRoot: string): string {
  return sha256(canonicalProjectRoot(projectRoot));
}

export function getAblationStateRoot(): string {
  const override = process.env[ABLATION_STATE_ROOT_ENV];
  if (override && override.trim().length > 0) {
    return path.resolve(override);
  }
  return path.join(os.homedir(), ".trellis", "ablations", "v1");
}

export function getTransactionPaths(
  projectRoot: string,
  stateRoot = getAblationStateRoot(),
): TransactionPaths {
  const canonical = canonicalProjectRoot(projectRoot);
  assertExternalStateRoot(canonical, stateRoot);
  const key = projectKey(canonical);
  const transactionDir = path.join(stateRoot, key);
  return {
    stateRoot,
    transactionDir,
    stateFile: path.join(transactionDir, "state.json"),
    backupDir: path.join(transactionDir, "backup"),
    lockFile: path.join(stateRoot, `${key}.lock`),
  };
}

function ensurePrivateDirectory(dir: string): void {
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") fs.chmodSync(dir, 0o700);
}

function writeState(paths: TransactionPaths, state: AblationStateV1): void {
  writeFileAtomic(paths.stateFile, `${JSON.stringify(state, null, 2)}\n`);
  if (process.platform !== "win32") fs.chmodSync(paths.stateFile, 0o600);
}

function projectedCanonicalPath(absPath: string): string {
  let cursor = path.resolve(absPath);
  const missingSegments: string[] = [];

  while (!lstatIfPresent(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }

  const canonicalAncestor = fs.realpathSync(cursor);
  return path.resolve(canonicalAncestor, ...missingSegments);
}

function isWithinPath(parent: string, candidate: string): boolean {
  const relative = path.relative(parent, candidate);
  return (
    relative === "" ||
    (!path.isAbsolute(relative) &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`))
  );
}

export function assertExternalStateRoot(
  projectRoot: string,
  stateRoot: string,
): void {
  const projectedStateRoot = projectedCanonicalPath(stateRoot);
  if (isWithinPath(projectRoot, projectedStateRoot)) {
    throw new Error(
      `${ABLATION_STATE_ROOT_ENV} must point outside the project being ablated.`,
    );
  }
}

function validateStoredRelativePath(relativePath: string): void {
  validateManagedRelativePath(relativePath);
}

function copyPath(
  source: string,
  destination: string,
  privateParents: boolean,
): void {
  const stat = fs.lstatSync(source);
  if (privateParents) {
    ensurePrivateDirectory(path.dirname(destination));
  } else {
    fs.mkdirSync(path.dirname(destination), { recursive: true });
  }

  if (stat.isSymbolicLink()) {
    fs.symlinkSync(fs.readlinkSync(source), destination);
    return;
  }
  if (stat.isFile()) {
    fs.copyFileSync(source, destination, fs.constants.COPYFILE_EXCL);
    if (process.platform !== "win32") fs.chmodSync(destination, modeBits(stat));
    return;
  }
  if (stat.isDirectory()) {
    fs.mkdirSync(destination, { mode: 0o700 });
    for (const child of fs.readdirSync(source)) {
      copyPath(
        path.join(source, child),
        path.join(destination, child),
        privateParents,
      );
    }
    if (process.platform !== "win32") fs.chmodSync(destination, modeBits(stat));
    return;
  }

  throw new Error(`Unsupported filesystem object in ablation scope: ${source}`);
}

function removePath(absPath: string): void {
  if (!lstatIfPresent(absPath)) return;
  fs.rmSync(absPath, { recursive: true, force: true });
}

function makeExternalTreeRemovable(absPath: string): void {
  const stat = lstatIfPresent(absPath);
  if (!stat || stat.isSymbolicLink()) return;
  if (stat.isDirectory()) {
    if (process.platform !== "win32") fs.chmodSync(absPath, 0o700);
    for (const child of fs.readdirSync(absPath)) {
      makeExternalTreeRemovable(path.join(absPath, child));
    }
  } else if (process.platform !== "win32") {
    fs.chmodSync(absPath, 0o600);
  }
}

function removeExternalTransactionDir(transactionDir: string): void {
  makeExternalTreeRemovable(transactionDir);
  fs.rmSync(transactionDir, { recursive: true, force: true });
}

function verifyBackupEntry(transactionDir: string, entry: AblationEntry): void {
  if (!entry.backupPath) return;
  const backupAbs = path.join(transactionDir, ...entry.backupPath.split("/"));
  const actual = fingerprintPath(backupAbs);
  if (!fingerprintsEqual(actual, entry.pre)) {
    throw new Error(`Backup verification failed for ${entry.relativePath}`);
  }
}

function validateStatePaths(state: AblationStateV1): void {
  const seen = new Set<string>();
  for (const key of Object.keys(state.manifest))
    validateManagedRelativePath(key);

  for (const entry of state.entries) {
    validateStoredRelativePath(entry.relativePath);
    if (seen.has(entry.relativePath)) {
      throw new Error(`Duplicate ablation entry: ${entry.relativePath}`);
    }
    seen.add(entry.relativePath);
    if (entry.backupPath) validateStoredRelativePath(entry.backupPath);
    if (entry.pre.kind === "absent" && entry.backupPath) {
      throw new Error(
        `Absent ablation entry has a backup: ${entry.relativePath}`,
      );
    }
    if (entry.pre.kind !== "absent" && !entry.backupPath) {
      throw new Error(
        `Ablation entry is missing its backup: ${entry.relativePath}`,
      );
    }
    if (
      entry.pre.kind !== "absent" &&
      entry.backupPath !== `backup/${entry.relativePath}`
    ) {
      throw new Error(
        `Ablation backup path does not match its project path: ${entry.relativePath}`,
      );
    }
  }
}

/** Parse and validate an external state file. Unknown schemas fail closed. */
export function parseAblationState(value: unknown): AblationStateV1 {
  const parsed = ablationStateSchema.parse(value) as AblationStateV1;
  validateStatePaths(parsed);
  return parsed;
}

/**
 * Stage and verify the complete backup, then atomically publish a `preparing`
 * transaction before the caller mutates the project.
 */
export function stageAblationTransaction(
  input: StagedAblationInput,
  options: StageAblationOptions = {},
): LoadedAblationTransaction {
  const projectRoot = canonicalProjectRoot(input.projectRoot);
  const stateRoot = getAblationStateRoot();
  assertExternalStateRoot(projectRoot, stateRoot);
  const paths = getTransactionPaths(projectRoot, stateRoot);
  const state = parseAblationState({
    schemaVersion: ABLATION_SCHEMA_VERSION,
    status: "preparing",
    projectRoot,
    projectKey: projectKey(projectRoot),
    trellisVersion: VERSION,
    capabilities: [FULL_ABLATION_CAPABILITY],
    createdAt: new Date().toISOString(),
    configuredPlatforms: [...input.configuredPlatforms],
    manifest: { ...input.manifest },
    entries: input.entries
      .map((entry) => ({ ...entry }))
      .sort(
        (left, right) =>
          left.relativePath.split("/").length -
          right.relativePath.split("/").length,
      ),
  });
  if (!options.lockHeld) {
    return withAblationProjectLock(paths, () =>
      stageAblationTransaction(input, { lockHeld: true }),
    );
  }
  if (lstatIfPresent(paths.transactionDir)) {
    throw new Error(
      "An ablation transaction already exists for this project. Run `trellis restore` first.",
    );
  }
  ensurePrivateDirectory(paths.stateRoot);
  assertExternalStateRoot(projectRoot, paths.stateRoot);
  const tempDir = path.join(
    paths.stateRoot,
    `.${projectKey(projectRoot)}.${process.pid}.${Date.now()}.tmp`,
  );
  const tempPaths: TransactionPaths = {
    stateRoot: paths.stateRoot,
    transactionDir: tempDir,
    stateFile: path.join(tempDir, "state.json"),
    backupDir: path.join(tempDir, "backup"),
    lockFile: paths.lockFile,
  };

  ensurePrivateDirectory(tempPaths.transactionDir);
  ensurePrivateDirectory(tempPaths.backupDir);

  try {
    for (const entry of state.entries) {
      const source = assertSafeManagedPath(projectRoot, entry.relativePath);
      const actualPre = fingerprintPath(source);
      if (!fingerprintsEqual(actualPre, entry.pre)) {
        throw new Error(
          `Project path changed during ablation preflight: ${entry.relativePath}`,
        );
      }
      if (!entry.backupPath) continue;
      const destination = path.join(
        tempPaths.transactionDir,
        ...entry.backupPath.split("/"),
      );
      if (!lstatIfPresent(destination)) copyPath(source, destination, true);
      verifyBackupEntry(tempPaths.transactionDir, entry);
    }
    writeState(tempPaths, state);
    fs.renameSync(tempPaths.transactionDir, paths.transactionDir);
  } catch (error) {
    removeExternalTransactionDir(tempPaths.transactionDir);
    throw error;
  }

  return { paths, state };
}

export function loadAblationTransaction(
  projectRoot: string,
  stateRoot = getAblationStateRoot(),
): LoadedAblationTransaction | null {
  const canonical = canonicalProjectRoot(projectRoot);
  assertExternalStateRoot(canonical, stateRoot);
  const paths = getTransactionPaths(canonical, stateRoot);
  if (!lstatIfPresent(paths.stateFile)) return null;

  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(paths.stateFile, "utf-8")) as unknown;
  } catch (error) {
    throw new Error(
      `Ablation state is unreadable; refusing to modify the project: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }
  const state = parseAblationState(raw);
  if (
    state.projectRoot !== canonical ||
    state.projectKey !== projectKey(canonical)
  ) {
    throw new Error("Ablation state does not belong to this project.");
  }
  for (const entry of state.entries)
    verifyBackupEntry(paths.transactionDir, entry);
  return { paths, state };
}

export function transitionAblationState(
  transaction: LoadedAblationTransaction,
  status: AblationStatus,
): AblationStateV1 {
  const next: AblationStateV1 = { ...transaction.state, status };
  writeState(transaction.paths, next);
  transaction.state = next;
  return next;
}

function currentPathForEntry(
  projectRoot: string,
  entry: AblationEntry,
): string {
  return assertSafeManagedPath(projectRoot, entry.relativePath);
}

function mayAlreadyBeRestored(state: AblationStateV1): boolean {
  return state.status === "preparing" || state.status === "restoring";
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

interface ProjectLock {
  content: string;
  ino: number;
  dev: number;
}

function acquireProjectLock(paths: TransactionPaths): ProjectLock {
  ensurePrivateDirectory(paths.stateRoot);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      const fd = fs.openSync(paths.lockFile, "wx", 0o600);
      const content = JSON.stringify({ pid: process.pid, nonce: randomUUID() });
      try {
        fs.writeSync(fd, content);
        const stat = fs.fstatSync(fd);
        return { content, ino: stat.ino, dev: stat.dev };
      } finally {
        fs.closeSync(fd);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }

    const stat = fs.lstatSync(paths.lockFile);
    if (!stat.isFile() || stat.isSymbolicLink()) {
      throw new Error(
        "Unknown Trellis maintenance lock; inspect it before retrying.",
      );
    }
    const content = fs.readFileSync(paths.lockFile, "utf-8").trim();
    let holderPid: unknown;
    if (/^[1-9]\d*$/.test(content)) holderPid = Number(content);
    else {
      try {
        const record: unknown = JSON.parse(content);
        if (
          record &&
          typeof record === "object" &&
          "pid" in record &&
          "nonce" in record &&
          typeof record.nonce === "string"
        )
          holderPid = record.pid;
      } catch {
        // An incomplete or unknown lock is not evidence that its owner exited.
      }
    }
    if (
      typeof holderPid !== "number" ||
      !Number.isSafeInteger(holderPid) ||
      holderPid <= 0
    ) {
      throw new Error(
        "Unknown Trellis maintenance lock; inspect it before retrying.",
      );
    }
    if (pidAlive(holderPid)) {
      throw new Error(
        `Another Trellis maintenance operation is already in progress for this project (pid ${holderPid}).`,
      );
    }
    const current = fs.lstatSync(paths.lockFile);
    if (
      current.ino !== stat.ino ||
      current.dev !== stat.dev ||
      fs.readFileSync(paths.lockFile, "utf-8").trim() !== content
    ) {
      throw new Error("Trellis maintenance lock changed during inspection.");
    }
    fs.unlinkSync(paths.lockFile);
  }
  throw new Error(
    "Unable to acquire the Trellis ablation-operation lock; retry the command.",
  );
}

function releaseProjectLock(paths: TransactionPaths, lock: ProjectLock): void {
  try {
    const stat = fs.lstatSync(paths.lockFile);
    if (
      stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.ino === lock.ino &&
      stat.dev === lock.dev &&
      fs.readFileSync(paths.lockFile, "utf-8") === lock.content
    ) {
      fs.unlinkSync(paths.lockFile);
    }
  } catch {
    // Already released or replaced by another process.
  }
}

/** Shared project maintenance boundary; asynchronous operations retain ownership. */
export function withAblationProjectLock<T>(
  paths: TransactionPaths,
  operation: () => T,
): T {
  const lock = acquireProjectLock(paths);
  let pending = false;
  try {
    const result = operation();
    if (result instanceof Promise) {
      pending = true;
      return result.finally(() => releaseProjectLock(paths, lock)) as T;
    }
    return result;
  } finally {
    if (!pending) releaseProjectLock(paths, lock);
  }
}

/** Preflight every affected path before restore writes anything. */
export function collectRestoreConflicts(
  transaction: LoadedAblationTransaction,
): AblationConflict[] {
  const conflicts: AblationConflict[] = [];
  for (const entry of transaction.state.entries) {
    const current = fingerprintPath(
      currentPathForEntry(transaction.state.projectRoot, entry),
    );
    if (fingerprintsEqual(current, entry.expectedAblated)) continue;
    if (
      mayAlreadyBeRestored(transaction.state) &&
      fingerprintsEqual(current, entry.pre)
    ) {
      continue;
    }
    conflicts.push({
      relativePath: entry.relativePath,
      expected: entry.expectedAblated,
      actual: current,
    });
  }
  return conflicts;
}

function restoreEntry(
  transaction: LoadedAblationTransaction,
  entry: AblationEntry,
  verifyExpectedState: boolean,
): void {
  const destination = currentPathForEntry(transaction.state.projectRoot, entry);
  const current = fingerprintPath(destination);
  if (fingerprintsEqual(current, entry.pre)) return;
  if (
    verifyExpectedState &&
    !fingerprintsEqual(current, entry.expectedAblated)
  ) {
    throw new AblationConflictError([
      {
        relativePath: entry.relativePath,
        expected: entry.expectedAblated,
        actual: current,
      },
    ]);
  }
  if (entry.pre.kind === "absent") {
    if (verifyExpectedState) {
      const beforeRemove = fingerprintPath(destination);
      if (!fingerprintsEqual(beforeRemove, entry.expectedAblated)) {
        throw new AblationConflictError([
          {
            relativePath: entry.relativePath,
            expected: entry.expectedAblated,
            actual: beforeRemove,
          },
        ]);
      }
    }
    removePath(destination);
    return;
  }
  if (!entry.backupPath) {
    throw new Error(`Missing backup path for ${entry.relativePath}`);
  }
  const source = path.join(
    transaction.paths.transactionDir,
    ...entry.backupPath.split("/"),
  );

  if (entry.pre.kind === "file") {
    const content = fs.readFileSync(source);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    const tempPath = path.join(
      path.dirname(destination),
      `.${path.basename(destination)}.${process.pid}.${randomUUID()}.restore.tmp`,
    );
    try {
      fs.writeFileSync(tempPath, content, { flag: "wx", mode: 0o600 });
      if (process.platform !== "win32") fs.chmodSync(tempPath, entry.pre.mode);

      if (verifyExpectedState) {
        const beforeReplace = fingerprintPath(destination);
        if (!fingerprintsEqual(beforeReplace, entry.expectedAblated)) {
          throw new AblationConflictError([
            {
              relativePath: entry.relativePath,
              expected: entry.expectedAblated,
              actual: beforeReplace,
            },
          ]);
        }
      }
      if (entry.expectedAblated.kind === "absent") {
        if (!verifyExpectedState) removePath(destination);
        try {
          fs.linkSync(tempPath, destination);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "EEXIST") {
            throw new AblationConflictError([
              {
                relativePath: entry.relativePath,
                expected: entry.expectedAblated,
                actual: fingerprintPath(destination),
              },
            ]);
          }
          throw error;
        }
        fs.unlinkSync(tempPath);
      } else {
        fs.renameSync(tempPath, destination);
      }
    } catch (error) {
      try {
        fs.unlinkSync(tempPath);
      } catch (cleanupError) {
        if ((cleanupError as NodeJS.ErrnoException).code !== "ENOENT") {
          throw new AggregateError(
            [error, cleanupError],
            `Restore failed and temporary-file cleanup also failed: ${entry.relativePath}`,
          );
        }
      }
      throw error;
    }
    return;
  }

  if (entry.pre.kind === "symlink" && entry.expectedAblated.kind === "absent") {
    if (verifyExpectedState) {
      const beforeCreate = fingerprintPath(destination);
      if (!fingerprintsEqual(beforeCreate, entry.expectedAblated)) {
        throw new AblationConflictError([
          {
            relativePath: entry.relativePath,
            expected: entry.expectedAblated,
            actual: beforeCreate,
          },
        ]);
      }
    }
    if (!verifyExpectedState) removePath(destination);
    try {
      fs.symlinkSync(entry.pre.target, destination);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw new AblationConflictError([
          {
            relativePath: entry.relativePath,
            expected: entry.expectedAblated,
            actual: fingerprintPath(destination),
          },
        ]);
      }
      throw error;
    }
    return;
  }

  if (verifyExpectedState) {
    const beforeReplace = fingerprintPath(destination);
    if (!fingerprintsEqual(beforeReplace, entry.expectedAblated)) {
      throw new AblationConflictError([
        {
          relativePath: entry.relativePath,
          expected: entry.expectedAblated,
          actual: beforeReplace,
        },
      ]);
    }
  }
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  const tempPath = path.join(
    path.dirname(destination),
    `.${path.basename(destination)}.${process.pid}.${randomUUID()}.restore.tmp`,
  );
  try {
    copyPath(source, tempPath, false);
    if (verifyExpectedState) {
      const beforeReplace = fingerprintPath(destination);
      if (!fingerprintsEqual(beforeReplace, entry.expectedAblated)) {
        throw new AblationConflictError([
          {
            relativePath: entry.relativePath,
            expected: entry.expectedAblated,
            actual: beforeReplace,
          },
        ]);
      }
    }
    if (!verifyExpectedState) removePath(destination);
    fs.renameSync(tempPath, destination);
  } catch (error) {
    removePath(tempPath);
    if (verifyExpectedState) {
      const afterFailure = fingerprintPath(destination);
      if (!fingerprintsEqual(afterFailure, entry.expectedAblated)) {
        throw new AblationConflictError([
          {
            relativePath: entry.relativePath,
            expected: entry.expectedAblated,
            actual: afterFailure,
          },
        ]);
      }
    }
    throw error;
  }
}

/** Restore exact backup bytes/link identity/modes without running preflight. */
export function restoreTransactionFiles(
  transaction: LoadedAblationTransaction,
  options: { verifyExpectedState?: boolean; paths?: ReadonlySet<string> } = {},
): void {
  assertRestorableExecutionAssets(transaction);
  const ordered = [...transaction.state.entries].sort(
    (left, right) =>
      left.relativePath.split("/").length -
      right.relativePath.split("/").length,
  );
  for (const entry of ordered) {
    if (options.paths && !options.paths.has(entry.relativePath)) continue;
    if (
      entry.relativePath === CODEX_CONFIG_PATH &&
      fingerprintsEqual(
        fingerprintPath(
          currentPathForEntry(transaction.state.projectRoot, entry),
        ),
        entry.pre,
      )
    )
      continue;
    restoreEntry(
      transaction,
      entry,
      entry.relativePath === CODEX_CONFIG_PATH ||
        (options.verifyExpectedState ?? false),
    );
  }
}

export function assertRestorableExecutionAssets(
  transaction: LoadedAblationTransaction,
): void {
  const hashes = loadHashes(
    path.join(transaction.paths.transactionDir, "backup"),
  );
  function visit(absolute: string, relative: string): void {
    // These directories contain records, not active execution assets.
    if (
      /^\.trellis\/(?:tasks|workspace|session-handoffs|\.backup-[^/]+)(?:\/|$)/.test(
        relative,
      )
    )
      return;
    const stat = fs.lstatSync(absolute);
    if (stat.isSymbolicLink())
      assertCurrentExecutionAsset(
        relative,
        "",
        Object.hasOwn(hashes, relative),
      );
    if (stat.isDirectory()) {
      for (const child of fs.readdirSync(absolute))
        visit(path.join(absolute, child), `${relative}/${child}`);
    } else if (stat.isFile()) {
      assertCurrentExecutionAsset(
        relative,
        fs.readFileSync(absolute, "utf8"),
        Object.hasOwn(hashes, relative),
      );
    }
  }
  for (const entry of transaction.state.entries) {
    if (entry.backupPath && entry.relativePath === CODEX_CONFIG_PATH) {
      const text = readCodexConfig(
        path.join(transaction.paths.transactionDir, entry.backupPath),
      );
      const parts =
        typeof text === "string" ? splitCodexConfig(text) : undefined;
      const retained = parts && stripCodexConfigPrefix(parts.suffix);
      if (
        !parts ||
        entry.pre.kind !== "file" ||
        !fingerprintsEqual(
          entry.expectedAblated,
          retained
            ? expectedFileFingerprint(retained, entry.pre.mode)
            : { kind: "absent" },
        )
      )
        throw new Error(
          "Ablation cannot prove ownership of shared Codex configuration; no shared file was restored",
        );
    }
    if (entry.backupPath)
      visit(
        path.join(transaction.paths.transactionDir, entry.backupPath),
        entry.relativePath,
      );
  }
}

export function verifyRestoredState(
  transaction: LoadedAblationTransaction,
): void {
  for (const entry of transaction.state.entries) {
    const actual = fingerprintPath(
      currentPathForEntry(transaction.state.projectRoot, entry),
    );
    if (!fingerprintsEqual(actual, entry.pre)) {
      throw new Error(
        `Restored path verification failed: ${entry.relativePath}`,
      );
    }
  }
}

export function verifyAblatedState(
  transaction: LoadedAblationTransaction,
): void {
  for (const entry of transaction.state.entries) {
    const actual = fingerprintPath(
      currentPathForEntry(transaction.state.projectRoot, entry),
    );
    if (!fingerprintsEqual(actual, entry.expectedAblated)) {
      throw new Error(
        `Ablated path verification failed: ${entry.relativePath}`,
      );
    }
  }
}

/** Conflict-safe exact restore. Any mismatch causes zero project writes. */
export function restoreAblationTransaction(
  transaction: LoadedAblationTransaction,
  options: RestoreAblationOptions = {},
): void {
  const projectRoot = canonicalProjectRoot(transaction.state.projectRoot);
  const paths = getTransactionPaths(projectRoot, transaction.paths.stateRoot);
  const lock = acquireProjectLock(paths);
  try {
    const reloaded = loadAblationTransaction(projectRoot, paths.stateRoot);
    if (!reloaded) {
      throw new Error(
        "Ablation transaction disappeared before restore could begin.",
      );
    }
    transaction.paths = reloaded.paths;
    transaction.state = reloaded.state;

    assertRestorableExecutionAssets(transaction);
    const conflicts = collectRestoreConflicts(transaction);
    if (conflicts.length > 0) {
      if (!options.dryRun && !mayAlreadyBeRestored(transaction.state)) {
        transitionAblationState(transaction, "conflict");
      }
      throw new AblationConflictError(conflicts);
    }

    if (options.dryRun) return;

    transitionAblationState(transaction, "restoring");
    restoreTransactionFiles(transaction, { verifyExpectedState: true });
    verifyRestoredState(transaction);
    if (options.deleteAfterRestore) deleteAblationTransaction(transaction);
  } finally {
    releaseProjectLock(paths, lock);
  }
}

/** Roll back this process's partial ablation while holding the project lock. */
export function rollbackAblationTransaction(
  transaction: LoadedAblationTransaction,
  options: { lockHeld?: boolean; appliedPaths: ReadonlySet<string> },
): void {
  const projectRoot = canonicalProjectRoot(transaction.state.projectRoot);
  const paths = getTransactionPaths(projectRoot, transaction.paths.stateRoot);
  const rollback = (): void => {
    const reloaded = loadAblationTransaction(projectRoot, paths.stateRoot);
    if (!reloaded) {
      throw new Error(
        "Ablation transaction disappeared before rollback could begin.",
      );
    }
    transaction.paths = reloaded.paths;
    transaction.state = reloaded.state;

    // Compensate only confirmed writes, and never overwrite a later edit.
    restoreTransactionFiles(transaction, {
      verifyExpectedState: true,
      paths: options.appliedPaths,
    });
    verifyRestoredState(transaction);
    deleteAblationTransaction(transaction);
  };

  if (options.lockHeld) rollback();
  else withAblationProjectLock(paths, rollback);
}

export function deleteAblationTransaction(
  transaction: LoadedAblationTransaction,
): void {
  removeExternalTransactionDir(transaction.paths.transactionDir);
}

const uninstallRecoverySchema = z
  .object({
    schema: z.literal(1),
    projectRoot: z.string(),
    projectKey: z.string(),
    stage: z.enum(["platforms", "tree"]),
    hashes: z.record(z.string(), z.string()),
    originalPaths: z.array(z.string()).optional(),
    before: z.record(z.string(), fingerprintSchema).optional(),
    failures: z.array(
      z.object({ path: z.string(), error: z.string() }).strict(),
    ),
  })
  .strict();
export type UninstallRecovery = z.infer<typeof uninstallRecoverySchema>;

function uninstallRecoveryPath(root: string): string {
  const paths = getTransactionPaths(root);
  return path.join(paths.stateRoot, `${projectKey(root)}.uninstall.json`);
}

function parseUninstallRecovery(
  root: string,
  value: unknown,
): UninstallRecovery {
  const state = uninstallRecoverySchema.parse(value);
  if (
    state.projectRoot !== canonicalProjectRoot(root) ||
    state.projectKey !== projectKey(root)
  ) {
    throw new Error("Uninstall recovery belongs to a different project");
  }
  for (const relative of Object.keys(state.hashes))
    validateManagedRelativePath(relative);
  for (const relative of state.originalPaths ?? [])
    validateManagedRelativePath(relative);
  for (const relative of Object.keys(state.before ?? {}))
    validateManagedRelativePath(relative);
  for (const failure of state.failures)
    validateManagedRelativePath(failure.path);
  if (state.stage === "tree" && Object.keys(state.hashes).length !== 0) {
    throw new Error("Uninstall tree cleanup cannot re-admit platform paths");
  }
  return state;
}

export function loadUninstallRecovery(root: string): UninstallRecovery | null {
  const file = uninstallRecoveryPath(root);
  const stat = lstatIfPresent(file);
  if (!stat) return null;
  if (!stat.isFile() || stat.isSymbolicLink()) {
    throw new Error(`Invalid uninstall recovery object: ${file}`);
  }
  return parseUninstallRecovery(
    root,
    JSON.parse(fs.readFileSync(file, "utf8")),
  );
}

/** Writes use the same project maintenance lock as ablate/update. */
export function saveUninstallRecovery(
  root: string,
  state: UninstallRecovery,
): void {
  const file = uninstallRecoveryPath(root);
  const parsed = parseUninstallRecovery(root, state);
  ensurePrivateDirectory(path.dirname(file));
  writeFileAtomic(file, `${JSON.stringify(parsed, null, 2)}\n`, 0o600);
}

export function deleteUninstallRecovery(root: string): void {
  if (loadUninstallRecovery(root)) fs.unlinkSync(uninstallRecoveryPath(root));
}
