import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";

import { safePath } from "./artifact.js";
import { canonicalJson } from "./canonical-json.js";
import { withLock } from "./store/lock.js";
import { writeFileAtomic } from "../../utils/atomic-write.js";
import { createEvidenceWalk } from "./evidence-walk.js";

const text = z.string().min(1);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identity = z.union([
  z.array(z.number().finite()).length(5),
  z.array(z.number().finite()).length(2),
]);
const edge = z.object({ source: text, target: text, role: text }).strict();
const fingerprint = z.tuple([
  z.number().finite(),
  z.number().finite(),
  z.number().int().nonnegative(),
  z.number().finite(),
  z.number().finite(),
  digest,
]);
const removal = z
  .object({
    path: text,
    fingerprint,
    parentAfter: z.array(z.number().finite()).length(5),
  })
  .strict();
const directoryRemoval = z
  .object({
    path: text,
    identity: z.array(z.number().finite()).length(2),
  })
  .strict();
const plan = z
  .object({
    taskRoot: text,
    taskId: text,
    batchId: text,
    planHash: digest,
    sourceFiles: z.array(text).optional(),
    assignments: z.array(
      z
        .object({
          assignmentId: text,
          briefPath: text,
          sourceDigest: digest,
          briefDigest: digest,
        })
        .strict(),
    ),
    resumeOf: z
      .object({
        batchId: text,
        planHash: digest,
        assignmentId: text,
        attemptId: text,
      })
      .strict()
      .optional(),
  })
  .strict();
const intent = z
  .object({
    source: text,
    taskRoot: text,
    taskId: text,
    batchId: text,
    planHash: digest,
    assignmentId: text,
    attemptId: text,
    teammateId: text,
    sha256: digest,
    claimSha256: digest,
    claimBytes: z.number().int().positive(),
    requiresPlan: z.boolean(),
  })
  .strict();
const stateSchema = z
  .object({
    schemaVersion: z.literal(1),
    id: z.uuid(),
    project: text,
    projectIdentity: z.array(z.number().finite()).length(2),
    operation: z.enum(["references", "artifacts", "session"]),
    stage: z.enum(["preview", "confirm"]),
    inputDigest: digest,
    input: z.unknown(),
    targets: z.array(text),
    sessionId: text.nullable(),
    walk: z
      .object({
        stack: z.array(
          z
            .object({
              path: text,
              depth: z.number().int().min(0),
              rootMarkdown: z.literal(true).optional(),
              entries: z.array(text).optional(),
              offset: z.number().int().min(0),
            })
            .strict(),
        ),
        inventory: z.array(
          z
            .object({
              path: text,
              kind: z.enum(["absent", "directory", "file", "other"]),
              identity: identity.optional(),
              members: z.array(text).optional(),
            })
            .strict(),
        ),
        entries: z.number().int().min(0),
        bytes: z.number().int().min(0),
        issues: z.array(text),
      })
      .strict(),
    protected: z.array(edge),
    mentions: z.array(edge),
    issues: z.array(text),
    sources: z.array(z.object({ path: text, sha256: digest }).strict()),
    plans: z.array(plan),
    intents: z.array(intent),
    removed: z.array(removal),
    pendingRemoval: z.object({ path: text, fingerprint }).strict().optional(),
    pendingParentBefore: z.array(z.number().finite()).length(5).optional(),
    invalidated: text.optional(),
    pendingDirectory: directoryRemoval.optional(),
    removedDirectory: directoryRemoval.optional(),
  })
  .strict();

export type EvidenceScanState = z.infer<typeof stateSchema>;

export interface EvidenceScanCheckpoint {
  readonly cursor: string;
  readonly removed: EvidenceScanState["removed"];
  remove: (file: string, expected: unknown[]) => void;
  removeDirectory: (directory: string, expectedIdentity: number[]) => void;
  readonly removedDirectory: EvidenceScanState["removedDirectory"];
  readonly pendingRemoval: EvidenceScanState["pendingRemoval"];
  finish: () => void;
}

