/**
 * Resolve a list of `--file` / `--jsonl` specs into the concatenated context
 * task reference content, separate from the teammate's stable role instructions.
 *
 * --file <path-or-glob>     direct file inclusion within permitted glob roots
 * --jsonl <path>            parse a Trellis jsonl manifest where each line is
 *                           {"file": "<path>", "reason": "<why>"} and include
 *                           each referenced file (reason becomes part of header)
 *
 * All paths are resolved relative to `cwd` (the spawn caller's cwd).
 * Missing optional inline files are skipped with a warning. Malformed manifest
 * declarations and unavailable required/on-demand files fail construction.
 * Each block is delimited with a header so the model can attribute content
 * to its source file.
 */

import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

interface ContextBlock {
  path: string; // display path (relative to cwd if possible)
  source: "file" | "jsonl";
  reason?: string;
  content: string;
  delivery?: "inline" | "required" | "on-demand";
}

const MAX_PER_FILE_BYTES = 1_000_000; // 1MB hard cap per file
const WARN_PER_FILE_BYTES = 200_000; // stderr warn at 200KB
const WARN_TOTAL_BYTES = 500_000; // stderr warn when assembled context > 500KB

/**
 * True when `real` is `root` itself or a descendant of `root`.
 */
function isUnderRoot(real: string, root: string): boolean {
  return real === root || real.startsWith(root + path.sep);
}

/**
 * Path-traversal guard: resolve `target` and `cwd` to realpaths and
 * verify `target` is `cwd` or a descendant, OR under one of `trustedRoots`
 * (see `context-trust.ts`). Refuses absolute paths outside cwd/trusted
 * roots, `..`-escapes, and symlinks pointing outside.
 *
 * Returns the resolved realpath, or null if blocked (with stderr warning).
 */
function jailedRealpath(
  target: string,
  cwd: string,
  trustedRoots: string[] = [],
): string | null {
  const cwdReal = fs.realpathSync(cwd);
  let real: string;
  try {
    real = fs.realpathSync(target);
  } catch {
    // Target doesn't exist — fall back to the lexical resolution. The
    // existence check happens later; we just need to ensure the lexical
    // form is inside the jail.
    real = path.resolve(target);
  }
  if (
    !isUnderRoot(real, cwdReal) &&
    !trustedRoots.some((root) => isUnderRoot(real, root))
  ) {
    process.stderr.write(
      `[teamwork spawn] context path escapes cwd, refusing: ${path.relative(cwd, target) || target} ` +
        `(add its real directory to teamwork.trusted_context_dirs in .trellis/config.yaml to allow)\n`,
    );
    return null;
  }
  return real;
}

/** Strip control characters that would break header lines in the system prompt. */
function safeHeader(s: string): string {
  // eslint-disable-next-line no-control-regex
  return s.replace(/[\r\n\x00-\x08\x0b-\x1f\x7f]/g, " ");
}

export interface AssembledContext {
  /** Existing frozen-context digest, derived from the same captured source bytes. */
  digest: string;
  /** Composed prompt body for `# CONTEXT FILES` (or "" if nothing loaded). */
  prompt: string;
  /** Relative paths of every file actually injected — surfaced on `spawned`. */
  paths: string[];
  /** Relative paths of every `--jsonl` manifest processed (regardless of
   *  whether the manifest yielded any entries) — surfaced on `spawned`
   *  so users can see "I passed --jsonl X but the manifest was empty". */
  manifests: string[];
}

