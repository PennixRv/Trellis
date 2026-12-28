
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { isUtf8 } from "node:buffer";

// ── Types ──────────────────────────────────────────────────────────────
type JsonObject = Record<string, unknown>;
interface PiExtensionContext {
  cwd?: string;
  hasUI?: boolean;
  model?: {
    provider?: string;
    id?: string;
  };
  sessionManager?: {
    getSessionId?: () => string;
    getSessionFile?: () => string | undefined;
  };
  ui?: {
    notify?: (msg: string, type?: "info" | "warning" | "error") => void;
  };
}
const SESSION_OVERVIEW_TIMEOUT_MS = 1500;
const FIRST_REPLY_NOTICE = `<first-reply-notice>
On the first visible assistant reply in this session, briefly acknowledge that Trellis SessionStart context loaded.
Choose the acknowledgment language in this order:
1. Use the language of the user's current request (the user message that triggered this reply).
2. If that request has no clear natural language, use an explicitly established project communication language.
3. If neither provides a language, output the language-neutral fallback exactly: \`Trellis SessionStart ✓\`.
Continue directly with the user's request after the acknowledgment.
The acknowledgment must not alter the language used for the remainder of the response.
This notice is one-shot: do not repeat it after the first visible assistant reply in this session.
</first-reply-notice>`;

