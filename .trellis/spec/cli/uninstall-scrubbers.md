---
name: uninstall-scrubbers
description: Pure scrubber contract for structured config files (settings.json, hooks.json, package.json, config.toml)
paths:
  - packages/cli/src/commands/uninstall.ts
  - packages/cli/src/utils/uninstall-scrubbers.ts
---
# Uninstall Scrubbers

How `trellis uninstall` performs **paragraph-level deletion** on structured config files (`settings.json`, `hooks.json`, `config.toml`, `package.json`) so that Trellis-emitted fields are removed while user-added neighbors stay intact.

The scrubbers live in `utils/uninstall-scrubbers.ts`. They are pure functions — they do no I/O, take a file's content as input, and return new content plus a `fullyEmpty` flag. Shared dispatch/planning lives in `utils/managed-removal.ts`; `commands/uninstall.ts:uninstall` retains permanent-removal UX and execution policy (see `commands-uninstall.md`).

---

## Overview

### Why paragraph-level, not whole-file delete

Most files Trellis writes are opaque (`.py`, `.md`, `.ts`) — `trellis uninstall` `unlink`s them outright. But a handful of platform config files are **shared** with the user:

| File | What's shared |
|------|----------------|
| `.claude/settings.json` | Trellis writes the `hooks` block and may opt in its status-line command; user may have set `env`, `model`, `permissions`, `version`, or another status line |
| `.cursor/hooks.json` | Same idea, but a flat schema |
| `.opencode/package.json` | Trellis adds `dependencies["@opencode-ai/plugin"]`; user may have other deps |
| `.pi/settings.json` | Trellis adds `enableSkillCommands` plus entries in `extensions`/`skills`/`prompts` arrays; user may have entries of their own |
| `.codex/config.toml` | The separately attributed Trellis prefix may precede arbitrary user TOML; removal uses `codex-config-ownership.ts`, not a line scrubber |
| `.codex/hooks.json`, `.gemini/settings.json`, `.factory/settings.json`, `.codebuddy/settings.json`, `.qoder/settings.json`, `.trae/hooks.json`, `.github/copilot/hooks.json` | Same hooks-block pattern as `.claude/settings.json` (sometimes flat, sometimes nested) |
| `.zcode/config.json` | Nested registrations live under `hooks.events`; `hooks.enabled`, unknown wrapper fields and other project settings must be preserved unless the native wrapper alone becomes empty |

If `uninstall` simply `rm`-ed these files, the user would lose their own config. If it **left** them alone, the dangling Trellis hook entries would point at deleted scripts and the platform would error on the next session.

The scrubbers walk each file's structure, drop only the Trellis-known parts, and report whether anything meaningful remains.

### Contract with the caller

The caller (`utils/managed-removal.ts:buildManagedRemovalPlan`) is responsible for:

- Reading the file off disk and passing its raw text to the scrubber.
- Comparing `fullyEmpty` from the result: if `true`, the file is queued for deletion; if `false`, the new content is written back.
- Identifying *which* paths count as "deleted by this uninstall" (passed in to hooks-shaped scrubbers as `deletedPaths`). This is the full list of POSIX paths from `.trellis/.template-hashes.json`.

Scrubbers themselves never touch the filesystem. They never log. They return.

---

## Scrubber interface

All scrubbers share a result shape:

```ts
interface ScrubResult {
  content: string;     // post-scrub text to write back
  fullyEmpty: boolean; // true → caller should delete the file instead of writing
}
```

Two distinct signatures depending on whether the scrubber needs to know the uninstall delete-set:

| Signature | Used by |
|-----------|---------|
| `(content: string, deletedPaths: readonly string[], mode: "nested" \| "flat" \| "zcode", ownedConfig: string) → ScrubResult` | `utils/uninstall-scrubbers.ts:scrubHooksJson` |
| `(content: string) → ScrubResult` | `utils/uninstall-scrubbers.ts:scrubOpencodePackageJson`, `:scrubPiSettings` |

Hooks-JSON scrubbers require both the exact script delete-set and emitted registration metadata. `managed-removal.ts:managedHookConfig` derives current registrations from the platform registry, includes the opt-in Claude status line through its existing emitter, and adds the exact historical registrations in `migrations/retired-native-paths.ts`. Retirement uses only the historical subset. A script name alone is not ownership evidence.

### Universal invariants

Every scrubber holds the following:

- **Input may be malformed** — if `JSON.parse` (or equivalent) throws, return `{ content, fullyEmpty: false }`. The caller's outer flow then writes the file back unchanged. We never half-rewrite.
- **Input may have unexpected shape** — if the parsed root isn't a plain object, return `{ content, fullyEmpty: false }`. Same reasoning.
- **No change preserves bytes** — JSON scrubbers return original text when no owned value was removed. A real edit re-`stringify`s with 2-space indent and a trailing newline while preserving the original LF or CRLF style. Unrelated empty arrays and objects remain.
- **Structured parse failures preserve input** — JSON/TOML scrubbers surface "I couldn't scrub this" via `fullyEmpty: false` plus original `content`. Managed Markdown is stricter: malformed, duplicate, reversed or recognizably nested owner markers throw before mutation. A legal Markdown scrub removes exactly its own interval without normalizing foreign bytes or whitespace.
- **No side effects** — no `fs.*`, no `console.*`, no network. Pure function.
- **Idempotent** — running a scrubber on its own output must yield byte-identical content.

---

## Per-platform scrubbers

### `utils/uninstall-scrubbers.ts:scrubHooksJson`

Scrubs only the platform's emitted `hooks` registrations. The function takes a `mode` selector:

| Mode | Files | Schema |
|------|-------|--------|
| `"nested"` | `.claude/settings.json`, `.gemini/settings.json`, `.factory/settings.json`, `.codebuddy/settings.json`, `.qoder/settings.json`, `.codex/hooks.json`, `.trae/hooks.json` | `hooks.{Event}.[ {matcher?, hooks: [ {command, ...} ]} ]` |
| `"flat"` | `.cursor/hooks.json`, `.github/copilot/hooks.json` | `hooks.{Event}.[ {command, ...} ]` |
| `"zcode"` | `.zcode/config.json` | `hooks.events.{Event}.[ {matcher?, hooks: [ {command, ...} ]} ]` |

Algorithm:

1. Match the exact event, matcher and emitted command, including launcher arguments, quoted project prefix and all provided shell fields. The emitted script must be in `deletedPaths`.
2. Accept the existing Python launcher forms (`python3`, `python`, `py -3`) and the currently selected launcher; do not interpret arbitrary shell syntax, path suffixes or wrappers.
3. Preserve entries with unknown fields, changed command types or user commands. Preserve matcher-block metadata even if its owned hooks were removed.
4. Collapse a block or event only when this call removed its last entry. Never remove a previously empty user container merely because it is empty.
5. For ZCode, collapse `hooks.events` only after its last event was removed; remove the native `enabled: true` only when it is the remaining wrapper field. Preserve an explicit false value and unknown fields.
6. `fullyEmpty` is true iff `Object.keys(root).length === 0`.

User-defined keys outside `hooks` (`env`, `model`, `permissions`, `version`) are preserved verbatim — only the Trellis-claimed `hooks` subtree is touched.

#### Script paths alone do not establish ownership

A user-written hook such as

```json
{ "command": "echo 'see .claude/hooks/session-start.py for context'" }
```

must remain. The same applies to `echo ready && python3 .claude/hooks/session-start.py`, absolute-path variants, extra user arguments and the same script registered under another event or matcher. These are not exact emitted registrations.

#### Command field fallback

Copilot's flat schema uses dual `bash`/`powershell` fields for some events. Every emitted command field must match. If either shell command is user-owned, preserve the entire entry.

### `utils/uninstall-scrubbers.ts:scrubOpencodePackageJson`

Scrubs `.opencode/package.json`:

1. Delete the exact `dependencies["@opencode-ai/plugin"]` key when present.
2. Drop `dependencies` only if that deletion removed its final key. Preserve a preexisting empty map.
3. `fullyEmpty` iff the resulting root object has no keys.

This is the simplest scrubber: only one field to touch, and the rest of `package.json` (name, version, scripts, devDeps, …) is user-owned.

### `utils/uninstall-scrubbers.ts:scrubPiSettings`

Scrubs `.pi/settings.json`:

1. Drop the emitted `enableSkillCommands: true`; preserve an explicit false value.
2. Filter three arrays for the Trellis-emitted entries (exact string match):
   - `extensions` — remove `"./extensions/trellis/index.ts"`
   - `skills` — remove `"./skills"`
   - `prompts` — remove `"./prompts"`
3. Remove the exact historical `npm:pi-subagents` package entry. Drop an array key only when this call removed its final owned entry; preserve preexisting empty arrays.
4. `fullyEmpty` iff the root has no keys.

Constants `PI_TRELLIS_EXTENSION`, `PI_TRELLIS_SKILLS`, `PI_TRELLIS_PROMPTS` in `utils/uninstall-scrubbers.ts` define the exact strings the Pi configurator emits. If the configurator changes the path emitted, this scrubber must change in lockstep — there is no shared source of truth across the two halves.

### Codex TOML ownership is a separate path

`managed-removal.ts` calls `ownedCodexConfig` and `stripCodexConfigPrefix` from `codex-config-ownership.ts`. Only the exact marker-delimited, receipt-attributed prefix (or the explicitly recognized pristine legacy seed) may be removed. Preserve suffix bytes and restore their `[agents]` scope when necessary.

