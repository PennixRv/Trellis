# Reading managed batch results

`teamwork activity --owner-session <id> --view-version 2` keeps current `rows`
separate from paged terminal `history`. `more` and `activeCoverage` describe the
bounded current list; `historyMore`, `historyCoverage` and `--history-page`
describe history. More than 128 current rows remain explicitly partial, with
counts kept over the inspected input. Historical pagination does not truncate
the current list or make its coverage partial. Incomplete source inspection
still remains partial; it cannot prove a complete zero. Version 1 retains its
mixed-row compatibility contract.

Use `teamwork batch PLAN --task TASK --json` to read a settled batch, or
`teamwork reconcile PLAN --task TASK --wait 1` to observe its original
coordinator. Both resolve an existing batch by its frozen Session name,
batch ID and plan hash across the known Teamwork project buckets. A
same-named Session in another checkout does not replace that batch.
Multiple copies of the exact batch produce an explicit ambiguity error.
New batches retain the existing Session-resolution rules.

The receipt and each report's `disposition` retain the recorded review
history. They are distinct from verification of the report available now:

- A returned report and its artifact SHA-256 come from the same byte read.
  Reviewed attempts must match the digest recorded by their original review.
- A missing, changed or invalid report has `validation: "failed"` and no
  returned content. The aggregate `semanticValidation` is `"failed"`, and
  both JSON batch readback and settled observation exit nonzero.
- Observation may still return `outcome: "settled"` when content verification
  fails: the original coordinator has settled, but the requested evidence
  has not been recovered.
- A matching receipt does not settle a retained capacity reservation or
  foreground wait. Batch readback and observation return
  `outcome: "reconciliation_required"` with the receipt and exit nonzero.
  Continue a live coordinator or use native reconcile for an interrupted one;
  these read paths do not release capacity or dispatch work.
- Schema-1 reports remain readable as `validation: "legacy"`. They do not
  acquire a synthetic schema-2 answer; their recorded review remains history.

The receipt, assignment dispositions and report selection use the same validated
event prefix. Every latest member appears in `reports`, including a failed
unstarted member or an attempt with `disposition: "unconfirmed"` and
`validation: "not_run"`. An unknown exit is not an execution failure.
Current artifact verification is separate from the original review decision.

Reviewing the identical report again is idempotent. Replacing its bytes and
submitting their new digest cannot change the original disposition.
Restore the exact reviewed artifact to recover its verified content; do
not rewrite historical acceptance events to accommodate different bytes.

First review rechecks the member's frozen context and current Task basis.
The native Task owner verifies the active phase, revisions and ownership while
publishing the prepared immutable disposition under its layout lock. Replaying
an already published identical decision does not require today's phase to
match the old phase. Archived shared-history reads may relocate task-local
sources only after verifying the terminal task identity and original location;
new dispatch still requires the original physical task directory.

An entire managed `report.json`, including identity, evidence, JSON escaping
and final newline, must fit **131,072 UTF-8 bytes**. The writer checks the final
serialized size; the reader decodes strictly from the same bounded object.
Version-2 evidence uses one normalized parse for both content and outer fields.

Context manifests decode UTF-8 continuously across 64 KiB read boundaries,
preserving referenced filenames and reasons for `inline`, `required` and
`on-demand` delivery. Inline text, file input and streamed stdin likewise
preserve complete multibyte characters.

## 引用保全与进程清理

计划发布、写入式reconcile及证据删除先进入同一项目维护窗口，再进入各自的Task布局／worker锁；只读预检和观察不占此窗口。发布复核冻结输入原字节，确认删除时重新扫描全部引用。活动计划的冻结context、留存报告和未启动的恢复计划保护准确祖先；终态计划本身不产生永久保留义务。共享报告、launch intent和claim须与原生交付事实一致，缺失或矛盾时保留证据。

`rm`和`prune`不停止活进程。确认删除须匹配预览摘要及当前有效的外部停写约定；`prune --yes`逐项返回实际回执、错误和部分删除的原生续办参数，不能用汇总数量代替这些结果。

`kill`及空闲清理在发信号前重验project、原配置路径、launch UUID及已保存的进程出生身份。supervisor在provider启动前写自己的证明，不能拿同名邻居或旧扫描结果作依据。旧进程缺此证明时不会自动补认领或放宽`--force`；升级前先让旧工作完成。该检查不等同于内核原子信号接口。

## Recovery keeps execution and review separate

After a coordinator restart, durable assignment dispositions and confirmed
provider terminal facts are retained. A batch interrupted after lease release
or while settling can reconstruct its terminal receipt without another dispatch.
An incomplete queue or an uncertain provider launch enters reconciliation;
unknown work is never silently relaunched or counted as successful. Explicit
reconciliation preserves submitted reports as `AWAITING_REVIEW`, not `ACCEPTED`.
An assignment without a durable submitted-report fact may instead be failed
with the recorded reconciliation reason. Inbox cursors use atomic replacement;
if a restart finds a durable turn start beyond its saved cursor, delivery is
unknown and stops for reconciliation instead of replaying the input.

