import fs from "node:fs";
import { isMap, isScalar } from "yaml";
import { parseProjectConfig } from "./project-config.js";
import retired, {
  retiredConfigComments,
} from "../migrations/retired-native-paths.js";
import { computeHash, loadHashes } from "./template-hash.js";
import type { TemplateHashes } from "../types/migration.js";
import {
  assertSafeManagedPath,
  lstatIfPresent,
  managedHookConfig,
} from "./managed-removal.js";
import { scrubHooksJson } from "./uninstall-scrubbers.js";

const replacement = ".reasonix/skills/trellis-check/SKILL.md";
const paths: Record<string, string[]> = retired;
const hookFiles = [
  ".claude/settings.json",
  ".cursor/hooks.json",
  ".codex/hooks.json",
  ".factory/settings.json",
  ".codebuddy/settings.json",
  ".zcode/config.json",
  ".gemini/settings.json",
  ".qoder/settings.json",
  ".trae/hooks.json",
  ".github/copilot/hooks.json",
];
export const mixedNativeAssets = [...hookFiles, ".trellis/config.yaml"];
const executionFiles = [
  replacement,
  ...hookFiles,
  ".trellis/config.yaml",
  ".trellis/workflow.md",
  ...["config.py", "workflow_phase.py", "task_store.py"].map(
    (name) => `.trellis/scripts/common/${name}`,
  ),
  ".pi/extensions/trellis/index.ts",
  ".omp/extensions/trellis/index.ts",
  ".snow/hooks/write-trellis-context.py",
  ".opencode/lib/trellis-context.js",
  ...[
    "claude",
    "codex",
    "cursor",
    "factory",
    "codebuddy",
    "zcode",
    "gemini",
    "qoder",
    "trae",
    "kiro",
  ].flatMap((platform) =>
    ["inject-workflow-state.py", "inject-spec-context.py"].map(
      (name) => `.${platform}/hooks/${name}`,
    ),
  ),
];

/** Deletion-only metadata never interprets old modes as execution policy. */
function scrubConfig(relative: string, content: string): string {
  if (relative === ".codex/config.toml") return content;
  const generatedComments = retiredConfigComments[relative] ?? [];
  for (const entry of generatedComments) {
    content = content
      .replaceAll(entry.before, entry.after)
      .replaceAll(
        entry.before.replaceAll("\n", "\r\n"),
        entry.after.replaceAll("\n", "\r\n"),
      );
  }
  if (hookFiles.includes(relative)) {
    if (
      !content.includes("inject-subagent-context.py") &&
      !content.includes("write-trellis-context.py subagent")
    )
      return content;
    JSON.parse(content);
    const mode =
      relative === ".zcode/config.json"
        ? "zcode"
        : [".cursor/hooks.json", ".github/copilot/hooks.json"].includes(
              relative,
            )
          ? "flat"
          : "nested";
    return scrubHooksJson(
      content,
      Object.keys(paths),
      mode,
      managedHookConfig(relative, mode, true),
    ).content;
  }
  if (relative === ".trellis/config.yaml") {
    const codex = parseProjectConfig(content).get("codex", true);
    if (!isMap(codex) || !codex.has("dispatch_mode")) return content;
    const key = codex.items.find(
      (pair) => isScalar(pair.key) && pair.key.value === "dispatch_mode",
    )?.key;
    const value = codex.get("dispatch_mode", true);
    if (
      !isScalar(key) ||
      !key.range ||
      !isScalar(value) ||
      !value.range ||
      codex.flow
    )
      throw new Error("Cannot safely retire codex.dispatch_mode");
    const start = content.lastIndexOf("\n", key.range[0]) + 1;
    const end = value.range[1];
    const suffix = content.slice(end);
    const next =
      content.slice(0, start) +
      (suffix.match(/^[ \t]*\r?\n/)
        ? suffix.replace(/^[ \t]*\r?\n/, "")
        : suffix);
    if (
      parseProjectConfig(next).getIn(["codex", "dispatch_mode"]) !== undefined
    )
      throw new Error("Cannot verify retirement of codex.dispatch_mode");
    return next;
  }
  return content;
}

export interface NativeRetirementPlan {
  deletions: { path: string; hash: string }[];
  edits: Map<string, string>;
  originalHashes: Map<string, string>;
}

export function planNativeRetirement(
  root: string,
  hashes: TemplateHashes,
  skip: readonly string[],
): NativeRetirementPlan {
  const plan: NativeRetirementPlan = {
    deletions: [],
    edits: new Map(),
    originalHashes: new Map(),
  };
  const protectedPath = (relative: string): void => {
    if (
      skip.some(
        (item) =>
          relative === item ||
          relative.startsWith(item.replace(/\/$/, "") + "/"),
      )
    ) {
      throw new Error(
        `Retired native asset is protected by update.skip: ${relative}`,
      );
    }
  };
  const read = (relative: string): string | undefined => {
    const absolute = assertSafeManagedPath(root, relative);
    const stat = lstatIfPresent(absolute);
    if (!stat) return undefined;
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error(`Unsafe retired asset: ${relative}`);
    return fs.readFileSync(absolute, "utf8");
  };
  for (const [relative, trusted] of Object.entries(paths)) {
    if (trusted.length === 0 && !Object.hasOwn(hashes, relative)) continue;
    const content = read(relative);
    if (content === undefined) continue;
    if (relative === replacement && !/runAs:\s*subagent/.test(content))
      continue;
    protectedPath(relative);
    const hash = computeHash(content);
    if (hash !== hashes[relative] && !trusted.includes(hash)) {
      throw new Error(
        `Modified or unowned retired native asset: ${relative}; preserve user content and resolve ownership before updating.`,
      );
    }
    if (relative !== replacement) plan.deletions.push({ path: relative, hash });
    else plan.originalHashes.set(relative, hash);
  }
  for (const relative of mixedNativeAssets) {
    const content = read(relative);
    if (content === undefined) continue;
    const cleaned = scrubConfig(relative, content);
    if (cleaned !== content) {
      protectedPath(relative);
      plan.edits.set(relative, cleaned);
      plan.originalHashes.set(relative, computeHash(content));
    }
  }
  return plan;
}

