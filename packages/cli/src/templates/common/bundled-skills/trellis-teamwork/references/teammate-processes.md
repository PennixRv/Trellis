# Teammate processes

The coordinator creates a queue fact and an immutable claim for each
assignment, dispatches the selected provider, waits for a terminal host fact,
and validates the report against the assignment identity, source digest,
evidence, path, secret, and symlink rules. The teammate writes only its
current attempt artifacts. It does not modify product source, Git state, task
status, or another teammate's artifacts.

For useful takeover checkpoints in a longer assignment, use the existing
`worklog_path` within the brief's result scope; see the milestone guidance in
`teamwork-plan-construction.md`. A checkpoint is not a completed report or
permission to extend the attempt.

Managed schema-3/4 plans start an execution clock only at provider-confirmed
input, after queue, launch and handshake. Expiry drains that member and
returns its slot after verified exit; it does not cancel other members. A
permitted mechanical retry cannot replenish execution time already spent.
An admission failure before input ends the assignment without marking the
attempt or teammate running. For Codex, check the entire MCP directory within
one 30-second window, shortened by cancellation or an earlier deadline.
Recheck only a starting registration. A cached tool list cannot establish
readiness. For an unavailable Copilot model, check `/model` in the same account
against the frozen profile; do not switch models automatically.
Legacy schema-2 plans still stop admission and cancel active attempts at
their frozen batch deadline. A `blocked` report with evidence stays available for the main
agent's review after the attempt ends and does not stop later FIFO work.
An ordinary wait continuation stays on the same provider process and attempt identity
and does not send another provider prompt. Use `teamwork resume` only after
verified exit of an eligible Codex attempt and explicit approval.
An uncertain command, changed host identity,
incomplete report write, or unconfirmed cancellation enters reconciliation and
is not automatically duplicated. Reconciliation is a runtime outcome; the
task coordinator decides whether a later task phase needs a return.

schema4的跨包Codex接续是本批已结算线程的新turn，每包仍有独立attempt、进程、
scope、claim和报告。它不同于同包`resumeOf`，也不复用旧timer或旧包任务权限。
新输入前核准入锁、原生idle状态、准确最后完成turn、有界工具尾页及实际配置；
检查和握手不消耗新包执行额度。原生页不完整、未决工具、外来turn或来源变化时
保留不确定性，不重复发送。正常`complete`交付且确证scope退出后才回到候选，
`blocked`／`incomplete`／`error`报告不使线程具备接续资格。

For an interactive Teamwork Session `wait` invoked as a host tool, resume only
that host continuation until it resolves, times out, or errors. Do not run
another host action meanwhile, including another wait, shell command, or
status/message query. An empty transport slice does not mean the wait has
completed. Run diagnostics only after the continuation returns and diagnosis
is needed. This host-tool rule does not control a managed `teamwork batch`:
that foreground CLI call owns the batch lifecycle and returns one receipt.

For that managed foreground call on Codex, use `exec_command` with
`yield_time_ms=30000`, then `write_stdin` with the original session,
`chars=""`, and `yield_time_ms=30000` from the first continuation.
Do not repeatedly probe with short waits, reason about empty output, or
shorten the next wait when a slice expires. Completion can return before
the ceiling. New user questions take precedence without implying that
healthy teammates should stop; actual stop or takeover follows its instruction.
Other hosts retain their declared native blocking/continuation interface
and bounds. Transport cancellation alone does not prove provider exit;
preserve the existing batch cancellation and verified drain. Lost-handle
recovery below is a separate bounded observation, not a new dispatch or
a teammate budget.

Once a managed batch or resume is fully collected, inspect each report and
the evidence needed for its frozen criteria. Record the exact artifact with
`teamwork review` before subsequent implementation, unrelated work, or final
delivery, then inspect the updated receipt. Necessary bounded evidence reads
are allowed; missing facts must not become automatic acceptance. Accepting
the review report is not product acceptance or native task acceptance, so
do not leave the report pending while implementing its findings. Prose
agreement and source changes do not update native disposition or the capsule.

