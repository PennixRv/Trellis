import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";
import { closeSync, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync, realpathSync, statSync, readSync } from "node:fs";
import { join, dirname, basename, isAbsolute, relative, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";

// ---------------------------------------------------------------------------
// Project root detection
// ---------------------------------------------------------------------------

function findProjectRoot(startDir: string): string | null {
   let current = startDir;
   while (true) {
      if (existsSync(join(current, ".trellis"))) return current;
      const parent = dirname(current);
      if (parent === current) break;
      current = parent;
   }
   return null;
}

// ---------------------------------------------------------------------------
// Session identity helpers (same wire format as Python session_identity.py)
// ---------------------------------------------------------------------------

type NativeIdentity = { platform: string; kind: "session" | "transcript"; value: string };
type SessionContext = { key: string | null; identity: NativeIdentity | null; error?: string };
type SessionManagerContext = { sessionManager?: { getSessionId?: () => string | undefined; getSessionFile?: () => string | undefined } };

function sanitizeKey(raw: string): string {
   const safe = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "");
   return safe ? safe.slice(0, 160) : "";
}

function hashValue(raw: string): string {
   return createHash("sha256").update(raw).digest("hex").slice(0, 24);
}

function nativeIdentity(platform: string, kind: string, value: string): NativeIdentity {
   if (!platform || !value || Buffer.from(platform).toString("utf8") !== platform || Buffer.from(value).toString("utf8") !== value) {
      throw new Error("Invalid UTF-8 native session identity");
   }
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

function checkedIdentity(value: unknown): NativeIdentity {
   if (!value || typeof value !== "object" || Array.isArray(value) || Object.keys(value).sort().join(",") !== "kind,platform,value") {
      throw new Error("Invalid native_identity record");
   }
   const fields = value as Record<string, unknown>;
   if (typeof fields.platform !== "string" || typeof fields.value !== "string" || !["session", "transcript"].includes(String(fields.kind))) {
      throw new Error("Invalid native_identity fields");
   }
   const result = nativeIdentity(fields.platform, String(fields.kind), fields.value);
   if (result.platform !== fields.platform) throw new Error("Noncanonical native_identity");
   return result;
}

function legacyKey(identity: NativeIdentity): string | null {
   const value = identity.value.trim();
   if (!value) return null;
   const safePlatform = sanitizeKey(identity.platform) || "session";
   const platform = safePlatform === "zcode" ? "claude" : safePlatform === "factory" ? "droid" : safePlatform;
   return identity.kind === "transcript" ? `${platform}_transcript_${hashValue(value)}` : `${platform}_${sanitizeKey(value) || hashValue(value)}`;
}

function legacyKeys(identity: NativeIdentity): string[] {
   const key = legacyKey(identity);
   const keys = key ? [key] : [];
   const value = identity.value.trim();
   if (identity.platform === "pi" && identity.kind === "session" && value) {
      const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "_");
      const previous = `pi_${normalized}${normalized === value ? "" : `_${hashValue(value)}`}`;
      if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(previous) && !keys.includes(previous)) keys.push(previous);
   }
   if (identity.platform === "omp") {
      const previous = identity.kind === "transcript" ? `omp_transcript_${hashValue(identity.value)}` : `omp_${sanitizeKey(identity.value) || hashValue(identity.value)}`;
      if (!keys.includes(previous)) keys.push(previous);
   }
   return keys;
}

function recordedIdentity(record: Record<string, unknown>): NativeIdentity | null {
   const proofs: NativeIdentity[] = [];
   if (Object.hasOwn(record, "native_identity")) proofs.push(checkedIdentity(record.native_identity));
   if (typeof record.platform === "string" && record.platform) {
      for (const [kind, keys] of [
         ["session", ["session_id", "sessionId", "sessionID"]],
         ["conversation", ["conversation_id", "conversationId", "conversationID"]],
         ["transcript", ["transcript_path", "transcriptPath", "transcript"]],
      ] as const) {
         const key = keys.find((key) => typeof record[key] === "string" && record[key]);
         if (key) {
            proofs.push(nativeIdentity(record.platform, kind, record[key] as string));
            break;
         }
      }
   }
   const turn = record.turn as Record<string, unknown> | undefined;
   if (turn?.schema_version === 1 && typeof turn.session_id === "string" && turn.session_id) proofs.push(nativeIdentity("codex", "session", turn.session_id));
   if (proofs.some((proof) => !sameIdentity(proof, proofs[0]))) throw new Error("Conflicting original session identity proofs");
   return proofs[0] ?? null;
}

function deriveSessionContext(ctx?: SessionManagerContext): SessionContext {
   try {
      const sessionId = ctx?.sessionManager?.getSessionId?.();
      const sessionFile = sessionId ? undefined : ctx?.sessionManager?.getSessionFile?.();
      const value = sessionId || sessionFile;
      if (value) {
         const identity = nativeIdentity("omp", sessionId ? "session" : "transcript", value);
         return { key: identityKey(identity), identity };
      }
      const key = process.env.TRELLIS_CONTEXT_ID;
      if (!key) return { key: null, identity: null };
      if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(key)) throw new Error("Invalid normalized session key");
      const forwarded = process.env.TRELLIS_NATIVE_IDENTITY;
      const identity = forwarded ? checkedIdentity(JSON.parse(forwarded)) : null;
      if (identity && key !== identityKey(identity) && !legacyKeys(identity).includes(key)) throw new Error("Forwarded identity and normalized key disagree");
      return { key, identity };
   } catch (error) {
      return { key: null, identity: null, error: String(error) };
   }
}

