# 主控操作合同

在父任务已授权的实施阶段委派完整工作包。使用项目原生 `task.py delegate-* --help` 核对参数；不手改 record、映射、输入或许可。Paseo 拥有原生 Agent、workspace、队列和 turn；Trellis 拥有批准包、目标、Git 校验和成果接受。一个 controller task 是控制权威，节点不创建第二套阶段状态。

父任务、子任务及其 PRD／设置／接受记录都位于控制主项目的 `.trellis/tasks/`，由该控制根的 Task CLI 管理；target_repo 只绑定源码位置。组件 owner 负责目标源码和测试，不因此另建组件本地任务。目标可以没有 Trellis，不以初始化 submodule 或写入目标项目治理资产作为委派前置。

目标项目已有 Trellis 时仍按节点职责执行，不重跑目标主控阶段或登记其回合退出。主控的 Hook 退出保护与节点候选报告分别治理不同对象；有效委派上下文负责分流，失效时保全并报告，不回退成普通主控。节点不向用户逐步汇报；准备、队列、结果及真实权限阻断仍通过原生回执和指定候选交回，主控负责对外沟通。

## 先批准工作包，再绑定目标

读取 adapter 的 capability，固定实际支持的 Codex model、effort 和 `full-access` mode。sandbox、approval、reviewer、context 保留 `native_default`。固定角色为 `.trellis/agents/delegated-worktree-primary-agent.md`，节点方法为 `.trellis/agents/worktree-delegation-node.md`。可选 adapter 需要 Node >=22.16.0 和原生 SQLite 能力，基础 Trellis 不因此增加依赖。已安装 Lifecycle 时，写入准入使用 `pennix config paseo --json` 的唯一配置 home；不匹配或配置不可读时走 owner 原生修复，不绕过政策。

子任务维护 PRD、settings 和 requirements，通过原生 `task.py set-branch` 设置执行分支。settings version 1 包含 provider=codex、model、effort、mode=full-access，可指定同机 daemon_home。requirements version 1 包含非空 allowed_paths；可包含 forbidden_paths、required_rules、required_skills、required_tools、checks、resources 字符串数组，以及 setup_ref 和 teamwork_permission（none/read_only）。准确说明规则来源、工具探测、测试服务与已批准准备动作；没有 setup 不表示可以初始化、安装或索引。

在父合同的 artifact 中同时绑定 `delegation-packages.json`，再由原生阶段接受和授权。有据省略设计时，可将附件纳入已接受的需求 artifact；仍须取得原生实施授权。它是合同附件，不是第二套审批：

```json
{
  "version": 1,
  "packages": [{
    "id": "component-fix",
    "child_task_id": "子任务 task.json 的准确 id",
    "target_mode": "directory",
    "target_repo": "/absolute/component-checkout",
    "execution_branch": "main",
    "integration_branch": "main",
    "contract_sha256": "子任务 prd.md 准确正文的 SHA-256",
    "requirements_sha256": "子任务 requirements.json 准确正文的 SHA-256",
    "dependencies": [],
    "exclusive_resources": ["明确需要互斥的资源键"]
  }]
}
```

dependencies 引用同附件中的稳定包 ID，形成无环依赖；只有确切 owner 接受的交付才能满足依赖。可选正整数 max_active 限制本父任务的活动 Agent 数量；不声明则不擅设数值。exclusive_resources 只表达显式互斥，不改释 requirements.resources，也不创建常驻调度器。

```bash
python3 .trellis/scripts/task.py delegate-bind <child> \
  --target-mode directory --target-repo /absolute/component-checkout \
  --integration-branch main --settings-ref settings.json \
  --requirements-ref requirements.json --package-ref delegation-packages.json
```

省略 target-mode 时仍是 worktree；执行分支须尚不存在且不同于 integration。directory 复用准确现有 checkout，执行分支必须已经检出，可以等于 integration；不得额外创建源码树、切分支、reset 或 stash。第一次写入要求准确批准 HEAD 和干净源码，只排除已映射的合格候选报告。同一实际 git-dir 的实施 claim 跨控制根互斥，idle 或进程死亡都不自动释放。

binding format 3 固定包、父合同、子 PRD、设置、能力、角色、节点方法、setup、Git 身份与基线。资产或批准漂移后先停止新写入，不静默刷新 base。启动前核对项目原生 workspace setup/teardown，native autoArchiveAfterMerge 必须为 false，CLI 不代改配置。

## 建立身份、准备和持续实施

`delegate-start <child>` 先保存创建意图和预分配 Agent UUID，以不带 prompt 的公开接口创建身份；完整映射和稳定 locator 保存后才发送准备输入。恢复已映射但未发准备消息的 Agent 时仍用同一身份，不创建第二个实施者。

