import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { safePath } from "./artifact.js";
import {
  EVIDENCE_ROOTS,
  evidenceDirectoryMembers,
  isEvidenceDocument,
  readEvidenceWalkPage,
} from "./evidence-walk.js";
import { canonicalJson } from "./canonical-json.js";
import {
  collectEvidenceLineage,
  protectSharedHistory,
} from "./evidence-lineage.js";
import {
  withEvidenceScan,
  type EvidenceScanOptions,
  type EvidenceScanProgress,
  type EvidenceScanState,
} from "./evidence-scan.js";

function readDocument(file: string): {
  text: string;
  sha256: string;
  identity: number[];
} {
  const fd = fs.openSync(
    file,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > 8 * 1024 * 1024)
      throw new Error("Evidence document must be a regular file under 8 MiB");
    const bytes = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < bytes.length) {
      const read = fs.readSync(fd, bytes, count, bytes.length - count, count);
      if (!read) break;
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
      throw new Error("Evidence document changed during its original read");
    const raw = bytes.subarray(0, count);
    return {
      text: new TextDecoder("utf-8", { fatal: true }).decode(raw),
      sha256: createHash("sha256").update(raw).digest("hex"),
      identity: [
        before.dev,
        before.ino,
        before.size,
        before.mtimeMs,
        before.ctimeMs,
      ],
    };
  } finally {
    fs.closeSync(fd);
  }
}

function verifyConfirmationSnapshot(
  cwd: string,
  state: EvidenceScanState,
  inspectDocument: (file: string, text: string, sha256: string) => void,
): void {
  const inventory = new Map(
    state.walk.inventory.map((entry) => [path.normalize(entry.path), entry]),
  );
  const sources = new Map(
    state.sources.map((source) => [path.normalize(source.path), source]),
  );
  const removed = new Map(state.removed.map((item) => [item.path, item]));
  if (removed.size !== state.removed.length)
    throw new Error("Evidence checkpoint has duplicate native removal facts");
  for (const item of state.removed) {
    if (fs.lstatSync(item.path, { throwIfNoEntry: false }))
      throw new Error(
        `Previously removed evidence reappeared: ${item.path}; preserve the scope`,
      );
    const relative = path.relative(cwd, item.path);
    const original = inventory.get(relative);
    if (
      original &&
      (original.kind !== "file" ||
        canonicalJson(original.identity) !==
          canonicalJson(item.fingerprint.slice(0, 5)) ||
        (sources.has(relative) &&
          sources.get(relative)?.sha256 !== item.fingerprint[5]))
    )
      throw new Error(
        `Native removal does not match its original source: ${relative}`,
      );
  }
  if (
    inventory.size !== state.walk.inventory.length ||
    sources.size !== state.sources.length
  )
    throw new Error(
      "Evidence confirmation has duplicate native inventory entries",
    );
  const pending = [".", ...EVIDENCE_ROOTS].map((file) => path.normalize(file));
  const covered = new Set<string>();
  while (pending.length) {
    const relative = pending.pop();
    if (relative === undefined || covered.has(relative))
      throw new Error(
        "Evidence confirmation has an invalid native scope traversal",
      );
    covered.add(relative);
    const entry = inventory.get(relative);
    if (!entry)
      throw new Error(
        `Evidence confirmation is missing scope inventory: ${relative}`,
      );
    if (entry.kind === "directory") {
      if (!entry.members)
        throw new Error(
          `Evidence confirmation lacks directory members: ${relative}`,
        );
      for (const name of entry.members) {
        if (relative === "." && !name.endsWith(".md")) continue;
        pending.push(path.join(relative, name));
      }
    } else if (entry.kind === "other") {
      throw new Error(
        `Evidence confirmation contains an opaque object: ${relative}`,
      );
    } else if (
      entry.kind === "file" &&
      isEvidenceDocument(relative) &&
      !sources.has(relative)
    ) {
      throw new Error(
        `Evidence confirmation did not read a complete source: ${relative}`,
      );
    }
  }
  if (
    covered.size !== inventory.size ||
    state.sources.some((source) => !covered.has(path.normalize(source.path)))
  )
    throw new Error(
      "Evidence confirmation inventory does not close over its original scope",
    );
  for (const entry of state.walk.inventory) {
    const file = safePath(cwd, entry.path);
    if (removed.has(file)) continue;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    const afterRemoval = state.removed
      .slice()
      .reverse()
      .find((item) => path.dirname(item.path) === file)?.parentAfter;
    if (entry.kind === "absent") {
      if (stat)
        throw new Error(
          `Evidence scope appeared during confirmation: ${entry.path}; start a fresh preview`,
        );
      continue;
    }
    if (
      !stat ||
      stat.isSymbolicLink() ||
      canonicalJson(
        entry.path === "."
          ? (afterRemoval ?? entry.identity)?.slice(0, 2)
          : (afterRemoval ?? entry.identity),
      ) !==
        canonicalJson(
          entry.path === "."
            ? [stat.dev, stat.ino]
            : [stat.dev, stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs],
        )
    )
      throw new Error(
        `Evidence source changed during confirmation: ${entry.path}; start a fresh preview`,
      );
    if (
      entry.kind === "directory" &&
      (!stat.isDirectory() ||
        canonicalJson(
          entry.members?.filter((name) => !removed.has(path.join(file, name))),
        ) !==
          canonicalJson(
            entry.path === "."
              ? evidenceDirectoryMembers(file).filter((name) =>
                  name.endsWith(".md"),
                )
              : evidenceDirectoryMembers(file),
          ))
    )
      throw new Error(
        `Evidence directory changed during confirmation: ${entry.path}; start a fresh preview`,
      );
  }
  for (const source of state.sources) {
    const file = safePath(cwd, source.path);
    if (removed.has(file)) continue;
    const projected = file.endsWith(".zip")
      ? archivedHandoff(cwd, file)
      : undefined;
    const original = file.endsWith(".zip") ? undefined : readDocument(file);
    const sha256 =
      original?.sha256 ??
      (projected === undefined
        ? undefined
        : createHash("sha256").update(projected).digest("hex"));
    if (sha256 !== source.sha256)
      throw new Error(
        `Evidence content changed during confirmation: ${source.path}; start a fresh preview`,
      );
    inspectDocument(file, original?.text ?? projected ?? "", source.sha256);
  }
}

