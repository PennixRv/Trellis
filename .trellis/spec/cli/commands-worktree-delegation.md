# Delegated Checkout Execution

`common/worktree_delegation.py` owns controller operations exposed by `task.py
delegate-*`. Its `_contract` module owns approval, target claims and Git checks;
`_messages` owns frozen inputs, consumption, candidates and native closure;
`_transport` owns the bounded adapter wire and native inspection pagination.
They share one protocol and control record, not separate directory/worktree
state machines. Keep all templates registered in `trellis/index.ts` and their
`.trellis/scripts/` copies byte-identical. The optional `packages/paseo-adapter`
owns public SDK transport, not task authority. Runtime fixtures are not
live-provider evidence.

The node actor is independent of whether its target owns Trellis assets.
Workflow injection, controller turn guarding and shell identity tickets must
reuse `node_context` validation, including stable locator resolution and current
parent authority. Do not infer authority from environment presence or reinterpret
invalid delegated context as a target-project controller. Nodes return package
candidates, never controller turn-exit records. See the native turn contract in
`commands-task-continuity.md` and the delegated-hooks integration regression.

只读胶囊按统一record解析器读取runtime和旧Task metadata；旧未闭合记录不能被过滤成完整零。新候选的待审投影核当前只读父授权、准确HEAD、实时输入字节、原冻结依赖及每个实际输入候选；过期仍保留摘要，但显示待处理，不代替接受。未决原生intent优先标为待核对，不能被已生成的旧候选覆盖。执行许可和已消费输入只提供主控依据，插件仍须核原生同一受控turn实际运行；idle、error、异轮和不可读不当作执行中，投影不回写业务状态。

活动v2默认保留至多128条混合`rows`，兼容原消费者；新增`activeCoverage`／`currentMore`与`historyCoverage`／`historyMore`分别说明当前及历史窗口，历史溢出不降低已核当前活动。`task delegation --activity --history-page <n>`经原生`delegate-capsule --view-version 2 --history-page <n>`只返回该页历史，页号1–10000、每页128条，并回传实际`historyPage`。分页按准确子任务／工作包／绑定／尝试身份稳定排序，各页独立重核、不累计拼接跨轮询结果；历史源文件单次扫描预算8 MiB，超预算或损坏只令历史覆盖partial，不认证完整零或全历史总数。当前和历史都排除已知异主机来源；`packageId`只取原绑定真实`package_id`，旧记录缺项不补造。兼容归档参数始终拒绝，指向Paseo原生菜单，不发送归档。

## Approval, target and input contracts

New bindings use format 3. The parent must have a current accepted implementation
contract and an accepted JSON package attachment. Each package identifies the
exact child task, target mode/path, branches, child PRD and requirements revisions,
and dependencies. Optional capacity and exclusive-resource keys apply only as
declared; do not reinterpret existing free-form resource requirements.
When design is omitted, the attachment may instead be part of the accepted
requirements artifact; ordinary native implementation authorization is still
required.

新format3绑定准确父子Task目录名与现有accepted／skip／authorization整体依据的修订；普通实施补证不改变该依据。只从实际accepted设计读取附件；设计缺省或skipped才回退accepted需求，skipped残留artifact不授予许可。同父内子ID必须唯一；同子包先后依赖在清单入口拒绝，改用独立批准的子任务，不隐式覆盖当前记录。

旧format3缺完整授权依据或消息字节身份时，不自动补认新业务许可；原生观察、中断和保全入口继续可用，准确关闭后才能按当前批准重绑。format2的原有安全收尾不附加format3新输入条件。

`directory` reuses an existing exact checkout and branch, including submodules;
`worktree` remains the default. Never switch branches, stash/reset source, or
initialize a target merely because it lacks Trellis. Freeze actual Git identity
and starting HEAD. A claim in the checkout's actual git-dir excludes other
controllers without serializing every worktree sharing a common-dir.

Git路径从原始字节严格解码，不转换CR／LF或修剪路径空白；不能表示的名字明确拒绝。净差及逐提交检查固定检查改名两端，不依赖用户的rename配置。父仓按实际gitlink核涉及组件的HEAD、索引及工作区，包括嵌套子模块；显式覆盖ignore-submodules设置。不能验证的涉及组件保全；明确不相交的组件不被一概串行化。实际父子checkout写集相交或相关cwd无法核验时不启动新写者，独立兄弟组件和不同分支worktree保留原合同。

