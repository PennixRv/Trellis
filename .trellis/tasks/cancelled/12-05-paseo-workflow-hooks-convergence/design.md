# Component execution contract

Implement the root contract referenced by prd.md and authorized in
authorization.md. Reuse `common.worktree_delegation.node_context` for identity
and current admission; do not create an environment-only bypass or another
role database. Update controller-only turn consumers, readonly ticket routing,
task-create guidance, workflow/skill consumers, beta documentation and relevant
tests. Keep `.trellis/scripts` byte-identical to shipped script templates.

The root's V1/R1 own live provider acceptance, exact publication confirmation,
system installation and final integration. docs-site changes are independently
committed on main before this repository fixes their gitlink.

## 验收覆盖

| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| T1 | Hook actors | Trellis CLI | Valid/stale node and controller hook regressions | execution.md | No controller state pollution or delegated authority bypass |
| T2 | Readonly turn input | Trellis CLI | Help/show and exact record ticket tests | execution.md | Mixed or replayed writes cannot establish exit evidence |
| T3 | Workflow and docs | CLI and docs-site | Activity ledger and beta guide/consumer review | execution.md | Target mode and lifecycle meanings agree |
| T4 | Validation | CLI and root | Focused tests, parity, quality gates and root native acceptance | execution.md | Missing decisive evidence blocks release |
| T5 | Release | CLI/docs-site owners | Native release preflight, CI and branch/source checks | execution.md | No unverified or wrong-channel artifact is published |

## 实施步骤

- [ ] 1.1 Fix role and readonly boundaries with regression coverage｜Inherited root authorization｜execution.md｜Preserve native identity and current admission
- [ ] 1.2 Synchronize workflow, task guidance, consumers, specs and bilingual beta docs｜Stable behavior from 1.1｜execution.md｜No unnecessary new state or fixed workflow path
- [ ] 1.3 Run required checks and provide source candidate to root live acceptance｜1.1 and 1.2｜execution.md｜No simulated provider claims
- [ ] 1.4 Publish verified docs and beta artifact set through owner tooling｜Root exact candidate confirmation and 1.3｜execution.md｜Native publication/install denials remain effective
