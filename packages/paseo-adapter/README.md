# Optional Paseo adapter

This package is installed explicitly through Pennix Lifecycle. It requires Node 22.16 or newer
and a running local Paseo daemon with the public operations used by the request. The ordinary Trellis CLI/core do not depend on it.

`trellis-paseo-adapter` accepts one version-1 JSON request on stdin and returns one bounded
JSON response. The 256 KiB response limit includes the trailing newline; invalid
identifiers are not echoed. Task commands own authorization, attempts, receipts and acceptance. The
adapter uses public SDK exports and the installed native CLI's status entry, connects to a verified running local daemon, and
never starts a service, installs a provider, archives a workspace or approves permissions.
An unknown write outcome requires native reconciliation, never automatic replay.

Paseo server dependencies include native provider/PTY/voice packages. Their installation
cost is confined to this optional package and Lifecycle's explicit script allowlist.
The packaged SDK is pinned for reproducible installation; daemon admission uses
the public server-info identity, operation methods and actual response contracts,
without a general daemon version allowlist. The closed-snapshot background rule
below is limited to the verified 0.19.1, 0.20.3, 0.21.1, 0.21.3, 0.22.4 and 0.23.2 semantics. Missing identity or required methods, other
providers and remote transports are refused. The SDK-parsed target must be an
absolute local socket or a WebSocket on localhost, IPv4 loopback (127.0.0.0/8) or ::1. Capability output distinguishes
`sdk_version` from the informational `daemon_version`.
Bottom-level approval/context settings use native defaults.

固定SDK不认识新版owner IPC元数据时，适配器从已安装的`paseo status --home … --json`取得原生owner入口，并复核同一home、进程、启动时间、server、监听与主机。只接受绝对本地socket，连接后仍核原生server及实例；不会在认证拒绝后换入口。没有原生CLI时保留旧版SDK连接合同，不增加其安装前置条件。未升级固定SDK，也不从安装树读取令牌或手解析新锁文件。

Capability output also declares `creation_lifecycle` from the connected daemon
and available SDK creation methods, and `timeline_input_sources` from this
adapter's projection and SDK timeline method. New delegation
requires both before allocating a workspace. Creation and resource visibility
do not establish readiness: the controller checks the first preparation
input's actual provider, model, mode, effort, nonarchived state and completed
initialization.

委派准入只要求实际使用的队列、撤回和后台工作观察能力。wire v1 保留
`runtime_close: false`，不为未使用的关闭动作探测 MCP；仅凭 Agent ID 的关闭
仍返回 `unsupported`，不能代替准确轮次及退出核验。

In a Pennix deployment, admission and new work read `pennix config paseo --json`
and must use its single configured local instance. Missing/incompatible policy
is an explicit failure, not a fallback to another home. Bound safety operations
can still observe historical resources and withdraw owned queued messages in their
original home. The installed owner's verified `~/.local/bin/pennix` release
launcher takes precedence over PATH; a missing PATH entry cannot disable this
policy. A broken known installation is refused. Standalone use with no installed
Lifecycle or PATH entry retains native home selection.

`prepare-workspace` supports explicit `target_mode: "directory"` as well as the
default worktree mode. `prepare-agent` accepts an explicit UUID `agent_id` and
can omit the initial prompt so the controller can publish identity first.
New controllers also supply a UUID `workspace_id` to `prepare-workspace`;
the adapter forwards it as the SDK's caller-selected `workspaceId`.
An optional `creation_key` fixes the exact SDK idempotency key before submission.
For these requests only, an exact public `onEvent` terminal with phase `failed`,
the requested IDs/key/stage and `outcomeUnknown: false` can return
`creation_failure` instead of a resource. This is a submitted request that did
not create the resource, not an unsubmitted request. The response omits error
bodies. Missing, mismatched, partial or unknown terminals preserve the unknown
outcome; neither the controller nor adapter calls create to probe it.
Requests without `creation_key` retain the original response/error contract.
`execute` and `followup` send `messageId` with native `queue` behavior, including
when already busy; their receipt does not prove consumption or completion.

The controller may use `task.py delegate-followup --instructions-ref` to clarify
preparation before the first business input. It freezes a new preparation
message through this same transport, retains preparation-only permission and
requires the newest consumed ready candidate before execute. Preparation
blocked reports remain visible; the adapter does not infer readiness or grant
authority. Once execution has started, controller followup remains business
input under the unchanged approved package.