工作区创建前固定原生workspace UUID，通过既有SDK的caller-selected ID提交；创建回执及未知结果恢复必须匹配该准确ID，不能凭同仓、同分支、同HEAD认领邻居。新worktree须有独立于来源的checkout与git-dir；directory仍复用准确批准目录。旧未知创建没有原始ID时只能保全，不能补造本次创建证明。工作区返回及创建恢复另核准确起始HEAD和源码干净，未知不等于未提交。

Create the native UUID without an initial prompt, save identity and a stable
Agent locator, then send the preparation input. One input ID is the native
messageId. Store the exact prompt and immutable input context before sending.
Candidate version 2 uses per-input paths and an exact consumed input batch.
One native turn has one outcome across all of its input directories. Historical
inputs without a candidate policy retain their original identical-copy rule; conflicting kinds or contents block the attempt
even if a later turn is ready. A blocked report on a separate turn is history.
Public timeline rows may map multiple messages to one turn. Queued/idle,
same HEAD, a free-text delivery assertion, and an empty queue do not prove
consumption. Preserve unresolved operations; never probe by resending them.

新分配输入在冻结context中明确`candidate_policy: "batch_last"`；同一消费批次只允许一个候选文件，位置为已核原生顺序的最后输入，不能用派发列表或ID字典序猜。多输入批次须有准确seq与同一行内的位置；首项独写、重复同值或不明顺序均拒绝。旧历史不重写或追加策略。

分配工作区前核原生`creationLifecycle`及adapter完整输入来源能力；首次prepare不再跳过实际配置、非归档及初始化完成校验。缺本地必需工具时不先发布UUID locator；已证实未提交的Agent只回收准确locator，回收失败保留绑定证明供原入口续办，未知创建不得清ID或重发。

创建前另固定准确SDK`creation_key`；原生公开`onEvent`的本次failed终态只有在kind、key、资源ID、阶段及`outcomeUnknown=false`均匹配时，才能证明已提交但未创建。它与未提交分开记录：无Agent可保留原工作区后显式重试，无工作区只允许准确retained，不接受为集成成果。部分对象、未知或不匹配终态均保全原意图，不能调用create充当只读核对；不改旧无key请求的回执合同。

Before the first execute, `delegate-followup --instructions-ref` may add a new
preparation input without raising preparation permission. Current preparation
blocked reports are visible through wait/inspect. Reuse the same frozen inputs,
native queue and batch evidence; do not replay prepare or add a second protocol.
All preparation inputs must have uncontaminated consumption evidence and the
newest must be ready before execute, so an
older ready cannot bypass queued or missing prerequisites. Clarifications still
require the exact starting HEAD, clean source, current authority and matching
runtime; unknown or contaminated delivery remains a failure. Recheck after RPC
so a concurrent execute cannot be followed by a backward preparation input.
Business followups retain their existing contract.

静止业务followup要求前一准确消费批次的result／blocked、同一HEAD、源码干净及完整逐提交范围，不能用base祖先关系或旧ready替代；冻结该前序候选摘要与HEAD。运行中及已有队列仍沿原生队列接收，记录前序输入ID，不把排队回执当成消费证明。

节点用原生active turn与完整timeline／queue识别实际批次及末项路径，独立投影当前许可；后分配但尚未消费的输入不成为当前任务。`UserPromptSubmit`在新输入消费边界复核准确base或前一消费批次的result／blocked、HEAD、干净源码和逐提交范围；合入本轮的输入不要求彼此先有报告。普通节点查询仍核身份／消费但不重做本轮开始前的干净检查，保留当前合法编辑；无活动turn不给业务许可。节点仅在内存副本观察，不持久化主控记录，未证实消费不伪造准入。

新输入在原runtime内记录实际prompt和input context字节摘要。节点用明确control_root重核父子关系、完整accepted包、三项当前准入及原输入；不取得主控所有权，也不能把无效节点回退为普通主控。业务execute／followup前按节点方法中的准确observations结构检查Git、设置和每个required规则／Skill／工具来源；缺项仍停准备，自报探测不等于独立宿主证明。pending_retirement只允许观察和收尾，wait不得自动execute。

## Authority and closure