Matching user assignments, comments or a whole-file hash do not authorize line deletion. Both uninstall and ablation preserve an unattributed Codex config with a diagnostic. The unused line-allowlist scrubber was removed instead of reconnecting it to production.

---

## Marker block format

Scrubbers identify Trellis content via three distinct mechanisms — there is no single uniform marker syntax.

| Mechanism | Used by | Example |
|-----------|---------|---------|
| **Exact emitted event/matcher/command**, intersected with `deletedPaths` | `scrubHooksJson` | The native `SessionStart`/`startup` registration matches only its emitted invocation |
| **Exact string match** against hard-coded constants | `scrubOpencodePackageJson`, `scrubPiSettings` | `"./skills"` in a Pi `skills` array, `"@opencode-ai/plugin"` as a dep key |
| **Attributed prefix** | `codex-config-ownership.ts` | Exact marked prefix plus its ownership receipt; user suffix remains byte-identical |

### Match the file's native ownership format

JSON registrations use emitted event/matcher/command metadata. Codex TOML uses the existing `# TRELLIS:CODEX-CONFIG:START` / `# TRELLIS:CODEX-CONFIG:END` prefix and receipt. Managed Markdown uses its existing owner markers. Do not replace these separate contracts with a generic parser or infer ownership from a matching user value.

### Legacy compatibility

Current Hook metadata follows the native platform templates. Historical native-role registrations are explicitly recorded in `retired-native-paths.ts` with their original events, matchers and launcher arguments. Do not broaden old registration matching to unknown user commands. Pi's historical `npm:pi-subagents` entry remains an exact-match cleanup.

---

## Hash gate

Scrubbers themselves are **not hash-gated**. Decisions about whether a file may be touched at all are upstream:

- `utils/managed-removal.ts:buildManagedRemovalPlan` only considers manifest-listed files. Files outside the manifest are never seen by any scrubber.
- Opaque manifest-listed assets are removed whether or not locally modified. Mixed files keep their own field/block ownership boundaries.
- `--force` does not exist on `uninstall`; the only flags are `--yes` (skip prompt) and `--dry-run` (plan only).

Codex TOML is the explicit exception: its prefix receipt is required in both removal paths. Update retains its separate modification and `safe-file-delete` hash gates; do not weaken either contract to reuse a scrubber.

---

## Boundaries

Scrubbers MUST NOT:

- Read or write the filesystem. Planning and execution own I/O; `managedHookConfig` obtains trusted emitter metadata before the pure scrubber runs.
- Log. The orchestrator owns user-visible output.
- Touch any file beyond the one passed in. No git ops, no template fetches, no other-file writes.
- Couple to other platforms. Each scrubber is self-contained: changing `scrubPiSettings` MUST NOT alter the behavior of any other scrubber.
- Decide whether a file is deletable. They report `fullyEmpty`; the caller decides what to do with that bit.
- Partially parse or rewrite malformed user JSON. Return `{ content, fullyEmpty: false }`. Invalid trusted emitter metadata is an error; malformed managed Markdown markers also throw.

Scrubbers ARE allowed to:

- Re-canonicalize JSON only after a real owned edit, preserving LF/CRLF.
- Delete a now-empty owned container only when this call removed its last child.

---

## Common pitfalls

### Configurator emits a new path; scrubber doesn't know

**Symptom**: `trellis uninstall` leaves stale Trellis fields because historical registration metadata or Pi's exact string constants no longer match the emitted form.

**Cause**: current Hook registrations derive from the platform registry, but historical forms and Pi's exact constants need explicit maintenance.

**Fix**: any PR that changes a configurator's emitted path / field name / comment phrasing in a scrubber-targeted file MUST update the matching scrubber in the same commit. Add a regression test that round-trips configure → scrub → assert empty.

### Marker block partially edited by user

An edited or malformed Codex prefix has no valid ownership proof and remains intact. Resolve its ownership explicitly; do not delete matching assignment or comment lines as a fallback.

### Hook command with trailing args

An extra user argument changes the emitted invocation and must be preserved. If a future native emitter adds arguments, update its script-ownership extraction and exact historical metadata with regression coverage. Do not introduce a permissive shell parser or match every occurrence of the script name.

### Nested marker / duplicate matcher block

**Symptom**: A platform's `hooks.{Event}` array contains two matcher blocks that both target Trellis. After scrubbing, both should be removed.

**Mitigation**: `scrubHooksJson` already filters per-entry independently. Duplicate Trellis entries are handled correctly. Nested-within-nested is not a real shape any platform emits — the schema is exactly two levels deep — but the scrubber's per-entry filter wouldn't blow up either; it just wouldn't recurse further.

