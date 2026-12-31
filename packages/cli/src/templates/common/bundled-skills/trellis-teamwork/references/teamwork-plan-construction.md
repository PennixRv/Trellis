# Teamwork plan construction

The current phase coordinator constructs one Teamwork plan when a bounded
teammate call is useful. The plan is a runtime input, not a second task plan.
It records the task and phase context that produced it:

```text
task_id
phase_id
task_route_revision
input_revision
plan_summary
coordination_mode
```

The plan also freezes the Teamwork Session, batch, protected targets,
and ordered `assignments`. Each assignment has an `assignment_id`, selected
profile/configuration, selection reason, task input, scope, optional lens,
source digest, acceptance criteria, and an explicit retry budget. The native
constructor resolves the effective provider/model/effort/options and common
plus professional instructions, then publishes schema-3/4 plans and briefs.
Claims also use schema 2; new launches freeze `reportVersion: 2`. Historical
frozen launches without it continue to read schema-1 reports. Do not hand-author frozen
execution objects, role or capability digests, claims, or plan hashes.

Use the native task lifecycle for task status and acceptance. Teamwork records
coordination facts and teammate reports; it does not write `current_phase_id`,
task status, phase acceptance, or delivery readiness. Accepted reports and
their evidence become task-owned acceptance inputs. Temporary plan, queue,
attempt, and verification data may be removed when the batch ends according to
the task's retention rule. The Teamwork Session itself has its own lifecycle.

## When to construct a plan

First decide whether delegation is worthwhile. Parallel tool calls, bounded
search and local calculation do not require another model session. Keep quick
checks, shared-root-cause work and final synthesis with the main agent unless
the user explicitly requests an independent contribution.

| Situation | Choice and timing |
| --- | --- |
| Several substantial independent evidence questions | Use general coordination once their inputs are ready and parallel work can reduce critical waiting or isolate substantial reading. Split by complete questions, not files or available slots. |
| One self-contained investigation with substantial separate context | A single general assignment or advisor may be worthwhile; name the context benefit and return only the necessary findings and evidence. Large tool output alone is not sufficient. |
| A consequential candidate needs a fresh challenge | Wait for a stable candidate and a falsifiable question. Start with one advisor; use committee only for genuinely useful distinct lenses, with independent histories. |
| Frequent back-and-forth, one unresolved interface or a shared root cause | Keep one owner until that dependency is settled. Do not dispatch consumers to wait for an unfinished producer. |
| Simple work, routine self-check or final aggregation | Do it in the main agent. Do not turn short serial steps into several assignments, or start a new batch solely to handle the last remaining item. |
| Explicit user request, permission or suggestion | Follow a request within its scope; treat permission or a suggestion as an available method to consider, without asking again. Do not use a rigid time or member-count rule to override it. |

For an agent-selected dispatch, explain the concrete benefit and configuration
choice in the existing `selection_reason`: what gap the member resolves, why it
is worth transferring, and how the main agent will use the result. This is a
brief judgment, not a new approval, cost score, schema field or promise of savings.
Use the smallest useful number of assignments; defaults and capacity are not
headcount targets. A single short consultation can still be useful when its
independent judgment is the requested result.

Use a plan for bounded evidence with a clear report destination. Keep dependent
steps and shared source edits in the main task flow; use a forum Teamwork Session
when peer discussion needs durable threads and status history. A forum does not
waive the benefit, readiness, role or permission checks.

Before dispatch, read the active task plan, current phase checkpoint, relevant
specs, and the generic teammate role card. Freeze the input revision and route
revision after the coordinator has selected the scope. If those values change,
construct a new plan rather than mixing results from different task inputs.

Construct and run through the native entry points:

```bash
trellis teamwork config --profile review --mode advisor
trellis teamwork plan <draft.json> --task <task-dir> --output <task-dir>/plan.json --dry-run
trellis teamwork plan <draft.json> --task <task-dir> --output <task-dir>/plan.json
trellis teamwork batch <task-dir>/plan.json --task <task-dir> --preflight
trellis teamwork batch <task-dir>/plan.json --task <task-dir> --json
```

