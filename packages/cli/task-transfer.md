# Inspect and transfer a task between direct sessions

Use `python3 .trellis/scripts/task.py current --json` to obtain the direct
`session_source` and task identity. A target without a current task does not need
to start one merely to inspect a transfer.

```sh
python3 .trellis/scripts/task.py transfer status \
  --task-id <task-id> --task-path <repository-relative-task-path> \
  --package-id <handoff-id> --package-digest <core-sha256-hex> \
  --include-current
```

The package arguments are optional together for task-only status. When supplied,
they must match the same immutable handoff core. The digest is 64 lowercase hex
characters, without a `sha256:` prefix. Status is read-only and does not bind
the inspecting session to the task.

## Keep package readiness and source retirement separate

The normal native sequence is:

| Direct session | Operation | Expected generation | Result |
| --- | --- | --- | --- |
| Source | `quiesce` | 0 for the first transfer | `quiescing`, generation 1 |
| Source | `seal` | 1 | `sealed`, generation 2 |
| Source | `retire` | 2 | `ready`, generation 3; source task pointer removed |
| Target | `claim` | 3 | `claimed`, generation 4; target task pointer verified |
| Target | `consume` | 4 | `consumed`, generation 5; target may mutate the task |

Every mutation requires the task and package arguments,
`--expected-generation <observed-generation>` and `--explicit-user-request`.
The latter records an actual user request; it is not permission to invent one.
`quiesce` may also pin the package's captured
`--expected-continuity-digest <source-digest>`.

Package validation, complete paginated core reading, and a sealed source
lifecycle receipt do not replace native `retire`. An ordinary target `claim`
before source retirement is rejected. If a `sealed` or `ready` transfer has no
target and the live projection has changed, inspect it with `status
--include-current` and pin its digest using `claim --expected-continuity-digest`.
This still checks the original route and package, and does not make a sealed
package's source lifecycle ready.

`status` returns the task ID/path, package ID/digest, generation, status,
`source_session_id`, `target_session_id`, immutable `continuity_digest` and
route. `--include-current` additionally returns `current_projection` and
`current_continuity_digest`. A recovery acknowledgement may be stored separately
as `target_continuity_digest`; it never rewrites the source binding.

Duplicate consume, stale generation, wrong package, a different task, an
unreleased source, or a foreign session is rejected with nonzero exit status.
Errors are JSON objects with `status: "withheld"`, `code` and `reason`.
Ordinary task writes remain fenced until the target consumes ownership, or the
source explicitly releases the transfer.

## Missing ownership is not a new transfer

Before writing native ownership, Trellis atomically persists an independent
task-keyed witness under `.trellis/.runtime/task-ownership-fences/`. It contains
only the schema version and task ID/path, not a second transfer state machine.
The existing ownership record remains the source of package, generation,
session and route facts.

If an ownership file or its entire directory is lost while this witness
remains, `transfer status` and task continuity return
`TASK_TRANSFER_WITHHELD`; ordinary task writes and pointer changes stay fenced.
The error identifies the exact missing ownership and surviving witness paths.
Corrupt or mismatched witnesses are also withheld. A failed initial ownership
write leaves the witness in place rather than reopening writes.

Preserve the witness and recover the original ownership record from verified
native evidence or backup. Then rerun package-bound `transfer status` and follow
the existing generation/session recovery rules. Do not delete the witness,
invent a replacement ownership record, or restart at generation zero.

Normal source `release` restores/verifies its task pointer and removes both
records. Consumed ownership and its witness follow native task relocation and
are removed together by terminal lifecycle cleanup. Runtime cleanup protects
witnesses as control evidence, including when the ownership file is missing.
Task history and handoff packages are unchanged.

Existing ownership records without witnesses remain readable. The next native
ownership write creates the witness; read-only status does not migrate them.
No mechanism can infer an already-lost legacy record with no surviving
witness, or simultaneous loss of both records, from absence alone.

## Validation boundary

`test/scripts/task-workflow.integration.test.ts` exercises isolated native tasks:
missing ownership in every stable transfer state, corrupt records, source and
target fences, release, legacy reads, normal retire/claim/consume and duplicate
consume. Runtime and layout fixtures exercise interrupted owner writes,
preservation, relocation and cleanup.

These are native producer regressions. The separate session-handoff owner must
validate its formal package CLI, read the complete core, and reconcile source
lifecycle receipts with this exact native task/package/generation. Physical
cross-machine migration requires real target admission and remains a separate
site check; same-host fixtures do not establish it.
