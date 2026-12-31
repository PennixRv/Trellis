---
name: commands-teamwork
description: "Trellis Teamwork CLI and Core contracts: sessions, configurable profiles, provider processes, and managed batch coordination"
paths:
  - packages/cli/src/commands/teamwork/**
  - packages/core/src/teamwork/**
---

# `trellis teamwork` and Core Teamwork

This spec records the current runtime contracts for `packages/cli/src/commands/teamwork/` and `packages/core/src/teamwork/`. The Core package owns reusable event, projection, storage, and coordination behavior. The CLI owns command parsing, provider adapters, process supervision, and terminal output. Keep the Core public surface in `packages/core/src/teamwork/index.ts` and the package subpath `@pennixrv/trellis-core/teamwork` aligned.

## Collaboration terminology and role boundaries

The mechanism is **Trellis Teamwork** (Trellis 小队); its executor is a
**Trellis teammate**, plural **Trellis teammates** (Trellis 队员).
**Paseo-based-parallelism** (Paseo 并行协作) is the separate worktree implementation
mechanism; its executor is a **Paseo delegated-agent** (Paseo 委派 Agent).
Keep mechanisms, executor instances, sessions, worktrees and attempts distinct.
Provider names identify the execution host. Native commands, Skill names,
paths and protocol identifiers retain their exact spelling.

Trellis teammates return evidence, limitations and contract-valid unresolved or
blocked reports to the main agent. They never ask the user directly or require
a user-question tool. Paseo delegated-agents start from an authorized Phase 4
implementation package; the main agent owns earlier decisions and Phase 5
acceptance. Role restrictions are behavioral obligations, not sandbox claims.

Interactive spawn/run and managed batch reject unsupported profile options
using the same native adapter support set before starting a provider process.

## Command surface

`registerTeamworkCommand` in `packages/cli/src/commands/teamwork/index.ts` registers these commands:

| Command | Responsibility |
| --- | --- |
| `create <name>` | Create a project- or global-scoped Teamwork Session; accepts `chat` or `forum`, task/project metadata, labels, description, context, creator, force, and ephemeral options. |
| `list` | List sessions in the selected scope; supports JSON, all sessions, and all project buckets. |
| `list --owner-session <id>` | Filter exactly the main session recorded at creation; unbound historical sessions are not guessed from cwd or task. |
| `workers <name>` | Read interactive and managed-batch projections through Core reducers; JSON includes provider, activity, terminal time and exact bound provider sessions. Unknown batch providers fail instead of becoming zero work. |
| `activity --owner-session <id> --view-version 2` | Optional `execution` uses epoch milliseconds for `startedAt` and a sampled `elapsedMs`, not a settlement timestamp. Managed attempts use confirmed execution and matching exit evidence. Interactive rows use the active turn only. Missing evidence does not imply zero. |
| `sessions --owner-session <id>` | Read durable Codex descendants and explicit tracking coverage, independently of session deletion and live counts. |
| `messages <name>` | Read or follow events with sequence, kind, author, target, thread, action, and progress filters; supports raw JSON. |
| `send <name> [text]` | Append a message, optionally targeted to teammates and checked with a delivery mode; body may come from stdin or a file. |
| `wait <name>` | Wait for matching events using author, kind, scope, thread, action, target, progress, all-authors, and timeout filters. |
| `spawn <name>` | Start a provider-backed teammate under a supervisor; supports agent/provider, identity, cwd, model, resume, sandbox, timeout, context, inbox, idle-timeout, and capacity options. |
| `interrupt <name> [text]` | Request replacement instructions for a named teammate using inline, stdin, or file input. |
| `kill <name>` | Stop one teammate, with graceful shutdown by default and an explicit force option. |
| `run [name]` | Create an ephemeral session, run one teammate with a prompt, wait for completion, print the answer, then clean up. |
| `rm <name>` / `prune` | Preview/select settled, unreferenced sessions for cleanup; never stop live teammates. Deletion requires the current confirmation digest and exclusive writer-window agreement; `prune` also requires `--yes`. |
| `post <name> <action>` | Add or update a forum thread, including status, labels, assignees, summary, and context. |
| `forum <name>` / `thread <name> <thread>` / `thread rename <name> <old> <new>` | List forum threads, inspect a thread timeline, or rename a thread. |
| `context add|delete|list <name>` | Add, remove, or project session- or thread-level context entries. |
| `title set|clear <name>` | Set or clear the display title without changing the session address. |
| `config` | Resolve the project professional profile, named configuration and mode defaults without launching a process. |
| `plan <draft>` | Validate and freeze schema-3/4 execution inputs and immutable briefs under the selected task; `--dry-run` shows resolved budgets and writes nothing. |
| `batch <plan> --task <path>` | Run the foreground managed coordinator; `--preflight` checks inputs without provider calls. |

The hidden `__supervisor` command is an internal child-process entry point. `__parse-trace` is a development command for exercising a registered adapter against a recorded trace. Neither is a user workflow surface.

Provider names, launch capabilities, and option validation come from `adapters/`, `teammate-adapters.ts`, `teammate-config.ts`, and `teammate-launch.ts`; do not duplicate their registries here. `run` and `spawn` use the interactive process runtime. Managed batch uses `batch.ts` and `runtime.ts` with the same executable adapter registry.

Product-source and Git write boundaries are teammate role obligations, frozen
in the launch `writePolicy`. They do not require host permission isolation, and
the capability snapshot must not claim technical read-only enforcement. Every
interactive teammate receives these role and result requirements even when
`--agent` is omitted. Generic `--agent` cards are supplementary to the project
`teammate` common card; legacy implementation wording cannot relax its read-only,
source or delegation obligations. Result instructions require a nonempty string
answer, safe evidence IDs and exactly the declared fields; validators stay strict.
Host proof still covers actual runtime capabilities such
as waiting, artifact output, transport, and capacity. Native delegation and
implicit-history restrictions remain role obligations; do not publish unproven
memory-isolation or provider-feature claims in the host proof.

冻结输入时，共用同一份已读取的common role正文解析prompt并计算原role摘要。
context正文及manifest使用同一次受限读取的字节严格解码UTF-8并计算原contextDigest，
不能为摘要再读一次当前文件，把后来的字节绑定到先前prompt。读取前后核准同一
普通文件、根范围、大小及对象未变化；glob先核准枚举根。摘要字段、路径／NUL次序
及存量计划的验证算法不变。manifest逐条拒绝坏JSON、缺file及非文本delivery，
只有显式`_example: true`跳过；inline、required及on-demand均复核原来源。
角色正文不得为空，专业卡仍支持纯Markdown，不强制frontmatter。
当前Task有接受产物、实施授权或省略依据时，经原生`phase verify`检查绑定字节；
该命令不要求新的候选、不改Task状态，也不自动把接受正文加入模型输入。

retry／resume沿原lineage保存任务内父计划定位`plan_path`，身份仍由原batch和plan
摘要确定。历史缺定位时只在当前任务内有界查找准确原身份，不能猜文件名或改用
当前角色配置；找不到、越界或来源不可读均不派发。构造、已有派生文件回读、
batch预检及实际dispatch共用继承校验，复验整条父链的输入、角色／模型／配置、
预算及独立审查条件；原reservation或前台等待未清不能开始新恢复。schema-3 brief
的`max_retries`必须匹配assignment，schema-2历史brief仍可缺该字段。原resume
进程／scope退出、准确Codex线程及可恢复失败原因由同一校验供构造和派发消费；
缺少原生轮次／有效配置证明的旧schema恢复不启动进程，不修改旧历史或伪造证明；
可保留原事实后走已授权的隔离retry。正常旧计划的隔离执行及历史读取仍可用。
存在可用原报告时先恢复报告，不再请求模型。执行中发现父链变化进入原核销路径，
不重写旧事实或绕过保留容量。父计划定位参与证据保护，不因子执行结算即删除。

取消意图不能提前换掉原provider轮次：ACP等待原prompt终态，竞态返回`end_turn`
仍交付原答案；只有同代取消确认才抑制主动取消的error。闲置期session/update
不积入下一轮。权限请求仅在已就绪、会话匹配、当前轮次有效且未取消时沿既定
策略选允许项；其他请求返回取消，不授权其他会话。逐项配置之后再次核整组实际
选项，后设置不能重置前一项却仍准入；本会话配置更新与所选值矛盾则撤销就绪，
在途轮次不得再成功交付，其他会话或同值更新不撤销当前资格。
Codex保留取消期间的最终答案，成功完成须等最终正文及原turn/start响应身份共同
确认；早到done只暂存，不先释放当前turn。明确旧turn、错误thread及已结轮次的
迟到帧不进入下一轮，缺归属或相互矛盾的权威轮次通知报错，start响应冲突报错
而不发送第二次输入。所有Codex握手共同核明确指定的模型／强度，缺回执不算匹配；
schema4受管路径继续核完整有效配置、明确idle及准确尾轮，空工具页不冒充覆盖。
工具定义及运行状态属于配置指纹；比较不依赖对象键序。
Claude在首条输入后才能取得部分回显；明确命名模型或准确session矛盾时停用该
流，不再接受后续成功结果。未指定模型、缺回显及family／gateway别名仍是未证实
的选型，不把命令行参数当成有效模型证明；无日期的完整ID可接受同ID的日期版本，
已指定日期则不得换日期。别名解析不靠硬编码当前版本表。

计划schema4继承schema3逐包执行额度、无批次deadline及report2，新增显式
`reuse_group`共享许可和`evaluation_group.kind=review_line`。未分组仍隔离，
同组不能跨评估线；review共享必须声明同线，committee互盲成员不得共享。
每个brief同时冻结共享／评估声明，派生计划保留原条件，不因切成general扩权。
schema2／3不能声明这些新字段，旧执行器继续明确拒绝schema4。

新构造的共享计划还必须显式冻结 `history_visibility: "reuse_group"`，含义是允许
看见组内前序原生输入、工具输出和结果；不扩大读取或动作权限，不是技术隔离。
组内声明不得矛盾，盲审和独立评估线仍隔离。旧计划与原历史不改写；没有该声明的
旧未启动计划仍可隔离执行，预检显示准确原因，不追认跨包历史权限或全量要求重冻。
Task接受依据的字节校验复用原生只读 `phase verify`，在新准入／发送／审阅点核对；
它不要求当前阶段已有完整候选，不把接受文件自动注入队员，旧show仍用于诊断。

schema4的Codex受管执行沿原协调流记录`provider_turn_intent`、
`provider_turn_started`和`provider_turn_completed`，绑定同一connection、原RPC
request、thread、turn及实际发送wire摘要。发送前等待intent持久化；完成与报告
还须核原session_bound、启动／scope退出及报告摘要的有序链。此处原生请求身份与
交互式TurnTracker的宿主turn分开，不以日志标签替代native turn。其他provider
仍沿已有独立进程合同，不将未证明的跨包接续写成能力。

原schema4协调器保持就绪FIFO；仅在本代、本批内，从已正常提交`complete`报告且
释放原attempt lease的线程中，按结算顺序选同`reuse_group`、同评估线和相同冻结
执行合同的空闲候选。没有候选即新建，不等待忙线程、不固定pack与slot关系。
任务正文、lens、验收及逐包context可以不同；共享许可及所有祖先来源须逐一复验。
retry／resume派生不借其他包线程，失败及非complete内容不入候选。每包独立spawn、
scope、claim、执行额度和报告，跨包关系不是`resumeOf`。

Codex新线程首条输入前，使用同一连接的`thread/start`回执核对身份、工作目录、空轮次及
空闲状态。首条输入前原生轮次列表尚不可用。接续或恢复时仍须用
`thread/turns/list limit=1 itemsView=notLoaded`及有界`thread/items/list`核对尾轮和未决工具。
两条路径均在配置核验前后通过`thread/read includeTurns=false`核对线程身份和状态，
并核对实际配置、`config/read`、完整MCP目录及加载指令来源。
目录解析允许协议定义的状态和空值；只有连接成功或明确禁用且发现无错误才能发出输入。仅 `starting` 复查同一注册集合，检查和复查共享 30 秒上限，服从更早的取消或期限。握手或准入拒绝直接从 `ASSIGNED` 结束，不写队员或尝试的 `RUNNING`，不计执行时间。只有提供方确认启动才记录执行；发送或退出不明时保留占用并核验。

Codex 0.180 的 `thread/start` 不返回 `collaborationMode`。恢复时仅将模型及推理
强度一致、无额外指令或其他字段的 `default` 模式视为等价；其他模式和覆盖仍参与核验。
不加载完整对话，不以model/list代替有效配置。原生页循环、超过100页、未知状态、
未决工具／控制、外来turn及不可读来源均不写当前输入；原有source／policy和准确
可执行对象在发送前复验，准入检查不消耗新包执行额度。配置只保存完整性摘要，
不保存config或凭据正文。

原三种provider turn事实同时绑定`configurationSha256`、`executableIdentity`及
准确`previousAssignmentId`／`previousAttemptId`／`previousTeammateId`／
`previousTurnId`。准入及报告交付沿原报告、claim、原生完成／scope退出和提交顺序
迭代核整条祖先链，祖先被替换后不能接受后包；后包已经执行的事实仍保留。
新连接将前序已结native turn标记为退休，迟到帧不能成为新包输出。预检只输出
有条件的接续策略，真实原生核验和实际双包验证分别提供自己的证据。

schema4同包恢复同样保留完整共享历史：构造和派发从原launch intent重验所有祖先
报告、claim和来源，当前原生turn事实的前序身份／有效配置须与该不可变意图一致。
原输入已发送却无准确native turn时不恢复；同线程已有后续输入时不能恢复旧失败包。
实际发送前核原线程的准确末轮；仅已批准恢复允许该末轮为failed／interrupted，
跨包普通接续仍只接受completed。失败发生在发送前时，沿原恢复链核最后可证末轮，
不将持有线程存在当作空历史。恢复报告审查继续复验祖先，不能靠派生计划避开
前序资料撤回或报告替换。

同一Trellis存储根内，managed和interactive Codex入口共用原生线程准入锁，
位于`_global/.provider-thread-locks/codex.<threadId>.lock`，不跟project bucket
或并发slot绑定。恢复在线程加载前取得，新建在线程身份返回后、输入写出前取得；
interactive的provider-ready不能越过这一准入。每次输入复核准确持有者，
只有本次进程scope确证退出或确证从未启动才释放。协调器PID已死不证明provider
退出，因此该锁禁用普通锁的自动stale回收，未知占用留待原生核销／清理。
外部客户端及另一存储命名空间不受这把锁约束，仍须遵守无并发外来写入前提。

线程准入锁保存不可变token、持有进程出生身份和准确project／session／worker归属；
managed另绑定batch／attempt／plan及原claim摘要。token在原launch intent中先于spawn
冻结，schema4的三种provider turn事实必须保持同一token；interactive沿原spawned
保存token，不另建运行登记表。普通文件锁仍用原PID正文。
受管reconcile只在原launch intent、claim和准确scope退出（或原生明确退出确认）
共同成立后核销同一token及归属的遗留锁，还须证明原持有进程已退出。
未知、被替换或仍有活跃持有者的锁保留，不按路径或旧attempt的退出删除新占用。

supervisor启动元数据或spawned发布失败时，先停止并等待其实际child退出，再返回
失败；诊断或事件写失败不能让已启动child失去归属。原始错误流及未知scope材料
保留，未成功发布启动事实不以成功退出码结束。

## Capacity policy

Owner billing bindings come from the actual adapter session handshake, before
generation, in both interactive supervisors and managed runtime processes.
`session_bound` carries the exact worker and optional batch identity. Core keeps
the existing private, locked, atomically replaced `.session-relations.json`
metadata independently of session cleanup, checks parent conflicts and cycles,
and tracks Codex only. The default owner may read the retired native Channel
ledger when no current ledger exists, and carries that validated history into
its first new binding without rewriting the old file. An explicit Teamwork root
never reads the real HOME legacy ledger. Missing metadata is not recovered from
rollouts or inferred from cwd. Public worker formatting must not change the
capacity registry or count managed processes twice against reservations.

The common role distinguishes mandatory current-task/tool recovery projections
from historical dialogue retrieval. Host rules still take precedence; prompt
obligations do not establish technical memory isolation.

`.trellis/teamwork.json` schema 2 is the project capacity policy: mode defaults
are members 1/3/3 and concurrency 8/3/3 (general/advisor/committee), with shared
live budget 8 and non-batch reservation 0. Advisor accepts 1–3 assignments;
committee retains 2–3 distinct lenses. Member defaults do not create assignments.
`maxConcurrency` and `capacityPolicy` are resolved runtime output, not additional
policy files. Effective capacity respects the selected mode, explicit request,
shared resources and verified host capability. Existing batch reservations and
interactive workers continue to share admission control.

Schema 1 and missing JSON preserve legacy YAML capacity compatibility. Schema 2
ignores YAML capacity keys with explicit diagnostics; YAML retains idle cleanup.
Environment overrides are diagnosed. Invalid JSON fails closed in batch and
interactive guard resolution. Do not silently fall back from damaged policy.

交互与managed入口复用原项目YAML解析器和同一字段校验，支持合法注释及带引号整数；
不可读、语法损坏及当前有效容量的非法值不能当作缺省。schema-2只忽略旧容量值，
仍核YAML结构并读取idle_timeout，0保持关闭闲置清理。悬空JSON策略链接不是缺文件。
启动时同时核冻结和当前项目约束，环境覆盖不能越过任一上限或降低任一保留量；
启动后来源改变继续由原runtime拒绝后续派发。

## Core and CLI boundary

`@pennixrv/trellis-core/teamwork` owns:

- Teamwork Session and event types, parsers, filters, inbox and delivery policy.
- Event append/read/watch APIs, thread and metadata projections, worker state, and coordination projections/transitions.
- Reusable APIs for creating/resolving sessions, messages, contexts, titles, threads, worker lifecycle, interrupts, and coordination facts.

The CLI owns provider invocation and process-specific behavior. Files under `packages/cli/src/commands/teamwork/store/` are CLI filesystem helpers; they do not redefine the public Core event or session schema. Move reusable domain logic into Core before adding parallel CLI implementations.

## Session identity and storage

- A Teamwork Session has a name and `project` or `global` scope. New sessions use `chat` or `forum`; `chat` is timeline-first and `forum` exposes thread-oriented views.
- The default root is `~/.trellis/teamwork`. `TRELLIS_TEAMWORK_ROOT` overrides it. Project-scoped sessions use a sanitized project bucket derived from the current working directory; `TRELLIS_TEAMWORK_PROJECT` carries an explicit bucket to child processes. Global sessions use `_global`.
- A session directory contains `events.jsonl`, its `.seq` sequence sidecar, a session lock, and teammate-specific runtime sidecars as needed. Names used as path segments are restricted to letters, digits, `.`, `_`, and `-`.
- Session lookup without an explicit scope must resolve one unambiguous existing session. If the same name exists in multiple scopes/buckets, the caller must choose a scope or the command reports ambiguity.
- 解析返回准确的scope／project／dir，不修改`process.env.TRELLIS_TEAMWORK_PROJECT`。
  SDK和CLI后续读取、写入、等待及启动沿返回的project参数流转；子进程才显式携带
  已选bucket。显式环境pin仍是调用者输入，不能被一次global或其他cwd查询改写。
- bucket、session及受管叶不能用symlink或文件hardlink获得另一个锁身份，未知物理对象
  保留并拒绝读取／写入。调用者显式选择的存储根别名仍可指向同一根，项目cwd别名仍沿
  原canonical身份解析，不把它们等同于session命名别名。
- Session deletion is an explicit CLI operation. Live or unresolved teammates block deletion; native kill/reconcile is a separate authorized operation. Batch artifact cleanup follows the task's retention rule.

## Event and persistence contract

Every event has `seq`, `ts`, `kind`, and `by`; optional shared fields include `idempotencyKey`, `to`, `origin`, and `meta`. The Core event-kind set is `create`, `join`, `leave`, `message`, `thread`, `context`, `teamwork`, `spawned`, `killed`, `respawned`, `session_bound`, `progress`, `done`, `error`, `waiting`, `awake`, `undeliverable`, `interrupt_requested`, `turn_started`, `turn_finished`, `interrupted`, `supervisor_warning`, and `coordination`.

Append and sequence allocation are serialized by the session lock. Before any
append, Core validates the complete unfiltered snapshot: UTF-8, JSON objects,
base fields, coordination identity and contiguous safe-integer sequences.
Unknown fields remain intact. A valid complete EOF event may gain its newline;
an invalid middle or tail record is retained and blocks append, sequence
observation and decision reads. `.seq` is only a projection written after
append; a stale or malformed sidecar never authorizes skipping damaged history.

追加在准备前固定既有session目录身份，取得锁后及发布前后复验目录、原流对象与
快照状态。合法EOF分隔与新事件沿同一已核文件描述符追加，不在校验后重新按路径
打开另一个对象；创建日志独占，替换或移走的原件保留，不能向新同名session写旧请求。

`parseTeamworkEvents` provides the same decoder for already captured bytes,
including the synchronous capacity guard and cleanup preview. Decoder failures
use `TeamworkEventLogError`; missing files remain distinct from unreadable or
invalid sources. Paginated reads retain only the requested page but validate
the entire unfiltered snapshot, so their I/O grows with log size. A page limit
is not proof that only that many records were inspected.

Keyed replays compare the persisted business payload, excluding generated
sequence and timestamp. Same meaning returns the original fact; changed
recipient, thread, input or digest is a conflict, even for the same event kind.
Recovery reuses a matching recorded reconciliation receipt instead of
rewriting it with a newly worded reason. Watch reads share the native session
lock so an active writer's split append is not mistaken for damaged history.

普通读取及`list`也沿同一会话锁取得严格快照，不跳过坏行。
生命周期派生索引逐条核事件字段及连续序号；旧校验版本的缓存重建，未覆盖尾部不报完整。
这些校验不能证明合法前缀没有被外部整行截断，`.seq`也不承担该证明。
`messages --follow`以初次未过滤快照末尾和显式`--since`的较大值续读；
`watchWorkers`先给当前快照，只应用其后事件。跨会话监听遇无法读取的子流会报错，
不在修复后悄悄跳到新尾部。论坛的局部窗口显示事件，不把局部归约显示为当前完整看板。

严格发送与中断请求在追加锁内确定worker代次及原轮次；严格发送的同键恢复复用
首次提交前缀，补原始失败事实，不按后来的注册表重算。受控协调写入在同一锁内
拒绝新增无效转移；某批次回执按该批次的序号前缀核对，不把另批次的业务转移问题
混成当前回执错误，原流的形状／身份损坏仍是会话级阻断。
Codex关系索引在原`session_bound`提交后发布；同键恢复可以补齐派生索引，
不同父关系仍在原事件写入前拒绝。

领域身份独立于transport幂等键：同批次planHash、attempt的assignment／teammate／
provider线程及retryCount、teammate的attempt／线程一旦出现就不能改指。省略字段
保留原绑定；managed session_bound参与同一检查。claim／command／receipt及同attempt
启动／退出的逻辑事实按原业务载荷核对，改用另一个transport key不能补写另一摘要或
输入；完全同义重放返回原事实。历史原流、追加前校验及纯coordination reducer共用
同一身份检查，坏历史保留，展示归约报告invalidHistory而不覆盖原投影身份。

create必须是原流第一条事件，判定在原session锁内的完整验证中生效，锁外exists
只作提前诊断。thread rename的forum类型、源alias及目标占用判定与追加共用同一锁和
原流快照；两个不同timeline并发选择同一目标时仅允许一个rename，不合并历史。

CLI and Core advisory locks preserve empty or malformed holder files and any
liveness result other than a verified `ESRCH`. An empty file may be a live
holder's create-before-write window. Stale recovery serializes through an
exclusive `<lock>.recovery` file and rechecks the holder under that guard, so
concurrent reapers cannot delete a replacement lock. An interrupted recovery
guard remains for explicit inspection; callers time out without stealing it.

锁文件仍保存原PID格式。新持有者保留本次独占创建的文件描述符，内部调用将准确handle
传给release；同PID不能证明仍是原锁。释放／回收按原文件的设备及inode复验，替换、
链接、非普通文件或未知正文保留；重复关闭旧handle不触碰新持有者。PID发布失败或
写入不完整时只退役本次创建的对象，并关闭原描述符。存量合法PID仍可在原恢复守卫下
核实ESRCH，回收前复验原对象及正文状态，不能删除核验期间出现的替代锁。

`thread` events describe forum thread actions (`opened`, `comment`, `status`, `labels`, `assignees`, `summary`, `processed`, `rename`). `context` events add or delete typed file/raw entries at session or thread scope. `teamwork` events currently carry session-title changes. `coordination` events record batch, assignment, attempt, teammate, lease, command, claim, and receipt facts; the Core reducer validates state transitions and builds the current projection from the event log.

## Teammate process lifecycle

- `spawn` validates the session, teammate name, provider, configuration, and live-teammate capacity before starting the provider process. It records the durable `spawned` event after successful start.
- The supervisor translates provider output and terminal facts into Teamwork events. It owns timeout and optional idle-timeout enforcement, warning emission, child process shutdown, and cleanup of its runtime sidecars.
- Shutdown triggers converge through the supervisor shutdown controller so concurrent signal, timeout, and crash paths emit a consistent terminal result. Graceful shutdown uses a signal/grace period before forced termination; `kill --force` explicitly skips the graceful path.
- Inbox delivery policy is stored with worker state. Targeted delivery modes can reject unknown or terminal workers and record `undeliverable` facts; broadcast behavior follows the selected inbox policy.
- `run` is a one-shot convenience wrapper around session creation, spawn, prompt delivery, wait, result display, and cleanup. It does not replace a managed task plan.

轮次结束、停止意图及实际child退出分别记录。已生成worker的当前事实以原spawned事件的
`spawnSeq`绑定代次；`processExit: false`的supervisor诊断／killed意图不宣告进程退出。
actual child退出仍写独立事实，即使此前已有一轮done／error；同次退出只发布一次。
`notStarted: true`单独标识子进程创建前已确认失败。缺字段历史保留原终态展示语义，
新精确选择仍须有原输入或代次证明。
child退出不等于整个provider scope排空，scope未确认仍保留容量与恢复文件。

`turn_started.inputSeq`只确认准确输入，控制通道的新序号不能清掉更早的普通排队。
过时turn结束不能清当前active turn；跨代次的终态／控制请求不能作用于当前worker。
stdout在落盘await前捕获原turn，不能在await后重新取新turn替它结束。

普通投递与控制投递共享一次提交门禁，关闭被认领时同步撤销新输入准入。
控制替代输入不被普通积压抢先；provider只确认`queued`时保留当前轮，不补造中止，
待原轮实际结束后才提交替代输入。无活跃轮或旧代控制写准确处置及原请求序号。
预投递的`appendOnly`积压保留既有跨重启语义，读取、监听及待处理计数一致；
严格代次消息不跨代，`origin: "worker"`及原生回复不回流为新指令。
显式空目标不是广播，自发自收不会被收件策略接受；CLI在写入前明确拒绝，
Core严格多目标发送保留其他合法目标并给自身目标写`self-target`不可达事实。
严格CLI发送仍输出原message回执，但不可达目标另给准确诊断及非零退出码，
该回执只证明持久化，不表示提供方已接收。`run`的worker不得与固定main发件人同名。

控制请求用既有事件的可选`executor`区分supervisor与注入式runtime；
旧无字段仍由supervisor消费，runtime请求不被supervisor重复执行。
Core控制API可选`idempotencyKey`：同键复用原输入及结果，冲突拒绝；
runtime动作已提交但结果未知时不重执行。两个无键同文请求仍是独立命令。
CLI重复输入没有自动恰好一次保证，不按相同正文猜测去重。

精确`wait --json --input-seq`核原输入及worker代次，忽略旧代退出和当前停止意图；
同代实际退出可唤醒没有匹配turn结果的等待，但不能返回另一轮正文。
明确`notStarted`的启动拒绝也能结束尚未进入轮次的准确输入等待；
控制请求的拒绝／无活跃轮有明确结果，已接受的替代输入继续等其新轮。
无绑定的appendOnly输入可报告当前代次已确认失败，但不因此消费或删除原积压；
历史中已有另代实际接收或更新代次时，不把旧代退出归入该输入。
run消费实际send回执的inputSeq，只取该输入之后、对应完成之前的正文；
发题前的done／报告不算回答，启动前已发生的同worker错误仍须报告。

收件监听器的读取、发送及cursor持久化失败由supervisor接管停机，不以监听器
返回或error事件证明provider退出。发送结果未知时保留原turn及输入，不能补造
turn_finished或自动重放；原进程scope未确证退出时保留恢复文件和容量。
诊断日志失败不能阻断关闭stdin、SIGTERM／SIGKILL升级或退出收尾。
spawnlock只由持有准确handle的CLI释放，supervisor不能按路径代删。
cursor只有确实缺失才从0开始，非法／不可读或超出原流的标记必须保留并核销，
不能重置后重发。停止意图写失败需诊断并继续停止；实际退出事实无法持久化时
不清理恢复文件，不把监听器返回或诊断成功当作已确认退出。

### 清理与诊断边界

`rm` 默认返回预览；删除同时要求精确`--confirm`摘要及`--exclusive-window <ref>`。
后者引用操作者当前有效的外部证据写入方停写约定，不能由worker锁或旧设计选择推定。原生确认期间持有项目维护锁、已有Task布局OS锁及Teamwork锁；跨页仍须维持同一外部约定，改变约定或输入须重新预览。普通项目没有Task目录或原生Task脚本时不为取锁创建Task项目，但出现新的Task入口将使窗口失效。

冻结计划发布与写入式reconcile也先持有同一项目维护锁，再进入各自的Task布局／worker锁边界，避免与清理倒序嵌套；只读预检和`reconcile --wait`不占此维护窗口。发布在该锁内复核当前Task及冻结context原字节；清理确认重新发现并核验全部引用，不能只信预览时的依赖图。

只有已证明无活动、无恢复及无证据引用依赖的session才可删除；没有独占约定的
confirm保留预览。`prune --yes`同时要求当前汇总摘要与独占约定，只累计实际删除，
部分扫描的session保留并返回准确cwd、project及`rm --continue`参数。进度cursor不
参与汇总确认摘要。create的`--force`保留参数兼容，但不能覆盖非空session。
run成功后保留session及清理定位，不隐式声明窗口；扫描失败也不改变模型工作的
成功结果。

`prune`的执行结果逐个保留候选的实际`rm`回执或错误，并输出机器可读汇总。部分删除的原摘要、cursor及续办参数不能被总计替代；一个候选失败不抹去其他候选的实际成功。

attempt stderr 与 report、工作日志同归冻结 attempt 目录。旧诊断只在 ID 与
关联可证明时由对应批次清理；未知诊断保留。空前台等待目录由 guard 内原生退出。
`cleanup-artifacts` 从已重放并验证的终态事实预览，引用的结果、任务证据、spec
和交接语义引用受保护；盘点路径或旧计划 locator 本身不产生永久保留义务。
引用摘要、源指纹、进程退出或原生 receipt 不确定时保留，并逐项报告失败。

两个清理入口共用分页引用扫描。`scan.complete=false`时不能删除，用原参数及`--continue <cursor>`续接；confirm续页还须保留原摘要与窗口引用。所有页收齐后在confirm阶段重验完整范围及原始内容，缺失、过期或输入改变的cursor不能代替新预览。根目录仅Markdown属于该扫描范围，其他根按完整目录清单核验；runtime进度不作为证据来源，也不因自身创建而使根Markdown续页失效。

跨包共享历史由留存报告引用原祖先报告，不由永久launch记录产生永久保护；同包
恢复穿过失败父attempt继承原共享历史。依赖图按引用者先于依赖处理，环／自环及
可达依赖保留；删除失败保护其留存源的全部可达依赖。`cleanup-artifacts`将删除
意图和实际删除事实保存在原生私有续接记录中，`removed`跨该次操作的续页累计，
`files`仍是原预览选择。文件已缺失但没有准确删除事实时报告unknown，不补报成功；
失败后沿原confirm、窗口及cursor继续，不能将已删集合泛化为任意缺失。

冻结计划的`contextPaths`与`contextManifests`按项目根解释，保护准确的attempt证据引用；活动计划自身和留存报告持有依赖，终态任务只保留仍有报告的依赖。已发布、尚未启动的恢复计划持有原失败attempt及其祖先。原生报告交付、launch intent和claim摘要仍须与原事件相符；缺失后继intent不能使已交付的共享报告丢失祖先保护。终态、未交付的诊断文件不冒充已提交报告；来源无法验证时保留并报告不确定。

`rm`逐个记录原生文件删除，最后才删除创建日志；全部原文件退役后释放本次session锁，在项目worker锁仍持有时仅用rmdir退役空目录，不递归删除新增成员。空目录失败或最终检查点退役失败沿原cursor恢复；目录已缺失但after事实缺失时同样报告unknown。仍有准确归属的原生provider线程租约时，保留其session原始证据，先沿原生kill／reconcile核销，不删除或借用其他持有者的租约。

`kill`及空闲清理在实际向supervisor发信号前重新核验准确project、config路径和原启动身份，而非复用扫描时的`supervisorVerified`。PID须为正安全整数；supervisor在启动provider前写自己的私有证明，包含可用的Linux birth identity及原生launch UUID，命令行也须匹配原配置与UUID。已有birth identity发生变化时不能仅凭UUID放行。旧进程缺证明或身份不明时保留、不发送信号；升级前先完成旧工作，不按同名进程补认领。此检查不宣称具有内核原子信号接口的保证。
supervisor 已退出而子进程仍存活时，只有 Linux birth identity 与保存的
`worker-identity` 一致才终止孤儿进程。身份缺失、宿主不支持核验、权限错误或进程
未退出时拒绝清理并保留恢复文件。`rm`不主动终止队员，与spawn共用项目锁；
`prune` 保留启动中、存活、不可读或损坏的现场，在锁内复查事件全文摘要与运行态，
只报告实际删除数量。身份无法核验时不能用 `--force` 绕过。

交互式退出还须匹配原reservation／supervisor证明与`spawned.meta.supervisorLaunchId`；旧记录没有该身份时，至少核当前原worker PID与spawned一致，不能借旧代次替新启动结清。缺scope与显式未知scope同样保留，须在supervisor已停止后沿既有独立退出确认处置；两种scope记录并存视为冲突。核实原启动者不再派生且scope退出后，即使原优雅停机未能写终态，CLI也先持久化准确代次的退出，再退役线程保护和文件；持久化失败保留。spawnlock只由原锁holder在整个回调结束后释放。

`run` 在 spawn 前读取事件序号，并从该序号等待结果，不能漏掉启动期间的终态。
Core 在写入 `error`、`progress` 事件前脱敏已知凭据格式；CLI 渲染历史诊断时同样
脱敏。消息正文保持协议语义。supervisor 日志不保存启动参数、原始 stdout 或 stderr，
只保存必要的诊断和 stderr 字节数；配置与新建诊断文件使用私有权限。脱敏不保证
识别任意秘密，调用方仍不得将凭据写入消息、结果或诊断。

## Managed batch coordination

`artifact.ts` validates the versioned `TeamworkPlan` and its immutable briefs, and reads/writes queue facts, claims, reports, dispositions, and receipts under the task root. Paths must remain within that root, reject symlink traversal and credential-like content, and bind artifacts to task, batch, assignment, attempt, teammate, plan hash, and source digests.

首次provider spawn前，runtime沿原不可变发布器写`launch-intent.json`，绑定原计划、
assignment／attempt／teammate、claim原字节摘要与长度、实际invocation摘要及scope／boot。
不保存参数正文；没有受支持scope时明确记录null，不能据此推断进程退出。
原claim变化、意图发布失败或同attempt已有意图时不spawn；进程内再次dispatch也拒绝，
继续等待仍沿原进程。process启动／退出事件携带同一claim及intent摘要。

完整、合法的JSONL前缀仍可能丢失后续dispatch记录。原生恢复与核销同时核原Task下
各assignment的独立attempt目录；未被事件前缀覆盖的attempt保留并阻断，不能重建
另一批次或释放其reservation。ASSIGNED且缺command／process只在原queue与冻结计划、
输入及次序一致且该attempt尚无独立材料时可证明未进入claim／发送；已有claim、
intent或未知材料须保留并恢复原历史。坏原流或该矛盾不能用未知进程退出确认绕过。
queue已发布而PREPARED未写入时只允许同一正文幂等重入。

未知进程的人工确认先写attempt级`reconciliation_resolved`原事实，绑定原plan、
assignment／attempt／teammate及原process_started序号（原本没有时为null）和理由；
写失败不推进terminal或release。恢复可复用准确的原确认，不要求再次确认，也不能
覆盖原理由／出生绑定。attempt确认不清除整批待核销状态；实际仍活跃的出生身份
不能被旧确认覆盖，坏原流及独立材料矛盾仍阻断。

schema-3报告收集、结果读取、核销恢复、历史结清及review共用原发送链校验：
command原claim绑定→process_started原intent绑定→同PID／scope／boot的process_exited
及报告字节摘要。临收集与review再次核原claim／intent字节；缺摘要、迟到或替换报告、
变更意图不能生成新的REPORT_SUBMITTED或review摘要。已提交报告还须与原terminal和
提交序号及摘要一致；拒绝报告同样核原对象，不能以替代报告生成final_failed裁决。
证据不完整的收集进入RECONCILIATION_REQUIRED，保留原lease及材料。
Exit `reportSha256` proves the observed bytes, not successful content validation.
The original exit may retain a fixed, non-sensitive `reportReadFailure` category.
After validating that same delivery chain and the current context, incomplete,
invalid or credential-bearing content fails only its member through the existing
FAILED/FINAL_FAILED path. Identity, source, byte-digest and storage uncertainty
still require reconciliation. A confirmed provider exit with a missing report is
a member failure, not a fabricated report submission; it has no report digest.
原启动、scope退出及报告摘要完整而dispatch确认后缀未落盘时，reconcile可从
ASSIGNED直接记录带terminal／摘要的REPORT_SUBMITTED和REPORT_PENDING，再进入
待审；不补造RUNNING，不重新派发。Core拒绝缺terminal或摘要的快速报告转换。

review接受与拒绝均须核原terminal及提交摘要，已有disposition文件不豁免该检查。
仅完全匹配原身份、冻结review和原决定的不可变文件可补写中断后的事件后缀；
阶段变化不把另一份review变成原审查。同一attempt的review决定、摘要和已知
冻结准则不能由后写回执改指；同状态匹配回执可重放，早期冲突不能被末条遮盖。
批次终态receipt按各自原序列前缀归约验证，允许合法部分review产生同状态新回执；
后写匹配receipt不能遮盖先前错误回执，原生读取及恢复均拒绝该冲突。
旧无送达摘要的报告仅沿历史`legacy_preview`保留，不建立新接受或返回可审正文。

结果的attempts保留全部尝试，reports只列当前可审报告和最新已确认终止的失败。
旧失败不继承新attempt的pending；失败原因及行不因迟到文件消失，未确认终止的
正文不进入reports。schema-2待审正文同样核原REPORT_SUBMITTED摘要，不重新认可
收集后被替换的字节。

`coordinator.ts` owns plan-currentness checks, capacity and leases, FIFO dispatch, provider-process waits, cancellation, report review, retries, reconciliation, and the terminal receipt. One foreground `teamwork batch` call owns the full batch. Schema-3 plans freeze an execution budget per assignment, starting on the provider's positive input-start evidence. Its expiry stops and drains only that attempt; other members continue. Legacy frozen schema-2 plans keep their batch deadline. The coordinator does not change task or phase state.

The component default is the minimum for new schema-3 plans and first admission; a low override fails rather than being silently rewritten. Existing admitted batches and their receipts remain readable without a budget rewrite. A new linked retry or resume of historical work gets at least the current default and reports any increase before dispatch. Independent `run --timeout` remains separate.

The runtime state machine is event-sourced through Core `coordination` events. The batch ends with `ALL_ACCEPTED`, `SETTLED_WITH_FAILURE`, or `RECONCILIATION_REQUIRED`. A valid `blocked` report with evidence is eligible for review and leaves FIFO admission open. Legacy deadline, stale plan or explicit cancellation closes admission; uncertainty preserves the slot until process exit is confirmed. Mechanical retries require a verified transient provider failure, no report, and remaining allowance. Review checks the terminal/delivery fact and digest rather than the review clock. Reconciliation prefers a valid durable delivered report before approving any further execution.

`teamwork resume` requires the original frozen plan and exact failed attempt, owner approval, a matching process exit and original Codex binding, and no usable old report. It creates a deterministic linked execution lane of one member, preserving the historical receipt, input, role and model. The ordinary reservation path serializes dispatch, and the Codex adapter rejects a different `thread/resume` identity before sending input. A new recovery attempt has its own funded budget and waits in the original foreground invocation. An unverified exit or directly supplied recovery plan cannot start a provider.

新 schema-4 Codex assignment 可显式冻结 `auto_resume: true`，授权原批内最多一次
同包恢复，不由 `max_retries` 推定许可。提供方第一次结构化可恢复错误允许内部重连；
没有真实交付进展的第二次连续同类错误结束该链并核验 scope 退出。普通 warning
不算故障或进展。恢复沿原 coordinator、线程、角色、有效配置及精确前次 attempt，
在 command_issued 保存来源，不另建批次。process_exited 保存实际已消费时长，
剩余预算不补满；发送前再次核尾轮、未决工具、配置、来源及退出。未知预算或退出
不恢复，正常兄弟继续；自动恢复后的故障终态失败，不回流普通 max_retries。

Activity v2 has separate active and history coverage indicators. The canonical event writer keeps a cursor over an optional lifecycle-only sidecar under the existing session lock. Only the sidecar is rebuilt by `teamwork activity-rebuild`; it does not modify events. Legacy logs are read in bounded pages, and a source/cursor mismatch yields partial coverage if the available scan cannot establish a complete result. Progress remains in the log and does not occupy the compact lifecycle stream.

An owned reservation can precede `PREPARED`. Show it as an unresolved batch,
not as a dispatched worker. Check the channel owner and batch plan hash
independently of sibling workers. Unverified ownership or plan evidence makes
coverage partial. Keep valid rows when another reservation is unreadable;
admission and cleanup still reject invalid inventories.

Activity v2 keeps report status and provider failure separate from the optional `termination: "execution_budget_elapsed"`. Old rows receive that value only when the original timeout disposition agrees with start and process-exit evidence for the same attempt.

Before returning a terminal receipt, the CLI verifies the frozen plan, exact assignment set and dispositions, terminal attempt/teammate facts, absence of capacity leases and projection issues, and a unique matching receipt event. Recovery may recreate a missing receipt only from those consistent durable facts. A conflicting receipt or projection remains in reconciliation and cannot release an unresolved reservation.

`profiles.ts` reads schema-2 `.trellis/agents/teammate-profiles.json`; each of six
professional profiles owns a role-card path and 2–3 named execution candidates.
`coordination.ts` reads `.trellis/teamwork.json` separately. Selection is explicit;
there is no silent provider/model fallback or context-window tuning. Common and
professional instructions, evidence, effective execution values and digests are
frozen by `plan.ts`. Execution does not reread mutable project role files.
Claims use schema 2 and configuration identity. New launches freeze
`reportVersion: 2`; their content reports require answer, evidence, limitations,
unresolved items and deviations. Historical launches without this version keep
their schema-1 report contract. Never synthesize a new valid answer from a
legacy report.

整份 managed `report.json`（包括身份、证据、JSON 转义和末尾换行）最多为 131072 个 UTF-8 字节，写入与读取使用同一边界。版本 2 的外层证据和 content 使用同一次规范化结果；摘要仍绑定原始字节。

Agent callers use `run --json`, `batch --json`, or
`wait --json --from <one-worker> --input-seq <seq>` for a targeted interactive send. All return one `trellis_result` envelope
separating execution facts, content validation, model status and disposition.
Semantic validation remains `not_run` until the main agent reviews it through
the task workflow. Persistent results bind replies to `inputSeq`/`turnId`;
batch results expose verified content, artifact paths and SHA-256. Cleanup
must not invalidate returned content. Human run text and event waits remain
compatible views; diagnostics must not pollute machine stdout.

回执、成员处置及报告选择取同一已验证事件前缀。`reports` 列出每个最终成员，无尝试失败及退出未确认分别保留准确关联；未确认项使用 `disposition: "unconfirmed"`、`validation: "not_run"`，不伪报执行失败。原审阅决定与当前文件验证分开。

Initialization instructions contain role rules and the mode result contract.
Reference data travels with task input. Manifest `delivery` is `inline`
(default), `required` (read fully before work), or `on-demand`; references
carry paths, reasons and hashes. New batch dispatch and completion recheck
frozen reference bytes without claiming proof that the model read them.
ACP sends plain role/task blocks, retaining rules after a successful turn and
reestablishing them after recovery. ACP user blocks do not gain system priority.
Capability `evidence: adapter-contract` is static, not a live backend probe.

Tool permissions are automatically allowed. Codex defaults to no sandbox
(`danger-full-access`, `approvalPolicy: never`); explicit user overrides remain
available. Tool availability, AGENTS, Skills and ambient memory depend on the
host. Prompt obligations do not prove technical read-only or memory isolation.
The Codex adapter disables native agent delegation in the worker's `thread/start`
and `thread/resume` configuration; it does not change the caller's configuration.

The constructor validates before publication, including prepared brief size,
secret checks, committee equivalence, symlink ancestors, current task revisions
and output containment. Preview performs the same validation without writes.
`batch --preflight` is not an account or generation probe. Codex negotiates the
full paginated model catalog and reasoning support; ACP applies advertised
configuration options before accepting a prompt. DSH uses `--profile acp` and
advertised `session/resume`; Copilot uses `session/load`. ACP instructions and
task data use distinct user-content blocks, without claiming system priority.

Batch capacity is reserved durably under the project guard lock, counted by
interactive spawn too, and released after a durable terminal receipt. A dead
coordinator or uncertain cancellation does not release it. Session rm/prune
preserve unresolved reservations. Runtime signal shutdown confirms child exit;
unconfirmed exit yields reconciliation. Codex and ACP interrupt replacements
wait for the old turn's terminal response. Recovery may read an expired plan to
return an existing receipt, but an expired new batch cannot dispatch.
Task directory relocation retains a hold from batch admission through durable
settlement and report review. Preview never releases it. Reconcile may release
an unstarted hold only after proving that the coordinator is gone and that no
batch evidence was written.

容量限于同一存储根及项目桶，全局会话使用另一桶；不是全机配额，也不提供跨桶首次准入 FIFO。合法点前缀名称与尚无 PID 的原生启动预留同等识别，未知占用不按退出回收。

## Change and verification requirements

### Foreground host wait windows

Codex controllers launch known long managed batches/resumes with
`exec_command` and `yield_time_ms=30000`, then continue the returned session
with empty `write_stdin` and `yield_time_ms=30000` from the first
continuation. Empty transport slices and elapsed windows retain the same
handle and wait, without progress reasoning or short polling probes.
New user questions take precedence without cancelling healthy teammates;
explicit stop or takeover follows its actual instruction.
Other hosts keep their declared native interfaces and bounds. These ceilings
do not alter member budgets, delay early completion, or replace cancellation
and verified provider drain. The Skill and its direct references must ship
the same contract through init/update; static distribution checks do not
prove model compliance. The guard does not enforce the wait parameter or
provide a mailbox for external provider processes, and segmented host
returns can still wake the model.

### Report disposition before subsequent work

After a managed batch or resume is fully collected, the main agent inspects
each report and necessary evidence, then records the exact artifact's
acceptance or rejection with native `teamwork review` before subsequent
implementation, unrelated work, or final delivery. Bounded evidence reads
needed for that decision remain allowed; missing facts never justify
automatic acceptance. Accepting a review report is not product or task
acceptance, and must not wait for the suggested fixes. Narrative agreement
and implementation do not update the receipt or activity projection.

首次接受同时复核本成员当前来源及 Task 接受依据。拒绝只核准确原报告、送达／退出、当前所有者及原处置，不要求旧输入仍为当前候选。准备好的不可变处置由 Task 原生入口在同一布局锁内核验后发布，接受另核活动阶段及修订；不在检查返回后由未持锁写者提交。已经发布的完全相同决定可幂等补齐，不重签历史。

### Lost foreground host handle recovery

`reconcile <plan> --task <task> --wait <seconds>` observes the same batch for an
integer budget of 1–60 seconds. It is mutually exclusive with disposition flags.
The original coordinator retains FIFO, cancellation, deadline and capacity;
observation must not dispatch, write events, clear guards or accept reports.
Its JSON `mode: observe` view returns `pending`, `settled`,
`reconciliation_required` or `blocked`, with frozen identity and deadline.
Only a verified durable receipt permits `settled`; reuse the ordinary read-only
batch result builder for reports/artifact identities. Missing receipt append
remains pending; conflicting durable facts fail closed. Concurrent/repeated or
interrupted observers never change execution counts or resource ownership.

仅有计划而无可观察批次／预留时，观察仍返回 `pending` 并明确缺事实，不推断从未派发。所有 `--execute` 分支在读取计划前统一要求非空 `--reason`；缺参给出准确诊断，不误导反复观察，也不打印未处理的堆栈。

Foreground schema-1 projections may add plan/task/deadline locators. The shared
guard admits only narrowly parsed recovery commands matching the protected
identity and safe paths. Missing legacy locators require explicit original
inputs; corrupt/symlinked records do not authorize arbitrary reads or writes.
The guard has no host-handle mapping and does not prove a continuation belongs
to the batch. CLI validation is independent from Hook permission.

等待定位记录的发布、读取及清理共用 65536 字节上限。可读记录的观察同样匹配准确哈希和路径，只有缺损记录才允许受限定位；特殊字符路径使用同一解析器可接受的规范字面量引用。清理后仍有冲突、超限或不可读定位时显式失败，不提前报告已清除。Stop 纠偏给出原计划观察入口，并在普通有界退出证据之前核对未清等待；真实用户中断保持优先。

Under the existing capacity lock, a verified absent reservation owner permits
previewing a nonterminal recovery transition without writes. Explicit execute
reuses the existing transition into RECONCILIATION_REQUIRED before settling;
provider-exit proof remains mandatory. Missing/unknown owner facts are not
death proof. Do not re-enter batch to perform this bridge or infer exit from a
deadline. A reservation removed between directory listing and read is normal
settlement; all other malformed reservation failures remain errors.

批次容量按实际 assignment 数量收敛，项目锁下同时计入其他批次预留和非批次成员，避免双重计数。`max_live_teammates: 0` 只关闭共享上限。冻结后的启动策略可以收紧，不能通过配置或环境变量放宽；启动后策略变化停止后续派发，已运行进程仍须确认退出。

所有 attempt 的报告、工作日志和有界 stderr 诊断保留到显式 `cleanup-artifacts`。该命令先验证终态回执、无未释放预留及安全路径，预览文件指纹，只有匹配 `--confirm` 摘要才删除。结果 `attempts` 包含全部尝试，`reports` 保持最终报告兼容视图。

`reconcile` 自动路径以持久化进程终止事实或可核验进程出生身份为依据；身份未知或进程仍存活时保持 fail closed 并保留租约。用户只有通过原生 `reconcile --execute --reason ... --confirm-unknown-process-exit` 明确确认后，才能对身份未知的 attempt 释放租约；该确认与理由必须写入持久 reconciliation 事件。该确认不覆盖已核实仍存活的进程，也不绕过协调器 reservation 活跃检查。`retry` 只从已终结失败批次选取失败 assignment，生成带原计划关联的新冻结计划，复用原执行和输入合同，不重做已接受成员。

交接已消费且原批次仍为 `AWAITING_REVIEW` 时，现所有者在 POSIX 环境用原计划和任务目录运行 `reconcile` 只读预览。已完成或已取消的任务由同项目后续直接会话在现归档路径处理，不接管执行权；在布局锁内绑定任务身份、终态和任务记录摘要，不要求旧迁移占用仍在。写入须同时提供 `--execute --retain-historical-reports <previewSha256> --reason <text>`，不接受未知退出确认。旧 schema-2 计划未记录代次或送达摘要时，仅在原尝试有匹配的进程启动、退出、终止及报告提交记录后，校验原报告并以 `legacy_preview` 标记本次冻结的摘要；该摘要不证明历史字节未变。

终态任务的旧 schema 2 批次没有所有者代次时，已失败的尝试可能在 `FINAL_FAILED` 后才记录退出。须核对原计划、尝试、队员及唯一匹配的进程启动和退出，保留失败结论。已提交报告仍要求退出先于终止。

历史结清持有项目 worker 锁和 Task CLI 布局锁；仍可审查的交接任务在两者之间另取批次 review 锁。单条 `historical_settled` 事件一并记录原裁决或保留未采纳、理由及 `HISTORICAL_SETTLED` 回执；同步事件日志并回读后才解除匹配的占用。已结批次仅余预留时，核对原尝试退出、报告和持久回执，使用 `--execute --reason <text>` 清理，不再裁决。原报告、已有裁决、任务接受结果和未结的其他批次不变。历史终态不是当前接受或失败重试依据，自动或显式证据清理不得借该终态删除原报告。

历史预览先核原回执与其各自事件前缀；首次追加 `historical_settled` 时，在原事件锁内再核旧回执、原批末序号和拟追加投影。冲突不产生新决定；相同原决定仍由已有幂等键续办。归档后的共享来源按已核实的终态任务 ID、原位置和当前位置重定位读取，摘要保留冻结路径；内容变化仍拒绝，新派发的物理目录要求不变。

旧容量核销与报告结算分开。已完成或已取消任务的过期 schema 2 批次，只有唯一旧预留、单次本地 Codex 派发、原报告、未决回执、原租约和唯一已结束的 Linux 启动区间相互印证时，才可用 `reconcile PLAN --task TASK_DIR --retire-legacy-capacity` 预览。执行须同时提供预览摘要、`--execute` 和 `--reason`。`historical_capacity_retired` 在事件锁内核对原序列，持久回读后才清除匹配预留。保留 `UNKNOWN`、原报告及事件；不得将其作为退出、采纳、重试或删除证据的依据。中断时沿相同摘要和理由恢复，不降级到不识别该事件的版本。

Codex 前台等待投影由 CLI 写入，在受支持的 PreToolUse 工具面阻止无关动作，允许原等待续接及有界原生恢复。Skill 要求静默续接同一宿主句柄。该组合不承诺阻止普通模型消息、未接入 Hook 的工具或宿主唤醒，也不把主代理变成 FIFO 调度者。

- Update Core exports, CLI consumers, templates, tests, and this spec together when changing a public Teamwork contract. Keep `packages/cli/src/templates/trellis/scripts/` in parity with `.trellis/scripts/` where the same runtime script is shipped in both locations.
- Cover event validation and sequence recovery, scope resolution and path safety, process start/terminal/shutdown behavior, command registration, and batch artifact/state transitions at the layer that owns each behavior.
- Before changing process or filesystem behavior, read `filesystem-safety.md`, `trellis-core-sdk.md`, and the relevant unit-test conventions. Run focused tests, then the package lint, typecheck, and test suites required by the change.

## Source of truth

- Core public surface: `packages/core/src/teamwork/index.ts`
- Event schema and persistence: `packages/core/src/teamwork/internal/store/`
- CLI registration and runtime: `packages/cli/src/commands/teamwork/`
- Batch artifacts and coordinator: `artifact.ts`, `coordinator.ts`, and their CLI tests
- Dogfood Trellis scripts: `.trellis/scripts/`; shipped copies: `packages/cli/src/templates/trellis/scripts/`
