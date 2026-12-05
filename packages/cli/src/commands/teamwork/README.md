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