// ── Utilities ─────────────────────────────────────────────────────────
function isObj(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}
function identityString(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}
function hash(s: string) {
  return createHash("sha256").update(s).digest("hex").slice(0, 24);
}
function readText(p: string) {
  try {
    return readFileSync(p, "utf-8");
  } catch {
    return "";
  }
}
function exists(p: string) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}
function shellQuote(v: string) {
  return `'${v.replace(/'/g, `'\\''`)}'`;
}
function callStr(
  cb: (() => string | undefined) | undefined,
  receiver?: unknown,
): string | null {
  if (!cb) return null;
  return identityString(cb.call(receiver));
}
function lookupStr(data: unknown, keys: string[]): string | null {
  if (!isObj(data)) return null;
  for (const k of keys) {
    const v = identityString(data[k]);
    if (v) return v;
  }
  for (const nk of [
    "input",
    "properties",
    "event",
    "hook_input",
    "hookInput",
  ]) {
    const nested = data[nk];
    const v = lookupStr(nested, keys);
    if (v) return v;
  }
  return null;
}
function cmdHasTrellisCtx(cmd: string) {
  const t = cmd.trimStart();
  return (
    /^export\s+TRELLIS_CONTEXT_ID=/.test(t) ||
    /^TRELLIS_CONTEXT_ID=/.test(t) ||
    /^env\s+.*TRELLIS_CONTEXT_ID=/.test(t)
  );
}

// ── Context Injection Limits (issue #441) ───────────────────────────────
//
// Main-session context budgets use the shared Python configuration contract.
interface ContextInjectionLimits {
  max_file_bytes: number;
  max_artifact_bytes: number;
  max_total_bytes: number;
}
const DEFAULT_CONTEXT_INJECTION_LIMITS: ContextInjectionLimits = {
  max_file_bytes: 32768,
  max_artifact_bytes: 65536,
  max_total_bytes: 131072,
};

function truncateUtf8(buf: Buffer, cap: number): Buffer {
  if (cap <= 0 || buf.length <= cap) return buf;
  let i = cap;
  // Back off over continuation bytes (10xxxxxx) to find the lead byte.
  while (i > 0 && (buf[i - 1]! & 0xc0) === 0x80) i--;
  if (i === 0) return Buffer.alloc(0);
  const lead = buf[i - 1]!;
  if (lead & 0x80) {
    let seqLen = 1;
    if ((lead & 0xe0) === 0xc0) seqLen = 2;
    else if ((lead & 0xf0) === 0xe0) seqLen = 3;
    else if ((lead & 0xf8) === 0xf0) seqLen = 4;
    // Cut before the lead byte when its full sequence didn't fit;
    // otherwise the trailing sequence is complete — keep it whole.
    if (i - 1 + seqLen > cap) return buf.subarray(0, i - 1);
  }
  return buf.subarray(0, cap);
}

function stripInlineComment(value: string): string {
  let inQuote: string | null = null;
  for (let idx = 0; idx < value.length; idx++) {
    const ch = value[idx]!;
    if (inQuote) {
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === "#" && (idx === 0 || /\s/.test(value[idx - 1]!)))
      return value.slice(0, idx);
  }
  return value;
}
function unquoteYaml(s: string): string {
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'"))
    return s.slice(1, -1);
  return s;
}

/** Line-based parser for ONLY the `context_injection:` block of
 * `.trellis/config.yaml`. Not a general YAML parser — mirrors
 * `common.config.get_context_injection_limits()` semantics for this
 * section only (missing keys keep the default; invalid/negative values
 * fall back to the default for that key). */
function readContextInjectionLimits(repoRoot: string): ContextInjectionLimits {
  const limits: ContextInjectionLimits = { ...DEFAULT_CONTEXT_INJECTION_LIMITS };
  const text = readText(join(repoRoot, ".trellis", "config.yaml"));
  if (!text) return limits;

  let inSection = false;
  let sectionIndent = -1;
  for (const rawLine of text.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!inSection) {
      if (/^context_injection\s*:\s*(#.*)?$/.test(trimmed)) {
        inSection = true;
        sectionIndent = rawLine.length - rawLine.trimStart().length;
      }
      continue;
    }
    if (!trimmed || trimmed.startsWith("#")) continue;
    const indent = rawLine.length - rawLine.trimStart().length;
    if (indent <= sectionIndent) break;
    const m = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
    if (!m) continue;
    const key = m[1]!;
    if (!(key in limits)) continue;
    const raw = unquoteYaml(stripInlineComment(m[2]!).trim()).trim();
    if (!/^-?\d+$/.test(raw)) continue; // invalid -> keep default
    const value = parseInt(raw, 10);
    if (value < 0) continue; // negative -> keep default
    (limits as unknown as Record<string, number>)[key] = value;
  }
  return limits;
}

class ContextBudget {
  used = 0;
  constructor(private maxTotalBytes: number) {}
  hasRoom(size: number): boolean {
    if (this.maxTotalBytes <= 0) return true;
    return this.used + size <= this.maxTotalBytes;
  }
  add(size: number): void {
    this.used += size;
  }
}

function truncateNotice(path: string, cap: number): string {
  return `\n[Trellis: truncated at ${cap} bytes — read ${path} for the full content]`;
}
function isBinaryContent(data: Buffer): boolean {
  return data.includes(0) || !isUtf8(data);
}
function binaryNotice(path: string, size: number, reason: string): string {
  return `[Trellis: not inlined (binary file) — ${path} (${size} bytes): ${reason}]`;
}
function indexNotice(path: string, size: number, reason: string): string {
  return `[Trellis: not inlined (total context limit reached) — ${path} (${size} bytes): ${reason}]`;
}
function budgetedBlock(
  budget: ContextBudget,
  header: string,
  plainPath: string,
  content: string,
  reason: string,
  sizeForIndex: number,
): string {
  const block = `=== ${header} ===\n${content}`;
  const blockBytes = Buffer.byteLength(block, "utf-8");
  if (!budget.hasRoom(blockBytes)) {
    const notice = indexNotice(plainPath, sizeForIndex, reason);
    budget.add(Buffer.byteLength(notice, "utf-8"));
    return notice;
  }
  budget.add(blockBytes);
  return block;
}
function readFileBytes(basePath: string, filePath: string): Buffer | null {
  const full = join(basePath, filePath);
  try {
    if (!statSync(full).isFile()) return null;
  } catch {
    return null;
  }
  try {
    return readFileSync(full);
  } catch {
    return null;
  }
}
function materializeFile(
  basePath: string,
  filePath: string,
  reason: string,
  limits: ContextInjectionLimits,
  budget: ContextBudget,
): string | null {
  const data = readFileBytes(basePath, filePath);
  if (data === null) return null;
  const size = data.length;
  if (isBinaryContent(data)) {
    const notice = binaryNotice(filePath, size, reason);
    budget.add(Buffer.byteLength(notice, "utf-8"));
    return notice;
  }
  const cap = limits.max_file_bytes;
  const truncated = truncateUtf8(data, cap);
  let content = truncated.toString("utf-8");
  if (truncated.length < size) content += truncateNotice(filePath, cap);
  return budgetedBlock(budget, filePath, filePath, content, reason, size);
}
function materializeArtifact(
  basePath: string,
  filePath: string,
  headerLabel: string,
  reason: string,
  limits: ContextInjectionLimits,
  budget: ContextBudget,
): string | null {
  const data = readFileBytes(basePath, filePath);
  if (data === null) return null;
  const size = data.length;
  const cap = limits.max_artifact_bytes;
  const truncated = truncateUtf8(data, cap);
  let content = truncated.toString("utf-8");
  if (truncated.length < size) content += truncateNotice(filePath, cap);
  return budgetedBlock(budget, headerLabel, filePath, content, reason, size);
}
interface JsonlEntry {
  file: string;
  type: string;
  reason: string;
}
function readJsonlEntries(basePath: string, jsonlPath: string): JsonlEntry[] {
  const text = readText(join(basePath, jsonlPath));
  if (!text) return [];
  const entries: JsonlEntry[] = [];
  for (const line of text.split(/\r?\n/)) {
    const t = line.trim();
    if (!t) continue;
    try {
      const item = JSON.parse(t) as JsonObject;
      const filePath =
        (typeof item.file === "string" && item.file) ||
        (typeof item.path === "string" && item.path) ||
        "";
      if (!filePath) continue;
      entries.push({
        file: filePath,
        type: typeof item.type === "string" ? item.type : "file",
        reason: (typeof item.reason === "string" && item.reason) || "-",
      });
    } catch {}
  }
  return entries;
}

// ── Trellis Context ────────────────────────────────────────────────────
function findRoot(start: string): string {
  let c = resolve(start);
  while (true) {
    // Only a directory with `.trellis/` is a Trellis project root. A bare
    // `.pi` can be pi's global config (`~/.pi`) or an unrelated project, so
    // accepting it here made root resolution stop too early (e.g. on `~`).
    // Also reject a regular file named `.trellis` — the marker must be a
    // directory.
    const marker = join(c, ".trellis");
    if (existsSync(marker) && statSync(marker).isDirectory()) return c;
    const p = dirname(c);
    if (p === c) return resolve(start);
    c = p;
  }
}
// Resolve the project root from the session working directory when available
// (pi's ExtensionContext.cwd), falling back to the pi host process cwd.
// process.cwd() is the host's launch directory and can differ from the
// session cwd (pi-web / RPC / multi-project hosts), which made .pi/agents
// lookups fail or resolve to the wrong project.
function resolveRoot(ctx?: PiExtensionContext): string {
  return findRoot(ctx?.cwd ?? process.cwd());
}
// Cache key scoping per-session state by both the session key and the
// resolved project root. With dynamic root resolution a session can observe
// different ctx.cwd values over its lifetime (pi-web / RPC / project
// switching); keying caches by the session key alone would leak one
// project's startup/task context into another.
function cacheKey(k: string | null, ctx?: PiExtensionContext): string {
  return `${k ?? "default"}::${resolveRoot(ctx)}`;
}

type NativeIdentity = { platform: string; kind: "session" | "transcript"; value: string };
type SessionContext = { key: string; identity: NativeIdentity | null; error?: string };

function nativeIdentity(platform: string, kind: string, value: string): NativeIdentity {
  if (!platform || !value || Buffer.from(platform).toString("utf8") !== platform || Buffer.from(value).toString("utf8") !== value) throw new Error("Invalid UTF-8 native session identity");
  if (kind === "conversation") kind = "session";
  if (kind !== "session" && kind !== "transcript") throw new Error("Invalid native identity kind");
  return { platform: platform === "zcode" ? "claude" : platform === "factory" ? "droid" : platform, kind, value };
}

function identityKey(identity: NativeIdentity): string {
  return "ctx2_" + createHash("sha256").update(JSON.stringify([identity.platform, identity.kind, identity.value])).digest("hex");
}

function sameIdentity(left: NativeIdentity, right: NativeIdentity): boolean {
  return left.platform === right.platform && left.kind === right.kind && left.value === right.value;
}

function recordedIdentity(record: JsonObject): NativeIdentity | null {
  const proofs: NativeIdentity[] = [];
  if (Object.hasOwn(record, "native_identity")) {
    const value = record.native_identity;
    if (!isObj(value) || Object.keys(value).sort().join(",") !== "kind,platform,value" ||
        typeof value.platform !== "string" || typeof value.value !== "string" || !["session", "transcript"].includes(String(value.kind))) throw new Error("Invalid native_identity record");
    const proof = nativeIdentity(value.platform, String(value.kind), value.value);
    if (proof.platform !== value.platform) throw new Error("Noncanonical native_identity");
    proofs.push(proof);
  }
  if (typeof record.platform === "string" && record.platform) {
    for (const [kind, keys] of [
      ["session", ["session_id", "sessionId", "sessionID"]],
      ["conversation", ["conversation_id", "conversationId", "conversationID"]],
      ["transcript", ["transcript_path", "transcriptPath", "transcript"]],
    ] as const) {
      const key = keys.find((key) => typeof record[key] === "string" && record[key]);
      if (key) { proofs.push(nativeIdentity(record.platform, kind, record[key] as string)); break; }
    }
  }
  if (isObj(record.turn) && record.turn.schema_version === 1 && typeof record.turn.session_id === "string" && record.turn.session_id) proofs.push(nativeIdentity("codex", "session", record.turn.session_id));
  if (proofs.some((proof) => !sameIdentity(proof, proofs[0]))) throw new Error("Conflicting original session identity proofs");
  return proofs[0] ?? null;
}

function legacyKeys(identity: NativeIdentity): string[] {
  const value = identity.value.trim();
  if (!value) return [];
  const safe = value.replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "").slice(0, 160);
  if (identity.kind === "transcript") return [`pi_transcript_${hash(value)}`];
  const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "_");
  return [...new Set([`pi_${safe || hash(value)}`, `pi_${normalized}${normalized === value ? "" : `_${hash(value)}`}`])]
    .filter((key) => /^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(key));
}

function nativeSession(input?: unknown, ctx?: PiExtensionContext): { key: string; identity: NativeIdentity } | null {
  const sessionId =
    callStr(ctx?.sessionManager?.getSessionId, ctx?.sessionManager) ??
    identityString(process.env.PI_SESSION_ID) ??
    identityString(process.env.PI_SESSIONID) ??
    lookupStr(input, ["session_id", "sessionId", "sessionID"]);
  if (sessionId) {
    const identity = nativeIdentity("pi", "session", sessionId);
    return { key: identityKey(identity), identity };
  }
  const transcriptPath =
    callStr(ctx?.sessionManager?.getSessionFile, ctx?.sessionManager) ??
    lookupStr(input, ["transcript_path", "transcriptPath", "transcript"]);
  if (transcriptPath) {
    const identity = nativeIdentity("pi", "transcript", transcriptPath);
    return { key: identityKey(identity), identity };
  }
  return null;
}

/**
 * Return `candidate` when it lands inside `root`, else null.
 *
 * A session pointer is not always something the user typed. `task.py` now
 * refuses to store a ref that leaves the project, but a session file written
 * before that fix can still hold one, and `trellis update` does not rewrite
 * session files — so a poisoned pointer outlives the upgrade that closed the
 * writer. Both sides are resolved so a task directory symlinked outside is
 * refused too, but the original `candidate` is returned on success: callers do
 * `relative(root, dir)`, and handing them a realpath would break that whenever
 * `root` itself sits behind a symlink (`/tmp` does on macOS).
 */
function containInRoot(root: string, candidate: string): string | null {
  try {
    const rel = relative(realpathSync(root), realpathSync(candidate));
    if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) return null;
    return candidate;
  } catch {
    return null;
  }
}

function readTaskDir(root: string, key: string | null, strict = false, identity: NativeIdentity | null = null): string | null {
  if (!key) return null;
  let file = join(root, ".trellis", ".runtime", "sessions", `${key}.json`);
  try {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(key)) throw new Error("Invalid normalized session key");
    for (const path of [dirname(dirname(file)), dirname(file)]) {
      if (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Redirected session path: ${path}`);
    }
    if (!lstatSync(file, { throwIfNoEntry: false }) && identity) {
      const previous = legacyKeys(identity).map((legacy) => join(root, ".trellis", ".runtime", "sessions", `${legacy}.json`))
        .filter((candidate) => lstatSync(candidate, { throwIfNoEntry: false }));
      if (previous.length > 1) throw new Error(`Multiple legacy records: ${previous.join(", ")}; preserve them and explicitly use task.py start <task> --rebind-session`);
      if (previous.length === 1) file = previous[0];
    }
    const info = lstatSync(file, { throwIfNoEntry: false });
    if (!info) return null;
    if (!info.isFile()) throw new Error(`Redirected or nonregular session pointer: ${file}`);
    const ctx = JSON.parse(readWorkflowText(file)) as JsonObject;
    if (!isObj(ctx)) throw new Error(`Invalid session object: ${file}`);
    if (identity || key.startsWith("ctx2_")) {
      const proof = recordedIdentity(ctx);
      if (!proof || (identity && !sameIdentity(proof, identity)) || (file.endsWith(`${key}.json`) && key.startsWith("ctx2_") && identityKey(proof) !== key)) {
        throw new Error(`Unproven session identity: ${file}; preserve it and explicitly use task.py start <task> --rebind-session`);
      }
    }
    if (ctx.current_task != null && typeof ctx.current_task !== "string") throw new Error(`Invalid current_task: ${file}`);
    let ref = str(ctx.current_task);
    if (!ref) return null;
    ref = ref;
    ref = ref.replace(/\\/g, "/").replace(/^\.\//, "");
    if (ref.startsWith("tasks/")) ref = `.trellis/${ref}`;
    const candidate = ref.startsWith(".trellis/")
      ? join(root, ref)
      : isAbsolute(ref)
        ? ref
        : join(root, ".trellis", "tasks", ref);
    const selected = containInRoot(root, candidate);
    if (!selected) throw new Error(`Invalid session task pointer: ${file}`);
    return selected;
  } catch (error) {
    if (strict) throw new Error(`Workflow source unavailable: ${file}: ${String(error)}. No fallback guidance was loaded.`);
    return null;
  }
}

