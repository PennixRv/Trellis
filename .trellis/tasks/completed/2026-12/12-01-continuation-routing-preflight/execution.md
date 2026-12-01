# W1 implementation evidence

- Authorization: root D17, accepted root contract `37c0b5d78c7345b8a94baa039640a9aec2a5fd699259e05d3281abffd976de72`; native owner route is authorized and in_progress.
- Added `phase_preflight` for requirements and decisions, reusing `_requirements_ids` and `_check_coverage`; retained `design_preflight` for its approval callers. Both script trees remain identical.
- Updated bundled common intake/workflow and only affected phase examples: explicit supplements are incorporated; synchronous questions keep the phase active; real approval and stop boundaries remain.
- New tests cover malformed/duplicate IDs, stale or unbound evidence, missing files, task-byte invariance, simple/standard routes and a genuine tool answer requiring further analysis without implicit acceptance.
- First new turn test failed because ordinary shell hooks legitimately return no `hookSpecificOutput`; corrected the fixture assumption and added an executed independent command. No product guard was weakened.
- Full checks passed: build, typecheck, ESLint, Python typecheck. Core: 429 passed / 1 skipped; CLI: 2228 passed / 2 skipped; Paseo adapter: 8 passed.
- Release, root integration, real behavior review and HomeWSL installation remain pending. These local checks do not establish behavior gains or final delivery.

## W1 完成证据

- 1.1／1.2 已完成并复验：共享只读预检、脚本 twins、普通补充及直接同步提问修复均在维护线；原生 build、typecheck、lint、lint:py 和全量测试通过。
- 1.3 已通过原生 release.js 发布 `0.7.2-beta.28`，不可变 tag 对应 `61d57f04`；docs-site `a9d921e` 已推送。首次 CI `46747110973` 的三个 publish 步骤成功，但公开 npm 的 CLI 可见性超过原重试窗口，核验步骤失败。确认公开版本实际可见后，仅重跑该原生失败 job；attempt 2 成功，既有逐包发布计划保留，不本地补发或覆盖版本。
- 根四臂与 Paseo 的有效步骤已完成，D19 实际接受当前行为候选及限制；不把基线未复现或局部 completed 当作因果收益。Root W5 负责随后真实 HomeWSL 应用、项目物化和整体验收，本 owner 不冒称这些已发生。
- 当前源码及发行可移交，无本 owner 的活动委派、外部写入者或未处理源码缺口。任务归档保留全部首次失败证据，不清理原生固定锁、根行为轨迹或安装恢复材料。
