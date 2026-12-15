# Workflow Terminology

Use the same name for the same concept in the workflow, prompts, user-facing messages and documentation. On a bilingual first mention use `「中文」("English")` for named phases, roles and mechanisms. In Chinese or English prose use the corresponding quoted name for those proper names. Omit quotation marks only where the syntax requires the exact literal. Preserve CLI names, Skill IDs, configuration keys, protocol fields and historical evidence.

| Concept | Chinese | English | Distinction or native identifier |
| --- | --- | --- | --- |
| Requirements phase | 「目标探索与需求核对阶段」 | "Goal Exploration and Requirements Confirmation Phase" | `goal_exploration_and_requirements` |
| Decision phase | 「决策空间构造与归并阶段」 | "Decision Space Construction and Consolidation Phase" | `decision_space_construction_and_merging` |
| Design phase | 「解决方案设计与收敛阶段」 | "Solution Design and Convergence Phase" | `solution_design_and_convergence` |
| Implementation phase | 「任务实施与测试验证阶段」 | "Task Implementation and Test Verification Phase" | `task_implementation` |
| Delivery phase | 「交付审查与现场收尾阶段」 | "Delivery Review and On-Site Closeout Phase" | `delivery_review_and_closeout`; refer to the phase by name, not its position on a particular route. |
| Read-only collaboration | 「Trellis 团队协作」／「Trellis 团队成员」 | "Trellis Teamwork" / "Trellis teammate" or "Trellis teammates" | `trellis teamwork`; the batch coordinator (批次协调器) supervises execution. |
| Independent implementation | 「Paseo 协作」／「Paseo 协作者」 | "Paseo Collaboration" / "Paseo Collaborator" or "Paseo Collaborators" | `trellis-worktree-delegation`, `task.py delegate-*`; distinct from Paseo subagents and orchestration. |
| User-facing responsibility | 主 Agent | main agent | Handles user decisions, phase transitions and acceptance. |
| Unit of work | 工作包／任务分配／尝试 | work package / assignment / attempt | The work package sets the scope; an assignment names the member's work; an attempt is one execution. |
| Task selection and status | 当前任务／未结任务／实施中任务 | current task / open tasks / tasks in progress | Session selection, nonterminal lifecycle subset and `in_progress`, respectively. |
| Phase order and guidance | 阶段路线／工作流选择 | phase route / workflow selector | `phase route` configures the ordered phases; the workflow selector chooses the guidance document. |
| Workflow gates | 需求确认／方案接受／实施授权／交付接受／原生操作确认 | requirements confirmation / design acceptance / implementation authorization / delivery acceptance / native action confirmation | Confirming requirements or accepting a candidate does not authorize implementation or a privileged operation. |
| Phase evidence | 阶段产物／候选／阶段结果 | phase artifact / candidate / phase result | `artifact_revision` binds the candidate; `result_ref` identifies the accepted result. |
| Continuity | 续接／恢复阶段／阶段回流／重开任务／回退 | resume work / resume phase / phase return / reopen task / rollback | `phase resume`, `phase return` and `reopen` are separate actions. Rollback returns to a verified earlier deployment or artifact. |
| Handoff | 接纳交接／认领任务归属／确认任务归属 | admit handoff / claim task ownership / confirm task ownership | `admit`, `claim`, `consume` record different steps; do not infer ownership from the existence of a package. |
| Evidence types | 回执／回执记录／生命周期记录 | receipt / receipt record / lifecycle record | A report, a log and review evidence keep their own names. |
| Message delivery | 派发／发送／已入队／已消费 | dispatch / send / queued / consumed | The observed queue is not proof that a turn used the input. |
| Terminal actions | 完成任务／取消任务／关闭 Agent／核销尝试／结算批次／归档 | complete task / cancel task / close agent / retire attempt / settle batch / archive | Each action names its own object; closing or archiving an Agent is not business acceptance. |
| Operating roles | 组件维护方／任务所有者／应用宿主／代理提供方／模型提供方 | component maintainer / task owner / host / agent provider / model provider | `serverId` locates a host. A workspace and a Git checkout are not interchangeable. |
| Distribution | 生成项目资产／更新项目资产／发布版本／安装／运行生效 | generate project assets / update project assets / publish release / install / active version | Use `trellis update` for project assets. Synchronization names a cross-host operation. |
| Visible status | 排队／等待接收／报告待审 | queued / pending delivery / report awaiting review | Loading, partial coverage, confirmed zero and unavailability describe observations rather than execution. |