export function executeNativeRetirement(
  root: string,
  plan: NativeRetirementPlan,
): void {
  const checks = [
    ...plan.deletions,
    ...[...plan.originalHashes].map(([relative, hash]) => ({
      path: relative,
      hash,
    })),
  ];
  for (const entry of checks) {
    const absolute = assertSafeManagedPath(root, entry.path);
    const stat = fs.lstatSync(absolute);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      computeHash(fs.readFileSync(absolute, "utf8")) !== entry.hash
    ) {
      throw new Error(`Retired asset changed after preflight: ${entry.path}`);
    }
  }
  for (const entry of plan.deletions)
    fs.unlinkSync(assertSafeManagedPath(root, entry.path));
}

function workflowInstructions(content: string): string {
  let fence: string | undefined;
  return content
    .split(/\r?\n/)
    .filter((line) => {
      const marker = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (marker) {
        if (!fence) fence = marker[1];
        else if (
          !marker[2].trim() &&
          marker[1][0] === fence[0] &&
          marker[1].length >= fence.length
        )
          fence = undefined;
        return false;
      }
      return fence === undefined;
    })
    .join("\n");
}

/** Reject live retired assets, including snapshots; history and private backups are not scanned. */
export function assertCurrentExecutionAsset(
  relative: string,
  content: string,
  managed = false,
): void {
  const retiredPath =
    Object.hasOwn(paths, relative) &&
    relative !== replacement &&
    (paths[relative].length > 0 || managed);
  const oldRole = relative === replacement && /runAs:\s*subagent/.test(content);
  const active =
    relative.startsWith(".trellis/scripts/") ||
    relative === ".trellis/workflow.md" ||
    /^\.[^/]+\/(?:hooks|extensions|plugins|lib)\//.test(relative);
  const oldRuntime =
    active &&
    /get_codex_dispatch_mode|_resolve_codex_dispatch_mode|trellis_subagent|\bfunction isTrellisSubagent\b|def _agent_id\(|def _agent_kind\(|_has_subagent_platform|PI_BLOCKED_AGENT/.test(
      content,
    );
  const oldWorkflow =
    relative === ".trellis/workflow.md" &&
    /^\s*(?:\[workflow-state:(?:planning|in_progress)-inline\]|<codex-mode>)\s*$/m.test(
      workflowInstructions(content),
    );
  if (
    retiredPath ||
    oldRole ||
    oldRuntime ||
    oldWorkflow ||
    scrubConfig(relative, content) !== content
  ) {
    throw new Error(
      `Retired native execution asset cannot be activated: ${relative}`,
    );
  }
}

export function assertCurrentExecutionTree(root: string): void {
  const hashes = loadHashes(root);
  for (const relative of Object.keys(paths)) {
    const managed = Object.hasOwn(hashes, relative);
    if (paths[relative].length === 0 && !managed) continue;
    const absolute = assertSafeManagedPath(root, relative);
    const stat = lstatIfPresent(absolute);
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error(`Unsafe retired asset: ${relative}`);
    assertCurrentExecutionAsset(
      relative,
      fs.readFileSync(absolute, "utf8"),
      managed,
    );
  }
  for (const relative of executionFiles) {
    const absolute = assertSafeManagedPath(root, relative);
    if (lstatIfPresent(absolute)?.isFile())
      assertCurrentExecutionAsset(relative, fs.readFileSync(absolute, "utf8"));
  }
}

export function assertNativeRetirementWrites(
  root: string,
  templates: ReadonlyMap<string, string>,
  hashes: TemplateHashes,
  edits: ReadonlyMap<string, string>,
): void {
  for (const relative of executionFiles) {
    const absolute = assertSafeManagedPath(root, relative);
    const stat = lstatIfPresent(absolute);
    if (!stat) continue;
    if (!stat.isFile() || stat.isSymbolicLink())
      throw new Error(`Unsafe execution asset: ${relative}`);
    const content = fs.readFileSync(absolute, "utf8");
    try {
      assertCurrentExecutionAsset(relative, content);
    } catch (error) {
      const candidate = templates.get(relative);
      if (
        candidate === undefined ||
        (!edits.has(relative) && hashes[relative] !== computeHash(content))
      )
        throw error;
      assertCurrentExecutionAsset(relative, candidate);
    }
  }
}
