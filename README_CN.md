<p align="center">
<picture>
<source srcset="assets/trellis.png" media="(prefers-color-scheme: dark)">
<source srcset="assets/trellis.png" media="(prefers-color-scheme: light)">
<img src="assets/trellis.png" alt="Trellis Logo" width="500" style="image-rendering: -webkit-optimize-contrast; image-rendering: crisp-edges;">
</picture>
</p>

<p align="center">
<strong>开箱即用的 AI 编码工程化框架</strong><br/>
<sub>AI 写代码很快，但它每次会话都从零开始理解项目，记不住你的规范，也记不住团队级别的需求。Trellis 会把规范、任务、记忆沉淀进仓库，让任意 Coding Agent 都按你的工程标准来实践。</sub>
</p>

<p align="center">
<a href="./README.md">English</a> •
<a href="https://docs.trytrellis.app/zh">文档</a> •
<a href="https://docs.trytrellis.app/zh/start/install-and-first-task">快速开始</a> •
<a href="https://docs.trytrellis.app/zh/advanced/multi-platform">支持平台</a> •
<a href="https://docs.trytrellis.app/zh/start/real-world-scenarios">使用场景</a>
</p>

<p align="center">
<a href="https://www.npmjs.com/package/@pennixrv/trellis"><img src="https://img.shields.io/npm/v/@pennixrv/trellis.svg?style=flat-square&color=2563eb" alt="npm version" /></a>
<a href="https://www.npmjs.com/package/@pennixrv/trellis"><img src="https://img.shields.io/npm/dw/@pennixrv/trellis?style=flat-square&color=cb3837&label=downloads" alt="npm downloads" /></a>
<a href="https://github.com/mindfold-ai/Trellis/blob/main/LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-16a34a.svg?style=flat-square" alt="license" /></a>
<a href="https://github.com/mindfold-ai/Trellis/stargazers"><img src="https://img.shields.io/github/stars/mindfold-ai/Trellis?style=flat-square&color=eab308" alt="stars" /></a>
<a href="https://docs.trytrellis.app/zh"><img src="https://img.shields.io/badge/docs-trytrellis.app-0f766e?style=flat-square" alt="docs" /></a>
<a href="https://discord.com/invite/tWcCZ3aRHc"><img src="https://img.shields.io/badge/Discord-Join-5865F2?style=flat-square&logo=discord&logoColor=white" alt="Discord" /></a>
<a href="https://github.com/mindfold-ai/Trellis/issues"><img src="https://img.shields.io/github/issues/mindfold-ai/Trellis?style=flat-square&color=e67e22" alt="open issues" /></a>
<a href="https://github.com/mindfold-ai/Trellis/pulls"><img src="https://img.shields.io/github/issues-pr/mindfold-ai/Trellis?style=flat-square&color=9b59b6" alt="open PRs" /></a>
<a href="https://deepwiki.com/mindfold-ai/Trellis"><img src="https://img.shields.io/badge/Ask-DeepWiki-blue?style=flat-square" alt="Ask DeepWiki" /></a>
<a href="https://chatgpt.com/?q=Explain+the+project+mindfold-ai/Trellis+on+GitHub"><img src="https://img.shields.io/badge/Ask-ChatGPT-74aa9c?style=flat-square&logo=openai&logoColor=white" alt="Ask ChatGPT" /></a>
</p>

<p align="center">
<img src="assets/trellis-demo-zh.gif" alt="Trellis 工作流演示" width="100%">
</p>

## 为什么用 Trellis？

| 能力 | 带来的改变 |
| --- | --- |
| **自动注入规范** | 将规范沉淀到 `.trellis/spec/` 之后，Trellis 会在每次会话中按当前任务自动按需注入相关上下文，无需反复说明。 |
| **任务驱动工作流** | PRD、实现上下文、审查上下文与任务状态统一存放于 `.trellis/tasks/`，AI 开发过程保持结构化、可追溯。 |
| **项目记忆** | `.trellis/workspace/` 中的工作日志（journal）会保留上一次会话的脉络，因此每次新会话都能基于真实上下文开始。 |
| **团队共享标准** | Spec 随仓库一同版本化，个人总结出的规则与流程可以直接成为整个团队的基础设施。 |
| **多平台复用** | 同一套 Trellis 结构覆盖 22 个 AI coding 平台，无需为每个工具单独搭建工作流。 |

## 前置要求