function readSessionRecord(file: string, key: string): Record<string, unknown> | null {
   let bytes: Buffer;
   try {
      for (const path of [dirname(dirname(file)), dirname(file), file]) {
         const info = lstatSync(path, { throwIfNoEntry: false });
         if (info?.isSymbolicLink() || (path === file && info && !info.isFile())) throw new Error(`Redirected or nonregular session path: ${path}`);
      }
      bytes = readFileSync(file);
   } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && !lstatSync(file, { throwIfNoEntry: false })) return null;
      throw error;
   }
   if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 session pointer: ${file}`);
   const record = JSON.parse(bytes.toString("utf8")) as Record<string, unknown>;
   if (!record || typeof record !== "object" || Array.isArray(record)) throw new Error(`Invalid session pointer: ${file}`);
   if (record.current_task != null && typeof record.current_task !== "string") throw new Error(`Invalid current_task: ${file}`);
   if (key.startsWith("ctx2_")) {
      const proof = recordedIdentity(record);
      if (!proof || identityKey(proof) !== key) throw new Error(`Original session identity conflicts with address: ${file}`);
   }
   return record;
}

function isInsideRoot(root: string, candidate: string): boolean {
   const rel = relative(root, candidate);
   return rel === "" || (rel !== ".." && !rel.startsWith("../") && !rel.startsWith("..\\") && !isAbsolute(rel));
}

// ---------------------------------------------------------------------------
// Trusted context roots (mirrors packages/cli/src/commands/teamwork/context-trust.ts;
// standalone copy since templates don't import from the CLI package).
// ---------------------------------------------------------------------------

const AUTO_TRUST_ENTRIES = ["tasks", "workspace"];

function stripTrustValue(s: string): string {
   return s.trim().replace(/\s*#.*$/, "").trim().replace(/^['"]|['"]$/g, "");
}

function parseTeamworkTrustSection(content: string): { trustedDirs: string[]; autoTrustSymlinks?: boolean } {
   const lines = content.split("\n");
   const trustedDirs: string[] = [];
   let autoTrustSymlinks: boolean | undefined;
   let inChannel = false;
   let inList = false;

   for (const raw of lines) {
      const line = raw.replace(/\r$/, "");
      const trimmed = line.trimEnd();
      if (trimmed.trim().startsWith("#")) continue;

      if (/^teamwork:\s*$/.test(trimmed)) {
         inChannel = true;
         inList = false;
         continue;
      }
      if (!inChannel) continue;

      if (trimmed.trim() !== "" && /^\S/.test(line)) {
         inChannel = false;
         inList = false;
         continue;
      }
      if (trimmed.trim() === "") continue;

      if (inList) {
         const item = trimmed.match(/^ {4}-\s*(.+)$/);
         if (item) {
            const val = stripTrustValue(item[1]!);
            if (val) trustedDirs.push(val);
            continue;
         }
         inList = false;
      }

      if (/^ {2}trusted_context_dirs:\s*$/.test(trimmed)) {
         inList = true;
         continue;
      }

      const boolMatch = trimmed.match(/^ {2}auto_trust_trellis_symlinks:\s*(.+)$/);
      if (boolMatch) {
         const val = stripTrustValue(boolMatch[1]!).toLowerCase();
         if (val === "false") autoTrustSymlinks = false;
         else if (val === "true") autoTrustSymlinks = true;
         else process.stderr.write(`[teamwork] teamwork.auto_trust_trellis_symlinks: invalid value '${val}', ignoring\n`);
         continue;
      }
   }

   return { trustedDirs, autoTrustSymlinks };
}

function resolveTrustedRoots(projectRoot: string): string[] {
   const configPath = join(projectRoot, ".trellis", "config.yaml");
   let config: { trustedDirs: string[]; autoTrustSymlinks?: boolean } = { trustedDirs: [] };
   if (existsSync(configPath)) {
      try {
         config = parseTeamworkTrustSection(readFileSync(configPath, "utf-8"));
      } catch {
         // ignore
      }
   }

   const roots: string[] = [];
   for (const entry of config.trustedDirs) {
      try {
         roots.push(realpathSync(resolve(projectRoot, entry)));
      } catch {
         // entry not found or invalid — skip
      }
   }

   if (config.autoTrustSymlinks !== false) {
      for (const entryName of AUTO_TRUST_ENTRIES) {
         const entryPath = join(projectRoot, ".trellis", entryName);
         try {
            if (lstatSync(entryPath).isSymbolicLink()) {
               roots.push(realpathSync(entryPath));
            }
         } catch {
            // missing / broken symlink — nothing to trust
         }
      }
   }

   return [...new Set(roots)];
}

function resolveProjectFile(
   projectRoot: string,
   file: string,
   trustedRoots: string[],
): string | null {
   try {
      const rootReal = realpathSync(projectRoot);
      const targetReal = realpathSync(resolve(projectRoot, file));
      if (isInsideRoot(rootReal, targetReal)) return targetReal;
      if (trustedRoots.some((root) => isInsideRoot(root, targetReal))) return targetReal;
      return null;
   } catch {
      return null;
   }
}

function displayProjectPath(projectRoot: string, filePath: string, taskDir?: string): string {
   const direct = relative(projectRoot, filePath).split("\\").join("/");
   if (direct && !direct.startsWith("../") && !isAbsolute(direct)) return direct;
   if (taskDir) {
      const taskRelative = relative(projectRoot, taskDir).split("\\").join("/");
      const taskLabel = taskRelative && !taskRelative.startsWith("../") && !isAbsolute(taskRelative)
         ? taskRelative
         : taskDir.split("\\").join("/");
      const withinTask = relative(taskDir, filePath).split("\\").join("/");
      if (withinTask && !withinTask.startsWith("../") && !isAbsolute(withinTask)) {
         return `${taskLabel}/${withinTask}`;
      }
   }
   try {
      return relative(realpathSync(projectRoot), realpathSync(filePath)).split("\\").join("/");
   } catch {
      return relative(projectRoot, filePath).split("\\").join("/");
   }
}

// ---------------------------------------------------------------------------
// Active task resolution
// ---------------------------------------------------------------------------

function resolveActiveTaskStatus(
   projectRoot: string,
   session: SessionContext,
): { status: string; phaseStatus: string | null; lifecycle?: string; taskDir: string | null; taskTitle: string | null; error?: string } {
   const sessionsDir = join(projectRoot, ".trellis", ".runtime", "sessions");
   let sessionData: Record<string, unknown> | null;
   try {
      if (session.error) throw new Error(session.error);
      if (session.key) {
         sessionData = readSessionRecord(join(sessionsDir, `${session.key}.json`), session.key);
         if (!sessionData && session.identity) {
            const candidates = legacyKeys(session.identity).map((legacy) => ({ legacy, record: readSessionRecord(join(sessionsDir, `${legacy}.json`), legacy) })).filter(({ record }) => record !== null);
            if (candidates.length > 1) throw new Error(`Multiple legacy session records: ${candidates.map(({ legacy }) => legacy).join(", ")}. Preserve them; explicitly use task.py start <task> --rebind-session`);
            if (candidates.length === 1) {
               const { legacy, record } = candidates[0];
               sessionData = record;
               const proof = sessionData && recordedIdentity(sessionData);
               if (!proof || !sameIdentity(proof, session.identity)) throw new Error(`Unproven legacy session: ${join(sessionsDir, `${legacy}.json`)}. Preserve it; explicitly use task.py start <task> --rebind-session`);
            }
         }
         if (sessionData && session.identity) {
            const proof = recordedIdentity(sessionData);
            if (!proof || !sameIdentity(proof, session.identity)) throw new Error(`Original session identity conflicts: ${session.key}`);
         }
      } else {
         let files: string[];
         try { files = readdirSync(sessionsDir).filter((f) => f.endsWith(".json")); }
         catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") files = []; else throw error; }
         sessionData = files.length === 1 ? readSessionRecord(join(sessionsDir, files[0]), files[0].slice(0, -5)) : null;
      }
   } catch (error) {
      return { status: "task_error", phaseStatus: null, taskDir: null, taskTitle: null, error: String(error) };
   }
   if (!sessionData) return { status: "no_task", phaseStatus: null, taskDir: null, taskTitle: null };

   const currentTask = sessionData.current_task;
   if (typeof currentTask !== "string" || !currentTask)
      return { status: "no_task", phaseStatus: null, taskDir: null, taskTitle: null };

   // Same jail the jsonl-referenced files already go through below. `task.py`
   // now refuses to store a ref that leaves the project, but a session file
   // written before that fix can still hold one, and `trellis update` does not
   // rewrite session files — so a poisoned pointer outlives the upgrade that
   // closed the writer.
   const taskDir = resolveProjectFile(projectRoot, currentTask, resolveTrustedRoots(projectRoot));
   if (!taskDir) return { status: "task_error", phaseStatus: null, taskDir: null, taskTitle: null };
   const taskJsonPath = join(taskDir, "task.json");
   if (!existsSync(taskJsonPath)) return { status: "task_error", phaseStatus: null, taskDir, taskTitle: null };

   let taskData: Record<string, unknown>;
   try {
      taskData = JSON.parse(readFileSync(taskJsonPath, "utf-8"));
      if (!taskData || typeof taskData !== "object" || Array.isArray(taskData)) throw new Error("Invalid task record");
   } catch {
      return { status: "task_error", phaseStatus: null, taskDir, taskTitle: null };
   }

   const taskMeta = taskData.meta;
   const phaseWorkflow = taskMeta && typeof taskMeta === "object" && !Array.isArray(taskMeta)
      ? (taskMeta as Record<string, unknown>).task_workflow as Record<string, unknown> | undefined
      : undefined;
   const lifecycle = typeof taskData.status === "string" ? taskData.status : "planning";
   const phaseId = phaseWorkflow?.current_phase_id;
   const phaseMap = phaseWorkflow?.phases;
   const phase = typeof phaseId === "string" && phaseMap && typeof phaseMap === "object" && !Array.isArray(phaseMap)
      ? (phaseMap as Record<string, Record<string, unknown>>)[phaseId]
      : null;
   const closeout = phaseMap && typeof phaseMap === "object"
      ? (phaseMap as Record<string, Record<string, unknown>>).delivery_review_and_closeout
      : null;
   const terminal = ["completed", "cancelled"].includes(lifecycle);
   const pending = phaseId === null && closeout?.status === "accepted"
      && ["delivery_ready", "no_go", "cancelled"].includes(String(phaseWorkflow?.closeout_disposition));
   return {
      status: terminal ? lifecycle : pending ? "closeout_pending" : typeof phaseId === "string" && phase ? phaseId : phaseWorkflow ? "task_error" : lifecycle,
      phaseStatus: !terminal && typeof phase?.status === "string" ? phase.status : null,
      lifecycle,
      taskDir,
      taskTitle: typeof taskData.title === "string" ? taskData.title : null,
   };
}

// ---------------------------------------------------------------------------
// Session context — spawns get_context.py default mode (same as Claude hook)
// ---------------------------------------------------------------------------

const SESSION_CONTEXT_TIMEOUT_MS = 5000;

function buildSessionContext(projectRoot: string, session: SessionContext): string {
   if (session.error) return `<session-context>\nSession identity error: ${session.error}. No session was claimed.\n</session-context>`;
   const script = join(projectRoot, ".trellis", "scripts", "get_context.py");
   if (!existsSync(script)) return "";

   try {
      const result = spawnSync("python3", [script], {
         cwd: projectRoot,
         encoding: "utf-8",
         env: session.key
            ? { ...process.env, TRELLIS_CONTEXT_ID: session.key, TRELLIS_NATIVE_IDENTITY: session.identity ? JSON.stringify(session.identity) : "" }
            : process.env,
         timeout: SESSION_CONTEXT_TIMEOUT_MS,
         windowsHide: true,
      });
      if (result.status !== 0 || !result.stdout?.trim()) {
         return "";
      }
      return `<session-context>\n${result.stdout.trim()}\n</session-context>`;
   } catch {
      return "";
   }
}

// ---------------------------------------------------------------------------
// Task context — prd.md, info.md, and jsonl-referenced spec/research files
// ---------------------------------------------------------------------------

function taskContextInputPaths(projectRoot: string, taskDir: string): string[] {
   const trustedRoots = resolveTrustedRoots(projectRoot);
   const paths = new Set<string>([
      join(projectRoot, ".trellis", "config.yaml"),
      join(taskDir, "prd.md"),
      join(taskDir, "info.md"),
   ]);
   for (const jsonlName of ["implement.jsonl", "check.jsonl"]) {
      const jsonlPath = join(taskDir, jsonlName);
      paths.add(jsonlPath);
      if (!existsSync(jsonlPath)) continue;
      const displayPath = displayProjectPath(projectRoot, jsonlPath, taskDir);
      const { lines } = readJsonlLines(jsonlPath, displayPath);
      for (const line of lines) {
         try {
            const row = JSON.parse(line.trim()) as Record<string, unknown>;
            const file = typeof row.file === "string" ? row.file.trim() : "";
            const candidatePath = file ? resolve(projectRoot, file) : "";
            if (candidatePath && isInsideRoot(resolve(projectRoot), candidatePath)) paths.add(candidatePath);
            const targetPath = file ? resolveProjectFile(projectRoot, file, trustedRoots) : null;
            if (targetPath) paths.add(targetPath);
         } catch {
            // Seed rows and malformed lines do not contribute referenced files.
         }
      }
   }
   return [...paths];
}

function taskContextSignature(projectRoot: string, taskDir: string): string {
   return taskContextInputPaths(projectRoot, taskDir).map((filePath) => {
      try {
         const stat = statSync(filePath);
         return `${filePath}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.size}`;
      } catch {
         return `${filePath}:missing`;
      }
   }).join("\n");
}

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
const MAX_JSONL_BYTES = 1024 * 1024;

function stripInlineComment(value: string): string {
   let quote: string | null = null;
   for (let i = 0; i < value.length; i++) {
      const char = value[i];
      if (quote) {
         if (char === quote) quote = null;
         continue;
      }
      if (char === "'" || char === '"') {
         quote = char;
         continue;
      }
      if (char === "#" && (i === 0 || /\s/.test(value[i - 1]!))) {
         return value.slice(0, i);
      }
   }
   return value;
}

function unquoteYaml(value: string): string {
   return value.length >= 2 && value[0] === value[value.length - 1] &&
      (value[0] === "'" || value[0] === '"')
      ? value.slice(1, -1)
      : value;
}

function readContextInjectionLimits(projectRoot: string): ContextInjectionLimits {
   const limits = { ...DEFAULT_CONTEXT_INJECTION_LIMITS };
   let config = "";
   try { config = readFileSync(join(projectRoot, ".trellis", "config.yaml"), "utf-8"); } catch { return limits; }

   let inSection = false;
   let sectionIndent = -1;
   for (const rawLine of config.split(/\r?\n/)) {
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
      const match = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*:\s*(.*)$/);
      if (!match || !(match[1] in limits)) continue;
      const rawValue = unquoteYaml(stripInlineComment(match[2]!).trim()).trim();
      if (!/^\d+$/.test(rawValue)) continue;
      (limits as unknown as Record<string, number>)[match[1]!] = Number.parseInt(rawValue, 10);
   }
   return limits;
}

class ContextBudget {
   hasProjection = false;
   private totalBytesUsed: number;
   private terminalSummaryEmitted = false;
   private stopped = false;
   constructor(private readonly maxTotalBytes: number, initialUsed = 0) {
      this.totalBytesUsed = initialUsed;
   }

   get used(): number {
      return this.totalBytesUsed;
   }

   hasRoom(bytes: number): boolean {
      return !this.stopped && (this.maxTotalBytes <= 0 || this.totalBytesUsed + bytes <= this.maxTotalBytes);
   }

   emit(text: string): string | null {
      const bytes = Buffer.byteLength(text, "utf-8");
      if (!this.hasRoom(bytes)) return null;
      this.totalBytesUsed += bytes;
      return text;
   }

   emitCandidate(primary: string | null, fallback: string | null): string | null {
      if (primary !== null) {
         const direct = this.emit(primary);
         if (direct !== null) {
            this.hasProjection = true;
            return direct;
         }
      }
      if (fallback !== null) {
         const notice = this.emit(fallback);
         if (notice !== null) {
            this.hasProjection = true;
            return notice;
         }
      }
      return this.emitTerminalSummary();
   }

   private emitTerminalSummary(): string | null {
      if (this.terminalSummaryEmitted) return null;
      this.terminalSummaryEmitted = true;
      this.stopped = true;
      const summary = "[Trellis: context limit reached; omitted entries remain authoritative on disk and require_read paths above.]";
      if (this.maxTotalBytes <= 0) {
         this.totalBytesUsed += Buffer.byteLength(summary, "utf-8");
         return summary;
      }
      const remaining = this.maxTotalBytes - this.totalBytesUsed;
      if (remaining <= 0) return null;
      const bounded = truncateUtf8(Buffer.from(summary, "utf-8"), remaining).toString("utf-8");
      this.totalBytesUsed += Buffer.byteLength(bounded, "utf-8");
      return bounded;
   }
}

type Utf8Status = "valid" | "incomplete" | "invalid";

function utf8Status(data: Buffer): Utf8Status {
   for (let index = 0; index < data.length; index++) {
      const lead = data[index]!;
      if (lead <= 0x7f) continue;

      let length: number;
      let secondMin = 0x80;
      let secondMax = 0xbf;
      if (lead >= 0xc2 && lead <= 0xdf) length = 2;
      else if (lead >= 0xe0 && lead <= 0xef) {
         length = 3;
         if (lead === 0xe0) secondMin = 0xa0;
         if (lead === 0xed) secondMax = 0x9f;
      } else if (lead >= 0xf0 && lead <= 0xf4) {
         length = 4;
         if (lead === 0xf0) secondMin = 0x90;
         if (lead === 0xf4) secondMax = 0x8f;
      } else return "invalid";

      if (index + length > data.length) {
         for (let tail = index + 1; tail < data.length; tail++) {
            const min = tail === index + 1 ? secondMin : 0x80;
            const max = tail === index + 1 ? secondMax : 0xbf;
            if (data[tail]! < min || data[tail]! > max) return "invalid";
         }
         return "incomplete";
      }
      const second = data[index + 1]!;
      if (second < secondMin || second > secondMax) return "invalid";
      for (let continuation = index + 2; continuation < index + length; continuation++) {
         const byte = data[continuation]!;
         if (byte < 0x80 || byte > 0xbf) return "invalid";
      }
      index += length - 1;
   }
   return "valid";
}

function truncateUtf8(data: Buffer, cap: number): Buffer {
   if (cap <= 0 || data.length <= cap) return data;
   if (utf8Status(data.subarray(0, cap)) === "valid") return data.subarray(0, cap);
   // A bounded read has already been validated as a complete UTF-8 stream.
   // Only its final, incomplete code point may make the cap prefix invalid.
   for (let end = cap - 1; end >= Math.max(0, cap - 4); end--) {
      const candidate = data.subarray(0, end);
      if (utf8Status(candidate) === "valid") return candidate;
   }
   return Buffer.alloc(0);
}

function isUtf8(data: Buffer): boolean {
   return utf8Status(data) === "valid";
}

function readFilePrefix(filePath: string, maxBytes: number): { data: Buffer; size: number } | null {
   let fd: number | null = null;
   try {
      fd = openSync(filePath, "r");
      if (maxBytes <= 0) {
         const data = readFileSync(fd);
         return { data, size: fstatSync(fd).size };
      }
      // Read a few extra bytes so a UTF-8 sequence crossing the cap can be
      // validated before truncateUtf8 removes its incomplete suffix. The
      // descriptor keeps the read bounded if the path is replaced or grows.
      const data = Buffer.allocUnsafe(maxBytes + 4);
      const bytesRead = readFully(fd, data);
      return { data: data.subarray(0, bytesRead), size: fstatSync(fd).size };
   } catch {
      return null;
   } finally {
      if (fd !== null) closeSync(fd);
   }
}

function readFully(fd: number, buffer: Buffer): number {
   let total = 0;
   while (total < buffer.length) {
      const bytesRead = readSync(fd, buffer, total, buffer.length - total, total);
      if (bytesRead === 0) break;
      total += bytesRead;
   }
   return total;
}

function omittedNotice(file: string, size: number | null, reason: string): string {
   const sizeText = size === null ? "unknown bytes" : `${size} bytes`;
   return `### ${file} [omitted]\n\n[Trellis: omitted (${reason}) — ${file} (${sizeText}); required_read: ${file}]`;
}

