# Task Continuity and Ownership Transfer

This contract covers `packages/cli/src/templates/trellis/scripts/common/task_continuity.py` and its CLI entry points in `task.py`. The source template and dogfood copy at `.trellis/scripts/` must remain byte-identical.

## Responsibility

Trellis owns task and phase facts. `continuity` exposes a read-only projection and an explicit freshness capture. `transfer` fences task writes and moves the task pointer between direct sessions. Neither command advances a phase, accepts phase output, completes a task, or manages a session package's retention lifecycle.

The runtime records are stored under `.trellis/.runtime/continuity/` and `.trellis/.runtime/task-ownership/`, keyed by repository-relative task path. This distinguishes date-prefixed tasks that share a slug and keeps ownership checks addressable when `task.json` is unreadable. The task ID is checked against the ownership record whenever the task data is available; renaming remains blocked while the record exists. These files are derived local state, not task history or additional task status fields.

## `task.py continuity`

```text
task.py continuity show
task.py continuity capture --expected-source-digest <digest|absent>
```

Both commands require one unambiguous, direct current-task binding. The projection contains:

- `task`: task ID, repository-relative path, and task status.
- `phase`: current phase ID, route revision, input revision, and per-phase status, artifact/result revisions, result reference, outcome, evidence references, and acceptance.
- `evidence_digest`: SHA-256 of the sorted phase evidence references.
- `git`: `HEAD`, branch, cleanliness, status digest, and content digest. The content digest covers the binary diff against `HEAD`, untracked file contents, and the recursively discovered state and dirty worktree content of initialized submodules; uninitialized submodules contribute their recorded gitlink and state. `.trellis/session-handoffs/` is excluded because package creation is independent of task continuity.

`show` returns `ready` when the saved source digest matches, `stale` when it differs, and `absent` when no capture exists. Missing or ambiguous task/session facts return a withheld result. `capture` uses compare-and-set on the previously observed digest (or `absent`), recomputes the projection before writing, and increments its local generation. It never edits `task.json`.

Continuity errors are `TASK_CONTINUITY_ABSENT`, `TASK_CONTINUITY_STALE`, `TASK_CONTINUITY_WITHHELD`, and `TASK_CONTINUITY_WRITE_FAILED`.

## `task.py transfer`

```text
task.py transfer <quiesce|seal|retire|claim|consume|release|recover> \
  --task-id <id> --task-path <path> --package-id <id> \
  --package-digest <sha256-hex> [--expected-generation <n>] \
  [--expected-continuity-digest <sha256-hex>] [--include-current] \
  [--reason <recovery-reason>] [--explicit-user-request]
task.py transfer status --task-id <id> --task-path <path> \
  [--package-id <id> --package-digest <sha256-hex>] [--include-current]
```

Every mutation identifies the task and package. The digest is the package core's SHA-256 hex value without a prefix. `status` is read-only: without package flags it inspects current ownership for that task; with both flags it checks that specific package binding. A partial package pair is invalid. Every ownership mutation requires both package flags, `--explicit-user-request`, and the expected generation. The source and target must each have a direct session identity; fallback identity is insufficient.

`task.py current --json` exposes the direct `session_source` even when this session has no task pointer; `source` continues to describe the task binding. Do not start a task merely to obtain its session identity.

`transfer status --include-current` additionally returns `current_projection` and its `current_continuity_digest` without binding the task to the reader. This is the native inspection path for an unbound target to reconcile task, phase, evidence, and Git facts before explicitly pinning a recovery. Ordinary `status` remains available without recomputing the projection.

| Expected state | Operation | Result state | Generation |
| --- | --- | --- | ---: |
| No record | `quiesce` | `quiescing` | 1 |
| `quiescing` | `seal` | `sealed` | current generation + 1 |
| `sealed` | `retire` | `ready` after the source pointer is removed and verified | current generation + 1 |
| `ready` | `claim` | `claimed` after the target pointer is set and verified | current generation + 1 |
| `sealed` | `claim` with an explicitly reconciled live digest | `claimed` after retiring the source pointer and verifying the target pointer | current generation + 1 |
| `claimed` | `claim` by another direct session | `claimed` after target takeover and pointer verification | current generation + 1 |
| `claimed` | `consume` | `consumed` | current generation + 1 |
| `consumed` | `quiesce` by the recorded target, with a new package and explicit authorization for another handoff | `quiescing` for the new package, bound to the current projection and route | current generation + 1 |
| `consumed` | `recover` by a different direct session, with explicit authorization and the current projection digest | `consumed` for the new target after a persisted recovery fence and old pointer cleanup | current generation + 1 |
| `claimed` or `consumed` with unclosed bound delegation | explicit `recover` with the current projection digest | `recovery_required` for the exact recovery target; bound safety controls only | current generation + 1 |
| Consumed recovery left `recovery_required` | `recover` by the recorded target with the same acknowledged projection | `consumed`, preserving the caller's current task | unchanged |
| Consumed recovery left `recovery_required` | `recover` by another explicitly authorized direct session, or with a changed acknowledged projection | `consumed` after a new fence and cleanup | current generation + 1 |

