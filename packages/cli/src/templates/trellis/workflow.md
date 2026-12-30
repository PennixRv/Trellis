# Trellis 工作流

## 核心原则

1. 保持下表列出的业务阶段各自独立。每个阶段都有自己的活动、产物、接受条件和回流路径。
2. 任务与阶段事实由 Trellis CLI 管理。Skills、Hooks、Teamwork、Paseo 和其他组件按各自职责提供指引、证据或执行能力。
3. 采用满足任务风险和验收需要的最小流程。可以基于证据跳过阶段；目标清楚、责任方单一、范围封闭、风险受控、已获授权、能在当前会话立即验证且不需要持久路线、协调、设计、审查、发布、安装、迁移、外部交付、持久治理记录或专门回退计划的请求可以不创建 Trellis task。不可逆动作还必须有精确对象核验、可接受的恢复或损失边界和停止条件；用户授权不是唯一充分条件。
4. 在任务资产中记录决定和当前证据。不得从阶段状态、Teamwork 结果或会话交接状态推断任务状态。

## 协作机制与执行者命名

| 机制英文名 | 机制中文名 | 执行者英文名 | 执行者中文名 |
| --- | --- | --- | --- |
| "Trellis Teamwork" | 「Trellis 小队」 | "Trellis teammate"；复数 "Trellis teammates" | 「Trellis 队员」 |
| "Paseo Collaboration" | 「Paseo 协作」 | "Paseo Collaborator"；复数 "Paseo Collaborators" | 「Paseo 协作者」 |

首次出现或跨机制比较时使用全称。「Paseo 协作」允许只有一个协作者。机制、角色、会话、工作树、尝试与工作包分别指其实际对象；应用宿主和代理提供方是不同角色。其他用词按需查阅 `trellis-meta` 下的 `references/local-architecture/terminology.md`。命令、Skill 名称、路径、配置键和协议字段保留原生字面，例如 `trellis teamwork` 与 `trellis-worktree-delegation`。

「Trellis 队员」接收主 Agent 已明确的只读工作包；「Paseo 协作者」接收「任务实施与测试验证阶段」已授权的实施工作包，不接管主 Agent 的前期规划，也不主持「交付审查与现场收尾阶段」的最终接受。两类执行者不直接询问用户，不以用户提问工具作为必需能力；缺项、限制、范围外选择或阻塞通过各自原生报告返回主 Agent，由主 Agent 先补证、调整分工，确有用户取舍时再提问。

选择「Trellis 小队」前，按 `trellis-teamwork` Skill 判断实际派发收益、输入就绪及用户指定方式；简单工作默认由主 Agent 完成，不为并发或复用人为拆包。完整判断、调用形态与收回结果的纪律由该 Skill 及其计划参考维护，此处不另设一套规则。

## Trellis 项目上下文

### 按需采用辅助方法

根据当前业务问题主动选择宿主已声明的 Skill，无需用户点名。方法明确时直接使用；组合、职责不清或阶段衔接时，可按需读取可用的工作流总路由（例如 `pennix-workflow-routing`）。具体方法与场景由该 Skill 拥有，不在本工作流复制集合清单，也不要求安装某个可选集合。

只加载相关方法，完成实际证据或产物后返回当前阶段或任务外请求。方法不拥有阶段状态、结果接受或动作权限；已有授权步骤继续推进，实质改变目标或合同才走原生回流。阶段切换和恢复时只重评受影响的方法，不重复初始化、全集读取或已定问诊。Skill 缺席不阻断原生阶段工作。

### 项目规范

工作流、阶段 Skill 和可选能力 Skill 分别维护适用于其使用范围的通用规则。`.trellis/spec/` 只保存项目或 package 的工程约定；可按真实职责组织，无需前后端分类。项目可以加严本地检查，但项目规范、`paths` 和任务清单不授予实施权限。多项目共享的团队工程约定仍由原维护方管理，按项目显式选择或引用。修改代码前读取适用的 `AGENTS.md` 和项目规范；没有可选规范时继续适用的流程，有必需规范缺失时只暂停依赖它的动作。