interface MaterializedFile {
   block: string | null;
   notice: string;
}

function materialize(
   targetPath: string,
   displayPath: string,
   reason: string,
   maxBytes: number,
   kind: "file" | "artifact",
): MaterializedFile {
   const file = readFilePrefix(targetPath, maxBytes);
   if (!file) {
      return { block: null, notice: omittedNotice(displayPath, null, `${kind} is missing or unreadable`) };
   }
   const { data, size } = file;
   const encodingStatus = utf8Status(data);
   if (data.includes(0) || encodingStatus === "invalid" || (encodingStatus === "incomplete" && size <= data.length)) {
      return { block: null, notice: omittedNotice(displayPath, size, `binary or non-UTF-8 ${kind}: ${reason}`) };
   }
   const truncated = truncateUtf8(data, maxBytes);
   let content = truncated.toString("utf-8");
   let status: "inline" | "truncated" = "inline";
   if (truncated.length < size) {
      status = "truncated";
      content += `\n[Trellis: truncated at ${maxBytes} bytes — read ${displayPath} for the full content]`;
   }
   return {
      block: `### ${displayPath} [${status}]\n\n${content}`,
      notice: omittedNotice(displayPath, size, `total context limit reached: ${reason}`),
   };
}

function readJsonlLines(jsonlPath: string, displayPath: string): { lines: string[]; omitted: string | null } {
   let fd: number | null = null;
   try {
      fd = openSync(jsonlPath, "r");
      const data = Buffer.allocUnsafe(MAX_JSONL_BYTES + 1);
      const bytesRead = readFully(fd, data);
      const size = fstatSync(fd).size;
      if (bytesRead > MAX_JSONL_BYTES || size > MAX_JSONL_BYTES) {
         return {
            lines: [],
            omitted: omittedNotice(displayPath, size, `manifest exceeds ${MAX_JSONL_BYTES} byte parse limit`),
         };
      }
      const content = data.subarray(0, bytesRead);
      if (!isUtf8(content)) {
         return { lines: [], omitted: omittedNotice(displayPath, size, "manifest is not valid UTF-8") };
      }
      return { lines: content.toString("utf-8").split(/\r?\n/), omitted: null };
   } catch {
      return { lines: [], omitted: omittedNotice(displayPath, null, "manifest is missing or unreadable") };
   } finally {
      if (fd !== null) closeSync(fd);
   }
}

