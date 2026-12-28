# Filesystem Safety — Atomic Writes & Destructive-Op Guards

> Cross-cutting contract for any code that **writes, deletes, moves, or
> overwrites** files in a user's repo. Trellis ships as a CLI that runs inside
> real git repos, so a truncated write or a mistargeted delete is user data
> loss, not a transient bug. These are the guardrails the 2026-07-10 audit's
> two root causes distilled to.

Applies to: `commands/update.ts`, `commands/uninstall.ts`, `utils/*`,
`core/teamwork/**`, and the shipped Python under `templates/trellis/scripts/`.

---

## 1. Atomic writes — never truncate a state file in place

**Rule**: a file that holds durable state (attribution manifest, `task.json`,
`config.yaml`, session pointer, Teamwork event sequence sidecar) must be written
**temp-in-same-dir + rename**, never `fs.writeFileSync(path, ...)` /
`path.write_text(...)` directly. In-place writes truncate the target as their
first step, so a crash / Ctrl-C / ENOSPC mid-write leaves a half-file. A
truncated `.template-hashes.json` heals to `{}` (every managed file then looks
user-modified); a truncated `task.json` reads back as `None` (the task vanishes
from `task.py list`).

### Signatures

```ts
// packages/cli/src/utils/atomic-write.ts
export function writeFileAtomic(
  filePath: string,
  data: string | Uint8Array,
): void;
// writes `<dir>/.<basename>.<pid>.tmp` then fs.renameSync over filePath;
// removes the tmp and rethrows on failure. Same-dir tmp keeps rename atomic.
```

```python
# templates/trellis/scripts/common/io.py
def write_json(path: Path, data: dict) -> bool
def write_text_atomic(path: Path, text: str) -> bool
# tempfile.mkstemp(dir=path.parent) -> os.fdopen write -> os.replace(tmp, path);
# unlinks tmp and re-raises on BaseException (Ctrl-C included).
# write_json serializes and delegates, so both share one implementation.
```

`write_text_atomic` covers the Markdown state files, not just JSON:
`add_session.py` appends to `journal-*.md` and rewrites `index.md` through it.
Those two carry the session record that a retry classifies, so a half-written
one is not a cosmetic defect — it is pending evidence nothing can resume from.
The append is read-all + write-all rather than `open("a")` for exactly that
reason.

### Wrong vs Correct

```ts
// Wrong — truncates on entry; a crash here corrupts the manifest to {}
fs.writeFileSync(hashesPath, JSON.stringify(payload, null, 2));

// Correct
writeFileAtomic(hashesPath, JSON.stringify(payload, null, 2));
```

> **Note**: atomic write fixes the _crash window_. It does **not** fix
> concurrent last-writer-wins (multiple processes RMW the same file). File
> locking / seq reconciliation is a separate, still-open concern.

---

## 2. Path & name safety — validate at the chokepoint, before `path.join`

**Rule**: any user- or agent-supplied string that becomes a path segment must be
validated **before** it flows into `path.join` / `shutil.move` / `rmSync`. A
name like `../../x` resolves outside the intended tree and a later recursive
delete escapes the store.

| Concern | Guard | Location |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------- |
| Teamwork Session / teammate name | `assertSafeName(name, kind)` — `^[A-Za-z0-9._-]+$`, rejects `.`/`..` — called inside `sessionDir` (the shared chokepoint every session path helper passes through) | `core/teamwork/internal/store/paths.ts` and `cli/commands/teamwork/store/paths.ts` |
| Task command / relocation target | 仅允许四种状态目录的确切层级；拒绝越界、后代符号链接与冲突，恢复前核对全部输入 | `scripts/common/task_layout.py`, `task_utils.py`, `task_move.py` |
| rename-dir migration source | `dirHasManifestEntries(fromDir, hashes)` — only auto-move a dir Trellis provably created | `commands/update.ts` |

> **Why the chokepoint, not the entrypoint**: validating inside `sessionDir`
> (not in each of create/rm/run) means one guard covers every current and future
> caller. `spawn.ts` had long _asserted_ this — a "CLI layer already validates
> names" comment — while no such validation existed; adding the guard at the
> `sessionDir` chokepoint is what finally made that comment true.

```ts
// Correct: guard lives in the shared path builder
export function sessionDir(
  name: string,
  project = currentProjectKey(),
): string {
  assertSafeName(name);
  return path.join(projectDir(project), name);
}
```

---

## 3. Destructive-op ownership / backup gate

Before deleting, moving, or overwriting anything that **could be user data**,
one of these must hold. Pick by operation:

| Operation | Required guard |
| ------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Delete a mixed-ownership file (e.g. `AGENTS.md`) | Strip only the managed block (`scrubManagedMarkdownBlock`); delete only if nothing user-authored remains. Never `unlinkSync` the whole file. |
| Move a dir that may be user-owned (rename-dir) | Ownership check (`dirHasManifestEntries`); unowned + target-absent → **skip** (safe even under `--force`, since skip never executes). |
| 删除迁移源目录或替换已有目标目录 | 验证实际删除侧的完整树；排除备份的子树、链接和特殊对象不算空目录。目标已是当前模板时，另核将被删除的源目录；执行前再次验证，漂移则保留两侧并报错。 |
| 替换远端模板目录 | HTTP与Git均在目标文件系统准备并验证完整候选；rename保留原目录，再发布候选。发布失败恢复原目录；恢复失败保留原件并报告位置，不能先删旧目录再复制。 |
| Rename onto a possibly-existing target | `fs.existsSync(newPath)` first; skip/renumber instead of clobbering (`renameTracesToJournal`). Especially when the dir is excluded from backup. |
| `rm -rf` a tree with user data (`uninstall`) | `collectUncommittedTrellisData(cwd)` (git status over `spec/tasks/workspace`); scripted `--yes` fails closed unless `TRELLIS_ALLOW_DIRTY_UNINSTALL=1`. Disclosure must name what user data is deleted. |

资产维护准入读取结构化`unresolved`，不解析展示用`problem`文本。主快照payload损坏时仍先核独立manifest及restore依赖，保护恢复快照；native manifest无法解释时保留可能的依赖并阻止新维护，不能因错误消息变化解除恢复保护。

卸载与空目录清理复用同一受保护路径判定：普通资产的父链接不得进入Task、spec、workspace等受保护区域；合法项目内普通链接与独立Task数据合同不因此被一概禁止。卸载先结算树外对象，外部原生清单保留准确失败项及步骤，最后才删除`.trellis/`；其他维护不能绕过尚未结算的卸载。

携带sidecar创建证明的备份只能在该sidecar已删除后退役；sidecar未纳入清理选择或删除失败时保留证明备份。预览核完整选择，删除前再核实际依赖，不能用清理顺序代替成功证据。

初始化bootstrap／joiner任务先在同目录暂存完整`task.json`及非空`prd.md`，回读后发布。bootstrap失败必须非零，成功版本标记后置；joiner失败仍按原合同警告。已有活动bootstrap缺文件或身份不符时明确要求恢复原件，不据目录存在宣称成功。`task progress`对缺PRD的活动骨架标记partial，不把新严格条件施加到合法终态历史读取。

**Env override precedent**: a fail-closed guard on a `--yes`/`--force` path gets
an explicit env bypass, mirroring `TRELLIS_ALLOW_HOMEDIR`
(`TRELLIS_ALLOW_DIRTY_UNINSTALL=1`). Warn-and-continue is not enough on
`--yes` — nobody reads scrollback in a script.

---

## 4. Dogfood twin sync

Shipped Python (`packages/cli/src/templates/trellis/scripts/**`) has a dogfood
twin at repo `.trellis/scripts/**`. **Every `.py` under the two trees must be
byte-identical, and the build fails if it is not** — there is no such thing as
acceptable local drift. Edit both copies, never one.

The full contract, including what the test does and does not cover, is in
`script-conventions.md` → "Two script trees, one content". `packages/cli/dist/**`
and `.trellis/.backup-*/**` are generated/history — never hand-edit.

---

## 5. Tests required

Every guard here leaves a runnable regression test whose assertion **fails
without the guard**:

- Atomic write: write-succeeds + no tmp leftover + original survives a failed write (`test/utils/atomic-write.test.ts`; Python covered via `task-archive` integration).
  - Path traversal: `teamwork create '../../victim' --force` / `teamwork rm '../../victim'` throw and the external dir survives — reproduce in a sandbox (`test/teamwork/name-safety`, `test/commands/teamwork-name-safety`).
- Ownership/backup gates: unowned source skipped (`update-internals` rename-dir gate), `archive src` refused with `src/` intact (`task-archive` integration), overwrite-fails-preserves-spec (`template-fetcher-overwrite`), uninstall refuses dirty `--yes` (`uninstall-dirty-guard`, real git).
- Dogfood twin sync: identical `.py` path sets in both trees, plus one byte-compare case per file (`regression.test.ts` → "regression: .trellis/scripts stays byte-identical to templates/trellis/scripts"). The file list is derived from the filesystem, so a new script is covered the moment it is added.

---

## Related

- [`trellis update` Command](./commands-update.md) — migration classification/apply
- [`trellis uninstall` Command](./commands-uninstall.md) — plan/execute phases
- [`trellis teamwork` Command](../teamwork.md) — store paths, project buckets
- [Script Conventions](./script-conventions.md) — Python `io.py` contract
- [Migrations](./migrations.md) — rename/rename-dir/delete semantics

## Teamwork Context Trust Set (`teamwork.trusted_context_dirs`, #414)

Teammate context containment (context-loader `jailedRealpath`, agent-loader,
OMP extension `resolveProjectFile`) accepts realpaths inside the teammate cwd **or**
inside a trusted root. Trusted roots resolve once per spawn
(`teamwork/context-trust.ts` `resolveTrustedRoots(cwd)`):

1. `.trellis/config.yaml` → `teamwork.trusted_context_dirs` (list; relative
   entries resolve against cwd; missing dirs warn + skip; each entry is
   realpath-canonicalized).
