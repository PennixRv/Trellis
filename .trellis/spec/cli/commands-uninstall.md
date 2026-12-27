---
name: commands-uninstall
description: "Uninstall orchestration: plan composition, structured-file dispatch, execute phases, .trellis/ removal"
paths:
  - packages/cli/src/commands/uninstall.ts
  - packages/cli/src/utils/uninstall-scrubbers.ts
---
# `trellis uninstall` Command

Source: `packages/cli/src/commands/uninstall.ts`

How the uninstall command removes every Trellis-written file from a project, scrubs structured config files in place, and prunes empty managed directories — without ever touching user-authored neighbors.

---

## Overview

`trellis uninstall` is the inverse of `trellis init` / `trellis update`: it removes everything Trellis wrote and leaves everything Trellis did not.

- **树外归属由manifest决定。** `.trellis/.template-hashes.json`及从该范围保存的原生恢复清单只授权已归属的平台／根文件；清单外的平台用户邻居不修改。`.trellis/`整树是另行展示并确认的卸载范围。
- **No user-modification gate.** Whether the user has edited a manifest-listed file or not, it is removed. `update` semantics (warn / preserve modified files) do not apply here — the user's intent is to remove Trellis entirely.
- **Two file classes.** Manifest entries fall into:
  1. *Opaque content files* (most `.py`, `.md`, `.toml`, `.json` agents, etc.) — unlinked outright.
  2. *Structured config files* (`settings.json`, `hooks.json`, `package.json`, `config.toml`, and mixed-ownership markdown like `AGENTS.md`) — passed through a scrubber that removes only the trellis-owned fields/block and writes the trimmed result back. If nothing meaningful remains, the scrubber returns `fullyEmpty: true` and the file is deleted instead of rewritten.
- **整棵`.trellis/`仍在显式卸载范围内，但最后删除。** 先结算平台文件及混合配置；任何失败均保留归属和准确重试集合，不把部分卸载报成功。没有`--keep-tasks`选项；用户数据仍受下文Dirty-Data Guard保护。
- **Idempotent.** Re-running on a project that has no `.trellis/` is a friendly no-op. Re-running after a partial failure picks up whatever is still on disk and converges.
- **失败可见且可重试。** 单项I/O失败允许继续清理其他独立对象，最终逐项报告、非零退出并保留同一范围。平台部分未结算前不删除`.trellis/`；整树中断后也能沿原生入口重试。

For the *content* of each scrubber (which fields are stripped from `.claude/settings.json`, what counts as a trellis comment in `.codex/config.toml`, etc.), see `uninstall-scrubbers.md` for per-file scrubbing rules.

---

## Command Entry

Wired in `cli/index.ts` near other top-level subcommands:

```
trellis uninstall [-y|--yes] [--dry-run]
```

| Flag | Type | Effect |
|------|------|--------|
| `-y, --yes` | boolean | Skip the `Continue?` confirmation prompt. |
| `--dry-run` | boolean | Print the plan and exit without modifying anything. |

There are no `--platform <name>` or `--keep-config` flags. The design is intentionally all-or-nothing: partial uninstall (e.g. "remove Trellis from Cursor only, leave Claude Code") is **out of scope** because the manifest does not partition by platform — see *Common Pitfalls* below.

The command surface lives in `commands/uninstall.ts:uninstall` and is the only export consumed by `cli/index.ts`. The `UninstallOptions` interface in the same file mirrors the two CLI flags 1:1.

---

## Plan Composition

The command builds a plan first, prints it, optionally prompts, then executes. Plan composition is a pure function of `cwd` + manifest contents.

### Pre-checks (before any planning)

`commands/uninstall.ts:uninstall` performs two pre-checks at the top:

1. **首次卸载检查`.trellis/`。** 没有该目录且没有同项目恢复清单时，友好返回“未安装”。已有原生清单则沿准确步骤续接。
2. **首次卸载必须有非空有效manifest。** 缺失或已知旧平面格式没有可用归属基线；损坏、不可读及未知格式直接报错。只有同项目原生卸载恢复清单能在整树删除中断、manifest已不存在时续接；这不是对任意缺清单项目的豁免。

### Planner — `utils/managed-removal.ts:buildManagedRemovalPlan`

Inputs: `cwd`, `hashes` (manifest record).

For every POSIX path in `hashes`:

1. 通过`assertSafeManagedPath`核逻辑键和所有父路径的物理边界，再读取实际对象。
2. Look up the path in the structured-files dispatch table (see below).
3. **No structured spec match** → record as a plain `PlannedDeletion`. If the file is missing on disk, the entry is still recorded with `missing: true` (so the summary can report it as "skipped" without confusing it with a successful deletion).
4. **Spec match, file missing on disk** → record as `PlannedDeletion { missing: true }`. The scrubber is not invoked.
5. **Spec match, file present** → read the file, run the scrubber:
   - If the scrubber returns `fullyEmpty: true`, record as `PlannedDeletion { missing: false }`. The file will be unlinked just like any other manifest entry.
   - Otherwise, record as `PlannedModification` carrying the pre-computed `ScrubResult` (the post-scrub content) plus the `reason` string for the human-readable plan output.

`removeTrellisDir` is set to `true` unconditionally — by the time
`buildManagedRemovalPlan` runs, we have already verified `.trellis/` exists.

两种模式都核路径边界。卸载的结构化叶必须是普通文件，不能跟随用户链接写入；普通受管叶链接作为不透明对象删除。`strictPaths: true`保留ablate独有的混合文件移除证明，不把该条件套到兼容卸载。
Shared `AGENTS.md` is stricter in both paths: reject non-regular files and
ambiguous markers, remove only the owned interval, and preserve every remaining
byte. Uninstall rechecks the planned AGENTS snapshot before rewrite or deletion.

### Structured-file dispatch table — `utils/managed-removal.ts:buildStructuredFileSpecs`

A `Map<posixPath, StructuredFileSpec>` built once per command invocation. Each entry pairs a manifest-listed config file with the scrubber that knows how to surgically edit it. Current entries:

| Manifest path | Scrubber | Hooks-JSON mode |
|---|---|---|
| `.claude/settings.json` | `scrubHooksJson` | `nested` |
| `.gemini/settings.json` | `scrubHooksJson` | `nested` |
| `.factory/settings.json` | `scrubHooksJson` | `nested` |
| `.codebuddy/settings.json` | `scrubHooksJson` | `nested` |
| `.qoder/settings.json` | `scrubHooksJson` | `nested` |
| `.codex/hooks.json` | `scrubHooksJson` | `nested` |
| `.cursor/hooks.json` | `scrubHooksJson` | `flat` |
| `.github/copilot/hooks.json` | `scrubHooksJson` | `flat` |
| `.opencode/package.json` | `scrubOpencodePackageJson` | n/a |
| `.pi/settings.json` | `scrubPiSettings` | n/a |
| `.codex/config.toml` | `scrubCodexConfigToml` | n/a |
| `AGENTS.md` | `scrubManagedMarkdownBlock` | n/a |

`AGENTS.md` is not a hooks-JSON file — it's a mixed-ownership markdown file. Trellis owns only the `<!-- TRELLIS:START/END -->` block (markers exported from `update.ts`); the user owns everything outside it. It shares `scrubManagedMarkdownBlock` with the Copilot-instructions scrubber: strip the block, keep the rest, and only fall through to deletion (`fullyEmpty`) when nothing user-authored remains. Before this spec was added, `AGENTS.md` had no dispatch-table row and was `unlinkSync`'d whole by the plain-deletion path, destroying any pre-existing user content outside the block.

Adding a new platform that ships a structured config file means adding one row to this table — the planner picks it up automatically. **Per-file scrub semantics live in `uninstall-scrubbers.md`; do not duplicate them here.**

The `StructuredFileSpec.scrub` callback receives `(content, deletedPaths)`. `deletedPaths` is the full set of manifest-listed POSIX paths for *this uninstall*, used by hooks-JSON scrubbers to identify trellis-managed `command` strings without false-matching on user-added hooks that merely mention the path in an `echo` or comment.

### Plan rendering — `commands/uninstall.ts:renderPlan`

Two-column output:

- **Will be deleted (N entries)** — the un-missing deletions plus a synthetic `WORKFLOW/` line representing the `.trellis/` directory itself (only printed if the directory still exists, which it always should after the pre-check).
- **Will be modified (N files)** — the structured-file modifications, each annotated with the `reason` from its dispatch entry.
- **Skipped** — a gray footer counting manifest entries already missing from disk (still recorded in the plan but not actionable).

This is purely cosmetic; the plan object itself drives execution.

---

## Confirmation & Dry Run

After printing the plan:

1. **`--dry-run`** — print "Dry run — no files were modified." and return. No prompt, no mutation, no `process.exit`.
2. **`--yes`** — skip prompt, go straight to execution.
3. **Otherwise** — prompt `Continue? [Y/n]` (default `Y`) via inquirer.

### Non-TTY guard

If `process.stdin.isTTY` is false **and** neither `--yes` nor `--dry-run` is set, the command refuses to prompt and exits non-zero with a red message instructing the user to pass `--yes` or `--dry-run`. This is a deliberate fail-closed UX choice that mirrors `trellis update` in scripted environments. The brief `readline.createInterface(...).close()` call before exit is a defensive ref-release in case anything else opened stdin (mostly defensive — the process is about to exit anyway).

If the user answers "no" at the prompt, print a yellow "Uninstall cancelled. No files modified." and return. **No partial execution; no rollback needed.**

---

## Plan Execution — `utils/managed-removal.ts:executeManagedRemovalPlan`

Five ordered phases. The order matters for partial-failure recovery (an interrupted uninstall leaves the project in a more-recoverable state):

### Phase 1 — Modifications first

重核物理路径、普通文件类型及预览正文，再用原子写保留模式并更新混合配置。正文变化先拒绝，I/O失败逐项登记；同字节结果不重写。只移除Trellis区间，保留用户字段。

### Phase 2 — File deletions

对未缺失的树外`PlannedDeletion`核路径与必要正文后`unlinkSync`，失败进入报告。`.trellis/`内部叶不在此阶段逐个删除，避免先丢掉归属清单。

While deleting, the parent directory of each deleted file is added to a `Set<string>` of `deletedDirCandidates` (POSIX dirname of the manifest path). These are the directories that may have just become empty and are eligible for pruning.

### Phase 3 — Prune empty managed sub-directories

For every dir in `deletedDirCandidates`, call `cleanupEmptyDirs(cwd, dirPosix)` (re-exported from `commands/update.ts`). This walks the directory bottom-up and removes any sub-directory that became empty after Phase 2 — but it explicitly **refuses to remove managed root dirs** (`.claude`, `.cursor`, `.codex`, etc.) because the normal `update` flow needs them to persist.

### Phase 4 — Prune empty managed root directories

这是卸载专用的根目录清理：子目录清理后，按最深优先遍历`ALL_MANAGED_DIRS`中的平台目录，逐级核父路径、实际目录类型和空目录后`rmdirSync`；不跟随目录叶链接。`.trellis/`留待最后结算。

After removing a deepest dir (e.g. `.agents/skills`), the loop walks **upward** until it hits a non-empty parent or runs out of POSIX path. This handles cases like:
- `.agents/skills` empty → remove → `.agents` may now be empty → remove → done.

The deepest-first sort matters: if we walked `ALL_MANAGED_DIRS` in registry order and tried to remove `.agents` before `.agents/skills`, the rmdir would fail because the dir was non-empty.

### Phase 5 — Drop `.trellis/` recursively

平台文件、混合配置和空目录全部结算后，先在外部原生清单保存`tree`步骤，再递归删除`.trellis/`。失败保留准确状态；成功才移除恢复清单并打印完整卸载结果。树内备份与树外sidecar在预览中分别计数，不能宣称整树删除覆盖了树外sidecar。

`executeManagedRemovalPlan`返回`{deletedFiles, modifiedFiles, deletedDirs, failures}`。统计本次实际完成的树外单文件和受管目录操作，整棵`.trellis/`按一个目录操作计，不重复计算内部文件。失败不进入成功计数。

### 原生恢复清单

复用ablation-store的同项目锁和外部私有目录，清单位于`<stateRoot>/<projectKey>.uninstall.json`，默认`stateRoot`为`~/.trellis/ablations/v1`。它只记录同项目身份、`platforms|tree`步骤、剩余归属及失败项，不创建另一份文件备份。首个删除前必须发布成功；格式、路径、身份不合法则拒绝，不降级为全新卸载。

重跑`trellis uninstall`先读取准确清单、重新预览及确认。平台阶段只重试未结算的文件和空目录；树阶段不重新接纳平台范围，项目manifest已被部分删除也不影响续接。其他资产写入、restore及prune在该清单存在时阻断，不能绕过原卸载。所有必要对象完成后才清除清单。

---

## `.trellis/` Handling

`.trellis/` is removed in its entirety — there is no `--keep-config` or `--keep-tasks` flag. This includes:

| Subdirectory | Status |
|---|---|
| `.trellis/scripts/` | Removed (template-managed). |
| `.trellis/spec/` | Removed (managed via `update.skip` semantics during `update`, but uninstall removes everything). |
| `.trellis/tasks/` | Removed (user data). |
| `.trellis/workspace/` | Removed (user journal). |
| `.trellis/.runtime/` | Removed (session state). |
| `.trellis/config.yaml` | Removed (user config). |
| `.trellis/.developer` | Removed. |
| `.trellis/.current-task` | Removed. |
| `.trellis/.template-hashes.json` | Removed. |

This is **deliberately destructive** for user data inside `.trellis/`. Users are responsible for backing up `spec/`, `tasks/`, or `workspace/` before running `uninstall` if they want history preserved — the command does not create a backup itself. The plan output prints `WORKFLOW/  (entire directory — including your specs, task PRDs, journals, and memory)` so this is visible before the confirmation prompt.

> Rationale: a "soft uninstall" that leaves orphan `.trellis/` content behind is a worse state than either fully-installed or fully-uninstalled — the leftover files reference removed scripts (`.trellis/scripts/`) and broken sub-agent configs (`.trellis/tasks/<status>/<id>/implement.jsonl`, with a month directory for completed tasks, pointing at deleted spec files). Either keep Trellis or remove it cleanly. There is no half-Trellis mode.

### Dirty-Data Guard — `collectUncommittedTrellisData`

`.trellis/spec/`、`.trellis/tasks/`和`.trellis/workspace/`将在Phase 5整体删除。预览后、确认前使用literal路径及NUL分隔的`git status --porcelain=v1 -z --untracked-files=all --ignored=matching`，覆盖已修改、暂存、未跟踪及忽略文件，保留空格／中文路径与重命名两端。已知Git工作树查询失败必须先修Git，不能返回“干净”。没有Git工作树时明确警告无法检查，保留原有显式整树卸载及确认合同，不声称已验证无未提交数据。

原生树阶段续接只排除该轮已删除、现在确实不存在的条目；仍存在或新出现的用户数据继续受相同门禁保护。

- **Any hits** print a red warning (up to 20 paths, then a "`… and N more`" tail) before the prompt/dry-run message.
- **Interactive runs** (no `--yes`) only see the warning; the existing `Continue? [Y/n]` prompt is the abort point.
- **`--dry-run`** shows the warning too (for visibility) but returns before any fail-closed check, since dry-run never mutates anything.
- **Scripted `--yes` runs fail closed**: if uncommitted data was found and `--dry-run` was not passed, the command prints an error and `process.exit(1)`s *before* `executeManagedRemovalPlan` runs any write/unlink/rm — unless the environment variable `TRELLIS_ALLOW_DIRTY_UNINSTALL=1` is set, which mirrors the existing homedir-guard bypass pattern (`utils/cwd-guard.ts`).

See [Filesystem Safety § Destructive-op ownership / backup gate](./filesystem-safety.md) for the cross-cutting contract this guard implements.

---

## Boundaries

### What `uninstall` will NOT do

- **修改树外未归属文件。** 平台目录中由用户新增的脚本、命令、agent等不在原生归属／剩余清理范围内，予以保留。`.trellis/`内部用户数据仍属于明确确认的整树范围。
- **Mutate user-authored sections of structured config.** Scrubbers strip *only* trellis-emitted entries. Other deps in `package.json`, other event hooks in `settings.json`, custom `[features]` table entries in `config.toml` — all preserved. Test `#8` covers this for `.claude/settings.json`.
- **Touch git history.** No `git add`, no `git commit`, no `git rm`. The user is expected to commit the post-uninstall state themselves. (Same convention as `update`.)
- **Touch `~/.codex/config.toml` or any other user-level config.** Codex's hook activation flag (`features.hooks = true`) lives in the user's home config; we never edit that. We do remove the project-local `.codex/config.toml`, which only contains `project_doc_fallback_filenames` + a comment block.
- **Reverse migrations.** If a user originally installed v0.4 and migrated to v0.5, `uninstall` removes the v0.5-shape files (whatever the current manifest contains). It does not reconstruct any v0.4 files.

### Best-effort cleanup

文件或目录I/O失败逐项登记，允许其他独立清理完成；非零结果保留外部恢复清单，并在平台失败时保留`.trellis/`及原归属。修复所报权限／占用后重跑相同原生卸载入口。正文或物理边界漂移立即拒绝相关写入，不能用尽力清理吞掉安全错误。

