# Workflow and Hook role convergence

## Goal

Execute T1/D1 of the accepted root workflow/hooks contract; preserve controller exit protection, correct delegated actor routing and readonly help, synchronize workflow and docs, publish verified beta artifacts.

## Requirements

- Execute T1, D1 and the Trellis-owned validation/release portions of the
  root contract at
  `../.trellis/tasks/in_progress/12-05-paseo-workflow-hooks-convergence/design.md`.
- Preserve controller turn protection while validating and routing delegated
  actors through the existing node context contract.
- Keep directory/worktree acceptance, lifecycle, readonly help and task-create
  guidance consistent across shipped templates, direct consumers and docs.
- Maintain `v0.7.1`; docs-site uses its independent `main`. No new worktree,
  scheduler, authorization store or protocol.

## Acceptance Criteria

- [ ] T1: Valid and invalid delegated actors cannot acquire target controller
  turn/task state; ordinary controller and readonly member behavior remains correct.
- [ ] T2: Readonly turn help/show does not require a write ticket; record still
  requires an exact, non-replayed native invocation.
- [ ] T3: Active workflow and bilingual beta guides correctly describe target
  modes, input/result ownership and lifecycle without forced replanning.
- [ ] T4: Regression tests, script parity, required quality checks and root
  live-provider acceptance establish the changed behavior.
- [ ] T5: Publish verified beta artifacts and documentation from their registered
  branches; root owns WSL installation and final integration.

## Notes

- Root D04 accepts artifact revision
  `296c8098dd1c7661d7278a471dc1a7f8d5450b2dd369c5741404aefc76d44877`
  and authorizes serial implementation. This is its narrower component view.