```bash
python3 ./.trellis/scripts/get_context.py --mode packages
python3 ./.trellis/scripts/get_context.py --mode spec --file <path>
```

### 任务记录

多个交付对象各有独立实现或集成边界时，可按其交付与验收职责拆分子任务。子任务负责自己的结果和验证，父任务负责跨任务约束、集成和最终验收。父子关系不表示执行顺序；真正依赖要明确记录并核验。进度计数不是完成证据，收尾以各子任务实际状态和原生接受为准。

Trellis task 按 `task.json.status` 存放在 `.trellis/tasks/planning/<task>`、`in_progress/<task>`、`completed/YYYY-MM/<task>` 或 `cancelled/<task>`。创建进入 `planning`，获准实施后启动进入 `in_progress`；目录仅是状态的投影。每个任务包含 `task.json`、需求以及任务所需的设计、实施、研究或上下文资产。使用 Trellis CLI 创建和启动任务、初始化和推进阶段路线，以及完成或取消任务。不得手工修改任务状态或阶段状态。

```bash
python3 ./.trellis/scripts/task.py create "<title>" [--slug <name>] [--parent <task>]
python3 ./.trellis/scripts/task.py phase init <task> --task-kind <analysis|implementation|combined> --complexity <simple|standard|complex> --project-context <new|existing> --phase-ids <ordered-ids>
python3 ./.trellis/scripts/task.py phase show <task>
python3 ./.trellis/scripts/task.py validate <task>
python3 ./.trellis/scripts/task.py start <task>
python3 ./.trellis/scripts/task.py complete <task>
python3 ./.trellis/scripts/task.py cancel <task> --reason "<reason>" --evidence-ref <reference>
python3 ./.trellis/scripts/task.py reopen <task> --reason "<reason>" --evidence-ref <reference>
```

使用 `phase artifact`、`preflight`、`accept`、`skip`、`wait`、`block`、`resume`、`return`、`route` 和 `authorize` 核验或执行阶段操作。准确参数以 `task.py --help` 为准。只有决策空间构造与归并阶段、解决方案设计与收敛阶段可以有据省略；实施路线仍须通过任务实施与测试验证阶段，所有路线都须通过交付审查与现场收尾阶段。明确撤回仍使用原生取消路线，不假装已经实施。

任务阶段、当前请求及依赖动作的停点不同。可查事实和独立且已授权的动作继续；必要未决事项在就绪时直接用宿主允许的同步入口提问，只有依赖该答案的动作暂停。必须用普通文本时直接说明问题；有独立工作先完成。请求已核验、用户明确要求停止，或具体外部依赖阻断全部剩余已授权动作时才结束回合。宿主权限和业务决定分别取得，进度、空答、Hook 纠偏或交付审查接受都不是任务终态。

目标与调查范围已明确时，直接完成其中来源明确的非秘密只读核验，包括关联文件、原生元数据和最小事件投影；不为每份证据或执行载体另行申请业务授权。可查事实自行核实，只有实质改变目标、范围、成本、数据披露或不可逆后果的选择才问。真实权限或信任拒绝仍走原生处理，不以只读为由绕过。

结束前对照当前用户请求与仍有效的原任务目标：一批代码、检查、台账、问题答复或阶段里程碑完成，不自动结束完整推进义务。状态追问先简答再继续，同范围补充直接落实；用户明确限定的一次解释、审查、接纳或短维护可交付并结束该请求，不取消原任务。不因任务仍活动就禁止合法短请求，也不把局部工作重新命名为有界请求；只有真实歧义影响推进责任时才澄清。

Codex 新原生回合若从未关联任务、没有活动 run 或正式审批，由 Stop 直接观测实际答复，无需 `task.py turn record`；观测不证明语义完成或授予权限。原生入口一旦在本轮关联任务，清除指针、归档或切换都不能取得无任务豁免。当前仍绑定任务时，无关短问答也沿显式合同；旧回合没有新版原生资格时保持显式登记。未知身份、损坏状态、pending 同步问题或缺失正文不得冒充成功观测。

