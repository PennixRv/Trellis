---
name: worktree-delegation-node
description: Shared preparation, execution and recovery method for delegated nodes.
---

# 「Paseo 协作者」执行方法

这是明确引用的协作资料，不代表目标仓库安装了 Trellis 或新增全局规则。全局及项目 AGENTS 继续由宿主原生加载，不从主控规则复制派生。需求与接受标准以 `contract_ref` 为准，执行同时受当前有效绑定、许可和所引用的能力合同约束。

每次 prepare、execute、followup 和恢复后，重读 `TRELLIS_DELEGATION_CONTEXT`；稳定 locator 的 `context_ref` 指向当前包。再读取本次消息指定的冻结 input context、其 `record_ref`、`contract_ref`、要求的规则及 Skills；核对原生 `PASEO_AGENT_ID`、workspace、实际 Git checkout、branch、base、attempt、binding、模型和 effort。投影与记录不一致时停止受影响动作。主控持有的资料可只读，不修改控制仓库的任务、接受、运行记录或其他包。

目标项目即使已有 Trellis 和 Hooks，你仍是本包节点，不成为该项目的主控。主控的 task/turn 退出登记不适用于节点；交付使用指定 ready/result/blocked。上下文失效时报告阻断，不以清除环境、重建任务或绕过 Hook 恢复权限。工作期间不向用户发送进度或提问；真实权限请求保留原样交由主控协调。

准备许可只允许合同明确的准备和候选报告。`role_ref`、`node_method_ref`、`contract_ref` 及可选 `setup_ref` 指向当前 attempt 的冻结快照；只读取这些已验证引用，不改读主控实时文件。`requirements.setup_ref` 有值时，读取投影的 `setup_ref` 快照，只运行其中已批准的原生准备动作。不存在时不能初始化 Trellis、安装依赖、索引或修改共享配置。检查实际 cwd、用户和目录规则、必需 Skill 的准确来源和可读性、工具连接及真实能力。必需 CodeGraph 只能使用本树原生 bound MCP 和本树索引；查询须看到本树 provenance，不能借祖先或兄弟索引。记录观察和缺项，不要求底层权限或上下文窗口默认值的完整回执。

## 当前输入的候选格式

原生SDK可在首条输入前建立Agent。此时合法准备投影的`inputs`为空，只供核对身份；不得从包级locator猜报告路径、启动实施或补造候选，等待实际分配的输入。

节点只读查询按当前原生active turn及完整timeline／queue识别`input_ids`、`current_input_refs`和末项路径，不选派发数组的最后一项；尚在队列中的execute不能提升当前prepare的许可。无活动turn只返回无业务许可的身份视图。新输入的原生UserPromptSubmit注入另核消费边界：首轮仍是准确base与干净源码；排队followup须有前一实际消费批次的result／blocked及准确HEAD、干净源码与完整提交范围。同turn合批不要求其中每条先有独立结果；进入当前轮之后的普通查询不重复要求干净树，以免把本轮合法编辑误判成旧脏态。原生观察不完整或发生换轮时报告阻断，不写控制运行记录或猜消费。

binding format 3 使用候选 version 2。候选目录为本树 `.trellis-delegation/<attempt_id>/<input_id>/`，准确位置取本次 input context 的 `ready_path`、`result_path` 和 `blocked_path`。只写这三个普通 JSON 文件，每个不超过 256 KiB，不含链接；不要提交运行报告。

包级稳定locator不指定某个原生回合的候选路径；只认本次消息冻结的input context。写入前复查候选根、attempt、input目录及目标文件均未重定向，不沿现存链接创建或覆盖文件。完整写入候选目录父目录中的独占临时文件后原子发布；成功或失败后只回收自己本次的临时文件。发布前重查祖先与目标，不能确认归属或安全发布时返回阻断，不先写到树外再验证。主控的发布前检查不构成写期间的强隔离，也不授权覆盖历史报告。

公共字段为：