function archivedHandoff(cwd: string, file: string): string | undefined {
  const id = path.basename(file, ".zip");
  const script = path.join(
    os.homedir(),
    ".agents/skills/pennix-skills/pennix-session-handoff/scripts/handoff.py",
  );
  const requested = path.join(
    ".trellis/session-handoffs",
    id,
    "session-handoff.json",
  );
  if (path.join(cwd, path.dirname(requested) + ".zip") !== file)
    return undefined;
  const read = spawnSync(
    "python3",
    [script, "--project-root", cwd, "references", "--handoff", requested],
    { encoding: "utf8", timeout: 20000, maxBuffer: 8 * 1024 * 1024 },
  );
  if (read.error || read.status !== 0) return undefined;
  try {
    const result = JSON.parse(read.stdout);
    if (
      result?.operation !== "references" ||
      result.status !== "ready" ||
      result.handoff_id !== id ||
      result.projection_version !== 1 ||
      result.core?.handoff_id !== id ||
      result.core.kind !== "pennix-session-handoff" ||
      result.core.project?.name !== path.basename(cwd)
    )
      return undefined;
    return JSON.stringify(result.core);
  } catch {
    return undefined;
  }
}

export interface EvidenceReferenceCheck {
  scope: string[];
  complete: boolean;
  protected: { source: string; target: string; role: string }[];
  mentions: { source: string; target: string; role: string }[];
  issues: string[];
  scopeFingerprint?: string;
  scan?: EvidenceScanProgress;
}