// ── Workflow State Breadcrumb ─────────────────────────────────────────
const WORKFLOW_ID_RE = /^[A-Za-z0-9_-]+$/;

function readWorkflowText(path: string, optional = false): string {
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (error) {
    if (optional && (error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false })) return "";
    throw error;
  }
  if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 workflow source: ${path}`);
  return bytes.toString("utf8");
}

function workflowVariant(root: string, workflowId: string): string {
  if (!WORKFLOW_ID_RE.test(workflowId)) return "";
  const path = join(root, ".trellis", "workflows", `${workflowId}.md`);
  return exists(path) ? path : "";
}

function developerWorkflowId(root: string): string {
  const file = join(root, ".trellis", ".developer");
  const choices = [...readWorkflowText(file, true).matchAll(/^workflow=(.*)$/gm)];
  if (choices.length > 1) throw new Error(`Duplicate workflow selection: ${file}`);
  return choices[0]?.[1]?.trim() ?? "";
}

function configDefaultWorkflowId(root: string): string {
  const file = join(root, ".trellis", "config.yaml");
  const lines = readWorkflowText(file, true).split(/\r?\n/);
  const defaults = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^default_workflow[ \t]*:/.test(line));
  if (defaults.length > 1) throw new Error(`Duplicate default_workflow: ${file}`);
  const entry = defaults[0];
  const raw = entry ? stripInlineComment(entry.line.slice(entry.line.indexOf(":") + 1)).trim() : "";
  const id = unquoteYaml(raw);
  const next = entry ? lines.slice(entry.index + 1).find((line) => line.trim() && !line.trim().startsWith("#")) : undefined;
  if ((id && !WORKFLOW_ID_RE.test(id)) || (entry && !raw && next && /^\s/.test(next))) throw new Error(`Invalid default_workflow scalar: ${file}`);
  return id;
}

/** Mirrors common/workflow_selection.py without spawning another Python
 * process on every Pi turn. Only unset selections fall through. */
function resolveWorkflowMd(root: string, key: string | null, identity: NativeIdentity | null = null): string {
  const taskDir = readTaskDir(root, key, true, identity);
  let workflowId = "";
  if (taskDir) {
    const file = join(taskDir, "task.json");
    try {
      const task = JSON.parse(readWorkflowText(file)) as JsonObject;
      if (!isObj(task) || ("workflow" in task && typeof task.workflow !== "string")) throw new Error("Invalid task workflow selection");
      workflowId = typeof task.workflow === "string" ? task.workflow : "";
    } catch (error) {
      throw new Error(`Workflow source unavailable: ${file}: ${String(error)}. No fallback guidance was loaded.`);
    }
  }
  if (workflowId) {
    const pinned = workflowVariant(root, workflowId);
    if (pinned) return pinned;
    throw new Error(`Workflow source unavailable for task selection ${JSON.stringify(workflowId)} in ${join(root, ".trellis", "workflows")}; restore the source or explicitly change/clear it with task.py workflow. No fallback guidance was loaded.`);
  }

  for (const getId of [developerWorkflowId, configDefaultWorkflowId]) {
    const id = getId(root);
    if (!id) continue;
    const selected = workflowVariant(root, id);
    if (selected) return selected;
    throw new Error(`Workflow source unavailable for configured default ${JSON.stringify(id)} in ${join(root, ".trellis", "workflows")}; restore the source or explicitly change the default. No fallback guidance was loaded.`);
  }
  return join(root, ".trellis", "workflow.md");
}

const WF_RE =
  /\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n([\s\S]*?)\n\s*\[\/workflow-state:\1\]/g;
function workflowBreadcrumb(root: string, key: string | null, identity: NativeIdentity | null = null): string {
  let source: string;
  let wf: string;
  try {
    source = resolveWorkflowMd(root, key, identity);
    wf = readWorkflowText(source);
  } catch (error) {
    return `<workflow-state>\nWorkflow source unavailable: ${String(error)}\nInspect task.py phase show <task>; accepted task contracts remain authoritative. No fallback guidance was loaded.\n</workflow-state>`;
  }
  if (!wf || /planning-inline|in_progress-inline|<codex-mode>|已配置时可使用宿主原生 agent 路径/.test(wf)) {
    return `<workflow-state>\nWorkflow source unavailable: ${source}; restore the source and verify task.py phase show <task>. No fallback guidance was loaded.\n</workflow-state>`;
  }
  const templates: Record<string, string> = {};
  for (const m of wf.matchAll(WF_RE)) {
    const s = m[1] ?? "",
      b = (m[2] ?? "").trim();
    if (s && b) templates[s] = b;
  }
  const dir = readTaskDir(root, key, true, identity);
  let header = "Status: no_task",
    lookup = "no_task";
  if (dir) {
    try {
      const d = JSON.parse(readText(join(dir, "task.json"))) as JsonObject;
      const status = str(d.status) ?? "";
      const id = str(d.id) ?? dir.split(/[\\/]/).pop() ?? "";
      if (status) {
        header = `Task: ${id} (${status})`;
        lookup = status;
      }
      const meta = d.meta as JsonObject | undefined;
      if (!["completed", "cancelled"].includes(status) && isObj(meta) && "task_workflow" in meta) {
        const state = meta.task_workflow;
        const phase = isObj(state) && str(state.current_phase_id);
        const phases = isObj(state) && isObj(state.phases) ? state.phases : null;
        const record = phase && phases?.[phase];
        if (phase && isObj(record) && str(record.status)) {
          lookup = phase;
          header += `; phase=${phase}; state=${str(record.status) ?? "unknown"}`;
        } else if (isObj(state) && state.current_phase_id === null && isObj(phases?.delivery_review_and_closeout)
                   && phases.delivery_review_and_closeout.status === "accepted"
                   && ["delivery_ready", "no_go", "cancelled"].includes(str(state.closeout_disposition) ?? "")) {
          lookup = "closeout_pending";
        } else {
          lookup = "task_error";
        }
      }
    } catch {
      lookup = "task_error";
    }
  }
  const body = templates[lookup] ?? "Refer to workflow.md for current step.";
  return `<workflow-state>\n${header}\nGuidance source: ${source}\nGuidance revision (sha256): ${createHash("sha256").update(wf).digest("hex")}\nGuidance may update; accepted task contracts and authorization remain authoritative. Material changes require task.py phase return to the earliest affected phase; wording-only updates do not.\n${body}\n</workflow-state>`;
}

// ── Session Overview ───────────────────────────────────────────────────
function runContextScript(root: string, key: string | null, args: string[], identity: NativeIdentity | null = null): string {
  const script = join(root, ".trellis", "scripts", "get_context.py");
  if (!exists(script)) return "";
  try {
    const py = process.platform === "win32" ? "python" : "python3";
    const result = spawnSync(py, [script, ...args], {
      cwd: root,
      env: key ? { ...process.env, TRELLIS_CONTEXT_ID: key, TRELLIS_NATIVE_IDENTITY: identity ? JSON.stringify(identity) : "" } : process.env,
      encoding: "utf-8",
      timeout: SESSION_OVERVIEW_TIMEOUT_MS,
      windowsHide: true,
    });
    if (result.status !== 0) return "";
    const stdout = (result.stdout ?? "").trim();
    return stdout;
  } catch {
    return "";
  }
}

function sessionOverview(root: string, key: string | null, identity: NativeIdentity | null = null): string {
  const stdout = runContextScript(root, key, [], identity);
  return stdout ? `<session-overview>\n${stdout}\n</session-overview>` : "";
}

function workflowOverview(root: string, key: string | null, identity: NativeIdentity | null = null): string {
  const stdout = runContextScript(root, key, [
    "--mode",
    "phase",
    "--platform",
    "pi",
  ], identity);
  return stdout
    ? `<trellis-workflow>\n${stdout}\n</trellis-workflow>`
    : "<trellis-workflow>\nPhase guidance unavailable; inspect the selected workflow source and task.py phase show <task>. Do not substitute guidance for the accepted task contract.\n</trellis-workflow>";
}

function buildStartupContext(
  root: string,
  key: string | null,
  overview: string,
  identity: NativeIdentity | null = null,
): string {
  const workflow = workflowOverview(root, key, identity);
  return [
    "<session-context>\nTrellis compact SessionStart context. Use it to orient the session; load details on demand.\n</session-context>",
    FIRST_REPLY_NOTICE,
    overview,
    workflow,
    "<ready>\nUse the current workflow state to decide whether to create, continue, or skip a Trellis task.\n</ready>",
  ]
    .filter(Boolean)
    .join("\n\n");
}

function buildContext(root: string, key: string | null, identity: NativeIdentity | null = null): string {
  let dir: string | null;
  try {
    dir = readTaskDir(root, key, true, identity);
  } catch (error) {
    return `Task context unavailable: ${String(error)}. Preserve the session; no task was claimed.`;
  }
  if (!dir)
    return "No active Trellis task found. Read .trellis/ before proceeding.";
  const relTaskDir = relative(root, dir).replace(/\\/g, "/");
  const limits = readContextInjectionLimits(root);
  const budget = new ContextBudget(limits.max_total_bytes);

  const specBlocks: string[] = [];
  for (const jsonlName of ["implement.jsonl", "check.jsonl"]) {
    for (const entry of readJsonlEntries(dir, jsonlName)) {
      if (entry.type === "directory") continue;
      const block = materializeFile(root, entry.file, entry.reason, limits, budget);
      if (block) specBlocks.push(block);
    }
  }
  const spec = specBlocks.join("\n\n");

  // 2-4. Task artifacts, in order: prd.md -> design.md -> implement.md.
  const prd = materializeArtifact(
    root,
    `${relTaskDir}/prd.md`,
    `${relTaskDir}/prd.md (Requirements)`,
    "Requirements document",
    limits,
    budget,
  );
  const design = materializeArtifact(
    root,
    `${relTaskDir}/design.md`,
    `${relTaskDir}/design.md (Technical Design)`,
    "Technical design document",
    limits,
    budget,
  );
  const impl = materializeArtifact(
    root,
    `${relTaskDir}/implement.md`,
    `${relTaskDir}/implement.md (Execution Plan)`,
    "Execution plan document",
    limits,
    budget,
  );

  // prd/design/impl already carry their own "=== path (label) ===" header
  // (from materializeArtifact) — no extra "### x.md" wrapper needed, that
  // would just double the header.
  return [
    `## Trellis Task Context`,
    `Task directory: ${dir}`,
    "",
    prd ?? `(missing) ${relTaskDir}/prd.md`,
    design ? "\n" + design : "",
    impl ? "\n" + impl : "",
    spec ? "\n### Curated Spec / Research Context\n" + spec : "",
  ].join("\n");
}

