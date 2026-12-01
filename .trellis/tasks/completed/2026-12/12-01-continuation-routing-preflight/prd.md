# 持续推进与首次确认前预检

## Goal

根协调任务 D17 已授权的 W1；保留原生接受合同，修正普通补充、同步提问、最小路线及共享只读预检，并验证正式发行。

## Requirements

- Implement W1 of the root `codex-continuation-routing-and-output-convergence` contract, accepted at `37c0b5d78c7345b8a94baa039640a9aec2a5fd699259e05d3281abffd976de72`.
- Root decision D17 explicitly authorizes implementation through release, HomeWSL reinstall and clean Git. This owner package inherits that approval; it does not restart requirements or ask for the same decision.
- Keep existing acceptance digests, native task writers and safety boundaries. Extend the existing preflight with the same parsers used by acceptance, before the first requirements/decision confirmation.
- Clarify ordinary supplements, direct synchronous questions, proportional routes and continued independent work in the actual bundled sources. Do not add semantic classifiers or an incremental acceptance protocol.

## Acceptance Criteria

- [ ] A1: Requirements and decision preflight share acceptance validation, reject stale/unbound/invalid inputs and leave task bytes unchanged.
- [ ] A2: Workflow examples absorb same-scope explicit supplements without a second baseline question; real changes and approvals remain protected.
- [ ] A3: Available legal synchronous question tools are the default; no ritual phase wait, false completion or tool-answer acceptance.
- [ ] A4: Relevant tests, build, type and lint checks pass; released assets and owner source identity are auditable.

## Notes

- Evidence: root `decisions.md` D6/D16/D17, `implementation-contract.md` W1 and `trellis-flexibility-review.md` F1–F8. No new user-owned choice is introduced.
- Files: template and dogfood `common/task_workflow.py`, existing workflow integration tests, bundled common workflow/intake and affected phase examples. Script twins stay byte-identical.

## 验收覆盖

| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| A1 | W1 preflight | Trellis CLI | task-workflow.integration.test.ts | execution.md | state mutation or parser mismatch |
| A2 | W1 routing | bundled workflow | source and scenario review | execution.md | supplementation dropped or old approval forged |
| A3 | W1 questions | bundled skills | task-turn tests and scenario review | execution.md | real stop ignored or answer treated as approval |
| A4 | W1 delivery | maintainer | native package checks | execution.md | failed checks or mismatched release |

## 实施步骤

- [ ] 1.1 Add shared read-only phase preflight and regression cases; preserve design callers and twins.
- [ ] 1.2 Repair common routing and only the affected phase examples; retain permission and user-stop exceptions.
- [ ] 1.3 Run owner checks, publish through existing release workflow and return the precise source to root integration.
