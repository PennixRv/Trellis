/**
 * Trellis Context Manager
 *
 * Utility class for OpenCode plugins providing file reading,
 * JSONL parsing, and context building capabilities.
 */

/**
 * Trellis Context Manager
 *
 * Utility class for OpenCode plugins providing file reading,
 * JSONL parsing, and context building capabilities.
 */
import { existsSync, lstatSync, readFileSync, appendFileSync, readdirSync, realpathSync } from "fs";
import { isAbsolute, join, relative } from "path";
import { platform } from "os";
import { execSync } from "child_process";
import { createHash } from "crypto";
import { Buffer, isUtf8 } from "node:buffer";

import process from "process"

const PYTHON_CMD = platform() === "win32" ? "python" : "python3"
// Debug logging
const DEBUG_LOG = "/tmp/trellis-plugin-debug.log"

function debugLog(prefix, ...args) {
  const timestamp = new Date().toISOString()
  const msg = `[${timestamp}] [${prefix}] ${args.map(a => typeof a === "object" ? JSON.stringify(a) : a).join(" ")}\n`
  try {
    appendFileSync(DEBUG_LOG, msg)
  } catch {
    // ignore
  }
}

function stringValue(value) {
  return typeof value === "string" && value ? value : null
}

function sanitizeKey(raw) {
  const safe = raw.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "")
  return safe ? safe.slice(0, 160) : ""
}

function hashValue(raw) {
  return createHash("sha256").update(raw).digest("hex").slice(0, 24)
}

function lookupString(data, keys) {
  if (!data || typeof data !== "object") return null
  for (const key of keys) {
    const value = stringValue(data[key])
    if (value) return value
  }
  for (const nestedKey of ["input", "properties", "event", "hook_input", "hookInput"]) {
    const nested = data[nestedKey]
    if (nested && typeof nested === "object") {
      const value = lookupString(nested, keys)
      if (value) return value
    }
  }
  return null
}

function nativeIdentity(platformName, kind, value) {
  if (typeof platformName !== "string" || !platformName || typeof value !== "string" || !value ||
      Buffer.from(platformName, "utf8").toString("utf8") !== platformName ||
      Buffer.from(value, "utf8").toString("utf8") !== value) throw new Error("Invalid UTF-8 native session identity")
  const platform = platformName === "zcode" ? "claude" : platformName === "factory" ? "droid" : platformName
  return { platform, kind: kind === "conversation" ? "session" : kind, value }
}

function identityKey(identity) {
  return "ctx2_" + createHash("sha256").update(JSON.stringify([identity.platform, identity.kind, identity.value])).digest("hex")
}

function sameIdentity(left, right) {
  return left.platform === right.platform && left.kind === right.kind && left.value === right.value
}

function checkedIdentity(value) {
  if (!value || typeof value !== "object" || Array.isArray(value) ||
      Object.keys(value).sort().join(",") !== "kind,platform,value" ||
      !["session", "transcript"].includes(value.kind)) throw new Error("Invalid native_identity record; preserve the session")
  const result = nativeIdentity(value.platform, value.kind, value.value)
  if (result.platform !== value.platform) throw new Error("Noncanonical native_identity record")
  return result
}

function legacyKey(identity) {
  const value = identity.value.trim()
  if (!value) return null
  const safePlatform = sanitizeKey(identity.platform) || "session"
  const platform = safePlatform === "zcode" ? "claude" : safePlatform === "factory" ? "droid" : safePlatform
  if (identity.kind === "transcript") return `${platform}_transcript_${hashValue(value)}`
  return `${platform}_${sanitizeKey(value) || hashValue(value)}`
}

function legacyKeys(identity) {
  const keys = [legacyKey(identity)].filter(Boolean)
  const value = identity.value.trim()
  if (identity.platform === "pi" && identity.kind === "session" && value) {
    const normalized = value.replace(/[^A-Za-z0-9._-]+/g, "_")
    const previous = `pi_${normalized}${normalized === value ? "" : `_${hashValue(value)}`}`
    if (/^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(previous) && !keys.includes(previous)) keys.push(previous)
  }
  if (identity.platform === "omp") {
    const previous = identity.kind === "transcript" ? `omp_transcript_${hashValue(identity.value)}` : `omp_${sanitizeKey(identity.value) || hashValue(identity.value)}`
    if (!keys.includes(previous)) keys.push(previous)
  }
  return keys
}