For `sealed` or `ready` without a target, a claim can acknowledge a changed live projection. It requires `--expected-continuity-digest` equal to the recomputed projection, an explicit user request, the current generation, the same package, and the original route snapshot. It never impersonates the source. Trellis records the new target before clearing only the source pointer that still matches this task. A pointer failure leaves a recoverable state for that recorded target; both `claiming` and target-side `recovery_required` reject a different recovering session. Retrying a recorded pointer operation uses its current generation and does not increment it again.

The ownership `continuity_digest` is the immutable source binding. An explicitly reconciled claim or consumed recovery stores a changed digest separately in optional `target_continuity_digest`. `consume` finishes a normal transfer. Ordinary task edits, commits, phase changes, and closeout do not refresh its digest or generation. Explicit consumed recovery acknowledges the live projection without rewriting the package's source binding.

Another explicitly requested handoff of the same task uses a new package. Its source reads task-only `transfer status`, then passes the observed generation to `quiesce`; only the consumed target with a matching direct task pointer can replace the current transfer record. The new record captures the live task projection and route without carrying forward a prior recovery digest. Old packages remain immutable and fail package-bound ownership queries or mutations once replaced. This is a new transfer, not continuation of the old package.

`retire` and `claim` write an intermediate recovery state before changing a session pointer. A failed pointer compare-and-set or verification returns `TASK_TRANSFER_RECOVERY_REQUIRED`; only the recorded direct session may recover that in-progress operation. After a claim reaches stable `claimed`, a different direct session may take over only with an explicit user request and the current expected generation. While holding the ownership lock, Trellis first clears the prior target pointer if it still references this task; an unreadable or unwritable pointer leaves ownership `claimed` and retryable. Trellis then records the new target and increments the generation before setting and verifying the new target pointer. A failed update remains recoverable by the newly recorded target. The previous target can no longer consume or mutate the task. This is an explicit retarget operation, not timeout-based liveness detection. `release` is available to the source before target claim from `quiescing`, `sealed`, or `recovery_required`; it restores and verifies the source pointer, then removes the ownership record. Release does not advance the generation and remains available when the continuity snapshot has gone stale.

Within a pending transfer, ordinary mutations other than `release` check the acknowledged target digest (or the captured source digest for records without one) and original route snapshot. Explicit `recover` follows the current-digest and generation-fencing contract below. The package adapter additionally checks the immutable package/source binding. Task-record writes and active-task pointer changes serialize through the per-task ownership lock. While ownership is pending, writes are fenced; after `consumed`, only the target session bound to that task may mutate it. A task ID cannot change while its ownership record remains, so task rename is withheld until task completion or cancellation clears that record. A task's phase state remains an independent task concern.

Ownership errors are `TASK_TRANSFER_ABSENT`, `TASK_TRANSFER_ACTIVE`, `TASK_TRANSFER_INVALID_INPUT`, `TASK_TRANSFER_INVALID_TRANSITION`, `TASK_TRANSFER_NOT_AUTHORIZED`, `TASK_TRANSFER_RECOVERY_REQUIRED`, `TASK_TRANSFER_STALE_CONTINUITY`, `TASK_TRANSFER_STALE_GENERATION`, `TASK_TRANSFER_STALE_PACKAGE`, `TASK_TRANSFER_STALE_ROUTE`, `TASK_TRANSFER_TASK_ID_LOCKED`, `TASK_TRANSFER_WITHHELD`, and `TASK_TRANSFER_WRITE_FAILED`.

## Integration boundary

### 固定锁与运行态退出

