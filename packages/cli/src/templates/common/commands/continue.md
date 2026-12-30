# Continue Current Task

Resume from the active Trellis task and its current phase. The task record and phase route are authoritative; do not infer the phase from artifact presence or session history.

## Resolve the current task and phase

- Reuse the project and active task already established by startup or the host. Run `{{PYTHON_CMD}} ./.trellis/scripts/get_context.py` only if they are missing or may have changed.
- Follow the current phase breadcrumb to its bundled Skill and `workflow.md`. If the breadcrumb is unavailable or the task, phase, or workflow source changed, use `get_context.py --mode phase` for the phase guide and `task.py phase show <task>` for the current phase and authorization.

Use the task CLI to inspect or change phase state. A resume does not itself accept an artifact, grant authorization, or move the task.

Without hook context, use `{{PYTHON_CMD}} ./.trellis/scripts/task.py phase show <task>`
and explicitly read the applicable spec indexes and guidelines. If the route is
missing, inspect the Goal Exploration and Requirements Confirmation Phase baseline and recorded authorization, choose the ordered
phases with evidence for omissions, then initialize through the native CLI.
Reuse existing confirmations; resume only the known unfinished action.

Task lifecycle status, business phase and current implementation admission are separate. `in_progress` does not prove the current phase is implementation or that authorization survived a return. `task.py start` can bind the session without starting implementation. Read `phase show` and the lifecycle when the breadcrumb is absent or conflicts with the known task; an accepted closeout with no active phase still needs native `complete` or `cancel`. Resume from verified references without reloading unaffected history. `completed` and `cancelled` are terminal lifecycle states.

When the contract records a progression boundary, use `task.py phase assess <task> --step <id>` to check its business scope. Reuse current authorization even if `start` has not run; then satisfy the native start or external admission requirements before acting. Resume independent steps, not a new round of approvals for the same scope.

## Phase operations

先判断本次真实新输入对范围、停止点和授权的影响，再续仍有效的未完动作；没有新业务指令的压缩或恢复才直接沿已知断点推进。有界只读请求不自动续旧写入，普通进度问答仍按当前授权继续，局部停止只影响所指范围。Reassess auxiliary methods only when the problem, phase, or available capabilities have changed; reuse still-valid Skill bodies and decisions. Select relevant host-declared methods directly, or use an available workflow router for unclear combinations. Do not restart discovery, preload a collection, infer paths from old summaries, or repeat settled questions. Auxiliary methods do not change task state or action permissions.

Use the native task CLI for phase artifact revisions, acceptance, evidence-backed skips, waiting, blocking, resuming, returning to an earlier phase, route changes, implementation authorization, completion, and cancellation. Read task.py help for current arguments. Do not create a second status record or use formal session handoff to resume task work.

If an unavailable session still owns a consumed task, inspect `task.py transfer
status --task-id <id> --task-path <path> --include-current` and reconcile the
live projection first. With an explicit user request, the direct target session
can use `transfer recover` with the existing package ID/digest, observed
generation, current continuity digest, and a reason. This recovers consumed
ownership without another handoff or claim/consume cycle. It preserves the
caller's current task, including another owned task; use `task.py start <task>`
separately when switching is authorized. Recovery and start do not lift a user
pause or grant implementation authorization. A failed recovery must be read
back and retried at its recorded generation, not bypassed by editing runtime
files.

若原绑定委派尚未关闭，显式recover会先固定新的安全恢复目标并保留
`recovery_required`。该目标可以沿原`delegate-*`入口观察、停止派发和保全准确对象，
不能新派发、接受交付或修改Task；原owner及第三方仍禁用。收口后用
`transfer status --include-current`回读当前摘要和代次，再以recover完成，
不借claim／consume绕过门禁，也不重发未知创建或发送。

When a real answer arrives or a blocker clears, record that evidence first. If
the current phase is `waiting_user` or `blocked`, run native `phase resume`
before refreshing artifacts or accepting results; then recheck the current
revision and authorization. An answered question, a passing local test or a
progress update is not a request-completion boundary. Continue independent
authorized work; pause only actions that depend on the unresolved input.

Compare the latest request with the original unfinished objective before
ending a turn. A completed batch, status answer or successful check does not
replace the agreed endpoint. Genuinely bounded requests may finish without
completing or freezing an unrelated task. Follow workflow.md for the current
request-bound exit evidence, not retired scope labels.

For a real wait, identify the dependency, who can release it, the resume
condition and the actual native resume entry. Use an already authorized
subscription or continuation mechanism when available; without one, state
that another real input or existing external event is needed. Do not promise
automatic resumption, create a scheduler or poll indefinitely.