New schema-3 plans freeze a budget per member, defaulting to 40 minutes. A
member starts spending it on confirmed execution, not while waiting for a
slot, launching, or completing a provider handshake. A member timeout stops
only that member. Old immutable schema-2 plans keep their original deadline.
Transport timeouts and `reconcile --wait` are independent of execution time.

Native turn-start evidence is persisted before the single execution start.
Captured output drains before exit publication; a failed start fact or an
uncompleted drain preserves reconciliation instead of fabricating a settled
exit. A matching provider RPC rejection, no response and conflicting turn
evidence have separate diagnostics; a rejection alone does not prove that no
provider work was created or authorize replay.

Capacity applies to one storage root and project bucket. Global Sessions use
their own bucket; this is neither a machine-wide quota nor cross-bucket FIFO.
Legal dot-prefixed names and launch reservations without a confirmed PID
remain visible and count until their release is verified.

`reconcile --execute` always requires a nonempty `--reason`, including cleanup
of an already settled batch. An undispatched plan with no observable native
facts remains `pending` with an explicit blocker; that absence does not prove
that its original invocation never sent work. Foreground locators use the same
65,536-byte UTF-8 limit in publication, Hook reads and cleanup. A conflicting
or unreadable retained locator makes cleanup fail explicitly. Stop guidance
keeps the original locator ahead of ordinary exit evidence without overriding
an explicit user interruption.

Use `teamwork resume PLAN --task TASK --assignment ID --attempt OLD --approval-ref REF`
after a verified interrupted/expired Codex attempt, if no usable report exists.
The call binds the same Codex thread and waits for a new linked receipt, leaving
the old receipt intact. Timely durable reports may be reviewed after the
execution cutoff; existing dispositions are not rewritten.

An interrupt request is intent. Codex and ACP only record a confirmed
interruption after a terminal response identifying an interrupted/cancelled
turn. A normally completed turn is `no-active-turn`, not an aborted turn.
An unconfirmed stdin control request is `queued`; it does not fabricate a
`turn_finished` abort or make the worker registry idle.

## JSONL and read limits

Activity v2 reads a lifecycle-only sidecar when available, leaving progress
and message bodies in the canonical log. Use `teamwork activity-rebuild SESSION
--owner-session OWNER` to backfill a bounded page for an older large log.
Partial coverage does not establish inactivity.

Complete JSON at EOF is readable even without its final newline. The next
append preserves that event and adds the delimiter before allocating the next
sequence. An invalid fragment, invalid UTF-8, bad event field or sequence gap
is preserved and rejected; it is never silently removed or skipped by `list`.
The sequence sidecar is derived from the validated JSONL tail, not independent
proof against a whole-line truncation. Keyed replay keeps the original event
only while its original history remains available.

Ordinary event reads, sequence reads and watch snapshots share the canonical
session lock with writers. Each validates the full unfiltered snapshot before
returning a bounded page, including `limit: 0`; pagination does not hide a
damaged suffix. Reads use chunks of at most 64 KiB. This is a chunk bound, not
a per-page I/O bound. The decoder's idempotency and coordination identity maps
can grow with history, and repeated full validation can hold the session lock
longer for large logs.

The inbox restart guard likewise validates the full original before checking
for unacknowledged turn starts. `findUnacknowledgedWorkerTurn` returns a durable
ambiguity; it neither proves process liveness nor approves replay.
`appendOnly` inputs remain eligible backlog across same-name restarts until
consumed. Strict sends bind the target generation at append; native worker
output is never a new inbox instruction.

`messages --follow` resumes after its printed snapshot or the explicit
`--since` lower bound, whichever is later. `watchWorkers` emits the current
snapshot and then only newer events. A damaged child stream fails cross-session
watching rather than silently skipping its unread history; preserve the
returned cursor and reconcile the original evidence before resuming.
Forum windows (`--last` or `--since`) show events, not an incomplete thread
history presented as the current board.

`packages/core/test/teamwork/read-bounds.test.ts` measures actual file-handle
reads and record concatenations:

- In a 40,000-event history exceeding 12 MB, each `afterSeq`, latest and
  before-cursor page validates all original bytes, even for `limit: 1`.
- Recent and deep inbox restart checks also read the full snapshot, regardless
  of whether they find an ambiguous start.
- A **2,100,019-byte** UTF-8 record is concatenated exactly once per snapshot
  direction, with and without its final newline. Closing a page or predicate
  iterator closes its file handle and stops further reads.

These are deterministic local fixture measurements, not provider latency,
token, cost or long-run resource measurements.

Injected context warns when the assembled UTF-8 prompt exceeds **500,000
bytes**. This is not a total hard cap. Each source file has a separate
**1,000,000-byte** hard cap (the exact boundary is allowed), and a file over
200,000 bytes produces a per-file warning. Oversized Claude system prompts
continue to use a prompt file rather than an oversized command-line argument.
Missing provider usage is not inferred from bytes, characters or these limits.