Use the ordinary Teamwork Session commands for a deliberate one-shot or
interactive discussion:

```bash
trellis teamwork run [name] --profile exploration --configuration codex-sol --stdin --json
trellis teamwork spawn <name> --profile review --configuration copilot-opus \
  --as reviewer --file .trellis/tasks/in_progress/<task-dir>/prd.md \
  --jsonl .trellis/tasks/in_progress/<task-dir>/research.jsonl
trellis teamwork send <name> --as <agent> --to reviewer --stdin
trellis teamwork wait <name> --as <agent> --from reviewer --input-seq <seq> --json
trellis teamwork interrupt <name> --as <agent> --to <teammate> --stdin
trellis teamwork kill <name> --as <teammate>
```

These commands operate a Teamwork Session and do not replace a frozen plan or
create a second scheduler. Do not use them to bypass a rejected batch or to
steer an active managed assignment manually.

`spawn` registers an idle teammate; the first targeted `send` starts its turn.
The project profile supplies the common and professional role cards plus
execution defaults. `--profile` and `--configuration` select them;
`--reasoning-effort`, `--provider`, `--model`,
`--cwd`, `--resume`, `--sandbox`, `--timeout`, and `--warn-before` refine one
launch. `--file` accepts repeatable paths or globs. `--jsonl` accepts a
repeatable Trellis JSONL manifest whose entries have `{ "file", "reason", "delivery" }`.
Both forms are resolved relative to the spawn cwd, reject paths outside the
cwd or configured trusted roots, skip missing entries with a warning, and
enforce per-file and total-context limits before building reference data.
`delivery` defaults to `inline`; `required` supplies a path, digest and an
instruction to read the complete file before work; `on-demand` supplies a
path, digest and retrieval condition. Required/on-demand missing files fail
explicitly. New frozen batches recheck reference bytes before dispatch and
after completion; changed references require a new plan. This check binds
source versions, but does not prove the model actually read every byte.
Legacy generic `--agent <card>` remains available for deliberately custom
agent cards, but it cannot be combined with professional profile selection.
Interactive roles return a schema-2 JSON content report; they do not invent batch
claims, report paths or attempt identities.

Common/professional role rules and the mode-specific result contract are
initialization instructions. Codex uses `developerInstructions`; Claude uses
append-system-prompt. Reference material travels with the first task as data.
ACP has user blocks only: the role is sent once after a confirmed turn, retained
for follow-ups, and injected again after recovery or an unsuccessful first
turn. No JSON transport envelope is serialized into the role/task prose.
The host may add AGENTS, Skills and memory; `TRELLIS_HOOKS=0` disables Trellis
hooks, not all host context. No environment or memory isolation is claimed.

All providers automatically allow tool permissions. Codex defaults to
`danger-full-access` with `approvalPolicy: never`; an explicit user sandbox
override is still supported. ACP selects the offered allow option and reports
an error if none exists. Role boundaries remain prompt obligations.

Use `--inbox-policy explicitOnly|broadcastAndExplicit` to control which
messages are delivered to a teammate. `send --to` selects recipients and
`--delivery-mode appendOnly|requireKnownWorker|requireRunningWorker` controls
target validation. The runtime records the injected files, manifest paths,
provider identity, and terminal event in the session log.

The live budget and mode capacity come from schema-2 `.trellis/teamwork.json`;
explicit CLI flags and environment overrides may tighten the frozen policy.
Legacy `.trellis/config.yaml` teammate keys are ignored with diagnostics;
the separate idle timeout remains a process-lifecycle setting.
`--idle-timeout` cleans a continuously idle teammate; `--max-live-teammates`
limits live processes. A value of `0` disables the corresponding guard. An
idle teammate is not cleaned while it is in a turn. `interrupt` requests a
replacement instruction, `kill` attempts graceful shutdown, and `kill --force`
uses the hard termination path. `--resume` supplies the provider session or
thread identifier for a later attempt.

