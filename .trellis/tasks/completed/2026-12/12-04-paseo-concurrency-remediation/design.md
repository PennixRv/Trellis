# T1 implementation contract

## Authority and implementation

Execute package T1 of the root contract referenced by `prd.md`, using the
same user approval recorded in `authorization.md`. The root contract supplies
the complete design and scenarios; this file records the component boundary
without creating another protocol or another approval.

Preserve the existing controller/adapter split. Add explicit directory targets,
versioned message-scoped candidates and a stable agent context locator. Use
public Paseo 0.19.1 queue inventory/withdrawal and timeline messages, not private
CLI dependencies. Add the minimal approved package attachment, exact target
ownership, current-admission checks and lock-outside-RPC pattern. Keep resource
retention distinct from business acceptance.

The Lifecycle policy contract is `pennix config paseo --json`; its
implementation is owned by L1. This checkout's scripts must remain byte-identical
to the bundled script templates. All changed public callers, fixtures, roles,
skills, package metadata and documentation ship together.

## 验收覆盖

| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| T1 | Target binding | T1 controller owner | Directory/worktree and checkout exclusion regressions | execution.md | Wrong identity, dirty overwrite or duplicate owner blocks writing. |
| T2 | Message/result association | T1 adapter/controller owner | Public SDK encoding and batched/no-op/unknown delivery tests | execution.md | Unproven delivery cannot produce accepted results. |
| T3 | Lifecycle and reuse | T1 controller owner | Identity ordering, preparation recovery, queue cancellation and reuse tests | execution.md | Unknown writers or quarantined agents cannot resume. |
| T4 | Authorization and acceptance | T1 controller owner | Package/admission/Git/closure tests and slow-RPC barriers | execution.md | Stale authorization or unclosed resources block acceptance. |
| T5 | Compatibility cleanup | T1 owner | Legacy records and public alias regressions | execution.md | Existing recovery and public entry points must remain usable. |
| T6 | Verification and release | T1 owner and root integration owner | Package checks, template parity and native release preflight | execution.md | Missing tests or mismatched source/release identity blocks release. |

## 实施步骤

- [ ] 1.1 Freeze the public adapter and policy interfaces, update public SDK dependencies and regressions｜Root authorization D11｜execution.md｜No private module imports or inferred delivery.
- [ ] 1.2 Implement target ownership, package admission, message/candidate flow and preparation｜1.1｜execution.md｜No source writes from stale/incorrect bindings.
- [ ] 1.3 Complete cancellation/recovery, safe retention, explicit cross-package reuse, Git acceptance and lock scope｜1.2｜execution.md｜No replay, data loss or premature phase acceptance.
- [ ] 1.4 Update all consumers, compatibility paths, roles, skills, docs and dogfood templates; run required checks｜1.3｜execution.md｜No compatibility regression or missing template registration.
- [ ] 1.5 Provide the tested candidate to root runtime acceptance, publish through native release tooling and verify maintenance refs/artifacts｜1.4 and root runtime acceptance｜execution.md｜No publication of an unverified candidate.

Implementation evidence is appended separately. Exact publication and installation
confirmations remain with their native owners; root D11 is not a bypass.
