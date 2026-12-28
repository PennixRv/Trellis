/**
 * Scrubbers for structured config files during `trellis uninstall`.
 *
 * Each scrubber takes the file content (and any context it needs) and returns
 * `{ content, fullyEmpty }`:
 * - `content` is the post-scrub text to write back if the file should remain.
 * - `fullyEmpty` is true when, after stripping every trellis-managed value,
 *   nothing meaningful is left. The caller deletes the file in that case.
 *
 * Hook ownership comes from emitted event/matcher/command registrations, not
 * from a script-path suffix in an arbitrary user command.
 */

import { managedBlock } from "./managed-markdown.js";
import { getPythonCommandForPlatform } from "../configurators/shared.js";

export interface ScrubResult {
  content: string;
  fullyEmpty: boolean;
}

function jsonResult(
  content: string,
  root: Record<string, unknown>,
  changed: boolean,
): ScrubResult {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  return {
    content: changed
      ? (JSON.stringify(root, null, 2) + "\n").replaceAll("\n", newline)
      : content,
    fullyEmpty: Object.keys(root).length === 0,
  };
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function isOwnedCommand(
  command: unknown,
  expected: unknown,
  deletedPaths: readonly string[],
): boolean {
  if (typeof command !== "string" || typeof expected !== "string") return false;
  if (
    !deletedPaths.some(
      (relative) =>
        expected.endsWith(` ${relative}`) || expected.endsWith(`/${relative}"`),
    )
  )
    return false;
  const interpreters = [
    "{{PYTHON_CMD}}",
    getPythonCommandForPlatform(),
    "py -3",
    "python3",
    "python",
  ];
  const prefix = interpreters.find((item) => expected.startsWith(`${item} `));
  if (!prefix) return false;
  const suffix = expected.slice(prefix.length);
  return interpreters.some(
    (item) => item !== "{{PYTHON_CMD}}" && command === item + suffix,
  );
}

function isOwnedEntry(
  value: unknown,
  expectedValue: unknown,
  deletedPaths: readonly string[],
): boolean {
  const entry = object(value);
  const expected = object(expectedValue);
  if (!entry || !expected) return false;
  // Unknown entry fields may contain user configuration; leave that entry intact.
  if (Object.keys(entry).some((key) => !Object.hasOwn(expected, key)))
    return false;
  for (const key of Object.keys(entry)) {
    if (
      !["command", "bash", "powershell"].includes(key) &&
      entry[key] !== expected[key]
    )
      return false;
  }
  const commands = ["command", "bash", "powershell"].filter(
    (key) => Object.hasOwn(entry, key) || Object.hasOwn(expected, key),
  );
  return (
    commands.length > 0 &&
    commands.every((key) =>
      isOwnedCommand(entry[key], expected[key], deletedPaths),
    )
  );
}

/**
 * Remove only emitted registrations in the same event and matcher. Collapse
 * containers only when this call removed their last entry; preserve empty user
 * containers and unknown wrapper fields. ZCode wraps events in hooks.events.
 */
export function scrubHooksJson(
  content: string,
  deletedPaths: readonly string[],
  mode: "nested" | "flat" | "zcode",
  ownedConfig: string,
): ScrubResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    // Malformed JSON — leave it untouched, caller will skip.
    return { content, fullyEmpty: false };
  }

  const root = object(parsed);
  if (!root) return { content, fullyEmpty: false };
  const owned = object(JSON.parse(ownedConfig));
  if (!owned) throw new Error("Invalid managed hook template");
  let changed = false;
  let eventsChanged = false;
  if (isOwnedEntry(root.statusLine, owned.statusLine, deletedPaths)) {
    delete root.statusLine;
    changed = true;
  }
  const hooks = object(root.hooks);
  const ownedHooks = object(owned.hooks);
  const events = mode === "zcode" ? object(hooks?.events) : hooks;
  const ownedEvents =
    mode === "zcode" ? object(ownedHooks?.events) : ownedHooks;

  for (const [eventName, candidates] of Object.entries(ownedEvents ?? {})) {
    const eventArr = events?.[eventName];
    if (!events || !Array.isArray(candidates)) continue;
    if (!Array.isArray(eventArr)) continue;

    const filteredEvent = eventArr.flatMap((entry: unknown) => {
      if (mode === "flat") {
        return candidates.some((candidate: unknown) =>
          isOwnedEntry(entry, candidate, deletedPaths),
        )
          ? []
          : [entry];
      }
      const block = object(entry);
      if (!block || !Array.isArray(block.hooks)) return [entry];
      const matching = candidates
        .map(object)
        .filter(
          (candidate) => candidate && candidate.matcher === block.matcher,
        );
      const inner = block.hooks;
      const remaining = inner.filter(
        (hook: unknown) =>
          !matching.some(
            (candidate) =>
              Array.isArray(candidate?.hooks) &&
              candidate.hooks.some((expected: unknown) =>
                isOwnedEntry(hook, expected, deletedPaths),
              ),
          ),
      );
      if (remaining.length === inner.length) return [entry];
      if (
        remaining.length === 0 &&
        Object.keys(block).every((key) => key === "hooks" || key === "matcher")
      )
        return [];
      return [{ ...block, hooks: remaining }];
    });
    if (
      filteredEvent.length === eventArr.length &&
      filteredEvent.every((entry, index) => entry === eventArr[index])
    )
      continue;
    changed = true;
    eventsChanged = true;
    if (filteredEvent.length === 0 && eventArr.length > 0) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete events[eventName];
    } else {
      events[eventName] = filteredEvent;
    }
  }
  if (!changed) return { content, fullyEmpty: Object.keys(root).length === 0 };
  if (eventsChanged && events && Object.keys(events).length === 0) {
    if (mode === "zcode" && hooks) {
      delete hooks.events;
      if (hooks.enabled === true && Object.keys(hooks).length === 1)
        delete hooks.enabled;
    }
    if (hooks && Object.keys(hooks).length === 0) delete root.hooks;
  }
  return jsonResult(content, root, true);
}

