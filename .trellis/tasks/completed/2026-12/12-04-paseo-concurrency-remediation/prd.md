# Paseo concurrency remediation

## Approved coordination contract

This task owns package T1 of the root task at
`../.trellis/tasks/in_progress/12-04-paseo-concurrency-remediation/`.
The user explicitly accepted its `design.md` and `design-validation.md`
artifact revision `5edf5e73dd15679a6a13f75fe728f49de564e1cd4d8635016ff83c0d488abdc6`
and authorized serial implementation (root `decisions.md`, D11).
This component task narrows that authorization; it does not approve additional work.

## Scope

Maintain `v0.7.1` in this checkout. Implement the CLI controller, optional
Paseo adapter, direct callers, roles, skills, tests, documentation and bundled
assets needed for root sources CAP01, PC01–PC16 and WF01–WF07 that belong to
Trellis. Lifecycle policy and system installation belong to L1; cross-repository
acceptance belongs to R1.

## Acceptance Criteria

- [ ] T1: Support existing checkout targets as well as worktrees, with exact
  initial Git identity, single-writer ownership and no automatic branch changes.
- [ ] T2: Use the public 0.19.1 SDK queue, receipt and timeline contracts to
  associate controlled message IDs, actual turns and current results, including
  batched, no-op, blocked, late and unknown outcomes.
- [ ] T3: Establish identity before prompting; support normal same-agent
  continuation and explicit reuse across independently approved packages,
  while preserving cancellation, revocation, dirty-state and daemon recovery.
- [ ] T4: Enforce approved package relationships, current admission, per-commit
  scope, exact owner acceptance and resource closure before phase acceptance;
  keep slow SDK calls outside global layout locks.
- [ ] T5: Preserve old record closeout, public worktree entry points and the
  resource-preview alias; remove only proven dead private creation paths.
- [ ] T6: Complete targeted regressions and required package checks, maintain
  script/template parity, publish the accepted package set on the registered
  branch and provide source/release evidence to the root task.

## Decisions inherited from the user

Clean checkout on initial directory entry; native queue rather than interrupt;
per-commit scope checks; resource closure before implementation acceptance;
one Lifecycle-configured Paseo instance; quarantine agents with canceled
unconsumed/unknown inputs; no new per-package mutable authorization model.
Standalone Trellis does not gain a mandatory Lifecycle dependency.

Root A1–A11 and the accepted root design remain the authoritative integration,
runtime, release and installation requirements. Do not copy user runtime data,
edit installed packages, modify Marketplace, or implement these fixes in parallel.