If a user reports "uninstall didn't remove file X", the diagnosis path is:

1. Did the file exist in `.trellis/.template-hashes.json` before the uninstall? (If not, it was never trellis-owned.)
2. Did permissions or AV software block the unlink? (`ls -la` the path post-uninstall.)
3. Was the file inside a structured config that scrubbed-but-was-not-fully-empty? (Check the file content.)

### Manifest as scope contract

Every behavior decision flows from "is this path in the manifest?":

- Path in manifest, no structured spec → unlink.
- Path in manifest, structured spec, scrub returns `fullyEmpty` → unlink.
- Path in manifest, structured spec, scrub keeps content → write back trimmed content.
- Path NOT in manifest → invisible to uninstall.

The corollary: when adding a new platform/template that emits a structured config file, **you MUST** (a) add the path to `.template-hashes.json` (which happens automatically through `collectPlatformTemplates`) and (b) add a `StructuredFileSpec` row to `buildStructuredFileSpecs`. Forgetting (b) means uninstall will outright unlink the config file and take any user-added neighbors with it.

---

## Common Pitfalls

### 1. "Per-platform uninstall" is not supported

There is no `--platform claude-code` flag. Reason: the manifest does not partition by platform — it is a flat `Record<posixPath, sha256>`. Inferring "this entry belongs to Claude Code" would mean prefix-matching `.claude/`, which is fragile (`.agents/skills/` is shared by Codex and Pi; `.github/copilot/` lives outside the platform-name pattern).

If a user wants to remove just one platform's files, the path is `trellis update` after editing `config.yaml`'s platform list — that flow knows how to deconfigure platforms cleanly. `uninstall` is a single-shot full removal.

### 2. Adding a new structured config file without a scrubber

**Symptom**: User runs `uninstall`, finds their custom keys in `.newplatform/settings.json` are gone — the entire file got unlinked because the planner had no `StructuredFileSpec` for it.

**Cause**: Manifest tracks the file (good — the planner sees it), but `buildStructuredFileSpecs` lacks a row for it, so the planner falls into the "plain deletion" branch.

**Fix**: Always add a `StructuredFileSpec` row at the same time you add the new platform's manifest-tracked structured config. The companion scrubber goes in `utils/uninstall-scrubbers.ts` — see `uninstall-scrubbers.md` for the contract.

### 3. Forgetting that `cleanupEmptyDirs` won't touch root dirs

**Symptom**: After uninstall, `.cursor/` is empty but still present.

**Cause**: `cleanupEmptyDirs` (shared with `update.ts`) refuses to remove anything in `ALL_MANAGED_DIRS` because during `update` those dirs must persist. Phase 5 of `executeManagedRemovalPlan` is the uninstall-specific fixup that goes back and prunes them.

**Fix**: 平台根清理保持Phase 4的最深优先顺序；失败目录进入准确重试集合，不能因为对应文件已删除就漏掉该目录。

### 4. Manifest drift after manual edits

**Symptom**: User manually deleted some Trellis files, then runs `uninstall`. Plan shows "skipped N entries" for those files (they were missing on disk), but the unrelated structured-config phase still works correctly.

**Cause**: Working as designed. The planner records `missing: true` for any manifest-listed file that is gone, then skips it during execution.

**Note**: There is no "manifest is stale, please run `update` first" warning — uninstall is the user's exit hatch and should not require any prior intervention.

### 5. Codex `[features] hooks = true` survives uninstall

**Symptom**: User uninstalls Trellis but `~/.codex/config.toml` still has `[features]\nhooks = true`.

**Cause**: That flag is in the **user-level** Codex config, not project-local. Trellis never wrote to it (the README+the project `.codex/config.toml` comment block instruct the user to add it manually). `uninstall` therefore does not remove it.

**Fix**: Document this in the future — add a closing reminder to the green summary if Codex was one of the configured platforms. Currently silent.

### 6. Hooks-JSON command-string matching is structural, not substring

The hooks-JSON scrubber matches on the *trailing whitespace-delimited token* of each `command`, not arbitrary substring. A user-defined hook whose body merely echoes a deleted path (`echo "see .claude/hooks/session-start.py"`) will NOT be removed — its trailing token is `inspiration"`, not the manifest path. This is the correct behavior; see `uninstall-scrubbers.md` for the full matching contract.