The draft is a JSON object with `schema_version: 4` (legacy isolated drafts may use `3`), the binding fields above,
safe `batch_id` and `session_id`, optional `requested_capacity`,
`default_execution_budget_seconds` (default `2400`) and `protected_targets`,
and explicit `assignments`. Do not specify a batch `deadline`. A minimal member is:

```json
{
  "assignment_id": "review-a",
  "profile": "review",
  "configuration": "codex-sol",
  "selection_reason": "Use the requested reviewer for a fresh check of this stable contract; its finding will decide acceptance without repeating the main implementation work.",
  "summary": "Check stale-response handling in the supplied candidate",
  "scope": "src/example.ts",
  "input": "The candidate and its current source references are attached. Can a delayed response from object A overwrite object B after switching to B? Trace the request identity checks and report a counterexample or the guard that prevents it; do not wait for another assignment or edit source.",
  "source_digest": "<SHA-256 of the selected source evidence>",
  "acceptance": ["Answer this question using the attached current candidate, cite precise source locations, and explain the observable impact or the evidence that rules it out"],
  "max_retries": 0
}
```

Optional member overrides include `execution_budget_seconds`, `provider`, `model`, `reasoning_effort`, and
adapter-supported `options`; context comes from `context_files` and
`context_manifests`. A schema-4 Codex member may explicitly set `auto_resume: true`
to permit at most one same-thread recovery inside the original batch and remaining
execution budget. Omission grants no automatic recovery; `max_retries: 0` is not
such authorization. The CLI owns native retry detection, verified stop and recovery,
not the main agent. Unknown exit, delivery, configuration or budget prevents replay.
Committee members additionally need distinct `lens`
values and otherwise share the same task/evidence/acceptance contract. The
constructor creates their evaluation group. Read the configuration matrix
before choosing candidates. Output must be inside the selected task under
this project's `.trellis/tasks/`; existing immutable artifacts are preserved.

Leave execution budgets unset for ordinary managed work. The component default
is an execution allowance, not a prediction of completion time. New managed
plans reject batch or member overrides below that default; raise a budget only
when the work warrants it. Use `teamwork run --timeout` for independent short
probes, not for managed assignments. `--dry-run` displays each member's budget
and source and validates the plan without writing artifacts.
`--preflight` validates frozen inputs, current native task revisions and
capacity without launching a provider; `processProbe: not_run` means accounts,
models and transport have not been tested by that command. Actual dispatch
negotiates provider model and effort and fails explicitly if unsupported.

### 同批相关工作包采用显式共享组

构造者须主动判断历史共享许可，而非机械地一包一线程。允许互见资料、输入及已正常
交付结果的连续研究包使用schema4，并在各自完整assignment中声明相同`reuse_group`，
例如`"reuse_group": "update-recovery"`，同时显式声明
`"history_visibility": "reuse_group"`，表示允许看见组内前序原生输入、工具输出和结果。
构造者先核完整资料许可；该声明不是文件系统隔离，也不授予新资料读取或动作权限。
明确排除或互盲的包必须隔离，不能靠更新提示抹除已存在历史。
角色、模型、effort、配置和资料许可仍须兼容；
任务正文、lens、验收及报告路径不同是正常差异。不同包无需使用相同`source_digest`，
但每包和累积祖先的真实context来源都必须保持有效。

互相独立的审查不得共用历史。同一审查线内部允许顺序处理的包，除同一`reuse_group`
外，须声明`"evaluation_group": {"id": "storage-line", "kind": "review_line"}`。
不同线、committee互盲成员及其派生链保持隔离；不能用general模式取消该要求。
未分组即隔离。存在“前包必须先被接受”的业务依赖时，拆成先后计划，不在同批借用
尚未接受的结果跨过该前提。

协调器先按原FIFO取就绪包，再选本批最早结算、空闲且兼容的线程；兼容线程仍忙时，
有容量就新建，不阻塞队首或将线程固定给slot。并发8可滚动处理24包；不同共享组
可能产生超过8条历史线程，但同时执行始终受原有效容量限制。资格只存在于本代
协调器，批末丢弃资格，不删除原生历史。