需要显式证据时使用 `task.py turn record`。普通有界回复用 `--kind bounded_reply --user-instruction <本次完整指令> --result <最终答复中的结果片段>`，不带 scope；多行或长指令用互斥的 `--user-instruction-file <UTF-8原文文件>`，不得拼接业务上下文、改写原文或放宽单条命令限制。原文临时文件在独立调用中准备，使用已登记 scratch，不进入 Git。原生附件型空文本可按实际空文本绑定，不伪造文字；正式候选和用户停止仍需非空指令。证据引用允许 URL 锚点、query 和中文定位，须为 1–512 字符且无空白或控制字符，只作定位，不自动访问来源。普通 `maintenance`、`inspection`、`explanation`、`handoff_admission` scope 已移除，不提供旧接口映射。

普通有界登记成功只证明证据已记入，最终答复还必须原样包含回执 `required_final_text`，包括标点及 Markdown 字符；同义改写不算匹配。先在内部固定结果，再登记并核对回执，最后只交付一次完整答复，不把全文提前作为进度发送。若 Stop 仅因漏掉结果原文而纠偏，旧正文已投递且不能撤回；在工作已完成、证据仍有效时只补缺失结果，不重发整篇或重做操作，不无故重新登记。状态变化、证据失效或工作未完仍按相应原因继续处理。

主线必要输入或外阻保持具体问题／阻断、`--no-independent-work` 及原生阶段匹配，不带普通 scope。独立短请求遇阻且不应冻结无关任务时，额外绑定本次完整指令；新独立任务建档批准仍用 `--scope independent_task_intake` 并绑定完整新请求，正式候选展示保留 `candidate_review` 的严格候选绑定。原文及结果匹配只证明出处和一致性，模型仍须判断请求是否真正有界、是否还有可继续工作，不把登记成功当作业务完成或权限。

真实等待先完成独立工作，记录依赖、解除方、恢复条件及实际原生接续入口。只有已获授权并实际登记的事件或接续机制才能支撑自动恢复承诺；没有入口时明确说明不会自行恢复，下一次真实用户输入或既有外部事件才会接续。不自动创建 Goal、心跳、调度或固定轮询，不以无限运行代替可靠性。

### 补充、提问与相称流程

