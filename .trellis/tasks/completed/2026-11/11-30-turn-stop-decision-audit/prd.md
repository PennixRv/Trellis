# Align Trellis turn stopping and phase convergence

## Goal

Trellis source work under root contract 64311507d38c: native turn exits, evidence-based phase convergence, compatibility and release.

## Requirements

- 执行根仓已接受候选 `64311507d38c` 的 Trellis 源码、测试、兼容和发行部分；根任务 `11-30-workflow-turn-stop-decision-audit` 统一记录用户授权、跨组件执行和交付。
- 修改范围：Trellis Task CLI 及其同字节源模板、Core 阶段模型、共用 Hook 及平台模板、原生五阶段正文与图、相关测试和双语发行说明。保持现有维护分支，无新工作树、无新增宿主权限或委派。

## Acceptance Criteria

- [ ] 现行确定性反例落为回归，并核验有依据的短路线、既有接受与授权、正常人工停点和合法回流。
- [ ] 通过源、分发包与实际生成入口检查；三个包按既有 beta 发布流程核验。安装、项目资产刷新、根组合由根任务验证。

## Notes

- Keep `prd.md` focused on requirements, constraints, and acceptance criteria.
- Lightweight tasks can remain PRD-only.
- For complex tasks, add `design.md` for technical design and `implement.md` for execution planning before `task.py start`.

## 验收覆盖

| 接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件 |
| --- | --- | --- | --- | --- | --- |
| 根合同 A1–A3 的 Trellis 源码部分 | W1 | Trellis 维护仓 | CLI、Core、宿主模板回归 | 源差异、确定性用例及验证结果 | 必需行为或相容性回归 |
| 根合同 A4 的 Trellis 发行部分 | W2 的发行准备与发布 | Trellis 维护仓 | 双语记录、打包预检及现有发布 CI | 本仓提交及原生发行结果；已安装身份由根验收 | 候选来源不明、包或提交不一致 |