Codex每包仍启动独立进程和scope；接续用原生`thread/resume`，提交新turn及完整当前
brief。原最后完成turn、实际配置／权限／工具、可执行身份、完整报告摘要链和全部
祖先来源共同决定能否写入；未知、外来turn或来源变化不能靠换新线程掩盖。
调用期间须保持无外部并发写入同一原生线程；Trellis共用准入锁只覆盖同一存储根内
的managed／interactive入口。

Claude、Copilot和DSH在本版本保持逐包隔离；同组声明不代表这些transport已实现跨包
接续。Codex的真实协议核验在发送输入前执行，`--preflight`不启动provider，也不证明
账户、原生尾页／配置或实际复用已成功。共享不是`resumeOf`，不补重试额度，不省略
新包必需输入。失败或未知线程退出候选；进程未知、报告损坏及恢复仍走原核销入口。

旧计划及报告保留原字节和历史读取，不全量重冻或迁移。缺显式组历史声明的旧计划仍可
隔离执行；预检准确报告不能跨包借用，不把组名追认为新许可。已开始的原尝试与同包
恢复保留原来源、授权、退出和预算合同，不给旧历史补签。Task已接受依据通过原生
`phase verify`校验实际接受文件／省略合同，不复制正文或自动把这些文件注入队员；
额外资料仍显式声明。旧show查询继续可读损坏或陈旧状态供恢复。

Invoke one foreground `trellis teamwork batch` command and wait for its
receipt. The CLI owns FIFO admission, capacity, provider waits, retries,
cancellation, report acceptance, and settlement. The main agent does not
schedule per-assignment waits or retries. A member's budget starts only when
the provider confirms the assigned input has begun. Queue time, launch and
handshake do not consume the budget. A member's expiry stops and drains that
member; the other members and the queue continue within the shared capacity.
Legacy frozen schema-2 plans still use their original batch deadline.

### Foreground host continuation

On Codex, launch the known long batch (or managed resume) with `exec_command`
and `yield_time_ms=30000`. If it yields a session, the first and every later
continuation use `write_stdin`, the original `session_id`, `chars=""`, and
`yield_time_ms=30000`. Do not start with short polling probes. For example,
after the tool returns session ID `12345`, the continuation arguments are:

```json
{"session_id":12345,"chars":"","yield_time_ms":30000}
```

Use the actual returned ID, not this example value. A wait is an upper
bound: completion can return early. An empty slice or elapsed wait does
not finish the batch or justify a shorter next wait. Continue the same
handle without repeated progress reasoning, instruction reads, unrelated
status calls, or another batch. New user questions take precedence without
cancelling healthy teammates; explicit stop or takeover follows its instruction.
Other hosts use their own declared blocking/continuation interface and bounds.
Host wait windows never change the member execution budget or accept the result.

### Disposition after collection

After the batch or managed resume is fully collected, read each report and
check the evidence needed for its frozen acceptance criteria. Record the
exact inspected artifact with `teamwork review` before subsequent implementation,
unrelated work, or final delivery. Use `--assignment`, the returned artifact's
`--report-sha256`, `--decision accepted|final_failed`, and an evidence-backed
`--reason` against the original plan and task. Inspect the resulting receipt.
Necessary bounded evidence reads may precede the decision; unresolved facts
must not be auto-accepted. Do not postpone report disposition until the
suggested fixes pass: report acceptance is not product acceptance or native
task acceptance. Starting a fix or agreeing in prose does not record review
or update the capsule.

For a necessary longer investigation, specify useful milestones in the brief
and keep verified findings, source locators, limitations and remaining questions
in the existing attempt's `worklog_path`. Do not require timed heartbeats or
extra progress files for short work, or prewrite a supposedly complete report.
After native collection, the main agent may read evidence needed for disposition.
Confirm the original exit before taking over the work; a worklog is not an
accepted report or permission to retry. Reuse a sufficient checkpoint rather
than starting another aggregation assignment.