function recordedIdentity(context) {
  const proofs = []
  if (Object.hasOwn(context, "native_identity")) proofs.push(checkedIdentity(context.native_identity))
  if (Object.hasOwn(context, "platform") && typeof context.platform === "string" && context.platform) {
    for (const [kind, keys] of [
      ["session", ["session_id", "sessionId", "sessionID"]],
      ["conversation", ["conversation_id", "conversationId", "conversationID"]],
      ["transcript", ["transcript_path", "transcriptPath", "transcript"]],
    ]) {
      const key = keys.find((key) => Object.hasOwn(context, key) && typeof context[key] === "string" && context[key])
      if (key) {
        proofs.push(nativeIdentity(context.platform, kind, context[key]))
        break
      }
    }
  }
  if (Object.hasOwn(context, "turn") && context.turn?.schema_version === 1 && typeof context.turn.session_id === "string" && context.turn.session_id) {
    proofs.push(nativeIdentity("codex", "session", context.turn.session_id))
  }
  if (proofs.some((proof) => !sameIdentity(proof, proofs[0]))) throw new Error("Conflicting original session identity proofs")
  return proofs[0] ?? null
}

function normalizedKey(value) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]{0,249}$/.test(value)) throw new Error("Invalid normalized session key; use the exact native bridge key, not a native ID or path")
  return value
}

export class TrellisContext {
  constructor(directory) {
    this.directory = directory
    debugLog("context", "TrellisContext initialized", { directory })
  }

  // ============================================================
  // Trellis Project Detection
  // ============================================================

  isTrellisProject() {
    return existsSync(join(this.directory, ".trellis"))
  }

  // OpenCode exports no session identity into the environment: no OPENCODE_*
  // name in the 1.17.18 binary or the 1.18.13 source carries one. The plugin
  // hook input is the only source, and the `export TRELLIS_CONTEXT_ID=` prefix
  // this plugin adds to Bash commands is the only way that identity reaches a
  // child process. TRELLIS_CONTEXT_ID is honored here so a nested Trellis run
  // inherits its parent's key; do not add platform-native env names next to it
  // without evidence a vendor sets them.
  getSessionContext(platformInput = null) {
    const override = stringValue(process.env.TRELLIS_CONTEXT_ID)
    if (override) {
      const key = normalizedKey(override)
      const forwarded = process.env.TRELLIS_NATIVE_IDENTITY
      const identity = forwarded === undefined || forwarded === "" ? null : checkedIdentity(JSON.parse(forwarded))
      if (identity && key !== identityKey(identity) && !legacyKeys(identity).includes(key)) throw new Error("Forwarded identity and normalized key disagree")
      return { key, identity }
    }

    const input = platformInput && typeof platformInput === "object" ? platformInput : null
    if (!input) return { key: null, identity: null }

    const sessionID = lookupString(input, ["session_id", "sessionId", "sessionID"])
    if (sessionID) {
      const identity = nativeIdentity("opencode", "session", sessionID)
      return { key: identityKey(identity), identity }
    }

    const conversationID = lookupString(input, ["conversation_id", "conversationId", "conversationID"])
    if (conversationID) {
      const identity = nativeIdentity("opencode", "conversation", conversationID)
      return { key: identityKey(identity), identity }
    }

    const transcriptPath = lookupString(input, ["transcript_path", "transcriptPath", "transcript"])
    if (transcriptPath) {
      const identity = nativeIdentity("opencode", "transcript", transcriptPath)
      return { key: identityKey(identity), identity }
    }

    return { key: null, identity: null }
  }

  getContextKey(platformInput = null) {
    return this.getSessionContext(platformInput).key
  }

  resolveSessionRecord(key, identity) {
    if (!identity) return { key, context: undefined }
    const direct = this.readContext(key)
    if (direct !== null) {
      const proof = recordedIdentity(direct)
      if (!proof || !sameIdentity(proof, identity)) throw new Error("Session identity is unproven or conflicts; preserve and repair the original record")
      return { key, context: direct }
    }
    const candidates = legacyKeys(identity).map((legacy) => ({ legacy, previous: this.readContext(legacy) })).filter(({ previous }) => previous !== null)
    if (candidates.length === 0) return { key, context: null }
    if (candidates.length > 1) throw new Error(`Multiple legacy session records: ${candidates.map(({ legacy }) => legacy).join(", ")}. Preserve them; explicitly use task.py start <task> --rebind-session`)
    const { legacy, previous } = candidates[0]
    const proof = recordedIdentity(previous)
    if (!proof || !sameIdentity(proof, identity)) throw Object.assign(
      new Error(`Legacy session identity is unproven or conflicts: ${legacy}. Preserve it; explicitly use task.py start <task> --rebind-session`),
      { path: join(this.directory, ".trellis", ".runtime", "sessions", `${legacy}.json`) },
    )
    return { key: legacy, context: previous }
  }

