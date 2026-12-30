# 交付审查与现场收尾阶段流程

绑定当前 `task_route_revision`、输入和结果 revision，按解决方案设计与收敛阶段确认的优先级和依赖检查任务实施与测试验证阶段的工作包、适用的集成与验证、合同差异和未结发现；只有路线实际涉及必需子任务或受托资源时，才核对相应事实。分析型路线只核对实际分析产物，不制造实施工作包。验证按通过、失败、未运行或受限记录；合同允许且风险可接受时说明未运行原因、影响和替代证据，否则暂停或回到任务实施与测试验证阶段。

按已批准的步骤编号核对 `execution.md` 中的完成证据、原生写入确认和未完成项处置。复选框不能单独证明交付或授权；没有额外人工接受要求时，不为勾选结果新增批准轮次。

合同声明终点证据时，逐项回读实际结果，将稳定证据文件与交付产物一并用 `phase artifact --artifact-ref` 绑定，再预检和接受 `delivery_ready`。只有本地通过、现场未验，或必需终点仍被保留，都不算结案；明确排除的动作不阻塞较早的约定终点。补同一终点的证据只重审交付，不重授实施。

真实答复或阻塞解除后先写回证据；本阶段处于 `waiting_user` 或 `blocked` 时先原生 `phase resume`，再重读 revision、交付候选及接受条件，不能在等待态直接 accept／complete。只暂停依赖缺失证据或输入的动作；独立且已授权的核验继续。宿主要求普通文本取得必要接受时直接提出明确问题，不以收尾进度声明替代提问；答案返回不等于完成交付审查。

先补可取得的交付证据，不为补证回流。已声明的同一组依赖仅证据过期时，在当前阶段重验并用 `phase admission` 更新回执；没有新证据不能放行。合同内的实施或验证缺陷需要返工时，用 `execution_rework` 回到执行并保持有效授权。真实的合同、已定比较依据或核心目标变化按公共影响分类退到相应阶段。必要决定就绪时直接询问，只暂停依赖动作，答复后只重查其影响。合同内未完成工作不能改记为遗留后关闭；合同外、已明确延期或撤回的事项才记录责任方、恢复条件与后续任务。

合同、用户明确要求或重大且不能代替用户承担的风险需要用户接受时，先直接询问，收到适用于当前交付的接受后再调用 `phase accept`。没有该要求不另加人工门。用户要求修改或拒绝时，使候选失效并按影响回流。`delivery_ready` 或 `no_go` 的阶段接受不等于 `complete`；先做仍可执行的归档前置，只在外部依赖确实阻断所有剩余操作时记录阻断。回执不明先读同一任务和原生布局，不盲目重放。

若用户明确撤回，走原生取消路线并记录原因。路线仍以目标探索与需求核对阶段为首，当前阶段转至交付审查与现场收尾阶段；保留已有接受，不补造尚未发生的需求接受。不能把路线缩为只有交付阶段，准确参数以原生 `task.py phase` 帮助为准。关联子任务逐项确定继续、独立或取消；继续保留关系，独立记录依据后解除，取消用子任务自己的流程。只核对实际涉及的外部执行资源；可能继续写入、泄露、造成数据风险或状态未知时保留现场，阻止 `complete` 或 `cancel`。

资源与子任务处置可核实时，先绑定本阶段收尾产物，再用 `phase accept` 提交 `cancelled` 结果、同名 `--closeout-disposition` 及任务相对的 `--evidence-ref`。取消结果已接受后才执行 `task.py cancel <task> --reason <原因> --evidence-ref <证据>`；接受阶段结果不会自动归档任务。