- 用户明确要求补充当前方案的停止点、既有规范或同目标验收细节，直接核对、落实到当前方案及验证并继续，不询问是否纳入或重新确认基线。未接受的候选直接完善；已接受的核心合同保持可追溯，支持证据和决定写当前自然落点，不无区别绑定为上游合同。补充不能只记入台账却遗漏交付。
- 按实际影响分流：核心目标、交付对象或目标层验收改变才回需求；已采用的比较前提失效才回决策；实施合同、权限、风险、回退或停止点实质改变回方案；同范围补充、局部缺陷和验证证据留在当前阶段，需要撤销下游接受时用 `execution_rework`。独立诉求另行受理，不为此中断原任务。不要改写冻结文件来记录无关补证，也不以旧摘要冒用批准。
- 主 Agent 在宿主允许且原生阻塞式提问工具可用时直接调用；同步提问期间阶段保持 active，不先调用 `phase wait`。收到答案后记录真实语义与影响并继续；工具返回 complete 不等于用户接受方案。正文提问仅用于实际宿主例外或必要人工操作，「Trellis 队员」和「Paseo 协作者」仍向主 Agent 报告。
- 明确保留在建档的请求到此为止；停点确实不清楚时再核对。当前真实批准能与已展示候选和范围绑定时直接登记，不为留存回执重问。同一答复可明确接受并授权实施，单纯接受不能开工；如确实缺少批准，只问该决定。正式接受与实际写入工具的原生权限各有独立证据。
- 对当前已展示并核验的方案，“完整推进到停止点”覆盖到约定终点所需、未明确保留的任务内业务授权。已约定的 Git、发行及现场动作核实实际目标后继续，不因制品稍后生成而重复请示。独立原生审批、实际前提和用户明确保留仍有效；只暂停依赖未决条件的动作，既定终点尚缺证据时不能以阶段里程碑代替。
- 在 Codex 中按原生资格选择直接答复或显式登记，不为纯无任务问答制造退出流程。需显式登记时，先完成适用的回合收尾，再发最终答复；失败只修正具体原因，不重复未改变的调用，不读取旧 ticket 复用，不为匹配而拼造 prompt。真实阻断准确保留，不用内部排查替代用户交付。`Stop` 可以要求继续，但不能收回已显示的正文。必要进展消息仍可正常发送。
- taskless、短路线和复杂依赖采用现有相应能力，不因补充增加固定访谈轮次，也不把局部失败、后台等待或单项验证当成全局外阻。真实安全审批、明确停止和不可替代的人工作业保持。
- 首次确认前先 `phase artifact` 绑定实际产物及覆盖证据，再 `phase preflight --result-ref <产物>`；需求与决策预检复用接受校验，设计保留原接口。预检只读，不接受、不授权；`artifact` 回执字段位于顶层，不按 `phase show` 的完整结构解析。
- 新初始化项目默认启用 Markdown 格式门禁；已有项目可在 `.trellis/config.yaml` 添加 `markdown_format_gate: true`。启用后，`phase preflight` 和 `phase accept` 检查当前阶段绑定的 Markdown，不回查已接受文档。用 `python3 ./.trellis/scripts/markdown_format.py --preview <文件>` 查看位置和可确定的最小改法；网页引用标记须改成已核实的来源，不自动补链接。保存并读回文档，再重新绑定后接受。门禁和预览都不会写入文档。
- 恢复沿已知任务和工具断点继续，只补缺失、冲突或接口必要事实，不重新全量启动。输出保留影响行动的结果和限制；用户明确要求的报告约定仍须遵守，不编造风险或重复内部自证。

只有阶段路线已到达获准的实施入口时，`task.py start` 才会将任务从 `planning` 改为 `in_progress`。分析任务可在交付审查与现场收尾阶段后仍处于 `planning` 时完成。`complete` 将任务移入 `completed/YYYY-MM/<task>`，`cancel` 将任务移入 `cancelled/<task>`，并在同一事务中清除任务的运行时会话指针。

工作流阶段回流与原生任务生命周期恢复分别操作。`completed` 或 `cancelled` 任务需要在原线程继续时，先用 `reopen` 恢复到 `planning`，保留终态事实、取消原因和恢复证据，清除旧运行态、实施授权和依赖准入；工作流阶段保持原记录。随后用 `phase return` 回到最早受影响阶段。实现任务重新接受合同、取得新的实施授权并核验准入后，才由 `start` 进入 `in_progress`。`phase return` 不能直接修改终态任务。

`phase return` 默认采用 `contract_change`，使受影响阶段接受和实施授权失效。合同不变的局部实施或证据返工可显式使用 `--return-kind execution_rework`，目标限于实施或交付阶段，可重入当前阶段；CLI 核验需求、已接受合同、授权摘要、路线 revision 和已声明依赖准入仍有效后，保留授权，清理目标阶段及下游的接受事实。不能以此修改目标、合同或绕过待决依赖。普通局部修复可直接在当前活动阶段完成，无需为了记录进展而回流。

新接受的 `implementation_contract`（以及省略设计阶段时新授权的合同）必须包含 `## 验收覆盖` 表，表头固定为 `接受条件 | 工作包 | Owner | 验证入口 | 交付证据 | 停止条件`，至少一行且各单元格非空。CLI 负责结构检查，阶段 Skill 负责逐条核对已接受条件的语义覆盖。既有接受和授权不会因本次升级自动失效；再次接受或授权时执行新检查。

新实施合同用 `## 实施步骤` 记录编号复选框，按需分组，每项写清动作、前置、完成证据和停止点；短任务可只有一个工作包。已接受合同保持不变，执行时在 `execution.md` 引用编号并留证。验收通过不等于已获准写入；项目阶段批准不能替代实际写入工具对目标和候选的原生确认。只阻断依赖失败或缺少授权的步骤，不增加复选框格式的 CLI 拒绝门禁。