export function assembleContext(
  cwd: string,
  files: string[] = [],
  jsonls: string[] = [],
  trustedRoots: string[] = [],
): AssembledContext {
  const blocks: ContextBlock[] = [];
  const manifestPaths: string[] = [];
  const manifestSources: string[][] = [];

  for (const spec of files) {
    for (const resolved of expandGlob(cwd, spec, trustedRoots)) {
      const jailed = jailedRealpath(resolved, cwd, trustedRoots);
      if (!jailed) continue;
      const block = readFileBlock(jailed, cwd, "file", undefined, trustedRoots);
      if (block) blocks.push(block);
    }
  }

  for (const jsonlPath of jsonls) {
    const jailedJsonl = jailedRealpath(
      path.resolve(cwd, jsonlPath),
      cwd,
      trustedRoots,
    );
    if (!jailedJsonl) continue;
    if (!fs.existsSync(jailedJsonl)) {
      process.stderr.write(
        `[teamwork spawn] --jsonl: file not found, skipping: ${jsonlPath}\n`,
      );
      continue;
    }
    // Record the manifest path BEFORE consuming entries, so the spawned
    // event reflects "user passed this manifest" even if it's empty.
    manifestPaths.push(path.relative(cwd, jailedJsonl) || jsonlPath);
    const manifest = readContextText(jailedJsonl, cwd, trustedRoots);
    for (const [index, line] of manifest.split("\n").entries()) {
      const t = line.trim();
      if (!t) continue;
      const invalid = (): Error =>
        new Error(`invalid context declaration in ${jsonlPath}:${index + 1}`);
      let parsed: unknown;
      try {
        parsed = JSON.parse(t) as unknown;
      } catch {
        throw invalid();
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
        throw invalid();
      const obj = parsed as Record<string, unknown>;
      if (obj._example === true) continue;
      if (
        obj._example !== undefined ||
        typeof obj.file !== "string" ||
        !obj.file.trim() ||
        obj.file.includes("\0") ||
        (obj.reason !== undefined && typeof obj.reason !== "string")
      )
        throw invalid();
      if (
        obj.delivery !== undefined &&
        (typeof obj.delivery !== "string" ||
          !["inline", "required", "on-demand"].includes(obj.delivery))
      )
        throw new Error(`invalid context delivery mode in ${jsonlPath}`);
      const delivery = obj.delivery as ContextBlock["delivery"];
      const jailed = jailedRealpath(
        path.resolve(cwd, obj.file),
        cwd,
        trustedRoots,
      );
      if (!jailed) {
        if (delivery && delivery !== "inline")
          throw new Error(
            `referenced context path is unavailable: ${obj.file}`,
          );
        continue;
      }
      const block = readFileBlock(
        jailed,
        cwd,
        "jsonl",
        obj.reason as string | undefined,
        trustedRoots,
      );
      if (block) blocks.push({ ...block, delivery });
      else if (delivery && delivery !== "inline")
        throw new Error(`referenced context file is unavailable: ${obj.file}`);
    }
    manifestSources.push([
      "manifest\0",
      path.relative(cwd, jailedJsonl) || jsonlPath,
      "\0",
      manifest,
    ]);
  }

  // Use Buffer.byteLength so multi-byte (CJK / emoji etc.) content isn't
  // undercounted. This measures UTF-8 bytes, not tokens or provider cost.
  const prompt = blocks.map(formatBlock).join("\n\n---\n\n");
  const totalBytes = Buffer.byteLength(prompt, "utf-8");
  if (totalBytes > WARN_TOTAL_BYTES) {
    process.stderr.write(
      `[teamwork spawn] warning: context is ${totalBytes} UTF-8 bytes (> ${WARN_TOTAL_BYTES} warning threshold) across ${blocks.length} files — large system prompt may exceed model context\n`,
    );
  }

  const digest = crypto.createHash("sha256");
  const sources = blocks
    .map((block) => [block.path, "\0", block.content])
    .concat(manifestSources);
  for (const [index, parts] of sources.entries()) {
    if (index > 0) digest.update("\0");
    for (const part of parts) digest.update(part);
  }
  return {
    digest: digest.digest("hex"),
    prompt,
    paths: blocks.map((b) => b.path),
    manifests: manifestPaths,
  };
}

/** Read the permitted source object once; consumers hash and decode these bytes. */
export function readContextBytes(
  filePath: string,
  cwd: string,
  trustedRoots: string[] = [],
  maxBytes = MAX_PER_FILE_BYTES,
): Buffer {
  const allowed = jailedRealpath(filePath, cwd, trustedRoots);
  if (!allowed)
    throw new Error(`context source is outside permitted roots: ${filePath}`);
  const fd = fs.openSync(
    allowed,
    fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK,
  );
  try {
    const before = fs.fstatSync(fd);
    if (!before.isFile() || before.size > maxBytes)
      throw new Error(
        `context source must be a regular file under ${maxBytes} bytes: ${filePath}`,
      );
    const current = fs.lstatSync(allowed);
    if (
      !current.isFile() ||
      current.dev !== before.dev ||
      current.ino !== before.ino ||
      fs.realpathSync(allowed) !== allowed
    )
      throw new Error(`context source changed before reading: ${filePath}`);
    const raw = Buffer.alloc(before.size + 1);
    let count = 0;
    while (count < raw.length) {
      const read = fs.readSync(fd, raw, count, raw.length - count, count);
      if (!read) break;
      count += read;
    }
    const after = fs.fstatSync(fd);
    const bound = fs.lstatSync(allowed);
    if (
      count !== before.size ||
      after.size !== before.size ||
      after.mtimeMs !== before.mtimeMs ||
      after.ctimeMs !== before.ctimeMs ||
      !bound.isFile() ||
      bound.dev !== before.dev ||
      bound.ino !== before.ino ||
      fs.realpathSync(allowed) !== allowed
    )
      throw new Error(`context source changed during reading: ${filePath}`);
    return raw.subarray(0, count);
  } finally {
    fs.closeSync(fd);
  }
}

export function readContextText(
  filePath: string,
  cwd: string,
  trustedRoots: string[] = [],
  maxBytes = MAX_PER_FILE_BYTES,
): string {
  return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
    readContextBytes(filePath, cwd, trustedRoots, maxBytes),
  );
}

