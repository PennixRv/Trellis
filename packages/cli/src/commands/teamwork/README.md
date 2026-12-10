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

The frozen plan's `deadline` bounds batch dispatch and execution. A provider
request has its own transport timeout (for example, a 30-second handshake
request), capped by the batch deadline. `reconcile --wait 1` is a monotonic
one-second observation budget: it neither extends the plan deadline nor proves
that the provider has stopped when observation ends.

An interrupt request is intent. Codex and ACP only record a confirmed
interruption after a terminal response identifying an interrupted/cancelled
turn. A normally completed turn is `no-active-turn`, not an aborted turn.
An unconfirmed stdin control request is `queued`; it does not fabricate a
`turn_finished` abort or make the worker registry idle.

## JSONL and read limits

Complete JSON at EOF is readable even without its final newline. The next
append preserves that event and adds the delimiter before allocating the next
sequence. Only an unparseable final fragment is removed. The sequence sidecar
is repaired against the committed JSONL tail, so a visible EOF event's sequence
is not reused. Keyed replay keeps the original event.

Sequence recovery and limited latest-event pages scan backwards in 64 KiB
chunks. Watches share Core's incremental reader, read at most 64 KiB per chunk,
and retain only an unfinished record between chunks. Large individual records
still require their own decoding space; read-all APIs intentionally return the
full history. These I/O bounds are not token or cost estimates.

Injected context warns when the assembled UTF-8 prompt exceeds **500,000
bytes**. This is not a total hard cap. Each source file has a separate
**1,000,000-byte** hard cap (the exact boundary is allowed), and a file over
200,000 bytes produces a per-file warning. Oversized Claude system prompts
continue to use a prompt file rather than an oversized command-line argument.
Missing provider usage is not inferred from bytes, characters or these limits.