当前 Task 记录、所有权、阶段和会话指针写入共用固定布局锁，不再新建每任务、
每阶段或每会话的 flock 锚点。旧版描述中的 per-task ownership lock 指该序列化
责任，当前实现由固定布局锁承担。固定锚点即使零字节也不删除。

`task.py runtime [<task>]` 默认只预览旧 update marker、已知空会话投影及退役协议锁；
相同入口加 `--confirm <digest>` 在布局锁内复查精确指纹并退出候选。旧锁还须确认没有
持有者和等待者，并证明 writer 已迁移；`/proc` 扫描不完整时保留。未知字段、
非空任务或 run、符号链接、活动所有权及恢复事实均不退出。不按年龄判断失效。
旧锁仅限有实际历史writer的sessions、task-phase、continuity和task-ownership；
task-ownership-fences没有逐记录锁writer，不能仅凭空文件或相似名称退役。
终态委派的 inspect 和历史上下文验证保持只读，不查询 provider 或恢复任务权限。

`task.py list`文本与JSON过滤同一批任务；父任务不匹配过滤条件时，仍检查并显示
匹配的子任务。文本总数保留展示行数，open只计planning／in_progress，
completed／cancelled另计history，不将终态历史称为未关闭任务。

验收编号、覆盖表及推进边界解析共用原Markdown围栏识别，忽略示例中的标题、
编号和表格；只有真实正文建立覆盖或保留步骤，格式检查使用同一围栏规则。

Implementation authorization stores `contract_ref`, the SHA-256
`contract_revision` produced by the phase artifact digest algorithm,
`approval_ref`, and `task_route_revision`. Starting implementation, accepting
phase results, and closing the task recheck the authorized contract and all
accepted artifacts. A changed contract requires review and fresh authorization,
including routes that omit the design phase. `task start` keeps its pointer
selection behavior but warns and withholds implementation state changes when
the contract is stale. Delivery acceptance does not terminate a task: return or
route can invalidate the affected results before explicit completion.

An accepted design awaiting implementation authorization can explicitly return
to that design phase or an earlier affected phase. Return invalidates affected
acceptance and authorization; it does not silently re-accept an edited contract.
Implementation start readiness requires the implementation phase to be active,
so `blocked` and `waiting_user` retain the task pointer without starting work.
`delegate-start` checks that readiness and the parent's ownership fence before
external dispatch, and accepts only planning or in-progress children. Pending
parent transfer and terminal children cannot launch or reuse delegated work.

Bound delegation safety controls use `assert_task_safety_allowed`, not ordinary
task mutation permission. Before target claim only the recorded source may
observe, stop and preserve; after claim only the recorded target may do so.
An explicit pending/consumed recovery fence grants that recorded recovery target
only these bound safety controls until resource closure, not task mutation,
new dispatch, implementation or delivery acceptance.
Foreign sessions and delegated nodes remain fenced. This exception cannot
change task/phase facts, accept delivery or grant new implementation rights.

`pennix-session-handoff` may call these commands as an optional adapter. Its package readiness, source lifecycle receipt, target admission, and retention archive remain separate from Trellis phase and task status. The adapter must not write task pointers or Trellis runtime records itself.

## 恢复路径的校验与验收

`transfer recover` 是独立的显式恢复入口，不等同于普通 `claim`。它要求当前代次、包、现场摘要、明确用户授权及原因；未决Teamwork产物仍须先结清。对准确绑定的委派，先持久化`recovery_required`、新目标和恢复历史，再要求资源关闭。未关闭时只授予准确恢复目标原生安全观察／保全／停止权限，原owner及第三方不能操作，普通Task写入、派发、接受仍禁用。关闭或保全后回读当前摘要及代次，以同一`recover`继续；不能用claim／consume跳过资源门禁。原pending恢复仍校验原路线，清理旧指针后返回`ready`。

对 `consumed` 的恢复允许消费后合法产生的路线及 Git 变化，但必须显式核对本次 `status --include-current` 的当前摘要。恢复先把旧目标、代次、路线、原因和请求者写入 `recovery_history`，持久化新代次、目标及 `recovery_required` 围栏，然后只清理旧目标仍指向本任务的指针；全部成功才登记新目标 `consumed`。源包及源 `continuity_digest` 不变，不需要再次交接、claim 或 consume。失败后读回当前代次并使用 recover 重入；同一目标及相同现场的重试不再递增，第三方或新现场必须重新隔离并留审计。普通 claim/consume 不接续这种中间恢复。