2. Auto-trust (disable with `teamwork.auto_trust_trellis_symlinks: false`):
   ONLY the top-level `.trellis/tasks` and `.trellis/workspace` entries, when
   they are themselves symlinks, contribute their realpath targets. No
   recursion — a nested symlink planted inside a task dir stays refused.

Containment predicate (identical at all three sites, byte-comparable):
`real === root || real.startsWith(root + path.sep)` — the `path.sep` suffix is
load-bearing (blocks `/work/ws-evil` matching trusted `/work/ws`). The OMP
template carries a standalone verbatim copy of the parser/resolver; changes
must be mirrored there. Do not relax to lexical checks — realpath containment
is the defense from the 2026-07-10 audit (#409 family).

## Asset snapshots and shared maintenance

`utils/asset-backup.ts` owns project-local `backup` snapshots; it is separate
from the external ablation transaction. Manual snapshots use the positive
template baseline. Updates do not create snapshots. Exclude
tasks, specs, workspace, session/handoff history, runtime, credentials, caches,
dependencies, and worktrees. Resolve canonical project identity and reject
paths that resolve outside the project. Mixed-owner `AGENTS.md` must be a
literal regular file: reject its symlink before resolving any target. Other
managed assets retain their existing in-project symlink support. Publish
private snapshots only after payload and
manifest verification; record snapshot completion separately from update success.

Restore validates strict schema, project identity, scope, hashes, modes,
unexpected payload files, and exact task layout/phase runtime compatibility.
Require a current preview digest and explicit execution; modified files stay
conflicts unless separately reviewed with replacement. Preserve mixed
AGENTS.md user text; replacement cannot override this ownership check. Manual
snapshots without an update-after fingerprint require explicit replacement and
structurally valid saved/current managed blocks (or an owned Codex prefix);
restore only that scope, retaining the live foreign suffix. Missing or foreign
blocks remain conflicts. Ownership-manifest restore merges only paths included
in the snapshot; excluded spec and other un-restored baselines retain their live
entries, including additions and removals. Spec contents are not rolled back.
Save a recovery snapshot and durable restoring record
before writes; resume only against recorded current/desired fingerprints.
Retain unresolved operations and their recovery snapshots during cleanup.

Cleanup defaults to preview and at least three complete snapshots. Full
cleanup and recognized legacy sidecars require explicit options. Unknown,
malformed, incomplete, symlink, or directory sidecars remain protected;
report per-object failures and content bytes without claiming physical block
reclamation. Legacy discovery is not permission to restore incompatible data.
Backup roots and payload paths cannot be symlink aliases, including aliases to
another in-project directory. Ordinary asset aliases must not enter protected
task, history, runtime or backup data; dangling aliases are errors, not absence.
Legacy cleanup requires a valid completion marker, a saved ownership baseline
and a full-tree check. Sidecars need a matching known template baseline or a
verified native update record of their creation; a recognized name alone is
not ownership. Check sidecars before retiring the backup carrying that record.

All asset writers use the existing project maintenance lock, held through
asynchronous settlement. Read-only previews stay available. Only a positively
identified dead process allows stale-lock recovery; malformed, live, and
replaced locks must remain. Release checks the owned inode and nonce. Atomic
file replacement uses exclusive unique sibling temporaries with final modes
set before rename. See asset-backup, maintenance-lock, atomic-write, and real
update integration tests for failure and recovery contracts.

更新在 `.trellis/.runtime/update-pending/` 保存本次候选及发布意图，不复制旧资产树。`writeFileAtomic` 的 `beforePublish(stagedPath)` 回调在暂存内容和权限就绪后、目标发布前记录意图，失败保留原目标。以设备号、inode 和预期指纹确认发布，不用相同字节推断本次写入。暂存路径逐段拒绝链接；普通资产原有合法项目内链接规则不变。

恢复调用方在原计划中固定文件／Task暂存名称；回调可能已持久意图时，底层异常清理不得删除该对象。回执已发布但返回失败，沿原对象核实后继续；回执未发布的同名对象保持unknown，不能仅凭相同正文重建意图。已发布新文件又被用户删除时，同样不得把缺失当作尚未写入而重建。续接与首次新建共用原生独占发布，已有暂存对象的`EEXIST`失败不得清理不属于本次调用的对象。

新目录和迁移任务同样绑定原生准备对象。任务由原生完整骨架发布接口创建。暂存对象仍存在时，不得先删除承载其证明的记录。更新续跑和备份恢复分别校验，详见 `commands-update.md`。

多包 `init` 替换远端模板时，先在 `.trellis/.runtime/template-pending/` 准备所有目标，再逐个发布。原目录只在整组确认后清理。发布失败时按原对象逆序恢复；中断后重新运行 `trellis init` 先处理上次发布，检查结果后再发起新初始化。目标或暂存目录被替换时保留现场。其他写入口不得绕过未完成的发布。仅登记已发布的文件，追加模式不认领原有文件。