function buildTaskContext(projectRoot: string, taskDir: string): string {
   const parts: string[] = [];
   // Resolved once per call (not per referenced file) — avoids re-parsing
   // config.yaml for every jsonl row.
   const trustedRoots = resolveTrustedRoots(projectRoot);
   const limits = readContextInjectionLimits(projectRoot);
   const prefix = "<task-context>\nContext is bounded by .trellis/config.yaml. Files marked [truncated] or [omitted] remain authoritative on disk; use their required_read path before relying on missing detail.\n\n";
   const suffix = "\n</task-context>";
   const wrapperBytes = Buffer.byteLength(prefix + suffix, "utf-8");
   if (limits.max_total_bytes > 0 && limits.max_total_bytes < wrapperBytes) return "";
   const budget = new ContextBudget(limits.max_total_bytes, wrapperBytes);

   const appendCandidate = (primary: string | null, fallback: string | null = null): void => {
      const separator = parts.length > 0 ? "\n\n" : "";
      const output = budget.emitCandidate(
         primary === null ? null : separator + primary,
         fallback === null ? null : separator + fallback,
      );
      if (output !== null) parts.push(output);
   };

   // prd.md and info.md — always included
   const prdPath = join(taskDir, "prd.md");
   const relativePrdPath = displayProjectPath(projectRoot, prdPath, taskDir);
   if (existsSync(prdPath)) {
      const artifact = materialize(prdPath, relativePrdPath, "Requirements document", limits.max_artifact_bytes, "artifact");
      appendCandidate(artifact.block, artifact.notice);
   }
   const infoPath = join(taskDir, "info.md");
   const relativeInfoPath = displayProjectPath(projectRoot, infoPath, taskDir);
   if (existsSync(infoPath)) {
      const artifact = materialize(infoPath, relativeInfoPath, "Task information", limits.max_artifact_bytes, "artifact");
      appendCandidate(artifact.block, artifact.notice);
   }

   // Determine which jsonl files to read based on agent type
   const jsonlNames = ["implement.jsonl", "check.jsonl"];

   // A file may be referenced by both manifests. Use the resolved real path so
   // relative aliases and symlinked paths cannot consume the context budget twice.
   const includedPaths = new Set<string>();

   for (const jsonlName of jsonlNames) {
      const jsonlPath = join(taskDir, jsonlName);
      if (!existsSync(jsonlPath)) continue;

      const relativeJsonlPath = displayProjectPath(projectRoot, jsonlPath, taskDir);
      const manifest = readJsonlLines(jsonlPath, relativeJsonlPath);
      if (manifest.omitted) {
         appendCandidate(`## ${jsonlName}\n\n${manifest.omitted}`);
         continue;
      }

      const fileChunks: string[] = [];
      let sectionHeaderEmitted = false;
      for (const line of manifest.lines) {
         const trimmed = line.trim();
         if (!trimmed) continue;
         try {
            const row = JSON.parse(trimmed) as Record<string, unknown>;
            const file = typeof row.file === "string" ? row.file.trim() : "";
            if (!file) continue;
            const targetPath = resolveProjectFile(projectRoot, file, trustedRoots);
            if (!targetPath) continue;
            if (includedPaths.has(targetPath)) continue;
            includedPaths.add(targetPath);
            const materialized = materialize(targetPath, file, typeof row.reason === "string" ? row.reason : "-", limits.max_file_bytes, "file");
            const sectionPrefix = sectionHeaderEmitted
               ? "\n\n---\n\n"
               : `${parts.length > 0 ? "\n\n" : ""}## ${jsonlName}\n\n`;
            const output = budget.emitCandidate(
               materialized.block === null ? null : `${sectionPrefix}${materialized.block}`,
               `${sectionPrefix}${materialized.notice}`,
            );
            if (output !== null) {
               fileChunks.push(output);
               sectionHeaderEmitted = true;
            }
         } catch {
            // seed rows and malformed lines are non-fatal
         }
      }

      if (fileChunks.length > 0) parts.push(fileChunks.join(""));
   }

   if (parts.length === 0 || !budget.hasProjection) return "";
   const context = `${prefix}${parts.join("")}${suffix}`;
   if (limits.max_total_bytes <= 0 || Buffer.byteLength(context, "utf-8") <= limits.max_total_bytes) return context;
   const suffixBytes = Buffer.byteLength(suffix, "utf-8");
   const bodyLimit = Math.max(0, limits.max_total_bytes - suffixBytes);
   const body = truncateUtf8(Buffer.from(`${prefix}${parts.join("")}`, "utf-8"), bodyLimit).toString("utf-8");
   return `${body}${suffix}`;
}

