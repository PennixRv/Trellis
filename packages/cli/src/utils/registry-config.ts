import fs from "node:fs";
import { isMap, isScalar, stringify } from "yaml";
import { writeFileAtomic } from "./atomic-write.js";
import { readProjectConfig, parseProjectConfig } from "./project-config.js";
import { toPosix } from "./posix.js";

export interface SpecRegistryConfig {
  source: string;
  template?: string;
}

export function loadSpecRegistryConfig(cwd: string): SpecRegistryConfig | null {
  const { document } = readProjectConfig(cwd);
  const source = document.getIn(["registry", "spec", "source"]);
  const template = document.getIn(["registry", "spec", "template"]);
  if (source === undefined) return null;
  if (
    typeof source !== "string" ||
    !source ||
    (template !== undefined && typeof template !== "string")
  )
    throw new Error("Invalid registry.spec configuration");
  return { source, ...(template ? { template } : {}) };
}

export function writeSpecRegistryConfig(
  cwd: string,
  config: SpecRegistryConfig,
): void {
  const { file, content } = readProjectConfig(cwd);
  if (content === null) throw new Error("Missing project configuration");
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const source = toPosix(config.source);
  const spec = {
    source,
    ...(config.template ? { template: config.template } : {}),
  };
  let next = content;
  const document = parseProjectConfig(content);
  const registry = document.get("registry", true);
  const current = document.getIn(["registry", "spec"], true);
  if (registry !== undefined && !isMap(registry))
    throw new Error("Invalid registry mapping");
  if (current !== undefined && !isMap(current))
    throw new Error("Invalid registry.spec mapping");
  const parent = current ?? registry ?? document.contents;
  const values = current ? spec : registry ? { spec } : { registry: { spec } };
  const missing: Record<string, unknown> = {};
  const edits: { start: number; end: number; text: string }[] = [];
  for (const [key, value] of Object.entries(values)) {
    const node = isMap(parent) ? parent.get(key, true) : undefined;
    if (node === undefined) {
      missing[key] = value;
      continue;
    }
    if (!isScalar(node) || !node.range || node.anchor || node.tag)
      throw new Error(`Cannot safely update registry.spec.${key}`);
    edits.push({
      start: node.range[0],
      end: node.range[1],
      text: stringify(value, { lineWidth: 0 }).trimEnd(),
    });
  }
  if (isMap(current) && !config.template && current.has("template")) {
    const key = current.items.find(
      (pair) => isScalar(pair.key) && pair.key.value === "template",
    )?.key;
    const value = current.get("template", true);
    if (
      !isScalar(key) ||
      !key.range ||
      !isScalar(value) ||
      !value.range ||
      current.flow
    )
      throw new Error("Cannot safely remove registry.spec.template");
    edits.push({ start: key.range[0], end: value.range[1], text: "" });
  }
  if (Object.keys(missing).length) {
    if (isMap(parent) && parent.flow && parent.range) {
      const offset = parent.range[1] - 1;
      const fields = stringify(missing, {
        collectionStyle: "flow",
        lineWidth: 0,
      })
        .trim()
        .slice(1, -1)
        .trim();
      edits.push({
        start: offset,
        end: offset,
        text: (parent.items.length ? ", " : "") + fields,
      });
    } else {
      if (isMap(parent) && !parent.range)
        throw new Error("Missing registry mapping range");
      const offset = parent?.range?.[2] ?? document.range[1];
      const indent = isMap(parent)
        ? (content.slice(0, parent.range?.[0]).split("\n").pop() ?? "")
        : "";
      const fields = stringify(missing, { lineWidth: 0 })
        .trimEnd()
        .split("\n")
        .map((line) => indent + line)
        .join(newline);
      const prefix = offset && content[offset - 1] !== "\n" ? newline : "";
      edits.push({
        start: offset,
        end: offset,
        text: prefix + fields + newline,
      });
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start))
    next = next.slice(0, edit.start) + edit.text + next.slice(edit.end);
  const parsed = parseProjectConfig(next);
  if (
    parsed.getIn(["registry", "spec", "source"]) !== source ||
    parsed.getIn(["registry", "spec", "template"]) !== spec.template ||
    readProjectConfig(cwd).content !== content
  )
    throw new Error("Cannot verify registry.spec configuration");
  if (next !== content) writeFileAtomic(file, next, fs.statSync(file).mode);
  if (readProjectConfig(cwd).content !== next)
    throw new Error("Registry configuration readback failed");
}