If the host handle becomes unavailable, observe only that original frozen plan
with `trellis teamwork reconcile <plan> --task <task-dir> --wait 30`. This is
bounded read-only recovery, not another batch or a new execution deadline.
Only a verified durable receipt exposes a settled result; reports still need
main-agent review. Coordinator loss follows explicit reconciliation and never
proves provider termination by itself.

If a managed Codex attempt exited abnormally or expired and has no usable
report, resume it only with explicit approval:

```bash
trellis teamwork resume <original-plan> --task <task-dir> \
  --assignment <assignment-id> --attempt <old-attempt-id> --approval-ref <reference>
```

The command uses the exact original thread, assignment, model and role. It
waits in the foreground for the new attempt and returns its own linked receipt
without changing the original receipt. Reentering the same request cannot
launch another attempt. If the command handle is lost, consult the managed
resume plan and reconcile its reservation before doing anything else.
`spawn --resume` remains an interactive operation; its reports do not become
managed results. A linked `retry` starts a new round, not the old thread.
Only a legacy schema-2 retry takes `--deadline`.

A valid `blocked` report with evidence enters `AWAITING_REVIEW` after its
attempt ends. The CLI continues the remaining FIFO work and preserves the
report for the main agent's disposition. An absent report alone does not
trigger a retry. The original coordinator may retry once after a verified
transient provider failure, provided no report was written and the frozen
retry allowance and remaining member budget (or legacy deadline) permit it.
Review may take place after execution ends; the CLI checks the report's
delivery fact rather than using the review time. Content refusal, invalid reports and
unverified exit do not trigger an automatic retry. First attempts take
priority over retry admission to the shared budget.

`run` and `spawn` operate interactive sessions and do not bypass batch
reconciliation. A restart returns a durable terminal receipt or
`RECONCILIATION_REQUIRED`; it never silently replays an uncertain attempt.
Before returning a recovered terminal receipt, the CLI checks the frozen plan,
all assignment dispositions, terminal attempt and teammate facts, capacity
leases, projection issues, and the exact receipt event. It may reconstruct a
missing receipt only from consistent terminal facts. Capacity reservations
survive a coordinator crash because a dead coordinator does not prove its
provider processes exited. Do not delete an unresolved reservation to make
another batch fit; inspect ownership and terminal evidence. An unreadable or
conflicting recovery state retains the reservation and original evidence; it
does not authorize a replacement dispatch.

## Teamwork Session and forum commands

Create and inspect the durable runtime object with the native CLI:

```bash
trellis teamwork create <name> --type chat|forum \
  --task .trellis/tasks/in_progress/<task-dir> --description "bounded discussion"
trellis teamwork list [--scope project|global] [--all]
trellis teamwork messages <name> [--raw]
trellis teamwork send <name> --as <agent> --to <worker> --stdin
trellis teamwork wait <name> --as <agent> --from <worker> --input-seq <seq> --json
trellis teamwork forum <name>
trellis teamwork thread <name> <thread-key>
trellis teamwork context list <name> [--thread <thread-key>]
```

Use `--scope global` only for a deliberately shared board; the default project
scope is isolated by the current project bucket. `create` also accepts
`--labels`, `--cwd`, `--by`, `--force`, `--context-file`, `--context-raw`, and
`--ephemeral`. Ephemeral sessions are hidden from `list` unless `--all` is
passed and are intended for short-lived coordination.

For a forum, append structured thread events with `opened`, `comment`,
`status`, or `summary` and inspect the reduced board or event timeline:

```bash
trellis teamwork post <session> opened --as main --thread design \
  --title "Design question" --description "What needs evidence?"
trellis teamwork post <session> comment --as reviewer --thread design \
  --stdin
trellis teamwork post <session> status --as main --thread design --status open
trellis teamwork post <session> summary --as main --thread design \
  --summary "Evidence collected"
trellis teamwork forum <session> --status open
trellis teamwork thread <session> design
trellis teamwork thread rename <session> design architecture --as main
```

`post` can also replace labels or assignees and attach thread context with
`--context-file` / `--context-raw`. Session-level context uses
`teamwork context add|delete|list`; context deletion appends a durable
projection event rather than rewriting the event log. Use `title set` and
`title clear` for the display title.

