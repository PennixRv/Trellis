# Optional Paseo adapter

This package is installed explicitly through Pennix Lifecycle. It requires Node 22.16 or newer
and a running local Paseo daemon with the public operations used by the request. The ordinary Trellis CLI/core do not depend on it.

`trellis-paseo-adapter` accepts one version-1 JSON request on stdin and returns one bounded
JSON response. The 256 KiB response limit includes the trailing newline; invalid
identifiers are not echoed. Task commands own authorization, attempts, receipts and acceptance. The
adapter uses only public SDK exports, connects to a verified running local daemon, and
never starts a service, installs a provider, archives a workspace or approves permissions.
An unknown write outcome requires native reconciliation, never automatic replay.

Paseo server dependencies include native provider/PTY/voice packages. Their installation
cost is confined to this optional package and Lifecycle's explicit script allowlist.
The packaged SDK is pinned for reproducible installation; daemon admission uses
the public server-info identity, operation methods and actual response contracts,
without a general daemon version allowlist. The closed-snapshot background rule
below is limited to the verified 0.19.1, 0.20.3, 0.21.1 and 0.21.3 semantics. Missing identity or required methods, other
providers and remote transports are refused. The SDK-parsed target must be an
absolute local socket or a WebSocket on localhost, 127.0.0.1 or ::1. Capability output distinguishes
`sdk_version` from the informational `daemon_version`.
Bottom-level approval/context settings use native defaults.

In a Pennix deployment, admission and new work read `pennix config paseo --json`
and must use its single configured local instance. Missing/incompatible policy
is an explicit failure, not a fallback to another home. Bound safety operations
can still observe, interrupt, withdraw and close historical resources in their
original home. Standalone use without Lifecycle retains native home selection.

`prepare-workspace` supports explicit `target_mode: "directory"` as well as the
default worktree mode. `prepare-agent` accepts an explicit UUID `agent_id` and
can omit the initial prompt so the controller can publish identity first.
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
exact item IDs and stop tokens without exposing command bodies. `close-agent` uses the public native MCP `kill_agent` operation to close only the
provider runtime, preserving history and a queryable, nonarchived Agent. Admission
requires that tool on the same verified local endpoint. It uses the native local
credential and respects an authentication denial; it never reads injected Agent
tokens. The historical explicit `archive-agent` operation remains available, but
archived Agents cannot provide the inventories needed for new acceptance or reuse. None of these calls alone
proves that every writer has stopped. `reuse-agent` requires a closed matching
agent with no queued input or background work; the controller separately owns
new authorization, context switching and whether reuse is permitted.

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

For official 0.19.1, 0.20.3, 0.21.1 and 0.21.3, a fresh closed, nonarchived snapshot without a background
summary means the provider inventory has been removed and no daemon-owned work
remains. A registered daemon service still produces a nonzero summary after
runtime close. The adapter reports this specific snapshot evidence separately
from the list API; it does not turn a failed list request into an empty result.
Archived snapshots, active turns and unverified version semantics do not use
this rule. Queue inventory remains a complete native query after runtime-only close.
Before adding a daemon release to this rule, verify both the closed empty
inventory and the still-visible daemon-owned work against that release.