`queue`, `withdraw` and `timeline` expose bounded native message identities and
cursor/turn evidence, without prompt or response bodies. Withdrawal distinguishes
`withdrawn`, `not_found` and `already_dispatching`; an empty queue is not proof
that an unknown send never happened. `background` and `stop-background` use
exact item IDs and stop tokens without exposing command bodies. `interrupt` and
`close-agent` return `unsupported`: the native commands identify the Agent, not
the expected turn. Admission checks that native runtime closure is available via
`kill_agent` on the verified local Agent endpoint. For the verified 0.22.4 route,
this is `/_internal/mcp/agents`, authenticated with the native local credential,
not the separately enabled external `/mcp` service. Earlier releases retain
their existing `/mcp/agents` route. A denial remains a denial: no route fallback,
external-service enablement or agent-token lookup is attempted. The operator confirms closure in Paseo
after the turn finishes, preserving a queryable, nonarchived Agent. The historical
explicit `archive-agent` operation remains available, but
archived Agents cannot provide the inventories needed for new acceptance or reuse. None of these calls alone
proves that every writer has stopped. `reuse-agent` requires a closed matching
agent with no queued input or background work; the controller separately owns
new authorization, context switching and whether reuse is permitted.

新控制器的`reuse-agent`另传`previous_labels`、`previous_session_id`和
`previous_timeline_endpoint`，在提交前核旧三标签、原生session及已接受历史末端，
在标签更新和refresh之后再次核对应身份及配置。只投影不透明的
`native_session_id`，不返回持久化handle或provider元数据。原生只读预检失败返回
`reuse_not_submitted`；进入SDK标签更新后发生的错误仍为未知，不自动重发。
固定SDK的`updateAgent`成功返回void，原生拒绝会抛错并阻止后续refresh。
旧请求不强加新控制器字段，但不因此取得Task的新复用许可。

Timeline projection distinguishes peer messages, Agent notifications, change
notifications and scheduled input from ordinary tools, retaining source kinds,
message IDs, sequence positions and turns without their bodies. A row without a
turn is unresolved, not consumed or proven rejected. An independent complete
queue can still authorize withdrawal of that controller's exact queued IDs.
Neither a single timeline projection nor a send receipt proves exactly-once
provider execution across a restart.

The current native background inventory does not identify an item's originating
delegation input. The controller therefore does not stop every background item
on an Agent as a side effect of interrupting one package. It disables dispatch,
preserves the claim and reports remaining work; exact item handling and runtime
closure use native Paseo before reconciliation. The adapter's explicit
`stop-background` operation remains available for an independently scoped call.
Safety requests may include the frozen `native_cwd` spelling alongside the
canonical `cwd`: existing paths must resolve to the same checkout, while a
missing path must match that original spelling exactly.
Every adapter response rechecks the original ready daemon process, boot identity
and endpoint, including capability and inspection. Connection reconnect is
disabled; an instance change during a call preserves the unresolved outcome.

Before allocating an attempt, the controller can issue `writer-queue` with an
explicit `attempt_id: null`, a valid binding revision and the verified daemon
home, server ID, PID and start time. It checks the exact closed writer and its
workspace, cwd and background state before and after reading the native queue.
This read does not allocate an attempt or authorize a write.

`inspect` and `resource-preview` accept optional `page_size` (1–100) and `cursor`.
Paged replies include `page_info.next_cursor` and `page_info.complete`; consume
every page before concluding that a resource is absent. An `agent_id` uses an
exact native reference without reading unrelated history. Existing unpaged calls
still require a complete result and fail explicitly at the 256 KiB response
boundary. There is no historical-agent count limit; incomplete pages, cursor
cycles and excessive responses fail explicitly. Native controller consumers use
paging for writer checks and exact IDs or scoped paging for recovery.

For official 0.19.1, 0.20.3, 0.21.1, 0.21.3 and 0.22.4, a fresh closed, nonarchived, noninternal snapshot without a background
summary means the provider inventory has been removed and no daemon-owned work
remains. A registered daemon service still produces a nonzero summary after
runtime close. The adapter reports this specific snapshot evidence separately
from the list API; it does not turn a failed list request into an empty result.
Archived snapshots, active turns and unverified version semantics do not use
this rule. Queue inventory remains a complete native query after runtime-only close.
Before adding a daemon release to this rule, verify both the closed empty
inventory and the still-visible daemon-owned work against that release.
