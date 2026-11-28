# 原生回合退出依据与连续执行保护

## Goal

执行根协调合同744b7a5626ff的WP2：阶段合同、原生回合记录、调用票据、同步问答观察与有界Stop及模板分发、迁移与兼容回归；根合同统一授权和集成，不创建独立工作树。

## Requirements

- Implement WP2 of the approved root contract, revision `744b7a5626ff654a822a859f09fa293a71048bb0f23dcaa5ecdfaf2364e6ab4d`, at `../../../../../.trellis/tasks/in_progress/11-28-three-wsl-workflow-fault-convergence/design.md`. Root authorization and integration remain authoritative; this component record does not fabricate independent approval.
- Correct stage guidance: resume a resolved wait/block before acceptance, continue after an answer, and distinguish stopping candidate expansion from ending the request.
- Add native `task.py turn show|record` backed by existing session storage, locks and atomic writes; bind exit evidence to the real session, turn, task and revisions.
- Wire Codex UserPromptSubmit, PreToolUse, PostToolUse and bounded Stop together. Deliver the exact one-use invocation ticket via supported `updatedInput`; reject stale, replayed, ambiguous or changed commands instead of selecting a recent ticket.
- Preserve permission checks, user interruption, genuine approval waits, initial handoff admission stops and non-Codex compatibility. Hooks never answer, accept, authorize, publish or deploy.
- Release CLI/core/adapter together on the existing beta channel after verification. Deployment and project refresh are HomeWSL-only and owned by the root contract.

## Acceptance Criteria

- [ ] Real parser and hook fixtures cover native turn identity, one-use tickets, revision drift, answer deduplication, task moves, compaction and cross-window rejection.
- [ ] Stop corrects at most twice per turn; missing identity, invalid storage, cancellation and unsupported hooks are visible limitations, never successful protection.
- [ ] Current and legacy project compatibility, distribution, registration and migration tests pass without weakening task gates.
- [ ] All five stage sources, generated host assets, tests and release manifests remain aligned.
- [ ] Required checks and behavior evaluation pass before the same-version three-package release; source, publication, installation and actual loading are separately evidenced.

## Notes

- 根合同已按真实 Codex 0.172.0 回执返修并获用户接受及继续授权，现适用 revision 为 `bc62570c222b5bbc0f786069647840fe2da4a34dc8a9385af025e580dd2b2519`。仅对规范票据改写返回 `allow + updatedInput`，原生审批与沙箱不变；固定宿主的实际拒绝及写入／网络反例已通过，真实 A/B、迁移和发行仍未完成。根 `execution.md` 是统一进度及批准证据。

- 后续有效根合同为 `673f38ff6068ed7d0d61ac3f2ce6f9791f7bb65817a0c4c293b86bc4df561a9f`，只增加同一真实评测预算并保留消耗。六类 A/B 和恢复共 15 会话／197 次请求；审批拒绝、沙箱拒绝和两次 Stop 上限已验证。core 429 通过／1 跳过、CLI 2,213 通过／2 跳过、adapter 8 通过，lint、typecheck、构建和精确 packed 依赖通过。
- 产品正式发布为 `0.7.2-beta.26`，不可变 tag 对应 `a96933e9b1b14ca28e78b0086eef65fc366b09a3`，docs-site 为 `92085dc`；流水线 `46155358780` 最终成功，public npm 三包已核验。首次失败是 npm 接收后在可见性等待窗口内仍返回 404，保留失败并沿同一流水线幂等恢复，没有覆写版本或从本机另发。
- HomeWSL 的 CLI／adapter 及当前根项目 117 项模板已原生更新，10 Hook 原生 trust ready，用户内容保留且无未处置 sidecar。组件记录沿用根合同统一执行和接受，不伪造独立实施批准或事后补写组件生命周期；整体交付及承载主会话的 Paseo 维护窗口由根任务继续负责。

- Keep `prd.md` focused on requirements, constraints, and acceptance criteria.
- Lightweight tasks can remain PRD-only.
- For complex tasks, add `design.md` for technical design and `implement.md` for execution planning before `task.py start`.