/** Bounded project evidence check, not a global reference registry or a use detector. */
export async function inspectEvidenceReferences(
  cwd: string,
  targets: string[],
  sessionId?: string,
  options: EvidenceScanOptions<EvidenceReferenceCheck> = {},
): Promise<EvidenceReferenceCheck> {
  cwd = path.resolve(cwd);
  const checked = await withEvidenceScan(
    cwd,
    targets,
    sessionId,
    options,
    async (state) => {
      const result: EvidenceReferenceCheck = {
        scope: EVIDENCE_ROOTS,
        complete: true,
        protected: state.protected,
        mentions: state.mentions,
        issues: state.issues,
      };
      const candidates = new Set(targets.map((file) => path.resolve(file)));
      const tasksRoot = path.resolve(cwd, ".trellis/tasks");
      const archivedTargets = [...candidates].flatMap((target) => {
        let directory = path.dirname(target);
        while (
          directory.startsWith(tasksRoot + path.sep) &&
          directory !== tasksRoot
        ) {
          if (fs.existsSync(path.join(directory, "task.json"))) {
            return [{ root: directory, name: path.basename(directory) }];
          }
          directory = path.dirname(directory);
        }
        return [];
      });
      const addIssue = (message: string): void => {
        result.complete = false;
        if (!result.issues.includes(message)) result.issues.push(message);
      };
      const resolveProjectTarget = (absolute: string): string | undefined => {
        if (candidates.has(absolute)) return absolute;
        const parts = path.relative(tasksRoot, absolute).split(path.sep);
        let archivedMatch: string | undefined;
        for (const target of archivedTargets) {
          const active =
            parts.length >= 2 &&
            ["planning", "in_progress", "cancelled"].includes(parts[0]) &&
            parts[1] === target.name;
          const terminal =
            parts.length >= 3 &&
            ["completed", "archive"].includes(parts[0]) &&
            parts[2] === target.name;
          const legacy = parts.length >= 2 && parts[0] === target.name;
          if (!active && !terminal && !legacy) continue;
          const mapped = path.resolve(
            target.root,
            ...parts.slice(active ? 2 : terminal ? 3 : 1),
          );
          if (!candidates.has(mapped)) continue;
          if (archivedMatch && archivedMatch !== mapped) {
            addIssue(
              `Ambiguous archived evidence reference: ${path.relative(cwd, absolute)}`,
            );
            return undefined;
          }
          archivedMatch = mapped;
        }
        return archivedMatch;
      };
      const page = readEvidenceWalkPage(cwd, state.walk);
      for (const issue of state.walk.issues) addIssue(issue);
      for (const relative of page.documents) {
        try {
          const file = safePath(cwd, relative);
          const info = fs.lstatSync(file);
          if (!file.endsWith(".zip") && info.size > 8 * 1024 * 1024) {
            addIssue(
              `Evidence byte limit exceeded: ${path.relative(cwd, file)}`,
            );
            continue;
          }
          let text: string;
          let sourceDigest: string;
          if (file.endsWith(".zip")) {
            const projected = archivedHandoff(cwd, file);
            if (projected === undefined) {
              addIssue(
                `Cannot verify archived handoff references with pennix-session-handoff: ${path.relative(cwd, file)}`,
              );
              continue;
            }
            text = projected;
            sourceDigest = createHash("sha256").update(text).digest("hex");
          } else {
            const original = readDocument(file);
            text = original.text;
            sourceDigest = original.sha256;
            const inventory = state.walk.inventory.find(
              (item) => item.path === relative,
            );
            if (inventory) inventory.identity = original.identity;
          }
          if (Buffer.byteLength(text) > 8 * 1024 * 1024) {
            addIssue(
              `Evidence byte limit exceeded: ${path.relative(cwd, file)}`,
            );
            continue;
          }
          state.sources.push({
            path: relative,
            sha256: sourceDigest,
          });
          inspectDocument(file, text, sourceDigest);
        } catch (error) {
          addIssue(
            `Cannot inspect evidence document ${relative}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
      }
      function inspectDocument(
        file: string,
        text: string,
        sha256: string,
      ): void {
        const source = path.relative(cwd, file);
        const documentFile = file.endsWith(".zip")
          ? path.join(
              path.dirname(file),
              path.basename(file, ".zip"),
              "session-handoff.json",
            )
          : file;
        const task = file.includes(`${path.sep}tasks${path.sep}`)
          ? file.slice(0, file.indexOf(`${path.sep}tasks${path.sep}`) + 6)
          : cwd;
        const resolveTarget = (value: string): string | undefined => {
          const raw = value.replace(/#[^#]*$/, "");
          const paths = [
            path.resolve(path.dirname(documentFile), raw),
            path.resolve(cwd, raw),
          ];
          // Task-relative fields also occur in JSON nested under the task folder.
          let parent = path.dirname(file);
          while (parent !== task && parent.startsWith(task + path.sep)) {
            paths.push(path.resolve(parent, raw));
            parent = path.dirname(parent);
          }
          const direct = paths.find((candidate) => candidates.has(candidate));
          if (direct) return direct;

          return resolveProjectTarget(path.resolve(cwd, raw));
        };
        const record = (target: string, role: string, hard: boolean): void => {
          const list = hard ? result.protected : result.mentions;
          if (
            !list.some(
              (item) =>
                item.source === source &&
                item.target === target &&
                item.role === role,
            )
          )
            list.push({ source, target, role });
        };
        const visit = (value: unknown, role = "mention", depth = 0): void => {
          if (depth > 64) throw new Error("Evidence nesting limit exceeded");
          if (typeof value === "string") {
            const target = resolveTarget(value);
            if (target) record(target, role, role !== "mention");
            return;
          }
          if (Array.isArray(value)) {
            for (const item of value) visit(item, role, depth + 1);
          } else if (value && typeof value === "object") {
            const object = value as Record<string, unknown>;
            // A frozen plan locator alone does not make a settled session permanent.
            if (
              sessionId &&
              (object.sessionId === sessionId ||
                object.session_id === sessionId)
            ) {
              const plan = "plan_hash" in object && "assignments" in object;
              record(
                `session:${sessionId}`,
                plan ? "plan-locator" : "result-or-control",
                !plan &&
                  (object.kind === "trellis_result" || role !== "mention"),
              );
              if (plan && Array.isArray(object.assignments)) {
                let taskRoot = path.dirname(file);
                while (
                  !fs.existsSync(path.join(taskRoot, "task.json")) &&
                  taskRoot.startsWith(cwd + path.sep)
                )
                  taskRoot = path.dirname(taskRoot);
                if (
                  taskRoot === cwd &&
                  !fs.existsSync(path.join(taskRoot, "task.json"))
                ) {
                  addIssue(
                    `Cannot locate the task for a matching plan: ${source}`,
                  );
                } else
                  for (const assignment of object.assignments as Record<
                    string,
                    unknown
                  >[]) {
                    if (typeof assignment.brief_path !== "string") {
                      addIssue(`Invalid matching plan assignment: ${source}`);
                      continue;
                    }
                    const attempts = safePath(
                      taskRoot,
                      path.join(
                        path.dirname(assignment.brief_path),
                        "attempts",
                      ),
                    );
                    if (!fs.existsSync(attempts)) continue;
                    const entries = fs.readdirSync(attempts, {
                      withFileTypes: true,
                    });
                    if (entries.length > 256)
                      throw new Error(
                        "Attempt evidence inspection limit exceeded",
                      );
                    for (const entry of entries) {
                      if (entry.isSymbolicLink())
                        throw new Error("Redirected attempt evidence");
                      if (
                        entry.isDirectory() &&
                        [
                          "report.json",
                          "worklog.md",
                          "provider-stderr.log",
                        ].some((name) =>
                          fs.existsSync(
                            safePath(attempts, path.join(entry.name, name)),
                          ),
                        )
                      )
                        record(
                          `session:${sessionId}`,
                          "retained-attempt-evidence",
                          true,
                        );
                    }
                  }
              }
            }
            for (const [key, item] of Object.entries(object)) {
              const evidence =
                /^(artifact|artifact_refs|evidence|evidence_refs|references|context|file|worklogPath|locator|result_ref|result_path|plan_path|approval_ref|restore|recovery|setup_ref)$/.test(
                  key,
                );
              // Embedded rollout history is not current control or semantic evidence.
              if (
                /^(history|rollout|records|messages|conversation)$/.test(key) &&
                file.includes(`${path.sep}session-handoffs${path.sep}`)
              )
                continue;
              visit(
                item,
                evidence
                  ? key
                  : object.kind === "trellis_result"
                    ? "result"
                    : role,
                depth + 1,
              );
            }
          }
        };
        if (
          /\.(jsonl?|zip)$/.test(file) ||
          (path.extname(file) === "" && /^\s*[{[]/.test(text))
        ) {
          try {
            const values: unknown[] = file.endsWith(".jsonl")
              ? text
                  .split("\n")
                  .filter((line) => line.trim())
                  .map((line) => JSON.parse(line) as unknown)
              : [JSON.parse(text) as unknown];
            for (const value of values) {
              collectEvidenceLineage(cwd, file, value, sha256, state);
              visit(value);
            }
          } catch (error) {
            addIssue(
              `Cannot interpret evidence document: ${source}: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        } else {
          for (const match of text.matchAll(
            /\[([^\]]+)\]\(<?([^\s)>]+)>?\)/g,
          )) {
            const target = resolveTarget(match[2]);
            if (target)
              record(
                target,
                "document-link",
                /证据|报告|恢复|evidence|report|result|restore/i.test(match[1]),
              );
          }
        }
        for (const target of candidates)
          if (
            text.includes(target) ||
            text.includes(path.relative(cwd, target))
          )
            record(target, "text-mention", false);
      }
      result.complete = page.complete && result.issues.length === 0;
      if (result.complete && state.stage === "confirm") {
        state.plans = [];
        state.intents = [];
        verifyConfirmationSnapshot(cwd, state, inspectDocument);
        result.complete = result.issues.length === 0;
      }
      if (result.complete) {
        try {
          await protectSharedHistory(
            cwd,
            candidates,
            state,
            resolveProjectTarget,
          );
        } catch (error) {
          addIssue(error instanceof Error ? error.message : String(error));
        }
      }
      return { value: result, complete: page.complete };
    },
  );
  return {
    ...checked.value,
    scan: checked.scan,
    scopeFingerprint: checked.scopeFingerprint,
    issues: checked.scan.complete
      ? checked.value.issues
      : [
          ...checked.value.issues,
          "Evidence scan is incomplete; continue the exact native scan cursor before confirmation",
        ],
  };
}

export function evidenceDigest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** Progress locators and stage labels do not change the frozen evidence identity. */
export function evidenceReferenceIdentity(
  references: EvidenceReferenceCheck,
): Omit<EvidenceReferenceCheck, "scan"> {
  const { scan: _scan, ...identity } = references;
  return identity;
}