旧布局须先预览 `task.py migrate-layout`，核对后执行 `task.py migrate-layout --apply`；旧 `archive/YYYY-MM` 中已完成的任务保留原月份，其他任务按真实状态放置。迁移会同步 JSON/JSONL 机器引用、会话指针和运行态索引，保留任务身份与父子关系，不重授历史授权。未完成事务会阻止普通任务命令，须用 `task.py migrate-layout --recover` 恢复；输入被外部改动时停止并保留现场。路径或产物内容改变导致接受证据失效时，须经原生阶段接受或 continuity 核对重新收敛。

在支持原生实施或检查 agent 的平台上，任务上下文清单（`implement.jsonl`、`check.jsonl`）用于提供相关规范和研究资料。只有这些 agent 会读取清单时才需要维护；清单不能替代任务资产或阶段证据。

### 工作区与会话上下文

会话日志保存在 `.trellis/workspace/<developer>/`，用于记录会话进度，与 Trellis task 生命周期及正式会话交接包相互独立。

```bash
python3 ./.trellis/scripts/get_context.py
python3 ./.trellis/scripts/get_context.py --mode phase
python3 ./.trellis/scripts/add_session.py --title "<title>" --summary "<summary>"
```

每个 task 的 workflow selector（`task.json.workflow`、开发者偏好或 `config.yaml` 默认值）用于选择工作流文档。它独立于任务的 `phase_ids` 和 `current_phase_id`，不会创建另一条阶段路线。

指导正文可以在同一 workflow ID 下更新。阶段上下文和每轮提示显示实际来源及内容 revision；比较这两项识别指导变化，不为每个任务复制完整 workflow。指导更新不修改已接受的目标、artifact revision、实施合同或授权。普通文案更新继续当前工作；若确实需要改变范围、行为、验收或授权，由主 Agent 使用原生 `phase return`（`contract_change`）回到最早受影响阶段，再接受、授权当前合同。选定来源缺失或被拒绝时，修复来源或显式更改选择，不静默改读其他指导。

OMP 的任务正文受 `context_injection.max_total_bytes` 限制。预算不足以容纳任务块时，正文不突破预算；SessionStart 发出警告，每轮工作流提示提供预算值和任务文件定位。先读取任务目录中的 `task.json`、`prd.md`、`info.md` 及上下文 JSONL 引用的权威文件，或提高预算；空投影不代表任务上下文已经读取。

## 阶段索引

任务路线从下表列出的业务阶段中按需选取，组成有序路线；每个阶段对应一个提供本阶段流程和图示的 Skill。

| 业务阶段 | 内部标识 | 对应 Skill | 目的 |
| --- | --- | --- | --- |
| 目标探索与需求核对阶段 | `goal_exploration_and_requirements` | `trellis-goal-exploration-and-requirements` | 建立并由用户明确确认当前目标与需求基线。 |
| 决策空间构造与归并阶段 | `decision_space_construction_and_merging` | `trellis-decision-space-construction-and-merging` | 识别、比较并整理实质选择及其依赖。 |
| 解决方案设计与收敛阶段 | `solution_design_and_convergence` | `trellis-solution-design-and-convergence` | 收敛决策，并接受分析结论或实施合同。 |
| 任务实施与测试验证阶段 | `task_implementation` | `trellis-task-implementation` | 实施并验证已获授权的合同。 |
| 交付审查与现场收尾阶段 | `delivery_review_and_closeout` | `trellis-delivery-review-and-closeout` | 审查当前交付、处理缺口并完成或取消任务。 |