// ---------------------------------------------------------------------------
// Prompt injection config (escape hatch)
// ---------------------------------------------------------------------------

// Mirrors DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD in inject-workflow-state.py:
// the skip keyword defaults to "no-trellis"; an explicit "" disables the
// escape hatch entirely.
const DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD = "no-trellis";

// PyYAML-compatible resolution of scalars that parse as non-strings: null
// (empty, ~, null variants), bool (YAML 1.1 set), and numbers. Quoted scalars
// never reach this check and stay strings.
function isYamlNonStringScalar(raw: string): boolean {
   if (raw === "" || raw === "~" || /^(?:null|Null|NULL)$/.test(raw)) return true;
   if (/^(?:true|True|TRUE|false|False|FALSE|yes|Yes|YES|no|No|NO|on|On|ON|off|Off|OFF)$/.test(raw)) return true;
   // PyYAML int resolver: binary/octal/decimal/hex; leading-zero decimals are not ints.
   if (/^[-+]?(?:0[bB][01_]+|0[0-7_]+|0[xX][0-9a-fA-F_]+|[1-9][\d_]*|0)$/.test(raw)) return true;
   // PyYAML float resolver: requires a dot and a signed exponent ("1.5e+3",
   // not "1.5e3" — the latter stays a string in PyYAML).
   return /^[-+]?(?:\d[\d_]*\.[\d_]*|\.[\d_]+)(?:[eE][-+]\d+)?$/.test(raw) ||
      /^[-+]?\.(?:inf|Inf|INF)$/.test(raw) ||
      /^\.(?:nan|NaN|NAN)$/.test(raw);
}

