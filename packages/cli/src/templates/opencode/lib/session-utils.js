/* global process */
import { existsSync, lstatSync, readFileSync, readdirSync, statSync } from "fs";
import { join } from "path";
import { createHash } from "node:crypto";
import { isUtf8 } from "node:buffer";
import { execFileSync } from "child_process";
import { platform } from "os";
import { debugLog } from "./trellis-context.js";

const PYTHON_CMD = platform() === "win32" ? "python" : "python3";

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

function hasCuratedJsonlEntry(jsonlPath) {
  try {
    const content = readFileSync(jsonlPath, "utf-8");
    for (const rawLine of content.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const row = JSON.parse(line);
        if (
          row &&
          typeof row === "object" &&
          typeof row.file === "string" &&
          row.file
        ) {
          return true;
        }
      } catch {
        // Ignore malformed line
      }
    }
  } catch {
    return false;
  }
  return false;
}

function getTaskStatus(ctx, platformInput = null) {
  const active = ctx.getActiveTask(platformInput);
  if (active.error) return `Status: SESSION POINTER ERROR\nSource: ${active.source}\n${active.error.message}`;
  const taskRef = active.taskPath;
  if (!taskRef) {
    return (
      "Status: NO ACTIVE TASK\n" +
      "Next-Action: Classify the current turn before creating any Trellis task. " +
      "Simple conversation / small task asks only whether this turn should create a Trellis task. " +
      "Complex task asks whether task creation and planning are allowed."
    );
  }

  const taskDir = ctx.resolveTaskDir(taskRef);

  if (active.stale || !taskDir || !existsSync(taskDir)) {
    return `Status: STALE POINTER\nTask: ${taskRef}\nNext-Action: Task directory not found. Run: python3 ./.trellis/scripts/task.py finish`;
  }

  let taskData;
  const taskJsonPath = join(taskDir, "task.json");
  try {
    taskData = JSON.parse(readWorkflowText(taskJsonPath));
    if (!taskData || typeof taskData !== "object" || Array.isArray(taskData) ||
        typeof taskData.status !== "string" || !taskData.status) throw new Error("Task record requires an object and a usable lifecycle status");
  } catch (error) {
    return `Status: TASK RECORD ERROR\nTask: ${taskJsonPath}\n${error.message}\nNext-Action: Preserve and repair the original task record; inspect task.py phase show <task>.`;
  }

  const taskTitle = taskData.title || taskRef;
  const taskStatus = taskData.status || "unknown";

  if (["completed", "cancelled"].includes(taskStatus)) {
    return `Status: ${taskStatus.toUpperCase()}\nTask: ${taskTitle}\nNext-Action: Start another task or end the session; finish-work only records the session journal.`;
  }

  const artifactNames = [
    "prd.md",
    "design.md",
    "implement.md",
    "implement.jsonl",
    "check.jsonl",
  ];
  const present = artifactNames.filter((name) =>
    existsSync(join(taskDir, name)),
  );
  if (existsSync(join(taskDir, "research"))) present.push("research/");
  const presentLine = present.length > 0 ? present.join(", ") : "(none)";
  const implementJsonl = join(taskDir, "implement.jsonl");
  const checkJsonl = join(taskDir, "check.jsonl");
  const jsonlReady =
    (!existsSync(implementJsonl) || hasCuratedJsonlEntry(implementJsonl)) &&
    (!existsSync(checkJsonl) || hasCuratedJsonlEntry(checkJsonl));

  if (taskStatus === "planning") {
    const nextBits = [
      "Follow the current per-turn workflow-state; task lifecycle status and artifact presence do not identify the business phase",
      "If no phase route is initialized, inspect recorded requirements and authorization, choose applicable ordered phases with evidence for omissions, then initialize through Trellis CLI and load the current phase Skill; reuse valid confirmations",
    ];
    if (!jsonlReady) {
      nextBits.push(
        "curate task context manifests only when a dispatched agent needs them",
      );
    }
    return `Status: PLANNING\nTask: ${taskTitle}\nPresent: ${presentLine}\nNext-Action: ${nextBits.join("; ")}. Do not enter implementation until the user confirms start.`;
  }

  return (
    `Status: ${String(taskStatus).toUpperCase()}\nTask: ${taskTitle}\n` +
    `Present: ${presentLine}\n` +
    "Next-Action: Follow the matching per-turn workflow-state; task lifecycle status does not identify the business phase. " +
    "Implementation/check context order is jsonl entries -> `prd.md` -> `design.md if present` -> `implement.md if present`."
  );
}