Recheck current admission at resumed preparation and each new input. Safety
observation, exact mapping recovery, interruption, queue withdrawal, background
stop and preservation use scoped ownership checks, not renewed implementation
authority. Daemon reidentification preserves old/new identity evidence; it must
not silently change the instance for new writes. Recheck auto-archive policy
and native labels before business input and acceptance.

锁外RPC返回时重核原Task主控所有权、当前有效许可、准确意图／消息及输入／撤回／实例事实。迟到回执只补原操作证据，不清新意图、恢复已撤输入或替换新owner；其他子任务的安全操作仍可并行。重复同一迟到事实不反复追加。

adapter在所有响应前回读原ready实例的PID／开始时间、启动标识、serverId、地址及属主；不只覆盖writer-queue。连接不自动重连，换实例的在途操作保持未知，不用capability或inspect的旧身份拼接成功事实。

原生Agent消息、通知、变更通知及schedule按公开来源标记与ID识别，不因其呈现为tool_call而漏掉，也不把普通工具误认外来输入。业务续发拒绝未知投递、外来轮、外部队列和held项，正常同包忙队列保持可用。首次消费固定原turn；换epoch但同关联可重识，换turn或已消费ID重新排队保存冲突，不把旧候选自动归给新轮。缺turn的行保留未决，不作消费／明确拒绝证明；独立完整队列仍可供准确撤回自有项。

`delivery_observation`明确时间线epoch／端点、所覆盖输入、另一次完整队列读取及仍未重识的输入ID，`atomic_snapshot: false`；同一daemon身份不等于一次原子快照。发送返回但投递未明时保持unknown，不能用旧观察或空队列放行新输入；准确queued和consumed仍按各自证据允许同范围排队。已映射且尚未提交Agent的workspace-only可在同home重启后仅重识：核原workspace ID、Git／claim、干净基线和完整Agent缺席；不创建Agent、不派发输入，不把未知Agent创建降格为缺席。

业务发送和接受核原生workspaceDirectory、Agent cwd及实际执行git-dir；节点重读另核原checkout claim。保存原生路径原值与规范路径：目录存在时核同一物理对象，安全观察的目录已消失时只认已冻结的准确原值及资源ID，不接受陌生缺失路径或已改指他处的别名。旧记录缺原值时不猜补。

发布任何候选写入指令前检查候选根、attempt、input及文件的类型和链接；每条输入的准确路径在其冻结context内。包级locator不指定当前回合路径；首条输入前只核准备身份，不补造报告。节点写入前仍须复查并安全原子发布；发布前检查不是文件系统沙箱。

依赖交付按同附件摘要、父整体授权／路线、预期上游子任务及目标识别，并复核原owner接受文件、result、input候选与原生关闭。首次准入固定准确attempt／binding／result修订；后续发送及普通／owner核销重核同版交付和当前集成分支，不默换新HEAD。只有已固定的原交付可从准确retired-attempt记录恢复，历史定位本身不授权接受。旧证据不足时可保全，不能伪造新版交付证明。

新普通接受文件除最终result修订外，还绑定`input_candidates_revision`，覆盖全部实际消费输入的ready、blocked及result候选；确认前后均重核对应prompt/context原字节。旧准备报告在预览后变化，即使最终result未变也不能沿旧接受文件核销。一份check的command/name别名不能抵两个不同的批准检查项。`task.py current`在有效节点中只读返回其准确控制子Task及`source: delegated_node`，不解析或物化目标项目主控会话；该视图不授予实施权限。

Cancellation with unconsumed or unknown inputs quarantines the old Agent.
Withdraw only owned message IDs and respect already_dispatching/not_found.
本包禁发与隔离先于原生观察落盘，观察失败不恢复发送。当前原生后台清单没有逐输入归属，主控不把取消一个包扩大为停止整个Agent的所有后台项；保留claim，准确项目先由原生Paseo处理，再核原生关闭。adapter保留显式准确item／token操作供已有授权范围调用，不据Agent归属补造输入级证明。
The controller stops dispatch, records the observed turn and queue, and never
issues an ID-only cancellation or close. Reconciliation observes an already-closed Agent
and never sends a stop or close request, even when the Agent appears idle.
Before ordinary acceptance, recheck current task authority after native reads;
retention may preserve contaminated but resolved inputs without accepting them.
Verify closed/no turn/empty queue/empty background work before releasing
the checkout claim. Unknown external writers need actual controller evidence.