  readContext(contextKey) {
    const contextPath = join(this.directory, ".trellis", ".runtime", "sessions", `${contextKey}.json`)
    let bytes
    try {
      for (const path of [join(this.directory, ".trellis", ".runtime"), join(this.directory, ".trellis", ".runtime", "sessions"), contextPath]) {
        const info = lstatSync(path, { throwIfNoEntry: false })
        if (info?.isSymbolicLink() || (path === contextPath && info && !info.isFile())) throw Object.assign(new Error(`Redirected or nonregular session path: ${path}`), { path })
      }
      bytes = readFileSync(contextPath)
    } catch (error) {
      if (error.code === "ENOENT" && !lstatSync(contextPath, { throwIfNoEntry: false })) return null
      throw error
    }
    try {
      if (!isUtf8(bytes)) throw new Error("Session pointer is not valid UTF-8")
      const context = JSON.parse(bytes.toString("utf8"))
      if (!context || typeof context !== "object" || Array.isArray(context)) throw new Error("Session pointer must be a JSON object")
      if (Object.hasOwn(context, "current_task") && context.current_task != null && typeof context.current_task !== "string") throw new Error("Session pointer current_task must be a string or null")
      if (contextKey.startsWith("ctx2_")) {
        const identity = recordedIdentity(context)
        if (!identity || identityKey(identity) !== contextKey) throw new Error("Session pointer original identity is missing or conflicts with its address")
      }
      return context
    } catch (error) {
      error.path = contextPath
      throw error
    }
  }

  /**
   * Get active task from session runtime context.
   *
   * Known-identity reads follow Python `active_task.resolve_active_task`:
   *   1. Lookup the runtime file for the input-derived context key.
   *   2. Only without a context key, preserve the legacy single-session reader.
   *      A known identity that misses or is damaged never claims another file.
   */
  getActiveTask(platformInput = null) {
    let contextKey = null
    let identity = null
    let context
    try {
      const resolved = this.getSessionContext(platformInput)
      contextKey = resolved.key
      identity = resolved.identity
      if (contextKey) {
        const record = this.resolveSessionRecord(contextKey, identity)
        contextKey = record.key
        context = record.context
      }
    } catch (error) {
      return {
        taskPath: null, source: `session-error:${contextKey ?? "identity"}`, stale: true,
        error: {
          file: error.path ?? (contextKey ? join(this.directory, ".trellis", ".runtime", "sessions", `${contextKey}.json`) : "environment:TRELLIS_CONTEXT_ID/TRELLIS_NATIVE_IDENTITY"),
          reason: "identity-unproven", message: `${error.message}. Preserve the file; no session was claimed.`,
        },
      }
    }
    if (contextKey) {
      try {
        if (context === undefined) context = this.readContext(contextKey)
        if (context && identity) {
          const proof = recordedIdentity(context)
          if (!proof || !sameIdentity(proof, identity)) throw new Error("Stored native session identity changed")
        }
      } catch (error) {
        const file = join(this.directory, ".trellis", ".runtime", "sessions", `${contextKey}.json`)
        return {
          taskPath: null, source: `session-error:${contextKey}`, stale: true,
          error: {
            file, reason: error.code ?? "invalid",
            message: `Invalid session pointer ${file}: ${error.message}. Preserve the file and restore a valid session JSON object with current_task set to the intended task path or null; then retry.`,
          },
        }
      }
      const taskRef = this.normalizeTaskRef(context && Object.hasOwn(context, "current_task") ? context.current_task || "" : "")
      if (taskRef) {
        const taskDir = this.resolveTaskDir(taskRef)
        return {
          taskPath: taskRef,
          source: `session:${contextKey}`,
          stale: !taskDir || !existsSync(taskDir),
        }
      }
      return { taskPath: null, source: "none", stale: false }
    }

    const fallback = this._resolveSingleSessionFallback()
    if (fallback) {
      return fallback
    }

    return { taskPath: null, source: "none", stale: false }
  }