Use `--stdin` or `--text-file` for long message and thread bodies. `messages`
supports `--raw`, `--follow`, `--last`, `--since`, `--kind`, `--from`, `--to`,
`--thread`, `--action`, and `--no-progress`. `--kind` selects runtime event
kinds; it is not a user-defined tag. Read forum summaries and thread
projections through the CLI before inspecting raw event storage.

Remove settled runtime state deliberately. `rm <name>` previews one session;
live or unresolved teammates block removal rather than being stopped.
`prune` previews a set using one of `--ephemeral`, `--empty`, `--idle <duration>`,
or `--all`, plus `--keep`. Continue incomplete scans with the exact native
cursor before confirming. Deletion requires the current `--confirm` digest
and `--exclusive-window <agreement-ref>` for an actual, still-effective external
writer pause; prune additionally requires `--yes`. Read every per-session
result and preserve partial deletion's native continuation. Authorized
kill/reconcile remains separate. Never use session cleanup as a task archive
operation.

## Result handling

Agent callers always request the machine view: `run --json`, `batch --json`,
or interactive `wait --json --from <one-worker> --input-seq <seq>` using the
sequence returned by the targeted send. The common envelope has
`schemaVersion: 1`, `kind: trellis_result`, `mode`, `association`, `execution`,
`reports`, `semanticValidation: not_run`, and `disposition`. Execution facts
are distinct from report validation, model content status, and task acceptance.
`execution.stopped` describes confirmed process cleanup; a persistent wait
leaves its worker running. Parse stdout as one JSON object; diagnostics use
stderr. CLI argument-parser errors may precede this result contract.

Each new content report has `schema_version: 2`, `status` (complete, blocked,
incomplete, error), nonempty `answer`, nonempty `evidence` entries with
`id`, `locator`, `summary`, and arrays `limitations`, `unresolved`, `deviations`.
Interactive replies return this JSON directly, with no report file or invented
batch identity. Batch reports additionally copy the assigned task, batch,
assignment, attempt, teammate, plan, phase, route, input and source identities
into the exact report path. `done` is emitted by the adapter, not by the model.

Batch machine results expose validated report content, association, report path
and SHA-256. Missing or invalid accepted artifacts fail validation; historical
schema-1 content is explicitly `legacy`, never synthesized as a valid new
answer. Retention may remove failed-attempt artifacts. Main-agent semantic
review checks the answer and evidence against the acceptance criteria; shape
validation does not perform that review or change native task acceptance.

`complete` can report a supported negative conclusion: the assigned question is
answered and its acceptance criteria are met. An optional check's limitation
does not alone prevent completion. Otherwise select `error` first when an
unrecovered execution failure prevents completion, then `blocked` for a missing
necessary input, permission or environment, otherwise `incomplete` for unfinished
assigned work. Missing necessary evidence is not a negative finding. Retain
overlapping limitations, obtained evidence and remaining scope in the report.

The coordinator returns `AWAITING_REVIEW`, `ALL_ACCEPTED`, `SETTLED_WITH_FAILURE`, or
`RECONCILIATION_REQUIRED`. For `AWAITING_REVIEW`, read every report and its
evidence, limitations and unresolved items, then use `trellis teamwork review`
with the exact task, batch and assignment identity (see `review --help`).
Accept or reject that exact report through the native interface; do not edit
receipts. `final_failed` settles its disposition; it neither authorizes nor
automatically dispatches another attempt. Any rework requires a separate,
authorized task-level decision and the applicable native recovery or new-plan route.
For `ALL_ACCEPTED`, review every accepted report
against the phase contract, record the evidence in the task-owned artifact, and
use the native task acceptance gate before advancing. For
`SETTLED_WITH_FAILURE`, review the failure reports and blockers, do not accept
or advance the phase, and decide the next task-level action through the native
workflow. For `RECONCILIATION_REQUIRED`, stop dispatch, retry, and cleanup;
preserve the reported runtime evidence and reservation for explicit
reconciliation. A receipt is a runtime fact, not phase acceptance. A formal
session handoff is an independent, lower-priority continuity artifact and does
not represent a phase transition.
