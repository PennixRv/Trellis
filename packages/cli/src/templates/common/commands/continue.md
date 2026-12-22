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

Resume the known unfinished action first. Reassess auxiliary methods only when the problem, phase, or available capabilities have changed; reuse still-valid Skill bodies and decisions. Select relevant host-declared methods directly, or use an available workflow router for unclear combinations. Do not restart discovery, preload a collection, infer paths from old summaries, or repeat settled questions. Auxiliary methods do not change task state or action permissions.

Use the native task CLI for phase artifact revisions, acceptance, evidence-backed skips, waiting, blocking, resuming, returning to an earlier phase, route changes, implementation authorization, completion, and cancellation. Read task.py help for current arguments. Do not create a second status record or use formal session handoff to resume task work.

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