```mermaid
flowchart LR
  request["用户请求"] --> triage{"是否需要 Trellis task？"}
  triage -->|"否；目标/范围清楚、风险受控、已授权、可立即验证且无需持久治理"| direct["直接处理并验证"]
  triage -->|"是"| goal_exploration_and_requirements["目标探索与需求核对阶段"]
  goal_exploration_and_requirements -->|"当前基线已获用户确认"| decision_space_construction_and_merging["决策空间构造与归并阶段"]
  decision_space_construction_and_merging -->|"已接受或有证据的跳过记录"| solution_design_and_convergence["解决方案设计与收敛阶段"]
  solution_design_and_convergence -->|"实施合同已授权"| task_implementation["任务实施与测试验证阶段"]
  solution_design_and_convergence -->|"分析结论或 no_go"| delivery_review_and_closeout["交付审查与现场收尾阶段"]
  task_implementation -->|"交付候选"| delivery_review_and_closeout
```

图示表达常见阶段转换，不是固定路线矩阵。决策空间构造与归并阶段关注尚待查清的实质取舍，解决方案设计与收敛阶段关注所选方案尚未处置的交付风险；两者不必同时展开。已经证实可复用与尚未查明不同。待接受的 `analysis_conclusion` 或 `no_go` 不得进入实施路线；发现不应实施时，按原生 `phase route` 更正至交付路线，再接受结果。正式会话交接是独立附加操作，只有用户明确要求时才执行，也不是任务推进或收尾的前置条件。

新初始化的复杂路线在需求的 `## Acceptance Criteria`、`## 验收条件` 或 `## 验收标准` 中给每条清单项唯一编号，如 `A1`。决策空间构造与归并阶段和解决方案设计与收敛阶段的覆盖表据此核对缺项。复杂分析如省略这两个阶段，在交付审查的 `## 验收覆盖` 用 `接受条件 | 结论 | 证据` 逐项核对，不补实施合同。`## 省略依据` 表列为 `适用对象 | 省略理由 | 依据 | 重入条件`，适用对象写阶段标识，依据指向任务内文件。省略解决方案设计与收敛阶段但仍须实施时，证据须含当前实施合同；运行中 `phase skip` 用 `--contract-ref` 指明合同。

实际排除原复杂因素时，填写 `## 降级依据` 表，列为 `适用对象 | 不再适用的理由 | 依据 | 重入条件`，对象为 `complexity_reduction`，在理由中指出受影响阶段。当前证据及其前提失效时先由原生路线入口重核，不靠改标签绕过。未启用的既有任务仅在明确选择时用 `phase route --enable-coverage` 回到目标探索与需求核对阶段启用，不批量改变历史接受。

<!-- 宿主 Hook 从以下区块读取每轮工作流提示。 -->

[workflow-state:no_task]
先核对用户是否在找回或续接已有任务。有明确目标时用只读入口定位和核验，不因本会话没有当前任务而请求建档。确属新请求，再按 taskless 合同核对目标、责任方、范围、风险、授权、可立即验证的结果和持久治理需要。满足条件时直接处理；不可逆动作还须核验对象、恢复边界和停止条件。确需新建且用户尚未授权时，说明原因、责任方与范围，获准后再调用 `create`。建档不授予实施权。
[/workflow-state:no_task]

[workflow-state:task_error]
当前任务记录无法读取。停止修改任务状态，依据现有任务资产修复该记录后再继续。
[/workflow-state:task_error]

[workflow-state:closeout_pending]
交付审查与现场收尾阶段已接受，任务尚未终结。用 `task.py phase show <task>` 核对收尾处置；继续可执行的归档前置，不把阶段接受当成任务完成。
[/workflow-state:closeout_pending]

[workflow-state:planning]
任务尚未初始化阶段路线。核对需求后，按适用性选择有序阶段，并为省略阶段记录理由和证据，再使用 `task.py phase init`。实施路线须有当前有效的实施合同和明确实施授权，再由原生入口核验准入；设计阶段可按有据省略路线关联合同，不要求补造该阶段接受。分析路线不因此新增实施合同。
[/workflow-state:planning]