```mermaid
flowchart TD
  candidate["绑定当前 revision 的分析产物或实施交付候选"] --> review["按当前合同核验工作包、适用的集成与验证、差异及相关子任务和资源"]
  review --> gaps{"存在合同内缺口或失效事实？"}
  gaps -->|"实施、集成或必需验证"| task_implementation["回到任务实施与测试验证阶段"]
  gaps -->|"方案或合同"| solution_design_and_convergence["回到解决方案设计与收敛阶段"]
  gaps -->|"候选、标准或条件"| decision_space_construction_and_merging["回到决策空间构造与归并阶段"]
  gaps -->|"核心目标、交付对象或目标层验收"| goal_exploration_and_requirements["回到目标探索与需求核对阶段"]
  gaps -->|"必要证据缺失"| wait["补可查证据；只暂停依赖缺项的动作"]
  gaps -->|"必要用户决定缺失"| decision_grill["同步问必要决定；继续不依赖答复的核验"]
  decision_grill -->|"取得真实答复"| candidate
  wait -->|"取得新证据或相关状态已改变"| candidate
  gaps -->|"无"| residual{"是否有可保留的合同外或已延期遗留？"}
  residual -->|"是"| record["记录责任方、触发条件、影响和后续引用"]
  residual -->|"否"| user_gate{"交付需要用户接受？"}
  record --> user_gate
  user_gate -->|"否"| accept["Trellis CLI 接受 delivery_ready 或 no_go"]
  user_gate -->|"是"| ask_accept["pennix-decision-grill 同步请求用户接受"]
  ask_accept --> answer{"用户答复是否明确？"}
  answer -->|"接受"| accept
  accept --> ready["继续归档前置；按原生生命周期 complete"]
  answer -->|"未答复或答复不清"| user_wait["不当作接受；继续独立核验"]
  user_wait -->|"取得真实答复、新事实或相关状态变化"| candidate
  answer -->|"要求修订或拒绝"| invalidate["使当前交付候选失效并判断最早受影响阶段"]
  invalidate -->|"实施、集成或验证"| task_implementation
  invalidate -->|"候选、标准或条件"| decision_space_construction_and_merging
  invalidate -->|"方案或合同"| solution_design_and_convergence
  invalidate -->|"目标、范围或接受目标"| goal_exploration_and_requirements
  withdraw["用户明确撤回"] --> cancel_route["Trellis CLI 保留需求首阶段，将当前阶段转至交付审查与现场收尾，并记录撤回原因"]
  cancel_route --> child_disposition{"关联子任务如何处置？"}
  child_disposition -->|"继续"| child_continue["保留父子关系"]
  child_disposition -->|"转为独立任务"| child_independent["记录子任务标识与依据后解除父子关系"]
  child_disposition -->|"取消"| child_cancel["另行执行子任务自身的取消流程"]
  child_disposition -->|"无关联子任务"| cancelReview
  child_continue --> cancelReview
  child_independent --> cancelReview
  child_cancel --> cancelReview
  cancelReview["核验当前路线涉及的子任务和资源处置"]
  cancelReview --> safe{"是否仍有资源可能写入、泄露或造成数据风险？"}
  safe -->|"是或状态未知"| preserve["保留现场并阻止取消"]
  preserve -->|"取得退出证据或资源状态变化"| cancelReview
  safe -->|"否"| cancelled_accept["绑定并接受 cancelled 结果及证据"]
  cancelled_accept --> cancel["task.py cancel --reason --evidence-ref"]
```

### 与会话交接的边界

正式会话交接包仅在用户明确要求时按其独立 Skill 处理。它不改变阶段、路线或任务状态，也不是 `delivery_ready`、`complete` 或 `cancel` 的前置条件。

完成或取消不会删除任务证据。退役的空业务 session、旧提示缓存和旧锁先用 `task.py runtime [<task>]` 预览，核验当前用途、writer 协议和指纹后按精确摘要确认；固定锁、有效控制记录、未知字段和恢复材料保留。Teamwork 证据按其原生命令审查引用与用途；交接包及其生命周期材料按 handoff owner 的独立合同处理。历史引用缺失、空锁或零运行成员都不能单独证明资产可删。