### External tool rewrites the file before uninstall

**Symptom**: A user's editor or formatter changed the attributed `.codex/config.toml` prefix. The ownership receipt no longer matches.

**Mitigation**: preserve the unproven prefix and diagnose ownership. Reinitialization is not permission to overwrite the user's mixed config. JSON changes are compared semantically by the scrubber, and the executor still rechecks the original file text before mutation.

### Caller forgets to pass `deletedPaths`

**Symptom**: Hooks-JSON scrubber preserves all hook entries because the `deletedPaths` argument is empty.

**Mitigation**: TypeScript catches this — `scrubHooksJson` requires the argument. The plumbing in `utils/managed-removal.ts:buildManagedRemovalPlan` constructs `deletedPaths` from `Object.keys(hashes)` so every manifest entry is in the list. If a hook command refers to a script that is NOT in the manifest, we deliberately leave the entry alone (it might be user-added, even if it points at a Trellis-shaped path).

### Scrubber called on a file outside the manifest

**Symptom**: not a real symptom — `utils/managed-removal.ts:buildManagedRemovalPlan` only dispatches to scrubbers for paths that appear both in `.template-hashes.json` AND in `buildStructuredFileSpecs`. Files outside the manifest are never scrubbed.

**Rule**: do not bypass this gate. Adding "scrub any file with this shape" logic outside the manifest gate would risk modifying user files Trellis never wrote.

---

## Test conventions

Tests for scrubbers live alongside the implementation as pure-function tests — no `tmp` directories, no filesystem. Each scrubber test follows this shape:

1. **Fixture** — a string literal of the file content (with a Trellis section + a user-owned section).
2. **Call** — invoke the scrubber directly.
3. **Assert** — Trellis section is gone, user section is intact, `fullyEmpty` matches expectation.

### Required test cases per scrubber

| Case | What to assert |
|------|----------------|
| Pure Trellis content | After scrub, `fullyEmpty === true` |
| Mixed Trellis + user content | After scrub, `fullyEmpty === false`; user content survives byte-for-byte (modulo JSON re-pretty-print) |
| User-only content | Original bytes and `fullyEmpty === false` |
| Empty JSON object | `fullyEmpty === true`; an empty string is malformed JSON and remains untouched |
| Malformed input (broken JSON / weird shape) | Returns original content with `fullyEmpty: false` — never throws |
| Idempotency | `scrub(scrub(x)).content === scrub(x).content` |

### Scrubber-specific cases

- `scrubHooksJson`:
  - User wrappers, absolute script paths, extra arguments and wrong event/matcher registrations → preserved.
  - Hook entry with `bash` field instead of `command` (Copilot flat schema) → still matched.
  - Multiple deleted paths in `deletedPaths` → all matching entries dropped in one pass.
  - All modes (`"nested"`, `"flat"`, `"zcode"`) covered separately.
  - Unrelated empty arrays/objects, unknown fields, LF/CRLF and no-change byte identity.
  - Copilot's differing Bash and PowerShell fields → entire entry preserved.
  - Exact Trellis Claude `statusLine` command → removed; user-owned status-line command → preserved.
- Codex ownership through the actual removal planner:
  - Valid attributed prefix removed; suffix bytes and `[agents]` scope preserved.
  - Unmarked user values remain even when equal to template assignments.
  - A whole-file receipt does not authorize an unmarked mixed file.
- `scrubPiSettings`:
  - User has their own entry in `extensions`/`skills`/`prompts` → kept; only Trellis entries removed.
- `scrubOpencodePackageJson`:
  - User has other dev/runtime deps → kept.

### Cross-cutting integration test

`commands/uninstall.ts` integration tests should cover the **full** init → uninstall round-trip per platform: confirm that after `init({ <platform>: true })` followed by `uninstall({ yes: true })`, the platform config dir is either gone (if Trellis was the only writer) or contains only the user's pre-existing content. This catches regressions where a configurator change isn't mirrored in a scrubber update.

---

## Reference

Source: `packages/cli/src/utils/uninstall-scrubbers.ts`

Caller: `packages/cli/src/utils/managed-removal.ts` (`buildStructuredFileSpecs`, `buildManagedRemovalPlan`)

Related specs:
- `commands-uninstall.md` — orchestration, plan-render-execute flow, prompts
- `migrations.md` — `safe-file-delete` and hash-gated removal during `update`
- `platform-integration.md` — the configurator side: where each scrubber-targeted file is emitted

---

## Potential TODOs surfaced while reading

- The Pi exact-string constants (`PI_TRELLIS_EXTENSION`, `PI_TRELLIS_SKILLS`, `PI_TRELLIS_PROMPTS`) duplicate values that live in the Pi configurator. A shared module exporting these would prevent drift; today they are independently hard-coded in two places.