pending_retirement恢复无论仍持claim、claim缺失还是已有新owner，均重核原Agent／输入／后台、源码、候选及集成事实，不因检查返回false跳过现场。claim释放在原git-dir锁内把准确owner文件原子改名为本attempt／control的释放回执，恢复区分已证实释放、无证明缺失及异主占用；重取本attempt的claim会消费它自己的旧回执。不能删除异主claim，不能用缺失文件伪造释放证明。claim已不归本attempt时，回执明确复核的是原批准快照，不代表取得新owner的源码写入权或证明新写者已停；旧缺回执现场仍须完整复核并如实记录未证实释放。

Normal closed, owner-accepted agents may be explicitly reused for a separately
approved same-checkout package with matching runtime/role configuration and a
stable locator. Never change launchEnv to retrofit old agents, revive old
authorization, or reuse a quarantined agent.

新复用要求requirements明确`reuse_history_visibility: "accepted_chain"`，许可覆盖原生会话仍可见的整条已接受历史链，不表示历史被技术隔离。工具声明、实际启动工具路径、setup及读写／Teamwork权限须兼容当前实现的相同配置要求；变化时新建Agent，不把新声明当成旧runtime已经重新配置。旧记录缺原生session、完整时间线端点或实际启动工具证明时仍可保全，但不能补造新复用许可。

普通owner接受另固定原生session ID及本次完整时间线的末端；复用读取的准确TAIL必须仍等于该接受端点，不能把接受后新增输入扩大成可复用历史。绑定固定完整来源修订，标签转交前核旧control／child／attempt、原session及端点；转交后再次核标签、配置、session和端点，明确SDK拒绝时不继续refresh。SDK成功返回void，不读取不存在的accepted返回值。

本地及原生只读预检与已提交标签转交分开记录；预检失败或准确`reuse_not_submitted`只能保全新attempt并释放它自己的claim，不停止前序Agent、不替换稳定locator、不把前序标为reused。已提交后失败保持未知，只能准确观察恢复；恢复同样核来源、原session及接受端点，不重发转交请求。

format3恢复预览返回`status: "observed"`及mapping已核／delivery未核的明确范围，不以映射存在表示未知发送已经结清；执行恢复后才保存已解决的回执，同一事实不重复追加。旧在途复用缺新来源／session证明时，准确新标签映射仍可进入禁发、隔离的安全收尾，不能因此恢复普通实施或标记来源转交成功。

Reopening and rebinding the same child must pin its accepted predecessor to the
existing `retired-<attempt>.json` record before replacing `record.json`. Start
reads that exact frozen source, validates the same control/task/binding identity,
and marks that predecessor as reused; it must not select the newly bound current
record. This is not a historical-agent selection API. Missing, redirected,
modified or already-reused source records remain failures.

Integration ancestry checks use the frozen `integration_ref`, including the
post-closure check and owner takeover. Legacy bindings qualify their explicit
branch as `refs/heads/<branch>`; a same-named tag is never an integration target.
Missing branches and unmerged candidates remain failures.

新普通接受另固定`integration`中的真实tip、tree及与源码交付不同的路径。集成树与已测试源码树不同时，预览为`review_required`，不能只复制候选即接受；主控在接受文件补`integration_review`，逐项说明全部`different_source_paths`的取舍，并记录该集成树实际通过的检查。不同树但无源码路径差异时仍须该树检查，`resolutions`为空；相同树可复用已核源码检查。检查正文是owner审阅证据，CLI不执行候选中的命令，也不能从Git证明全部语义。关闭观察后重核相同tip／tree，变化须重新审阅。

下游准入和pending恢复另核当前集成仍保留原接受源码路径；原tip仍为祖先但部分回退不得自动通过，无关路径的后继提交保持可用。已经冻结准确上游交付的同仓消费者可在自己已批准范围内继续修改这些路径：须确证其历史已包含该原交付，核准确base、真实全部提交与自身写集；这不是把当前其他修改追认为上游新版本。新交付标识另冻结实际接受的`integration`，继承内容以该接受树为准，原源码提交清单仍保持准确，不给其他集成提交整段豁免。未冻结的首次消费、越界改动或另一仓库不能借此豁免。owner接手的不同集成树也须在owner result中固定准确`integration`和同样的取舍／检查，不混成原Agent结果。