If you ever need to extend the scrubber to match different command shapes (e.g. quoted paths, `--script=path` flags), update both `uninstall-scrubbers.ts` and the hooks-JSON tests in `test/utils/uninstall-scrubbers.test.ts` — `uninstall.ts` itself does not need to change.

---

## Test Conventions

Tests live in `packages/cli/test/commands/uninstall.integration.test.ts`. The file pattern: each test runs `init({ ..., force: true })` in a fresh tmpdir to set up a real Trellis install, then exercises one path through `uninstall()`.

Two behaviors documented above have their own dedicated integration test files rather than living in the main table below: the `AGENTS.md` block-scrub fix is covered by `test/commands/init-uninstall-overdelete.integration.test.ts`, and the *Dirty-Data Guard* is covered by `test/commands/uninstall-dirty-guard.integration.test.ts` (skipped when `git`/`python3` are unavailable, since it shells out to real `git status`).

Reference cases (number = test ID in the file):

| # | Scenario | What it pins down |
|---|---|---|
| 1 | `.trellis/` missing | Friendly no-op exit, no error. |
| 2 | `.trellis/` present, manifest missing | Error exit (manual cleanup hint). |
| 3 | `init claude+cursor → uninstall` | Project is byte-clean afterwards. |
| 4 | `--dry-run` | No filesystem mutation. |
| 5 | Prompt `n` | Aborts with no mutation. |
| 6 | User-modified manifest file is still removed | Manifest membership trumps modification state. |
| 7 | User-added file in managed dir survives | Manifest is the scope boundary. |
| 8 | `.claude/settings.json` with extra user fields | Scrubber preserves user fields, strips trellis hooks. |
| 8a | Empty managed dirs pruned (Kilo case, no structured config) | Phase 3+4 cleanup. |
| 8b | Platform root survives when scrubbing leaves residual content | Phase 4 only prunes empty roots. |

When adding a new structured-config platform:

1. Add a row to the dispatch table.
2. Write a unit test in `test/utils/uninstall-scrubbers.test.ts` for the scrubber itself.
3. Add an integration test in this file mirroring `#8` — init that platform, write some user-owned fields into the structured config, uninstall, assert the user fields survive and the trellis fields are gone.

Do **not** mock `fs` for these tests; they all use real tmpdirs. The pattern is: `beforeEach` makes a tmpdir and `chdir`'s into it, `afterEach` restores `cwd` and `rmSync` the tmpdir. This catches Windows path bugs, permission issues, and unintended side effects that a mocked fs would hide.

---

## Reference Symbols

| Symbol | Location |
|---|---|
| `uninstall` | `commands/uninstall.ts:uninstall` |
| `UninstallOptions` | `commands/uninstall.ts:UninstallOptions` |
| `buildStructuredFileSpecs` | `utils/managed-removal.ts:buildStructuredFileSpecs` |
| `buildManagedRemovalPlan` | `utils/managed-removal.ts:buildManagedRemovalPlan` |
| `renderPlan` | `commands/uninstall.ts:renderPlan` |
| `promptContinue` | `commands/uninstall.ts:promptContinue` |
| `executeManagedRemovalPlan` | `utils/managed-removal.ts:executeManagedRemovalPlan` |
| `StructuredFileSpec` | `utils/managed-removal.ts:StructuredFileSpec` |
| `PlannedDeletion` / `PlannedModification` / `ManagedRemovalPlan` | `utils/managed-removal.ts` |
| `loadHashes` | `utils/template-hash.ts:loadHashes` |
| `cleanupEmptyDirs` | `commands/update.ts:cleanupEmptyDirs` (re-exported) |
| `ALL_MANAGED_DIRS` / `isManagedRootDir` | `configurators/index.ts` |
| `DIR_NAMES.WORKFLOW` | `constants/paths.ts:DIR_NAMES` |
| `collectUncommittedTrellisData` | `commands/uninstall.ts:collectUncommittedTrellisData` (exported) |
| `TRELLIS_ALLOW_DIRTY_UNINSTALL` (env bypass) | checked via `dirtyUninstallBypassEnabled` in `commands/uninstall.ts` |
| Scrubbers (`scrubHooksJson`, `scrubOpencodePackageJson`, `scrubPiSettings`, `scrubCodexConfigToml`, `scrubManagedMarkdownBlock`) | `utils/uninstall-scrubbers.ts` — see `uninstall-scrubbers.md` |