export interface EvidenceScanOptions<T = unknown> {
  continue?: string;
  operation?: EvidenceScanState["operation"];
  stage?: EvidenceScanState["stage"];
  /** Exact native operation identity and candidate fingerprints, not approval. */
  input?: unknown;
  consume?: (value: T, checkpoint: EvidenceScanCheckpoint) => Promise<void>;
}

export interface EvidenceScanProgress {
  stage: EvidenceScanState["stage"];
  complete: boolean;
  next_cursor: string | null;
  progress: { visited: number; documents: number; bytes: number };
}

function integrity(value: unknown): string {
  return createHash("sha256").update(canonicalJson(value)).digest("hex");
}

/** Original bytes and physical identity are read together, including non-text evidence. */
export function evidenceFileFingerprint(
  file: string,
): z.infer<typeof fingerprint> {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile())
      throw new Error("Evidence fingerprint requires a regular file");
    const raw = Buffer.alloc(1024 * 1024);
    const hash = createHash("sha256");
    let count = 0;
    while (count <= before.size) {
      const read = fs.readSync(
        fd,
        raw,
        0,
        Math.min(raw.length, before.size + 1 - count),
        count,
      );
      if (!read) break;
      hash.update(raw.subarray(0, read));
      count += read;
    }
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (
      count !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino
    )
      throw new Error("Evidence changed during its original fingerprint read");
    return [
      before.dev,
      before.ino,
      before.size,
      before.mtimeMs,
      before.ctimeMs,
      hash.digest("hex"),
    ];
  } finally {
    fs.closeSync(fd);
  }
}

function stateFile(cwd: string, id: string): string {
  return safePath(
    cwd,
    path.join(".trellis", ".runtime", "teamwork-evidence-scans", `${id}.json`),
  );
}

function privateDirectory(cwd: string, directory: string): void {
  safePath(cwd, directory);
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const stat = fs.lstatSync(directory);
  if (
    !stat.isDirectory() ||
    stat.isSymbolicLink() ||
    (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
  )
    throw new Error(
      "Evidence scan progress requires its native private directory",
    );
}

function readState(file: string): EvidenceScanState {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const stat = fs.fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.size > 64 * 1024 * 1024 ||
      (process.platform !== "win32" && (stat.mode & 0o077) !== 0)
    )
      throw new Error(
        "Evidence scan progress is not a private bounded original file",
      );
    const bytes = Buffer.alloc(stat.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
      if (!read) break;
      count += read;
    }
    const after = fs.fstatSync(fd);
    const current = fs.lstatSync(file);
    if (
      count !== stat.size ||
      after.size !== stat.size ||
      after.mtimeMs !== stat.mtimeMs ||
      after.ctimeMs !== stat.ctimeMs ||
      !current.isFile() ||
      current.dev !== stat.dev ||
      current.ino !== stat.ino
    )
      throw new Error(
        "Native evidence checkpoint changed during its bounded read",
      );
    return stateSchema.parse(
      JSON.parse(
        new TextDecoder("utf-8", { fatal: true }).decode(
          bytes.subarray(0, count),
        ),
      ),
    );
  } finally {
    fs.closeSync(fd);
  }
}