[workflow-state:in_progress]
任务生命周期状态为 `in_progress`。读取下方当前阶段提示。「任务实施与测试验证阶段」按已接受合同和目标仓规范推进，并运行与改动相称的验证。代码修改前或切换目标仓时，可使用 `trellis-before-dev` 辅助定位规范；需要完整质量核验时，可使用 `trellis-check`。按实际工作及授权选择「Trellis 小队」或「Paseo 协作」；已有历史记录不授予派发权限。实施变更不得超出授权范围。
[/workflow-state:in_progress]


[workflow-state:goal_exploration_and_requirements]
读取 `trellis-goal-exploration-and-requirements` 及其 `workflow.md`。用户明确确认当前需求资产 revision 前，不得离开目标探索与需求核对阶段。
[/workflow-state:goal_exploration_and_requirements]

[workflow-state:decision_space_construction_and_merging]
有补充或变更输入时，先用 `trellis-request-intake` 判断影响。
读取 `trellis-decision-space-construction-and-merging` 及其 `workflow.md`。只有条件依赖会改变下游选择时才使用决策树；本阶段无实质价值时，记录有证据支持的跳过理由。
[/workflow-state:decision_space_construction_and_merging]

[workflow-state:solution_design_and_convergence]
有补充或变更输入时，先用 `trellis-request-intake` 判断影响。
读取 `trellis-solution-design-and-convergence` 及其 `workflow.md`。接受阶段前解决保留给用户决定的事项；已接受的实施合同不等同于实施授权。
[/workflow-state:solution_design_and_convergence]

[workflow-state:task_implementation]
读取 `trellis-task-implementation` 及其 `workflow.md`。遵循已授权的实施合同，并使用源码 owner 仓库的规范、工具和验证路径。
检查完整终点尚缺什么，继续可执行的已授权工作；局部通过、进度答复及已消费的同步输入不是退出资格。真正的有界请求可交付，不把原任务假装完成；真实等待须说明恢复条件和实际入口。
[/workflow-state:task_implementation]

[workflow-state:delivery_review_and_closeout]
读取 `trellis-delivery-review-and-closeout` 及其 `workflow.md`。核对当前合同和 revision，解决缺口或按影响回流，并在完成或取消任务前确认资源安全。
[/workflow-state:delivery_review_and_closeout]

### 目标探索与需求核对阶段

#### 1.1 建立需求基线

读取目标探索与需求核对阶段 Skill。仅收集可能改变目标、范围、接受标准、约束或路线的证据。将当前基线记录为阶段产物，并在推进前取得绑定其当前资产 revision 的用户明确确认。

### 决策空间构造与归并阶段

#### 2.1 整理实质决策

读取决策空间构造与归并阶段 Skill。选择能表达相关选项及其关系的最简方式。满足既定触发条件时查找外部先例；Teamwork 仍是可选的只读证据支持。

### 解决方案设计与收敛阶段

#### 3.1 收敛当前方案

读取解决方案设计与收敛阶段 Skill。解决必要的用户决定，并依据当前目标、风险、责任、依赖、验证、停止与恢复条件及重要后果审查方案。通过 Trellis CLI 接受当前阶段结果。

### 任务实施与测试验证阶段

#### 4.1 实施已授权合同

读取任务实施与测试验证阶段 Skill、源码 owner 仓库适用的 `AGENTS.md` 和规范。按合同顺序推进必要工作包。Teamwork 仅提供只读协作；只有明确授权委派实施包时才使用 Paseo。按批准目标复用现有 checkout／submodule（directory）或使用独立 worktree，不默认创建新树或切换分支。

#### 4.2 验证与集成

按风险和影响选择相称的验证深度，集成已接受工作并记录当前证据。在任务实施与测试验证阶段中修复局部问题。只有合同、目标、授权、依赖或接受条件需要修订时，才回到最早受影响的前置阶段。

### 交付审查与现场收尾阶段

#### 5.1 审查当前交付

读取交付审查与现场收尾阶段 Skill。依据已接受合同和需求审查当前结果，核验必需工作及验证，记录允许保留的遗留，并将未解决的缺口回流到最早受影响的阶段。

#### 5.2 完成或取消任务