  /**
   * Legacy no-identity reader, corresponding to Python's opt-in fallback. Returns the task
   * pointed at by the sole session runtime file when exactly one exists,
   * else null.
   */
  _resolveSingleSessionFallback() {
    const sessionsDir = join(this.directory, ".trellis", ".runtime", "sessions")
    if (!existsSync(sessionsDir)) return null

    let files
    try {
      files = readdirSync(sessionsDir)
        .filter(name => name.endsWith(".json"))
        .sort()
    } catch {
      return null
    }
    if (files.length !== 1) return null

    let context
    try {
      context = this.readContext(files[0].replace(/\.json$/, ""))
    } catch {
      return null
    }
    const taskRef = this.normalizeTaskRef(context && Object.hasOwn(context, "current_task") ? context.current_task || "" : "")
    if (!taskRef) return null

    const taskDir = this.resolveTaskDir(taskRef)
    const fallbackKey = files[0].replace(/\.json$/, "")
    return {
      taskPath: taskRef,
      source: `session-fallback:${fallbackKey}`,
      stale: !taskDir || !existsSync(taskDir),
    }
  }

  getCurrentTask(platformInput = null) {
    return this.getActiveTask(platformInput).taskPath
  }

  normalizeTaskRef(taskRef) {
    if (!taskRef) {
      return ""
    }

    if (isAbsolute(taskRef)) {
      return taskRef.trim()
    }

    let normalized = taskRef.trim().replace(/\\/g, "/")
    while (normalized.startsWith("./")) {
      normalized = normalized.slice(2)
    }

    if (normalized.startsWith("tasks/")) {
      return `.trellis/${normalized}`
    }

    return normalized
  }

  /**
   * Return `candidate` when it lands inside the project, else null.
   *
   * A task ref is not always something the user typed. `task.py` now refuses
   * to store one that leaves the project, but a session file written before
   * that fix can still hold one, and `trellis update` does not rewrite session
   * files — so a poisoned pointer outlives the upgrade that closed the writer.
   * Both sides are resolved so a task directory symlinked outside is refused
   * too, but the original `candidate` is returned on success: callers build
   * paths relative to `this.directory`, and handing them a realpath would break
   * that whenever the project itself sits behind a symlink.
   */
  containInProject(candidate) {
    try {
      const rel = relative(realpathSync(this.directory), realpathSync(candidate))
      if (rel !== "" && (rel.startsWith("..") || isAbsolute(rel))) {
        return null
      }
      return candidate
    } catch {
      return null
    }
  }

  resolveTaskDir(taskRef) {
    const normalized = this.normalizeTaskRef(taskRef)
    if (!normalized) {
      return null
    }

    const candidate = isAbsolute(normalized)
      ? normalized
      : normalized.startsWith(".trellis/")
        ? join(this.directory, normalized)
        : join(this.directory, ".trellis", "tasks", normalized)

    return this.containInProject(candidate)
  }

  // ============================================================
  // File Reading Utilities
  // ============================================================

  readFile(filePath) {
    try {
      if (existsSync(filePath)) {
        return readFileSync(filePath, "utf-8")
      }
    } catch {
      // Ignore read errors
    }
    return null
  }

  readProjectFile(relativePath) {
    return this.readFile(join(this.directory, relativePath))
  }

  runScript(scriptPath, cwd = null, contextKey = null) {
    try {
      const result = execSync(`${PYTHON_CMD} "${scriptPath}"`, {
        cwd: cwd || this.directory,
        timeout: 10000,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(contextKey ? { TRELLIS_CONTEXT_ID: contextKey } : {}),
        },
      })
      return result || ""
    } catch {
      return ""
    }
  }

  // ============================================================
  // JSONL Reading
  // ============================================================

  /**
   * Read a JSONL file and materialize referenced files/directories into
   * context blocks, applying per-file caps and the shared total budget
   * (issue #441). Mirrors Python `_materialize_jsonl_entries`.
   * Supports:
   *   {"file": "path/to/file.md", "reason": "..."}
   *   {"file": "path/to/dir/", "type": "directory", "reason": "..."}
   *
   * Missing referenced files are skipped silently (Python `_materialize_file`
   * returns None for them).
   */

}

// ============================================================
// Context Collector (for session deduplication)
// ============================================================

export { debugLog }
