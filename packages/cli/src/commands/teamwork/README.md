# Reading managed batch results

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

Reviewing the identical report again is idempotent. Replacing its bytes and
submitting their new digest cannot change the original disposition.
Restore the exact reviewed artifact to recover its verified content; do
not rewrite historical acceptance events to accommodate different bytes.

Context manifests decode UTF-8 continuously across 64 KiB read boundaries,
preserving referenced filenames and reasons for `inline`, `required` and
`on-demand` delivery. Inline text, file input and streamed stdin likewise
preserve complete multibyte characters.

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
sequence. Only an unparseable final fragment is removed. The sequence sidecar
is repaired against the committed JSONL tail, so a visible EOF event's sequence
is not reused. Keyed replay keeps the original event.

Sequence recovery and limited latest/before-cursor pages scan backwards in
64 KiB chunks. `afterSeq` pages instead stream forwards and stop as soon as
the oldest requested page is full. They do not scan the remaining suffix or
discard a newer page to recover the older one. Without an index, a forward
page still reads the prefix up to its cursor.

The inbox restart guard scans backwards only through events newer than its
saved cursor. It stops at a matching ambiguous turn start or at the cursor,
without materializing the history before watch replay. The Core predicate
`findUnacknowledgedWorkerTurn` returns that durable fact; it does not claim
the worker process is live or approve replay. Watches keep their existing
ascending replay/follow order and cancellation behavior.

Forward and reverse snapshot readers retain fragments of one unfinished record
and scan each chunk once. A record spanning chunks is joined once when its
boundary is known, rather than copying and rescanning its growing prefix on
each read. Watches share Core's incremental reader and read at most 64 KiB per
chunk. Large individual records still require their own decoding space;
read-all APIs intentionally return the full history.

`packages/core/test/teamwork/read-bounds.test.ts` measures actual file-handle
reads and record concatenations:

- In a 40,000-event, **12,388,908-byte** history, each of the first three
  `afterSeq` pages with `limit: 1` reads **65,536 bytes**, not the remaining
  history. Latest/before-cursor pages also read one chunk in that fixture.
- A recent inbox restart check reads **65,536 bytes**, both when it finds an
  ambiguous start and when it stops at the saved cursor. A match behind a
  **310,070-byte** suffix reads **327,680 bytes**: that suffix plus less than
  one chunk.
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
