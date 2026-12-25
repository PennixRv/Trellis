---
name: trellis-request-intake
description: "Routes a new request by its relationship to the active task, existing authorization and the taskless contract. Creates or selects a task and hands off to the appropriate phase when needed. Use for new work or a new request during an existing session; use trellis-continue to resume existing work."
---

# Trellis Request Intake

Use this entry skill to route new input. Check it against the active task and its accepted artifacts:

- Supporting evidence that leaves the goal, constraints, acceptance criteria, basis for comparing candidates, and authorization intact belongs in the current phase's evidence records. Preserve accepted artifacts and continue the phase; do not stop at acknowledging the evidence.
- An explicit same-scope supplement is already an instruction to incorporate it, not a question about whether to include it. Update the current proposal, relevant verification and evidence, then continue. Do not ask for a new baseline just because text or supporting files changed. Revise an unaccepted candidate directly; keep accepted core contracts separate from mutable supporting records.
- A material change to any of those facts returns to the earliest affected phase. Pause only actions that depend on what changed. If the user also requests work whose scope is still clear and authorized, complete it before waiting for clarification about the change, unless workflow dependencies or explicit user instructions require waiting. Do not infer a pause from new evidence.
- Independent work needs its own intake. Do not put it into the active task, abandon that task, or bypass its ownership and acceptance gates.

To resume without new input, use trellis-continue and the current native task facts.

Perform clearly in-scope, nonsecret read-only evidence checks directly, including related files, native metadata and minimal event projections. The existing request covers these checks; do not ask for separate authorization for each source or execution carrier. Verify facts yourself, respect actual access or trust denials, and ask only when a material scope, cost, disclosure or irreversible-consequence choice remains.

Reuse verified evidence and existing authorization. Follow the taskless route in workflow.md only when all of these are true: the goal is clear; the scope and owner are bounded; risk is controlled; the user has authorized the actual action; success can be verified in the current session; and the work needs no persistent route, coordination, design, review, release, installation, migration, external delivery, or dedicated rollback plan. A bounded irreversible action additionally needs exact target verification, an acceptable recovery or loss boundary, and a stop condition. User authorization alone is not sufficient. Read-only inspection, bounded diagnosis, low-impact native-owner maintenance or cleanup, small single-surface edits, and rerunning existing checks are examples, not an allowlist. Intake ends when the request reaches its appropriate phase; do not repeat session initialization or conduct a second requirements or planning workflow here.

When an accepted contract already exists and the user now explicitly authorizes its implementation, record that actual approval and use the native authorization/start route. Do not reopen requirements or ask them to approve the same plan again. Genuine scope changes and native execution approvals remain separate.

Routine self-review and verification do not by themselves require a task, but completing one batch within an authorized task does not end that task's progression. Answer a status question and continue; incorporate same-scope supplements and consume real synchronous answers without inventing another approval. A genuinely bounded explanation, review, inspection or maintenance request may finish while an unrelated task keeps its state. Clarify only a real ambiguity that changes the user's requested boundary.

Where Codex turn evidence is active, a native new turn with no task association, active run or formal approval is observed directly by Stop: answer without `turn record`. This observation establishes the actual reply, not semantic completion or permission. A task association at any point in the turn remains binding after clearing or archiving; an unrelated question while a task is bound still uses explicit evidence. Older turns without native taskless eligibility retain the explicit contract.

For explicit evidence, an ordinary `bounded_reply` has no scope: bind the complete current native instruction, not concatenated business context, with `--user-instruction`, or `--user-instruction-file` for multiline/long UTF-8 text, and use `--result` for the exact result excerpt in the final reply. Prepare instruction files in a separate call, in registered scratch, not Git. Native attachment-only empty text is a valid ordinary request source, not an invented approval or stop instruction. Evidence locators may contain URL fragments, queries and Unicode, but must be 1–512 characters without whitespace or controls. On failure, correct the specific cause; do not repeat unchanged failures, inspect runtime for reusable tickets, or manufacture native prompt text. Retired inspection/explanation/maintenance/handoff-admission scopes are rejected. These bindings establish provenance and consistency, not semantic completion; do not use them to abandon authorized work that remains.

After successful recording, include `required_final_text` verbatim in the final reply. Deliver the full answer once, not as both a progress message and a final reply. For text-only Stop correction with otherwise valid evidence and completed work, supply only the missing result instead of repeating the answer or recording again.

## Start the task

Choose auxiliary methods from the host's available Skills according to the actual business problem, including taskless requests. A clear match goes directly to that Skill; combinations or unclear ownership may use an available workflow router. Do not require the user to name a method, preload a collection, or create a task merely to use one. Method output returns to this intake or the current phase; it does not grant action permissions or replace Trellis acceptance and authorization.

1. Inspect only evidence that can change the goal, scope, acceptance criteria, constraints, or route. Ask the user only for missing intent or a material user choice; use the project's decision method when needed.
2. When the work needs a persistent route, coordination, design, review, release, installation, migration, external delivery, or a durable record, treat it as task-based. If the user did not explicitly ask to create a task, ask for creation approval before `create`. State which taskless condition is not met, the proposed owner/scope/route, and the risk of proceeding without a task. Ask directly through the allowed synchronous tool. If the host instead requires a text question that ends the turn, use `turn record --kind waiting_authorization --scope independent_task_intake`, bind the complete current user instruction and the actual final question, and account for independent work when Codex turn evidence is active. That scope concerns the new request only; do not put an unrelated active task in `phase wait`. An explicit request to create or resume a task authorizes that lifecycle action only:

       python3 ./.trellis/scripts/task.py create "<title>" --description "<summary>"

3. After creation approval, initialize an ordered phase route that includes Goal Exploration and Requirements Confirmation Phase, then only the later phases the task needs:

       python3 ./.trellis/scripts/task.py phase init <task> --task-kind <analysis|implementation|combined> --complexity <simple|standard|complex> --project-context <new|existing> --phase-ids <ordered-phase-ids>

   For an abbreviated route, pass `--route-reason` and
   `--route-evidence-ref` when the CLI requires justification. Evidence is
   task-relative; do not silently omit a phase or treat a plan as approval.

4. Load trellis-goal-exploration-and-requirements and its workflow.md. Record the current goal, scope, acceptance, constraints, evidence, and unresolved user decisions in the task artifacts.
5. Obtain explicit user confirmation of the current requirements artifact revision before leaving Goal Exploration and Requirements Confirmation Phase. This confirmation does not approve a solution or authorize implementation.

Follow the active phase Skill after Goal Exploration and Requirements Confirmation Phase. Decision Space Construction and Consolidation Phase organizes material choices; Solution Design and Convergence Phase resolves decisions and accepts an analysis outcome or implementation contract. Task Implementation and Test Verification Phase requires a separate explicit authorization recorded through Trellis CLI. Delivery Review and On-Site Closeout Phase reviews delivery and controls task completion or cancellation.

Use repository evidence for facts and user input for user-owned decisions. Keep questions focused on unresolved choices, and keep artifacts limited to information needed for the route and acceptance.