`delegate-wait <child> --timeout-ms 3600000` 使用原生等待；有独立工作时先推进。ready 与公开 timeline 的消费证据一致、必需能力无缺项时，wait 可自动发送已授权实施输入，无需用户接力。`delegate-start` 可继续同一准备现场；`delegate-execute` 是显式首轮入口，不能重复发送首轮。timeout、queued、idle 和旧 HEAD 都不表示本轮完成。

`delegate-followup <child> --instructions-ref <子任务内文件>` 在同一未变包内续接。同 Agent 正在运行时使用原生 queue，不默认 steer/interrupt；每次输入持久保存准确 prompt、messageId、冻结 context 和候选路径。input ID 就是原生 messageId。节点结果 version 2 按输入／实际批次保留，主控从完整公开 timeline 关联多输入到一个 turn；外部输入污染、缺页、epoch 不可恢复、未知发送和旧结果都阻止接受。no-op 仍需本轮证据。

尚无 execute、许可仍为 preparation 时，同一 followup 命令用于补充准备信息，保存新的 prepare 输入，不重发首轮，也不授业务源码写权。wait／inspect 会展示当前准备 blocked；主控可补已批准的只读资料引用，节点不能改用主控 Task CLI。最新准备输入仍排队、未消费或 missing 非空时，旧 ready 不触发 execute；准备续接仍核准确 base、干净源码、身份与父授权，未知或污染输入须先保全和核验。进入实施后，followup 保持原业务续接语义。

超范围的新需求走独立批准任务或包。父合同整体冻结；修改父合同会撤销其旧绑定，不新增可变的包级权限。

正常包关闭后，同一控制根可在新绑定显式使用 `--reuse-task <旧子任务>` 复用语境。旧包须正常 owner 接受、原生运行关闭、输入全部已消费、队列与后台工作为空，并具有准确稳定 locator；checkout、运行设置、角色和节点方法必须匹配。新包仍重新准备，历史输入不覆盖。旧格式、配置不符或 quarantined Agent 不复用，也不私改 launchEnv。

同一子任务经原生 reopen 并重新取得有效合同／授权后，也可显式复用自己上一正常包。bind 将其准确旧 attempt 固定到已有 retired 记录，再写新 current；start 读取该冻结来源，不能把已覆盖的 current 当旧包。失败或未接受的当前包不能借此选择任意历史 Agent；先按原生入口保全，不手改 record 或 locator。

## 未知结果和安全停止

`delegate-inspect` / `delegate-observe` 查准确现场。未知创建、发送或实例变化时，用 `delegate-reconcile --recover --workspace-id <完整 ID> --agent-id <预分配完整 UUID>` 预览；核对准确 labels、workspace、cwd 与 Git 后，显式 `--execute --reason ... --approval-ref ...` 保存重识证据。新格式未知发送只由准确队列／timeline 事实收敛，不接受自由文本声称已投递，不重放请求。旧格式的 delivery-evidence-ref 只服务原版本收尾，不补造新消息身份。

新格式创建请求结果不明时，暂时查不到预分配 UUID 不代表请求已被拒绝。保留原意图和工作树占用，等原生现场能核对同一 Agent 后再恢复。没有映射 Agent 的 worktree 也须确认原生 setup 完成，才能按原生缺席和外部写入者证据保全或接手；`directory` 不增加 setup 前置。

安全观察、映射恢复、停止和保全可在父授权撤销或 ownership/quiesce 后由准确原 owner／接手 owner 执行；它们不恢复实施许可。新实例必须重识同一 home 中的旧资源，不自动更新写入身份。历史其他 home 只能安全收尾。

原主控失联且未关闭的委派阻止所有权恢复完成时，按`trellis-continue`的显式
`transfer recover`入口核当前包、摘要及代次。原生入口先固定准确恢复目标，只给它
原绑定对象的安全控制；普通Task写入、派发及接受仍禁用。保全或关闭后回读新摘要与
代次，继续同一recover，不改record、不强释claim、不用claim／consume跳过关闭门禁。

`delegate-reconcile` 会显示 `delegate-interrupt <child> --expected-agent <id> --expected-attempt <id> --expected-binding <revision>`。确需停止派发时，获授权后按原样执行，绑定变化时先重新核对。命令只撤回本包仍在排队的消息，不自动停止 Agent 上的后台项：现有原生清单不能证明每项属于本包。后台项须沿 Paseo 原生入口逐项核对实际归属、item 和 token 后另行处理；未核清时保留占用。`already_dispatching` 按已派发核对，`not_found` 不证明撤回；结果未知时保留意图，不重发。存在未消费或结果未知的输入时，隔离旧 Agent，不再复用。