function loadTrellisConfig(directory, contextKey = null, nativeIdentity = null) {
  const scriptPath = join(directory, ".trellis", "scripts", "get_context.py");
  if (!existsSync(scriptPath)) {
    return {
      isMonorepo: false,
      packages: {},
      specScope: null,
      activeTaskPackage: null,
      defaultPackage: null,
    };
  }
  try {
    const output = execFileSync(
      PYTHON_CMD,
      [scriptPath, "--mode", "packages", "--json"],
      {
        cwd: directory,
        timeout: 5000,
        encoding: "utf-8",
        stdio: ["pipe", "pipe", "pipe"],
        env: {
          ...process.env,
          ...(contextKey ? {
            TRELLIS_CONTEXT_ID: contextKey,
            TRELLIS_NATIVE_IDENTITY: nativeIdentity ? JSON.stringify(nativeIdentity) : "",
          } : {}),
        },
      },
    );
    const data = JSON.parse(output);
    if (data.mode !== "monorepo") {
      return {
        isMonorepo: false,
        packages: {},
        specScope: null,
        activeTaskPackage: null,
        defaultPackage: null,
      };
    }
    const pkgDict = {};
    for (const pkg of data.packages || []) {
      pkgDict[pkg.name] = pkg;
    }
    return {
      isMonorepo: true,
      packages: pkgDict,
      specScope: data.specScope || null,
      activeTaskPackage: data.activeTaskPackage || null,
      defaultPackage: data.defaultPackage || null,
    };
  } catch (e) {
    debugLog("session", "loadTrellisConfig error:", e.message);
    return {
      isMonorepo: false,
      packages: {},
      specScope: null,
      activeTaskPackage: null,
      defaultPackage: null,
    };
  }
}

function resolveSpecScope(config) {
  if (!config.isMonorepo || Object.keys(config.packages).length === 0) {
    return null;
  }

  const { specScope, activeTaskPackage, defaultPackage, packages } = config;
  if (specScope == null) return null;

  if (specScope === "active_task") {
    if (activeTaskPackage && activeTaskPackage in packages)
      return new Set([activeTaskPackage]);
    if (defaultPackage && defaultPackage in packages)
      return new Set([defaultPackage]);
    return null;
  }

  if (Array.isArray(specScope)) {
    const valid = new Set();
    for (const entry of specScope) {
      if (entry in packages) {
        valid.add(entry);
      }
    }
    if (valid.size > 0) return valid;
    if (activeTaskPackage && activeTaskPackage in packages)
      return new Set([activeTaskPackage]);
    if (defaultPackage && defaultPackage in packages)
      return new Set([defaultPackage]);
    return null;
  }

  return null;
}

function collectSpecIndexPaths(directory, allowedPkgs, packageNames) {
  const specDir = join(directory, ".trellis", "spec");
  const paths = [];
  const isFile = (path) => statSync(path, { throwIfNoEntry: false })?.isFile();

  const guidesIndex = join(specDir, "guides", "index.md");
  if (!packageNames.has("guides") && isFile(guidesIndex)) {
    paths.push(".trellis/spec/guides/index.md");
  }

  if (!existsSync(specDir)) return paths;
  if (isFile(join(specDir, "index.md")))
    paths.unshift(".trellis/spec/index.md");

  try {
    const subs = readdirSync(specDir)
      .filter((name) => {
        if (name.startsWith(".") || (name === "guides" && !packageNames.has("guides"))) return false;
        try {
          return statSync(join(specDir, name)).isDirectory();
        } catch {
          return false;
        }
      })
      .sort();

    for (const sub of subs) {
      if (
        packageNames.has(sub) &&
        allowedPkgs !== null &&
        !allowedPkgs.has(sub)
      )
        continue;
      const indexFile = join(specDir, sub, "index.md");
      if (isFile(indexFile)) {
        paths.push(`.trellis/spec/${sub}/index.md`);
      }
      {
        try {
          const nested = readdirSync(join(specDir, sub))
            .filter((name) => {
              try {
                return statSync(join(specDir, sub, name)).isDirectory();
              } catch {
                return false;
              }
            })
            .sort();
          for (const layer of nested) {
            const nestedIndex = join(specDir, sub, layer, "index.md");
            if (isFile(nestedIndex)) {
              paths.push(`.trellis/spec/${sub}/${layer}/index.md`);
            }
          }
        } catch {
          // Ignore directory read errors
        }
      }
    }
  } catch {
    // Ignore spec directory read errors
  }

  return paths;
}