// ── Extension ──────────────────────────────────────────────────────────
export default function trellisExtension(pi: {
  on?: (
    event: string,
    handler: (event: unknown, ctx?: PiExtensionContext) => unknown,
  ) => void;
}): void {
  // Process-level fallback; call sites with a session context re-resolve via
  // resolveRoot(ctx) so the active project (session cwd) is used instead.
  const root = resolveRoot();
  const procKey = `pi_process_${hash([root, process.pid, Date.now(), randomBytes(8).toString("hex")].join(":"))}`;
  let current: SessionContext | null = null;

  const getSession = (input?: unknown, ctx?: PiExtensionContext): SessionContext => {
    try {
      current = nativeSession(input, ctx) ?? current ?? { key: procKey, identity: null };
      return current;
    } catch (error) {
      return { key: procKey, identity: null, error: String(error) };
    }
  };

  // Per-turn cache to avoid double-spawning python
  let turnCache: {
    key: string;
    ts: number;
    wf: string;
    ov: string;
  } | null = null;
  const getTurnCtx = (session: SessionContext, ctx?: PiExtensionContext) => {
    const { key: k, identity } = session;
    const now = Date.now();
    const ck = JSON.stringify([cacheKey(k, ctx), identity, session.error]);
    if (turnCache && turnCache.key === ck && now - turnCache.ts < 1500)
      return turnCache;
    const r = resolveRoot(ctx);
    turnCache = {
      key: ck,
      ts: now,
      wf: session.error ? `Session identity error: ${session.error}. No session was claimed.` : workflowBreadcrumb(r, k, identity),
      ov: session.error ? "" : sessionOverview(r, k, identity),
    };
    return turnCache;
  };
  // Provider prefix caches invalidate from byte 0 whenever the system prompt
  // changes, so everything injected into systemPrompt is memoized per context
  // key and stays byte-identical for the life of the process. Volatile state
  // travels through persisted custom messages instead (append-only history).
  const startupCtxCache = new Map<string, string>();
  const getStartupCtx = (
    session: SessionContext,
    turn: { ov: string },
    ctx?: PiExtensionContext,
  ): string => {
    const { key: k, identity } = session;
    if (session.error) return `Session identity error: ${session.error}. No session was claimed.`;
    const key = cacheKey(k, ctx);
    let startup = startupCtxCache.get(key);
    if (startup === undefined) {
      startup = buildStartupContext(resolveRoot(ctx), k, turn.ov, identity);
      startupCtxCache.set(key, startup);
    }
    return startup;
  };
  const taskCtxSnapshot = new Map<string, string>();
  const lastSentTaskCtx = new Map<string, string>();
  const lastSentRuntimeCtx = new Map<string, string>();
  // Session-level "most recently persisted" project root. The root-scoped
  // lastSent* maps suppress re-emission for an unchanged root, but when a
  // session switches projects (A -> B -> A) the latest persisted update
  // would otherwise stay B's — and its <trellis-task-context-update>
  // explicitly supersedes the system-prompt context. Re-assert the current
  // root's task/runtime context on every root transition so the agent never
  // keeps following the previous project's instructions.
  const lastPersistedRoot = new Map<string, string>();

  // Events
  pi.on?.("session_start", (event, ctx) => {
    const session = getSession(event, ctx);
    if (session.error) ctx?.ui?.notify?.(session.error, "error");
    ctx?.ui?.notify?.(
      "Trellis project context is available. Use /trellis-start to bootstrap or /trellis-continue to resume.",
      "info",
    );
  });
  pi.on?.("tool_call", (event, ctx) => {
    const ev = event as { toolName?: string; input?: JsonObject };
    if (ev.toolName === "bash" && isObj(ev.input) && typeof ev.input.command === "string"
        && cmdHasTrellisCtx(ev.input.command) && process.env.TRELLIS_NATIVE_IDENTITY) {
      ev.input.command = `export TRELLIS_NATIVE_IDENTITY=''; ${ev.input.command}`;
      return;
    }
    if (
      ev.toolName === "bash" &&
      isObj(ev.input) &&
      typeof ev.input.command === "string" &&
      !cmdHasTrellisCtx(ev.input.command)
    ) {
      const session = getSession(event, ctx);
      if (session.error) throw new Error(session.error);
      ev.input.command = `export TRELLIS_CONTEXT_ID=${shellQuote(session.key)}; export TRELLIS_NATIVE_IDENTITY=${shellQuote(session.identity ? JSON.stringify(session.identity) : "")}; ${ev.input.command}`;
    }
  });
  pi.on?.("before_agent_start", (event, ctx) => {
    const session = getSession(event, ctx);
    const k = session.key;
    const key = cacheKey(k, ctx);
    const cur = (event as { systemPrompt?: string }).systemPrompt ?? "";
    const root = resolveRoot(ctx);
    const turn = getTurnCtx(session, ctx);
    const startup = getStartupCtx(session, turn, ctx);
    // Task context is snapshotted into systemPrompt once; later on-disk
    // changes are delivered as persisted messages so the prefix stays stable.
    const freshTaskCtx = session.error ? `Task context unavailable: ${session.error}. No task was claimed.` : buildContext(root, k, session.identity);
    let taskCtx = taskCtxSnapshot.get(key);
    if (taskCtx === undefined) {
      taskCtx = freshTaskCtx;
      taskCtxSnapshot.set(key, taskCtx);
      lastSentTaskCtx.set(key, freshTaskCtx);
    }
    const updates: string[] = [];
    const runtimeContext = [turn.wf, turn.ov].filter(Boolean).join("\n\n");
    // Re-assert the current root's context on project switches: when the
    // session returns to an unchanged root, the root-scoped lastSent* maps
    // alone would leave the previous project's persisted update as the most
    // recent one in history.
    const prevRoot = lastPersistedRoot.get(k ?? "default");
    const switchedRoot = prevRoot !== undefined && prevRoot !== root;
    if (
      runtimeContext &&
      (runtimeContext !== lastSentRuntimeCtx.get(key) || switchedRoot)
    ) {
      lastSentRuntimeCtx.set(key, runtimeContext);
      updates.push(runtimeContext);
    }
    if (
      freshTaskCtx !== lastSentTaskCtx.get(key) ||
      switchedRoot
    ) {
      lastSentTaskCtx.set(key, freshTaskCtx);
      updates.push(
        "<trellis-task-context-update>\nTask context changed on disk. This supersedes the Trellis Task Context in the system prompt.\n\n" +
          freshTaskCtx +
          "\n</trellis-task-context-update>",
      );
    }
    if (updates.length > 0) lastPersistedRoot.set(k ?? "default", root);
    const content = updates.join("\n\n");
    return {
      message: content
        ? {
            customType: "trellis-runtime-context",
            content,
            display: false,
          }
        : undefined,
      systemPrompt: [cur, startup, taskCtx].filter(Boolean).join("\n\n"),
    };
  });
  pi.on?.("context", (event, ctx) => {
    getSession(event, ctx);
  });
}