Consumed 恢复不改调用者的当前任务指针，可在其持有另一 consumed 任务时执行；随后经独立授权的 `task.py start` 选择任务。恢复及 start 均不解除 blocked、不变更生命周期或实施授权。已经是 consumed owner 时应直接 start，不重复恢复。围栏约束 Trellis 原生写入口，不是操作系统文件权限或旧执行者已停止的证明；真实业务接管前仍须由业务 owner 处理可能直接写源码的旧执行者。普通 `claiming` 仍拒绝第三方接管，禁止借恢复改写原包来源。

节点在每次原生上下文校验时另核父子Task所有权：已有owner记录但尚未consumed时停止业务工具，不把旧implementation投影当作恢复期许可。此检查不强杀在途进程、不清claim，也不替代原生退出证明。恢复权限仍只适用于原绑定对象，未知创建不能猜认新对象；没有新增公共Paseo接管接口。

`delegate-bind` 冻结子任务 PRD、角色摘要、基线提交、结果路径和父任务授权；`delegate-start` 在创建资源前核对它们、Paseo 可达性和参数大小。子代理不能写任务事实、指针或运行态。历史执行记录保留，重命名后查找使用原始标签。`delegate-reconcile` 先预览进程与工作区关闭、分支集成和工作树状态，再以显式原因及授权记录退役；缺少资源映射或终止证据时拒绝推断完成。

任务命令共享布局锁；解除委派关联先核验资源关闭，第二份记录写入失败恢复第一份。实现合同异常返回结构化错误，不能先切换活跃任务指针再发现授权无效。所有模板与 dogfood Python 副本保持字节一致。

| 条件 | 原生结果 |
| --- | --- |
| 缺少明确用户授权 | `TASK_TRANSFER_NOT_AUTHORIZED` |
| 包摘要或当前代次不匹配 | `TASK_TRANSFER_STALE_PACKAGE` / `TASK_TRANSFER_STALE_GENERATION` |
| sealed claim 未明确确认已变化的现场摘要 | `TASK_TRANSFER_STALE_CONTINUITY` |
| 原阶段路线、输入或实施授权变化 | `TASK_TRANSFER_STALE_ROUTE` |
| 源会话自接管或其他目标恢复中间态 | `TASK_TRANSFER_WITHHELD` |
| 已消费任务由非当前目标再次交接，或复用原包 | `TASK_TRANSFER_WITHHELD` / `TASK_TRANSFER_STALE_PACKAGE` |
| 源指针清理或目标指针写入、验证失败 | `TASK_TRANSFER_RECOVERY_REQUIRED`，保留记录目标与当前代次 |

正常路径是源会话 `retire` 后目标 `claim`、`consume`；恢复案例是未绑定目标先以
`status --include-current` 完整核对现场，再显式钉住摘要接管 `sealed`。拒绝案例包括
复用旧摘要、错误代次、第三方恢复 `claiming`，以及改写来源绑定。

`test/scripts/task-workflow.integration.test.ts` 以真实隔离仓库验证上述路径，断言源
指针清理、目标指针、同代次重试、旧目标拒绝、不可变来源及 `task.json` 不变；既有
正常交接与 retarget 回归必须同时通过。`status --include-current` 必须保持读取者无任务绑定。

错误做法是先 `start` 伪造接管现场，或把当前 Git 投影写回来源摘要；正确做法是通过
原生只读投影核对与显式 claim 恢复 sealed 来源。consume 后直接按当前任务继续工作；
再次交接必须由当前 owner 在新的明确授权下创建新包，不同步或重新消费旧包。

## Native Codex turn exit evidence

`common/task_turn.py` owns the shared CLI/Hook decoder and exit checks. It
stores one `turn` object in the existing direct session file, preserving
pointer and run fields. It never writes task lifecycle, phase acceptance or
implementation authorization.

On the verified POSIX Codex interface:

```text
python3 .trellis/scripts/task.py turn show
python3 .trellis/scripts/task.py turn record --kind bounded_reply \
  --user-instruction 'Inspect this file only.' --result 'Inspection complete.' \
  --evidence-ref research.md
```

Readonly `show`, `turn --help` and `turn record --help` need no write ticket
or live turn identity. They never establish exit evidence or emit an allow
decision; native tool permissions stay on their ordinary path. The shell bridge
still refuses compound/expanding invocations rather than interpreting shell
syntax; do not broaden a readonly match into a ticket for a later write.