/**
 * Minimal glob matcher. Supports:
 *   foo/bar.md         — literal path
 *   foo/* .md          — single segment wildcard within a directory
 *   foo/** /*.md       — recursive subtree
 *   foo/** /*.md       — recursive subtree
 *
 * Doesn't aim for full POSIX semantics — `?`, `{a,b}`, character classes etc.
 * are out of scope for MVP. Quoting passes the literal pattern from shell.
 */
function expandGlob(
  cwd: string,
  spec: string,
  trustedRoots: string[],
): string[] {
  if (!/[*?[]/.test(spec)) {
    return [path.resolve(cwd, spec)];
  }
  // Split into static prefix + glob segments
  const segments = spec.split(/[\\/]/).filter(Boolean);
  let baseDir = path.isAbsolute(spec) ? path.parse(spec).root : cwd;
  let i = 0;
  while (i < segments.length && !/[*?[]/.test(segments[i])) {
    baseDir = path.resolve(baseDir, segments[i]);
    i++;
  }
  const globSegs = segments.slice(i);
  if (globSegs.length === 0) return [path.resolve(cwd, spec)];

  if (!fs.existsSync(baseDir)) {
    process.stderr.write(
      `[teamwork spawn] --file: glob base not found: ${path.relative(cwd, baseDir)}\n`,
    );
    return [];
  }

  const matches: string[] = [];
  const permitted = jailedRealpath(baseDir, cwd, trustedRoots);
  if (!permitted) return [];
  walkGlob(permitted, globSegs, matches, cwd, trustedRoots);
  if (matches.length === 0) {
    process.stderr.write(
      `[teamwork spawn] --file: glob matched no files: ${spec}\n`,
    );
  }
  return matches;
}

function walkGlob(
  dir: string,
  segs: string[],
  out: string[],
  cwd: string,
  trustedRoots: string[],
): void {
  if (segs.length === 0) return;
  const permitted = jailedRealpath(dir, cwd, trustedRoots);
  if (!permitted) return;
  const [head, ...rest] = segs;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(permitted, { withFileTypes: true });
  } catch {
    return;
  }

  if (head === "**") {
    // ** matches zero or more directories.
    // Zero case: try matching `rest` from current dir.
    if (rest.length > 0) walkGlob(permitted, rest, out, cwd, trustedRoots);
    // Recurse into subdirs with ** still in front.
    for (const e of entries) {
      if (e.isDirectory()) {
        walkGlob(path.join(permitted, e.name), segs, out, cwd, trustedRoots);
      }
    }
    return;
  }

  const re = segmentToRegex(head);
  for (const e of entries) {
    if (!re.test(e.name)) continue;
    const child = path.join(permitted, e.name);
    if (rest.length === 0) {
      if (e.isFile()) out.push(child);
    } else if (e.isDirectory()) {
      walkGlob(child, rest, out, cwd, trustedRoots);
    }
  }
}

function segmentToRegex(seg: string): RegExp {
  let re = "^";
  for (const ch of seg) {
    if (ch === "*") re += "[^/]*";
    else if (ch === "?") re += "[^/]";
    else if (".+()|^$\\{}[]".includes(ch)) re += "\\" + ch;
    else re += ch;
  }
  return new RegExp(re + "$");
}

function readFileBlock(
  absPath: string,
  cwd: string,
  source: "file" | "jsonl",
  reason?: string,
  trustedRoots: string[] = [],
): ContextBlock | null {
  if (!fs.existsSync(absPath)) {
    process.stderr.write(
      `[teamwork spawn] --${source}: file not found, skipping: ${path.relative(cwd, absPath)}\n`,
    );
    return null;
  }
  // lstat first: if it's a symlink, the realpath inside jailedRealpath
  // has already verified the target stays inside cwd. Defense-in-depth:
  // explicitly note symlinks so we never read through one we didn't
  // realpath-check.
  let lstat: fs.Stats;
  try {
    lstat = fs.lstatSync(absPath);
  } catch {
    return null;
  }
  if (lstat.isSymbolicLink()) {
    // Should be impossible — jailedRealpath replaced absPath with the
    // resolved realpath. Defense-in-depth against a TOCTOU race: re-verify
    // containment (cwd or a trusted root) rather than trusting blindly.
    let real: string;
    try {
      real = fs.realpathSync(absPath);
    } catch {
      real = absPath;
    }
    const cwdReal = fs.realpathSync(cwd);
    if (
      !isUnderRoot(real, cwdReal) &&
      !trustedRoots.some((root) => isUnderRoot(real, root))
    ) {
      process.stderr.write(
        `[teamwork spawn] --${source}: refusing unresolved symlink: ${path.relative(cwd, absPath)}\n`,
      );
      return null;
    }
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;
  if (stat.size > MAX_PER_FILE_BYTES) {
    process.stderr.write(
      `[teamwork spawn] --${source}: file too large (${stat.size} bytes > ${MAX_PER_FILE_BYTES} bytes cap), skipping: ${path.relative(cwd, absPath)}\n`,
    );
    return null;
  }
  if (stat.size > WARN_PER_FILE_BYTES) {
    process.stderr.write(
      `[teamwork spawn] warning: large file (${stat.size} bytes) included: ${path.relative(cwd, absPath)}\n`,
    );
  }
  const content = readContextText(absPath, cwd, trustedRoots);
  return {
    path: path.relative(cwd, absPath),
    source,
    reason,
    content,
  };
}

function formatBlock(b: ContextBlock): string {
  const safePath = safeHeader(b.path);
  const safeReason = b.reason ? safeHeader(b.reason) : undefined;
  const header =
    b.source === "jsonl" && safeReason
      ? `# Context: ${safePath}\n# Reason: ${safeReason}`
      : `# Context: ${safePath}`;
  const sha256 = crypto.createHash("sha256").update(b.content).digest("hex");
  if (b.delivery && b.delivery !== "inline")
    return `${header}\nDelivery: ${b.delivery}; SHA-256: ${sha256}\n${b.delivery === "required" ? "工作前完整读取并核对版本，结果中说明读取限制。" : "需要时读取并核对版本。"} 文件内容未内联；无法读取或版本不匹配时报告阻断。`;
  return `${header}\nDelivery: inline; SHA-256: ${sha256}\n\n${b.content.trimEnd()}`;
}