function readDeveloper(directory) {
  try {
    const content = readFileSync(
      join(directory, ".trellis", ".developer"),
      "utf-8",
    );
    for (const line of content.split(/\r?\n/)) {
      if (line.startsWith("name=")) return line.slice("name=".length).trim();
    }
  } catch {
    // Ignore missing developer file
  }
  return "(not initialized)";
}

function runGit(directory, args) {
  try {
    return execFileSync("git", args, {
      cwd: directory,
      timeout: 3000,
      encoding: "utf-8",
      stdio: ["pipe", "pipe", "pipe"],
    }).trim();
  } catch {
    return "";
  }
}

function buildCompactCurrentState(ctx, platformInput, specIndexPaths) {
  const directory = ctx.directory;
  const lines = [];
  lines.push(`Developer: ${readDeveloper(directory)}`);

  const branch =
    runGit(directory, ["branch", "--show-current"]) || "(detached)";
  const dirtyCount = runGit(directory, ["status", "--porcelain"])
    .split(/\r?\n/)
    .filter((line) => line.trim()).length;
  lines.push(
    `Git: branch ${branch}; ${dirtyCount === 0 ? "clean" : `dirty ${dirtyCount} paths`}.`,
  );

  const active = ctx.getActiveTask(platformInput);
  if (active.error) {
    lines.push(`Current task: SESSION POINTER ERROR; source=${active.source}.\n${active.error.message}`);
  } else if (active.taskPath) {
    const taskDir = ctx.resolveTaskDir(active.taskPath);
    let status = "unknown";
    if (taskDir) {
      try {
        const data = JSON.parse(
          readFileSync(join(taskDir, "task.json"), "utf-8"),
        );
        status = data.status || "unknown";
      } catch {
        // Ignore parse errors
      }
    }
    lines.push(`Current task: ${active.taskPath}; status=${status}.`);
  } else {
    lines.push("Current task: none.");
  }

  const tasksDir = join(directory, ".trellis", "tasks");
  if (existsSync(tasksDir)) {
    try {
      const result = JSON.parse(
        execFileSync(
          PYTHON_CMD,
          [join(directory, ".trellis", "scripts", "task.py"), "list", "--json"],
          {
            cwd: directory,
            encoding: "utf-8",
            timeout: 5000,
            stdio: ["ignore", "pipe", "pipe"],
          },
        ),
      );
      const activeTasks = result.tasks.filter((task) =>
        ["planning", "in_progress"].includes(task.status),
      );
      lines.push(
        `Open tasks: ${activeTasks.length} total. Use \`python3 ./.trellis/scripts/task.py list --mine\` only if needed.`,
      );
    } catch {
      // Ignore task list errors
    }
  }

  const developer = readDeveloper(directory);
  const workspaceDir = join(directory, ".trellis", "workspace", developer);
  if (developer !== "(not initialized)" && existsSync(workspaceDir)) {
    try {
      const journals = readdirSync(workspaceDir)
        .filter((name) => /^journal-\d+\.md$/.test(name))
        .sort(
          (a, b) =>
            Number(a.match(/\d+/)?.[0] || 0) - Number(b.match(/\d+/)?.[0] || 0),
        );
      const journal = journals[journals.length - 1];
      if (journal) {
        const journalPath = join(workspaceDir, journal);
        const lineCount = readFileSync(journalPath, "utf-8").split(
          /\r?\n/,
        ).length;
        lines.push(
          `Journal: .trellis/workspace/${developer}/${journal}, ${lineCount} / 2000 lines.`,
        );
      }
    } catch {
      // Ignore journal errors
    }
  }

  if (specIndexPaths.length > 0) {
    lines.push(`Spec indexes: ${specIndexPaths.length} available.`);
  }

  return lines.join("\n");
}

// Per-task workflow selection (mirrors the Python resolver in
// .trellis/scripts/common/workflow_selection.py). Ids are restricted to
// [A-Za-z0-9_-]+ so a task.json value can never traverse outside
// .trellis/workflows/.
const WORKFLOW_ID_RE = /^[A-Za-z0-9_-]+$/