/**
 * Scrub `.opencode/package.json`:
 * - remove `dependencies["@opencode-ai/plugin"]`
 * - if `dependencies` ends up empty → drop the field
 * - fully empty when nothing is left in the object
 */
export function scrubOpencodePackageJson(content: string): ScrubResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { content, fullyEmpty: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { content, fullyEmpty: false };
  }

  const root = parsed as Record<string, unknown>;
  const deps = root.dependencies;
  const depsObj = object(deps);
  if (depsObj && Object.hasOwn(depsObj, "@opencode-ai/plugin")) {
    delete depsObj["@opencode-ai/plugin"];
    if (Object.keys(depsObj).length === 0) {
      delete root.dependencies;
    }
    return jsonResult(content, root, true);
  }
  return jsonResult(content, root, false);
}

/**
 * Trellis-specific values written by the Pi configurator.
 *
 * The `extensions`/`skills`/`prompts` arrays are paths relative to `.pi/`. We
 * remove the exact entries that the Pi configurator emits.
 */
const PI_TRELLIS_EXTENSION = "./extensions/trellis/index.ts";
const PI_TRELLIS_SKILLS = "./skills";
const PI_TRELLIS_PROMPTS = "./prompts";
const PI_SUBAGENTS_PACKAGE = "npm:pi-subagents";

function isTrellisPiEntry(value: unknown, target: string): boolean {
  return typeof value === "string" && value === target;
}

/**
 * Scrub `.pi/settings.json`:
 * - drop `enableSkillCommands` (trellis-flagged)
 * - remove trellis entries from `extensions`/`skills`/`prompts` arrays
 * - remove trellis-managed `packages["npm:pi-subagents"]` isolation override
 * - drop arrays that become empty
 */
export function scrubPiSettings(content: string): ScrubResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    return { content, fullyEmpty: false };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { content, fullyEmpty: false };
  }

  const root = parsed as Record<string, unknown>;
  let changed = false;
  if (root.enableSkillCommands === true) {
    delete root.enableSkillCommands;
    changed = true;
  }

  const arrayCleanups: [string, string][] = [
    ["extensions", PI_TRELLIS_EXTENSION],
    ["skills", PI_TRELLIS_SKILLS],
    ["prompts", PI_TRELLIS_PROMPTS],
  ];
  for (const [key, target] of arrayCleanups) {
    const arr = root[key];
    if (!Array.isArray(arr)) continue;
    const filtered = arr.filter((v) => !isTrellisPiEntry(v, target));
    if (filtered.length === arr.length) continue;
    changed = true;
    if (filtered.length === 0) {
      // eslint-disable-next-line @typescript-eslint/no-dynamic-delete
      delete root[key];
    } else {
      root[key] = filtered;
    }
  }

  const packagesValue = root.packages;
  if (Array.isArray(packagesValue)) {
    const filtered = packagesValue.filter((entry) => {
      if (
        entry !== null &&
        typeof entry === "object" &&
        !Array.isArray(entry)
      ) {
        const obj = entry as Record<string, unknown>;
        return (
          obj.source !== PI_SUBAGENTS_PACKAGE ||
          Object.entries(obj).some(
            ([key, value]) =>
              key !== "source" &&
              (!["extensions", "skills", "prompts", "themes"].includes(key) ||
                !Array.isArray(value) ||
                value.length !== 0),
          )
        );
      }
      // String entries — keep unless they exactly match the package name
      return entry !== PI_SUBAGENTS_PACKAGE;
    });
    if (filtered.length !== packagesValue.length) {
      changed = true;
      if (filtered.length === 0) {
        delete root.packages;
      } else {
        root.packages = filtered;
      }
    }
  }
  return jsonResult(content, root, changed);
}

export function scrubManagedMarkdownBlock(
  content: string,
  startMarker: string,
  endMarker: string,
): ScrubResult {
  const block = managedBlock(content, startMarker, endMarker);
  if (!block) {
    return { content, fullyEmpty: false };
  }

  const start = content.indexOf(startMarker);
  const normalized =
    content.slice(0, start) + content.slice(start + block.length);

  return {
    content: normalized,
    fullyEmpty: normalized.trim().length === 0,
  };
}