function readPromptInjectionSkipKeyword(projectRoot: string): string {
   let config = "";
   try { config = readFileSync(join(projectRoot, ".trellis", "config.yaml"), "utf-8"); } catch { return DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD; }

   let inSection = false;
   let sectionIndent = -1;
   for (const rawLine of config.split(/\r?\n/)) {
      const trimmed = rawLine.trim();
      if (!inSection) {
         if (/^prompt_injection\s*:\s*(#.*)?$/.test(trimmed)) {
            inSection = true;
            sectionIndent = rawLine.length - rawLine.trimStart().length;
         }
         continue;
      }
      if (!trimmed || trimmed.startsWith("#")) continue;
      const indent = rawLine.length - rawLine.trimStart().length;
      if (indent <= sectionIndent) break;
      const match = trimmed.match(/^skip_keyword\s*:\s*(.*)$/);
      if (!match) continue;
      const rawValue = stripInlineComment(match[1]!).trim();
      const unquoted = unquoteYaml(rawValue);
      // Preserve YAML scalar typing, mirroring _resolve_skip_keyword's
      // isinstance(raw, str) check: a bare non-string scalar (bool/null/
      // number, including an empty value) falls back to the default, while
      // quoted scalars — including an explicit "" — stay strings.
      if (unquoted === rawValue && isYamlNonStringScalar(rawValue)) {
         return DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD;
      }
      return unquoted.trim();
   }
   return DEFAULT_PROMPT_INJECTION_SKIP_KEYWORD;
}

// Mirrors prompt_has_skip_keyword() in inject-workflow-state.py: hyphen counts
// as a word char so "no-trellisx" / "xno-trellis" / "foo-no-trellis" don't
// match, but punctuation/whitespace boundaries do. Empty keyword never matches.
function shouldSkipWorkflowState(
   userInput: string,
   skipKeyword: string,
): boolean {
   if (!skipKeyword) return false;
   const escapedKeyword = skipKeyword.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
   const pattern = new RegExp(`(?<![\\w-])${escapedKeyword}(?![\\w-])`, "i");
   return pattern.test(userInput);
}

// ---------------------------------------------------------------------------
// Per-turn cache — prevents redundant workflow-state resolution within a
// single event cascade (input, before_agent_start, and context fire closely)
// ---------------------------------------------------------------------------

const SESSION_OVERVIEW_TEXT =
   "Trellis workflow system active. Use skills and agents as directed by the workflow state.";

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

function resolveWorkflowMd(root: string, taskDir: string | null): string {
   const selectedSource = (id: string): string => {
      if (!/^[A-Za-z0-9_-]+$/.test(id)) throw new Error(`Invalid workflow selection ${JSON.stringify(id)}; explicitly correct task.py workflow or the configured default. No fallback guidance was loaded.`);
      const selected = join(root, ".trellis", "workflows", `${id}.md`);
      if (!existsSync(selected)) throw new Error(`Workflow source unavailable: ${selected}; restore the source or explicitly change/clear task.py workflow or the configured default. No fallback guidance was loaded.`);
      return selected;
   };
   let pinned = "";
   if (taskDir) {
      const file = join(taskDir, "task.json");
      const task = JSON.parse(readWorkflowText(file));
      if (!task || typeof task !== "object" || Array.isArray(task)) throw new Error(`Invalid task object: ${file}`);
      if ("workflow" in task && typeof task.workflow !== "string") throw new Error(`Invalid workflow selection: ${file}`);
      pinned = task.workflow ?? "";
   }
   if (pinned) return selectedSource(pinned);
   let personal = "";
   const developerPath = join(root, ".trellis", ".developer");
   const choices = [...readWorkflowText(developerPath, true).matchAll(/^workflow=(.*)$/gm)];
   if (choices.length > 1) throw new Error(`Duplicate workflow selection: ${developerPath}`);
   personal = choices[0]?.[1]?.trim() ?? "";
   if (personal) return selectedSource(personal);
   const configPath = join(root, ".trellis", "config.yaml");
   const lines = readWorkflowText(configPath, true).split(/\r?\n/);
   const defaults = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^default_workflow[ \t]*:/.test(line));
   if (defaults.length > 1) throw new Error(`Duplicate default_workflow: ${configPath}`);
   const entry = defaults[0];
   const raw = entry ? stripInlineComment(entry.line.slice(entry.line.indexOf(":") + 1)).trim() : "";
   const team = unquoteYaml(raw);
   const next = entry ? lines.slice(entry.index + 1).find((line) => line.trim() && !line.trim().startsWith("#")) : undefined;
   if ((team && !/^[A-Za-z0-9_-]+$/.test(team)) || (entry && !raw && next && /^\s/.test(next))) throw new Error(`Invalid default_workflow scalar: ${configPath}`);
   if (team) return selectedSource(team);
   return join(root, ".trellis", "workflow.md");
}