export function readWorkflowText(path, optional = false) {
  let bytes
  try {
    bytes = readFileSync(path)
  } catch (error) {
    if (optional && error.code === "ENOENT" && !lstatSync(path, { throwIfNoEntry: false })) return ""
    throw error
  }
  if (!isUtf8(bytes)) throw new Error(`Invalid UTF-8 workflow source: ${path}`)
  return bytes.toString("utf8")
}

export function stripInlineComment(value) {
  let inQuote = null
  for (let idx = 0; idx < value.length; idx++) {
    const ch = value[idx]
    if (inQuote) {
      if (ch === inQuote) inQuote = null
      continue
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch
      continue
    }
    if (ch === "#" && (idx === 0 || /\s/.test(value[idx - 1]))) return value.slice(0, idx)
  }
  return value
}

export function unquoteYaml(s) {
  if (s.length >= 2 && s[0] === s[s.length - 1] && (s[0] === '"' || s[0] === "'")) return s.slice(1, -1)
  return s
}

// Map a workflow id to its .trellis/workflows/<id>.md file if valid and
// present, else "". Shared by every resolution layer. Never throws.
function libraryVariant(directory, workflowId) {
  if (!workflowId || !WORKFLOW_ID_RE.test(workflowId)) return ""
  const variantPath = join(directory, ".trellis", "workflows", `${workflowId}.md`)
  try {
    if (statSync(variantPath).isFile()) return variantPath
  } catch {
    // ENOENT etc. — missing variant file.
  }
  return ""
}

// Personal override id from the gitignored .developer file (`workflow=<id>`
// line). Only absent/blank is unset; source errors propagate.
function developerWorkflowId(directory) {
  const file = join(directory, ".trellis", ".developer")
  const choices = [...readWorkflowText(file, true).matchAll(/^workflow=(.*)$/gm)]
  if (choices.length > 1) throw new Error(`Duplicate workflow selection: ${file}`)
  return choices[0]?.[1]?.trim() ?? ""
}

// Team-shared default id from config.yaml's top-level `default_workflow:` key.
// Commented lines (starting with '#') are naturally excluded by the anchor.
// Parse only this scalar; unrelated YAML retains its existing interpretation.
function configDefaultWorkflowId(directory) {
  const file = join(directory, ".trellis", "config.yaml")
  const lines = readWorkflowText(file, true).split(/\r?\n/)
  const defaults = lines.map((line, index) => ({ line, index })).filter(({ line }) => /^default_workflow[ \t]*:/.test(line))
  if (defaults.length > 1) throw new Error(`Duplicate default_workflow: ${file}`)
  const entry = defaults[0]
  const raw = entry ? stripInlineComment(entry.line.slice(entry.line.indexOf(":") + 1)).trim() : ""
  const id = unquoteYaml(raw)
  const next = entry ? lines.slice(entry.index + 1).find((line) => line.trim() && !line.trim().startsWith("#")) : undefined
  if ((id && !WORKFLOW_ID_RE.test(id)) || (entry && !raw && next && /^\s/.test(next))) throw new Error(`Invalid default_workflow scalar: ${file}`)
  return id
}

/**
 * Resolve which workflow markdown file feeds this turn's breadcrumbs.
 *
 * Precedence (identical across all Trellis consumers), highest to lowest —
 * each layer resolves an id to .trellis/workflows/<id>.md and falls through
 * only when unset; missing or rejected selected sources are diagnosed:
 *   1. Per-task pin  — active task's task.json "workflow" (session-bound; a
 *      bad id / missing file is diagnosed without fallback).
 *   2. Personal      — .developer `workflow=<id>` (gitignored, per-developer).
 *   3. Team default  — config.yaml `default_workflow` (git-tracked, shared).
 *   4. Global        — .trellis/workflow.md.
 * With neither a pin nor the personal/team keys set, this is the global path.
 * Unavailable selections throw so both consumers emit an explicit diagnostic.
 */