- **Node.js** >= 22.16.0，且启用内置 `node:sqlite`
- **Python** >= 3.9

## 快速开始

```bash
# 1. 安装此 fork 的 0.7.2 beta 发行版
npm install -g @pennixrv/trellis@0.7.2-beta.43

# 2. 在仓库中初始化
trellis init -u your-name

# 3. 或仅初始化你实际使用的平台
trellis init --cursor --opencode --codex -u your-name
```

初始化默认使用 CLI 内置的原生工作流。npm 的 `latest` 标签仍指向较早的稳定渠道。受管部署应固定已验收的 CLI 版本；选用 Paseo adapter 时，两者使用同一版本。

查看 [快速开始](https://docs.trytrellis.app/zh/start/install-and-first-task) 与 [支持平台](https://docs.trytrellis.app/zh/advanced/multi-platform) 指南以了解详细配置步骤。

## 如何使用

使用流程非常简单：

1. **用自然语言描述你的需求。**
2. **与 AI 一起头脑风暴**，一次只回答一个问题，直到 PRD 足够清晰，然后开始实现。
3. **交由 AI 自主推进** —— AI 会调用 `trellis-implement` 编写代码，并自动依据 Spec、lint、type-check 与测试进行校验。
4. **当工作完成或会话上下文接近上限时，输入 `/trellis:finish-work`** 记录会话进展。任务完成或取消仍须经过已接受的交付收尾及原生 Task CLI。

## 工作原理

Trellis 从五个业务阶段中选择有序路线：

1. **目标探索与需求核对** —— 明确目标、范围、约束和成功条件。
2. **决策空间构造与归并** —— 构造可信候选，核对证据及重要取舍。
3. **解决方案设计与收敛** —— 审阅完整方案；实施合同接受与实施授权分别取得。
4. **任务实施与测试验证** —— 实施已授权合同，按项目规范验证实际行为。
5. **交付审查与现场收尾** —— 核对交付和遗留，经原生 CLI 完成或取消任务；会话日志单独保留。

`trellis-start` 加载会话上下文，`trellis-continue` 续接已有任务，`trellis-request-intake` 路由新请求。阶段 Skills 管理探索和方案收敛；原生子代理可选，Teamwork 团队成员按角色合同贡献只读研究、审查和验证证据。

工作流指导可在同一 workflow ID 下更新。阶段上下文及每轮提示显示选定来源和内容 revision；已接受的任务资产、实施合同和授权保持不变。普通文案更新不强制重规划；范围、行为、验收或授权变化时，由主控使用原生 `task.py phase return` 回到最早受影响阶段，重新接受、授权。选定来源缺失或被拒绝时明确诊断，不静默替换。

OMP 的任务正文受 `context_injection.max_total_bytes` 限制。预算无法容纳任务块时，SessionStart 发出警告，每轮提示给出预算值和权威任务文件定位。先读取这些文件及 JSONL 引用，或提高预算，再使用缺失的上下文。`.trellis/.version` 只记录发行版本，不证明生成 Skill 的实际字节；打包来源、渲染后的生成内容和来源提交须与版本号分别报告。

## 资源

新项目默认获得通用的 `.trellis/spec/index.md` 和共享思考指南；多包项目还会在稳定包键下生成索引。Bootstrap 只补充有项目源码依据的约定，既有 Web／自定义层、显式 registry 模板和历史任务绑定继续有效。

普通 `trellis init`（包括 `--yes`）会向已有且缺少 Trellis 块的 `AGENTS.md` 追加指引；已有合法块默认保留，`--skip-existing` 明确跳过该文件。`--force` 和显式覆盖只替换 Trellis 块，保留其他内容；其他文件维持原生覆盖行为。异常块和不安全路径会被拒绝，可检测的陈旧快照需要重新预览。资产恢复无法证明后续其他内容安全时会报告冲突。这些检查不提供跨 writer 互斥或事务保证。

| 需求 | 链接 |
| --- | --- |
| 在仓库中安装 Trellis | [快速开始](https://docs.trytrellis.app/zh/start/install-and-first-task) |
| 了解各平台之间的差异 | [支持平台](https://docs.trytrellis.app/zh/advanced/multi-platform) |
| 查看实际使用场景 | [真实场景](https://docs.trytrellis.app/zh/start/real-world-scenarios) |
| 从 Spec 模板起步 | [Spec 模板](https://docs.trytrellis.app/zh/templates/specs-index) |
| 跟进版本更新 | [更新日志](https://docs.trytrellis.app/zh/changelog) |

## 常见问题

<details>
<summary><strong>Trellis 与 <code>CLAUDE.md</code>、<code>AGENTS.md</code>、<code>.cursorrules</code> 有何区别？</strong></summary>

这些文件本身是有用的入口，但容易在长期使用中变得冗长臃肿。Trellis 在此之上补充了：作用域明确的 Spec、按任务划分的 PRD、工作流关卡、工作区记忆，以及按平台自动生成的适配文件。

</details>

<details>
<summary><strong>Trellis 是否仅支持 Claude Code？</strong></summary>

并非如此。Trellis 是项目层基础设施，可在多种 coding agent 与 IDE 中使用。

</details>

<details>
<summary><strong>Trellis 适合个人开发者还是团队？</strong></summary>

两者皆可。个人开发者主要受益于记忆机制与可复用的工作流；团队使用收益更大——标准统一、任务边界清晰、上下文可审查，且具备跨平台可移植性。

</details>

<details>
<summary><strong>是否需要手动编写每一个 Spec 文件？</strong></summary>

并不需要。多数团队的做法是先由 AI 基于现有代码生成初稿，再人工收紧关键规则。Trellis 的效果取决于是否将高价值规则显式化并纳入版本管理。

</details>

<details>
<summary><strong>团队协作时是否会频繁产生冲突？</strong></summary>

不会。个人工作区的 journal 按开发者独立维护，共享的 Spec 与任务则进入仓库，可以像其他项目产物一样进行评审与改进。

</details>

<details>
<summary><strong>可以临时对比启用与关闭 Trellis 的项目表现吗？</strong></summary>

可以。`trellis ablate` 会先在项目外创建并验证恢复事务，然后临时移除
Trellis 管理的全部项目级表面。请新开一个 agent 会话进行对比；完成后运行
`trellis restore`，即可精确恢复到消融前的状态。两个命令都支持
`--dry-run` 预览。
私有恢复事务会包含 `.trellis` 中 task、spec 和 workspace 的精确字节，
其中可能有用户编写的敏感文本；事务会保留到恢复完成验证为止。

它不同于永久删除的 `trellis uninstall`，也不同于只关闭 hooks 的
`TRELLIS_HOOKS=0`。消融不会启动 agent、管理 worktree、隐藏 Git 变更，
也不会删除全局 CLI、channel 日志或宿主会话记录。如果消融期间某个受管理
路径被修改，恢复会拒绝全部写入，并列出冲突的项目相对路径，包括混合归属的
`AGENTS.md`。请先另存新增内容，将这些路径恢复到消融后的状态，再运行
`trellis restore`。

</details>

<details>
<summary><strong>可以在写入前审阅资产维护操作吗？</strong></summary>

使用 `trellis update --dry-run` 或 `trellis uninstall --dry-run` 预览。
规划不会裁剪清单，也不会修改共享配置。拒绝确认时，命令以非零状态退出，
项目文件保持不变。更新还会为收据修复和缺失的 journal 合并规则请求确认，
并在写入前创建快照；现有批量处理选项仍表示明确同意。

会话指针不存在，或合法记录中的 `current_task` 为 `null`，均表示没有活动任务。
指针损坏时，Trellis 会报告准确文件及修复方法，保留原文件，不会将其静默替换为空会话。

</details>

## Star 历史

[![Star History Chart](https://star-history.dera.page/svg?repos=mindfold-ai/Trellis&type=Date)](https://star-history.dera.page/#mindfold-ai/Trellis&Date)

## 社区与资源

- [官方文档](https://docs.trytrellis.app/zh)
- [GitHub Issues](https://github.com/mindfold-ai/Trellis/issues)
- [Discord](https://discord.com/invite/tWcCZ3aRHc)
- [技术博客](https://docs.trytrellis.app/zh/blog)

### 联系我们

<p align="center">
<img src="assets/wx_link11.jpg" alt="微信群" width="260" />
&nbsp;&nbsp;&nbsp;&nbsp;
<img src="assets/feishu-group-qr.jpg" alt="飞书话题群" width="260" />
</p>

<p align="center">
<a href="https://github.com/mindfold-ai/Trellis">官方仓库</a> •
<a href="https://github.com/mindfold-ai/Trellis/blob/main/LICENSE">AGPL-3.0 License</a> •
由 <a href="https://github.com/mindfold-ai">Mindfold</a> 构建
</p>