class TurnContextCache {
   private key: string | null = null;
   private timestamp = 0;
   private workflowMsg = "";
   private skipThisTurn = false;
   private static readonly TTL_MS = 1500;

   // Called once per user turn (input event) with the skip decision for that
   // turn; invalidates the cache so every reader in the cascade
   // (before_agent_start, context) resolves the same turn state.
   beginTurn(skipThisTurn: boolean): void {
      this.skipThisTurn = skipThisTurn;
      this.key = null;
   }

   get(projectRoot: string, session: SessionContext, taskNotice = ""): { workflowMsg: string } {
      const now = Date.now();
      const cacheKey = JSON.stringify([projectRoot, session, taskNotice]);
      if (
         this.key === cacheKey &&
         now - this.timestamp < TurnContextCache.TTL_MS
      ) {
         return { workflowMsg: this.workflowMsg };
      }

      const { status, phaseStatus, lifecycle, taskDir, error } = resolveActiveTaskStatus(projectRoot, session);

      let workflowPath = "";
      let workflowMd = "";
      let sourceNotice = "";
      try {
         if (status === "task_error" && !taskDir) throw new Error(error ?? `Invalid session task pointer in ${join(projectRoot, ".trellis", ".runtime", "sessions")}; inspect task.py current.`);
         workflowPath = resolveWorkflowMd(projectRoot, taskDir);
         workflowMd = readWorkflowText(workflowPath);
         if (/planning-inline|in_progress-inline|<codex-mode>|已配置时可使用宿主原生 agent 路径/.test(workflowMd)) {
            throw new Error(`Retired workflow source rejected: ${workflowPath}`);
         }
         sourceNotice = `Guidance source: ${workflowPath}\nGuidance revision (sha256): ${createHash("sha256").update(workflowMd).digest("hex")}\nGuidance may update; accepted task contracts and authorization remain authoritative. Material changes require task.py phase return to the earliest affected phase; wording-only updates do not.`;
      } catch (error) {
         workflowMd = "";
         sourceNotice = `Workflow source unavailable: ${String(error)}; repair the selected source and inspect task.py phase show <task>. No fallback guidance was loaded.`;
      }

      let workflowBody = "";
      if (workflowMd) {
         const blocks = parseWorkflowStateBlocks(workflowMd);
         const activeBlock = blocks.find((b) => b.status === status);
         if (activeBlock) {
            workflowBody = `[workflow-state:${activeBlock.status}]\n${activeBlock.content}\n[/workflow-state:${activeBlock.status}]`;
         }
      }
      if (!workflowBody) {
         workflowBody = "Workflow prompt unavailable; verify task.py phase show <task>.";
      }

      // When skip keyword is present, skip workflow state injection this turn
      this.workflowMsg = this.skipThisTurn
         ? ""
         : `<workflow-state>\n${lifecycle ? `Lifecycle: ${lifecycle}\n` : ""}${phaseStatus ? `Phase: ${status} (${phaseStatus})\n` : ""}${sourceNotice}\n${taskNotice ? `${taskNotice}\n` : ""}${workflowBody}\n</workflow-state>\n\n<session-overview>\n${SESSION_OVERVIEW_TEXT}\n</session-overview>`;

      this.key = cacheKey;
      this.timestamp = now;
      return { workflowMsg: this.workflowMsg };
   }
}

// ---------------------------------------------------------------------------
// Workflow-state tag parsing
// ---------------------------------------------------------------------------

const WORKFLOW_STATE_RE =
   /\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n([\s\S]*?)\n\s*\[\/workflow-state:\1\]/g;

interface WorkflowStateBlock {
   status: string;
   content: string;
}

function parseWorkflowStateBlocks(markdown: string): WorkflowStateBlock[] {
   const blocks: WorkflowStateBlock[] = [];
   for (const match of markdown.matchAll(WORKFLOW_STATE_RE)) {
      blocks.push({
         status: match[1],
         content: match[2].trim(),
      });
   }
   return blocks;
}

interface TaskContextCache {
   projectRoot: string;
   taskDir: string;
   signature: string;
   content: string;
   notice: string;
}

// ---------------------------------------------------------------------------
// Extension entry point
// ---------------------------------------------------------------------------