Codex interrupts use `turn/interrupt` and await the old terminal turn before
submitting the replacement. ACP sends `session/cancel` and awaits the terminal
prompt response; sending a notification alone is not cancellation proof.
Batch cancellation additionally confirms provider process exit. Unconfirmed
termination preserves reconciliation and its capacity reservation. Session
removal and prune preserve sessions with unresolved batch reservations.

For short independent work, `teamwork run` creates an ephemeral session,
injects the selected context, sends one prompt, waits for `done`, prints the
answer, and retains the session with its cleanup locator. Removing evidence
requires an independently established exclusive writer window; a cleanup
preview failure does not turn a complete content report into failed work.
`run --json` returns the common machine envelope and keeps failure diagnostics;
early supervisor errors/kills terminate the wait without hiding the cause.
Save the sequence from the targeted send. `wait --json --from <one-worker>
--input-seq <seq>` binds the final report to `inputSeq` and
`turnId`; it does not stop the persistent worker. Default event waits retain
their existing behavior. For a managed plan, the coordinator owns
claim, dispatch, retry budget, terminal receipt, and reconciliation. An
uncertain provider action is reconciled instead of being duplicated. Settled
attempt reports and worklogs, including rejected attempts, remain until explicit
native cleanup; the result includes every attempt index. The
Teamwork Session event log follows its own lifecycle.

`teamwork cleanup-artifacts <plan> --task <task-dir>` previews the exact retained
report/worklog/stderr files of a durably settled batch. Only an explicit repeat
with `--confirm <preview-digest> --exclusive-window <agreement-ref>` deletes
those files; cite an actual, still-effective agreement that external evidence
writers are paused. Native maintenance, Task-layout and Teamwork locks do not
prove external editors are stopped. A changed preview or an
unresolved reservation is rejected. Read and accept needed evidence before
cleanup. Session removal alone does not delete task-owned attempt evidence.

`teamwork rm <name> --scope project` previews retirement of one session;
`teamwork prune --scope project <criteria>` previews a set. Use global scope
only for an explicitly authorized global session or cleanup. Review exact
eligibility and retained evidence before confirming a preview; a live or
unresolved session is not eligible, and cleanup does not grant authority to
stop its process.

Both cleanup commands page their reference scan. When `scan.complete` is false,
continue the exact command with `--continue <cursor>`; do not confirm a partial
preview. Confirmation pages keep the original digest and the same writer-window
agreement. Prune preserves partial sessions and returns their exact native rm
continuation. Native deletion checkpoints also retain exact completed removals:
after a failure, continue with the original confirmation rather than treating
missing files as proof of success. Unknown deletions preserve their dependencies.
Cross-pack and approved recovery reports retain their shared-history proof;
cycles remain protected rather than being deleted as a multi-file transaction.

For a capsule or status discrepancy, run `teamwork activity --owner-session
<main-session-id> --view-version 2` for the exact main session. A `partial`
view, even with no rows, cannot establish that work is finished. Use the
original plan's native receipt and report review to establish terminal state.

For a managed batch whose original host handle is unavailable, use
`teamwork reconcile <original-plan> --task <task-dir> --wait 30`. Its
observation budget is an integer from 1 to 60 seconds and does not change
execution time. The JSON `mode: observe` result binds the original identity.
`outcome: pending` permits another bounded observation; `settled` contains the
durable receipt and the ordinary batch `result`, including report artifacts and
pending semantic review. A terminal transition without its receipt stays pending.
`reconciliation_required` directs explicit recovery; `blocked` describes missing
proof. Observation never launches a provider, acquires execution capacity, writes
coordination events, cancels the batch or accepts a report. Interrupting the
observer only ends observation. Resume its own continuation if the host yields;
if that handle is also lost, repeat the read-only observation. Do not search
private host histories, disable hooks, replay batch or manually edit projections
as the default recovery path. Old projections without locators still require the
original plan/task; unknown identities cannot be reconstructed automatically.