export function resolveWorkflowMd(ctx, directory, platformInput) {
  const globalPath = join(directory, ".trellis", "workflow.md")

  // 1. Per-task pin (session-bound explicit choice).
  let workflowId = ""
  const active = ctx.getActiveTask(platformInput)
  if (active.error || active.stale) throw new Error(`Workflow source unavailable for session task ${active.error?.message ?? active.taskPath}; inspect task.py current. No fallback guidance was loaded.`)
  if (active.taskPath) {
    const taskDir = ctx.resolveTaskDir(active.taskPath)
    if (!taskDir) throw new Error(`Workflow task source unavailable: ${active.taskPath}. No fallback guidance was loaded.`)
    const file = join(taskDir, "task.json")
    let data
    try {
      data = JSON.parse(readWorkflowText(file))
    } catch (error) {
      throw new Error(`Workflow source unavailable: ${file}: ${error}. No fallback guidance was loaded.`)
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || ("workflow" in data && typeof data.workflow !== "string")) throw new Error(`Invalid task workflow selection: ${file}. No fallback guidance was loaded.`)
    workflowId = data.workflow ?? ""
  }
  if (workflowId) {
    const pinned = libraryVariant(directory, workflowId)
    if (pinned) return pinned
    throw new Error(`Workflow source unavailable for task selection ${JSON.stringify(workflowId)} in ${join(directory, ".trellis", "workflows")}; restore the source or explicitly change/clear it with task.py workflow. No fallback guidance was loaded.`)
  }

  // 2. Personal override, then 3. team default. Only unset layers fall through.
  for (const getId of [developerWorkflowId, configDefaultWorkflowId]) {
    const id = getId(directory)
    if (!id) continue
    const selected = libraryVariant(directory, id)
    if (selected) return selected
    throw new Error(`Workflow source unavailable for configured default ${JSON.stringify(id)} in ${join(directory, ".trellis", "workflows")}; restore the source or explicitly change the default. No fallback guidance was loaded.`)
  }
  return globalPath
}

export function workflowSourceNotice(source, content) {
  return `Guidance source: ${source}\nGuidance revision (sha256): ${createHash("sha256").update(content).digest("hex")}\nGuidance may update; accepted task contracts and authorization remain authoritative. Material changes require task.py phase return to the earliest affected phase; wording-only updates do not.`;
}