Retained source is not accepted source. Normal acceptance pins the current
result revision and verifies every input batch and source commit. Owner takeover
uses an independent owner result after preservation, without inventing Agent
delivery. Check per-commit scope, net diff and dirty files; approved dependencies
in other repositories confer no Git-history exemption. Implementation phase
acceptance must wait for delegated resource closure.

外部writer证据必须是主控已审阅的非空UTF-8正文，不能用空文件证明停止。新核销绑定其准确引用和原字节摘要，与同记录的attempt／binding、原生关闭及当前HEAD／status共同保存；原生观察后及pending恢复均复核，不用路径相同代替内容未变。文本仍是主控判断，不是CLI验证外部进程的证明；原生后台清单不能覆盖外部服务。`--approval-ref`是本次处置／恢复的审计引用，不是独立可验证的实施授权；业务准入仍来自父Task原生接受及授权。

核销预览按完整已知result、接受、关闭及处置字段检查pending和retired记录容量；执行另含实际理由、引用和writer正文，持久化关闭／待退役事实及释放claim前检查真实完整结构。省略的执行字段不因预览通过而获得容量保证。超限保留原候选和claim，可以缩短尚未接受的主控处置材料或准确retained，不要求节点覆盖历史报告。owner接手预览同样核最终记录容量；原retained证据保持原样，新接受的HEAD／status及原生关闭另存当前事实，同请求返回是历史回执，不代表重新验收当前源码。

Recovered preparation or business batches retain their original validated
blocked candidates. Do not require rewriting their history as ready or result.
The newest preparation must still be ready with no missing prerequisites, and
the current business input must supply a complete result with no remaining work.
Validate historical blocked identity, exact consumption and business ancestry;
it is evidence of that prior turn, not acceptance of an unresolved current block.
Exercise public reconciliation through normal native closure in regressions,
not just preparation continuation or execute dispatch.

`validate_report_files(tree, records, names)` is the shared read-only check for
exact mapped report paths and identities. `source_clean` supplies its current
record and closed history; root consumers may supply their precisely filtered
file set without changing existing task-evidence exclusions. Mapping is not
input consumption or source acceptance: consumers still verify native closure,
the accepted result revision, and applicable delivery evidence. Closed retained
reports can remain beside later accepted work, but retention alone never
satisfies a package dependency.

## Locking and compatibility

Modern dispatch is outside `task.py`'s outer layout lock. Under a short lock,
validate and persist an intent; release it for SDK work; reacquire, relocate by
stable task identity and reconcile the exact response. Different children's
safety calls must progress while one RPC is blocked. Preserve stale receipts
without resurrecting retired permission or overwriting a changed mapping.

Keep legacy format-2 reports and task-meta reconciliation readable for original
safe closeout. Do not upgrade them by guessing message identity. Public
`resource-preview` remains an alias of `inspect`; only unreachable private
bind/start implementations may be removed.

## Persisted writers and regression entry points

| Record | Writer | Readers |
| --- | --- | --- |
| Parent package attachment | Controller, before native phase acceptance | freeze/current admission |
| Runtime record, input prompt/context and Agent locator | `worktree_delegation.py` | controller commands, delegated hook, closure/continuity/move gates |
| Checkout claim and exact release receipt | Controller under git-dir record lock | all controller roots targeting that checkout |
| Per-input version-2 candidate | Bound delegated Agent | candidate/Git/owner acceptance |
| Exact acceptance or owner takeover result | Controller | reconciliation and downstream package admission |

Run the Python delegation fixture, task-workflow and delegation integration
tests, template parity checks, and adapter tests. Regressions cover package/DAG/
capacity, exact target ownership, identity ordering, per-input no-op/batching,
unknown outcomes, queue withdrawal, scoped safety, per-commit scope, closure
and cross-child lock responsiveness. Live acceptance separately uses official
Paseo with actual providers in two initialized submodules.

The operator confirms runtime-only closure in Paseo after the turn finishes,
not UI archive. The latter hides inventories in official 0.19.1.
Nonarchived closed snapshots retain daemon-work summaries; the verified empty
summary semantics apply to 0.19.1 and 0.20.3, not as a generic error
fallback. Historical archived records without sufficient evidence stay blocked.