Use `teamwork reconcile <original-plan> --task <task-dir>` to preview recovery
after coordinator loss. `--execute --reason <disposition>` only settles when
native process-exit facts or process birth identity prove termination. A missing
PID, absent report, or dead coordinator alone is insufficient. This command
preserves accepted assignments and releases only the original batch's leases.
It does not restart providers or accept task results. When the original
reservation proves the coordinator has exited, preview can describe recovery
from RUNNING without writing a transition; explicit execute reuses the existing
reconciliation bridge. A live or unverifiable owner cannot be taken over.
`--wait` cannot be combined with execute, reason or unknown-exit confirmation.

For a consumed handoff, the current task owner can preview the older batch.
For a completed or cancelled task, a later direct session in the same project
can settle the original batch without reopening the task or claiming ownership.
Use `reconcile` with the original plan in its current task directory on Linux
or macOS, including WSL. Check the original reports, per-attempt
exit evidence and any existing dispositions. A `legacy_preview` digest identifies
the report read now, not a digest recorded when the old report arrived.
For a terminal task with a schema-2 plan lacking an owner generation, a
matching exit may follow `FINAL_FAILED` for a failed attempt. The failure
stands. A submitted report still requires exit before termination.

To keep undecided reports without adopting them, or to finish a matching
existing disposition, use the preview's `previewSha256`:

```sh
trellis teamwork reconcile <original-plan> --task <task-dir> \
  --execute --retain-historical-reports <previewSha256> --reason "<reason>"
```

Do not use unknown-exit confirmation for a historical batch. If the evidence
changes, preview again; after an interruption, retry the same digest and reason.
For `reservation_only`, the original verdict already stands. Use `--execute
--reason <text>` without a retention digest to release only the verified hold.
`HISTORICAL_SETTLED` is a durable historical disposition, not current-phase
acceptance. It preserves the reports and any original decisions and removes
only that batch's relocation hold. Run `task.py complete` separately if the
task's accepted closeout and remaining blockers allow it.

For an expired schema-2 batch with one unresolved local Codex slot in a
terminal task, `reconcile PLAN --task TASK_DIR --retire-legacy-capacity`
previews capacity retirement only. Verify the original project, reservation,
dispatch, report, recovery receipt and ended Linux boot. Use the same command
with `--retire-legacy-capacity DIGEST --execute --reason TEXT` only for a
matching preview. Retry an interrupted cleanup with the same digest and reason.
`CAPACITY_RETIRED` leaves the result `UNKNOWN`; it does not confirm exit,
adopt a report or permit a retry. Never downgrade to a reader that cannot
recognize `historical_capacity_retired`.

After a durable failed settlement and explicit bounded retry approval, construct
`teamwork retry <original-plan> --task <task-dir> --output <new-plan> --batch <new-id>
--assignments <failed-id,...> --approval-ref <approval>`. Add
`--deadline <ISO-time>` only for a legacy schema-2 plan.
Only failed assignments enter the new plan; frozen inputs and parent lineage
are retained. Repeating the same output is idempotent. Execute the new plan
normally; the original terminal result remains unchanged. A recovered subset
does not retroactively accept the original committee evaluation.

For a stalled process, inspect `teamwork list`,
`teamwork messages <session> --raw --no-progress`, the provider log, and the
host process state in that order. Use `messages --follow` for live output and
the `--since`, `--kind`, `--from`, `--to`, `--thread`, and `--action` filters
to isolate a turn. Use `kill` only when the process owner and current state
are known. The runtime event log is the source of truth for coordination
state; sidecar process files are diagnostic evidence. The hidden
`teamwork __supervisor` and `__parse-trace` commands are runtime internals,
not user-facing dispatch entry points.

Before signalling, native kill and idle cleanup recheck the original project,
configuration path, launch UUID and any recorded process birth identity.
A same-named worker in another project or a stale scan is not ownership proof.
Old supervisors without this proof are retained, not silently adopted or
overridden with `--force`. Let existing work finish before upgrading; missing
identity does not authorize an alternate unverified signal path.