export default function(pi: ExtensionAPI): void {
   let projectRoot: string | null = null;
   const turnCache = new TurnContextCache();
   let taskContextCache: TaskContextCache | null = null;

   // Tracks compaction boundaries — context handler skips scanning when no
   // compaction has occurred since last injection.
   let lastCompactionTs = 0;
   let lastInjectionTs = 0;

   const getTaskContext = (taskDir: string, root: string): string => {
      const signature = taskContextSignature(root, taskDir);
      if (taskContextCache?.projectRoot === root && taskContextCache.taskDir === taskDir && taskContextCache.signature === signature) {
         return taskContextCache.content;
      }
      const content = buildTaskContext(root, taskDir);
      const notice = content ? "" : `Task context was not projected (max_total_bytes=${readContextInjectionLimits(root).max_total_bytes}); required_read: ${displayProjectPath(root, taskDir)}/task.json, prd.md, info.md and context JSONL files. Read the authoritative files before continuing, or increase context_injection.max_total_bytes in .trellis/config.yaml. This diagnostic is outside the bounded task-content payload.`;
      taskContextCache = { projectRoot: root, taskDir, signature, content, notice };
      return content;
   };

   const taskNoticeFor = (root: string, session: SessionContext): string => {
      const { taskDir } = resolveActiveTaskStatus(root, session);
      if (!taskDir) return "";
      getTaskContext(taskDir, root);
      return taskContextCache?.notice ?? "";
   };

   pi.on("session_start", async (_event, ctx) => {
      projectRoot = findProjectRoot(ctx.cwd);
      const session = deriveSessionContext(ctx);

      if (!projectRoot) return;


         // Main session: inject session context (global map) + task context
         const sessionContext = buildSessionContext(projectRoot, session);
         if (sessionContext) {
            await pi.sendMessage({
               customType: "trellis-session-context",
               content: sessionContext,
               display: false,
            });
         }

         const { taskDir, error } = resolveActiveTaskStatus(projectRoot, session);
         if (error) ctx.ui.notify(error, "warning");
         if (taskDir) {
            const taskContext = getTaskContext(taskDir, projectRoot);
            if (taskContext) {
               await pi.sendMessage({
                  customType: "trellis-task-context",
                  content: taskContext,
                  display: false,
               });
            } else {
               ctx.ui.notify(taskContextCache?.notice ?? "Task context unavailable; read the active task files.", "warning");
            }
         }

         ctx.ui.notify("Trellis workflow system available", "info");
   });

   pi.on("session_before_compact", async () => {
      lastCompactionTs = Date.now();
   });

   pi.on("before_agent_start", async (_event, ctx) => {
      if (!projectRoot) {
         projectRoot = findProjectRoot(ctx.cwd);
      }
      if (!projectRoot) return;
      const session = deriveSessionContext(ctx);

      // Persistent injection: workflow state for this turn
      const cached = turnCache.get(projectRoot, session, taskNoticeFor(projectRoot, session));
      lastInjectionTs = Date.now();

      // Skip turn: inject nothing (escape hatch)
      if (!cached.workflowMsg) return;

      return {
         message: {
            customType: "trellis-workflow-state",
            content: cached.workflowMsg,
            display: false,
         },
      };
   });

   // context fires before EVERY LLM API call (including tool-use continuations
   // and post-compaction agent.continue() paths). Acts as a safety net when
   // before_agent_start's persisted message was removed by compaction.
   pi.on("context", async (event, ctx) => {
      if (!projectRoot) return;
      const session = deriveSessionContext(ctx);

      const messages = event.messages as { role?: string; customType?: string; content?: string }[];
      const { taskDir } = resolveActiveTaskStatus(projectRoot, session);
      const currentTaskContext = taskDir ? getTaskContext(taskDir, projectRoot) : "";
      const taskContextIndexes = messages
         .map((message, index) => message.customType === "trellis-task-context" ? index : -1)
         .filter((index) => index >= 0);
      const existingTaskContext = taskContextIndexes.length > 0
         ? messages[taskContextIndexes[0]]?.content ?? ""
         : "";
      const taskContextChanged = existingTaskContext !== currentTaskContext || taskContextIndexes.length > 1;
      let projectedMessages = messages;
      if (taskContextChanged) {
         const replacement = currentTaskContext
            ? { role: "custom" as const, customType: "trellis-task-context", content: currentTaskContext, display: false, timestamp: Date.now() }
            : null;
         let replaced = false;
         projectedMessages = messages.flatMap((message) => {
            if (message.customType !== "trellis-task-context") return [message];
            if (replaced || !replacement) return [];
            replaced = true;
            return [replacement];
         });
         if (replacement && !replaced) projectedMessages.push(replacement);
      }

      // Resolve the turn state before the fast path: a skip turn must still
      // run breadcrumb cleanup even when nothing else changed.
      const cached = turnCache.get(projectRoot, session, taskNoticeFor(projectRoot, session));
      const skipping = !cached.workflowMsg;
      const workflowChanged = projectedMessages.some(
         (message) => message.role === "custom" && message.customType === "trellis-workflow-state"
            && message.content !== cached.workflowMsg,
      );

      // Fast path: no task change, no compaction, not skipping — all persisted context is current.
      if (!taskContextChanged && !workflowChanged && !skipping && lastInjectionTs > lastCompactionTs) return;

      if (skipping) {
         // Skip turn (escape hatch): drop any persisted breadcrumb from an
         // earlier turn so the skip actually takes effect.
         const withoutBreadcrumb = projectedMessages.filter(
            (message) => !(message.role === "custom" && message.customType === "trellis-workflow-state"),
         );
         if (withoutBreadcrumb.length === projectedMessages.length && !taskContextChanged) return;
         lastInjectionTs = Date.now();
         return { messages: withoutBreadcrumb };
      }

      // Post-compaction: reverse-scan to confirm absence before injecting
      for (let i = projectedMessages.length - 1; i >= 0; i--) {
         if (projectedMessages[i].role === "custom" && projectedMessages[i].customType === "trellis-workflow-state") {
            lastInjectionTs = Date.now();
            if (projectedMessages[i].content !== cached.workflowMsg) {
               return { messages: projectedMessages.map((message, index) => index === i
                  ? { ...message, content: cached.workflowMsg }
                  : message) };
            }
            return taskContextChanged ? { messages: projectedMessages } : undefined;
         }
      }

      lastInjectionTs = Date.now();
      return {
         messages: [
            ...projectedMessages,
            {
               role: "custom" as const,
               customType: "trellis-workflow-state",
               content: cached.workflowMsg,
               display: false,
               timestamp: Date.now(),
            },
         ],
      };
   });

   // OMP passes Bash event.input through to the tool execution parameters, so
   // inject the session key through the shell-agnostic env field. An explicit
   // per-call value wins over the derived key.
   pi.on("tool_call", (event, ctx) => {
      if (event.toolName !== "bash") return;
      const input = event.input as { command?: string; env?: Record<string, string> };
      const command = input.command?.trimStart() ?? "";
      if ((input.env && Object.hasOwn(input.env, "TRELLIS_CONTEXT_ID")) ||
          /^(?:export\s+|env\s+(?:(?:-\S+|[A-Za-z_][A-Za-z0-9_]*=\S*)\s+)*)?TRELLIS_CONTEXT_ID\s*=/.test(command) ||
          /^\$env:TRELLIS_CONTEXT_ID\s*=/i.test(command)) {
         input.env = { TRELLIS_NATIVE_IDENTITY: "", ...input.env };
         return;
      }
      const session = deriveSessionContext(ctx);
      if (session.error) throw new Error(session.error);
      if (!session.key) return;
      input.env = {
         TRELLIS_CONTEXT_ID: session.key,
         TRELLIS_NATIVE_IDENTITY: session.identity ? JSON.stringify(session.identity) : "",
         ...input.env,
      };
   });

   pi.on("input", async (event, ctx) => {
      if (!projectRoot) {
         projectRoot = findProjectRoot(ctx.cwd);
      }
      // Resolve projectRoot on first input if session_start missed it
      if (!projectRoot) return;
      const session = deriveSessionContext(ctx);

      // Check if this turn should skip workflow state injection
      const skipKeyword = readPromptInjectionSkipKeyword(projectRoot);
      const skipThisTurn = shouldSkipWorkflowState(event.text ?? "", skipKeyword);

      // Record the turn's skip decision and pre-warm the cache so
      // before_agent_start and context can use it
      turnCache.beginTurn(skipThisTurn);
      turnCache.get(projectRoot, session, taskNoticeFor(projectRoot, session));
   });
}