export function buildSessionContext(ctx, platformInput = null) {
  const directory = ctx.directory;
  let contextKey = null;
  let nativeIdentity = null;
  let identityIssue = "";
  try {
    if (typeof ctx.getSessionContext === "function") {
      const session = ctx.getSessionContext(platformInput);
      contextKey = session.key;
      nativeIdentity = session.identity;
    } else if (typeof ctx.getContextKey === "function") {
      contextKey = ctx.getContextKey(platformInput);
    }
  } catch (error) {
    identityIssue = `Session identity unavailable: ${error.message}; preserve the original session.`;
  }

  const config = loadTrellisConfig(directory, contextKey, nativeIdentity);
  const allowedPkgs = resolveSpecScope(config);
  const paths = collectSpecIndexPaths(
    directory,
    allowedPkgs,
    new Set(Object.keys(config.packages)),
  );

  const parts = [];

  parts.push(`<session-context>
Trellis compact SessionStart context. Use it to orient the session; load details on demand.
</session-context>`);
  parts.push(FIRST_REPLY_NOTICE);

  if (Object.hasOwn(config.packages, "guides")) {
    parts.push("Package 'guides' conflicts with the shared spec location; treating it only as a package.");
  }

  parts.push("<current-state>");
  if (identityIssue) parts.push(identityIssue);
  parts.push(buildCompactCurrentState(ctx, platformInput, paths));
  parts.push("</current-state>");

  let workflowContent = "";
  let workflowSource = "";
  try {
    workflowSource = resolveWorkflowMd(ctx, directory, platformInput);
    workflowContent = readWorkflowText(workflowSource);
    if (/planning-inline|in_progress-inline|<codex-mode>|已配置时可使用宿主原生 agent 路径/.test(workflowContent)) {
      throw new Error(`Retired workflow source rejected: ${workflowSource}`);
    }
  } catch (error) {
    workflowContent = "";
    parts.push(`<trellis-workflow>Workflow source unavailable: ${String(error)}; inspect task.py phase show <task>. No fallback guidance was loaded.</trellis-workflow>`);
  }
  if (workflowContent) {
    const allLines = workflowContent.split("\n");
    const overviewLines = [
      "# 工作流会话摘要",
      workflowSourceNotice(workflowSource, workflowContent),
      "阶段详情：读取当前阶段提示指定的 Skill。",
      "",
    ];

    let rangeStart = -1;
    let rangeEnd = allLines.length;
    for (let i = 0; i < allLines.length; i++) {
      const stripped = allLines[i].trim();
      const heading = stripped.replace(/^#{2,3}\s+/, "");
      const isPhaseHeading =
        /^#{2,3}\s+/.test(stripped) &&
        [
          "目标探索与需求核对阶段",
          "Goal Exploration and Requirements Confirmation Phase",
        ].some(
          (title) =>
            heading === title ||
            heading.endsWith(`：${title}`) ||
            heading.endsWith(`: ${title}`),
        );
      if (
        rangeStart === -1 &&
        ["## 阶段索引", "## Phase Index"].includes(stripped)
      ) {
        rangeStart = i;
      } else if (rangeStart !== -1 && isPhaseHeading) {
        rangeEnd = i;
        break;
      }
    }
    if (rangeStart !== -1) {
      const strippedStateBlocks = allLines
        .slice(rangeStart, rangeEnd)
        .join("\n")
        .replace(
          /\[workflow-state:([A-Za-z0-9_-]+)\]\s*\n[\s\S]*?\n\s*\[\/workflow-state:\1\]\n?/g,
          "",
        )
        .replace(/<!--[\s\S]*?-->/g, "")
        .replace(/^\[(?!\/?workflow-state:)\/?[^\]\n]+\]\s*\n?/gm, "")
        .replace(/\n{3,}/g, "\n\n");
      overviewLines.push(strippedStateBlocks.trimEnd());
    }

    parts.push("<trellis-workflow>");
    parts.push(overviewLines.join("\n").trimEnd());
    parts.push("</trellis-workflow>");
  }

  parts.push("<guidelines>");
  parts.push(
    "Task context order for implementation/check: jsonl entries -> `prd.md` -> " +
      "`design.md if present` -> `implement.md if present`. Missing optional artifacts " +
      "are skipped for lightweight tasks.\n",
  );

  if (paths.length > 0) {
    parts.push("## Available indexes (read on demand)");
    for (const p of paths) {
      parts.push(`- ${p}`);
    }
    parts.push("");
  }

  parts.push(
    "Discover more via: " +
      "`python3 ./.trellis/scripts/get_context.py --mode packages`",
  );
  parts.push("</guidelines>");

  const taskStatus = getTaskStatus(ctx, platformInput);
  parts.push(`<task-status>\n${taskStatus}\n</task-status>`);

  parts.push(`<ready>
Context loaded. Follow <task-status>. Load workflow/spec/task details only when needed.
</ready>`);

  return parts.join("\n\n");
}

function getTrellisMetadata(metadata) {
  if (!metadata || typeof metadata !== "object") {
    return {};
  }

  const trellis = metadata.trellis;
  if (!trellis || typeof trellis !== "object") {
    return {};
  }

  return trellis;
}

function markPartAsSessionStart(part) {
  const metadata =
    part.metadata && typeof part.metadata === "object" ? part.metadata : {};
  part.metadata = {
    ...metadata,
    trellis: {
      ...getTrellisMetadata(metadata),
      sessionStart: true,
    },
  };
}

function hasSessionStartMarker(part) {
  if (!part || part.type !== "text" || typeof part.text !== "string") {
    return false;
  }

  return getTrellisMetadata(part.metadata).sessionStart === true;
}

export function hasInjectedTrellisContext(messages) {
  if (!Array.isArray(messages)) {
    return false;
  }

  return messages.some((message) => {
    if (
      !message?.info ||
      message.info.role !== "user" ||
      !Array.isArray(message.parts)
    ) {
      return false;
    }

    return message.parts.some(hasSessionStartMarker);
  });
}

export async function hasPersistedInjectedContext(
  client,
  directory,
  sessionID,
) {
  try {
    const response = await client.session.messages({
      path: { id: sessionID },
      query: { directory },
      throwOnError: true,
    });
    return hasInjectedTrellisContext(response.data || []);
  } catch (error) {
    debugLog(
      "session",
      "Failed to read session history for dedupe:",
      error instanceof Error ? error.message : String(error),
    );
    return false;
  }
}

export function markContextInjected(part) {
  markPartAsSessionStart(part);
}