function validatePositions(cwd: string, state: EvidenceScanState): void {
  if (Boolean(state.pendingRemoval) !== Boolean(state.pendingParentBefore))
    throw new Error(
      "Evidence removal intent lost its original parent identity",
    );
  if (
    state.targets.length !== new Set(state.targets).size ||
    state.targets.some(
      (target) => !path.isAbsolute(target) || path.normalize(target) !== target,
    ) ||
    canonicalJson(state.targets) !== canonicalJson(state.targets.slice().sort())
  )
    throw new Error(
      "Evidence checkpoint lost its exact canonical candidate paths",
    );
  if (
    state.stage !== "confirm" &&
    (state.removed.length ||
      state.pendingRemoval ||
      state.pendingDirectory ||
      state.removedDirectory)
  )
    throw new Error("A preview checkpoint cannot contain deletion facts");
  if (
    new Set(state.removed.map((item) => item.path)).size !==
    state.removed.length
  )
    throw new Error(
      "Evidence checkpoint contains duplicate original removal facts",
    );
  if (
    state.inputDigest !==
    integrity({
      targets: state.targets,
      sessionId: state.sessionId,
      input: state.input,
    })
  )
    throw new Error("Evidence checkpoint lost its original operation input");
  for (const item of [
    ...state.removed,
    ...(state.pendingRemoval ? [state.pendingRemoval] : []),
  ])
    if (!state.targets.includes(item.path))
      throw new Error(
        "Evidence checkpoint contains a removal outside its original candidates",
      );
  if (
    state.pendingRemoval &&
    !fs.lstatSync(state.pendingRemoval.path, { throwIfNoEntry: false }) &&
    !state.removed.some((item) => item.path === state.pendingRemoval?.path)
  )
    throw new Error(
      `Evidence removal is unknown after interruption: ${state.pendingRemoval.path}; preserve its original checkpoint`,
    );
  if (state.invalidated)
    throw new Error(
      `Evidence confirmation was invalidated: ${state.invalidated}; start a fresh preview and retain prior removal facts`,
    );
  for (const directory of [state.pendingDirectory, state.removedDirectory]) {
    if (!directory) continue;
    if (
      state.operation !== "session" ||
      !state.targets.length ||
      state.targets.some(
        (target) =>
          path.dirname(target) !== directory.path ||
          !state.removed.some((item) => item.path === target),
      )
    )
      throw new Error(
        "Session directory retirement lost its exact original file removals",
      );
  }
  if (
    state.pendingDirectory &&
    !state.removedDirectory &&
    !fs.lstatSync(state.pendingDirectory.path, { throwIfNoEntry: false })
  )
    throw new Error(
      `Session directory removal is unknown after interruption: ${state.pendingDirectory.path}; preserve the checkpoint`,
    );
  if (
    state.removedDirectory &&
    fs.lstatSync(state.removedDirectory.path, { throwIfNoEntry: false })
  )
    throw new Error(
      "The originally retired session directory reappeared; preserve the new object",
    );
  for (const entry of state.walk.inventory) safePath(cwd, entry.path);
  for (const source of state.sources) safePath(cwd, source.path);
  for (const frame of state.walk.stack) {
    safePath(cwd, frame.path);
    if (
      frame.offset > (frame.entries?.length ?? 0) ||
      frame.entries?.some(
        (name) =>
          name === "." ||
          name === ".." ||
          path.basename(name) !== name ||
          name.includes("\0"),
      )
    )
      throw new Error(
        "Evidence scan progress has an invalid native directory position",
      );
    if (frame.entries) {
      const original = state.walk.inventory.find(
        (entry) => entry.path === frame.path && entry.kind === "directory",
      );
      if (
        !original?.members ||
        !original.identity ||
        canonicalJson(original.members) !== canonicalJson(frame.entries)
      )
        throw new Error(
          "Evidence scan progress lost its original directory inventory",
        );
    }
  }
}

/** Read only this physical project's native operation; callers still revalidate live evidence. */
export function readEvidenceContinuation(
  cwd: string,
  cursor: string,
  operation: EvidenceScanState["operation"],
): EvidenceScanState {
  cwd = fs.realpathSync(cwd);
  const match = cursor.match(
    /^refscan\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/,
  );
  if (!match) throw new Error("Invalid native evidence continuation");
  let state: EvidenceScanState;
  try {
    state = readState(stateFile(cwd, match[1]));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      throw new Error(
        "Evidence continuation is missing or expired; start a fresh preview",
      );
    throw error;
  }
  const stat = fs.statSync(cwd);
  if (
    state.id !== match[1] ||
    state.project !== cwd ||
    state.operation !== operation ||
    state.projectIdentity[0] !== stat.dev ||
    state.projectIdentity[1] !== stat.ino
  )
    throw new Error(
      "Evidence continuation belongs to another physical project or operation",
    );
  validatePositions(cwd, state);
  return state;
}