For a write, run one direct Python command from the project root. Python's `-X utf8` is
supported; shell expansion, pipelines, backgrounding and nested scripts are
not. PreToolUse on the existing shell bridge injects an exact
`--invocation-ticket` through native `updatedInput.command`. The CLI consumes
that ticket once under the layout lock, checking native session/turn, tool
invocation arguments, TTL, task record and current artifact digests. No recent
ticket lookup or `allow` decision substitutes for that reference. Codex 0.172.0
requires `permissionDecision: allow` alongside `updatedInput`; return this pair
only for the validated ticket rewrite, preserving every other tool argument.
Native approval and sandbox restrictions must remain independently effective,
as verified by real-host denial tests before release. Unticketed
`show` can report absent identity; it cannot grant exit evidence.

Controller-only turn hooks must route Paseo nodes through the existing
`worktree_delegation.node_context` validator before any turn/session write.
Native subagent events remain excluded by their host identity. Stable locators
resolve `context_ref`; they do not carry all execution fields themselves.
Initialized targets do not become control roots. Invalid/stale delegated
context produces a blocker without falling back to ordinary controller work.
The shell bridge issues no controller identity/turn ticket to delegated nodes.
Verify the actual shipped Hooks in an initialized target as well as synthetic
hook inputs; a trusted inventory alone is not execution evidence.

Exit kinds are `bounded_reply`, `task_complete`, `waiting_authorization`,
`waiting_input`, `external_block` and `user_stop`. Ordinary bounded replies have
no scope: the complete current native instruction and exact final result
excerpt are required. Retired inspection/explanation/maintenance/handoff-admission
scopes are rejected by both the CLI and Stop, including old runtime evidence.
Use mutually exclusive `--user-instruction-file` for UTF-8 multiline or long
instructions without changing shell-ticket syntax. Files must be regular,
readable, valid UTF-8 and within the native 1,048,576-character limit; keep
temporary instruction files in registered scratch, not Git. Native attachment-only
empty text is permitted for ordinary bounded replies, but not user-stop or
formal candidate presentation. Native completion
or delivery facts are required for task completion. Waits require accounting
for independent work, matching native phase state where applicable and an
explicit final question; Stop checks the question digest against the final
assistant message. An unrelated bounded request's wait may bind its complete
current instruction rather than freeze the active task; independent task intake
requires the same source binding. Formal approval candidates and reserved-step
waits still require their original native facts, not this exception.
User-stop evidence binds the actual submitted prompt
digest, not Hook feedback. Evidence references and classification remain
reviewable claims, not proof of natural-language correctness or permission.

Keep automatic bounded replies available during active tasks; do not impose a
blanket active-task ban or ask for a new pause confirmation on every short
request. A local batch or status answer still does not finish an authorized
objective. Real waits name their dependency, release owner, resume condition
and actual native entry; without an arranged event or continuation mechanism,
report the need for another real input instead of promising an automatic wake.

PreToolUse marks native questions pending and invalidates old exit evidence
before dispatch, including cancellation paths without a successful
PostToolUse. PostToolUse checks the same invocation and question IDs, records
only digests/status, rejects conflicting repeats and never fabricates answers.
Unknown pending questions also prevent a newly recorded exit; a second
`bounded_reply` cannot turn a missing PostToolUse into an observed answer.
A known cancelled/incomplete response remains non-authorizing but no longer
counts as unknown pending. Explicit user-stop keeps its prompt-bound path.
Pointer changes preserve the turn object; task moves or artifact changes
invalidate old exit evidence. Runtime cleanup retains this control-bearing
session instead of classifying it as an empty pointer.

Stop rechecks evidence and can request at most two corrections in the same
native turn. `stop_hook_active` is not completion evidence. Interrupt keeps
the user interruption; malformed state, missing identity or a spent correction
budget produces a visible finite failure, not an infinite loop or successful
completion. New user input invalidates old evidence; repeated identical prompt
delivery and compaction do not reset the current counter. Disabled, untrusted,
unloaded or incompatible hooks are not functioning protection.
The same native session/turn with different prompt content is a conflict,
not new input: retain the complete prior state and refuse replacement.
A stored native session mismatch is likewise refused even for a new turn.

`test/scripts/task-turn.integration.test.ts` exercises real Python CLI and
Hook processes in temporary projects. Native model/transport behavior and
actual installed trust/loading remain separate acceptance evidence.