只有交付审查与现场收尾阶段结果获接受且必需资源安全时才使用 `complete`。只有用户明确撤回并完成交付审查与现场收尾阶段中的取消审查后才使用 `cancel --reason`。正式会话交接仍是独立操作。

完成或取消只退出当前任务投影，不删除任务产物、交接包或证据。需要清理退役运行资产时，使用 `python3 ./.trellis/scripts/task.py runtime [<task>]` 先预览，再以当前摘要 `--confirm <digest>` 精确执行。该入口仅处理已知空业务 session、旧更新提示及完成协议切换且无使用者或等待者的旧锁；固定 `task-layout.lock`、有效 ownership/continuity、未知字段与恢复材料始终保留。无法核验旧 writer 或文件描述符时保留对应旧锁，不以空文件、时间或任务终态推定可删。

Teamwork 的报告、工作日志、事件及诊断先审查用途与引用，再使用其原生 `cleanup-artifacts`、`rm` 或 `prune`；任务完成不是删除证据的授权。正式交接包及其生命周期材料由 handoff owner 保留、压缩和恢复，不能用 Task runtime 或全目录删除代替。终态任务可通过 `delegate-inspect` 读取历史记录；历史 manifest 中缺失的引用只作诊断，不自动修改已接受产物或恢复旧授权。

## 跨组件职责

| 组件 | 在任务路线中的职责 |
| --- | --- |
| Trellis CLI 与 task record | 唯一写入任务生命周期、阶段路线、阶段接受和实施授权的组件。 |
| 阶段 Skills 与 workflow | 指引各阶段工作；不写入任务状态，也不替代用户决定。 |
| `pennix-workflow-routing` | 为跨组件工作选择组件 owner、允许的传输方式和适用的原生入口。 |
| `pennix-decision-grill` | 需要用户决定时同步提问；由 Trellis 记录结果。 |
| Trellis Teamwork | 提供可选协作和只读证据；不选择阶段、不接受工作，也不写入产品代码。 |
| Pennix Lifecycle | 路线需要时核验组件和 Paseo 的已安装版本及就绪状态。 |
| Paseo | 管理已授权的 workspace、Agent、输入队列与 directory／worktree 运行事实；不管理任务阶段或接受。 |
| 组件 owner 仓库 | 管理组件源码、测试、文档、原生工作流资产及组件验收。 |
| Hooks | 注入当前上下文或运行辅助检查；不构成权限边界。 |

根据实际工作选择工具和 Skill。组件已安装或列在阶段表中，不代表必须调用。可选组件缺失时，不阻塞不依赖该组件的路线。

主 Agent 负责向用户提交必要取舍，核对并接受阶段成果；「Trellis 队员」返回只读证据，「Paseo 协作者」直接完成获准的工作包并提交候选或阻断事实。目标仓库有自己的 Trellis 资产不改变协作者角色。Hooks 按原生身份和有效协作上下文分流；环境变量只定位资料，不授予权限，上下文失效时不转用目标项目的主 Agent 流程。主 Agent 的回合退出登记不要求协作者执行，也不替代工作包的接受与运行资源关闭。

## 定制本工作流

本文件中的 `[workflow-state:...]` 区块是每轮任务提示的源文本。阶段 ID 必须与 `packages/core/src/task/phase.ts` 一致；修改阶段索引或标题时同步更新宿主解析器。`get_context.py --mode phase` 返回阶段索引；`--step <phase.step>` 返回对应章节。

打包 Skill 位于 `packages/cli/src/templates/common/bundled-skills/`。每个阶段 Skill 都有自己的 `workflow.md` 流程和图示；宿主 configurator 从该目录发现打包 Skill。

`.trellis/.version` 表示项目记录的发行版本，不证明生成 Skill 与该版本的正文完全一致。生成来源应分别核对打包 Skill 源文件、宿主占位符替换后的内容和生成文件；版本号、来源提交及实际字节证据分别记录。

修改模板后，更新相关测试，并验证默认工作流与阶段提示注入。不要增加任务归档命令，也不要把正式会话交接纳入任务生命周期。