/** Progress is a private native checkpoint; only unchanged operation inputs may resume it. */
export async function withEvidenceScan<T extends { scopeFingerprint?: string }>(
  cwd: string,
  targets: string[],
  sessionId: string | undefined,
  options: EvidenceScanOptions<T>,
  run: (state: EvidenceScanState) => Promise<{ value: T; complete: boolean }>,
): Promise<{ value: T; scan: EvidenceScanProgress; scopeFingerprint: string }> {
  cwd = fs.realpathSync(cwd);
  const project = fs.statSync(cwd);
  const operation = options.operation ?? "references";
  const stage = options.stage ?? "preview";
  const originalTargets = [
    ...new Set(targets.map((file) => path.resolve(file))),
  ].sort();
  const inputDigest = integrity({
    targets: originalTargets,
    sessionId: sessionId ?? null,
    input: options.input ?? null,
  });
  const continued = options.continue?.match(
    /^refscan\.([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/,
  );
  const id = continued?.[1] ?? randomUUID();
  if (options.continue && !continued)
    throw new Error(
      "Invalid native evidence continuation; start a fresh preview",
    );
  const file = stateFile(cwd, id);
  const processPage = async (): Promise<{
    value: T;
    scan: EvidenceScanProgress;
    scopeFingerprint: string;
  }> => {
    let state: EvidenceScanState;
    if (options.continue) {
      try {
        state = readState(file);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          throw new Error(
            "Evidence continuation is missing or expired; start a fresh preview",
          );
        throw error;
      }
      if (
        state.id !== id ||
        state.project !== cwd ||
        state.projectIdentity[0] !== project.dev ||
        state.projectIdentity[1] !== project.ino ||
        state.operation !== operation ||
        state.stage !== stage ||
        state.inputDigest !== inputDigest
      )
        throw new Error(
          "Evidence continuation inputs or project changed; start a fresh preview",
        );
      validatePositions(cwd, state);
    } else {
      state = {
        schemaVersion: 1,
        id,
        project: cwd,
        projectIdentity: [project.dev, project.ino],
        operation,
        stage,
        inputDigest,
        input: JSON.parse(canonicalJson(options.input ?? null)),
        targets: originalTargets,
        sessionId: sessionId ?? null,
        walk: createEvidenceWalk(),
        protected: [],
        mentions: [],
        issues: [],
        sources: [],
        plans: [],
        intents: [],
        removed: [],
      };
    }
    let stored = Boolean(options.continue);
    let retained =
      state.removed.length > 0 ||
      state.pendingRemoval !== undefined ||
      state.pendingDirectory !== undefined ||
      state.removedDirectory !== undefined;
    let announced = false;
    const persist = (): void => {
      const bytes = JSON.stringify(stateSchema.parse(state)) + "\n";
      if (Buffer.byteLength(bytes) > 64 * 1024 * 1024)
        throw new Error(
          "Evidence continuation exceeds its 64 MiB native checkpoint limit; retain the scope",
        );
      privateDirectory(cwd, path.dirname(file));
      writeFileAtomic(file, bytes, 0o600, !stored);
      stored = true;
      retained = true;
    };
    let inspected: { value: T; complete: boolean };
    try {
      inspected = await run(state);
    } catch (error) {
      if (stage === "confirm" && stored) {
        state.invalidated = (
          error instanceof Error ? error.message : String(error)
        ).slice(0, 2048);
        persist();
      }
      throw error;
    }
    const { value, complete } = inspected;
    const scopeFingerprint = integrity({
      inventory: state.walk.inventory,
      sources: state.sources,
    });
    value.scopeFingerprint = scopeFingerprint;
    if (complete && options.consume)
      await options.consume(value, {
        cursor: `refscan.${id}`,
        removed: state.removed,
        removedDirectory: state.removedDirectory,
        get pendingRemoval() {
          return state.pendingRemoval;
        },
        remove(target, expected): void {
          if (stage !== "confirm" || !state.targets.includes(target))
            throw new Error(
              "Evidence removal requires the exact confirmed native candidate",
            );
          const original = fingerprint.parse(expected);
          if (state.removed.some((item) => item.path === target))
            throw new Error(
              "Evidence candidate already has an original native removal fact",
            );
          if (
            integrity(evidenceFileFingerprint(target)) !== integrity(original)
          )
            throw new Error("Evidence changed before its confirmed removal");
          const parentBefore = fs.lstatSync(path.dirname(target));
          state.pendingParentBefore = [
            parentBefore.dev,
            parentBefore.ino,
            parentBefore.size,
            parentBefore.mtimeMs,
            parentBefore.ctimeMs,
          ];
          state.pendingRemoval = { path: target, fingerprint: original };
          persist();
          if (!announced) {
            process.stderr.write(
              `Evidence cleanup checkpoint: ${JSON.stringify({ cwd, cursor: `refscan.${id}` })}\n`,
            );
            announced = true;
          }
          fs.unlinkSync(target);
          if (fs.lstatSync(target, { throwIfNoEntry: false }))
            throw new Error(
              "Evidence path reappeared after removal; preserve its unknown state",
            );
          const parent = fs.lstatSync(path.dirname(target));
          if (
            !parent.isDirectory() ||
            parent.isSymbolicLink() ||
            parent.dev !== parentBefore.dev ||
            parent.ino !== parentBefore.ino
          )
            throw new Error(
              "Evidence parent changed during removal; preserve its unknown state",
            );
          state.removed.push({
            path: target,
            fingerprint: original,
            parentAfter: [
              parent.dev,
              parent.ino,
              parent.size,
              parent.mtimeMs,
              parent.ctimeMs,
            ],
          });
          delete state.pendingRemoval;
          delete state.pendingParentBefore;
          persist();
        },
        removeDirectory(directory, expectedIdentity): void {
          if (
            stage !== "confirm" ||
            operation !== "session" ||
            !state.targets.length ||
            state.targets.some(
              (target) =>
                path.dirname(target) !== directory ||
                !state.removed.some((item) => item.path === target),
            )
          )
            throw new Error(
              "Session directory retirement requires every original file removal",
            );
          const original = directoryRemoval.parse({
            path: directory,
            identity: expectedIdentity,
          });
          const current = fs.lstatSync(directory);
          if (
            !current.isDirectory() ||
            current.isSymbolicLink() ||
            canonicalJson([current.dev, current.ino]) !==
              canonicalJson(original.identity)
          )
            throw new Error("Session directory changed before retirement");
          const entries = fs.opendirSync(directory);
          try {
            if (entries.readSync())
              throw new Error(
                "Session directory acquired an unowned member; preserve it",
              );
          } finally {
            entries.closeSync();
          }
          state.pendingDirectory = original;
          persist();
          fs.rmdirSync(directory);
          if (fs.lstatSync(directory, { throwIfNoEntry: false }))
            throw new Error(
              "Session directory reappeared after retirement; preserve its unknown state",
            );
          state.removedDirectory = original;
          delete state.pendingDirectory;
          persist();
        },
        finish(): void {
          retained = false;
        },
      });
    const scan: EvidenceScanProgress = {
      stage,
      complete,
      next_cursor: complete && !retained ? null : `refscan.${id}`,
      progress: {
        visited: state.walk.inventory.length,
        documents: state.sources.length,
        bytes: state.walk.bytes,
      },
    };
    if (!complete) {
      persist();
    } else if (stored && !retained) {
      fs.unlinkSync(file);
    }
    return { value, scan, scopeFingerprint };
  };
  if (!options.continue) return processPage();
  privateDirectory(cwd, path.dirname(file));
  return withLock(`${file}.lock`, processPage);
}