Paseo 的取消和关闭只按 Agent ID 定位，可能误停随后开始的新轮。Trellis 不自动执行这两项操作。若尚未关闭，命令会提示保留检出目录占用。等当前轮结束，由用户在 Paseo 确认关闭运行态，保留未归档历史，再核对队列和后台工作并执行核销。

创建仍在途时 interrupt 只登记取消要求，迟到映射不得触发准备或业务消息；随后按保存的准确资源恢复和关闭。确证从未创建 Agent 的 bound 记录可 retained，无需为取消创建 Agent；这只省去不存在的 Agent 创建与关闭步骤，既有工作树、初始化和外部写者仍按真实状态核对，创建未知不适用该例外。

## 接受源码与核销

审查每个 Agent 提交、净差、准确 HEAD、dirty、检查和剩余事项。中途越界再还原仍拒绝；已批准依赖按准确提交及 owner 接受识别，不按作者猜测，不宽泛跳过 merge。directory 的源码已在批准分支，不假造 merge；worktree 先通过 owner 原生 merge/FF 集成，验证准确提交 ancestry，不默认 cherry-pick。根 gitlink 独立接受。

对新格式正常结果，在子任务写入准确接受文件，通过 acceptance-ref 引用：

```json
{"version":1,"attempt_id":"当前 attempt","binding_revision":"当前绑定","head_commit":"当前交付 HEAD","result_revision":"预览中的准确值","input_candidates_revision":"预览中的准确值","integration":{"head_commit":"实际集成 tip","tree":"实际集成 tree","different_source_paths":[]}}
```

预览的 evidence.acceptance_candidate 已给出这些准确字段；审查当前源码与候选后再保存为接受文件，不自行重算或把预览当作接受。

预览为`review_required`时，集成树不同于已经测试的源码树。先核全部`different_source_paths`的合并取舍，并在该集成树运行实际检查，再在接受文件补`integration_review: {"resolutions": {"准确路径": "本路径的取舍及依据"}, "checks": [{"name": "实际检查名称", "status": "passed"}]}`；无路径差异时`resolutions`为空，不能省略该树检查。CLI不执行这些命令，不把祖先关系当成果仍在；观察期间tip／tree变化须重新审阅。不同集成树的owner接手同样在owner result中补准确`integration`及review。原接受之后的下游准入另核源码路径保留；消费者从已冻结的准确上游基线作自己批准范围内的修改，不等于上游原交付失效或已重新发布。

`delegate-reconcile --disposition integrated` 先预览，再用 `--execute --reason ... --approval-ref ... --writer-evidence-ref <当前外部 writer 证据> --acceptance-ref <准确接受文件>` 核销。所有应完成的输入均须确证已消费并有对应候选。普通核销只观察已关闭的 Agent，确认无活动回合、排队输入和后台写入；工作树工作区还须确认初始化已结束，普通目录无需此检查。确需主动停止时，先确认目标和可能中止的工作，再运行获准的 `delegate-interrupt`。停止不代表成果已接受。

writer证据须为已核准确对象和当前现场的非空正文；CLI固定引用与原字节摘要，并在原生观察后和pending恢复重核。外部写者是否真正停止仍由主控独立判断，不以空文件或路径相同代替。`approval-ref`只记本次处置／恢复的审计出处，不能代替父Task原生实施授权。预览检查完整已知记录预算，执行还须容纳实际处置字段；超限保全候选和claim，使用精简的主控材料或准确retained续办，不改写节点历史。owner接手保留原retained事实，新接受字段记录接手当前HEAD／status；同请求回放不代表重新验收。

已恢复的历史输入可以保留其真实 blocked，不能为了核销补写 ready 或 result。每个历史批次仍核准确身份和消费，最新准备必须 ready／missing=[]，当前业务输入必须交合格 result／remaining=[]；未恢复的当前阻断不能作为接受结果。

dirty 或半成品使用 `--disposition retained` 保全实际 HEAD/status，不要求合格 result；retained 不是成果接受。owner 后续接手完成源码时，可在有效授权内以 owner-result-ref 登记 version 1、kind=owner_result 的独立结果，包含准确 attempt、binding、base、head、changed_paths、source_commits、checks 和空 remaining，再显式请求 integrated；它不冒充旧 Agent 的消费／自检证据。

记录位于 ignored `.trellis/.runtime/delegation/<child>/`，冻结输入和稳定 Agent locator 也在 runtime；PRD、设计和 owner 接受证据仍在原生任务中。旧 binding/candidate 与 meta 记录保留原合同读取、核验和安全收尾，不用于新创建或猜造投递证明。完成、取消、转移、解绑、移动及重命名前收口资源；未知状态保留现场。「交付审查与现场收尾阶段」需要实施返工时，主控先返回授权仍有效的「任务实施与测试验证阶段」。
