import fs from "node:fs";
import { isMap, isScalar, parseDocument, stringify, type Document } from "yaml";
import { assertSafeManagedPath } from "./managed-removal.js";
import { readManagedMarkdown } from "./managed-markdown.js";
import { writeFileAtomic } from "./atomic-write.js";

const relative = ".trellis/config.yaml";

export function parseProjectConfig(content: string): Document.Parsed {
  const document = parseDocument(content);
  if (document.errors.length > 0) {
    throw new Error(`Invalid ${relative}: ${document.errors[0]?.message}`);
  }
  if (document.contents !== null && !isMap(document.contents)) {
    throw new Error(`${relative} must contain a mapping`);
  }
  return document;
}

export function readProjectConfig(cwd: string): {
  file: string;
  content: string | null;
  document: Document.Parsed;
} {
  const file = assertSafeManagedPath(cwd, relative);
  const content = readManagedMarkdown(file);
  return { file, content, document: parseProjectConfig(content ?? "") };
}

/** Change one root scalar without serializing unrelated YAML text. */
export function patchProjectConfigScalar(
  content: string,
  key: string,
  value: string,
): string {
  const document = parseProjectConfig(content);
  const node = document.get(key, true);
  if (isScalar(node) && node.value === value) return content;
  const scalar = stringify(value, { lineWidth: 0 }).trimEnd();
  let next: string;
  if (node !== undefined) {
    if (!isScalar(node) || !node.range || node.anchor || node.tag) {
      throw new Error(`Cannot safely replace ${relative} field: ${key}`);
    }
    next =
      content.slice(0, node.range[0]) + scalar + content.slice(node.range[1]);
  } else {
    const offset = document.range[1];
    const newline = content.includes("\r\n") ? "\r\n" : "\n";
    const before = content.slice(0, offset);
    next =
      before +
      (before && !before.endsWith("\n") ? newline : "") +
      `${key}: ${scalar}${newline}` +
      content.slice(offset);
  }
  if (parseProjectConfig(next).get(key) !== value) {
    throw new Error(`Cannot verify ${relative} field: ${key}`);
  }
  return next;
}

export function writeProjectConfigScalar(
  cwd: string,
  key: string,
  value: string,
  createMissing = false,
): void {
  const snapshot = readProjectConfig(cwd);
  if (snapshot.content === null && !createMissing)
    throw new Error(`Missing ${relative}`);
  const next = patchProjectConfigScalar(snapshot.content ?? "", key, value);
  if (next === snapshot.content) return;
  if (readProjectConfig(cwd).content !== snapshot.content) {
    throw new Error(`${relative} changed before field update`);
  }
  writeFileAtomic(
    snapshot.file,
    next,
    snapshot.content === null ? undefined : fs.statSync(snapshot.file).mode,
    snapshot.content === null,
  );
  const written = readProjectConfig(cwd);
  if (written.content !== next || written.document.get(key) !== value) {
    throw new Error(`Failed to verify ${relative} field: ${key}`);
  }
}