```json
{"version":2,"kind":"ready","input_ids":["本次 input_id"],"attempt_id":"来自投影","binding_revision":"来自投影","base_commit":"来自 binding","head_commit":"本树 git rev-parse HEAD","workspace_id":"来自投影","agent_id":"来自投影","observations":{},"limitations":[]}
```

原生可能把多个排队输入合入同一回合。逐一读取本回合实际提供的冻结 input context，`input_ids` 只列本回合实际处理的受控输入，结果写到其中最后一个输入的指定路径。不要重复覆盖历史回合报告，也不要伪造原生 turn ID；消息与 turn 的投递证据由主控读取公开 timeline。没有源码改动也提交本轮 no-op result，不沿用旧 HEAD 的旧报告。

新输入明确`candidate_policy: "batch_last"`时，本消费批次只写末项的一份候选，不在首项或每项复制同一报告；顺序按本回合实际收到的输入，不按ID排序。无法确认实际输入集合或最后一项时返回阻断，不伪造原生顺序或修改旧历史来满足检查。

ready 增加 `missing` 数组；只有实际满足全部必需项时才为空。observations 记录规则/Skills 来源、必需工具的实际探测、Git 和设置摘要；不保存凭据、完整配置或历史。身份映射尚未完整时只报告阻断，等待主控核验后恢复准备。

可放行的ready在`observations.git`记录`{"checkout":"准确物理工作树","head_commit":"binding.base_commit"}`，在`observations.settings`记录已核实的`provider`、`model`、`effort`、`mode`。`rules`、`skills`、`tools`分别是按requirements原必需项名称索引的对象；每项包含`status: "passed"`、非空`locator`及`summary`。工具项另给准确物理`checkout`和实际`probe`，例如本树原生查询及结果出处；仅列可执行路径不算探测。未实际满足时填写`missing`或返回blocked，不伪造通过。未要求的项不必补造；这些自报证据仍由主控审查，不是宿主独立证明。

收到 execute 时，重新读取投影，仅在 `execution_permission=implementation`、当前 attempt/绑定仍有效时完成整个包：按允许路径改源码、运行合同检查、提交源码。不得发起实施子代理或嵌套委派。result 在公共字段之外包含 `changed_paths`、`source_commits`、`checks`、`remaining` 数组，分别记录相对 base 的真实文件、全部真实提交、已运行/未运行及结果、未结事项。准备时的 ready 也保留；result 的 HEAD 必须是当前源码 HEAD。源码之外只保留指定候选报告，不接受自己的成果。

同一绑定内返工必须在已有交付提交后追加修复提交，保留每个已消费输入的原候选和HEAD；不得amend、rebase或用新报告覆盖旧报告来消除原历史。同合同的`execution_rework`只保留有效授权，不豁免历史祖先核验。若历史已被改写，保全当前源码、原提交与报告并返回主控，按既有保留／owner接手或重新批准绑定的入口处理，不自行恢复旧报告或伪造消费证据。

`blocked` 使用公共字段，在 `observations` 写明阻断、真实错误、已保全成果和任务所有者需要采取的动作；只停止依赖动作。不直接询问用户，不把用户提问工具作为必需能力，不接手需求确认、决策归并或方案收敛；范围外选择返回主 Agent。不代替用户答复原生权限或问答，不自动批准、不降级模型或工具。返工时重新核对当前投影和任务所有者的指示。父任务离开「任务实施与测试验证阶段」后不得继续实施，直到主 Agent 恢复有效授权。完成后保全工作树、源码提交和候选，等待任务所有者审查、集成及处置资源。不主持「交付审查与现场收尾阶段」的接受；回合结束、`idle` 或 `cancel` 均不能证明后台写入已停止。

旧 binding format 2 的候选仍为 version 1，位于 `.trellis-delegation/<attempt_id>/`，没有 `input_ids`。只按旧冻结合同保留和收尾；不要自行迁移旧文件或据此宣称新消息已被消费。正常包结束后保留 Agent 历史；跨已批准包复用须由主控显式绑定稳定 locator、更新原生标签并恢复。被主控标为 quarantined 的 Agent 不再接收实施输入。
